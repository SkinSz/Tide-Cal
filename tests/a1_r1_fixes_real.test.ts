// Batch A1, blind review r1 fixes, on REAL devices (real backends, real Noise TCP, real SQLite).
// Scenarios are the reviewer's probes (r1b) made strict. [R1-B1] .. [R1-m8] name the review finding.
//   B1  keeping "no reminder" must replay the reminder removal, never delete the appointment  (DC-03 4.4, design 6.3, 6.5)
//   M1  a separate appointment deleted on one device and edited on another can be kept         (design 8.3, 8.5, 6.5 W1)
//   M2  a renamed then cancelled date must not come back as an appointment                      (design 8.1, 8.4, N4(a); DC-12)
//   m2  clearReminder against a stored unsuperseded delete follows W1                           (design 6.5 W1, 7.3, DC-22)
//   m7  a failing start-up back-fill must stop the start before sync                            (design 6.9)
//   m8  not testable without a fault seam (see the note at the end of the file)
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, openDb, q, startAgain, stopKeep } from "./helpers/stepb_real.ts";
import {
  RID_1, RULE0, RULE_BIWEEKLY, START, HOUR, expectSameState, expectSameRecords, hasEvent, hasSeries, keepMine,
  keepVersionOf, listConflicts, makeTrio, noOpenConflicts, openKeys, reminderMinutes, seedPlain, seedSeries, sepEvents,
  setReminder, settleLine, stateOf, titlesOf, eventTitle, type Trio,
} from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "a1r1";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const trio = (tag: string): Promise<Trio> => makeTrio(bundle, live, tag);
const T = 600_000;

const changeIds = (d: RealSidecar): Set<string> => new Set(q<{ change_id: string }>(d, "SELECT change_id FROM changes").map((r) => r.change_id));
/** Changes a device stored after `before` was taken (what a user action wrote). */
const newChanges = (d: RealSidecar, before: Set<string>) =>
  q<{ change_id: string; entity_type: string; entity_id: string; field_path: string; operation: string }>(
    d, "SELECT change_id, entity_type, entity_id, field_path, operation FROM changes ORDER BY local_seq",
  ).filter((c) => !before.has(c.change_id));
/** The resolution may write only reminder changes: no event or series change at all, and no `*` remove. */
function expectReminderOnly(writes: ReturnType<typeof newChanges>, label: string): void {
  expect(writes.length, `${label}: the resolution wrote a change`).toBeGreaterThan(0);
  for (const w of writes) {
    expect(w.entity_type, `${label}: ${w.entity_type} ${w.field_path} ${w.operation} must be a reminder change`).toBe("reminder");
    expect(w.field_path, `${label}: no whole-entity (*) change`).not.toBe("*");
  }
}
const memberOf = (d: RealSidecar, evId: string): string => q<any>(d, "SELECT member_id FROM reminders WHERE entity_id = ? ORDER BY member_id", evId)[0].member_id;

