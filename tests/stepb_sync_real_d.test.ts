// Step B sync tests (TD-081; owner decisions 4a*, 2a): B23 B24. Part of tests/stepb_sync_real_*.test.ts: the former single file,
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
const TAG = "stepb4";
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

// =============================================================================================
// Added after the owner's approval of 2026-11-24 (C.3, C.6 "When the note is written", "Deliberate",
// "Recurring series", C.13). Real backends over real Noise TCP. The device under test (b) gets its own
// clock with setClock BEFORE the sync, so the apply-time note carries that clock (SEAMS S-3/S-4).
// =============================================================================================
type Note = { schedule_key: string; first_seen_ms: number; ends_at_ms: number };
const notesOf = (d: RealSidecar): Note[] => {
  try { return q<Note>(d, "SELECT schedule_key, first_seen_ms, ends_at_ms FROM reminder_first_seen ORDER BY schedule_key"); } catch { return []; }
};
const noteMap = (d: RealSidecar): Record<string, number> => Object.fromEntries(notesOf(d).map((n) => [n.schedule_key, n.first_seen_ms]));
const summaries = (d: RealSidecar): string[] => notifications(d).map((n) => titleOf(n.summary));


describe("B23 (C.6/C.13) a synced change applied BEFORE its moment, then a real restart: ON TIME if the restart ends before the moment, MISSED if after; note never changes", () => {
  test("B23: device 2 clock 20:00; whole-day and timed reminders arrive by sync; restart at 21:29:20 -> 21:00 ones MISSED at once, 21:30 ones ring on time; notes unchanged", async () => {
    const a = dev("b23a"), b = dev("b23b");
    await ready(a, b);
    await pairDevices(a, b);
    const mk = async (title: string, input: Record<string, unknown>, rem: Record<string, unknown>): Promise<void> => {
      const id = await newEvent(a, input);
      await a.rpc("set_reminder", { event_id: id, enabled: true, ...rem });
    };
    // whole-day on 2 Mar -> moment 1 Mar at the given time
    await mk("WD-miss", wholeDayInput("WD-miss", 2027, 3, 2), { minutes_before: 0, at_time: "21:00" });
    await mk("WD-on", wholeDayInput("WD-on", 2027, 3, 2), { minutes_before: 15, at_time: "21:30" }); // 15 ignored (C.3)
    const timed = (title: string, h: number, mi: number) => ({ title, description: "", startMs: L(2027, 3, 1, h, mi), endMs: L(2027, 3, 1, h + 1, mi), allDay: false });
    await mk("T-miss", timed("T-miss", 21, 15), { minutes_before: 15 }); // moment 21:00, event runs till 22:15
    await mk("T-on", timed("T-on", 21, 45), { minutes_before: 15 });     // moment 21:30
    await setClock(b, L(2027, 3, 1, 20, 0));
    await settle(a, b);
    expect(remRows(b), "control: all four reminders arrived").toHaveLength(4);
    await sleep(1500);
    expect(notesOf(b), "all four moments were still ahead at apply: NO notes").toEqual([]);
    expect(summaries(b), "nothing yet at 20:00").toEqual([]);

    await setClockBefore(b, L(2027, 3, 1, 21, 30)); // device 2 was down over 21:00 and restarts a safe lead before 21:30
    await waitFor(() => summaries(b).length >= 3, 120_000, "two missed at once, then the 21:30 pair");
    await sleep(2500);
    const s = summaries(b);
    expect(s.slice().sort(), "21:00 ones are MISSED (not silent); 21:30 ones are on time").toEqual(
      ["Missed reminder: T-miss", "Missed reminder: WD-miss", "T-on", "WD-on"].sort());
    expect(notesOf(b), "the restart, the checks and the missed delivery wrote no note").toEqual([]);
  }, T);
});


describe("B24 (C.6 Deliberate) offline device receives a reminder after its moment while the appointment still runs -> NEVER shown", () => {
  test("B24: multi-day whole-day event and a running timed event synced in late stay silent (not on time, not missed), also after a restart; a control rings", async () => {
    const a = dev("b24a"), b = dev("b24b");
    await ready(a, b);
    await pairDevices(a, b);
    // device 2 is "offline": it does not sync while device 1 creates everything
    const trip = await newEvent(a, { title: "Trip", description: "", startMs: L(2027, 3, 1), endMs: L(2027, 3, 4), allDay: true }); // 1-3 Mar, moment 28 Feb 21:00
    await a.rpc("set_reminder", { event_id: trip, minutes_before: 0, enabled: true, at_time: "21:00" });
    const run = await newEvent(a, { title: "Running", description: "", startMs: L(2027, 3, 2, 11), endMs: L(2027, 3, 2, 13), allDay: false }); // moment 10:45, running at 12:00
    await a.rpc("set_reminder", { event_id: run, minutes_before: 15, enabled: true });
    const ctl = await newEvent(a, { title: "Control", description: "", startMs: L(2027, 3, 2, 12, 16), endMs: L(2027, 3, 2, 13), allDay: false }); // moment 12:01
    await a.rpc("set_reminder", { event_id: ctl, minutes_before: 15, enabled: true });
    await setClockBefore(b, L(2027, 3, 2, 12, 1), 120_000); // reconnects at 11:59 on 2 Mar: Trip and Running are past, their appointments run; the control (12:01) is still ahead
    await syncOnce(b, a); await syncOnce(a, b); await syncOnce(b, a);
    expect(remRows(b).length, "control: all three reminders arrived").toBe(3);
    const late = notesOf(b);
    expect(late.length, "exactly the two late keys (Trip, Running) have a note; the control (future moment) has none").toBe(2);
    for (const n of late) expect(n.first_seen_ms).toBeGreaterThanOrEqual(L(2027, 3, 2, 11, 59));
    await waitFor(() => summaries(b).includes("Control"), 200_000, "the control rings at 12:01");
    await sleep(3000);
    expect(summaries(b), "only the control rang: no 'Missed reminder', nothing for Trip or Running").toEqual(["Control"]);
    await setClock(b, L(2027, 3, 2, 12, 5, 0)); // restart while both appointments still run
    await sleep(3000);
    expect(summaries(b), "still silent after a restart").toEqual(["Control"]);
    expect(noteMap(b), "restart wrote or changed no note").toEqual(Object.fromEntries(late.map((n) => [n.schedule_key, n.first_seen_ms])));
  }, T);
});
