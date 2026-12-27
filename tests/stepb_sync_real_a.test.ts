// Step B sync tests (TD-081; owner decisions 4a*, 2a): B7 B8 B9 B4b B30r. Part of tests/stepb_sync_real_*.test.ts: the former single file,
// split so the real-time reminder waits run in parallel files (each test body is unchanged).
// REAL processes only: every device is a real backend over real Noise TCP and real SQLite
// (tests/real_sidecar.ts). Nothing here is an in-process stand-in.
// Seams: SEAMS.md S-1 (set_reminder at_time), S-2/S-3 (reminders.at_time, reminder_first_seen),
// S-4 (TIDE_TEST_CLOCK_OFFSET_MS).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import {
  mkDevice, setClock, setClockBefore, stopKeep, startAgain, openDb, q, notifications, sleep, waitFor, syncOnce, settle, wholeDayInput, TZ_REAL,
} from "./helpers/stepb_real.ts";

guardProcess();
// TD-112: on-time reminders read "<title> is tomorrow" / "<title> starts in ..."; compare by title to keep which-rang intent.
const titleOf = (s: string): string => s.replace(/ (is tomorrow|starts .*)$/, "");
setTz(TZ_REAL);
const TAG = "stepb1";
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
describe("B7 whole-day reminder travels between two real devices", () => {
  test("B7: device 1 creates event + reminder 21:30; device 2 holds 21:30 and rings at its own 21:30; device 2's edit reaches device 1", async () => {
    const a = dev("b7a"), b = dev("b7b");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Party", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:30" });
    await settle(a, b);
    expect(q(b, "SELECT 1 FROM events WHERE event_id = ?", id), "control: the event arrived").toHaveLength(1);
    expect(remRows(b).map((r) => [r.entity_id, r.at_time]), "device 2's row holds the time").toEqual([[id, "21:30"]]);
    expect((await b.rpc("get_reminder", { event_id: id })).atTime).toBe("21:30");

    await setClockBefore(b, L(2027, 3, 1, 21, 30)); // device 2's own clock: a safe lead before ITS 21:30
    await waitFor(() => notifications(b).length >= 1, 180_000, "device 2 rings at 21:30 of its own clock");
    expect(notifications(b)[0]).toEqual({ summary: "Party is tomorrow", body: "Starts 2027-03-02" }); // on time, date only
    await sleep(1500);
    expect(notifications(b), "once").toHaveLength(1);

    await b.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "22:15" });
    await settle(b, a);
    expect((await a.rpc("get_reminder", { event_id: id })).atTime, "device 1 follows").toBe("22:15");
    expect(remRows(a).map((r) => r.at_time)).toEqual(["22:15"]);
  }, T);

  test("B7: edits one after the other (synced in between) -> both devices end with the SAME whole value, the later writer's", async () => {
    const a = dev("b7e"), b = dev("b7f");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Seq", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settle(a, b);
    expect(remRows(b), "control: the reminder arrived").toHaveLength(1);
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await settle(a, b);
    expect(remRows(b)[0]!.at_time, "control: device 2 follows the first edit").toBe("21:00");
    await b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await settle(a, b);
    const ra = remRows(a), rb = remRows(b);
    expect(ra).toHaveLength(1);
    expect(rb).toHaveLength(1);
    const pick = (r: { minutes_before: number; at_time: string | null }): string => `${r.minutes_before}|${r.at_time}`;
    expect(pick(ra[0]!), "device 1 holds the later writer's whole value").toBe("5|22:00");
    expect(pick(rb[0]!), "both devices hold the same value").toBe(pick(ra[0]!));
  }, T);

  /** Two devices edit one reminder while offline from each other, then sync until quiet. */
  async function concurrentOffline(tagA: string, tagB: string) {
    const a = dev(tagA), b = dev(tagB);
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Race", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settle(a, b);
    expect(remRows(b), "control: the reminder arrived").toHaveLength(1);
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await settle(a, b);
    await settle(a, b);
    const ra = remRows(a), rb = remRows(b);
    expect(ra).toHaveLength(1);
    expect(rb).toHaveLength(1);
    const pick = (r: { minutes_before: number; at_time: string | null }): string => `${r.minutes_before}|${r.at_time}`;
    return { pa: pick(ra[0]!), pb: pick(rb[0]!) };
  }

  test("B7: concurrent OFFLINE edit: each device holds ONE writer's whole value, never minutes from one writer and the time from the other", async () => {
    const { pa, pb } = await concurrentOffline("b7g", "b7h");
    const whole = ["0|21:00", "5|22:00"];
    expect(whole, "device 1: one writer's whole value").toContain(pa);
    expect(whole, "device 2: one writer's whole value").toContain(pb);
  }, T);

  // TD-070 (batch A1, amended DC-03/DC-14): two devices edit one reminder offline from each other. While the
  // conflict is open each device keeps its OWN whole value, both devices hold the SAME open conflict record (the
  // same two changes), and after ONE resolution both devices hold the SAME chosen value and the conflict is closed.
  test("B7 (TD-070): concurrent OFFLINE edit of one reminder on both devices -> the same conflict record on both devices; after one resolution both hold the SAME value", async () => {
    const a = dev("b7c"), b = dev("b7d");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Race", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settle(a, b);
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await settle(a, b);
    await settle(a, b);
    const open = (d: RealSidecar) => q<any>(d, "SELECT c.entity_id, c.field_path, group_concat(p.change_id) ids FROM conflicts c JOIN conflict_participants p USING (conflict_id) WHERE c.status = 'unresolved' GROUP BY c.conflict_id")
      .map((r) => `${r.entity_id}|${r.field_path}|${String(r.ids).split(",").sort().join(",")}`);
    const pick = (d: RealSidecar): string => { const r = remRows(d); expect(r).toHaveLength(1); return `${r[0]!.minutes_before}|${r[0]!.at_time}`; };
    expect(open(a), "device 1 holds exactly one open conflict about this reminder").toHaveLength(1);
    expect(open(b), "device 2 holds the SAME open conflict record (same two changes)").toEqual(open(a));
    expect(open(a)[0]!.split("|")[2]!.split(","), "two changes in the record").toHaveLength(2);
    expect(pick(a), "device 1 keeps its own whole value while the conflict is open").toBe("0|21:00");
    expect(pick(b), "device 2 keeps its own whole value while the conflict is open").toBe("5|22:00");
    const list = await a.rpc("list_conflicts", {});
    expect(list.conflicts).toHaveLength(1);
    await a.rpc("resolve_conflict", { conflict_id: list.conflicts[0].conflict_id, option: { kind: "keep_mine" } });
    await settle(a, b);
    await settle(a, b);
    expect(open(a), "closed on device 1").toEqual([]);
    expect(open(b), "closed on device 2 by the resolution change itself").toEqual([]);
    expect(pick(a), "device 1 holds the chosen value").toBe("0|21:00");
    expect(pick(b), "device 2 holds the SAME chosen value").toBe("0|21:00");
  }, T);
});