// ---------------------------------------------------------------------------------------------
describe("[R1-B1] choosing a reminder state in a reminder conflict never deletes the appointment", () => {
  /** Baseline reminder 10 everywhere; A changes it to 20 while B removes it; every device holds the one record. */
  async function conflictOver(t: Trio, id: string): Promise<{ field: string; conflictId: string }> {
    await setReminder(t.a, id, 10);
    await settleLine(t);
    const member = memberOf(t.a, id);
    await setReminder(t.a, id, 20);
    await t.b.rpc("clear_reminder", { event_id: id });
    await settleLine(t);
    const field = `reminders.${member}`;
    for (const d of t.all) expect(openKeys(d).length, `${d.name}: ONE open record`).toBe(1);
    const mine = (await listConflicts(t.b)).filter((c) => c.entity_id === id && c.field_path === field);
    expect(mine, "B lists the reminder record").toHaveLength(1);
    return { field, conflictId: mine[0]!.conflict_id };
  }

  test("plain appointment: B keeps 'no reminder': the appointment stays on all devices, no reminder anywhere, one reminder-only change", async () => {
    const t = await trio("b1a");
    const id = await seedPlain(t);
    const { conflictId } = await conflictOver(t, id);
    const before = changeIds(t.b);
    await keepMine(t.b, conflictId);
    expectReminderOnly(newChanges(t.b, before), "B");
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, id), `${d.name}: the appointment is still there`).toBe(true);
      expect(reminderMinutes(d, id), `${d.name}: no reminder`).toEqual([]);
    }
    await noOpenConflicts(t, "after resolution");
    expectSameState(t, "after resolution");
  }, T);

  test("repeating appointment: B keeps 'no reminder': appointment AND series stay on all devices, no reminder anywhere", async () => {
    const t = await trio("b1b");
    const s = await seedSeries(t); // reminder 10 settled everywhere
    const member = s.memberId;
    await setReminder(t.a, s.evId, 20);
    await t.b.rpc("clear_reminder", { event_id: s.evId });
    await settleLine(t);
    const field = `reminders.${member}`;
    const rec = (await listConflicts(t.b)).filter((c) => c.entity_id === s.evId && c.field_path === field);
    expect(rec, "B lists the reminder record").toHaveLength(1);
    const before = changeIds(t.b);
    await keepMine(t.b, rec[0]!.conflict_id);
    expectReminderOnly(newChanges(t.b, before), "B");
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, s.evId), `${d.name}: the appointment is still there`).toBe(true);
      expect(hasSeries(d, s.sid), `${d.name}: its repeat is still there`).toBe(true);
      expect(reminderMinutes(d, s.evId), `${d.name}: no reminder`).toEqual([]);
    }
    await noOpenConflicts(t, "after resolution");
    expectSameState(t, "after resolution");
  }, T);

  test("reverse, plain: B keeps A's 20 minute reminder: it shows on every device, the appointment stays, one reminder-only change", async () => {
    const t = await trio("b1c");
    const id = await seedPlain(t);
    const { conflictId } = await conflictOver(t, id);
    const before = changeIds(t.b);
    await keepVersionOf(t.b, conflictId, t.a);
    expectReminderOnly(newChanges(t.b, before), "B");
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, id), `${d.name}: the appointment is still there`).toBe(true);
      expect(reminderMinutes(d, id), `${d.name}: the 20 minute reminder`).toEqual([20]);
    }
    await noOpenConflicts(t, "after resolution");
    expectSameState(t, "after resolution");
  }, T);

  test("reverse, repeating: A keeps its own 20 minute reminder: it shows on every device, appointment and series stay", async () => {
    const t = await trio("b1d");
    const s = await seedSeries(t);
    await setReminder(t.a, s.evId, 20);
    await t.b.rpc("clear_reminder", { event_id: s.evId });
    await settleLine(t);
    const rec = (await listConflicts(t.a)).filter((c) => c.entity_id === s.evId && c.field_path === `reminders.${s.memberId}`);
    expect(rec, "A lists the reminder record").toHaveLength(1);
    const before = changeIds(t.a);
    await keepMine(t.a, rec[0]!.conflict_id);
    expectReminderOnly(newChanges(t.a, before), "A");
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, s.evId), `${d.name}: appointment`).toBe(true);
      expect(hasSeries(d, s.sid), `${d.name}: series`).toBe(true);
      expect(reminderMinutes(d, s.evId), `${d.name}: the 20 minute reminder`).toEqual([20]);
    }
    await noOpenConflicts(t, "after resolution");
    expectSameState(t, "after resolution");
  }, T);
});

