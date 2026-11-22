// Completion rule (APPROVED 2026-11-20, internal/docs/proposal-sync-completion-rule-2026-11-20.md),
// tests T1-T8. REAL TRANSPORT: real built sidecars, real TCP + Noise_XX, real SQLite files; the only
// thing between two devices is a byte relay that cuts or pauses the stream (it never reads or
// changes the encrypted bytes). Tests-first: every test here is red on the stage-1 code because
// the behaviour is missing (see the interface description in completion_rule_helpers.ts).
//
//   T1  3,001 new events, clean FIN after batch 9 / 10 / 11 -> INCOMPLETE 2,304 / 2,560 / 2,816 of 3,001,
//       never OK; the serving side reports "may not have received everything".
//   T2  the next sync after each cut completes the rest (COMPLETE, 3,001 of 3,001).
//   T3  a large import over several syncs with repeated cuts: correct progress each time, last COMPLETE,
//       nothing lost or duplicated.
//   T4  TD-065: a clean sync of 3,001 events sends every record exactly once (duplicates = 0).
//   T5  a server that announced a number it cannot serve: INCOMPLETE (not servable) with the reason,
//       not OK and not looping.
//   T6  held change (prerequisite never arrives): INCOMPLETE with the waiting reason, not COMPLETE.
//   T7  clean sync both directions: COMPLETE on both sides, each reports the other side complete.
//   T8  previous build vs new build: refused with "incompatible version" (the version tag moved).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync } from "node:fs";
import {
  RealSidecar,
  buildOldSidecar,
  buildSidecar,
  freePort,
  pairDevices,
  removeBuild,
  syncWith,
} from "./real_sidecar.ts";
import {
  Relays,
  addEvents,
  cloneOf,
  convergedPair,
  convergedViaRoute,
  eventIds,
  halt,
  lastSyncOf,
  tamper,
  trySync,
  until,
  BATCH_RECORDS,
} from "./completion_rule_helpers.ts";

const TAG = "td064-completion";
const live: RealSidecar[] = [];
const relays = new Relays();
let bundle = "";

async function mk(name: string, b = bundle): Promise<RealSidecar> {
  const d = new RealSidecar(name, b, await freePort());
  live.push(d);
  d.start();
  await d.ready();
  return d;
}

beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 180_000);
afterAll(async () => {
  relays.closeAll();
  for (const d of live) {
    try {
      d.proc.kill("SIGKILL");
    } catch {
      /* gone */
    }
    await d.stop().catch(() => undefined);
  }
  removeBuild(TAG);
});

// --- T1, T2, T4: one 3,001-event import, cut at different places --------------------------------

