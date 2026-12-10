// r5.3 repair, design B tests 52b, 52c, 52d, 52e, 52g (receiver), 52i, 52j, 52k (receiver). REAL instances over real Noise TCP:
// A and A2 are HOLDERS (base build wrote the 6,000-character note, then the build under test runs their folders); B is a fresh
// REFUSER of the build under test. The pre-edit state is built once and copied per test (masters), so every ordering starts equal.
// Expected values come from DC-01 3.5 f, DC-03 [A1]-2.1, DC-04 4.3 f, DC-08 D.7, DC-12 R1/TR-10 and the design text. RED until built.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { conflictFor, keepVersionOf, listConflicts, openRecords, noOpenConflictsOf } from "./helpers/r53_conf.ts";
import {
  HOUR, LINK_ORDERS, LONG, RID_1, SHORT, START, T, activeQuarantine, changesOfEntity, describeQ, dump, eventOf, expectSameView, hasEv, initRig, link, makeRig,
  maxOwnSeq, ownSince, plantHolders, q, quarantineRows, save, sepEvents, sepIdOf, settle, stateOf, whole, type Planted,
} from "./helpers/r53_real.ts";

const rig = makeRig("r53sync");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());

async function trio(p: Planted): Promise<{ A: RealSidecar; A2: RealSidecar; B: RealSidecar; all: RealSidecar[] }> {
  const A = await rig.clone(p.A, "A"), A2 = await rig.clone(p.A2, "A2"), B = await rig.clone(p.B, "B");
  return { A, A2, B, all: [A, A2, B] };
}
/** The three links in the given order, each both ways. */
async function runLinks(d: { A: RealSidecar; A2: RealSidecar; B: RealSidecar }, order: [number, number, number]): Promise<void> {
  const links: Array<[RealSidecar, RealSidecar]> = [[d.A, d.B], [d.A2, d.B], [d.A, d.A2]];
  for (const i of order) await link(links[i]![0], links[i]![1]);
}
const fields = (d: RealSidecar, x: string): string[] => openRecords(d).filter((r) => r.entity_id === x).map((r) => r.field_path).sort();
const noActive = (ds: RealSidecar[]): void => { for (const d of ds) expect(activeQuarantine(d), `${d.name}: no entry left in Sync errors (owner A = 1): ${describeQ(d)}`).toEqual([]); };
const pick = (...i: number[]): Array<[string, [number, number, number]]> => i.map((k) => [LINK_ORDERS[k]!.join(""), LINK_ORDERS[k]!]);
const E_TITLE = "E title";
const E2_START = START + 2 * HOUR;

