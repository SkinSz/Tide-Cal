// Batch A1: databases written by a build from BEFORE the fix are repaired at start-up, identically on every device
// (design-A1 sections 6.8, 6.9; tests 26, 27, 28, 36, 39 and the row invariant [A1-d]). REAL devices only.
// The "pre-fix" devices run a REAL build of base commit 35c678d (buildOldSidecar); the same data folders are then
// started with the build under test.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildOldSidecar, buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q, stopKeep, startAgain, openDb } from "./helpers/stepb_real.ts";
import {
  RID_1, RULE0, RULE_BIWEEKLY, changeCount, changesOf, editEvent, eventTitle, expectSameRecords, expectSameRowsAndRecords, expectSameStateWithoutEntities, keepMine, listConflicts, makeTrio, noOpenConflicts, openKeys,
  rows, seedPlain, seedSeries, sepEvents, sepIdOf, settleLine, setReminder, stateOf, sync, type Trio,
} from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const BASE_COMMIT = "35c678d";
let newBundle = "";
let oldBundle = "";
let cleanOld: () => void = () => undefined;
const live: RealSidecar[] = [];
beforeAll(() => {
  newBundle = buildSidecar("a1u");
  const o = buildOldSidecar(BASE_COMMIT);
  oldBundle = o.bundle;
  cleanOld = o.cleanup;
}, 360_000);
afterAll(() => { removeBuild("a1u"); cleanOld(); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const T = 900_000;

/** Stop every device (data kept) and start the same data folders with the build under test. */
async function upgrade(t: Trio): Promise<void> {
  for (const d of t.all) await stopKeep(d);
  for (const d of t.all) {
    (d as unknown as { bundle: string }).bundle = newBundle;
    d.stderr.length = 0;
    await startAgain(d);
  }
}
const key = (e: string, f: string, p: string[]): string => `${e}|${f}|${[...p].sort().join(",")}`;
const lastBy = (d: RealSidecar, entity: string, field: string, author: RealSidecar) =>
  changesOf(d, entity, field).filter((c) => c.device_id === author.deviceId).pop()!;

describe("[A1-26] back-fill on databases from a pre-fix build, identical on every device", () => {
  test("old reminder divergence, three-device memberships, a mis-filed delete record and a silently stale row are repaired the same way everywhere; open entities keep each device's own value; a second start changes nothing", async () => {
    const t = await makeTrio(oldBundle, live, "up26");
    // E1: a reminder edited offline on A and B with different values
    const e1 = await seedPlain(t, "E1");
    await setReminder(t.a, e1, 10);
    await settleLine(t);
    await setReminder(t.a, e1, 20);
    await setReminder(t.b, e1, 30);
    await settleLine(t);
    // E2: three devices, X (A), Y (B), X (C)
    const e2 = await seedPlain(t, "E2");
    await editEvent(t.a, e2, { title: "X" });
    await editEvent(t.b, e2, { title: "Y" });
    await editEvent(t.c, e2, { title: "X" });
    await settleLine(t);
    // E3: an edit against a delete
    const e3 = await seedPlain(t, "E3");
    await editEvent(t.a, e3, { title: "Edited" });
    await t.b.rpc("delete_event", { id: e3 });
    await settleLine(t);
    // E4: a settled edit, then C's row is damaged offline (a stale value nobody wrote last)
    const e4 = await seedPlain(t, "E4");
    await editEvent(t.a, e4, { title: "Fresh" });
    await settleLine(t);
    for (const d of t.all) await stopKeep(d);
    const dmg = openDb(t.c, false);
    dmg.prepare("UPDATE events SET title = 'STALE' WHERE event_id = ?").run(e4);
    dmg.close();
    const own = (d: RealSidecar) => ({
      e1: q(d, "SELECT minutes_before, at_time FROM reminders WHERE entity_id = ?", e1),
      e2: eventTitle(d, e2),
    });
    const ownBefore = t.all.map(own);
    for (const d of t.all) {
      (d as unknown as { bundle: string }).bundle = newBundle;
      d.stderr.length = 0;
      await startAgain(d);
    }
    await settleLine(t);
    // R5 / F1 = 1a: identical records everywhere; every row that is NOT an open entity identical; open entities keep own value
    expectSameRecords([t.a, t.b, t.c], "after the upgrade");
    expectSameStateWithoutEntities([t.a, t.b, t.c], [e1, e2, e3], "after the upgrade");
    const member = q<any>(t.a, "SELECT member_id FROM reminders WHERE entity_id = ?", e1)[0].member_id;
    const want = [
      key(e1, `reminders.${member}`, [lastBy(t.a, e1, `reminders.${member}`, t.a).change_id, lastBy(t.a, e1, `reminders.${member}`, t.b).change_id]),
      key(e2, "title", [lastBy(t.a, e2, "title", t.a).change_id, lastBy(t.a, e2, "title", t.b).change_id, lastBy(t.a, e2, "title", t.c).change_id]),
      key(e3, "title", [lastBy(t.a, e3, "title", t.a).change_id, changesOf(t.a, e3, "*").find((c) => c.operation === "remove")!.change_id]),
    ].sort();
    for (const d of t.all) expect(openKeys(d), `${d.name}: the same open records, every membership complete, nothing filed under the whole appointment`).toEqual(want);
    // open entities: each device keeps its own value
    t.all.forEach((d, i) => expect(own(d), `${d.name}: own value of an open entity untouched`).toEqual(ownBefore[i]));
    // the damaged row of an entity that is NOT in conflict is written back to the value of its newest change
    for (const d of t.all) expect(eventTitle(d, e4), `${d.name}: E4 row`).toBe("Fresh");
    // a second start adds nothing
    const snap = t.all.map((d) => ({ s: stateOf(d), n: changeCount(d), c: q<any>(d, "SELECT COUNT(*) n FROM conflicts")[0].n, p: q<any>(d, "SELECT COUNT(*) n FROM conflict_participants")[0].n }));
    for (const d of t.all) await d.restart({});
    t.all.forEach((d, i) => expect({ s: stateOf(d), n: changeCount(d), c: q<any>(d, "SELECT COUNT(*) n FROM conflicts")[0].n, p: q<any>(d, "SELECT COUNT(*) n FROM conflict_participants")[0].n }, `${d.name}: second start`).toEqual(snap[i]));
    // resolution: each record is resolved on A toward A's own version; then values converge (R5): rows equal everywhere
    for (const c of await listConflicts(t.a)) await keepMine(t.a, c.conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "after resolving the three records");
    expectSameRowsAndRecords([t.a, t.b, t.c], "after resolution");
  }, T);
});

describe("[A1-27] / [A1-28] start-up order and replay", () => {
  test("[A1-27] an open reminder conflict survives a restart with the row unchanged, and a session right after the start applies nothing against missing records", async () => {
    const t = await makeTrio(newBundle, live, "up27");
    const id = await seedPlain(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "20:00" });
    await settleLine(t);
    await t.a.rpc("set_reminder", { event_id: id, minutes_before: 0, enabled: true, at_time: "21:00" });
    await t.b.rpc("set_reminder", { event_id: id, minutes_before: 5, enabled: true, at_time: "22:00" });
    await settleLine(t);
    const aRow = q(t.a, "SELECT minutes_before, at_time FROM reminders WHERE entity_id = ?", id);
    const records = openKeys(t.a);
    expect(records, "control: the conflict is open").toHaveLength(1);
    await t.a.restart({});
    await sync(t, 0, 1); // immediately
    expect(q(t.a, "SELECT minutes_before, at_time FROM reminders WHERE entity_id = ?", id), "A's own value is unchanged").toEqual(aRow);
    expect(openKeys(t.a)).toEqual(records);
    expect(openKeys(t.b)).toEqual(records);
    await settleLine(t);
    expectSameRecords(t.all, "after restart and sync");
    expectSameStateWithoutEntities(t.all, [id], "after restart and sync");
    expect(q(t.a, "SELECT minutes_before, at_time FROM reminders WHERE entity_id = ?", id), "A still holds its own value while open").toEqual(aRow);
    for (const c of await listConflicts(t.a)) await keepMine(t.a, c.conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "resolved");
    expectSameRowsAndRecords(t.all, "after resolution");
  }, T);

  test("[A1-28] the start-up replay respects outcomes: a reminder that was changed later is not turned back and no conflict appears", async () => {
    const t = await makeTrio(newBundle, live, "up28");
    const id = await seedPlain(t);
    await setReminder(t.a, id, 10);
    await settleLine(t);
    await setReminder(t.b, id, 15); // B has seen A's: a later change
    await settleLine(t);
    for (const d of t.all) await d.restart({});
    await settleLine(t);
    await noOpenConflicts(t, "after restart");
    for (const d of t.all) expect(rows(d).reminders.map((r: any) => r.minutes_before), d.name).toEqual([15]);
  }, T);
});

describe("[A1-36] dates left over from a pre-fix build", () => {
  test("a date that no longer fits becomes its own appointment at the first start, with the same id on every device, one log line with the count and no notice", async () => {
    const t = await makeTrio(oldBundle, live, "up36");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settleLine(t);
    expect(sepEvents(t.a), "control: the pre-fix build keeps no appointment").toEqual([]);
    await upgrade(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) {
      expect(sepEvents(d), `${d.name}: converted at the first start`).toEqual([sep]);
      expect(d.stderr.some((l) => /\b1\b/.test(l) && /(separate|own appointment|orphan)/i.test(l)), `${d.name}: a log line with the count; stderr tail: ${d.stderr.slice(-8).join(" | ")}`).toBe(true);
      expect(q(d, "SELECT * FROM local_notices"), `${d.name}: no notice at upgrade`).toEqual([]);
    }
    await settleLine(t);
    expectSameRowsAndRecords(t.all, "after the upgrade");
    void RULE0;
  }, T);
});

describe("[A1-39] cost of the back-fill", () => {
  test("3,000 changes on 200 appointments: the start with the back-fill finishes well inside the 30 second limit", async () => {
    const t = await makeTrio(newBundle, live, "up39");
    const d = t.a;
    const input = (i: number, title: string) => ({ title, description: "", startMs: 1_800_000_000_000 + i * 86_400_000, endMs: 1_800_000_000_000 + i * 86_400_000 + 3_600_000, allDay: false });
    for (let i = 0; i < 200; i++) {
      const id = (await d.rpc("create_event", { input: input(i, "t0") })).id as string;
      for (let k = 1; k <= 14; k++) await d.rpc("update_event", { id, input: input(i, `t${k}`) });
    }
    expect(changeCount(d)).toBeGreaterThanOrEqual(3000);
    const t0 = Date.now();
    await d.restart({});
    const took = Date.now() - t0;
    console.log(`[A1-39] start with back-fill over ${changeCount(d)} changes took ${took} ms`);
    expect(took, `start took ${took} ms`).toBeLessThan(30_000);
  }, T);
});
