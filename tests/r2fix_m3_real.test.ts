// Review round 2, M3 and m1: what is on screen right after a write, without a restart. Real instances over real Noise TCP.
// Holders A, A2 (base build wrote the 6,000-character note of a repeating appointment whose second date was moved, then the rule
// was edited so that date separates) and a refuser B; the build under test runs all three. Expected, from DC-01 3.5 f3 (the answer
// that settles the last question writes the whole-appointment record in the same transaction), DC-12 R1 / TR-10 (once a valid
// covering record is stored the date is its own appointment, on every device, identical), DC-12 R5 (rows depend only on stored
// history, never on whether the device restarted) and DC-12 4.2 (the repeat of a separate appointment follows it).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { plantChanges } from "./helpers/batchb_real.ts";
import { RID_1, SHORT, T, conflictFor, eventOf, expectSameView, initRig, keepVersionOf, link, makeRig, maxOwnSeq, openDb, plantHolders, q, save, sepEvents, sepIdOf, settle, startAgain, stateOf, stopKeep, type Planted } from "./helpers/r2fix_real.ts";

const rig = makeRig("r2fixm3");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());

let p: Planted;
beforeAll(async () => { p = await plantHolders(rig, { repeat: true, moved: true, ruleEdit: true }); }, 600_000);

describe("M3 the answer that also writes the whole-appointment record", () => {
  test("the separate appointment shows on the answering device at once (no restart), equal to the other devices", async () => {
    const A = await rig.clone(p.A, "A"), A2 = await rig.clone(p.A2, "A2"), B = await rig.clone(p.B, "B");
    const x = p.x, sep = sepIdOf(p.sid!, RID_1);
    expect(sepEvents(A), "setup: the separate appointment is not listed before the repair").toEqual([]);
    await save(A, x, { title: "A title" });
    await save(A2, x, { title: "A2 title" });
    await link(A, A2);
    const cT = await conflictFor(A, x, "title");
    await save(A, x, { description: SHORT });           // question open: field group, repair stays pending
    expect(sepEvents(A), "setup: still not listed while the repair is pending").toEqual([]);
    const n = maxOwnSeq(A);
    await keepVersionOf(A, cT.conflict_id, A2);         // the answer; the whole-appointment record follows in the same transaction
    expect(maxOwnSeq(A), "setup: the answer wrote its records").toBeGreaterThan(n);
    // what the user sees right now, no restart
    expect(sepEvents(A), "the date shows as its own appointment on A at once").toEqual([sep]);
    const row = q<any>(A, "SELECT title, description FROM events WHERE event_id = ?", sep)[0];
    expect([row?.title, row?.description], "with its own title and the shortened note").toEqual(["Moved", SHORT]);
    await settle([A, A2, B]);
    const live = JSON.stringify(stateOf(A));
    for (const d of [A2, B]) expect(sepEvents(d), `${d.name} lists the same`).toEqual([sep]);
    expectSameView([A, A2, B], "M3 after the answer");
    // a restart changes nothing about what A shows
    await stopKeep(A); await startAgain(A);
    expect(JSON.stringify(stateOf(A)), "A after a restart is the same as A before it").toBe(live);
    expectSameView([A, A2, B], "M3 after the restart");
    expect((await eventOf(B, x))?.description).toBe(SHORT);
  }, T);

  test("the same answer, before any restart, leaves A equal to what A would show after a restart", async () => {
    const A = await rig.clone(p.A, "A"), A2 = await rig.clone(p.A2, "A2");
    const x = p.x;
    await save(A, x, { title: "A title" });
    await save(A2, x, { title: "A2 title" });
    await link(A, A2);
    const cT = await conflictFor(A, x, "title");
    await save(A, x, { description: SHORT });
    await keepVersionOf(A, cT.conflict_id, A2);
    const before = JSON.stringify(stateOf(A));
    await stopKeep(A); await startAgain(A);
    expect(JSON.stringify(stateOf(A)), "rows depend on stored history only (DC-12 R5), not on a restart").toBe(before);
  }, T);
});

describe("m1 the repeat of a separate appointment that returns is present at once", () => {
  test("a repeat planted on the date's appointment: after the shortening it is there without a restart (and after one, so the planting is honoured)", async () => {
    const A = await rig.clone(p.A, "A");
    const x = p.x, sep = sepIdOf(p.sid!, RID_1);
    await stopKeep(A);
    // no public operation adds a repeat to an existing appointment: PLANT its creating form in the stopped holder's history
    const db = openDb(A, true);
    const tpl = db.prepare("SELECT * FROM changes WHERE entity_type = 'series' AND field_path = 'recurrence_rule' ORDER BY local_seq LIMIT 1").get() as any;
    db.close();
    const seq = maxOwnSeq(A) + 1;
    const clock = { ...JSON.parse(tpl.causality_clock), [A.deviceId]: seq };
    plantChanges(A, [{
      change_id: `${A.deviceId}:${seq}`, device_id: A.deviceId, local_seq: seq, entity_id: "ser-r2fix-child", entity_type: "series", field_path: "recurrence_rule", operation: "set",
      payload: { value: "FREQ=DAILY;COUNT=3", base_event_id: sep }, hlc_timestamp: Number(tpl.hlc_timestamp) + 1000, causality_clock: clock, schema_version: 1,
    }]);
    await startAgain(A);
    const child = () => q(A, "SELECT series_id FROM series WHERE base_event_id = ?", sep).length;
    expect(sepEvents(A), "setup: the date is not its own appointment yet").toEqual([]);
    expect(child(), "setup: its repeat is not there yet").toBe(0);
    await save(A, x, { description: SHORT });          // the whole-appointment record: the date separates again
    const sepNow = sepEvents(A), childNow = child();
    await stopKeep(A); await startAgain(A);
    expect(sepEvents(A), "after a restart the date is its own appointment").toEqual([sep]);
    expect(child(), "after a restart its repeat is there (the planted form is honoured)").toBe(1);
    expect(sepNow, "at once: the appointment").toEqual([sep]);
    expect(childNow, "at once: its repeat, not only after the next start").toBe(1);
  }, T);
});
void link;
