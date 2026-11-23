// Owner decision 2026-11-23 ("1ab"): a desktop notification when NEW
// conflicts or sync errors arrive; startup items are the baseline; one per
// kind per 15 minutes without losing a rise; off switch; no calendar content.
import { describe, expect, test } from "vitest";
import {
  AttentionNotifier,
  MIN_GAP_MS,
  attentionMessage,
  type AttentionCounts,
} from "../src/application/attention_notifier.ts";

function rig(start: AttentionCounts, enabled = true) {
  let counts = { ...start };
  let t = 1_000_000;
  let on = enabled;
  const sent: Array<{ summary: string; body: string }> = [];
  const n = new AttentionNotifier({
    read: () => ({ ...counts }),
    deliver: (summary, body) => sent.push({ summary, body }),
    now: () => t,
    enabled: () => on,
  });
  return {
    n,
    sent,
    set: (c: Partial<AttentionCounts>) => (counts = { ...counts, ...c }),
    advance: (ms: number) => (t += ms),
    toggle: (v: boolean) => (on = v),
  };
}

describe("attention notifier", () => {
  test("items present at startup do not notify", () => {
    const r = rig({ conflicts: 3, syncErrors: 2 });
    r.n.prime();
    r.n.check();
    expect(r.sent).toHaveLength(0);
  });

  test("a rise notifies once per kind with the total count", () => {
    const r = rig({ conflicts: 0, syncErrors: 0 });
    r.n.prime();
    r.set({ conflicts: 2, syncErrors: 1 });
    r.n.check();
    expect(r.sent).toEqual([attentionMessage("conflicts", 2), attentionMessage("syncErrors", 1)]);
    r.n.check(); // unchanged: nothing new
    expect(r.sent).toHaveLength(2);
  });

  test("within 15 minutes a further rise waits, then still notifies", () => {
    const r = rig({ conflicts: 0, syncErrors: 0 });
    r.n.prime();
    r.set({ conflicts: 1 });
    r.n.check();
    r.set({ conflicts: 2 });
    r.advance(MIN_GAP_MS - 1);
    r.n.check();
    expect(r.sent).toHaveLength(1); // rate-limited
    r.advance(1);
    r.n.check();
    expect(r.sent).toHaveLength(2); // the pending rise is not lost
    expect(r.sent[1]!.body).toMatch(/^2 appointments/);
  });

  test("resolving lowers the baseline, a new one notifies again", () => {
    const r = rig({ conflicts: 1, syncErrors: 0 });
    r.n.prime();
    r.set({ conflicts: 0 });
    r.n.check();
    r.advance(MIN_GAP_MS);
    r.set({ conflicts: 1 });
    r.n.check();
    expect(r.sent).toEqual([attentionMessage("conflicts", 1)]);
  });

  test("switched off: rises are absorbed silently and do not fire later", () => {
    const r = rig({ conflicts: 0, syncErrors: 0 }, false);
    r.n.prime();
    r.set({ syncErrors: 4 });
    r.n.check();
    r.toggle(true);
    r.n.check();
    expect(r.sent).toHaveLength(0);
  });

  test("a failing count read or delivery never throws into the sync path", () => {
    const n = new AttentionNotifier({
      read: () => { throw new Error("db closed"); },
      deliver: () => { throw new Error("no daemon"); },
      now: () => 0,
      enabled: () => true,
    });
    expect(() => { n.prime(); n.check(); }).not.toThrow();
  });

  test("messages carry counts only (no titles or names)", () => {
    expect(attentionMessage("conflicts", 1).body).toBe(
      "1 appointment changed on two devices at the same time. Open Tide to choose which version to keep.",
    );
    expect(attentionMessage("syncErrors", 3).body).toMatch(/^3 changes from your other devices/);
  });

  test("unreadable counts at startup: new items still notify (review r1 M3-C)", () => {
    let fail = true;
    const sent: string[] = [];
    const n = new AttentionNotifier({
      read: () => { if (fail) throw new Error("db busy"); return { conflicts: 1, syncErrors: 0 }; },
      deliver: (s) => sent.push(s),
      now: () => 0,
      enabled: () => true,
    });
    n.prime();
    fail = false;
    n.check();
    expect(sent).toEqual([attentionMessage("conflicts", 1).summary]);
  });
});