const N = 3001;
describe("T1/T2/T4: 3,001 new events after the devices were in sync", () => {
  let a0: RealSidecar;
  let b0: RealSidecar;
  beforeAll(async () => {
    const p = await convergedPair(mk, "c3k");
    a0 = p.a;
    b0 = p.b;
    await addEvents(a0, N);
    await halt(a0);
    await halt(b0);
  }, 300_000);

  const cases: Array<[number, number]> = [
    [9, 2304],
    [10, 2560],
    [11, 2816],
  ];
  for (const [k, expectReceived] of cases) {
    describe(`clean connection end after batch ${k}`, () => {
      let a: RealSidecar;
      let b: RealSidecar;
      let first: Awaited<ReturnType<typeof trySync>>;
      let route: Awaited<ReturnType<Relays["route"]>>;
      beforeAll(async () => {
        a = await cloneOf(a0, `c3k-a${k}`, bundle, (d) => live.push(d));
        b = await cloneOf(b0, `c3k-b${k}`, bundle, (d) => live.push(d));
        route = await relays.route(a.port);
        route.cutAfter(k);
        first = await trySync(b, a, route.port);
      }, 300_000);

      test(`T1 (cut after batch ${k}): INCOMPLETE ${expectReceived} of ${N}, never OK; the serving side says "may not have received everything"`, { timeout: 60_000 }, async () => {
        const held = (await eventIds(b)).length;
        expect.soft(first.resolved, `an interrupted pull is INCOMPLETE (resolved with an outcome), not a failure: ${JSON.stringify(first).slice(0, 300)}`).toBe(true);
        const o = first.resolved ? first.result.outcome : undefined;
        expect.soft(o?.state, `outcome.state must be "incomplete" (B holds ${held}/${N}); got ${JSON.stringify(o)}`).toBe("incomplete");
        expect.soft(o?.needed, "outcome.needed").toBe(N);
        expect.soft(o?.received, "outcome.received").toBe(expectReceived);
        expect.soft(held, "B really holds exactly the received count").toBe(expectReceived);
        const ls = await until(async () => (await lastSyncOf(a, b))?.peer, "A's report about B", 10_000).catch(() => undefined);
        expect.soft(ls, "the serving side must report what it learned about the other device").toBe("may_not_have_all");
      });

      test(`T2 (resume after cut ${k}): the next sync completes the rest, B holds ${N} of ${N}`, { timeout: 120_000 }, async () => {
        route.pass(); // the same relay (and so the same remembered address), no cut
        const second = await trySync(b, a, route.port);
        expect.soft(second.resolved).toBe(true);
        const o = second.resolved ? second.result.outcome : undefined;
        expect.soft(o?.state, `second sync outcome ${JSON.stringify(o)}`).toBe("complete");
        expect.soft(o?.needed, "R2: this sync's own count").toBe(N - expectReceived);
        expect.soft(o?.received).toBe(N - expectReceived);
        const have = await eventIds(b);
        expect.soft(have.length, "B holds every event").toBe(N);
        expect.soft(new Set(have).size, "no duplicate events").toBe(N);
        expect.soft(new Set(have), "same events as A").toEqual(new Set(await eventIds(a)));
        const ls = await until(async () => (await lastSyncOf(a, b))?.peer, "A's report about B", 10_000).catch(() => undefined);
        expect.soft(ls, "A learns from B's final ACK that B has everything").toBe("complete");
      });
    });
  }

  test("T4 (TD-065): a clean sync of 3,001 events sends every record exactly once", { timeout: 300_000 }, async () => {
    const a = await cloneOf(a0, "c3k-a-clean", bundle, (d) => live.push(d));
    const b = await cloneOf(b0, "c3k-b-clean", bundle, (d) => live.push(d));
    const r = await trySync(b, a);
    expect.soft(r.resolved).toBe(true);
    const res = r.resolved ? r.result : undefined;
    expect.soft(res?.outcome?.state, `outcome ${JSON.stringify(res?.outcome)}`).toBe("complete");
    expect.soft(res?.outcome?.needed).toBe(N);
    expect.soft(res?.outcome?.received).toBe(N);
    expect.soft(res?.session?.receivedApplied, "applied once each").toBe(N);
    expect.soft(res?.session?.receivedDuplicate, "no record arrives twice").toBe(0);
  });
});

// --- T3: a large import over several syncs with repeated cuts -----------------------------------

describe("T3: a large import completed over several syncs with repeated cuts", () => {
  test("each sync reports its own correct progress, the last one COMPLETE, nothing lost or duplicated", { timeout: 300_000 }, async () => {
    const { a, b, route } = await convergedViaRoute(mk, relays, "c3");
    const total = 1300;
    await addEvents(a, total, "L");
    const rows: string[] = [];
    let remaining = total;
    let complete = false;
    for (let round = 1; round <= 8 && !complete; round++) {
      if (round <= 3) route.cutAfter(2); // three cut syncs, then a clean one
      else route.pass();
      const r = await trySync(b, a, route.port);
      const o = r.resolved ? r.result.outcome : undefined;
      const have = (await eventIds(b)).length;
      rows.push(`sync ${round}: ${r.resolved ? JSON.stringify(o) : "ERR " + r.error.slice(0, 80)} | B holds ${have}/${total}`);
      expect.soft(r.resolved, `sync ${round} resolved\n${rows.join("\n")}`).toBe(true);
      expect.soft(o?.needed, `sync ${round}: needed = what was still missing at its start\n${rows.join("\n")}`).toBe(remaining);
      expect.soft(have, `sync ${round}: B holds exactly total - (still missing)\n${rows.join("\n")}`).toBe(total - remaining + (o?.received ?? -1));
      if (o?.state === "complete") {
        expect.soft(o.received, "complete means every needed number received").toBe(o.needed);
        complete = true;
      } else {
        expect.soft(o?.state, `sync ${round} is INCOMPLETE while a cut ended it\n${rows.join("\n")}`).toBe("incomplete");
        expect.soft(o?.received ?? 0, "an INCOMPLETE sync made progress").toBeGreaterThan(0);
      }
      remaining -= o?.received ?? 0;
      if (!o) break; // nothing more can be said without an outcome
    }
    const have = await eventIds(b);
    expect.soft(complete, `the last sync must be COMPLETE\n${rows.join("\n")}`).toBe(true);
    expect.soft(have.length).toBe(total);
    expect.soft(new Set(have).size, "nothing duplicated").toBe(total);
    expect.soft(new Set(have), "nothing lost").toEqual(new Set(await eventIds(a)));
  });
});

