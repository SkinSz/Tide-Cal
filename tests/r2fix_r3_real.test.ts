// Review r3, finding 1 (drain over refused numbers) and finding 4 (an answer about a date that became its own appointment). Real
// instances over real Noise TCP. Independent test author.
// 1. Expected from DC-02 4.4 / 5 and DC-04 4.3 (a refused number never blocks the rest of that device's changes) and what a user
//    must see: a fresh device gets every healthy appointment in its FIRST round (one session with each holder). A second round is
//    NOT needed: each holder stores the other's changes (they synced), so either holder can serve the whole history; nothing is held
//    for a change that exists elsewhere. Later: a restart and another sync lose nothing, apply nothing twice, and the refused numbers
//    stay refused and listed.
// 4. Expected from DC-12 R5 (rows depend only on stored history, not on whether the device restarted) and DC-03 [A1] (an answer
//    is an answer on every device): directly after the answer, the rows on the answering device equal those after a restart of it,
//    and, after sync, those of the other device.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { LONG, RID_1, RULE0, RULE_BIWEEKLY, T, activeQuarantine, conflictFor, ev, hasEv, initRig, keepVersionOf, link, makeRig, openKeys, pairDevices, q, quarantineRows, sepEvents, sepIdOf, settle, startAgain, stateOf, stopKeep, syncWith } from "./helpers/r2fix_real.ts";
import { pendingOf, titlesOfAll } from "./helpers/r2fix_real.ts";

const rig = makeRig("r2fixr3");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());

const snapshot = (d: RealSidecar) => ({
  changes: q<any>(d, "SELECT COUNT(*) n FROM changes")[0].n as number,
  distinct: q<any>(d, "SELECT COUNT(DISTINCT change_id) n FROM changes")[0].n as number,
  quarantine: quarantineRows(d).map((r) => `${r.reason.slice(0, 40)}|${r.origin}|${r.seq}|${r.resolved}`).sort(),
  pending: pendingOf(d).length,
});

for (const swap of [false, true]) {
  test(`r3-1 drain over refused numbers (${swap ? "higher" : "lower"} id holds a1): the fresh device gets all 24 healthy appointments in its first round; restart loses nothing`, async () => {
    let A = await rig.old("A"), B = await rig.old("B");
    if ((A.deviceId > B.deviceId) !== swap) [A, B] = [B, A];
    await pairDevices(A, B);
    const a1 = (await A.rpc("create_event", { input: ev("a1", LONG) })).id as string;
    const b1 = (await B.rpc("create_event", { input: ev("b1", LONG) })).id as string;
    const both = async () => { await syncWith(A, B); await syncWith(B, A); };
    await both();
    for (let i = 0; i < 12; i++) {
      if (i % 4 === 0) {
        await both();
        await B.rpc("update_event", { id: a1, input: ev("a1-" + i, LONG) });
        await A.rpc("update_event", { id: b1, input: ev("b1-" + i, LONG) });
        await both();
      }
      await A.rpc("create_event", { input: ev("bad", LONG) }); await A.rpc("create_event", { input: ev("okA" + i) });
      await B.rpc("create_event", { input: ev("bad", LONG) }); await B.rpc("create_event", { input: ev("okB" + i) });
    }
    await both();
    await rig.upgrade(A); await rig.upgrade(B);
    const C = await rig.neu("C");
    await pairDevices(C, A); await pairDevices(C, B);
    const first = [(await syncWith(C, A)).outcome.state, (await syncWith(C, B)).outcome.state];
    const oks = async () => (await titlesOfAll(C)).filter((t) => t.startsWith("ok")).length;
    const n1 = await oks();
    const dump = `ok=${n1} pend=${JSON.stringify(pendingOf(C).map((p) => p.local_seq))} outcomes=${first.join(",")}`;
    expect(n1, `every healthy appointment after ONE session with each holder: ${dump}`).toBe(24);
    expect(pendingOf(C), dump).toEqual([]);
    const before = snapshot(C);
    expect(before.quarantine.filter((r) => r.startsWith("invalid_change_record")).length, "the refused creating records are listed").toBeGreaterThanOrEqual(26);
    await stopKeep(C); await startAgain(C);
    await syncWith(C, A); await syncWith(C, B);
    const after = snapshot(C);
    expect(await oks(), "nothing lost after the restart").toBe(24);
    expect(after.changes, "nothing applied twice, nothing lost").toBe(before.changes);
    expect(after.distinct).toBe(after.changes);
    expect(after.quarantine, "the refused numbers stay refused and listed").toEqual(before.quarantine);
    expect(after.pending).toBe(0);
    expect(activeQuarantine(C).length).toBeGreaterThanOrEqual(26);
  }, T);
}