let plain: Planted;
describe("52b-52d concurrent edits on a holder (non-repeating appointment)", () => {
  beforeAll(async () => { plain = await plantHolders(rig); }, 600_000);

  test.each(pick(0, 1, 2, 3, 4, 5))("52b concurrent edit on a holder, link order %s: one title and one time question, notes equal and short, same on all three, nothing left in Sync errors, answering converges", async (_n, order) => {
    const d = await trio(plain);
    const x = plain.x;
    await save(d.A, x, { description: SHORT });                                   // S (the repair)
    await save(d.A2, x, { title: E_TITLE });                                      // E
    await save(d.A2, x, { startMs: E2_START, endMs: E2_START + HOUR });           // E2
    await runLinks(d, order);
    await settle(d.all);
    for (const s of d.all) {
      expect(await eventOf(s, x), `${s.name} has the appointment: ${dump(s)}`).toBeDefined();
      expect((await eventOf(s, x)).description, `${s.name}: notes short`).toBe(SHORT);
      expect(fields(s, x), `${s.name}: exactly a title and a time question, no notes question`).toEqual(["schedule", "title"]);
    }
    const det = JSON.stringify(await d.B.rpc("conflict_detail", { conflict_id: (await conflictFor(d.B, x, "title")).conflict_id }));
    expect(det).toContain(E_TITLE);
    expect(det).toContain("Long note");
    expectSameViewOpen(d.all);
    noActive(d.all);
    // the refuser's history is the holders' history without the refused record
    const ids = (s: RealSidecar) => new Set(changesOfEntity(s, x).map((c) => c.change_id));
    expect(ids(d.A).has(plain.cId), "holder keeps the old record").toBe(true);
    expect(ids(d.B).has(plain.cId), "refuser never stored it").toBe(false);
    expect([...ids(d.A)].filter((i) => i !== plain.cId).sort()).toEqual([...ids(d.B)].sort());
    // answering on B converges everywhere (title and time both answered with A2's version)
    await keepVersionOf(d.B, (await conflictFor(d.B, x, "title")).conflict_id, d.A2);
    await keepVersionOf(d.B, (await conflictFor(d.B, x, "schedule")).conflict_id, d.A2);
    await settle(d.all);
    for (const s of d.all) { expect(openRecords(s), s.name).toEqual([]); expect((await eventOf(s, x)).title, s.name).toBe(E_TITLE); expect((await eventOf(s, x)).startMs, s.name).toBe(E2_START); }
    expectSameView(d.all, "after answering");
  }, T);

  test("52c an edit that reaches the refuser BEFORE the shortened version is set aside as dependent, then applied at the next session after it arrives; history equals the holders' minus the refused record", async () => {
    const d = await trio(plain);
    const x = plain.x;
    await save(d.A2, x, { title: E_TITLE });
    await save(d.A, x, { description: SHORT });
    await link(d.B, d.A2);
    expect(await eventOf(d.B, x), "B still lacks the appointment").toBeUndefined();
    const dep = activeQuarantine(d.B).filter((r) => r.reason === "depends_on_quarantined_change" && r.raw?.entity_id === x && r.raw?.field_path === "title");
    expect(dep, `the edit is set aside as dependent: ${describeQ(d.B)}`).toHaveLength(1);
    await link(d.B, d.A);
    expect(await eventOf(d.B, x), "S created the appointment on B").toBeDefined();
    await settle(d.all);
    const row = quarantineRows(d.B).find((r) => r.reason === "depends_on_quarantined_change" && r.raw?.field_path === "title");
    expect(row?.resolved, `its Sync errors row is resolved: ${describeQ(d.B)}`).toBe(true);
    noActive(d.all);
    expect(fields(d.B, x)).toEqual(["title"]);
    expectSameViewOpen(d.all);
    const ids = (s: RealSidecar) => changesOfEntity(s, x).map((c) => c.change_id).filter((i) => i !== plain.cId).sort();
    expect(ids(d.B)).toEqual(ids(d.A));
  }, T);

  test.each(pick(0, 1, 2, 3, 4, 5))("52d both holders shorten with different texts, link order %s: ONE notes question, no title or time question, same on all three; answering converges", async (_n, order) => {
    const d = await trio(plain);
    const x = plain.x;
    await save(d.A, x, { description: "short from A" });
    await save(d.A2, x, { description: "short from A2" });
    await runLinks(d, order);
    await settle(d.all);
    for (const s of d.all) expect(fields(s, x), `${s.name}: ${dump(s)}`).toEqual(["description"]);
    expectSameViewOpen(d.all);
    noActive(d.all);
    await keepVersionOf(d.B, (await conflictFor(d.B, x, "description")).conflict_id, d.A2);
    await settle(d.all);
    for (const s of d.all) { expect(openRecords(s), s.name).toEqual([]); expect((await eventOf(s, x)).description).toBe("short from A2"); }
    expectSameView(d.all, "after answering");
  }, T);

  test.each(pick(0, 5))("52e A2 deletes while A shortens, link order %s: the usual edit-versus-delete question on every device with the same participants", async (_n, order) => {
    const d = await trio(plain);
    await save(d.A, plain.x, { description: SHORT });
    await d.A2.rpc("delete_event", { id: plain.x });
    await runLinks(d, order);
    await settle(d.all);
    for (const s of d.all) expect((await listConflicts(s)).filter((c) => c.entity_id === plain.x).length, `${s.name} shows the question: ${dump(s)}`).toBeGreaterThan(0);
    expectSameViewOpen(d.all);
    noActive(d.all);
  }, T);
});

/** Rows and open records must agree everywhere EXCEPT the rows of an entity that is open (each device keeps its own value there). */
function expectSameViewOpen(ds: RealSidecar[]): void {
  const keys = (s: RealSidecar) => openRecords(s).map((r) => `${r.entity_id}|${r.field_path}|${r.participants.join(",")}`).sort();
  for (const s of ds.slice(1)) expect(keys(s), `${s.name} holds the open records ${ds[0]!.name} holds`).toEqual(keys(ds[0]!));
  const open = new Set(openRecords(ds[0]!).map((r) => r.entity_id));
  const strip = (s: RealSidecar) => { const v = stateOf(s); return { ...v, events: v.events.filter((e: any) => !open.has(e.event_id)), reminders: v.reminders.filter((r: any) => !open.has(r.entity_id)) }; };
  for (const s of ds.slice(1)) expect(strip(s), `${s.name} holds what ${ds[0]!.name} holds (open entities left out)`).toEqual(strip(ds[0]!));
}

