// Batch A1, blind review r2 fixes, on REAL devices (real backends, real Noise TCP, real SQLite). Probes P5 (= N1) and
// P9 (= N2) of the reviewer, kept as they were, with strict assertions.
//   N1  a reminder record with a delete among its participants: keeping "no reminder" must write the keeper's own
//       reminder removal as well as the restore, so every device ends with the same stored changes and no record
//       (DC-03 4.4 replay the participant's own operation; design 3, 6.3, 6.5 W1, R5).
//   N2  a reminder set/cleared on a separate appointment whose cancel is held back: the cancelling device still
//       shows the appointment gone while the record is open (design 7.3, 8.4); B's later reminder write is a restore
//       bundle (6.5 W1) that dominates the cancel: record closed, appointment back everywhere, state identical.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q } from "./helpers/stepb_real.ts";
import {
  RID_1, RULE_BIWEEKLY, changesOf, editEvent, eventTitle, expectSameRecords, expectSameState, hasEvent, keepMine,
  keepVersionOf, listConflicts, makeTrio, noOpenConflicts, openKeys, reminderMinutes, seedPlain, seedSeries, sepIdOf,
  setReminder, settleLine, type Trio,
} from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "a1r2";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const trio = (tag: string): Promise<Trio> => makeTrio(bundle, live, tag);
const T = 600_000;
const changeIds = (d: RealSidecar): string[] => q<{ change_id: string }>(d, "SELECT change_id FROM changes").map((r) => r.change_id).sort();

// ---------------------------------------------------------------------------------------------
describe("[R2-N1] reminder record with three participants: A sets 20, B clears, C deletes (nobody has synced)", () => {
  async function threeWay(t: Trio) {
    const id = await seedPlain(t);
    await setReminder(t.a, id, 10);
    await settleLine(t);
    const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", id)[0].member_id as string;
    await setReminder(t.a, id, 20);
    await t.b.rpc("clear_reminder", { event_id: id });
    await t.c.rpc("delete_event", { id });
    await settleLine(t);
    const field = `reminders.${member}`;
    expectSameRecords(t.all, "three-way record while open");
    for (const d of t.all) {
      const recs = (await listConflicts(d)).filter((c) => c.entity_id === id);
      expect(recs.map((r) => [r.field_path, r.participant_count]), `${d.name}: ONE record with 3 participants`).toEqual([[field, 3]]);
    }
    return { id, member, field };
  }

  test("B keeps 'no reminder': B writes its own reminder removal, every device ends with the same stored changes and no record, the appointment stays with no reminder, an unrelated edit on B does not bring the record back", async () => {
    const t = await trio("n1a");
    const { id, field } = await threeWay(t);
    const before = new Set(changeIds(t.b));
    for (const r of (await listConflicts(t.b)).filter((c) => c.entity_id === id)) await keepMine(t.b, r.conflict_id);
    const wrote = q<any>(t.b, "SELECT change_id, entity_type, field_path, operation FROM changes ORDER BY local_seq").filter((c) => !before.has(c.change_id));
    expect(
      wrote.some((c) => c.entity_type === "reminder" && c.field_path === field && /remove/.test(c.operation)),
      `B's resolution includes B's own reminder removal on ${field}; it wrote ${JSON.stringify(wrote)}`,
    ).toBe(true);
    expect(wrote.some((c) => c.field_path === "*" && /remove/.test(c.operation)), "B's resolution does not delete the appointment").toBe(false);
    await settleLine(t);
    expectSameRecords(t.all, "after keep mine");
    await noOpenConflicts(t, "after keep mine");
    const same = changeIds(t.a);
    expect(changeIds(t.b), "B stores the same changes as A").toEqual(same);
    expect(changeIds(t.c), "C stores the same changes as A").toEqual(same);
    for (const d of t.all) {
      expect(hasEvent(d, id), `${d.name}: the appointment exists`).toBe(true);
      expect(reminderMinutes(d, id), `${d.name}: no reminder`).toEqual([]);
    }
    expectSameState(t, "after keep mine");
    // An unrelated edit on B must not bring the record back.
    await editEvent(t.b, id, { title: "Renamed on B" });
    await settleLine(t);
    await noOpenConflicts(t, "after an unrelated edit on B");
    for (const d of t.all) {
      expect(eventTitle(d, id), `${d.name}: B's edit`).toBe("Renamed on B");
      expect(reminderMinutes(d, id), `${d.name}: still no reminder`).toEqual([]);
    }
    expectSameState(t, "after an unrelated edit on B");
    void changesOf;
  }, T);

  test("B keeps the delete: the appointment is gone on every device and no record stays open", async () => {
    const t = await trio("n1b");
    const { id } = await threeWay(t);
    for (const r of (await listConflicts(t.b)).filter((c) => c.entity_id === id)) await keepVersionOf(t.b, r.conflict_id, t.c);
    await settleLine(t);
    for (const d of t.all) expect(hasEvent(d, id), `${d.name}: gone`).toBe(false);
    await noOpenConflicts(t, "after keeping the delete");
    expectSameState(t, "after keeping the delete");
  }, T);
});

// ---------------------------------------------------------------------------------------------
describe("[R2-N2] a reminder written on a separate appointment whose cancel is held back by an open record", () => {
  /** A cancels the renamed date, C renames it again, B changes the rule so the date separates; the line settles. */
  async function heldCancel(t: Trio) {
    const s = await seedSeries(t);
    await t.c.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    const sepId = sepIdOf(s.sid, RID_1);
    await t.a.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { cancelled: true } });
    await t.c.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { title: "Dentist2" } });
    await t.b.rpc("update_series_rule", { series_id: s.sid, rule: RULE_BIWEEKLY });
    await settleLine(t);
    expect(openKeys(t.a).length, "a record is open").toBeGreaterThan(0);
    expect(hasEvent(t.a, sepId), "A (own cancel) shows it gone while the record is open").toBe(false);
    expectSameRecords(t.all, "before the reminder write");
    return { ...s, sepId };
  }
  /** B's reminder write comes after B has seen A's cancel: by W1 (design 6.5) it goes out as a restore bundle and
   *  dominates the cancel (a later edit beats an earlier delete). The record closes; the appointment is back on every
   *  device with B's reminder value and nothing is open. */
  async function expectRestored(t: Trio, sepId: string, minutes: number[], label: string) {
    await noOpenConflicts(t, label);
    for (const d of t.all) {
      expect(hasEvent(d, sepId), `${label}: ${d.name}: the appointment is back`).toBe(true);
      expect(reminderMinutes(d, sepId), `${label}: ${d.name}: B's reminder value`).toEqual(minutes);
    }
    expectSameState(t, label);
  }

  test("B clears the reminder (after seeing A's cancel): the record closes and the appointment is back everywhere with no reminder", async () => {
    const t = await trio("n2a");
    const s = await heldCancel(t);
    await t.b.rpc("clear_reminder", { event_id: s.sepId });
    await settleLine(t);
    await expectRestored(t, s.sepId, [], "after B clears the reminder");
  }, T);

  test("B sets a 30 minute reminder (after seeing A's cancel): the record closes and the appointment is back everywhere with that reminder", async () => {
    const t = await trio("n2b");
    const s = await heldCancel(t);
    await setReminder(t.b, s.sepId, 30);
    await settleLine(t);
    await expectRestored(t, s.sepId, [30], "after B sets a reminder");
  }, T);
});
