// M1b: the apply-time note check must not compute the schedule twice for a change that cannot write a note.
// Observed through the schedule builder it calls (src/application/reminder_tick.ts buildTickSchedule), wrapped by a
// counting vi.mock (no change to product code, no wall-clock budget): a title-only change to an appointment whose
// reminder times are ALL in the future may call it at most once (the "after" schedule is enough: no late time, no
// note); the "before" schedule is only needed when a late candidate exists. Control: a late reminder still gets its note.
import { afterAll, describe, expect, test, vi } from "vitest";
import { makeDevice, guardProcess } from "./probes/sync_probe_helpers.ts";
import { rmSync } from "node:fs";

const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("../src/application/reminder_tick.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown> & { buildTickSchedule: (...a: unknown[]) => unknown };
  return { ...real, buildTickSchedule: (...a: unknown[]) => { calls.n++; return real.buildTickSchedule(...a); } };
});

guardProcess();
const devs: Array<ReturnType<typeof makeDevice>> = [];
afterAll(() => { for (const d of devs) { try { d.db.close(); } catch { /* closed */ } try { rmSync(d.dir, { recursive: true, force: true }); } catch { /* best effort */ } } });
const HOUR = 3_600_000;

describe("M1b apply-time note check cost", () => {
  test("a title-only change to an appointment with only future reminder times computes the schedule at most ONCE", () => {
    const d = makeDevice("m1b"); devs.push(d);
    const start = Date.now() + 30 * 24 * HOUR;
    const e = d.core.createEvent({ title: "Old", description: "", startMs: start, endMs: start + HOUR, allDay: false });
    d.core.setReminder(e.id, { minutesBefore: 15, enabled: true });
    calls.n = 0;
    d.core.updateEvent(e.id, { title: "New", description: "", startMs: start, endMs: start + HOUR, allDay: false });
    expect(calls.n, `schedule builds for one title-only change: ${calls.n} (red until the fix: 2)`).toBeLessThanOrEqual(1);
    expect(d.db.prepare("SELECT COUNT(*) n FROM reminder_first_seen").get()).toEqual({ n: 0 });
  });

  test("control: a reminder set after its moment, appointment still running, still writes its note", () => {
    const d = makeDevice("m1c"); devs.push(d);
    const now = Date.now();
    const e = d.core.createEvent({ title: "Late", description: "", startMs: now - 10 * 60_000, endMs: now + HOUR, allDay: false });
    d.core.setReminder(e.id, { minutesBefore: 15, enabled: true }); // moment = now - 25 min
    const rows = d.db.prepare("SELECT event_id FROM reminder_first_seen").all() as Array<{ event_id: string }>;
    expect(rows.map((r) => r.event_id)).toEqual([e.id]);
  });
});