describe("52i B1 holder versus refuser, repeating appointment with a moved date (history C, R0, O, R1, then S)", () => {
  let rep: Planted;
  beforeAll(async () => { rep = await plantHolders(rig, { repeat: true, moved: true, ruleEdit: true }); }, 600_000);
  const sep = () => sepIdOf(rep.sid!, RID_1);
  const TEN_THIRTY = Date.UTC(2027, 0, 25, 9, 30);

  test("52i-0 BEFORE S: no separate appointment depends on the invalid record, on any device (stale rows removed at the update)", async () => {
    const d = await trio(rep);
    for (const s of d.all) expect(sepEvents(s), `${s.name}: no evt-sep row before the shortened version exists`).toEqual([]);
  }, T);

  test.each(pick(0, 1, 2, 3, 4, 5))("52i S keeps the time, link order %s: the same separate appointment (id, title, notes, schedule), series, event rows and conflict rows on holder, second holder and refuser", async (_n, order) => {
    const d = await trio(rep);
    await save(d.A, rep.x, { description: SHORT });
    await runLinks(d, order);
    await settle(d.all);
    expectSameView(d.all, "52i");
    noActive(d.all);
    for (const s of d.all) {
      expect(sepEvents(s), `${s.name}: the moved date is its own appointment`).toEqual([sep()]);
      const row = q<any>(s, "SELECT title, description, utc_start_ms FROM events WHERE event_id = ?", sep())[0];
      expect(row.title).toBe("Moved");
      expect(row.description, `${s.name}: inherited notes come from the valid record S`).toBe(SHORT);
      expect(row.utc_start_ms).toBe(TEN_THIRTY);
    }
  }, T);

  test.each(pick(0, 3))("52i S's save also changes the time (T separate), link order %s: identical on all three", async (_n, order) => {
    const d = await trio(rep);
    await save(d.A, rep.x, { description: SHORT, startMs: START + HOUR, endMs: START + 2 * HOUR });
    await runLinks(d, order);
    await settle(d.all);
    expectSameView(d.all, "52i with a time change");
    noActive(d.all);
    expect(sepEvents(d.B), "the refuser lists what the holders list").toEqual(sepEvents(d.A));
    const w = whole(ownSince(d.A, maxOwnSeq(d.A) - 2));
    void w;
  }, T);
});

