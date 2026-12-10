// Review round 2, healthy database and counters (expected GREEN; a red here is a new finding). Real instances.
// 1. A database written by the base build f281c2e with separate appointments, reminders, cancelled and moved dates and NO
//    over-limit record: after the update, two starts and syncs not one appointment, reminder, series or override row changes or
//    disappears (the stale-removal of DC-12 TR-11 only removes what the valid set no longer lists; here the valid set is complete).
// 2. After the v15 upgrade of a database that holds set-aside rows, the stored byte counters (producer_bytes) equal a recount
//    with the formula of DC-07 G.5, on the first start and after another start.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { RID_1, RULE0, RULE_BIWEEKLY, T, expectSameView, ev, initRig, link, makeRig, openDb, pairDevices, save, q, sepEvents, sepIdOf, settle, startAgain, stateOf, stopKeep, syncWith } from "./helpers/r2fix_real.ts";
import { expectCountersExact, fakeId, plantQuarantine, storedBytes } from "./helpers/batchb_real.ts";

const rig = makeRig("r2fixhealthy");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());
const RID_2 = "20270201T090000", RID_3 = "20270208T090000";

const rowsOf = (d: RealSidecar) => ({
  events: q(d, "SELECT * FROM events ORDER BY event_id"),
  reminders: q(d, "SELECT member_id, entity_id, minutes_before, enabled, at_time FROM reminders ORDER BY member_id"),
  series: q(d, "SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id"),
  overrides: q(d, "SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms FROM occurrence_overrides ORDER BY series_id, recurrence_id"),
});
const counts = (r: ReturnType<typeof rowsOf>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.length]));

describe("a healthy base-build database", () => {
  test("separate appointments, reminders, a cancelled and moved dates, no over-limit record: nothing changes or disappears through the update, two starts and syncs", async () => {
    const A = await rig.old("A"), A2 = await rig.old("A2");
    await pairDevices(A, A2);
    const plain = (await A.rpc("create_event", { input: ev("Plain", "a short note") })).id as string;
    await A.rpc("set_reminder", { event_id: plain, minutes_before: 5, enabled: true });
    const weekly = (await A.rpc("create_event", { input: ev("Weekly", "short", { recurrenceRule: RULE0 }) })).id as string;
    await A.rpc("set_reminder", { event_id: weekly, minutes_before: 10, enabled: true });
    const sid = (await A.rpc("list_series"))[0].seriesId as string;
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } });
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_3, patch: { title: "Moved three", start_wall: "2027-02-08T11:00" } });
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_2, patch: { cancelled: true } });
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY }); // dates 25 Jan and 8 Feb no longer fit: separate appointments
    const sep1 = sepIdOf(sid, RID_1), sep3 = sepIdOf(sid, RID_3);
    await save(A, sep1, { title: "Own edit" });
    await A.rpc("set_reminder", { event_id: sep1, minutes_before: 15, enabled: true });
    await A.rpc("set_reminder", { event_id: sep3, minutes_before: 20, enabled: true });
    expect((await syncWith(A2, A)).outcome.state).toBe("complete");
    expect((await syncWith(A, A2)).outcome.state).toBe("complete");
    expect(sepEvents(A).sort(), "setup: the base build has two separate appointments").toEqual([sep1, sep3].sort());
    await stopKeep(A); await stopKeep(A2);
    const before = { A: rowsOf(A), A2: rowsOf(A2), viewA: stateOf(A), viewA2: stateOf(A2) };
    expect(before.A.reminders.length, "setup: reminders exist (plain, weekly, two separate appointments)").toBeGreaterThanOrEqual(4);
    expect(before.A.overrides.some((o: any) => o.cancelled === 1), "setup: a cancelled date exists").toBe(true);
    expect(q(A, "SELECT 1 FROM quarantine").length + q(A2, "SELECT 1 FROM quarantine").length, "setup: nothing is set aside").toBe(0);
    // the update, then two more starts
    for (const d of [A, A2]) { (d as unknown as { bundle: string }).bundle = rig.newBundle; await startAgain(d); }
    for (let i = 0; i < 2; i++) for (const d of [A, A2]) { await stopKeep(d); await startAgain(d); }
    await settle([A, A2]);
    await link(A, A2); await link(A2, A);
    for (const d of [A, A2]) await stopKeep(d);
    const after = { A: rowsOf(A), A2: rowsOf(A2) };
    expect(counts(after.A), "A: same number of rows in every table").toEqual(counts(before.A));
    expect(after.A.events, "A: every appointment row unchanged").toEqual(before.A.events);
    expect(after.A.reminders, "A: every reminder unchanged").toEqual(before.A.reminders);
    expect(after.A.series, "A: every series unchanged").toEqual(before.A.series);
    expect(after.A.overrides, "A: every override unchanged").toEqual(before.A.overrides);
    expect(after.A2.events, "A2: appointments unchanged").toEqual(before.A2.events);
    expect(after.A2.reminders, "A2: reminders unchanged").toEqual(before.A2.reminders);
    expect(after.A2.series).toEqual(before.A2.series);
    expect(after.A2.overrides).toEqual(before.A2.overrides);
    expect(stateOf(A), "A: what the user sees, open questions included").toEqual(before.viewA);
    expect(q(A, "SELECT 1 FROM quarantine").length + q(A2, "SELECT 1 FROM quarantine").length, "nothing was set aside by the update").toBe(0);
  }, T);

  test("a fresh third device of the build under test receives the same separate appointments and reminders", async () => {
    const A = await rig.old("A");
    const weekly = (await A.rpc("create_event", { input: ev("Weekly", "short", { recurrenceRule: RULE0 }) })).id as string;
    await A.rpc("set_reminder", { event_id: weekly, minutes_before: 10, enabled: true });
    const sid = (await A.rpc("list_series"))[0].seriesId as string;
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } });
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await rig.upgrade(A);
    const C = await rig.neu("C");
    await pairDevices(C, A);
    await settle([A, C]);
    expect(sepEvents(C), "C lists the separate appointment").toEqual([sepIdOf(sid, RID_1)]);
    expectSameView([A, C], "healthy A and fresh C");
  }, T);
});

