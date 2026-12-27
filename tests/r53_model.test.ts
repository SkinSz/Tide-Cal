// r5.3 repair, design B tests 52f (model, supporting), 52p(2) (monotonicity property), 52m (revalidation guard), 52o (full-state import).
// In-process (real EventCore, real SQLite, real sync engine over in-memory pipes). SUPPORTING only: the real-instance files
// r53_sync_real / r53_repair_real carry the proof. Seeded: every failure message prints the seed and the generated operations.
// Expected results are comparisons between devices (holder versus refuser), never calls of the function under test.
import { describe, expect, test } from "vitest";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import {
  DEPENDS_ON_QUARANTINED_REASON, applyRemoteChangeDetailed, listQuarantine, loadKnowledgeFromDb, markSeqSkipped, openDatabase, quarantineRecord, reconcileQuarantineResolutions, createLocalChange,
} from "../src/persistence/database.ts";
import { markStillInvalidQuarantine, revalidateQuarantine } from "../src/sync/sync_engine.ts";
import { buildSnapshot, applySnapshot, type Snapshot } from "../src/sync/full_state.ts";
import { emptyKnowledge } from "../src/sync/knowledge_state.ts";
import type { ChangeRecord } from "../src/sync/change_record.ts";
import { guardProcess, makeDevice, pairDevices, sessionOnce, type Device } from "./probes/sync_probe_helpers.ts";
import { evRec, fakeId } from "./helpers/batchb_real.ts";
import { sepIdOf } from "./helpers/a1_real.ts";
import { RID_1, RULE0, RULE_BIWEEKLY, START, HOUR } from "./helpers/a1_real.ts";

guardProcess();
const LONG = "L".repeat(6000);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const sepSet = (d: Device): string[] => (d.db.prepare("SELECT event_id FROM events WHERE event_id LIKE 'evt-sep-%' ORDER BY event_id").all() as Array<{ event_id: string }>).map((r) => r.event_id);
const openRecs = (d: Device): string[] => (d.db.prepare(
  `SELECT c.entity_id e, c.field_path f, (SELECT group_concat(change_id) FROM (SELECT change_id FROM conflict_participants WHERE conflict_id = c.conflict_id ORDER BY change_id)) p
   FROM conflicts c WHERE status = 'unresolved' ORDER BY 1, 2`).all() as any[]).map((r) => `${r.e}|${r.f}|${r.p}`);
