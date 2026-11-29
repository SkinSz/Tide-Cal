// Batch A1 (TD-070): dates that no longer fit a changed repeat rule become their own separate appointment
// (design-A1 section 8; DC-12 R1; DC-07 amendment E, schema 14). REAL devices over real Noise TCP only.
// [A1-<n>] = design section 12 test n.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q, stopKeep, startAgain, openDb } from "./helpers/stepb_real.ts";
import {
  ORDERS, RID_1, RID_2, RULE0, RULE_BIWEEKLY, RULE_X, changesOf, conflictFor, editEvent, expectSameRecords, expectSameState, expectSameStateWithoutSeries, hasEvent, hasSeries, keepMine, ruleOf, makeTrio,
  noOpenConflicts, openKeys, reminderMinutes, rows, runSteps, seedSeries, sepEvents, sepIdOf, settleLine, stateOf, sync, HOUR,
  type Trio,
} from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "a1s";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const trio = (tag: string, mesh = false): Promise<Trio> => makeTrio(bundle, live, tag, mesh);
const T = 600_000;
const NOTE_ONE = "1 date you changed separately is now its own appointment.";
const notices = (d: RealSidecar) => q<{ notice_id: string; kind: string }>(d, "SELECT notice_id, kind FROM local_notices ORDER BY notice_id");
const eventRow = (d: RealSidecar, id: string) => q<any>(d, "SELECT * FROM events WHERE event_id = ?", id)[0];
const TEN_THIRTY = L(2027, 1, 25, 10, 30);

describe("schema 14 and the local notice table (DC-07 amendment E)", () => {
  test("[A1-sch] a new database is at schema 14 and holds the local-only notice table with its four columns", async () => {
    const t = await trio("sch");
    expect(q<any>(t.a, "SELECT MAX(version) v FROM schema_version")[0].v).toBe(14);
    const cols = q<any>(t.a, "PRAGMA table_info(local_notices)").map((c) => `${c.name}:${c.type}`);
    expect(cols).toEqual(["notice_id:TEXT", "kind:TEXT", "created_at:INTEGER", "seen:INTEGER"]);
    expect(q(t.a, "SELECT * FROM local_notices"), "starts empty").toEqual([]);
  }, T);

  test("[A1-sch] a database still at schema 13 is upgraded on start: version 14 and the notice table appear, nothing else is lost", async () => {
    const t = await trio("sch13");
    const before = stateOf(t.a);
    await stopKeep(t.a);
    const db = openDb(t.a, false);
    db.exec("DROP TABLE local_notices; UPDATE schema_version SET version = 13;");
    expect(db.prepare("SELECT version FROM schema_version").all(), "a faithful v13 file: one row, version 13").toEqual([{ version: 13 }]);
    db.close();
    await startAgain(t.a);
    expect(q<any>(t.a, "SELECT MAX(version) v FROM schema_version")[0].v).toBe(14);
    expect(q(t.a, "SELECT * FROM local_notices")).toEqual([]);
    expect(stateOf(t.a)).toEqual(before);
  }, T);
});

describe("[A1-31] the user who changes the rule", () => {
  async function dentist(t: Trio) {
    const s = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { title: "Dentist", start_wall: "2027-01-25T10:30" } });
    await settleLine(t);
    return s;
  }
  test("a changed date that no longer fits becomes its own appointment with its title, time and reminder; the save reports one; the series no longer draws it; every device agrees", async () => {
    const t = await trio("s31");
    const { sid } = await dentist(t);
    const res = await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    expect(res.separated, "the save reports how many dates became their own appointment").toBe(1);
    const sep = sepIdOf(sid, RID_1);
    expect(sepEvents(t.a)).toEqual([sep]);
    const e = eventRow(t.a, sep);
    expect(e.title).toBe("Dentist");
    expect(e.utc_start_ms).toBe(TEN_THIRTY);
    expect(e.utc_end_ms).toBe(TEN_THIRTY + HOUR);
    expect(reminderMinutes(t.a, sep), "its reminder came with it").toEqual([10]);
    const ov = rows(t.a).overrides.find((o: any) => o.recurrence_id === RID_1)!;
    expect(ov.cancelled, "the series no longer draws that date").toBe(1);
    expect((await t.a.rpc("list_series"))[0].overrides.find((o: any) => o.recurrenceId === RID_1).cancelled).toBe(true);
    expect(notices(t.a), "no notice on the saving device (it is told at save)").toEqual([]);
    await settleLine(t);
    for (const d of t.all) expect(sepEvents(d), d.name).toEqual([sep]);
    expectSameState(t, "after the rule change");
    expect(changesOf(t.a, sep), "no change record is written for the new appointment").toEqual([]);
  }, T);

  test("a date that was only cancelled disappears without an appointment; the save reports none", async () => {
    const t = await trio("s31c");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
    await settleLine(t);
    const res = await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    expect(res.separated).toBe(0);
    await settleLine(t);
    for (const d of t.all) expect(sepEvents(d), d.name).toEqual([]);
    expectSameState(t, "cancelled-only date");
  }, T);

  test("a date that still fits is untouched and nothing is reported", async () => {
    const t = await trio("s31n");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_2, patch: { title: "Stays" } });
    await settleLine(t);
    const res = await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    expect(res.separated).toBe(0);
    await settleLine(t);
    for (const d of t.all) {
      expect(sepEvents(d), d.name).toEqual([]);
      expect(rows(d).overrides.map((o: any) => [o.recurrence_id, o.title, o.cancelled]), d.name).toEqual([[RID_2, "Stays", 0]]);
    }
  }, T);
});

