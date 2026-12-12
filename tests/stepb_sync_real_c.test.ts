// Step B sync tests (TD-081; owner decisions 4a*, 2a): B17 B17b. Part of tests/stepb_sync_real_*.test.ts: the former single file,
// split so the real-time reminder waits run in parallel files (each test body is unchanged).
// REAL processes only: every device is a real backend over real Noise TCP and real SQLite
// (tests/real_sidecar.ts). Nothing here is an in-process stand-in.
// Seams: SEAMS.md S-1 (set_reminder at_time), S-2/S-3 (reminders.at_time, reminder_first_seen),
// S-4 (TIDE_TEST_CLOCK_OFFSET_MS).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import {
  mkDevice, setClock, setClockBefore, nowOf, stopKeep, startAgain, openDb, q, notifications, sleep, waitFor, settle, TZ_REAL,
} from "./helpers/stepb_real.ts";

guardProcess();
// TD-112: on-time reminders read "<title> is tomorrow" / "<title> starts in ..."; compare by title to keep which-rang intent.
const titleOf = (s: string): string => s.replace(/ (is tomorrow|starts .*)$/, "");
setTz(TZ_REAL);
const TAG = "stepb3";
let bundle = "";
let all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const dev = (n: string): RealSidecar => mkDevice(n, bundle, all);
async function ready(...ds: RealSidecar[]): Promise<void> { for (const d of ds) await d.ready(); }
const T = 240_000;
const MIN = 60_000;

async function newEvent(d: RealSidecar, input: Record<string, unknown>): Promise<string> {
  return (await d.rpc("create_event", { input })).id as string;
}

type RemRow = { member_id: string; entity_id: string; minutes_before: number; enabled: number; at_time: string | null; updated_hlc: number };
/** SELECT * so that the same helper also works before the column exists (at_time then reads as null). */
const remRows = (d: RealSidecar): RemRow[] =>
  q(d, "SELECT * FROM reminders ORDER BY member_id").map((r: any) => ({ ...r, at_time: r.at_time ?? null }));
/** Make the stored change record of this event's reminder carry another device's clock (a skewed peer). */

async function skewReminderHlc(d: RealSidecar, eventId: string, hlcMs: number): Promise<void> {
  await stopKeep(d);
  const db = openDb(d, false);
  const n = db.prepare("UPDATE changes SET hlc_timestamp = ? WHERE entity_id = ? AND entity_type = 'reminder'").run(hlcMs, eventId).changes;
  db.prepare("UPDATE reminders SET updated_hlc = ? WHERE entity_id = ?").run(hlcMs, eventId);
  db.close();
  expect(n, "precondition: the reminder change to skew exists").toBeGreaterThan(0);
  await startAgain(d);
}


// ---------------------------------------------------------------------------------------------
describe("B17 (owner decision 2a) the timed-reminder rule decides by THIS device's first-seen knowledge, not by the writer's clock", () => {
  test("B17: a reminder written by a device whose clock runs 3 days AHEAD is not skipped: it rings on time on this device", async () => {
    const a = dev("b17a"), b = dev("b17b");
    await ready(a, b);
    await pairDevices(a, b);
    const moment = L(2027, 3, 1, 20, 0);
    const start = moment + 60_000;
    const id = await newEvent(a, { title: "Ahead", description: "", startMs: start, endMs: start + 3_600_000, allDay: false });
    await a.rpc("set_reminder", { event_id: id, minutes_before: 1, enabled: true }); // fire moment = start - 60 s = 20:00
    await skewReminderHlc(a, id, moment + 3 * 86_400_000); // the writer's clock ran 3 days ahead
    await setClockBefore(b, moment, 120_000); // device 2's own clock: 19:58, deterministic (not the real clock)
    await settle(a, b);
    const row = remRows(b);
    expect(row, "control: the reminder reached device 2 before its moment").toHaveLength(1);
    expect(nowOf(b), "precondition: the moment is still ahead on device 2").toBeLessThan(start - 60_000);
    expect(row[0]!.updated_hlc, "precondition (PROVEN skew): the carried HLC is later than the fire moment computed on device 2").toBeGreaterThan(start - 60_000);
    await waitFor(() => notifications(b).length >= 1, 200_000, "device 2 rings at its own fire moment (today: skipped for ever)");
    expect(titleOf(notifications(b)[0]!.summary), "ON TIME (not a 'Missed reminder')").toBe("Ahead");
    await sleep(1500);
    expect(notifications(b)).toHaveLength(1);
  }, T);

  test("B17b: a reminder written by a device whose clock runs 3 days BEHIND and that reaches this device only after its moment stays silent (first seen late), while a control ahead of its moment rings", async () => {
    const a = dev("b17c"), b = dev("b17d");
    await ready(a, b);
    await pairDevices(a, b);
    const c0 = L(2027, 3, 1, 20, 0); // device 2's own clock when the changes arrive
    const s1 = c0 - 5 * MIN; // moment (start - 1 min) was 6 minutes ago on device 2
    const late = await newEvent(a, { title: "Late", description: "", startMs: s1, endMs: s1 + 3_600_000, allDay: false });
    await a.rpc("set_reminder", { event_id: late, minutes_before: 1, enabled: true });
    const s2 = c0 + 180_000; // control: moment 2 minutes ahead of device 2's clock
    const ctl = await newEvent(a, { title: "Control", description: "", startMs: s2, endMs: s2 + 3_600_000, allDay: false });
    await a.rpc("set_reminder", { event_id: ctl, minutes_before: 1, enabled: true });
    await skewReminderHlc(a, late, c0 - 3 * 86_400_000); // the writer's clock ran 3 days behind
    await setClock(b, c0);
    await settle(a, b);
    expect(remRows(b), "control: both reminders reached device 2").toHaveLength(2);
    await waitFor(() => notifications(b).some((n) => titleOf(n.summary) === "Control"), 240_000, "the control rings");
    await sleep(3000);
    expect(notifications(b).map((n) => titleOf(n.summary)), "only the control rang; the late arrival is silent, not 'missed'").toEqual(["Control"]);
  }, T);
});

