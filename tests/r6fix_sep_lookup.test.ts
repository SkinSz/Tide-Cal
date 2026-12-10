// Merge-fix check r6: forged parent links must not recurse without end (finding 2), and a rolled-back row must not
// throw away the sepIndex cache (finding 3).
import { expect, test } from "vitest";
import { guardProcess, makeDevice } from "./probes/sync_probe_helpers.ts";
import { Hist } from "../src/persistence/conflict_state.ts";
import { separatedDates, sepIdFor, sepInfoOf } from "../src/persistence/separation.ts";
guardProcess();

const F = "d-" + "f".repeat(64);
const RID = "20270201T090000";
function writer(db: any): (type: string, id: string, field: string, payload: unknown) => void {
  let n = 0;
  const ins = db.prepare(
    "INSERT INTO changes (change_id,device_id,local_seq,entity_id,entity_type,field_path,operation,payload,hlc_timestamp,causality_clock,schema_version) VALUES (?,?,?,?,?,?,'set',?,1,?,1)",
  );
  return (type, id, field, payload) => {
    n++;
    ins.run(`${F}:${n}`, F, n, id, type, field, JSON.stringify(payload), JSON.stringify({ [F]: n }));
  };
}
const series = (i: number): string => `ser-00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
/** series `id` whose base is the separate appointment of `parent`'s date */
function child(w: ReturnType<typeof writer>, id: string, parent: string): void {
  w("series", id, "recurrence_rule", { value: "FREQ=WEEKLY;BYDAY=MO;COUNT=12", base_event_id: sepIdFor(parent, RID) });
  w("occurrence_override", id, `overrides.${RID}.title`, { value: "x" });
}

test("series that name each other's separate appointments as base: no date is separated, from either side", () => {
  const db = makeDevice("A").db as any;
  const w = writer(db);
  child(w, series(1), series(2));
  child(w, series(2), series(1));
  child(w, series(3), series(3));
  for (const i of [1, 2, 3]) expect(separatedDates(new Hist(db), series(i))).toEqual([]);
});

test("a chain of 20,000 nested separate appointments: the last one is still listed (no recursion up the chain)", () => {
  const db = makeDevice("A").db as any;
  const w = writer(db);
  const ten = new Date(2027, 0, 18, 10, 0, 0).getTime();
  db.transaction(() => {
    for (let i = 1; i <= 20_000; i++) {
      const base = i === 1 ? "evt-00000000-0000-4000-8000-000000000001" : sepIdFor(series(i - 1), RID);
      w("series", series(i), "recurrence_rule", { value: "FREQ=WEEKLY;BYDAY=MO;COUNT=12", base_event_id: base });
      w("occurrence_override", series(i), `overrides.${RID}.title`, { value: "x" });
      w("event", base, "schedule", { value: { startMs: ten, endMs: ten + 3_600_000, allDay: false } }); // 10:00: the 09:00 date no longer fits
    }
  })();
  expect(separatedDates(new Hist(db), series(20_000)).map((x) => x.rid)).toEqual([RID]);
}, 120_000);

test("a rolled-back newest row keeps the lookup cache; rows stored later are found", () => {
  const db = makeDevice("A").db as any;
  const w = writer(db);
  for (let i = 1; i <= 3; i++) child(w, series(i), series(90 + i));
  const look = (): Map<string, unknown> => new Hist(db).sepIndex(sepIdFor);
  db.exec("SAVEPOINT s");
  w("event", "evt-sep-" + "0".repeat(32), "title", { value: "set aside" });
  expect(sepInfoOf(new Hist(db), "evt-sep-" + "0".repeat(32))).toBeNull();
  db.exec("ROLLBACK TO s; RELEASE s");
  // marker in an OLD row: only a scan of the whole history would see it
  db.prepare("UPDATE changes SET field_path = 'overrides.20270301T090000.title' WHERE change_id = ?").run(`${F}:2`);
  expect(look().has(sepIdFor(series(1), "20270301T090000")), "whole history scanned again").toBe(false);
  child(w, series(4), series(94));
  expect(look().has(sepIdFor(series(4), RID))).toBe(true);
});
