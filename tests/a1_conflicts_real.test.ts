// Batch A1 (TD-070): concurrent edits of series, dates, reminders and recurring deletes, on REAL devices.
// Every device is a real backend over real Noise TCP and real SQLite (tests/real_sidecar.ts). Nothing here is an
// in-process stand-in. Test names carry the design behaviour number: [A1-<n>] = design-A1-td070-conflicts-r3
// section 12 item n, [A1-a] .. [A1-g] = the lettered additions.
// Compared by meaning: calendar rows and OPEN conflict records on every device (no updated/created clocks, no
// local conflict ids, no closed-row labels).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q } from "./helpers/stepb_real.ts";
import {
  ORDERS, RID_1, RID_2, RULE0, RULE_X, RULE_Y, changeCount, changesOf, conflictFor, detailOf, editEvent, eventTitle,
  expectSameRowsAndRecords, expectSameState, hasEvent, hasSeries, keepMine, keepVersionOf, makeTrio, noOpenConflicts,
  openKeys, reminderMinutes, rows, ruleOf, runSteps, seedPlain, seedSeries, setReminder, settleLine, settleMesh, stateOf, sync,
  candidateBy, FORBIDDEN_WORDS, type Step, type Trio,
} from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "a1c";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const trio = (tag: string, mesh = false): Promise<Trio> => makeTrio(bundle, live, tag, mesh);
const T = 600_000;
/** The last change a device wrote on (entity, field). */
const lastBy = (t: Trio, who: RealSidecar, entity: string, field: string) => {
  const hit = changesOf(who, entity, field).filter((c) => c.device_id === who.deviceId);
  return hit[hit.length - 1]!;
};
const key = (entity: string, field: string, parts: string[]): string => `${entity}|${field}|${[...parts].sort().join(",")}`;