function view(d: Device, openEntities: Set<string>) {
  const g = (sql: string) => d.db.prepare(sql).all() as any[];
  return {
    events: g("SELECT event_id,calendar_id,title,description,all_day,start_wall,end_wall,tz_id,utc_start_ms,utc_end_ms FROM events ORDER BY event_id").filter((e) => !openEntities.has(e.event_id)),
    series: g("SELECT series_id,base_event_id,recurrence_rule FROM series ORDER BY series_id"),
    overrides: g("SELECT series_id,recurrence_id,cancelled,title,start_wall,end_wall,tz_id,utc_start_ms,utc_end_ms FROM occurrence_overrides ORDER BY series_id,recurrence_id"),
    reminders: g("SELECT member_id,entity_id,minutes_before,enabled FROM reminders ORDER BY member_id").filter((r) => !openEntities.has(r.entity_id)),
    open: openRecs(d),
  };
}
const eventById = (d: Device, id: string) => d.core.listEvents().find((e) => e.id === id)!;

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
describe("52f / 52p(2) holder versus refuser, arrival permutations (model test, supporting)", () => {
  test.each(SEEDS)("seed %i: random operations and random session orders; every device ends equal, separated lists only grow", async (seed) => {
    const r = rng(seed);
    const ops: string[] = [];
    const A = makeDevice("mA"), A2 = makeDevice("mA2"), R = makeDevice("mR");
    const withTimeChange = r() < 0.5, withE = r() < 0.5, withE2 = r() < 0.4, withD = r() < 0.2, withRem = r() < 0.5, withR2 = r() < 0.3;
    const e0 = A.core.createEvent({ title: "Long note", description: "x", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 });
    const sid = (A.core.listSeries()[0] as any).seriesId as string;
    for (const [x, y] of [[A, A2], [A, R], [A2, R]] as const) await pairDevices(x, y);
    await sessionOnce(A2, A);
    // plant C: the stored creating record and the row now hold the 6,000-character note (what the base build wrote), on both holders
    const cRow = A.db.prepare("SELECT change_id, payload FROM changes WHERE entity_id = ? AND field_path = 'event'").get(e0.id) as { change_id: string; payload: string };
    for (const h of [A, A2]) {
      const pl = JSON.parse(cRow.payload); pl.value.description = LONG;
      h.db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(JSON.stringify(pl), cRow.change_id);
      h.db.prepare("UPDATE events SET description = ? WHERE event_id = ?").run(LONG, e0.id);
    }
    if (withRem) A.core.setReminder(e0.id, { minutesBefore: 10, enabled: true });
    A.core.updateOccurrence(sid, RID_1, { title: "Moved", start_wall: "2027-01-25T10:30" } as never);
    A.core.updateSeriesRule(sid, RULE_BIWEEKLY);
    await sessionOnce(A2, A);
    // operations after the update
    const cur = eventById(A, e0.id);
    A.core.updateEvent(e0.id, { title: cur.title, description: "short note", startMs: withTimeChange ? START + HOUR : START, endMs: withTimeChange ? START + 2 * HOUR : START + HOUR, allDay: false });
    ops.push(`S${withTimeChange ? "+T" : ""}`);
    const c2 = eventById(A2, e0.id);
    if (withE) { A2.core.updateEvent(e0.id, { title: "E title", description: c2.description, startMs: c2.startMs, endMs: c2.endMs, allDay: false }); ops.push("E"); }
    if (withE2) { const c3 = eventById(A2, e0.id); A2.core.updateEvent(e0.id, { title: c3.title, description: c3.description, startMs: START + 3 * HOUR, endMs: START + 4 * HOUR, allDay: false }); ops.push("E2"); }
    if (withR2) { A2.core.updateSeriesRule(sid, "FREQ=WEEKLY;BYDAY=MO;INTERVAL=3;COUNT=8"); ops.push("R2"); }
    if (withD) { A2.core.deleteEvent(e0.id); ops.push("D"); }
    const label = `seed ${seed} ops [${ops.join(",")}]${withRem ? " +reminder" : ""}`;
    const devs = [A, A2, R];
    const hist: string[][][] = devs.map((d) => [sepSet(d)]);
    const pairs: Array<[Device, Device]> = [];
    for (const x of devs) for (const y of devs) if (x !== y) pairs.push([x, y]);
    for (let i = 0; i < 9; i++) {
      const [x, y] = pairs[Math.floor(r() * pairs.length)]!;
      await sessionOnce(x, y);
      devs.forEach((d, k) => hist[k]!.push(sepSet(d)));
    }
    for (let round = 0; round < 3; round++) for (const [x, y] of pairs) await sessionOnce(x, y);
    devs.forEach((d, k) => hist[k]!.push(sepSet(d)));
    if (!withD) {
      devs.forEach((d, k) => { for (let i = 1; i < hist[k]!.length; i++) expect(hist[k]![i - 1]!.every((s) => hist[k]![i]!.includes(s)), `${label}: ${d.tag}: the separated list only grows (step ${i})`).toBe(true); });
    }
    const openA = new Set((A.db.prepare("SELECT entity_id FROM conflicts WHERE status = 'unresolved'").all() as any[]).map((x) => x.entity_id));
    // a delete against an edit leaves the entity open: each device keeps its own rows there (A1 F1), only the records are compared
    const cut = (v: ReturnType<typeof view>) => (withD ? { open: v.open } : v);
    const vA = cut(view(A, openA));
    expect(cut(view(A2, openA)), `${label}: second holder equals first`).toEqual(vA);
    expect(cut(view(R, openA)), `${label}: the refuser (never stored the refused record) equals the holder`).toEqual(vA);
    expect(R.db.prepare("SELECT 1 FROM changes WHERE change_id = ?").get(cRow.change_id), `${label}: the refuser never stored C`).toBeUndefined();
    if (!withD && !withE && !withE2) expect(sepSet(R), `${label}: the moved date is its own appointment everywhere`).toEqual([sepIdOf(sid, RID_1)]);
    void RULE0;
  }, 120_000);
});

