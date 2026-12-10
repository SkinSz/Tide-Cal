// Merge-fix check r6, re-check R1: a refused save gives its row and change numbers back; the next separated date must still appear.
import { expect, test } from "vitest";
import { guardProcess, makeDevice, sessionOnce } from "./probes/sync_probe_helpers.ts";
import { backfillConflictState } from "../src/persistence/conflict_state.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
guardProcess();
const H = 3600_000, START = new Date(2027, 0, 18, 9, 0, 0).getTime();
for (const refused of [false, true]) test(`a changed date becomes its own appointment, refused save first = ${refused}`, async () => {
  const A = makeDevice("A"), B = makeDevice("B"), db = A.db as any;
  const mk = (t: string) => { const e = A.core.createEvent({ title: t, description: "n", startMs: START, endMs: START + H, allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=MO;COUNT=12" } as any); return { id: e.id, sid: (A.core.listSeries() as any[]).find((s) => s.baseEventId === e.id).seriesId }; };
  const one = mk("one"), two = mk("two");
  A.core.updateOccurrence(one.sid, "20270201T090000", { title: "S1" } as any); A.core.updateSeriesRule(one.sid, "FREQ=WEEKLY;BYDAY=TU;COUNT=10");
  await sessionOnce(B, A);
  B.core.deleteEvent(one.id); A.core.updateEvent(one.id, { title: "one edited", description: "n", startMs: START, endMs: START + H, allDay: false });
  A.core.updateSeriesRule(one.sid, "FREQ=WEEKLY;BYDAY=TU;COUNT=9"); await sessionOnce(A, B);
  if (refused) { let m = ""; try { A.core.updateOccurrence(one.sid, "20270209T090000", { title: "T".repeat(600) } as any); } catch (x) { m = (x as Error).message; } expect(m).not.toBe(""); }
  A.core.updateOccurrence(two.sid, "20270201T090000", { title: "DENTIST" } as any); A.core.updateSeriesRule(two.sid, "FREQ=WEEKLY;BYDAY=TU;COUNT=10");
  const has = () => db.prepare("SELECT count(*) n FROM events WHERE title='DENTIST'").get().n;
  const before = has(); backfillConflictState(db, makeEntityMutator());
  expect(before).toBe(1);
});
