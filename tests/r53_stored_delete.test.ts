// r5.3 repair, design B test 52a, the stored-delete case (not covered by the frozen r53_* files; owner-less builder test).
// DC-01 3.5 f d): while a stored delete of the appointment is outstanding, the save goes out as the restore bundle, whose
// whole-appointment record already is the repair record. In-process: real EventCore and SQLite; the stored over-limit change
// and the outstanding delete are planted rows of two other devices (the same way the frozen helpers plant).
import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { Hist, eventRepairPending, hasLiveDelete } from "../src/persistence/conflict_state.ts";
import { fakeId } from "./helpers/batchb_real.ts";
import { HOUR, START } from "./helpers/a1_real.ts";

const SELF = fakeId("sd-self"), P = fakeId("sd-p"), Q = fakeId("sd-q");
const LONG = "L".repeat(6000);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tide-r53sd-"));
  const core = new EventCore(join(dir, "t.db"), SELF);
  const db = core.db as any;
  const ev = core.createEvent({ title: "W", description: "n", startMs: START, endMs: START + HOUR, allDay: false });
  const ins = db.prepare("INSERT INTO changes (change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload, hlc_timestamp, causality_clock, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?,1)");
  const clk = db.prepare("INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?) ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)");
  // P: a stored 6,000-character note that has seen the creation; Q: a delete nobody has superseded
  ins.run(`${P}:1`, P, 1, ev.id, "event", "description", "set", JSON.stringify({ value: LONG }), 2_000_000_000_000_000, JSON.stringify({ [P]: 1, [SELF]: 1 }));
  ins.run(`${Q}:1`, Q, 1, ev.id, "event", "*", "remove", "{}", 2_000_000_000_000_001, JSON.stringify({ [Q]: 1 }));
  clk.run(P, 1); clk.run(Q, 1);
  const own = (after: number) => db.prepare("SELECT * FROM changes WHERE device_id = ? AND local_seq > ? ORDER BY local_seq").all(SELF, after) as any[];
  const maxSeq = (): number => db.prepare("SELECT COALESCE(MAX(local_seq),0) m FROM changes WHERE device_id = ?").get(SELF).m;
  return { dir, core, db, ev, own, maxSeq };
}

describe("52a stored delete outstanding: the restore bundle is the repair", () => {
  test("setup: the repair is pending and the delete is live", () => {
    const s = setup();
    try {
      const h = new Hist(s.db);
      expect([eventRepairPending(h, s.ev.id), hasLiveDelete(h, s.ev.id)]).toEqual([true, true]);
    } finally { s.db.close(); rmSync(s.dir, { recursive: true, force: true }); }
  });
  test("shortening the notes writes the restore bundle: ONE whole-appointment record with the short value, no field groups; the repair is then no longer pending", () => {
    const s = setup();
    try {
      const n0 = s.maxSeq();
      s.core.updateEvent(s.ev.id, { title: "W", description: "short", startMs: START, endMs: START + HOUR, allDay: false });
      const w = s.own(n0);
      expect(w.map((c) => `${c.entity_type}/${c.field_path}/${c.operation}`)).toEqual(["event/event/set"]);
      expect(JSON.parse(w[0].payload).value).toEqual({ title: "W", description: "short", startMs: START, endMs: START + HOUR, allDay: false });
      expect(eventRepairPending(new Hist(s.db), s.ev.id), "the bundle's record covers the over-limit change").toBe(false);
    } finally { s.db.close(); rmSync(s.dir, { recursive: true, force: true }); }
  });
  test("a save that leaves the stored note long is refused by the restore bundle (the stored note is still long) and writes nothing", () => {
    const s = setup();
    try {
      const n0 = s.maxSeq();
      expect(() => s.core.updateEvent(s.ev.id, { title: "Renamed", description: "n", startMs: START, endMs: START + HOUR, allDay: false })).toThrow(/Decide the other differences first|too long|could not finish/i);
      expect(s.maxSeq(), "no number used").toBe(n0);
    } finally { s.db.close(); rmSync(s.dir, { recursive: true, force: true }); }
  });
});
