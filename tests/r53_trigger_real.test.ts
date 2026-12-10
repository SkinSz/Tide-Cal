// r5.3 repair, design B tests 52a, 52g (writer side), 52k (writer side), 52l (A1 outcome; Q1a parts are todo).
// REAL single devices. The over-limit state is made by the BASE build (accepts 6,000 characters) and then started with the
// build under test. Expected records come from DC-01 3.5 f, never from the product. Independent test author; RED until built.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { plantChanges, type Rec } from "./helpers/batchb_real.ts";
import { refRecordBytes } from "./helpers/batchb_ref.ts";
import {
  EVENT_KEYS, LONG, SHORT, START, HOUR, T, RULE0, RULE_BIWEEKLY, RID_1, changesOfEntity, ev, eventOf, initRig, makeRig, maxOwnSeq, ownSince,
  q, rejects, save, sepEvents, stopKeep, startAgain, whole, sepIdOf, openDb,
} from "./helpers/r53_real.ts";

const rig = makeRig("r53trig");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());

/** A holder: base build wrote a long note, the build under test now runs on the same folder. */
async function holder(o: { shortenBefore?: boolean; repeat?: boolean } = {}): Promise<{ A: RealSidecar; x: string; sid?: string }> {
  const A = await rig.old("H");
  const x = (await A.rpc("create_event", { input: ev("Long note", LONG, o.repeat ? { recurrenceRule: RULE0 } : {}) })).id as string;
  const sid = o.repeat ? ((await A.rpc("list_series"))[0].seriesId as string) : undefined;
  if (o.shortenBefore) await save(A, x, { description: "N".repeat(80) });
  await rig.upgrade(A);
  return { A, x, sid };
}
const fresh = async (): Promise<{ A: RealSidecar; x: string }> => {
  const A = await rig.neu("F");
  const x = (await A.rpc("create_event", { input: ev("Plain", "plain notes") })).id as string;
  return { A, x };
};
const paths = (cs: ReturnType<typeof ownSince>) => cs.map((c) => `${c.entity_type}/${c.field_path}/${c.operation}`);