// ---------------------------------------------------------------------------------------------
describe("participants and closure (TD-088 and the conflict records)", () => {
  test.each(ORDERS)("[A1-1] two different repeat rules edited offline give ONE open conflict with the same two changes on every device, each device shows its own rule ($name)", async ({ steps }) => {
    const t = await trio("r1");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await runSteps(t, steps);
    await settleLine(t);
    const parts = [lastBy(t, t.a, sid, "recurrence_rule").change_id, lastBy(t, t.b, sid, "recurrence_rule").change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(sid, "recurrence_rule", parts)]);
    expect(ruleOf(t.a, sid), "A shows its own rule").toBe(RULE_X);
    expect(ruleOf(t.b, sid), "B shows its own rule").toBe(RULE_Y);
  }, T);

  test("[A1-1] keeping my own repeat rule closes the conflict on every device and all rows end equal", async () => {
    const t = await trio("r1m");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await settleLine(t);
    await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "after keep mine");
    for (const d of t.all) expect(ruleOf(d, sid), d.name).toBe(RULE_X);
    expectSameState(t, "after keep mine");
  }, T);

  test("[A1-1] keeping the other device's repeat rule closes the conflict on every device and all rows end equal", async () => {
    const t = await trio("r1t");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await settleLine(t);
    await keepVersionOf(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id, t.b);
    await settleLine(t);
    await noOpenConflicts(t, "after keep theirs");
    for (const d of t.all) expect(ruleOf(d, sid), d.name).toBe(RULE_Y);
    expectSameState(t, "after keep theirs");
  }, T);

  test.each(ORDERS)("[A1-2] the same rule on two devices plus a different one on the third: one record holding all THREE changes on every device ($name)", async ({ steps }) => {
    const t = await trio("r2");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await t.c.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await runSteps(t, steps);
    await settleLine(t);
    const parts = [t.a, t.b, t.c].map((d) => lastBy(t, d, sid, "recurrence_rule").change_id);
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(sid, "recurrence_rule", parts)]);
  }, T);

  test.each(ORDERS.slice(0, 3))("[A1-3] the same rule on two devices is no conflict ($name)", async ({ steps }) => {
    const t = await trio("r3");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await runSteps(t, steps);
    await settleLine(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(ruleOf(d, sid), d.name).toBe(RULE_X);
    }
  }, T);

  describe("[A1-4] one changed date of a series", () => {
    const dateField = (rid: string, f: string): string => `overrides.${rid}.${f}`;
    test("the same field of the same date edited differently: ONE record on every device", async () => {
      const t = await trio("r4a");
      const { sid } = await seedSeries(t);
      await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
      await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Doctor" } });
      await settleLine(t);
      const f = dateField(RID_1, "title");
      const parts = [lastBy(t, t.a, sid, f).change_id, lastBy(t, t.b, sid, f).change_id];
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(sid, f, parts)]);
    }, T);
    test("different fields of the same date, and the same field of different dates: no conflict", async () => {
      const t = await trio("r4b");
      const { sid } = await seedSeries(t);
      await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
      await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { start_wall: "2027-01-25T11:00" } });
      await t.c.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_2, patch: { title: "Other" } });
      await settleLine(t);
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([]);
      expectSameState(t, "different fields and dates");
    }, T);
    test("both devices cancel the same date: no conflict", async () => {
      const t = await trio("r4c");
      const { sid } = await seedSeries(t);
      await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
      await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
      await settleLine(t);
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([]);
      expectSameState(t, "cancel vs cancel");
    }, T);
    test("one device cancels a date and, having cancelled it too, the other brings it back: ONE record between bring-back and cancel", async () => {
      const t = await trio("r4d");
      const { sid } = await seedSeries(t);
      await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
      await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
      await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: false } });
      await settleLine(t);
      const f = dateField(RID_1, "cancelled");
      const parts = [lastBy(t, t.a, sid, f).change_id, lastBy(t, t.b, sid, f).change_id];
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(sid, f, parts)]);
    }, T);
  });

  test.each(ORDERS.slice(0, 4))("[A1-5] a later change that saw only one of two concurrent titles replaces it: record holds the other two on every device ($name)", async ({ steps }) => {
    const t = await trio("r5", true);
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await sync(t, 2, 0); // C sees only A's title
    await editEvent(t.c, id, { title: "TZ" });
    await runSteps(t, steps);
    await settleMesh(t);
    const parts = [lastBy(t, t.b, id, "title").change_id, lastBy(t, t.c, id, "title").change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, "title", parts)]);
  }, T);

  test("[A1-5] when the later change writes the other concurrent value the record disappears and every device shows that value", async () => {
    const t = await trio("r5b", true);
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await sync(t, 2, 0);
    await editEvent(t.c, id, { title: "TB" });
    await settleMesh(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(eventTitle(d, id), d.name).toBe("TB");
    }
  }, T);

  test("[A1-6] a resolution closes the record on a device exactly when that device gets it, also through the relay", async () => {
    const t = await trio("r6");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await settleLine(t);
    for (const d of t.all) expect(openKeys(d), `${d.name} before`).toHaveLength(1);
    await keepMine(t.a, (await conflictFor(t.a, id, "title")).conflict_id);
    await sync(t, 0, 1);
    expect(openKeys(t.b), "B got the resolution").toEqual([]);
    expect(openKeys(t.c), "C has not got it yet, keeps the conflict open").toHaveLength(1);
    await sync(t, 2, 1);
    expect(openKeys(t.c), "C got it through B").toEqual([]);
    await settleLine(t);
    for (const d of t.all) expect(eventTitle(d, id), d.name).toBe("TA");
    expectSameState(t, "after the resolution");
  }, T);

  test("[A1-7] two devices resolve the same conflict with the SAME value: closed everywhere", async () => {
    const t = await trio("r7a");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await settleLine(t);
    await keepVersionOf(t.a, (await conflictFor(t.a, id, "title")).conflict_id, t.b); // A picks TB
    await keepMine(t.b, (await conflictFor(t.b, id, "title")).conflict_id); // B picks TB
    await settleLine(t);
    await noOpenConflicts(t, "same value");
    for (const d of t.all) expect(eventTitle(d, id), d.name).toBe("TB");
  }, T);

  test.each(ORDERS.slice(0, 3))("[A1-7] two devices resolve the same conflict DIFFERENTLY before meeting: ONE new conflict with exactly the two resolutions on every device ($name)", async ({ steps }) => {
    const t = await trio("r7b");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await settleLine(t);
    await keepMine(t.a, (await conflictFor(t.a, id, "title")).conflict_id); // TA
    await keepMine(t.b, (await conflictFor(t.b, id, "title")).conflict_id); // TB
    await runSteps(t, steps);
    await settleLine(t);
    const parts = [lastBy(t, t.a, id, "title").change_id, lastBy(t, t.b, id, "title").change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, "title", parts)]);
  }, T);

  test("[A1-8] a later delete that saw both edits closes the conflict everywhere and the appointment is gone", async () => {
    const t = await trio("r8a");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await settleLine(t);
    await t.a.rpc("delete_event", { id });
    await settleLine(t);
    await noOpenConflicts(t, "after the later delete");
    for (const d of t.all) expect(hasEvent(d, id), d.name).toBe(false);
  }, T);

  test.each(ORDERS.slice(0, 3))("[A1-8] a delete concurrent with a title edit joins the record of the TITLE, never a record about the whole appointment ($name)", async ({ steps }) => {
    const t = await trio("r8b");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await t.b.rpc("delete_event", { id });
    await runSteps(t, steps);
    await settleLine(t);
    const del = changesOf(t.b, id, "*").filter((c) => c.operation === "remove")[0]!;
    const parts = [lastBy(t, t.a, id, "title").change_id, del.change_id];
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([key(id, "title", parts)]);
      expect(openKeys(d).some((k) => k.includes("|*|")), `${d.name} has no record about '*'`).toBe(false);
    }
  }, T);

  test("[A1-9] typing a new title on a conflicted appointment wins on every device and closes the conflict silently; the write reports what it settled", async () => {
    const t = await trio("r9");
    const id = await seedPlain(t);
    await editEvent(t.a, id, { title: "TA" });
    await editEvent(t.b, id, { title: "TB" });
    await settleLine(t);
    const res = await editEvent(t.a, id, { title: "TC" });
    expect(Array.isArray(res.settles) && res.settles.length >= 1, `the write reports the conflict it settles: ${JSON.stringify(res.settles)}`).toBe(true);
    await settleLine(t);
    await noOpenConflicts(t, "after typing a new value");
    for (const d of t.all) expect(eventTitle(d, id), d.name).toBe("TC");
    expectSameState(t, "after typing");
  }, T);
});

