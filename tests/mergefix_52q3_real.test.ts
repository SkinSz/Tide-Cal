// Merge-fix test 7 = design test 52q-3 of r5.3: a stale separate appointment that has its OWN REPEAT is removed at the update with
// its child series and date rows first (DC-12 TR-11, D7 order: overrides, series row, reminders, appointment row). It could not be set
// up before because no public operation added a repeat to an existing appointment; make_series now does. REAL devices: the holder runs
// with a raised note limit (the old build could not make a repeat), then starts with the real limit (the update).
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import {
  LONG, RID_1, RULE0, RULE_BIWEEKLY, SHORT, T, buildDebugBundle, changesOfEntity, ev, expectSameView, mesh, openDb, pairDevices, q, removeDebugBundle, restart, save, sepEvents,
  sepIdOf, start, stateOf, type RealSidecar,
} from "./helpers/mergefix_real.ts";

let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle("mfx52q"); }, 300_000);
afterAll(() => removeDebugBundle("mfx52q"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });
const DEFAULT = { NOTES: 5000 };

test("52q-3 stale separate appointment with its own repeat: child series, date rows, reminders and the appointment are removed; the date row is rebuilt; nothing is left dangling; a second start changes nothing; after the shortening everything returns identically on holder and refuser", async () => {
  const A = await start("A", bundle, live, { NOTES: 100_000 });
  const x = (await A.rpc("create_event", { input: ev("Long note", LONG, { recurrenceRule: RULE0 }) })).id as string;
  const sid = (await A.rpc("list_series"))[0].seriesId as string;
  await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Moved", start_wall: "2027-01-25T10:30" } });
  await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY }); // the date no longer fits: its own appointment
  const sep = sepIdOf(sid, RID_1);
  expect(sepEvents(A), "setup: the date is its own appointment").toEqual([sep]);
  await save(A, sep, { title: "Own edit" });
  await A.rpc("set_reminder", { event_id: sep, minutes_before: 15, enabled: true });
  const child = await A.rpc("make_series", { event_id: sep, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=4" }); // its OWN repeat
  await A.rpc("update_occurrence", { series_id: child.seriesId, recurrence_id: "20270201T103000", patch: { title: "child date" } });
  expect(q(A, "SELECT 1 FROM series WHERE base_event_id = ?", sep), "setup: own repeat exists").toHaveLength(1);
  expect(q(A, "SELECT 1 FROM occurrence_overrides WHERE series_id = ?", child.seriesId), "setup: own date row exists").toHaveLength(1);
  expect(q(A, "SELECT 1 FROM reminders WHERE entity_id = ?", sep), "setup: own reminder exists").toHaveLength(1);
  await restart(A, DEFAULT); // the update: the long note is no longer valid, the appointment is no longer listed
  expect(sepEvents(A), "no evt-sep row").toEqual([]);
  expect(q(A, "SELECT 1 FROM series WHERE series_id = ? OR base_event_id = ?", child.seriesId, sep), "its own repeat is gone").toEqual([]);
  expect(q(A, "SELECT 1 FROM occurrence_overrides WHERE series_id = ?", child.seriesId), "its own date rows are gone").toEqual([]);
  expect(q(A, "SELECT 1 FROM reminders WHERE entity_id = ?", sep), "its reminders are gone").toEqual([]);
  expect(q(A, "SELECT 1 FROM series WHERE base_event_id NOT IN (SELECT event_id FROM events)"), "no series without its appointment").toEqual([]);
  expect(q(A, "SELECT 1 FROM occurrence_overrides WHERE series_id NOT IN (SELECT series_id FROM series)"), "no date row without its series").toEqual([]);
  expect(q(A, "SELECT 1 FROM reminders WHERE entity_id NOT IN (SELECT event_id FROM events)"), "no reminder without its appointment").toEqual([]);
  const db = openDb(A);
  try { expect(db.pragma("foreign_key_check"), "no foreign-key violation").toEqual([]); expect(db.pragma("integrity_check"), "integrity").toEqual([{ integrity_check: "ok" }]); } finally { db.close(); }
  const ov = q<any>(A, "SELECT cancelled, title, start_wall FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?", sid, RID_1)[0];
  expect([ov?.cancelled ?? 0, ov?.title, ov?.start_wall], "the date's row in the parent series is rebuilt from its own changes").toEqual([0, "Moved", "2027-01-25T10:30"]);
  expect(changesOfEntity(A, sep).some((c) => c.field_path === "title"), "own edit stays in history").toBe(true);
  expect(changesOfEntity(A, child.seriesId).length, "the own repeat's changes stay in history").toBeGreaterThan(0);
  const before = JSON.stringify(stateOf(A));
  await restart(A, DEFAULT);
  expect(JSON.stringify(stateOf(A)), "a second start removes nothing more and changes nothing").toBe(before);
  // the refuser, then the shortening
  const B = await start("B", bundle, live, DEFAULT);
  await pairDevices(B, A);
  await mesh([A, B], 2);
  expect(sepEvents(B), "the refuser lists no separate appointment either").toEqual([]);
  await save(A, x, { description: SHORT });
  await mesh([A, B], 3);
  for (const d of [A, B]) {
    expect(sepEvents(d), `after the shortening: ${d.name}`).toEqual([sep]);
    expect(q<any>(d, "SELECT title FROM events WHERE event_id = ?", sep)[0]?.title, `${d.name}: the own edit comes back with the date`).toBe("Own edit");
  }
  expectSameView([A, B], "52q-3 after the shortening");
  await restart(A, DEFAULT); await restart(B, DEFAULT);
  expectSameView([A, B], "52q-3 after the shortening and a restart");
}, T);