describe("52g real: rule over 1,000 characters repaired by the creating form", () => {
  const LONGRULE = "FREQ=WEEKLY;COUNT=5;BYDAY=" + "MO,".repeat(330) + "MO";
  let pr: Planted;
  beforeAll(async () => { pr = await plantHolders(rig, { repeat: true, moved: true, longRule: LONGRULE, shortNotes: true }); }, 600_000);
  test.each(pick(0, 1, 2, 3, 4, 5))("52g-4 link order %s: a fresh device that refused the original series record creates the series from the creating form; rows and the separated date equal on all", async (_n, order) => {
    const d = await trio(pr);
    expect(q(d.B, "SELECT 1 FROM series WHERE series_id = ?", pr.sid).length, "B lacks the series before the repair").toBe(0);
    await d.A.rpc("update_series_rule", { series_id: pr.sid, rule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12" });
    await runLinks(d, order);
    await settle(d.all);
    expectSameView(d.all, "52g");
    noActive(d.all);
    expect(q<any>(d.B, "SELECT recurrence_rule r FROM series WHERE series_id = ?", pr.sid)[0]?.r).toBe("FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12");
    expect(sepEvents(d.B)).toEqual(sepEvents(d.A));
  }, T);
});

describe("52j answer after fallback", () => {
  let plain: Planted;
  beforeAll(async () => { plain = await plantHolders(rig); }, 600_000);
  test("52j-1 title question open, notes shortened (groups, repair pending), then the answer: the resolution record is followed by the whole-appointment record in the same transaction; the refuser creates the appointment", async () => {
    const d = await trio(plain);
    const x = plain.x;
    await save(d.A, x, { title: "A title" });
    await save(d.A2, x, { title: "A2 title" });
    await link(d.A, d.A2);
    const cT = await conflictFor(d.A, x, "title");
    const n0 = maxOwnSeq(d.A);
    await save(d.A, x, { description: SHORT });
    expect(ownSince(d.A, n0).map((c) => c.field_path), "an open question: field groups as today").toEqual(["description"]);
    const n1 = maxOwnSeq(d.A);
    await keepVersionOf(d.A, cT.conflict_id, d.A2);
    const w = ownSince(d.A, n1);
    expect(w.length, "resolution record(s) then S").toBeGreaterThanOrEqual(2);
    const last = w[w.length - 1]!;
    expect([last.entity_type, last.field_path, last.operation]).toEqual(["event", "event", "set"]);
    expect(last.payload.value).toMatchObject({ title: "A2 title", description: SHORT });
    expect(w.slice(0, -1).every((c) => !(c.field_path === "event")), "S is written after the resolution").toBe(true);
    expect(w.every((c, i) => i === 0 || c.local_seq === w[i - 1]!.local_seq + 1)).toBe(true);
    await settle(d.all);
    expect((await eventOf(d.B, x))?.description, `the refuser created the appointment: ${dump(d.B)}`).toBe(SHORT);
    noActive(d.all);
  }, T);
  test("52j-2 with a question still open on the time field no whole-appointment record is written; the repair stays pending until the last is answered", async () => {
    const d = await trio(plain);
    const x = plain.x;
    await save(d.A, x, { title: "A title" });
    await save(d.A, x, { startMs: START + HOUR, endMs: START + 2 * HOUR });
    await save(d.A2, x, { title: "A2 title" });
    await save(d.A2, x, { startMs: E2_START, endMs: E2_START + HOUR });
    await link(d.A, d.A2);
    await save(d.A, x, { description: SHORT });
    const n1 = maxOwnSeq(d.A);
    await keepVersionOf(d.A, (await conflictFor(d.A, x, "title")).conflict_id, d.A2);
    expect(whole(ownSince(d.A, n1)), "time still open: no whole-appointment record").toEqual([]);
    expect(await eventOf(d.B, x), "the refuser still lacks it").toBeUndefined();
    const n2 = maxOwnSeq(d.A);
    await keepVersionOf(d.A, (await conflictFor(d.A, x, "schedule")).conflict_id, d.A2);
    expect(whole(ownSince(d.A, n2)), "the last answer carries it").toHaveLength(1);
    await settle(d.all);
    expect((await eventOf(d.B, x))?.description).toBe(SHORT);
  }, T);
});

describe("52k shortened before the update (case ii) and its receivers", () => {
  let pre: Planted;
  beforeAll(async () => { pre = await plantHolders(rig, { shortenedBeforeUpdate: true }); }, 600_000);
  test("52k-1 nothing is written by itself: after start-up and full sync rounds the refuser still lacks the appointment (and shows its entries) and no device wrote a record", async () => {
    const d = await trio(pre);
    const n = [maxOwnSeq(d.A), maxOwnSeq(d.A2)];
    await settle(d.all);
    expect([maxOwnSeq(d.A), maxOwnSeq(d.A2)], "no record written without a save").toEqual(n);
    expect(await eventOf(d.B, pre.x), "B lacks the appointment until one save").toBeUndefined();
    expect(activeQuarantine(d.B).length, describeQ(d.B)).toBeGreaterThan(0);
  }, T);
  test("52k-2 one plain Save on a holder repairs it: the refuser creates the appointment and applies its set-aside shortening; its entries close; the other holder (which holds C and N) stops being pending once it stores S", async () => {
    const d = await trio(pre);
    const n0 = maxOwnSeq(d.A);
    await save(d.A, pre.x, {});
    expect(whole(ownSince(d.A, n0)), "one plain Save writes the whole-appointment record").toHaveLength(1);
    await settle(d.all);
    expect((await eventOf(d.B, pre.x))?.description, dump(d.B)).toBe("N".repeat(80));
    noActive(d.all);
    expectSameView(d.all, "52k");
    const n1 = maxOwnSeq(d.A2);
    await save(d.A2, pre.x, {});
    expect(maxOwnSeq(d.A2), "A2 stores S from A: no longer pending, a plain Save writes nothing").toBe(n1);
  }, T);
});
void hasEv; void LONG; void noOpenConflictsOf; void quarantineRows;