// ---------------------------------------------------------------------------------------------
describe("types: dates, deletes, reminders", () => {
  test("[A1-10] a rule edit on one device and a date edit on another are no conflict; both are stored", async () => {
    const t = await trio("t10");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X }); // keeps 25 Jan
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(ruleOf(d, sid), d.name).toBe(RULE_X);
      expect(rows(d).overrides.map((o: any) => [o.recurrence_id, o.title]), d.name).toEqual([[RID_1, "Dentist"]]);
    }
  }, T);

  test.each(ORDERS)("[A1-11] deleting a repeating appointment while another device edits one of its dates: no conflict, no date rows left, same everywhere ($name)", async ({ steps }) => {
    const t = await trio("t11");
    const { evId, sid } = await seedSeries(t);
    await t.a.rpc("delete_event", { id: evId });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await runSteps(t, steps);
    await settleLine(t);
    await settleLine(t); // re-delivery
    for (const d of t.all) {
      expect(openKeys(d), `${d.name} no conflict`).toEqual([]);
      expect(hasEvent(d, evId) || hasSeries(d, sid), `${d.name} appointment gone`).toBe(false);
      expect(rows(d).overrides, `${d.name} no date rows`).toEqual([]);
    }
    expectSameState(t, "series delete vs date edit");
  }, T);

  describe("[A1-12] one device deletes the repeating appointment, another edits its repeat rule", () => {
    const run = async (steps: Step[], tag: string) => {
      const t = await trio(tag);
      const s = await seedSeries(t);
      await t.a.rpc("delete_event", { id: s.evId });
      await t.b.rpc("update_series_rule", { series_id: s.sid, rule: RULE_X });
      await runSteps(t, steps);
      await settleLine(t);
      return { t, ...s };
    };
    test.each(ORDERS)("the same ONE record on every device; the editing device keeps appointment, repeat and reminder; the deleting one shows it gone ($name)", async ({ steps }) => {
      const { t, evId, sid } = await run(steps, "t12");
      const del = changesOf(t.a, sid, "*").filter((c) => c.operation === "remove")[0]!;
      const parts = [del.change_id, lastBy(t, t.b, sid, "recurrence_rule").change_id];
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(sid, "recurrence_rule", parts)]);
      expect(hasEvent(t.a, evId) || hasSeries(t.a, sid), "A shows it gone").toBe(false);
      for (const d of [t.b, t.c]) {
        expect(hasEvent(d, evId), `${d.name} keeps the appointment`).toBe(true);
        expect(hasSeries(d, sid), `${d.name} keeps the repeat`).toBe(true);
        expect(reminderMinutes(d, evId), `${d.name} keeps the reminder`).toEqual([10]);
      }
      expect(ruleOf(t.b, sid)).toBe(RULE_X);
      // readable name even though the rows are gone on A
      const det = await detailOf(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
      expect(det.entity_title, "named after the appointment, from history").toBe("Weekly");
      expect(String(det.entity_title)).not.toMatch(FORBIDDEN_WORDS);
    }, T);
    test("keeping the delete removes appointment, repeat and reminder everywhere", async () => {
      const { t, evId, sid } = await run(ORDERS[0]!.steps, "t12d");
      await keepVersionOf(t.b, (await conflictFor(t.b, sid, "recurrence_rule")).conflict_id, t.a);
      await settleLine(t);
      await noOpenConflicts(t, "keep the delete");
      for (const d of t.all) {
        expect(hasEvent(d, evId) || hasSeries(d, sid), d.name).toBe(false);
        expect(reminderMinutes(d, evId), d.name).toEqual([]);
      }
    }, T);
    test("keeping the edit brings appointment, repeat and reminder back everywhere with identical rows", async () => {
      const { t, evId, sid } = await run(ORDERS[0]!.steps, "t12e");
      await keepMine(t.b, (await conflictFor(t.b, sid, "recurrence_rule")).conflict_id);
      await settleLine(t);
      await noOpenConflicts(t, "keep the edit");
      for (const d of t.all) {
        expect(hasEvent(d, evId), `${d.name} appointment`).toBe(true);
        expect(ruleOf(d, sid), `${d.name} repeat`).toBe(RULE_X);
        expect(reminderMinutes(d, evId), `${d.name} reminder`).toEqual([10]);
      }
      expectSameState(t, "keep the edit");
    }, T);
  });

  test("[A1-13] a reminder edit against a recurring delete is a record about the REMINDER; the editing device keeps the appointment; keeping the edit brings back appointment, repeat and reminder everywhere", async () => {
    const t = await trio("t13");
    const { evId, sid, memberId } = await seedSeries(t);
    await t.a.rpc("delete_event", { id: evId });
    await setReminder(t.b, evId, 15);
    await settleLine(t);
    const field = `reminders.${memberId}`;
    const del = changesOf(t.a, evId, "*").filter((c) => c.operation === "remove")[0]!;
    const parts = [del.change_id, lastBy(t, t.b, evId, field).change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(evId, field, parts)]);
    expect(hasEvent(t.b, evId), "the device that edited keeps the appointment").toBe(true);
    await keepMine(t.b, (await conflictFor(t.b, evId, field)).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "keep the edit");
    for (const d of t.all) {
      expect(hasEvent(d, evId), `${d.name} appointment`).toBe(true);
      expect(ruleOf(d, sid), `${d.name} repeat`).toBe(RULE0);
      expect(reminderMinutes(d, evId), `${d.name} reminder`).toEqual([15]);
    }
    expectSameState(t, "after bringing it back");
  }, T);

  describe("[A1-14] / [A1-e] a title edit, a repeat edit and a reminder edit against ONE recurring delete", () => {
    const run = async (tag: string, opts: { ruleTwice?: boolean; reminderTwice?: boolean } = {}) => {
      const t = await trio(tag, true);
      const s = await seedSeries(t, { settle: settleMesh });
      await t.a.rpc("delete_event", { id: s.evId });
      await editEvent(t.b, s.evId, { title: "Edited title" });
      await setReminder(t.b, s.evId, 15);
      await t.c.rpc("update_series_rule", { series_id: s.sid, rule: RULE_X });
      if (opts.ruleTwice) await t.b.rpc("update_series_rule", { series_id: s.sid, rule: RULE_Y });
      if (opts.reminderTwice) await setReminder(t.c, s.evId, 20);
      await settleMesh(t);
      return { t, ...s };
    };
    test("three sibling records on every device; resolving ONE toward the edit restores appointment, repeat and reminder and closes ALL THREE", async () => {
      const { t, evId, sid, memberId } = await run("t14");
      const want = [`${evId}|reminders.${memberId}`, `${evId}|title`, `${sid}|recurrence_rule`].sort();
      for (const d of t.all) expect(openKeys(d).map((k) => k.split("|").slice(0, 2).join("|")), d.name).toEqual(want);
      for (const d of t.all) expect(openKeys(d).every((k) => k.split("|")[2]!.split(",").length === 2), `${d.name}: two changes in each record`).toBe(true);
      await keepMine(t.b, (await conflictFor(t.b, evId, "title")).conflict_id);
      await settleMesh(t);
      await noOpenConflicts(t, "one resolution closes all three");
      for (const d of t.all) {
        expect(eventTitle(d, evId), `${d.name} title`).toBe("Edited title");
        expect(ruleOf(d, sid), `${d.name} repeat`).toBe(RULE_X);
        expect(reminderMinutes(d, evId), `${d.name} reminder holds the single remaining value`).toEqual([15]);
      }
      expectSameState(t, "after the restore");
    }, T);

    test("two differing repeat rules plus a delete: the restore is REFUSED with a plain message and NOTHING is written", async () => {
      const { t, evId } = await run("t14r", { ruleTwice: true });
      const cid = (await conflictFor(t.b, evId, "title")).conflict_id;
      const beforeRows = stateOf(t.b);
      const beforeChanges = changeCount(t.b);
      const clockBefore = q(t.b, "SELECT * FROM device_clock ORDER BY 1");
      const err = await keepMine(t.b, cid).then(() => null, (e: Error) => e);
      expect(err, "the restore is refused").not.toBeNull();
      expect(err!.message).toContain("Decide the other differences first");
      expect(err!.message).not.toMatch(FORBIDDEN_WORDS);
      expect(changeCount(t.b), "no change written").toBe(beforeChanges);
      expect(stateOf(t.b), "no row and no record changed").toEqual(beforeRows);
      expect(q(t.b, "SELECT * FROM device_clock ORDER BY 1"), "clock unchanged").toEqual(clockBefore);
    }, T);

    test("two differing reminder values plus a delete: the restore is REFUSED, nothing is written", async () => {
      const { t, evId } = await run("t14s", { reminderTwice: true });
      const cid = (await conflictFor(t.b, evId, "title")).conflict_id;
      const beforeRows = stateOf(t.b);
      const beforeChanges = changeCount(t.b);
      const err = await keepMine(t.b, cid).then(() => null, (e: Error) => e);
      expect(err, "the restore is refused").not.toBeNull();
      expect(err!.message).toContain("Decide the other differences first");
      expect(changeCount(t.b)).toBe(beforeChanges);
      expect(stateOf(t.b)).toEqual(beforeRows);
    }, T);
  });

  test.each(ORDERS.slice(0, 3))("[A1-16] a reminder edited offline with different values: ONE record, each device holds one writer's whole value; one resolution gives both the chosen one ($name)", async ({ steps }) => {
    const t = await trio("t16");
    const id = await seedPlain(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settleLine(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await t.b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await runSteps(t, steps);
    await settleLine(t);
    const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", id)[0].member_id;
    const field = `reminders.${member}`;
    const parts = [lastBy(t, t.a, id, field).change_id, lastBy(t, t.b, id, field).change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, field, parts)]);
    const pick = (d: RealSidecar): string => { const r = rows(d).reminders[0]!; return `${r.minutes_before}|${r.at_time}`; };
    expect(pick(t.a), "A shows its own whole value").toBe("0|21:00");
    expect(pick(t.b), "B shows its own whole value").toBe("5|22:00");
    await keepMine(t.a, (await conflictFor(t.a, id, field)).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "after one resolution");
    for (const d of t.all) expect(pick(d), d.name).toBe("0|21:00");
  }, T);

  describe("[A1-17] reminders added, updated and removed on different devices", () => {
    test("different reminders added on two devices: both are kept, no conflict", async () => {
      const t = await trio("t17a");
      const id = await seedPlain(t);
      await setReminder(t.a, id, 10);
      await setReminder(t.b, id, 30);
      await settleLine(t);
      for (const d of t.all) {
        expect(openKeys(d), d.name).toEqual([]);
        expect(reminderMinutes(d, id).sort((x, y) => x - y), d.name).toEqual([10, 30]);
      }
    }, T);
    test("one device changes a reminder while another removes it: ONE record on every device", async () => {
      const t = await trio("t17b");
      const id = await seedPlain(t);
      await setReminder(t.a, id, 10);
      await settleLine(t);
      const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", id)[0].member_id;
      await setReminder(t.a, id, 20);
      await t.b.rpc("clear_reminder", { event_id: id });
      await settleLine(t);
      const field = `reminders.${member}`;
      const parts = [lastBy(t, t.a, id, field).change_id, lastBy(t, t.b, id, field).change_id];
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, field, parts)]);
    }, T);
    test("a reminder added while the appointment is deleted elsewhere: the same ONE record on both devices", async () => {
      const t = await trio("t17c");
      const id = await seedPlain(t);
      await setReminder(t.a, id, 10);
      await t.b.rpc("delete_event", { id });
      await settleLine(t);
      const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", id)[0].member_id;
      const field = `reminders.${member}`;
      const del = changesOf(t.b, id, "*").filter((c) => c.operation === "remove")[0]!;
      const parts = [lastBy(t, t.a, id, field).change_id, del.change_id];
      for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, field, parts)]);
    }, T);
  });

  test("[A1-18] the same reminder written in two shapes (enabled as true and as 1, no time and a null time) is NOT a conflict", async () => {
    const t = await trio("t18");
    const id = await seedPlain(t);
    await setReminder(t.a, id, 10);
    await settleLine(t);
    await setReminder(t.a, id, 25);
    await setReminder(t.b, id, 25);
    // B's stored change is rewritten into the older shape (enabled 1, no at_time) before it travels.
    const { stopKeep, startAgain, openDb } = await import("./helpers/stepb_real.ts");
    await stopKeep(t.b);
    const db = openDb(t.b, false);
    const mine = db.prepare("SELECT change_id, payload FROM changes WHERE device_id = ? AND entity_type = 'reminder' ORDER BY local_seq DESC LIMIT 1").get(t.b.deviceId) as { change_id: string; payload: string };
    const p = JSON.parse(mine.payload);
    p.value = { minutes_before: p.value.minutes_before, enabled: 1 };
    db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(JSON.stringify(p), mine.change_id);
    db.close();
    await startAgain(t.b);
    await settleLine(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(reminderMinutes(d, id), d.name).toEqual([25]);
    }
  }, T);

  test.todo("[A1-g] STOPPED: a change set aside by the receiver cannot be produced on real devices without the TD-118 behaviour; trigger unspecified");
});