// ----------------------------------------------------------------------------------------------------------- 52m
const P = fakeId("m53p"), TG = fakeId("m53t"), SD = fakeId("m53s");
const rec = (device: string, seq: number, over: Partial<ChangeRecord>): ChangeRecord =>
  ({ change_id: `${device}:${seq}`, device_id: device, local_seq: seq, entity_id: "evt-x", entity_type: "event", field_path: "title", operation: "set", payload: { value: `v${seq}` }, hlc_timestamp: 1000 + seq, causality_clock: { [device]: seq }, schema_version: 1, ...over }) as ChangeRecord;
const create = (device: string, seq: number, id = "evt-x"): ChangeRecord =>
  rec(device, seq, { entity_id: id, field_path: "event", payload: { value: { id, title: "created", description: "", startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, allDay: false } } });
function tmpdb() {
  const dir = mkdtempSync(join(tmpdir(), "tide-r53m-"));
  const db = openDatabase({ path: join(dir, "t.db") }) as any;
  db.prepare("INSERT INTO calendars (calendar_id,title,color,created_hlc,updated_hlc) VALUES ('local','My Calendar',NULL,1,1)").run();
  return { db, done: () => { try { db.close(); } catch { /* */ } rmSync(dir, { recursive: true, force: true }); } };
}
const stored = (db: any, id: string): boolean => db.prepare("SELECT 1 FROM changes WHERE change_id = ?").get(id) !== undefined;
const depRows = (db: any) => listQuarantine(db).filter((r: any) => r.quarantine_reason === DEPENDS_ON_QUARANTINED_REASON);