// ---------------------------------------------------------------------------------------------
// finding 4
const RID_BY = RID_1;
interface Pair { A: RealSidecar; B: RealSidecar; sid: string; x: string }
async function pair2(): Promise<Pair> {
  const A = await rig.neu("A"), B = await rig.neu("B");
  await pairDevices(A, B);
  const x = (await A.rpc("create_event", { input: ev("gym", "", { recurrenceRule: RULE0 }) })).id as string;
  const sid = (await A.rpc("list_series"))[0].seriesId as string;
  await settle([A, B]);
  return { A, B, sid, x };
}
/** Answer every open question on `d` with the version written by `other`, then check live rows = restart rows = other device's rows. */
async function answerAllAndCompare(d: RealSidecar, other: RealSidecar, label: string): Promise<number> {
  let answered = 0;
  for (let guard = 0; guard < 6; guard++) {
    const open = (await d.rpc("list_conflicts", {})).conflicts as Array<{ conflict_id: string }>;
    if (open.length === 0) break;
    try { await keepVersionOf(d, open[0]!.conflict_id, other); } catch { await d.rpc("resolve_conflict", { conflict_id: open[0]!.conflict_id, option: { kind: "keep_mine" } }); }
    answered++;
  }
  expect(answered, `${label}: setup: a question was produced and answered`).toBeGreaterThan(0);
  const live = JSON.stringify(stateOf(d));
  await stopKeep(d); await startAgain(d);
  expect(JSON.stringify(stateOf(d)), `${label}: directly after the answer the rows equal those after a restart`).toBe(live);
  await settle([d, other]);
  expect(JSON.stringify(stateOf(d)), `${label}: after sync the answering device equals the other device`).toBe(JSON.stringify(stateOf(other)));
  expect(openKeys(d), `${label}: nothing left open`).toEqual([]);
  return answered;
}

describe("r3-4 an answer about a date that became its own appointment (seed 1099)", () => {
  test("title: both rename the date, B also changes the repeat so the date becomes its own appointment; B answers", async () => {
    const { A, B, sid } = await pair2();
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { title: "from A" } });
    await B.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { title: "from B" } });
    await B.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settle([A, B]);
    expect(sepEvents(B), "setup: the date is its own appointment").toEqual([sepIdOf(sid, RID_BY)]);
    await answerAllAndCompare(B, A, "title");
  }, T);

  test("time: both move the date, B also changes the repeat; B answers", async () => {
    const { A, B, sid } = await pair2();
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { start_wall: "2027-01-25T10:30" } });
    await B.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { start_wall: "2027-01-25T14:00" } });
    await B.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settle([A, B]);
    await answerAllAndCompare(B, A, "time");
  }, T);

  test("reminder: both change the same reminder of the date's appointment (after it separated); B answers", async () => {
    const { A, B, sid } = await pair2();
    await B.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { title: "moved" } });
    await B.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settle([A, B]);
    const sep = sepIdOf(sid, RID_BY);
    expect(sepEvents(A), "setup: separate on A").toEqual([sep]);
    await A.rpc("set_reminder", { event_id: sep, minutes_before: 10, enabled: true });
    await settle([A, B]);
    const member = q<any>(A, "SELECT member_id m FROM reminders WHERE entity_id = ?", sep)[0]?.m;
    expect(member, "setup: a reminder member exists").toBeDefined();
    await A.rpc("set_reminder", { event_id: sep, minutes_before: 15, enabled: true });
    await B.rpc("set_reminder", { event_id: sep, minutes_before: 30, enabled: true });
    await settle([A, B]);
    const open = (await B.rpc("list_conflicts", {})).conflicts as any[];
    expect(open.length, `setup: a reminder question exists (set_reminder on an existing reminder edits the same member): ${JSON.stringify(open)}`).toBeGreaterThan(0);
    await answerAllAndCompare(B, A, "reminder");
  }, T);

  test("repeat rule: both change the repeat rule differently, the date moved before; B answers", async () => {
    const { A, B, sid } = await pair2();
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_BY, patch: { title: "moved" } });
    await settle([A, B]);
    await A.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=8" });
    await B.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await settle([A, B]);
    const open = (await B.rpc("list_conflicts", {})).conflicts as any[];
    expect(open.length, `setup: a repeat-rule question exists: ${JSON.stringify(open)}`).toBeGreaterThan(0);
    await answerAllAndCompare(B, A, "rule");
  }, T);
});
void link; void conflictFor; void hasEv;