// ---------------------------------------------------------------------------------------------
describe("writer: what a resolution writes (TD-037, TD-092, TD-093) and who may keep what", () => {
  test("[A1-19] resolving a repeat rule writes the chosen participant's own change (same type, entity, field, operation, payload) and changes the resolver's own row at once", async () => {
    const t = await trio("w19a");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await settleLine(t);
    const cid = (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id;
    const theirs = await candidateBy(t.a, cid, t.b);
    const before = changeCount(t.a);
    await keepVersionOf(t.a, cid, t.b);
    expect(ruleOf(t.a, sid), "A's own row changed in the same step, before any sync").toBe(RULE_Y);
    expect(changeCount(t.a)).toBe(before + 1);
    const w = changesOf(t.a, sid, "recurrence_rule").filter((c) => c.device_id === t.a.deviceId).pop()!;
    const src = changesOf(t.a, sid, "recurrence_rule").find((c) => c.change_id === theirs.change_id)!;
    expect([w.entity_type, w.field_path, w.operation]).toEqual([src.entity_type, src.field_path, src.operation]);
    expect(w.payloadObj).toEqual(src.payloadObj);
  }, T);

  test("[A1-19] resolving a reminder writes a reminder change with the participant's payload and changes the resolver's reminder row at once", async () => {
    const t = await trio("w19b");
    const id = await seedPlain(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settleLine(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await t.b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await settleLine(t);
    const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", id)[0].member_id;
    const field = `reminders.${member}`;
    const cid = (await conflictFor(t.a, id, field)).conflict_id;
    const theirs = await candidateBy(t.a, cid, t.b);
    await keepVersionOf(t.a, cid, t.b);
    expect(rows(t.a).reminders.map((r: any) => [r.minutes_before, r.at_time]), "A's row changed at once").toEqual([[5, "22:00"]]);
    const w = changesOf(t.a, id, field).filter((c) => c.device_id === t.a.deviceId).pop()!;
    const src = changesOf(t.a, id, field).find((c) => c.change_id === theirs.change_id)!;
    expect([w.entity_type, w.operation]).toEqual([src.entity_type, src.operation]);
    expect(w.payloadObj).toEqual(src.payloadObj);
  }, T);

  test("[A1-19] resolving a changed date writes an override change with the participant's payload and changes the resolver's own date row at once", async () => {
    const t = await trio("w19c");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Doctor" } });
    await settleLine(t);
    const f = `overrides.${RID_1}.title`;
    const cid = (await conflictFor(t.a, sid, f)).conflict_id;
    const theirs = await candidateBy(t.a, cid, t.b);
    await keepVersionOf(t.a, cid, t.b);
    expect(rows(t.a).overrides[0]!.title, "A's date row changed at once").toBe("Doctor");
    const w = changesOf(t.a, sid, f).filter((c) => c.device_id === t.a.deviceId).pop()!;
    const src = changesOf(t.a, sid, f).find((c) => c.change_id === theirs.change_id)!;
    expect([w.entity_type, w.operation]).toEqual([src.entity_type, src.operation]);
    expect(w.payloadObj).toEqual(src.payloadObj);
  }, T);

  test("[A1-19] keeping a delete writes a whole-appointment remove (and the repeat's remove) and the resolver's rows are gone at once", async () => {
    const t = await trio("w19d");
    const { evId, sid } = await seedSeries(t);
    await t.a.rpc("delete_event", { id: evId });
    await editEvent(t.b, evId, { title: "Edited" });
    await settleLine(t);
    const cid = (await conflictFor(t.b, evId, "title")).conflict_id;
    await keepVersionOf(t.b, cid, t.a);
    expect(hasEvent(t.b, evId) || hasSeries(t.b, sid), "B's rows gone at once").toBe(false);
    const removes = q<any>(t.b, "SELECT entity_type, entity_id, field_path, operation FROM changes WHERE device_id = ? AND operation = 'remove'", t.b.deviceId);
    expect(removes.map((r) => `${r.entity_type}:${r.field_path}`).sort(), "an event remove and a series remove written by B").toEqual(["event:*", "series:*"]);
    await settleLine(t);
    await noOpenConflicts(t, "keeping a delete");
  }, T);

  test("[A1-20] a device that never edited cannot 'keep mine'; it can keep another device's version, which replays that device's change and closes the record everywhere", async () => {
    const t = await trio("w20");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
    await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await settleLine(t);
    const cid = (await conflictFor(t.c, sid, "recurrence_rule")).conflict_id;
    const det = await detailOf(t.c, cid);
    expect(det.local_change_id, "C has no change of its own in this record").toBeNull();
    await expect(keepMine(t.c, cid), "keep mine is refused on C").rejects.toThrow();
    const theirs = await candidateBy(t.c, cid, t.b);
    await keepVersionOf(t.c, cid, t.b);
    const w = changesOf(t.c, sid, "recurrence_rule").filter((c) => c.device_id === t.c.deviceId).pop()!;
    const src = changesOf(t.c, sid, "recurrence_rule").find((c) => c.change_id === theirs.change_id)!;
    expect(w.payloadObj).toEqual(src.payloadObj);
    await settleLine(t);
    await noOpenConflicts(t, "keep B's version from C");
    for (const d of t.all) expect(ruleOf(d, sid), d.name).toBe(RULE_Y);
  }, T);
});

// ---------------------------------------------------------------------------------------------
describe("B1: an edit on the device that kept the appointment must also reach the device that applied the delete", () => {
  type Variant = { name: string; run: (t: Trio) => Promise<{ check: (d: RealSidecar) => void }> };
  const variants: Variant[] = [
    {
      name: "a second title edit",
      run: async (t) => {
        const id = await seedPlain(t);
        await t.a.rpc("delete_event", { id });
        await editEvent(t.b, id, { title: "T1" });
        await sync(t, 0, 1); await sync(t, 1, 0);
        await editEvent(t.b, id, { title: "T2" });
        return { check: (d) => { expect(hasEvent(d, id), `${d.name} has the appointment`).toBe(true); expect(eventTitle(d, id), d.name).toBe("T2"); } };
      },
    },
    {
      name: "a reminder edit",
      run: async (t) => {
        const id = await seedPlain(t);
        await setReminder(t.a, id, 10);
        await settleLine(t);
        await t.a.rpc("delete_event", { id });
        await setReminder(t.b, id, 15);
        await sync(t, 0, 1); await sync(t, 1, 0);
        await setReminder(t.b, id, 20);
        return { check: (d) => { expect(hasEvent(d, id), `${d.name} has the appointment`).toBe(true); expect(reminderMinutes(d, id), d.name).toEqual([20]); } };
      },
    },
    {
      name: "a repeat rule edit",
      run: async (t) => {
        const { evId, sid } = await seedSeries(t);
        await t.a.rpc("delete_event", { id: evId });
        await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_X });
        await sync(t, 0, 1); await sync(t, 1, 0);
        await t.b.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
        return { check: (d) => { expect(hasEvent(d, evId), `${d.name} appointment`).toBe(true); expect(ruleOf(d, sid), `${d.name} rule`).toBe(RULE_Y); expect(reminderMinutes(d, evId), `${d.name} reminder`).toEqual([10]); } };
      },
    },
    {
      name: "a date edit after a title edit",
      run: async (t) => {
        const { evId, sid } = await seedSeries(t);
        await t.a.rpc("delete_event", { id: evId });
        await editEvent(t.b, evId, { title: "T1" });
        await sync(t, 0, 1); await sync(t, 1, 0);
        await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
        return { check: (d) => { expect(hasEvent(d, evId), `${d.name} appointment`).toBe(true); expect(hasSeries(d, sid), `${d.name} series`).toBe(true); expect(rows(d).overrides.map((o: any) => o.title), `${d.name} date`).toEqual(["Dentist"]); } };
      },
    },
  ];
  for (const v of variants) {
    for (const [label, steps] of [["A pulls first", [[0, 1], [1, 0]]], ["B pulls first", [[1, 0], [0, 1]]]] as Array<[string, Step[]]>) {
      test(`[A1-a] after seeing the delete, ${v.name} on the keeping device: both devices hold the appointment with the new value, no conflict left (${label})`, async () => {
        const t = await trio("b1");
        const { check } = await v.run(t);
        await runSteps(t, steps);
        await settleLine(t);
        for (const d of t.all) check(d);
        await noOpenConflicts(t, v.name);
        expectSameState(t, v.name);
      }, T);
    }
  }
  test.todo("[A1-21] STOPPED: undo has no RPC and is not reachable from the product, so no real-device undo test can be written");
});

// ---------------------------------------------------------------------------------------------
describe("restore, races and late dates", () => {
  test.each(ORDERS)("[A1-22] create, edit, delete and restore across two writers, in every order and relayed: existence and fields equal ($name)", async ({ steps }) => {
    const t = await trio("x22");
    const id = await seedPlain(t);
    await t.a.rpc("delete_event", { id });
    await editEvent(t.b, id, { title: "Edited" });
    await sync(t, 0, 1); await sync(t, 1, 0);
    await keepMine(t.b, (await conflictFor(t.b, id, "title")).conflict_id); // restore
    await runSteps(t, steps);
    await settleLine(t);
    await noOpenConflicts(t, "restore");
    for (const d of t.all) {
      expect(hasEvent(d, id), `${d.name} has the appointment`).toBe(true);
      expect(eventTitle(d, id), d.name).toBe("Edited");
    }
    expectSameState(t, "restore");
  }, T);

  test("[A1-22] a description edit made without seeing the restore becomes a normal record about the description on every device", async () => {
    const t = await trio("x22b");
    const id = await seedPlain(t);
    await t.a.rpc("delete_event", { id });
    await editEvent(t.b, id, { title: "Edited" });
    await sync(t, 0, 1); await sync(t, 1, 0);
    await editEvent(t.c, id, { description: "from C" }); // C has seen neither the delete nor the restore
    await keepMine(t.b, (await conflictFor(t.b, id, "title")).conflict_id);
    await settleLine(t);
    const restoreChange = changesOf(t.b, id, "event").filter((c) => c.device_id === t.b.deviceId && c.operation === "set").pop()!;
    const parts = [restoreChange.change_id, lastBy(t, t.c, id, "description").change_id];
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([key(id, "description", parts)]);
  }, T);

  test("[A1-23] one device restores while another deletes again before they meet: the same sibling records on every device and everyone agrees on existence", async () => {
    const t = await trio("x23");
    const id = await seedPlain(t);
    await t.a.rpc("delete_event", { id });
    await editEvent(t.b, id, { title: "Edited" });
    await settleLine(t);
    await keepVersionOf(t.a, (await conflictFor(t.a, id, "title")).conflict_id, t.b); // A: toward the edit (restore); A's own version is the delete
    await keepVersionOf(t.c, (await conflictFor(t.c, id, "title")).conflict_id, t.a); // C: toward the delete
    await settleLine(t);
    await settleLine(t);
    const recs = openKeys(t.a);
    expect(recs.map((k) => k.split("|")[1]).sort(), "a record per field of the appointment").toEqual(["description", "schedule", "title"]);
    for (const k of recs) expect(k.split("|")[2]!.split(",").length, "restore and delete").toBe(2);
    for (const d of [t.b, t.c]) expect(openKeys(d), d.name).toEqual(recs);
    // §12.23 "no device disagrees" read per §7.3; lead ruling 2026-11-28: a device's OWN unanswered delete is not held
    // back, so C (whose resolution re-wrote the delete) shows the event gone; every device that did not write it agrees.
    expect(hasEvent(t.c, id), "C wrote the delete: shows it gone while the records are open").toBe(false);
    expect(new Set([t.a, t.b].map((d) => hasEvent(d, id))).size, "devices that did not write the delete agree on existence").toBe(1);
    expect(hasEvent(t.a, id), "A and B keep the event").toBe(true);
    // resolution toward the edit: values and existence converge everywhere
    await keepMine(t.a, (await conflictFor(t.a, id, "title")).conflict_id);
    await settleLine(t);
    await settleLine(t);
    await noOpenConflicts(t, "after resolving toward the edit");
    expect(t.all.map((d) => hasEvent(d, id)), "existence identical everywhere after resolution").toEqual([true, true, true]);
    expectSameRowsAndRecords(t.all, "after resolution");
  }, T);

  const J6_PLANS: Array<{ name: string; run: (t: Trio, resolve: () => Promise<void>) => Promise<void> }> = [
    { name: "the date edit arrives last", run: async (t, resolve) => { await sync(t, 0, 2); await sync(t, 2, 0); await resolve(); await sync(t, 1, 0); await sync(t, 1, 2); } },
    { name: "the date edit reaches C first", run: async (t, resolve) => { await sync(t, 1, 2); await sync(t, 0, 2); await sync(t, 2, 0); await resolve(); await sync(t, 1, 0); } },
    { name: "the date edit reaches A first", run: async (t, resolve) => { await sync(t, 1, 0); await sync(t, 0, 2); await sync(t, 2, 0); await resolve(); await sync(t, 1, 2); } },
  ];
  test.each(J6_PLANS)("[A1-24] a date edit concurrent with a repeating-appointment delete and its restore: every device ends with the same date rows ($name), and a later date edit reaches everyone", async ({ run }) => {
    const t = await trio("x24", true);
    const s = await seedSeries(t, { settle: settleMesh });
    await t.a.rpc("delete_event", { id: s.evId }); // D
    await t.c.rpc("update_series_rule", { series_id: s.sid, rule: RULE_X }); // makes the delete a conflict
    await t.b.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_1, patch: { title: "Dentist" } }); // O
    await run(t, async () => {
      await keepVersionOf(t.a, (await conflictFor(t.a, s.sid, "recurrence_rule")).conflict_id, t.c); // R: toward the edit
    });
    await settleMesh(t);
    await noOpenConflicts(t, "after the restore");
    for (const d of t.all) {
      expect(hasEvent(d, s.evId) && hasSeries(d, s.sid), `${d.name} has the series back`).toBe(true);
      expect(rows(d).overrides.map((o: any) => [o.recurrence_id, o.title]), `${d.name} date rows`).toEqual([[RID_1, "Dentist"]]);
    }
    expectSameRowsAndRecords(t.all, "J6");
    await t.b.rpc("update_occurrence", { series_id: s.sid, recurrence_id: RID_2, patch: { title: "Later" } });
    await settleMesh(t);
    for (const d of t.all) expect(rows(d).overrides.map((o: any) => o.title).sort(), d.name).toEqual(["Dentist", "Later"]);
  }, T);

  test("[A1-25] restoring a repeating appointment brings back its rule and BOTH reminders (one added concurrently); a one-off appointment comes back without a repeat", async () => {
    const t = await trio("x25");
    const ev = await t.a.rpc("create_event", { input: { title: "Birthday", description: "", startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, allDay: false, recurrenceRule: RULE0 } });
    await settleLine(t);
    const sid = (await t.c.rpc("list_series"))[0].seriesId as string;
    await setReminder(t.a, ev.id, 10);
    await setReminder(t.b, ev.id, 30);
    await settleLine(t);
    expect(reminderMinutes(t.c, ev.id).sort((x, y) => x - y), "control: two reminders").toEqual([10, 30]);
    await t.a.rpc("delete_event", { id: ev.id });
    await editEvent(t.c, ev.id, { title: "Birthday!" });
    await settleLine(t);
    await keepMine(t.c, (await conflictFor(t.c, ev.id, "title")).conflict_id);
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, ev.id), `${d.name} appointment`).toBe(true);
      expect(ruleOf(d, sid), `${d.name} repeat rule`).toBe(RULE0);
      expect(reminderMinutes(d, ev.id).sort((x, y) => x - y), `${d.name} both reminders`).toEqual([10, 30]);
    }
    expectSameState(t, "restore of a repeating appointment");
    // one-off
    const one = await seedPlain(t, "One-off");
    await setReminder(t.a, one, 10);
    await settleLine(t);
    await t.a.rpc("delete_event", { id: one });
    await editEvent(t.b, one, { title: "One-off!" });
    await settleLine(t);
    await keepMine(t.b, (await conflictFor(t.b, one, "title")).conflict_id);
    await settleLine(t);
    for (const d of t.all) {
      expect(hasEvent(d, one), `${d.name} one-off`).toBe(true);
      expect(q(d, "SELECT 1 FROM series WHERE base_event_id = ?", one), `${d.name} no repeat for a one-off`).toHaveLength(0);
      expect(reminderMinutes(d, one), `${d.name} one-off reminder`).toEqual([10]);
    }
  }, T);

  test("[A1-30] a change that reaches C only through the relay after C's own concurrent change: C's records equal A's in every order", async () => {
    for (const { name, steps } of ORDERS) {
      const t = await trio("x30");
      try {
        const id = await seedPlain(t);
        await editEvent(t.a, id, { title: "TA" });
        await editEvent(t.c, id, { title: "TC" });
        await runSteps(t, steps);
        await settleLine(t);
        const parts = [lastBy(t, t.a, id, "title").change_id, lastBy(t, t.c, id, "title").change_id];
        expect(openKeys(t.c), `C (${name})`).toEqual([key(id, "title", parts)]);
        expect(openKeys(t.a), `A (${name})`).toEqual(openKeys(t.c));
        expect(openKeys(t.b), `B (${name})`).toEqual(openKeys(t.c));
      } finally {
        for (const d of live.splice(0)) await d.stop().catch(() => undefined);
      }
    }
  }, 1_800_000);
});


describe("stopped items (spec ambiguous or no seam to observe) - listed so they stay visible", () => {
  test.todo("[A1-19] STOPPED: a throwing entity mutator leaves no change, no status flip, no clock advance: no way to inject a failing mutator into a real device");
  test.todo("[A1-20 / f] STOPPED: the dialog must not offer 'keep mine' when there is no local participant: no frontend seam is defined (the backend refusal is tested above)");
  test.todo("[A1-37] STOPPED: 'Calendar colour' label: the field path of a calendar colour change is not named in the design or contracts");
  test.todo("[A1-31] STOPPED: the dialog shows '1 date you changed separately is now its own appointment.' after saving, and the shell shows the stored notice once and then marks it seen: no seam for the dialog text or for marking a notice seen is defined");
});