describe("v15 counters after the upgrade of a database with set-aside rows", () => {
  test("stored producer_bytes equal a recount on the first start and on the next", async () => {
    const A = await rig.old("A");
    await A.rpc("create_event", { input: ev("one", "x".repeat(300)) });
    await A.rpc("create_event", { input: ev("two") });
    await stopKeep(A);
    const o1 = fakeId("cnt-1"), o2 = fakeId("cnt-2"), o3 = fakeId("cnt-3");
    const rec = (o: string, s: number, extra: object = {}) => ({ change_id: `${o}:${s}`, device_id: o, local_seq: s, entity_id: "evt-cnt", entity_type: "event", field_path: "description", operation: "set", payload: { value: "v".repeat(40) }, hlc_timestamp: 5, causality_clock: { [o]: s }, schema_version: 1, ...extra });
    plantQuarantine(A, rec(o1, 3), "invalid_change_record:field_too_long: description 6000 (limit 5000)", o1);
    plantQuarantine(A, rec(o1, 4, { payload: { value: "w".repeat(2000) } }), "invalid_change_record:field_too_long: description 6000 (limit 5000)", o1);
    plantQuarantine(A, rec(o2, 7), "depends_on_quarantined_change", o2);
    plantQuarantine(A, { stub: true, note: "no usable identity", size: 99999 }, "invalid_change_record:record_too_large", o3);
    plantQuarantine(A, "this is not JSON at all {", "invalid_change_record:not json", o3);
    plantQuarantine(A, { device_id: o2, local_seq: 1.5, entity_id: "evt-x" }, "invalid_change_record:invalid local_seq", o2);
    const db = openDb(A, false);
    db.prepare("UPDATE quarantine SET resolved_at_hlc = 1, resolved_reason = 'replaced_by_newer_version' WHERE rowid = (SELECT MIN(rowid) FROM quarantine)").run();
    db.prepare("INSERT INTO pending_changes (device_id, local_seq, record_payload, received_at_hlc) VALUES (?,?,?,?)").run(o3, 5, JSON.stringify(rec(o3, 5)), 1);
    db.close();
    (A as unknown as { bundle: string }).bundle = rig.newBundle;
    await startAgain(A);
    await stopKeep(A);
    expect([...storedBytes(A).keys()].length, "setup: v15 created the counters").toBeGreaterThan(1);
    expect(storedBytes(A).get(o1) ?? 0, "setup: the set-aside rows of origin 1 are counted").toBeGreaterThan(2000);
    expect(expectCountersExact(A), "first start after the upgrade: stored counters equal a recount").toEqual([]);
    await startAgain(A); await stopKeep(A);
    expect(expectCountersExact(A), "after another start").toEqual([]);
  }, T);
});
void RULE0;