describe("52m revalidation guard", () => {
  test("52m-1 a planted still-invalid row is not re-run when nothing changed (counter: examined)", () => {
    const { db, done } = tmpdb();
    try {
      const o = fakeId("m1");
      const ins = db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to) VALUES (?,?,?,?,?,?,?)");
      ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify(evRec(o, 1, 1, { title: "t".repeat(501) })), o, 1, o);
      markStillInvalidQuarantine(db);
      expect(revalidateQuarantine(db).examined).toBe(0);
      expect(revalidateQuarantine(db).examined, "still nothing on the next session").toBe(0);
    } finally { done(); }
  });
  test("52m-2 a dependent row is applied at the first session start after a creating record of its appointment is stored (whole-appointment record included); its entry is resolved", () => {
    const { db, done } = tmpdb();
    try {
      quarantineRecord(db, { reason: "invalid_change_record:synthetic", senderDeviceId: TG, rawRecord: { ...create(TG, 1), operation: "bogus" } });
      markSeqSkipped(db, TG, 1);
      const edit = rec(P, 1, { causality_clock: { [P]: 1, [TG]: 1 } });
      expect(applyRemoteChangeDetailed(db, edit, loadKnowledgeFromDb(db), makeEntityMutator())).toBe("quarantined");
      markStillInvalidQuarantine(db);
      revalidateQuarantine(db, makeEntityMutator());
      expect(stored(db, `${P}:1`), "target missing: still set aside").toBe(false);
      expect(applyRemoteChangeDetailed(db, create(SD, 1), loadKnowledgeFromDb(db), makeEntityMutator())).toBe("applied");
      revalidateQuarantine(db, makeEntityMutator());
      reconcileQuarantineResolutions(db);
      expect(stored(db, `${P}:1`)).toBe(true);
      expect(depRows(db).filter((r: any) => r.resolved_at_hlc === null)).toHaveLength(0);
    } finally { done(); }
  });
  test("52m-3 chains: two dependent rows of one appointment are both applied by ONE pass, in quarantine order", () => {
    const { db, done } = tmpdb();
    try {
      quarantineRecord(db, { reason: "invalid_change_record:synthetic", senderDeviceId: TG, rawRecord: { ...create(TG, 1), operation: "bogus" } });
      markSeqSkipped(db, TG, 1);
      const e1 = rec(P, 1, { causality_clock: { [P]: 1, [TG]: 1 } });
      const e2 = rec(P, 2, { field_path: "description", payload: { value: "second" }, causality_clock: { [P]: 2, [TG]: 1 } });
      for (const e of [e1, e2]) expect(applyRemoteChangeDetailed(db, e, loadKnowledgeFromDb(db), makeEntityMutator())).toBe("quarantined");
      markStillInvalidQuarantine(db);
      expect(applyRemoteChangeDetailed(db, create(SD, 1), loadKnowledgeFromDb(db), makeEntityMutator())).toBe("applied");
      revalidateQuarantine(db, makeEntityMutator());
      reconcileQuarantineResolutions(db);
      expect([stored(db, `${P}:1`), stored(db, `${P}:2`)], "one pass applied both").toEqual([true, true]);
    } finally { done(); }
  });
  test("52m-4 a dependent row whose target is a separate-appointment id is applied once the separation creates the row", () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-r53m4-"));
    try {
      const core = new EventCore(join(dir, "t.db"), fakeId("m4core"));
      const db = core.db as any;
      const e = core.createEvent({ title: "W", description: "n", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 });
      const sid = (core.listSeries()[0] as any).seriesId as string;
      core.updateOccurrence(sid, RID_1, { title: "Moved", start_wall: "2027-01-25T10:30" } as never);
      const sep = sepIdOf(sid, RID_1);
      expect(db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(sep), "setup: no row yet").toBeUndefined();
      quarantineRecord(db, { reason: "invalid_change_record:synthetic", senderDeviceId: TG, rawRecord: { ...create(TG, 1, sep), operation: "bogus" } });
      markSeqSkipped(db, TG, 1);
      const edit = rec(P, 1, { entity_id: sep, causality_clock: { [P]: 1, [TG]: 1 }, payload: { value: "Renamed date" } });
      expect(applyRemoteChangeDetailed(db, edit, loadKnowledgeFromDb(db), makeEntityMutator())).toBe("quarantined");
      markStillInvalidQuarantine(db);
      revalidateQuarantine(db, makeEntityMutator());
      expect(stored(db, `${P}:1`), "no row: still waiting").toBe(false);
      core.updateSeriesRule(sid, RULE_BIWEEKLY); // the date separates: the row now exists
      expect(db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(sep), "setup: the row exists").toBeDefined();
      revalidateQuarantine(db, makeEntityMutator());
      reconcileQuarantineResolutions(db);
      expect(stored(db, `${P}:1`), "applied at the next session start after the row exists").toBe(true);
      void e; core.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ----------------------------------------------------------------------------------------------------------- 52o
describe("52o full-state import and the size limits (characterisation of today, TD entry R6)", () => {
  test("52o a snapshot that carries an events row with a 6,000-character note is applied and stored as it is (no limit check on this path)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-r53o-"));
    try {
      const sender = openDatabase({ path: join(dir, "s.db") });
      const receiver = openDatabase({ path: join(dir, "r.db") });
      for (const d of [sender, receiver]) d.prepare("INSERT INTO calendars (calendar_id,title,created_hlc,updated_hlc) VALUES ('c-1','Home',1,1)").run();
      sender.prepare(`INSERT INTO events (event_id,calendar_id,title,description,all_day,start_wall,end_wall,tz_id,created_hlc,updated_hlc)
        VALUES ('e-long','c-1','Long',?,0,'2026-09-01T09:00','2026-09-01T10:00','Europe/Berlin',1,1)`).run(LONG);
      createLocalChange(sender, "d-sender", { entity_id: "e-long", entity_type: "event", field_path: "title", operation: "set", payload: { value: "Long" }, hlc_now: () => 101 });
      const snaps: Snapshot[] = [];
      buildSnapshot(sender, (s) => snaps.push(s));
      for (const s of snaps) applySnapshot(receiver, s, emptyKnowledge());
      const row = receiver.prepare("SELECT length(description) n FROM events WHERE event_id = 'e-long'").get() as { n: number } | undefined;
      // HYPOTHESIS of the design (R6): stored unchecked. This test pins what happens today; a change is a decision, not a silent fix.
      expect(row?.n, "the over-limit row entered through the snapshot").toBe(6000);
      sender.close(); receiver.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