// --- T5: the serving device announced something it cannot serve ----------------------------------

describe("T5: a server that announced a number it cannot serve", () => {
  test("the pull ends INCOMPLETE (not servable) with the reason: not OK, not looping", { timeout: 120_000 }, async () => {
    const { a, b, route } = await convergedViaRoute(mk, relays, "c5");
    // A announces its HELLO; then (relay paused) its newest three changes vanish from A's stored
    // history, so A cannot serve what it announced. The relay only pauses the dialer's bytes.
    await addEvents(a, 20, "U");
    const relay = route.holdAfterListenerHello();
    const pending = trySync(b, a, route.port);
    await relay.held;
    tamper(a, (db) => {
      const seqs = db
        .prepare("SELECT local_seq AS s FROM changes WHERE device_id = ? ORDER BY local_seq DESC LIMIT 3")
        .all(a.deviceId) as Array<{ s: number }>;
      expect(seqs.length, "test setup: A has changes to withdraw").toBe(3);
      db.prepare("DELETE FROM changes WHERE device_id = ? AND local_seq >= ?").run(a.deviceId, Math.min(...seqs.map((x) => x.s)));
    });
    relay.release();
    const r = await pending;
    expect.soft(r.resolved, `not servable is INCOMPLETE (resolved with an outcome), not a failure: ${JSON.stringify(r).slice(0, 300)}`).toBe(true);
    const o = r.resolved ? r.result.outcome : undefined;
    expect.soft(o?.state, `outcome ${JSON.stringify(o)}`).toBe("incomplete");
    expect.soft(o?.reason, "O3: the reason is that the server cannot serve").toBe("not_servable");
    expect.soft(o?.message, "A1: names the device and the count, not a progress bar").toMatch(/couldn.t send 3 changes/i);
    expect.soft(o?.received, "everything that could be served arrived").toBeLessThan(o?.needed ?? 0);
    expect.soft(((o?.needed ?? 0) - (o?.received ?? 0)), "exactly the three withdrawn changes are missing").toBe(3);
  });
});

// --- T6: a held change ---------------------------------------------------------------------------

describe("T6: the last needed change is held for a missing prerequisite", () => {
  test("INCOMPLETE with the waiting reason (a retry cannot help), not COMPLETE", { timeout: 120_000 }, async () => {
    // C creates an event; A pulls it; A edits it (the edit names C's creation as its prerequisite).
    // C's creation then disappears from A's stored history, so B, which only syncs with A, can
    // receive A's edit but never the change it depends on.
    const a = await mk("c6-a");
    const b = await mk("c6-b");
    const c = await mk("c6-c");
    await pairDevices(a, b);
    await pairDevices(a, c);
    const start = Date.UTC(2026, 8, 20, 9);
    const ev = await c.rpc("create_event", { input: { title: "from C", description: "", startMs: start, endMs: start + 3_600_000, allDay: false } });
    const id = (ev.event_id ?? ev.id) as string;
    await syncWith(a, c);
    await a.rpc("update_event", { id, input: { title: "edited on A", description: "", startMs: start, endMs: start + 3_600_000, allDay: false } });
    await halt(a);
    tamper(a, (db) => {
      const n = db.prepare("DELETE FROM changes WHERE device_id = ?").run(c.deviceId).changes;
      expect(n, "test setup: C's changes were stored on A").toBeGreaterThan(0);
    });
    a.start();
    await a.ready();
    const r = await trySync(b, a);
    expect.soft(r.resolved).toBe(true);
    const res = r.resolved ? r.result : undefined;
    expect.soft(res?.session?.receivedNotApplicableYet, "setup check: A's edit is held on B (its prerequisite never arrives)").toBeGreaterThan(0);
    const o = res?.outcome;
    expect.soft(o?.state, `outcome ${JSON.stringify(o)}`).toBe("incomplete");
    expect.soft(o?.reason).toBe("held");
    expect.soft(o?.message, "A1: the existing waiting notice, not a progress count").toMatch(/waiting on a change from device/i);
  });
});

