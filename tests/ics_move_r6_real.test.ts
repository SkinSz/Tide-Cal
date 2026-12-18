// DC-23 A.2.7 on REAL devices (built backend processes over real Noise TCP): "deleted" follows the causal order of the
// changes, never the time of day of a device; an open delete question is left alone by an import and reported.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, pairDevices, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, mkDevice, q, setClock, settle } from "./helpers/stepb_real.ts";
import { keepMine, listConflicts, openKeys, rows, stateOf } from "./helpers/a1_real.ts";
import { cal, idOf, timedLines, vevent } from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "icsmover6";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const T = 300_000;
const UID = "r6-single@x";
const file = cal(vevent(...timedLines(UID, "Single")));
const id = idOf(UID);
const imp = async (d: RealSidecar) => (await d.rpc("import_ics", { ics_text: file })).report;
const changeIds = (d: RealSidecar): string[] => q<{ change_id: string }>(d, "SELECT change_id FROM changes ORDER BY change_id").map((r) => r.change_id);
const has = (d: RealSidecar): boolean => (rows(d).events as any[]).some((e) => e.event_id === id);
async function pair(tag: string): Promise<[RealSidecar, RealSidecar]> {
  const a = mkDevice(`${tag}a`, bundle, live), b = mkDevice(`${tag}b`, bundle, live);
  await a.ready(); await b.ready();
  await pairDevices(a, b);
  return [a, b];
}

describe("A.2.7 deleted follows the causal order, not the time of day", () => {
  test("A.2.7: the importing device's clock is one hour ahead; another device deletes and imports the same file: it stays deleted everywhere", async () => {
    const [a, b] = await pair("r6c");
    await setClock(a, Date.now() + 3_600_000);            // A: one hour ahead
    expect((await imp(a)).created).toEqual([UID]);          // A's records carry a time one hour in the future
    await settle(a, b);
    expect(has(b), "B received the appointment").toBe(true);
    await b.rpc("delete_event", { id });                   // B deletes after having seen it (causally later, wall clock earlier)
    const rb = await imp(b);
    expect(has(b), "B: not brought back by its own import").toBe(false);
    expect(JSON.stringify(rb.skipped), "reported as left out").toContain(UID);
    await settle(a, b);
    const ra = await imp(a);                               // A, whose clock is ahead, imports the same file again
    expect(JSON.stringify(ra.skipped), "A: reported as left out").toContain(UID);
    await settle(a, b);
    for (const d of [a, b]) {
      expect(has(d), `${d.name}: stays deleted`).toBe(false);
      expect(openKeys(d), `${d.name}: no question`).toEqual([]);
    }
    expect(stateOf(b)).toEqual(stateOf(a));
    expect(changeIds(b)).toEqual(changeIds(a));
  }, T);

  test("A.2.7: the deleting device's clock is the one that is ahead: a later import elsewhere still does not bring it back", async () => {
    const [a, b] = await pair("r6d");
    await imp(a); await settle(a, b);
    await setClock(b, Date.now() + 3_600_000);
    await b.rpc("delete_event", { id });
    await settle(a, b);
    await imp(a);
    await settle(a, b);
    for (const d of [a, b]) expect(has(d), `${d.name}: stays deleted`).toBe(false);
    expect(stateOf(b)).toEqual(stateOf(a));
  }, T);

  test("A.2.7: an open delete question: an import leaves it open, writes nothing, and reports the appointment as left out; one answer settles it", async () => {
    const [a, b] = await pair("r6q");
    await imp(a);
    await a.rpc("delete_event", { id });
    await imp(b);                                          // B did not know of the delete: an ordinary open question
    await settle(a, b);
    const open = openKeys(b);
    expect(open.length, "precondition: the question is open").toBeGreaterThan(0);
    const before = changeIds(b);
    const r = await imp(b);                                // import again while it is open
    expect(openKeys(b), "still open, not answered by the import").toEqual(open);
    expect(changeIds(b), "writes nothing").toEqual(before);
    expect(JSON.stringify(r.skipped), "reported as left out").toContain(UID);
    expect(r.created).toEqual([]);
    const ra = await imp(a);
    expect(JSON.stringify(ra.skipped)).toContain(UID);
    await settle(a, b);
    expect(openKeys(a), "A shows the same open question").toEqual(open);
    // ONE answer settles it
    const first = (await listConflicts(b)).find((c) => c.entity_id === id)!;
    await keepMine(b, first.conflict_id);
    await settle(a, b);
    for (const d of [a, b]) expect(openKeys(d), `${d.name}: settled`).toEqual([]);
    expect(stateOf(b)).toEqual(stateOf(a));
  }, T);
});