describe("[A1-32] concurrent: one device changes the rule, another changes a date", () => {
  test.each(ORDERS)("exactly ONE appointment with the same id and content on every device, no change record for it, and each device gets the one-line notice once ($name)", async ({ steps }) => {
    const t = await trio("s32");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await runSteps(t, steps);
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) {
      expect(sepEvents(d), d.name).toEqual([sep]);
      expect(eventRow(d, sep).title, d.name).toBe("Dentist");
      expect(changesOf(d, sep), `${d.name}: no change record`).toEqual([]);
      expect(notices(d), `${d.name}: one notice about it`).toEqual([{ notice_id: sep, kind: "separate_appointment" }]);
      expect(openKeys(d), `${d.name}: no conflict`).toEqual([]);
    }
    expectSameState(t, "concurrent separation");
    void NOTE_ONE;
  }, T);

  test.each(ORDERS.slice(0, 4))("(a) with an OPEN rule conflict on the series the same dates become the same appointments on every device, whichever rule a device displays ($name)", async ({ steps }) => {
    const t = await trio("s32a");
    const { sid, evId } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.c.rpc("update_series_rule", { series_id: sid, rule: RULE_X }); // still contains 25 Jan
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await runSteps(t, steps);
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) {
      expect(sepEvents(d), d.name).toEqual([sep]);
      expect(openKeys(d).map((k) => k.split("|").slice(0, 2).join("|")), `${d.name}: only the rule conflict is open`).toEqual([`${sid}|recurrence_rule`]);
      expect(rows(d).overrides.find((o: any) => o.recurrence_id === RID_1)!.cancelled, `${d.name}: the series does not draw it`).toBe(1);
    }
    // R5 / F1 = 1a: while the rule record is OPEN every device holds the identical record and keeps its OWN rule;
    // everything that is not the open series (incl. the separate appointment) is identical.
    expectSameRecords(t.all, "separation under an open rule conflict");
    expect(ruleOf(t.a, sid), "A keeps its own rule while the record is open").toBe(RULE_BIWEEKLY);
    expect(ruleOf(t.c, sid), "C keeps its own rule while the record is open").toBe(RULE_X);
    expectSameStateWithoutSeries(t, sid, evId, "separation under an open rule conflict");
    // after resolution values converge: full equal-state check
    await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "rule conflict resolved");
    for (const d of t.all) expect(sepEvents(d), `${d.name} after resolution`).toEqual([sep]);
    expectSameState(t, "separation under a resolved rule conflict");
  }, T);

  test.each(ORDERS.slice(0, 4))("(b) a device that already deleted the series still ends with the same appointment as the others ($name)", async ({ steps }) => {
    const t = await trio("s32b");
    const { sid, evId } = await seedSeries(t);
    await t.c.rpc("delete_event", { id: evId });
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await runSteps(t, steps);
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) expect(sepEvents(d), d.name).toEqual([sep]);
    // F1 = 1a / 7.3: while the delete-vs-rule record is OPEN the records are identical on every device, the deleting
    // device shows the repeat gone, the devices with the concurrent rule edit keep event and series.
    expectSameRecords(t.all, "separation with the series row absent on one device");
    expect(hasSeries(t.c, sid), "C (the deleter) shows the repeat gone").toBe(false);
    expect(hasEvent(t.c, evId), "C (the deleter) shows the appointment gone").toBe(false);
    expect(hasSeries(t.a, sid), "A keeps its series while the record is open").toBe(true);
    expect(hasEvent(t.a, evId), "A keeps its event while the record is open").toBe(true);
    expectSameStateWithoutSeries(t, sid, evId, "separation with the series row absent on one device");
    // after resolution toward the edit: full equal-state check
    await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "delete-vs-rule resolved");
    for (const d of t.all) expect(sepEvents(d), `${d.name} after resolution`).toEqual([sep]);
    expectSameState(t, "separation after the delete-vs-rule record is resolved");
  }, T);
});

