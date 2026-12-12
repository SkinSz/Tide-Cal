// Step B sync tests (TD-081; owner decisions 4a*, 2a): B26. Part of tests/stepb_sync_real_*.test.ts: the former single file,
// split so the real-time reminder waits run in parallel files (each test body is unchanged).
// REAL processes only: every device is a real backend over real Noise TCP and real SQLite
// (tests/real_sidecar.ts). Nothing here is an in-process stand-in.
// Seams: SEAMS.md S-1 (set_reminder at_time), S-2/S-3 (reminders.at_time, reminder_first_seen),
// S-4 (TIDE_TEST_CLOCK_OFFSET_MS).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import {
  mkDevice, setClock, setClockBefore, q, notifications, sleep, waitFor, settle, wholeDayInput, TZ_REAL,
} from "./helpers/stepb_real.ts";

guardProcess();
// TD-112: on-time reminders read "<title> is tomorrow" / "<title> starts in ..."; compare by title to keep which-rang intent.
const titleOf = (s: string): string => s.replace(/ (is tomorrow|starts .*)$/, "");
setTz(TZ_REAL);
const TAG = "stepb6";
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


describe("B26 (C.6 Recurring series) a time change to an existing series arriving late: per occurrence the same rule", () => {
  for (const kind of ["timed", "whole-day"] as const) {
    test(`B26: ${kind}: new time arrives after today's NEW moment -> today silent; next occurrence rings at the NEW time; the OLD time of the next occurrence does not ring`, async () => {
      const a = dev(`b26a${kind[0]}`), b = dev(`b26b${kind[0]}`);
      await ready(a, b);
      await pairDevices(a, b);
      await setClock(b, L(2027, 2, 28, 12, 0));
      let id: string; let newNext: number; let oldNext: number; let lateAt: number;
      if (kind === "timed") {
        const mkTimed = (h: number, mi: number) => ({ title: "Daily", description: "", startMs: L(2027, 3, 1, h, mi), endMs: L(2027, 3, 1, h + 1, mi), allDay: false });
        id = await newEvent(a, { ...mkTimed(21, 0), recurrenceRule: "FREQ=DAILY" });
        await a.rpc("set_reminder", { event_id: id, minutes_before: 15, enabled: true }); // old moment 20:45
        await settle(a, b);
        expect(remRows(b)).toHaveLength(1);
        expect(notesOf(b), "first arrival, all moments ahead: no note").toEqual([]);
        await a.rpc("update_event", { id, input: mkTimed(18, 30) }); // new moment 18:15, runs 18:30-19:30
        lateAt = L(2027, 3, 1, 19, 0); newNext = L(2027, 3, 2, 18, 15); oldNext = L(2027, 3, 2, 20, 45);
      } else {
        id = await newEvent(a, { ...wholeDayInput("Daily", 2027, 3, 2), recurrenceRule: "FREQ=DAILY" });
        await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" }); // old moment: day before 20:00
        await settle(a, b);
        expect(remRows(b)).toHaveLength(1);
        await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "19:00" }); // new moment 19:00
        lateAt = L(2027, 3, 1, 19, 30); newNext = L(2027, 3, 2, 19, 0); oldNext = L(2027, 3, 2, 20, 0);
      }
      await setClock(b, lateAt); // device 2 comes back after the new moment of today's occurrence
      await settle(a, b);
      await waitFor(() => notesOf(b).length > 0, 20_000, "the new late key was noted at the late apply time");
      await sleep(1500);
      const lateNotes = notesOf(b);
      expect(lateNotes.length, "exactly ONE note: today's occurrence with the new, already passed time").toBe(1);
      expect(lateNotes[0]!.first_seen_ms).toBeGreaterThanOrEqual(lateAt);
      expect(lateNotes[0]!.first_seen_ms).toBeLessThan(lateAt + 120_000);
      expect(lateNotes[0]!.schedule_key).toContain(kind === "timed" ? "#20270301T183000" : "#20270302T000000");
      await sleep(1000);
      expect(summaries(b), "today's occurrence with the new (past) moment: silent; the old moment must not ring either").toEqual([]);
      const before = noteMap(b);

      await setClockBefore(b, newNext);
      await waitFor(() => summaries(b).length >= 1, 200_000, "next occurrence rings at the NEW time");
      await sleep(2000);
      expect(summaries(b)).toEqual(["Daily"]);
      await setClock(b, oldNext - 20_000); // the OLD time of the same occurrence
      await sleep(40_000);
      expect(summaries(b), "the old moment does not ring").toEqual(["Daily"]);
      for (const [k, v] of Object.entries(noteMap(b))) expect(before[k], "no note changed or added").toBe(v);
    }, 300_000);
  }
});