// ---------------------------------------------------------------------------------------------
describe("B8 the time survives a restart (rebuilt from history); first-seen notes are local", () => {
  test("B8: restart with the reminder row deleted -> row rebuilt with its time; first-seen note survives unchanged; a fresh third peer gets the time via history and keeps its OWN note", async () => {
    const a = dev("b8a"), b = dev("b8b"), c = dev("b8c");
    await ready(a, b, c);
    await pairDevices(a, b);
    await pairDevices(b, c);
    const id = await newEvent(a, wholeDayInput("Hist", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:30" });
    await setClock(b, L(2027, 3, 1, 22, 0)); // device 2 learns of it AFTER its moment (21:30): a late key, so it gets a note
    await settle(a, b);
    await setClock(c, L(2027, 3, 2, 12, 0)); // device 3 later still (the event runs on 2 Mar): its own note is recognisable
    await settle(b, c);
    expect(q(b, "SELECT 1 FROM events WHERE event_id = ?", id), "control: event reached device 2").toHaveLength(1);

    await waitFor(() => { try { return q(b, "SELECT 1 FROM reminder_first_seen").length > 0; } catch { return false; } }, 20_000, "device 2 noted when it first saw the key");
    const noteB = q(b, "SELECT schedule_key, first_seen_ms FROM reminder_first_seen")[0]!;

    await stopKeep(b);
    { const db = openDb(b, false); db.prepare("DELETE FROM reminders").run(); db.close(); }
    await startAgain(b);
    expect(remRows(b).map((r) => r.at_time), "row rebuilt from stored history, time included").toEqual(["21:30"]);
    const noteB2 = q(b, "SELECT schedule_key, first_seen_ms FROM reminder_first_seen WHERE schedule_key = ?", noteB.schedule_key);
    expect(noteB2, "the first-seen note survived the restart").toHaveLength(1);
    expect(noteB2[0]!.first_seen_ms, "and was not rewritten").toBe(noteB.first_seen_ms);

    await waitFor(() => { try { return q(c, "SELECT 1 FROM reminder_first_seen").length > 0; } catch { return false; } }, 20_000, "device 3 noted the key");
    expect(remRows(c).map((r) => r.at_time), "device 3 got the time through history").toEqual(["21:30"]);
    const noteC = q(c, "SELECT schedule_key, first_seen_ms FROM reminder_first_seen")[0]!;
    expect(noteC.schedule_key, "same occurrence key on every device").toBe(noteB.schedule_key);
    expect(noteC.first_seen_ms, "but device 3's note is its OWN (its clock is 14 hours later), never copied from device 2").toBeGreaterThan(noteB.first_seen_ms + 12 * 3_600_000);
  }, T);
});


// ---------------------------------------------------------------------------------------------
describe("B9 malformed at_time injected as foreign history is ignored", () => {
  async function scenario(tamper: (changeIds: string[], db: import("better-sqlite3").Database) => void, nBad: number) {
    const a = dev("b9a"), b = dev("b9b");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, wholeDayInput("Bad", 2027, 3, 2));
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settle(a, b);
    expect(remRows(b), "control: the valid first change arrived").toHaveLength(1);
    for (let i = 0; i < nBad; i++) await a.rpc("set_reminder", { event_id: id, minutes_before: i + 1, enabled: true, at_time: "21:00" });
    await stopKeep(a);
    const db = openDb(a, false);
    const ids = (db.prepare("SELECT change_id FROM changes WHERE entity_type='reminder' ORDER BY local_seq DESC LIMIT ?").all(nBad) as Array<{ change_id: string }>).map((r) => r.change_id);
    expect(ids, "precondition: the changes to tamper with exist").toHaveLength(nBad);
    tamper(ids, db);
    db.close();
    await startAgain(a);
    await settle(a, b);
    return { a, b, id };
  }
  const setPayload = (db: import("better-sqlite3").Database, changeId: string, minutes: number, extra: Record<string, unknown>): void => {
    db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(
      JSON.stringify({ value: { minutes_before: minutes, enabled: 1, ...extra } }), changeId);
  };

  test("B9-control (regression guard, passes today): a malformed minutes_before is ignored: kept in history, row unchanged, later change continues", async () => {
    const { a, b, id } = await scenario((ids, db) => { setPayload(db, ids[0]!, 1, { minutes_before: "abc" }); }, 1);
    expect(remRows(b).map((r) => [r.minutes_before, r.at_time ?? null])[0]![0]).toBe(0);
    expect(q(b, "SELECT 1 FROM changes WHERE entity_type='reminder'").length, "kept in history").toBeGreaterThanOrEqual(2);
    await a.rpc("set_reminder", { event_id: id, minutes_before: 7, enabled: true });
    await settle(a, b);
    expect(remRows(b)[0]!.minutes_before, "later changes continue").toBe(7);
    expect((await b.rpc("device_info")).device_id, "no crash").toBeTruthy();
  }, T);

  test("B9: at_time '25:00', '8:00', a number and an array: each whole change is ignored (kept in history, row unchanged, no crash); a later valid change applies", async () => {
    const bad: unknown[] = ["25:00", "8:00", 2030, ["20:00"]];
    const { a, b, id } = await scenario((ids, db) => { ids.forEach((cid, i) => setPayload(db, cid, i + 1, { at_time: bad[i] })); }, 4);
    const row = remRows(b);
    expect(row, "one row").toHaveLength(1);
    expect(row[0]!.at_time, "the valid first change's time arrived").toBe("20:00");
    expect([row[0]!.minutes_before, row[0]!.at_time], "unchanged by any of the four (half-applied values would show minutes 1-4)").toEqual([0, "20:00"]);
    expect(q(b, "SELECT 1 FROM changes WHERE entity_type='reminder'").length, "all kept in history").toBeGreaterThanOrEqual(5);
    expect((await b.rpc("device_info")).device_id, "no crash").toBeTruthy();
    await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "22:00" });
    await settle(a, b);
    expect(remRows(b)[0]!.at_time, "later changes continue").toBe("22:00");
  }, T);
});


