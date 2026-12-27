// Step B sync tests (TD-081; owner decisions 4a*, 2a): B25. Part of tests/stepb_sync_real_*.test.ts: the former single file,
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
const TAG = "stepb5";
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


describe("B25 (C.6 Recurring series) a series arriving after today's moment: today's occurrence silent, the next one ON TIME; restart keeps the notes", () => {
  for (const kind of ["timed", "whole-day"] as const) {
    test(`B25: ${kind} daily series synced in after today's moment (appointment may be running); notes for all in-window keys; restart before the next moment`, async () => {
      const a = dev(`b25a${kind[0]}`), b = dev(`b25b${kind[0]}`);
      await ready(a, b);
      await pairDevices(a, b);
      let id: string; let nextMoment: number; let applyAt: number;
      if (kind === "timed") {
        id = await newEvent(a, { title: "Daily", description: "", startMs: L(2027, 3, 1, 21), endMs: L(2027, 3, 1, 22), allDay: false, recurrenceRule: "FREQ=DAILY" });
        await a.rpc("set_reminder", { event_id: id, minutes_before: 15, enabled: true }); // moment 20:45 daily
        applyAt = L(2027, 3, 1, 21, 10); nextMoment = L(2027, 3, 2, 20, 45);
      } else {
        id = await newEvent(a, { ...wholeDayInput("Daily", 2027, 3, 2), recurrenceRule: "FREQ=DAILY" });
        await a.rpc("set_reminder", { event_id: id, minutes_before: 15, enabled: true, at_time: "20:00" }); // moment: day before at 20:00
        applyAt = L(2027, 3, 1, 21, 10); nextMoment = L(2027, 3, 2, 20, 0);
      }
      await setClock(b, applyAt);
      await settle(a, b);
      expect(remRows(b), "control: the reminder arrived").toHaveLength(1);
      await waitFor(() => notesOf(b).length > 0, 20_000, "the late occurrence was noted when the series was applied");
      await sleep(1500);
      const notes = notesOf(b);
      expect(notes.length, "exactly ONE note: today's occurrence (its time passed, it has not ended); all later occurrences have none").toBe(1);
      expect(notes[0]!.first_seen_ms, "the apply time on device 2's clock").toBeGreaterThanOrEqual(applyAt);
      expect(notes[0]!.first_seen_ms).toBeLessThan(applyAt + 120_000);
      expect(notes[0]!.schedule_key, "key names today's occurrence").toContain(kind === "timed" ? "#20270301T210000" : "#20270302T000000");
      await sleep(1000);
      expect(summaries(b), "today's occurrence: silent (neither on time nor missed)").toEqual([]);
      const before = noteMap(b);

      await setClockBefore(b, nextMoment); // restart between arrival and the next moment, a safe lead before it
      await waitFor(() => summaries(b).length >= 1, 200_000, "the next occurrence rings");
      await sleep(2500);
      expect(summaries(b), "next occurrence ON TIME (plain title), once").toEqual(["Daily"]);
      for (const [k, v] of Object.entries(noteMap(b))) expect(before[k], "restart changed no note and added none").toBe(v);
    }, T);
  }
});
