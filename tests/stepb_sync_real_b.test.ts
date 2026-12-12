// Step B sync tests (TD-081; owner decisions 4a*, 2a): B13 B3. Part of tests/stepb_sync_real_*.test.ts: the former single file,
// split so the real-time reminder waits run in parallel files (each test body is unchanged).
// REAL processes only: every device is a real backend over real Noise TCP and real SQLite
// (tests/real_sidecar.ts). Nothing here is an in-process stand-in.
// Seams: SEAMS.md S-1 (set_reminder at_time), S-2/S-3 (reminders.at_time, reminder_first_seen),
// S-4 (TIDE_TEST_CLOCK_OFFSET_MS).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import {
  mkDevice, setClock, setClockBefore, q, notifications, sleep, waitFor, syncOnce, settle, wholeDayInput, TZ_REAL,
} from "./helpers/stepb_real.ts";

guardProcess();
// TD-112: on-time reminders read "<title> is tomorrow" / "<title> starts in ..."; compare by title to keep which-rang intent.
const titleOf = (s: string): string => s.replace(/ (is tomorrow|starts .*)$/, "");
setTz(TZ_REAL);
const TAG = "stepb2";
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

async function newEvent(d: RealSidecar, input: Record<string, unknown>): Promise<string> {
  return (await d.rpc("create_event", { input })).id as string;
}

type RemRow = { member_id: string; entity_id: string; minutes_before: number; enabled: number; at_time: string | null; updated_hlc: number };
/** SELECT * so that the same helper also works before the column exists (at_time then reads as null). */
const remRows = (d: RealSidecar): RemRow[] =>
  q(d, "SELECT * FROM reminders ORDER BY member_id").map((r: any) => ({ ...r, at_time: r.at_time ?? null }));
/** Make the stored change record of this event's reminder carry another device's clock (a skewed peer). */

// ---------------------------------------------------------------------------------------------
describe("B13 two devices add a reminder offline on the same whole-day event", () => {
  test("B13: both survive; the dialog data is the lowest id on both; each rings at its own time", async () => {
    const a = dev("b13a"), b = dev("b13b");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Two", 2027, 3, 2));
    await settle(a, b);
    expect(q(b, "SELECT 1 FROM events WHERE event_id = ?", id), "control: event on both").toHaveLength(1);
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await b.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:01" });
    await settle(a, b);
    const ra = remRows(a), rb = remRows(b);
    expect(ra.map((r) => r.at_time).sort(), "union: both members on device 1").toEqual(["20:00", "20:01"]);
    expect(rb.map((r) => r.at_time).sort(), "and on device 2").toEqual(["20:00", "20:01"]);
    const lowest = ra[0]!;
    const ga = await a.rpc("get_reminder", { event_id: id }), gb = await b.rpc("get_reminder", { event_id: id });
    expect(ga.count).toBe(2);
    expect(ga.atTime, "dialog shows the lowest id").toBe(lowest.at_time);
    expect(gb.atTime, "same on the other device").toBe(lowest.at_time);

    await setClockBefore(a, L(2027, 3, 1, 20, 0));
    const seen: number[] = [];
    await waitFor(() => { while (seen.length < notifications(a).length) seen.push(Date.now()); return seen.length >= 2; }, 200_000, "both reminders ring");
    expect(seen[1]! - seen[0]!, "each at its own time: the second ring comes about a minute after the first").toBeGreaterThan(30_000);
    expect(notifications(a).map((n) => n.body)).toEqual(["Starts 2027-03-02", "Starts 2027-03-02"]);
  }, T);
});


// ---------------------------------------------------------------------------------------------
describe("B3 (case i, real) an appointment synced in after its moment stays silent", () => {
  test("B3: device 2 (clock 21:00, moment was 20:00) receives the appointment by sync -> silent, also after a restart; a control whose moment is still ahead rings", async () => {
    const a = dev("b3a"), b = dev("b3b");
    await ready(a, b);
    await pairDevices(a, b);
    const late = await newEvent(a, wholeDayInput("Late", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: late, minutes_before: 0, enabled: true, at_time: "20:00" });
    const ctl = await newEvent(a, wholeDayInput("Control", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: ctl, minutes_before: 0, enabled: true, at_time: "21:01" });
    await setClockBefore(b, L(2027, 3, 1, 21, 1), 120_000); // device 2 starts at 20:59, a safe lead before the control (21:01); the 20:00 one is long past
    await syncOnce(b, a); await syncOnce(a, b); await syncOnce(b, a);
    expect(remRows(b).map((r) => r.at_time).sort(), "control: both reminders arrived").toEqual(["20:00", "21:01"]);
    await waitFor(() => notifications(b).length >= 1, 200_000, "the control rings at 21:01");
    await sleep(3000);
    expect(notifications(b).map((n) => titleOf(n.summary)), "only the control rang; the late one is silent, not 'missed'").toEqual(["Control"]);
    await setClock(b, L(2027, 3, 1, 21, 5, 0)); // restart
    await sleep(3000);
    expect(notifications(b).map((n) => titleOf(n.summary)), "still silent after a restart").toEqual(["Control"]);
  }, T);
});