describe("52a trigger matrix (writer)", () => {
  test("52a-1 row long, new value fits: exactly ONE record, field_path event, the full value", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    await save(A, x, { description: SHORT });
    const w = ownSince(A, n0);
    expect(paths(w), "one record, the whole appointment").toEqual(["event/event/set"]);
    expect(Object.keys(w[0]!.payload.value).sort()).toEqual(EVENT_KEYS);
    expect(w[0]!.payload.value).toEqual({ title: "Long note", description: SHORT, startMs: START, endMs: START + HOUR, allDay: false });
  }, T);

  test("52a-2 row long, new value still long, title-only change: the title group as today (guard of today)", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    await save(A, x, { title: "New title" });
    expect(paths(ownSince(A, n0))).toEqual(["event/title/set"]);
  }, T);

  test("52a-3 new value over the limit: refused with the notes sentence, nothing written, no number used (guard of today)", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    const msg = await rejects(save(A, x, { description: "M".repeat(6001) }));
    expect(msg).toMatch(/The notes are too long: 6,001 characters, the most Tide can keep and share is 5,000\. Shorten them and save again\. Nothing was saved\./);
    expect(maxOwnSeq(A)).toBe(n0);
    expect((await eventOf(A, x)).description.length, "row unchanged").toBe(6000);
  }, T);

  test("52a-4 row short, nothing pending: field groups as today; a save without a change writes nothing (guards of today)", async () => {
    const { A, x } = await fresh();
    const n0 = maxOwnSeq(A);
    await save(A, x, { description: "other" });
    expect(paths(ownSince(A, n0))).toEqual(["event/description/set"]);
    const n1 = maxOwnSeq(A);
    await save(A, x, {});
    expect(maxOwnSeq(A), "no change, no pending repair: nothing written").toBe(n1);
  }, T);

  test("52a-5 the trigger is the HISTORY: a short row with an uncovered stored over-limit change (shortened before the update) still gives the whole-appointment record", async () => {
    const { A, x } = await holder({ shortenBefore: true });
    expect((await eventOf(A, x)).description.length, "row is short").toBe(80);
    const n0 = maxOwnSeq(A);
    await save(A, x, { title: "Fixed title" });
    const w = ownSince(A, n0);
    expect(paths(w)).toEqual(["event/event/set"]);
    expect(w[0]!.payload.value).toEqual({ title: "Fixed title", description: "N".repeat(80), startMs: START, endMs: START + HOUR, allDay: false });
  }, T);

  test("52a-6 a plain Save with nothing typed and a pending repair writes the whole-appointment record alone (owner B = 1)", async () => {
    const { A, x } = await holder({ shortenBefore: true });
    const n0 = maxOwnSeq(A);
    await save(A, x, {});
    const w = ownSince(A, n0);
    expect(paths(w)).toEqual(["event/event/set"]);
    expect(w[0]!.payload.value.description).toBe("N".repeat(80));
  }, T);

  test("52a-7 once a valid covering record is in the history the repair is no longer pending: later saves are field groups again; a plain Save writes nothing", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    await save(A, x, { description: SHORT });
    expect(paths(ownSince(A, n0)), "the repair record exists").toEqual(["event/event/set"]);
    const n1 = maxOwnSeq(A);
    await save(A, x, { title: "T2" });
    expect(paths(ownSince(A, n1))).toEqual(["event/title/set"]);
    const n2 = maxOwnSeq(A);
    await save(A, x, {});
    expect(maxOwnSeq(A)).toBe(n2);
  }, T);

  test("52a-8 the record carries the STORED time; a changed time is its own schedule record directly after it, in the same save, numbered after it", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    await save(A, x, { description: SHORT, startMs: START + 2 * HOUR, endMs: START + 3 * HOUR });
    const w = ownSince(A, n0);
    expect(paths(w)).toEqual(["event/event/set", "event/schedule/set"]);
    expect(w[0]!.payload.value).toEqual({ title: "Long note", description: SHORT, startMs: START, endMs: START + HOUR, allDay: false });
    expect(w[0]!.payload.value.follow, "no follow marker").toBeUndefined();
    expect(w[1]!.payload.value).toEqual({ startMs: START + 2 * HOUR, endMs: START + 3 * HOUR, allDay: false });
    expect(w[1]!.clock[A.deviceId], "the schedule record covers the whole-appointment record").toBeGreaterThanOrEqual(w[0]!.local_seq);
    expect(w[1]!.local_seq).toBe(w[0]!.local_seq + 1);
  }, T);

  test("52a-9 a save that changes only the title and shortens the notes writes the whole-appointment record alone, without follow", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    await save(A, x, { title: "Renamed", description: SHORT });
    const w = ownSince(A, n0);
    expect(paths(w)).toEqual(["event/event/set"]);
    expect(JSON.stringify(w[0]!.payload)).not.toContain("follow");
  }, T);

  test("52a-10 a separate appointment (evt-sep id) is never repaired by a whole-appointment record, even with an over-limit stored change on it", async () => {
    const A = await rig.old("H");
    const x = (await A.rpc("create_event", { input: ev("Weekly", "n", { recurrenceRule: RULE0 }) })).id as string;
    const sid = (await A.rpc("list_series"))[0].seriesId as string;
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } });
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    const sep = sepIdOf(sid, RID_1);
    expect(sepEvents(A), "setup: the date is its own appointment").toEqual([sep]);
    await stopKeep(A);
    const seq = maxOwnSeq(A) + 1;
    const rec: Rec = { change_id: `${A.deviceId}:${seq}`, device_id: A.deviceId, local_seq: seq, entity_id: sep, entity_type: "event", field_path: "description", operation: "set",
      payload: { value: LONG }, hlc_timestamp: Date.now() * 1000, causality_clock: { [A.deviceId]: seq }, schema_version: 1 };
    plantChanges(A, [rec]);
    (A as unknown as { bundle: string }).bundle = rig.newBundle;
    await startAgain(A);
    void x;
    const n0 = maxOwnSeq(A);
    const e = await eventOf(A, sep);
    expect(e, "the separate appointment is still listed").toBeDefined();
    await save(A, sep, { title: "Renamed date" });
    expect(paths(ownSince(A, n0))).toEqual(["event/title/set"]);
  }, T);
});

