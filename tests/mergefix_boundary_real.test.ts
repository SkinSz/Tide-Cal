// Merge-fix test 3 (lead ruling 1, boundary): the borrowing rule of DC-12 R1 applies ONLY when the start change's valid causal past
// holds a valid whole-appointment record of the base. Here the base is known only through a REFUSED (over-limit) record, so
// nothing separates before the repair, on a holder (stored the long note before the update) and on a refuser alike (DC-12 TR-9,
// TR-10), at every stage; after the shortened record (S) the date separates identically everywhere and inherits S's note, never
// an empty value. Same shape as design test 52p-3, but the series and the repeat rule are made with make_series (real devices).
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import {
  LONG, RID_1, RULE0, RULE_BIWEEKLY, SHORT, T, buildDebugBundle, ev, expectSameRows, mesh, pairDevices, q, removeDebugBundle, restart, save, sepEvents, sepIdOf,
  start, syncWith, type RealSidecar,
} from "./helpers/mergefix_real.ts";

let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle("mfxb"); }, 300_000);
afterAll(() => removeDebugBundle("mfxb"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });
const DEFAULT = { NOTES: 5000 };

test("3 base known only through a refused record: nothing separates until the repair; holder and refuser equal at every stage", async () => {
  const H1 = await start("H1", bundle, live, { NOTES: 100_000 }), H2 = await start("H2", bundle, live, { NOTES: 100_000 }), R = await start("R", bundle, live, DEFAULT);
  await pairDevices(H1, H2); await pairDevices(R, H1); await pairDevices(R, H2);
  const e = await H1.rpc("create_event", { input: ev("Long note", LONG) });
  await syncWith(H2, H1);
  const { seriesId } = await H1.rpc("make_series", { event_id: e.id, rule: RULE0 }); // R0
  await H1.rpc("update_occurrence", { series_id: seriesId, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } }); // O
  await H1.rpc("update_series_rule", { series_id: seriesId, rule: RULE_BIWEEKLY }); // R1: excludes the date
  const cur = (await H2.rpc("list_events", { from_ms: null, to_ms: null })).find((x: any) => x.id === e.id);
  await H2.rpc("update_event", { id: e.id, input: { title: cur.title, description: cur.description, startMs: cur.startMs + 3_600_000, endMs: cur.endMs + 3_600_000, allDay: false } }); // X: no rule in its past
  await mesh([H1, H2], 3);
  // the update: both holders now start with the real limit, the long note is no longer valid
  await restart(H1, DEFAULT); await restart(H2, DEFAULT);
  const none = (label: string): void => { for (const d of [H1, H2, R]) expect(sepEvents(d), `${label}: ${d.name} lists no separate appointment`).toEqual([]); };
  none("after the update (holders)");
  await syncWith(R, H1); none("refuser pulled from holder 1");
  await syncWith(R, H2); none("refuser pulled from holder 2");
  for (const d of [H1, H2, R]) await restart(d, DEFAULT);
  none("after a restart of everything");
  await mesh([H1, H2, R], 3); none("after a full mesh, before the repair");
  expect(q(R, "SELECT 1 FROM events WHERE event_id = ?", e.id), "the refuser has no appointment yet (the creating record was refused)").toEqual([]);
  // S: the user shortens the note (a plain Save) on a holder
  await save(H1, e.id, { description: SHORT });
  await mesh([H1, H2, R], 3);
  const sep = sepIdOf(seriesId, RID_1);
  for (const d of [H1, H2, R]) {
    expect(sepEvents(d), `after S: ${d.name}`).toEqual([sep]);
    const row = q<any>(d, "SELECT title, description FROM events WHERE event_id = ?", sep)[0];
    expect([row.title, row.description], `after S: ${d.name} title and the note it inherits from S (never empty)`).toEqual(["Moved", SHORT]);
  }
  expectSameRows([H1, H2, R], "after S");
  for (const d of [H1, H2, R]) await restart(d, DEFAULT);
  expectSameRows([H1, H2, R], "after S and a restart");
}, T);
