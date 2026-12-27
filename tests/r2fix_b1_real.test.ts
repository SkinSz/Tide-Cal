// Review round 2, B1 (BLOCKER): a newly paired device that refused an over-limit note stopped receiving the later changes of an
// honest holder for good. Real instances over real Noise TCP: A and B are HOLDERS (base build f281c2e wrote 6,000-character notes,
// then the build under test runs their folders); C is a fresh REFUSER of the build under test.
// Expected values from DC-02 4.4 / 5 (every valid number is applied in order, a skipped number is never requested, the frontier
// moves on), DC-04 4.3 (a refusal never blocks the rest of that device's changes), DC-08 D.2 / D.7 (sync complete) and what a user
// must see: the later appointment and the shortened note arrive; nothing waits. Device id order is forced both ways.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { HOUR, LONG, START, T, activeQuarantine, describeQ, ev, eventOf, initRig, makeRig, openDb, pairDevices, q, save, startAgain, stopKeep, syncWith } from "./helpers/r53_real.ts";
import { expectAllComplete, pendingOf, pullAll, titlesOfAll, validChangeIds } from "./helpers/r2fix_real.ts";

const rig = makeRig("r2fixb1");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());
void HOUR; void START;

for (const order of ["lower id writes", "higher id writes"] as const) {
  test(`B1 reviewer's scenario, ${order}: the third device ends with every valid change, nothing pending, sync complete; a new appointment and the shortened "one" arrive`, async () => {
    let A = await rig.old("A"), B = await rig.old("B");
    if ((order === "lower id writes") !== (A.deviceId < B.deviceId)) [A, B] = [B, A];
    expect((A.deviceId < B.deviceId) === (order === "lower id writes"), "setup: the id order asked for").toBe(true);
    await pairDevices(A, B);
    const e1 = await A.rpc("create_event", { input: ev("one", LONG) });
    await syncWith(A, B); await syncWith(B, A);
    await A.rpc("update_event", { id: e1.id, input: ev("one b", LONG) });
    await A.rpc("create_event", { input: ev("two", LONG) });
    await A.rpc("create_event", { input: ev("three") });
    await rig.upgrade(A); await rig.upgrade(B);
    const C = await rig.neu("C");
    await pairDevices(C, A); await pairDevices(C, B);
    await pullAll(syncWith, C, [A], 3);
    await A.rpc("create_event", { input: ev("dentist tomorrow") });
    await save(A, e1.id, { description: "short" }); // shortens the note of "one" (a whole-appointment record, DC-01 3.5 f)
    const states = await pullAll(syncWith, C, [A, B], 3);
    await stopKeep(C); await startAgain(C);
    const last = await syncWith(C, A);
    states.push(`A:${last.outcome.state}`);
    const titles = await titlesOfAll(C);
    const dump = `A=${(await titlesOfAll(A)).join("|")} B=${(await titlesOfAll(B)).join("|")} C=${titles.join("|")} pend=${JSON.stringify(pendingOf(C))} q=${describeQ(C)}`;
    expect(titles, `the new appointment arrives: ${dump}`).toContain("dentist tomorrow");
    expect((await eventOf(C, e1.id))?.description, `"one" arrives with the shortened note: ${dump}`).toBe("short");
    expect(titles, dump).toContain("three");
    expect(pendingOf(C), `nothing is left waiting: ${dump}`).toEqual([]);
    expectAllComplete(states, "C pulls from A and B");
    // every valid change a holder stores is stored on C; the refused ones are the only difference
    const onC = new Set(validChangeIds(C));
    for (const h of [A, B]) {
      const missing = validChangeIds(h).filter((id) => !onC.has(id));
      expect(missing, `${h.name}'s valid changes missing on C: ${dump}`).toEqual([]);
    }
    // the refused originals are still listed (not hidden), the old entry about "one" closed by the shortening
    expect(activeQuarantine(C).every((r) => r.raw?.entity_id !== e1.id), `entry of "one" closed: ${describeQ(C)}`).toBe(true);
  }, T);
}

