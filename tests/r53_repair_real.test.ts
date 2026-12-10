// r5.3 repair, design B tests 52h (Sync errors entry), 52n (negatives), 52p (monotonicity, real), 52q (stale removal). REAL instances.
// Expected values: DC-08 D.7 (entry closes by itself, field-scoped), DC-07 H.2 (retention exemption), DC-12 R1 / TR-9 / TR-11.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { fakeId, plantChanges } from "./helpers/batchb_real.ts";
import {
  HOUR, LONG, RID_1, RULE0, RULE_BIWEEKLY, SHORT, START, T, activeQuarantine, changesOfEntity, describeQ, eventOf, expectSameView, initRig, link, makeRig, maxOwnSeq,
  openDb, pairDevices, plantHolders, q, quarantineRows, save, sepEvents, sepIdOf, settle, startAgain, stateOf, stopKeep, syncWith, ev, type Planted,
} from "./helpers/r53_real.ts";

const rig = makeRig("r53rep");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());
const REPLACED = "replaced_by_newer_version";
const cRow = (d: RealSidecar, p: Planted) => quarantineRows(d).find((r) => r.raw?.change_id === p.cId);

describe("52h the old Sync errors entry closes by itself (owner A = 1)", () => {
  let p: Planted;
  beforeAll(async () => { p = await plantHolders(rig); }, 600_000);

  test("52h-1 before the repair the entry is listed; after the shortened version arrives it is resolved with the new reason, the row stays, nothing else is touched", async () => {
    const A = await rig.clone(p.A, "A"), B = await rig.clone(p.B, "B");
    expect(cRow(B, p)?.resolved, `entry is active before the repair: ${describeQ(B)}`).toBe(false);
    const stats0 = await B.rpc("quarantine_stats");
    expect(stats0.active).toBeGreaterThan(0);
    await save(A, p.x, { description: SHORT });
    await settle([A, B]);
    const row = cRow(B, p);
    expect(row, "the row is never deleted").toBeDefined();
    expect([row!.resolved, row!.resolved_reason], describeQ(B)).toEqual([true, REPLACED]);
    expect((await B.rpc("quarantine_stats")).active, "the badge counts nothing").toBe(0);
    expect((await eventOf(B, p.x)).description).toBe(SHORT);
  }, T);

  test("52h-2 the refused original is still relayed: a fourth device paired only with the refuser gets the appointment and an unbroken run of the origin", async () => {
    const A = await rig.clone(p.A, "A"), B = await rig.clone(p.B, "B");
    await save(A, p.x, { description: SHORT });
    await settle([A, B]);
    const D = await rig.neu("D");
    await pairDevices(D, B);
    await settle([B, D]);
    expect((await eventOf(D, p.x))?.description, "D got the appointment through the relay").toBe(SHORT);
    const upto = q<any>(D, "SELECT applied_through t FROM applied_upto WHERE producer_device_id = ?", A.deviceId)[0]?.t ?? 0;
    expect(upto, "no gap in the origin's run at D").toBeGreaterThanOrEqual(maxOwnSeq(A));
    expect(quarantineRows(D).some((r) => r.raw?.change_id === p.cId), `D stored the relayed original: ${describeQ(D)}`).toBe(true);
    expect(activeQuarantine(D), describeQ(D)).toEqual([]);
  }, T);

  test("52h-3 retention: with 1,001 newer resolved rows the closed entry, and any resolved row whose change is not in the history with an invalid_change_record or dependent reason, is NOT pruned", async () => {
    const B = await rig.clone(p.B, "B");
    expect(cRow(B, p)?.resolved, "setup: the entry is listed").toBe(false);
    await stopKeep(B);
    const db = openDb(B, false);
    // the closed state is planted (independent of the closing rule): a resolved row whose change is not in the history
    db.prepare("UPDATE quarantine SET resolved_at_hlc = 1, resolved_reason = ? WHERE json_extract(raw_record,'$.change_id') = ?").run(REPLACED, p.cId);
    const ins = db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, resolved_at_hlc, resolved_reason) VALUES (?,?,?,?,?,?)");
    const o = fakeId("prune");
    db.transaction(() => {
      ins.run("depends_on_quarantined_change", 1, "", JSON.stringify({ change_id: `${o}:5`, device_id: o, local_seq: 5 }), 1, "revalidated_on_restart");
      ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify({ change_id: `${o}:6`, device_id: o, local_seq: 6 }), 1, "revalidated_on_restart");
      for (let i = 0; i < 1001; i++) ins.run("filler", 1, "", JSON.stringify({ change_id: `filler:${i}` }), 1, "revalidated_on_restart");
      ins.run("invalid_change_record:invalid entity_type bogus", 1, "", JSON.stringify({ change_id: "bogus:1", device_id: o, local_seq: 9, entity_type: "bogus" }), null, null);
    })();
    const activeId = (db.prepare("SELECT quarantine_id i FROM quarantine WHERE resolved_at_hlc IS NULL").get() as { i: number }).i;
    db.close();
    await startAgain(B);
    await B.rpc("retry_quarantine", { quarantine_id: activeId }); // the existing action that runs retention
    const rows = quarantineRows(B);
    expect(rows.filter((r) => r.reason === "filler").length, "retention ran: the oldest filler is gone").toBe(1000);
    expect(cRow(B, p), "the closed entry survives").toBeDefined();
    expect(rows.some((r) => r.reason === "depends_on_quarantined_change" && r.raw?.change_id === `${o}:5`), "dependent row survives").toBe(true);
    expect(rows.some((r) => r.reason === "invalid_change_record:field_too_long" && r.raw?.change_id === `${o}:6`), "invalid row survives").toBe(true);
  }, T);
});