// ---------------------------------------------------------------------------------------------
describe("B4b (4a*) wall-clock independence: a skewed writer clock changes nothing", () => {
  for (const [label, skew] of [["far in the future", 400 * 86_400_000], ["far in the past", -400 * 86_400_000]] as const) {
    test(`B4b: a synced change whose HLC (the writer's clock) is ${label} -> case (ii): MISSED once when this device was off over the moment`, async () => {
      const a = dev("b4a"), b = dev("b4b");
      await ready(a, b);
      await pairDevices(a, b);
      const id = await newEvent(a, wholeDayInput("Skew", 2027, 3, 2));
      await a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
      await skewReminderHlc(a, id, L(2027, 3, 1, 12, 0) + skew);
      await settle(a, b);
      const row = remRows(b);
      expect(row.map((r) => r.at_time), "control: the reminder reached device 2").toEqual(["20:00"]);
      expect(Math.abs(row[0]!.updated_hlc - Date.now()), "precondition: the carried HLC really is far from this device's clock").toBeGreaterThan(200 * 86_400_000);
      await setClock(b, L(2027, 3, 1, 22, 0)); // device 2 was off over 20:00 and starts at 22:00
      await waitFor(() => notifications(b).length >= 1, 30_000, "delivered once");
      await sleep(2000);
      expect(notifications(b)).toEqual([{ summary: "Missed reminder: Skew", body: "Was due 2027-03-02" }]);
    }, T);
  }
});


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