test("B1 a database that is ALREADY stuck (applied up to 3, number 4 skipped, 5 and 6 buffered, never requested) recovers after normal syncs", async () => {
  // A writes numbers p3 (valid), p4 (6,000-character note, refused by C), p5 and p6 (valid); C has them all, then its folder is put into
  // the shape the unfixed build leaves behind: read position at p3, a skip row for p4, p5 and p6 buffered (their rows and history removed).
  const A = await rig.neu("A", { NOTES: 1_000_000 });
  const C = await rig.neu("C");
  await pairDevices(C, A);
  const mk = async (t: string, d = "") => (await A.rpc("create_event", { input: ev(t, d) })).id as string;
  const id3 = await mk("p3"), id4 = await mk("p4", LONG), id5 = await mk("p5"), id6 = await mk("p6");
  const seqOf = (id: string): number => q<any>(A, "SELECT local_seq s FROM changes WHERE entity_id = ? AND field_path = 'event'", id)[0].s;
  const [s3, s4, s5, s6] = [id3, id4, id5, id6].map(seqOf) as [number, number, number, number];
  expect([s4, s5, s6], "setup: consecutive numbers").toEqual([s3 + 1, s3 + 2, s3 + 3]);
  for (let i = 0; i < 2; i++) { await syncWith(C, A); await syncWith(A, C); }
  expect(await titlesOfAll(C), "setup: C holds p3, p5, p6 and refused p4").toEqual(["p3", "p5", "p6"].sort());
  await stopKeep(C);
  const db = openDb(C, false);
  const cols = "change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload, hlc_timestamp, causality_clock, schema_version";
  db.transaction(() => {
    for (const [s, id] of [[s5, id5], [s6, id6]] as const) {
      const r = db.prepare(`SELECT ${cols} FROM changes WHERE device_id = ? AND local_seq = ?`).get(A.deviceId, s) as any;
      db.prepare("INSERT INTO pending_changes (device_id, local_seq, record_payload, received_at_hlc) VALUES (?,?,?,?)")
        .run(A.deviceId, s, JSON.stringify({ ...r, payload: JSON.parse(r.payload), causality_clock: JSON.parse(r.causality_clock) }), Date.now());
      db.prepare("DELETE FROM changes WHERE device_id = ? AND local_seq = ?").run(A.deviceId, s);
      db.prepare("DELETE FROM events WHERE event_id = ?").run(id);
      db.prepare("DELETE FROM entity_versions WHERE entity_id = ?").run(id);
    }
    db.prepare("UPDATE applied_upto SET applied_through = ? WHERE producer_device_id = ?").run(s3, A.deviceId);
    db.prepare("INSERT OR IGNORE INTO skipped_seqs (producer_device_id, local_seq) VALUES (?, ?)").run(A.deviceId, s4);
  })();
  db.close();
  // A stays stopped while C restarts: with A running, C's automatic start-up sync would pull the missing changes at once
  // (that is what raced with this check on an idle machine). So the stuck state is asserted on a C that cannot sync yet.
  await stopKeep(A);
  await startAgain(C);
  expect(await titlesOfAll(C), "setup: the stuck shape survives the restart (p5, p6 not shown)").toEqual(["p3"]);
  await startAgain(A);
  const st = () => JSON.stringify({ au: q(C, "SELECT applied_through a FROM applied_upto WHERE producer_device_id = ?", A.deviceId), sk: q(C, "SELECT local_seq s FROM skipped_seqs"), pend: pendingOf(C).map((p) => p.local_seq), seqs: [s3, s4, s5, s6] });
  console.log("R2FIX stuck state after restart", st());
  const states = await pullAll(syncWith, C, [A], 1);
  console.log("R2FIX after one session", st(), JSON.stringify(states));
  states.push(...(await pullAll(syncWith, C, [A], 2)));
  const later = await mk("p7");
  states.push(...(await pullAll(syncWith, C, [A], 2)));
  await stopKeep(C); await startAgain(C);
  states.push(`A:${(await syncWith(C, A)).outcome.state}`);
  const titles = await titlesOfAll(C);
  const dump = `C=${titles.join("|")} pend=${JSON.stringify(pendingOf(C))}`;
  expect(titles, `p5, p6 and the later p7 are shown: ${dump}`).toEqual(["p3", "p5", "p6", "p7"]);
  expect(pendingOf(C), dump).toEqual([]);
  expectAllComplete(states, "recovery syncs");
  expect(await eventOf(C, later), dump).toBeDefined();
  expect(activeQuarantine(C).length, "the refused p4 stays listed, nothing else").toBe(1);
}, T);
void describe; void LONG;