describe("52n the closing rule is field-scoped and never closes the wrong rows", () => {
  let p: Planted;
  beforeAll(async () => { p = await plantHolders(rig, { repeat: true, moved: true, longDateTitle: true }); }, 600_000);
  test("52n a refused date title, a refused reminder, a stub, a record whose clock does not cover the number, and dependent rows are NOT closed by the whole-appointment record", async () => {
    const A = await rig.clone(p.A, "A"), B = await rig.clone(p.B, "B");
    const cSeq = Number(p.cId.split(":")[1]);
    const dateRow = () => quarantineRows(B).find((r) => r.raw?.entity_type === "occurrence_override");
    expect(dateRow()?.resolved, `setup: the 600-character date title was refused: ${describeQ(B)}`).toBe(false);
    await stopKeep(B);
    const db = openDb(B, false);
    const ins = db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to) VALUES (?,?,?,?,?,?,?)");
    const O = A.deviceId;
    const base = { device_id: O, entity_id: p.x, hlc_timestamp: 1, schema_version: 1 };
    ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify({ ...base, change_id: "r53:rem", local_seq: cSeq, entity_type: "reminder", field_path: "reminders.m1", operation: "member_update", payload: { value: {} }, causality_clock: { [O]: cSeq } }), O, cSeq, O);
    ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify({ device_id: O, local_seq: cSeq }), O, cSeq, O);
    const far = cSeq + 1000;
    ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify({ ...base, change_id: "r53:far", local_seq: far, entity_type: "event", field_path: "description", operation: "set", payload: { value: LONG }, causality_clock: { [O]: far } }), O, far, O);
    db.close();
    await startAgain(B);
    await save(A, p.x, { description: SHORT });
    await settle([A, B]);
    expect(cRow(B, p)?.resolved_reason, `the entry about the appointment itself closed: ${describeQ(B)}`).toBe(REPLACED);
    const rows = quarantineRows(B);
    expect(dateRow()?.resolved, "refused date title stays").toBe(false);
    expect(rows.find((r) => r.raw?.change_id === "r53:rem")?.resolved, "refused reminder stays").toBe(false);
    expect(rows.find((r) => r.raw?.change_id === undefined && r.raw?.local_seq === cSeq)?.resolved, "a stub (entity unreadable) stays").toBe(false);
    expect(rows.find((r) => r.raw?.change_id === "r53:far")?.resolved, "a clock that does not cover the number stays").toBe(false);
    for (const r of rows.filter((x) => x.reason === "depends_on_quarantined_change")) expect(r.resolved_reason, `dependent rows close by their retry, never by the rule: ${describeQ(B)}`).not.toBe(REPLACED);
  }, T);
});