describe("B30r (owner's test, real backend) moment passed during downtime; a title-only change arrives by sync right after the restart -> no note, MISSED once", () => {
  // The order "title change applied BEFORE the first check" cannot be forced deterministically with a real process
  // (the backend checks on its own 300 ms timer from the moment it starts); the engine test B30 controls that order.
  // This test proves the outcome the owner wants whatever the order: exactly one MISSED notification and no note.
  test("B30r: timed", async () => {
    const a = dev("b30a"), b = dev("b30b");
    await ready(a, b);
    await pairDevices(a, b);
    const id = await newEvent(a, { title: "Old", description: "", startMs: L(2027, 3, 1, 21, 15), endMs: L(2027, 3, 1, 22, 15), allDay: false });
    await a.rpc("set_reminder", { event_id: id, minutes_before: 15, enabled: true }); // moment 21:00
    await setClock(b, L(2027, 3, 1, 20, 0));
    await settle(a, b);
    expect(remRows(b), "control: arrived before its moment").toHaveLength(1);
    expect(notesOf(b), "known before its moment: no note").toEqual([]);
    await a.rpc("update_event", { id, input: { title: "New", description: "", startMs: L(2027, 3, 1, 21, 15), endMs: L(2027, 3, 1, 22, 15), allDay: false } });
    await setClock(b, L(2027, 3, 1, 21, 30)); // down over 21:00, restarts at 21:30; the appointment runs
    await syncOnce(b, a); await syncOnce(a, b); await syncOnce(b, a);
    expect(q(b, "SELECT title FROM events WHERE event_id = ?", id)[0]!.title, "control: the title change arrived").toBe("New");
    await waitFor(() => summaries(b).length >= 1, 30_000, "missed delivery");
    await sleep(2500);
    expect(summaries(b), "one MISSED notification (title Old or New depending on the order), not silent, not twice").toHaveLength(1);
    expect(summaries(b)[0], "MISSED").toMatch(/^Missed reminder: (Old|New)$/);
    expect(notesOf(b), "no note was written by the restart or the title change").toEqual([]);
  }, T);
});