// ---------------------------------------------------------------------------------------------
describe("[R1-M1] a separate appointment deleted on one device and edited on another", () => {
  /** A weekly series; C renames the second Monday; A moves to every other Monday so that date becomes its own appointment. */
  async function withSeparate(t: Trio) {
    await t.a.rpc("create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 } });
    await settleLine(t);
    const sid = (await t.c.rpc("list_series"))[0].seriesId as string;
    await t.c.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settleLine(t);
    const seps = sepEvents(t.c);
    expect(seps, "C holds one separate appointment").toHaveLength(1);
    for (const d of t.all) expect(sepEvents(d), `${d.name} holds the same separate appointment`).toEqual(seps);
    const sep = q<any>(t.c, "SELECT * FROM events WHERE event_id = ?", seps[0]!)[0];
    const inp = (title: string) => ({ id: sep.event_id, input: { title, description: sep.description, startMs: sep.utc_start_ms, endMs: sep.utc_end_ms, allDay: sep.all_day === 1 } });
    return { id: sep.event_id as string, inp };
  }
  async function conflictOnSeparate(t: Trio, id: string, inp: (title: string) => any) {
    await t.a.rpc("delete_event", { id });
    await t.c.rpc("update_event", inp("Mine"));
    await settleLine(t);
    for (const d of t.all) expect(openKeys(d).length, `${d.name}: one open record`).toBeGreaterThan(0);
    expectSameRecords(t.all, "records while open");
  }

  test("C keeps its edit: it succeeds, the appointment exists everywhere with C's title, no record stays open, a further edit by C succeeds", async () => {
    const t = await trio("m1a");
    const { id, inp } = await withSeparate(t);
    await conflictOnSeparate(t, id, inp);
    const mine = (await listConflicts(t.c)).filter((c) => c.entity_id === id);
    expect(mine.length, "C lists a record about the appointment").toBeGreaterThan(0);
    for (const rec of mine) await keepMine(t.c, rec.conflict_id); // must not throw (probe: "Decide the other differences first")
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, id), `${d.name}: the appointment exists`).toBe(true);
      expect(eventTitle(d, id), `${d.name}: C's title`).toBe("Mine");
    }
    await noOpenConflicts(t, "after keep mine");
    expectSameState(t, "after keep mine");
    await t.c.rpc("update_event", inp("Mine again")); // must not throw
    await settleLine(t);
    for (const d of t.all) expect(eventTitle(d, id), `${d.name}: the further edit`).toBe("Mine again");
    await noOpenConflicts(t, "after the further edit");
  }, T);

  test("C keeps the delete: the appointment is gone on every device and nothing stays open", async () => {
    const t = await trio("m1b");
    const { id, inp } = await withSeparate(t);
    await conflictOnSeparate(t, id, inp);
    for (const rec of (await listConflicts(t.c)).filter((c) => c.entity_id === id)) await keepVersionOf(t.c, rec.conflict_id, t.a);
    await settleLine(t);
    for (const d of t.all) expect(hasEvent(d, id), `${d.name}: gone`).toBe(false);
    await noOpenConflicts(t, "after keep the delete");
    expectSameState(t, "after keep the delete");
  }, T);
});