describe("52a ICS re-import goes through the same writer", () => {
  const ics = (uid: string, summary: string, desc: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//T//EN", "BEGIN:VEVENT", `UID:${uid}`,
    "DTSTART:20270118T080000Z", "DTEND:20270118T090000Z", `SUMMARY:${summary}`, `DESCRIPTION:${desc}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  test("52a-11 a re-import that brings a shorter note repairs the appointment (one whole-appointment record)", async () => {
    const { A, x } = await holder();
    const n0 = maxOwnSeq(A);
    const r = await A.rpc("import_ics", { ics_text: ics(x, "Long note", SHORT) });
    expect(JSON.stringify(r.report), "the import updated the appointment").toMatch(/updat/i);
    expect(paths(ownSince(A, n0))).toEqual(["event/event/set"]);
    expect((await eventOf(A, x)).description).toBe(SHORT);
  }, T);
  test("52a-12 a re-import that changes nothing writes nothing without a pending repair, and the whole-appointment record alone with one", async () => {
    const f = await fresh();
    const n0 = maxOwnSeq(f.A);
    await f.A.rpc("import_ics", { ics_text: ics(f.x, "Plain", "plain notes") });
    expect(maxOwnSeq(f.A), "nothing pending: nothing written").toBe(n0);
    const { A, x } = await holder({ shortenBefore: true });
    const n1 = maxOwnSeq(A);
    await A.rpc("import_ics", { ics_text: ics(x, "Long note", "N".repeat(80)) });
    expect(paths(ownSince(A, n1))).toEqual(["event/event/set"]);
  }, T);
});

describe("52g series rule over 1,000 characters (writer)", () => {
  const LONGRULE = "FREQ=WEEKLY;COUNT=5;BYDAY=" + "MO,".repeat(330) + "MO";
  async function ruleHolder() {
    const A = await rig.old("H");
    const x = (await A.rpc("create_event", { input: ev("Rule", "n", { recurrenceRule: LONGRULE }) })).id as string;
    const sid = (await A.rpc("list_series"))[0].seriesId as string;
    await rig.upgrade(A);
    return { A, x, sid };
  }
  test("52g-1 stored rule over 1,000 and a new rule that fits: the series CREATING form (value and base_event_id), not the plain edit", async () => {
    const { A, x, sid } = await ruleHolder();
    const n0 = maxOwnSeq(A);
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE0 });
    const w = ownSince(A, n0);
    expect(paths(w)).toEqual(["series/recurrence_rule/set"]);
    expect(w[0]!.payload).toEqual({ value: RULE0, base_event_id: x });
  }, T);
  test("52g-2 once the creating form is stored the next rule edit is the plain edit again (no base_event_id)", async () => {
    const { A, sid } = await ruleHolder();
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE0 });
    const n0 = maxOwnSeq(A);
    await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    const w = ownSince(A, n0);
    expect(w[0]!.payload).toEqual({ value: RULE_BIWEEKLY });
  }, T);
  test("52g-3 a rule that is still too long is refused and writes nothing (guard of today)", async () => {
    const { A, sid } = await ruleHolder();
    const n0 = maxOwnSeq(A);
    expect(await rejects(A.rpc("update_series_rule", { series_id: sid, rule: LONGRULE + ",MO" }))).toMatch(/repeat pattern is too long/);
    expect(maxOwnSeq(A)).toBe(n0);
  }, T);
});

describe("52k nothing automatic (writer side)", () => {
  test("52k-1 start-up with a pending repair writes nothing (case ii); the audit still counts it", async () => {
    const { A, x } = await holder({ shortenBefore: true });
    const n0 = maxOwnSeq(A);
    await stopKeep(A); await startAgain(A); await stopKeep(A); await startAgain(A);
    expect(maxOwnSeq(A), "no record written at any start-up").toBe(n0);
    expect(whole(changesOfEntity(A, x)).filter((c) => c.device_id === A.deviceId).length, "only the creating record exists").toBe(1);
    void openDb;
  }, T);
});

describe("52l series base with a pending repair (A1 outcome today; Q1a parts need update_series_pattern, not built)", () => {
  test("52l-1 whole-series save: time changed and notes shortened on a repeating base writes S (stored time) then the schedule record; no record carries follow", async () => {
    const { A, x } = await holder({ repeat: true });
    const n0 = maxOwnSeq(A);
    await save(A, x, { description: SHORT, startMs: START + HOUR, endMs: START + 2 * HOUR });
    const w = ownSince(A, n0).filter((c) => c.entity_type === "event");
    expect(paths(w)).toEqual(["event/event/set", "event/schedule/set"]);
    expect(w[0]!.payload.value.startMs).toBe(START);
    expect(JSON.stringify(w.map((c) => c.payload))).not.toContain("follow");
  }, T);
  test("52l-2 a save that only changes the title and shortens the notes on a repeating base writes S alone", async () => {
    const { A, x } = await holder({ repeat: true });
    const n0 = maxOwnSeq(A);
    await save(A, x, { title: "Weekly", description: SHORT });
    expect(paths(ownSince(A, n0).filter((c) => c.entity_type === "event"))).toEqual(["event/event/set"]);
  }, T);
  test.todo("52l-Q1a (i) rule-only pattern save (follow on the rule) with a pending repair: unmarked S first, then the marked rule change; dates follow on holder and refuser; no evt-sep row (needs update_series_pattern)");
  test.todo("52l-Q1a (ii) pattern save that writes a start change with a pending repair: nothing extra, the start change carries follow");
  test.todo("52l-Q1a (iii) rule-only save, repair pending, S impossible (open title question), time not open: a plain unmarked schedule record with the stored time first");
  test.todo("52l-Q1a (iv) rule-only save, repair pending, open time question: nothing extra is written, the question stays open, follow is lost (accepted residual)");
  test.todo("52l-Q1a rule repair pending with a start-only pattern save: the series creating form with a fitting rule is written first and carries follow when it is the save's pattern change; planSeriesPattern numbers only real pattern changes");
  test.todo("52l-Q1a open repeat-rule question: a typed new rule writes the creating form (a typed value closes the question); a start-only save does NOT write the creating form while the question is open (lead ruling 3)");
});

describe("52i stored form equals wire form at the size limit", () => {
  test("52i-size a stored record of exactly the limit is valid (no repair pending), one byte more is not (repair pending): measured the way the receiver measures", async () => {
    const LIMIT = 1200; // the whole-appointment record (about 500 bytes with ids and clock) must itself fit
    const F = await rig.neu("F", { RECORD_BYTES: LIMIT });
    const e1 = (await F.rpc("create_event", { input: ev("One", "a") })).id as string;
    const e2 = (await F.rpc("create_event", { input: ev("Two", "a") })).id as string;
    await stopKeep(F);
    let seq = maxOwnSeq(F);
    const plant = (entity: string, bytes: number): Rec => {
      seq += 1;
      const mk = (n: number): Rec => ({ change_id: `${F.deviceId}:${seq}`, device_id: F.deviceId, local_seq: seq, entity_id: entity, entity_type: "event", field_path: "description", operation: "set",
        payload: { value: "a", pad: "z".repeat(n) }, hlc_timestamp: 5_000_000_000_000 + seq, causality_clock: { [F.deviceId]: seq }, schema_version: 1 });
      let n = 10;
      while (refRecordBytes(mk(n)) < bytes) n++;
      expect(refRecordBytes(mk(n)), "the planted record has exactly the wanted size").toBe(bytes);
      return mk(n);
    };
    plantChanges(F, [plant(e1, LIMIT), plant(e2, LIMIT + 1)]);
    await startAgain(F);
    const n0 = maxOwnSeq(F);
    await save(F, e1, {}).catch((e) => { throw new Error(`save e1: ${e.message}`); });
    expect(maxOwnSeq(F), "exactly at the limit: valid, nothing pending, a plain Save writes nothing").toBe(n0);
    await save(F, e2, {}).catch((e) => { throw new Error(`save e2: ${e.message}`); });
    expect(paths(ownSince(F, n0)), "one byte over: invalid, repair pending, a plain Save writes the whole-appointment record").toEqual(["event/event/set"]);
  }, T);
});