// --- T7: clean sync, both directions -------------------------------------------------------------

describe("T7: clean sync in both directions", () => {
  test("COMPLETE on both sides, and each side reports that the other side has everything", { timeout: 120_000 }, async () => {
    const { a, b } = await convergedPair(mk, "c7");
    await addEvents(a, 30, "A");
    await addEvents(b, 25, "B");
    const r = await trySync(a, b);
    expect.soft(r.resolved).toBe(true);
    const o = r.resolved ? r.result.outcome : undefined;
    expect.soft(o?.state, `dialer pull ${JSON.stringify(o)}`).toBe("complete");
    expect.soft(o?.needed).toBe(25);
    expect.soft(o?.received).toBe(25);
    const la = await until(async () => (await lastSyncOf(a, b))?.peer, "A's last_sync", 10_000).catch(() => undefined);
    const lb = await until(async () => (await lastSyncOf(b, a))?.peer, "B's last_sync", 10_000).catch(() => undefined);
    expect.soft(la, "A: B received everything").toBe("complete");
    expect.soft(lb, "B: A received everything").toBe("complete");
    expect.soft((await lastSyncOf(a, b))?.pull?.state, "A's own pull").toBe("complete");
    expect.soft((await lastSyncOf(b, a))?.pull?.state, "B's own pull (as the listener)").toBe("complete");
    expect.soft((await lastSyncOf(b, a))?.pull?.needed, "B pulled A's 30 events").toBe(30);
  });
});

// --- T8: previous build vs new build -------------------------------------------------------------

/**
 * The PREVIOUS protocol version = the build of the tests-first commit (the commit that added this
 * file: stage-1 source = the parked work). Until that commit exists (uncommitted stage 1) the
 * reference is the working tree itself, i.e. the same build: which must be refused too, and is not.
 */
function previousBuild(): { bundle: string; cleanup(): void } {
  let ref = "";
  try {
    ref = execFileSync("git", ["log", "--diff-filter=A", "--format=%H", "-1", "--", "tests/td064_completion_rule.test.ts"], {
      encoding: "utf8",
    }).trim();
  } catch {
    /* no git */
  }
  if (ref) return buildOldSidecar(ref);
  return { bundle: buildSidecar(`${TAG}-prev`), cleanup: () => removeBuild(`${TAG}-prev`) };
}

describe("T8: previous build vs new build (the version tag moved)", () => {
  let prev: { bundle: string; cleanup(): void };
  beforeAll(() => {
    prev = previousBuild();
  }, 240_000);
  afterAll(() => {
    prev?.cleanup();
  });

  // Previous and new builds cannot pair, so trust is made between two PREVIOUS builds and one of the
  // two data folders is then started under the NEW build (same identity, same trust).
  async function mixed(): Promise<{ prevA: RealSidecar; newB: RealSidecar }> {
    const prevA = await mk("t8-prev-a", prev.bundle);
    const prevB = await mk("t8-prev-b", prev.bundle);
    await pairDevices(prevA, prevB);
    await halt(prevB);
    const newB = new RealSidecar("t8-new-b", bundle, await freePort());
    live.push(newB);
    cpSync(prevB.dir, newB.dir, { recursive: true });
    newB.start();
    await newB.ready();
    return { prevA, newB };
  }

  test("the new build dials the previous build: refused with the incompatible-version message", { timeout: 120_000 }, async () => {
    const { prevA, newB } = await mixed();
    const r = await trySync(newB, prevA);
    expect(r.resolved, `must be refused, got ${JSON.stringify(r).slice(0, 200)}`).toBe(false);
    expect(!r.resolved && r.error).toMatch(/incompatible version/i);
  });

  test("the previous build dials the new build: refused with the incompatible-version message", { timeout: 120_000 }, async () => {
    const { prevA, newB } = await mixed();
    const r = await trySync(prevA, newB);
    expect(r.resolved, `must be refused, got ${JSON.stringify(r).slice(0, 200)}`).toBe(false);
    expect(!r.resolved && r.error).toMatch(/incompatible version/i);
    expect(newB.stderr.join("\n"), "the new listener logs the refusal").toMatch(/incompatible version/i);
  });
});

void BATCH_RECORDS;