describe("52q stale separate appointments are removed at the update", () => {
  let p: Planted;
  beforeAll(async () => { p = await plantHolders(rig, { repeat: true, moved: true, ruleEdit: true, sepEdit: true }); }, 600_000);
  test("52q-1 appointment, its reminders removed; the date's override row rebuilt from its own changes; own edits stay in history and give no row; a second start changes nothing", async () => {
    const A = await rig.clone(p.A, "A");
    const sep = sepIdOf(p.sid!, RID_1);
    expect(sepEvents(A), "no evt-sep row").toEqual([]);
    expect(q(A, "SELECT 1 FROM reminders WHERE entity_id = ?", sep), "its reminders are gone").toEqual([]);
    const ov = q<any>(A, "SELECT cancelled, title, start_wall FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?", p.sid, RID_1)[0];
    expect(ov, "the date's override row is back").toBeDefined();
    expect([ov.cancelled ?? 0, ov.title, ov.start_wall], "rebuilt from its own changes: not cancelled, title and time back").toEqual([0, "Moved", "2027-01-25T10:30"]);
    expect(changesOfEntity(A, sep).some((c) => c.field_path === "title"), "own edit stays in history").toBe(true);
    const before = JSON.stringify(stateOf(A));
    await stopKeep(A); await startAgain(A);
    expect(JSON.stringify(stateOf(A)), "a second run removes nothing more and changes nothing").toBe(before);
  }, T);
  test("52q-2 after the shortening the date is its own appointment again with its own edit, identically on holder, second holder and refuser", async () => {
    const A = await rig.clone(p.A, "A"), A2 = await rig.clone(p.A2, "A2"), B = await rig.clone(p.B, "B");
    await save(A, p.x, { description: SHORT });
    await settle([A, A2, B]);
    const sep = sepIdOf(p.sid!, RID_1);
    for (const d of [A, A2, B]) {
      expect(sepEvents(d), d.name).toEqual([sep]);
      expect((await eventOf(d, sep))?.title, `${d.name}: the own edit comes back with the date`).toBe("Own edit");
    }
    expectSameView([A, A2, B], "52q");
  }, T);
  test.todo("52q-3 a separate appointment with its OWN REPEAT (child series and overrides removed in D7 order): no public operation found that adds a repeat to an existing appointment; cannot be set up from public operations");
  test.todo("52q-4 a real cancelled date stays cancelled after the rebuild: no public path makes a separated date cancelled before the update");
});

describe("52p monotonicity, real instances (TR-9): V1, V1 plus a concurrent lower-id start change, plus S", () => {
  test("52p-3 holders A, A2, A3 and refuser B: the review's case on real devices; no separated date until S, then the date separates identically everywhere", async () => {
    const A = await rig.old("A"), X = await rig.old("X"), Y = await rig.old("Y");
    await pairDevices(A, X); await pairDevices(A, Y); await pairDevices(X, Y);
    const x = (await A.rpc("create_event", { input: ev("Long note", LONG, { recurrenceRule: RULE0 }) })).id as string;
    const sid = (await A.rpc("list_series"))[0].seriesId as string;
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } });
    for (const d of [X, Y]) expect((await syncWith(d, A)).outcome.state).toBe("complete");
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY }); // R1
    const [lo, hi] = [X, Y].sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1)) as [RealSidecar, RealSidecar];
    // F1 and E' are valid base-start (schedule) changes whose causal past holds C but NO rule change (R0 is a rule change too,
    // lead ruling 2026-12-06 after gate r9): public operations cannot write them (an appointment cannot exist without R0 on a
    // device that has synced), so they are PLANTED as stored changes on the two real, stopped devices; everything else is real.
    const cSeq = Number(q<any>(A, "SELECT change_id FROM changes WHERE entity_id = ? AND field_path = 'event'", x)[0].change_id.split(":")[1]);
    for (const [d, startMs] of [[hi, START + HOUR], [lo, START + 2 * HOUR]] as const) { // F1 by the higher id, E' by the LOWER id
      await stopKeep(d);
      const seq = maxOwnSeq(d) + 1;
      plantChanges(d, [{ change_id: `${d.deviceId}:${seq}`, device_id: d.deviceId, local_seq: seq, entity_id: x, entity_type: "event", field_path: "schedule", operation: "set",
        payload: { value: { startMs, endMs: startMs + HOUR, allDay: false } }, hlc_timestamp: Date.now() * 1000 + seq, causality_clock: { [d.deviceId]: seq, [A.deviceId]: cSeq }, schema_version: 1 }]);
      await startAgain(d);
    }
    await stopKeep(A); await startAgain(A);
    for (const d of [A, X, Y]) await rig.upgrade(d);
    const B = await rig.neu("B");
    for (const d of [A, X, Y]) await pairDevices(B, d);
    const none = (label: string) => {
      for (const d of [A, X, Y, B]) expect(sepEvents(d), `${label}: ${d.name}`).toEqual([]);
      for (const d of [X, Y, B]) expect(sepEvents(d), `${label}: ${d.name} lists what holder A lists`).toEqual(sepEvents(A));
    };
    none("V1 on holders (stale rows removed)");
    await link(B, A); await link(B, hi);
    none("V1 = {R0, O, R1, F1}");
    await link(B, lo);
    none("V1 + E' (lower id)");
    await save(A, x, { description: SHORT }); // S, has R1 in its past
    await settle([A, X, Y, B]);
    const sep = sepIdOf(sid, RID_1);
    for (const d of [A, X, Y, B]) {
      expect(sepEvents(d), `plus S: ${d.name}`).toEqual([sep]);
      const row = q<any>(d, "SELECT title, description FROM events WHERE event_id = ?", sep)[0];
      expect([row.title, row.description], d.name).toEqual(["Moved", SHORT]);
    }
  }, T);
});