// ---------------------------------------------------------------------------------------------
test("[R1-M2] a date renamed, then cancelled, then excluded by a rule change is not an appointment on any device, and the cancel is honoured", async () => {
  const t = await trio("m2");
  await t.a.rpc("create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 } });
  const sid = (await t.a.rpc("list_series"))[0].seriesId as string;
  await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
  await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
  const res = await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
  await settleLine(t);
  expect(res.separated ?? 0, "the saving user is not told a date became an appointment").toBe(0);
  for (const d of t.all) {
    expect(sepEvents(d), `${d.name}: no separate appointment`).toEqual([]);
    expect((await titlesOf(d)).filter((x) => x.endsWith("=Dentist")), `${d.name}: no live "Dentist" appointment`).toEqual([]);
    const ov = q<any>(d, "SELECT cancelled FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?", sid, RID_1);
    for (const o of ov) expect(o.cancelled, `${d.name}: the date stays cancelled`).toBe(1);
  }
  await noOpenConflicts(t, "cancelled date");
  expectSameState(t, "cancelled date");
}, T);

// ---------------------------------------------------------------------------------------------
describe("[R1-m2] clearReminder against a stored delete that nothing supersedes follows the restore rule (W1)", () => {
  /** Appointment (repeating) with reminder 10 everywhere. A deletes it while C edits its title (offline); the line
   *  A - B - C is settled. B (relay) holds the delete and, holding it back (7.3), still shows the appointment. */
  async function heldDelete(t: Trio) {
    const s = await seedSeries(t);
    await t.a.rpc("delete_event", { id: s.evId });
    const evs = (await t.c.rpc("list_events", { from_ms: null, to_ms: null })) as any[];
    const cur = evs.find((e) => (e.event_id ?? e.id) === s.evId) ?? evs[0];
    await t.c.rpc("update_event", { id: s.evId, input: { title: "Edited on C", description: cur.description, startMs: cur.startMs, endMs: cur.endMs, allDay: cur.allDay } });
    await settleLine(t);
    return s;
  }
  /** A repeating appointment never exists without its repeat (and the reverse), on any device, at any time. */
  const wholeOrAbsent = (d: RealSidecar, s: { evId: string; sid: string }, label: string) =>
    expect(hasEvent(d, s.evId), `${label}: ${d.name} shows the appointment iff it shows its repeat`).toBe(hasSeries(d, s.sid));

  test("while the record is open the deleting device shows it gone; B clears the reminder; no device ever shows the appointment without its repeat; after resolution all devices are identical", async () => {
    const t = await trio("m2r");
    const s = await heldDelete(t);
    // 7.3: the deleting device shows the appointment gone; devices holding the edit keep event, series and reminder.
    expect(hasEvent(t.a, s.evId), "A (deleted it) shows it gone").toBe(false);
    for (const d of t.all) wholeOrAbsent(d, s, "after the delete and the edit meet");
    expect(openKeys(t.b).length, "B holds an open record").toBeGreaterThan(0);

    await t.b.rpc("clear_reminder", { event_id: s.evId }); // a local write against a stored, unsuperseded delete: W1
    for (const d of [t.b]) wholeOrAbsent(d, s, "right after B's clear");
    await settleLine(t);
    for (const d of t.all) wholeOrAbsent(d, s, "after clearReminder and sync");
    // While any record stays open on A, A shows it gone (7.3); once the bundle closed them, it is back WITH its repeat.
    if (openKeys(t.a).length > 0) expect(hasEvent(t.a, s.evId), "A, record still open: gone").toBe(false);
    expectSameRecords(t.all, "after clearReminder and sync");

    // Resolution: every record still open is resolved on B toward the edit; then everything is identical.
    for (const rec of await listConflicts(t.b)) await keepMine(t.b, rec.conflict_id);
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, s.evId), `${d.name}: appointment`).toBe(true);
      expect(hasSeries(d, s.sid), `${d.name}: its repeat`).toBe(true);
      expect(reminderMinutes(d, s.evId), `${d.name}: no reminder (B cleared it)`).toEqual([]);
      expect(eventTitle(d, s.evId), `${d.name}: C's title`).toBe("Edited on C");
    }
    await noOpenConflicts(t, "after resolution");
    expectSameState(t, "after resolution");
  }, T);
});

// ---------------------------------------------------------------------------------------------
describe("[R1-m7] a failing start-up back-fill stops the start before any sync", () => {
  test("a stored change the back-fill cannot read: the backend does not come up listening for sync, and the failure is loud", async () => {
    const t = await trio("m7");
    const id = await seedPlain(t);
    await t.a.rpc("update_event", { id, input: { title: "One", description: "", startMs: START, endMs: START + HOUR, allDay: false } });
    await t.b.rpc("update_event", { id, input: { title: "Two", description: "", startMs: START, endMs: START + HOUR, allDay: false } });
    await settleLine(t); // two concurrent title changes are stored on A
    await stopKeep(t.a);
    const db = openDb(t.a, false);
    // Openable but unreadable: the payload of every stored title change is cut off (not valid JSON).
    db.prepare("UPDATE changes SET payload = '{\"truncated' WHERE entity_id = ? AND field_path = 'title'").run(id);
    db.close();
    let up = false;
    try { await Promise.race([(async () => { t.a.start(); await t.a.ready(); up = true; })(), t.a.exited.then(() => { throw new Error("exited"); })]); } catch { up = false; }
    const loud = t.a.stderr.join("\n");
    const exited = t.a.proc.exitCode !== null;
    // Loud = the process ends with an error, or (if it stays up) it says so and sync never starts.
    expect(exited || /back-?fill/i.test(loud), `the failure is loud: exitCode=${t.a.proc.exitCode}\n${loud}`).toBe(true);
    expect(/back-?fill/i.test(loud), `stderr names the failed step:\n${loud}`).toBe(true);
    if (!exited) {
      expect(up, "sync must not have started while the back-fill failed").toBe(false);
    } else {
      expect(t.a.proc.exitCode, "the process ends with an error status").not.toBe(0);
    }
    void startAgain; void stateOf;
  }, T);
});

// m8 (updateOccurrence writes the restore bundle and the date-field changes in separate transactions) is NOT
// testable here: both transactions commit in one synchronous call, so no real instance can be observed between
// them. It needs a fault seam (a write that throws after the bundle). No product seam exists; no test is written.
