// Review round 2, M1: one refused long note must not make UNRELATED appointments look broken. Real instances over real Noise TCP.
// A (base build wrote the 6,000-character note, then the build under test) holds; C is a fresh refuser of the build under test.
// Expected, from DC-04 4.3 f (a change is set aside as a dependent only because ITS OWN target never became available; a change
// that finds its target gone through a delete is simply done), DC-08 D.7 (Sync errors list only real problems, an entry closes by
// itself) and DC-03 [A1] (an answered question is answered on every device): no Sync errors entry about "lunch", the question
// about "gym" is closed everywhere, in both variants (note refused, note repaired before C's first sync). Guard: an edit of an
// appointment whose creating record really was refused is still set aside and later applied by the retry.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { HOUR, LONG, SHORT, START, T, activeQuarantine, conflictFor, describeQ, ev, eventOf, hasEv, initRig, keepVersionOf, link, makeRig, openKeys, pairDevices, q, quarantineRows, save, settle } from "./helpers/r2fix_real.ts";

const rig = makeRig("r2fixm1");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());
void HOUR; void START;

interface Setup { A: RealSidecar; C: RealSidecar; note: string; lunch: string; gym: string }
async function setup(variant: "refused" | "repaired" | "healthy"): Promise<Setup> {
  const A = await rig.old("A");
  const note = (await A.rpc("create_event", { input: ev("note", variant === "healthy" ? SHORT : LONG) })).id as string;
  const lunch = (await A.rpc("create_event", { input: ev("lunch") })).id as string;
  const gym = (await A.rpc("create_event", { input: ev("gym") })).id as string;
  await rig.upgrade(A);
  if (variant === "repaired") await save(A, note, { description: SHORT }); // before C's first sync: the whole-appointment record covers the long one
  const C = await rig.neu("C");
  await pairDevices(C, A);
  await link(C, A);
  expect(hasEv(C, lunch) && hasEv(C, gym), "setup: C has the healthy appointments").toBe(true);
  expect(hasEv(C, note), `setup: the note is ${variant === "refused" ? "refused (missing)" : "present"} on C`).toBe(variant !== "refused");
  return { A, C, note, lunch, gym };
}
const about = (d: RealSidecar, ids: string[]) => activeQuarantine(d).filter((r) => ids.includes(r.raw?.entity_id));
const entriesOtherThan = (d: RealSidecar, note: string) => activeQuarantine(d).filter((r) => r.raw?.entity_id !== note);

for (const variant of ["refused", "repaired", "healthy"] as const) {
  describe(`M1 note ${variant}`, () => {
    test("both devices delete lunch: no Sync errors entry about it, on either device", async () => {
      const { A, C, note, lunch } = await setup(variant);
      await A.rpc("delete_event", { id: lunch });
      await C.rpc("delete_event", { id: lunch });
      await settle([A, C]);
      expect(about(C, [lunch]), `C: nothing about lunch (${describeQ(C)})`).toEqual([]);
      expect(about(A, [lunch]), `A: nothing about lunch (${describeQ(A)})`).toEqual([]);
      expect(entriesOtherThan(C, note), `C lists only the note: ${describeQ(C)}`).toEqual([]);
      const want = variant === "refused" ? 1 : 0;
      expect((await C.rpc("quarantine_stats")).active, `the badge on C counts only the refused note (${describeQ(C)})`).toBe(want);
      expect(hasEv(A, lunch) || hasEv(C, lunch)).toBe(false);
    }, T);

    test("C deletes gym, A edits it, the question is answered 'deleted' on A: closed on every device, nothing listed about gym", async () => {
      const { A, C, note, gym } = await setup(variant);
      await C.rpc("delete_event", { id: gym });
      await save(A, gym, { title: "gym late" });
      await settle([A, C]);
      const cid = (await conflictFor(A, gym, "title")).conflict_id;
      await keepVersionOf(A, cid, C); // "deleted"
      await settle([A, C]);
      for (const d of [A, C]) {
        expect(openKeys(d), `${d.name}: no question left (${describeQ(d)})`).toEqual([]);
        expect((await d.rpc("list_conflicts", {})).total_unresolved, `${d.name}: the list shows none`).toBe(0);
        expect(hasEv(d, gym), `${d.name}: gym is gone`).toBe(false);
        expect(about(d, [gym]), `${d.name}: nothing listed about gym: ${describeQ(d)}`).toEqual([]);
      }
      expect(entriesOtherThan(C, note), `C lists only the note: ${describeQ(C)}`).toEqual([]);
    }, T);
  });
}

describe("M1 guard", () => {
  test("an edit of an appointment whose creating record WAS refused is still set aside ('set aside too') and applied by the retry after the repair", async () => {
    const A = await rig.old("A");
    const note = (await A.rpc("create_event", { input: ev("note", LONG) })).id as string;
    await rig.upgrade(A);
    await save(A, note, { title: "note2" }); // a title edit; the notes are still long, so it goes out as its own record
    const C = await rig.neu("C");
    await pairDevices(C, A);
    await link(C, A);
    expect(await eventOf(C, note), "setup: C lacks the appointment").toBeUndefined();
    const dep = quarantineRows(C).filter((r) => r.reason === "depends_on_quarantined_change" && r.raw?.entity_id === note);
    expect(dep.length, `the edit is set aside too: ${describeQ(C)}`).toBe(1);
    expect(dep[0]!.resolved).toBe(false);
    await save(A, note, { description: SHORT }); // the repair (whole-appointment record)
    await settle([A, C]);
    const e = await eventOf(C, note);
    expect([e?.title, e?.description], `C creates the appointment and the edit is applied: ${describeQ(C)}`).toEqual(["note2", SHORT]);
    expect(activeQuarantine(C), `nothing left in Sync errors: ${describeQ(C)}`).toEqual([]);
    expect(q(C, "SELECT 1 FROM quarantine WHERE quarantine_reason = 'depends_on_quarantined_change' AND resolved_at_hlc IS NULL").length).toBe(0);
  }, T);
});