describe("[A1-33] anchoring", () => {
  test.each(ORDERS)("a base description edit concurrent with the rule change, and two different excluding rules: identical appointment on every device ($name)", async ({ steps }) => {
    const t = await trio("s33");
    const { sid, evId } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.c.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=3;COUNT=12" });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await editEvent(t.c, evId, { description: "Weekly standup" });
    await runSteps(t, steps);
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) expect(sepEvents(d), d.name).toEqual([sep]);
    const d0 = eventRow(t.a, sep).description;
    for (const d of t.all) expect(eventRow(d, sep).description, `${d.name}: same description`).toBe(d0);
    // F1 = 1a: the two differing excluding rules are an OPEN record; each device keeps its own rule, records identical.
    expectSameRecords(t.all, "anchoring");
    expect(ruleOf(t.a, sid), "A keeps its own rule while open").toBe(RULE_BIWEEKLY);
    expect(ruleOf(t.c, sid), "C keeps its own rule while open").toBe("FREQ=WEEKLY;BYDAY=MO;INTERVAL=3;COUNT=12");
    expectSameStateWithoutSeries(t, sid, evId, "anchoring");
    await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "anchoring resolved");
    for (const d of t.all) expect(eventRow(d, sep).description, `${d.name}: same description after resolution`).toBe(d0);
    expectSameState(t, "anchoring after resolution");
  }, T);
});

describe("[A1-34] deleting the new appointment, and edits that arrive before the conversion", () => {
  test("a deleted separate appointment stays deleted everywhere after more syncing and a restart of every device", async () => {
    const t = await trio("s34");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) expect(hasEvent(d, sep), `${d.name} control: it exists`).toBe(true);
    await t.b.rpc("delete_event", { id: sep });
    await settleLine(t);
    for (const d of t.all) await d.restart({});
    await settleLine(t);
    for (const d of t.all) expect(sepEvents(d), d.name).toEqual([]);
    expectSameState(t, "after delete and restart");
  }, T);

  test("a user edit of the new appointment that reaches a device through the relay before that device converts is not lost", async () => {
    const t = await trio("s34m");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await sync(t, 0, 1); await sync(t, 1, 0); // A and B convert
    const sep = sepIdOf(sid, RID_1);
    await editEvent(t.a, sep, { title: "Edited by A" });
    await sync(t, 0, 1);
    await sync(t, 2, 1); // C hears of everything only through B
    await settleLine(t);
    for (const d of t.all) expect(eventRow(d, sep)?.title, d.name).toBe("Edited by A");
    expectSameState(t, "edit before conversion");
  }, T);
});

describe("[A1-35] drawing, late edits, deletes", () => {
  async function separated(t: Trio) {
    const s = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    await t.a.rpc("update_series_rule", { series_id: s.sid, rule: RULE_BIWEEKLY });
    await settleLine(t);
    const sep = sepIdOf(s.sid, RID_1);
    for (const d of t.all) expect(hasEvent(d, sep), `${d.name} precondition: the separate appointment exists`).toBe(true);
    return { ...s, sep };
  }
  test("a rule reverted after separation does not draw the date twice", async () => {
    const t = await trio("s35a");
    const { sid, sep } = await separated(t);
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE0 });
    await settleLine(t);
    for (const d of t.all) {
      expect(sepEvents(d), d.name).toEqual([sep]);
      expect(rows(d).overrides.find((o: any) => o.recurrence_id === RID_1)!.cancelled, `${d.name}: the series does not draw the date`).toBe(1);
    }
    expectSameState(t, "rule reverted");
  }, T);

  test("a late date edit against a user edit of the same field of the new appointment is a normal conflict about that appointment's title", async () => {
    const t = await trio("s35b");
    const { sid, sep } = await separated(t);
    await editEvent(t.a, sep, { title: "UserT" });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "LateT" } });
    await settleLine(t);
    const parts = [
      changesOf(t.a, sep, "title").filter((c) => c.device_id === t.a.deviceId).pop()!.change_id,
      changesOf(t.b, sid, `overrides.${RID_1}.title`).filter((c) => c.device_id === t.b.deviceId).pop()!.change_id,
    ].sort();
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([`${sep}|title|${parts.join(",")}`]);
    await keepMine(t.a, (await conflictFor(t.a, sep, "title")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "resolved");
    for (const d of t.all) expect(eventRow(d, sep).title, d.name).toBe("UserT");
  }, T);

  test("a series delete that saw the date and the rule change takes the new appointment with it", async () => {
    const t = await trio("s35c");
    const { evId, sep } = await separated(t);
    await t.c.rpc("delete_event", { id: evId });
    await settleLine(t);
    for (const d of t.all) expect(hasEvent(d, sep), d.name).toBe(false);
    expectSameState(t, "delete after separation");
  }, T);

  test("the same delete made while another device edits the new appointment is a conflict about that appointment, not a silent loss", async () => {
    const t = await trio("s35d");
    const { evId, sep, sid } = await separated(t);
    await t.c.rpc("delete_event", { id: evId });
    await editEvent(t.b, sep, { title: "Keep me" });
    await settleLine(t);
    const del = changesOf(t.c, sid, "*").filter((c) => c.operation === "remove")[0]!;
    const edit = changesOf(t.b, sep, "title").filter((c) => c.device_id === t.b.deviceId).pop()!;
    const want = `${sep}|title|${[del.change_id, edit.change_id].sort().join(",")}`;
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([want]);
  }, T);
});
