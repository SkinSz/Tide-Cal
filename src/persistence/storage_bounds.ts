// Batch B (DC-08 Appendix F, DC-07 amendment G, DC-16 2.6): storage bounds per origin, the global ceiling, the sticky
// refusal marks and the runaway ("haywire") rule. All state is LOCAL (producer_bytes, producer_refusals); the counts
// are kept exact by the triggers of schema.ts, so nothing here has to be called from a storing or removing path.
import { prep } from "./prepared.ts";
import type Database from "better-sqlite3";
import { LIMITS, checkRecordLimits, isDeviceId } from "../sync/record_limits.ts";

export interface Mark {
  kind: "budget" | "haywire";
  trip_seq: number | null;
}

export const GLOBAL_ORIGIN = "*global";
const ALL = "*all";

export function markOf(db: Database.Database, origin: string): Mark | undefined {
  return prep(db, "SELECT kind, trip_seq FROM producer_refusals WHERE origin = ?").get(origin) as Mark | undefined;
}

export function counterOf(db: Database.Database, origin: string): number {
  const r = prep(db, "SELECT bytes FROM producer_bytes WHERE origin = ?").get(origin) as { bytes: number } | undefined;
  return r?.bytes ?? 0;
}

/** Bytes held for every origin except this device's own: ONE row read plus the own row (never a scan). */
export function foreignTotal(db: Database.Database, self: string): number {
  return counterOf(db, ALL) - counterOf(db, self);
}

export function setBudgetMark(db: Database.Database, origin: string): void {
  db.prepare("INSERT OR IGNORE INTO producer_refusals (origin, kind, since_ms, refused, trip_seq) VALUES (?, 'budget', ?, 0, NULL)").run(origin, Date.now());
}

export function countRefused(db: Database.Database, origin: string, n: number): void {
  if (n > 0) db.prepare("UPDATE producer_refusals SET refused = refused + ? WHERE origin = ?").run(n, origin);
}

/** True when a record of `origin` with number `seq` is refused by a sticky mark (the global mark refuses every foreign origin). */
export function refusedByMark(db: Database.Database, origin: string, seq: number): boolean {
  const m = markOf(db, origin);
  if (m !== undefined && (m.kind === "budget" || (m.trip_seq !== null && seq > m.trip_seq))) return true;
  return markOf(db, GLOBAL_ORIGIN) !== undefined;
}

/** Origins that leave the pull target: marked origins (a haywire mark: always), and every foreign origin while the global mark is set. */
export function isExcludedFromPull(db: Database.Database, origin: string): "runaway" | "storage_limit" | undefined {
  const m = markOf(db, origin);
  if (m !== undefined) return m.kind === "haywire" ? "runaway" : "storage_limit";
  return markOf(db, GLOBAL_ORIGIN) !== undefined ? "storage_limit" : undefined;
}

/**
 * DC-08 F.5: a budget mark clears at the next session start only when the count is at most 90 percent of its limit
 * (after a sweep removed rows). A haywire mark never clears.
 */
export function clearBudgetMarks(db: Database.Database, self: string): void {
  const marks = db.prepare("SELECT origin FROM producer_refusals WHERE kind = 'budget'").all() as Array<{ origin: string }>;
  for (const { origin } of marks) {
    const used = origin === GLOBAL_ORIGIN ? foreignTotal(db, self) : counterOf(db, origin);
    const limit = origin === GLOBAL_ORIGIN ? LIMITS.globalBytes : LIMITS.originBytes;
    if (used <= 0.9 * limit) db.prepare("DELETE FROM producer_refusals WHERE origin = ?").run(origin);
  }
}

// ---------------------------------------------------------------------------
// Runaway rule (DC-08 F.6)
// ---------------------------------------------------------------------------

/** The hlc of the highest number in [n - 16, n] of `origin` that has one: stored, or the original set aside. */
function hlcNear(db: Database.Database, origin: string, n: number): number | undefined {
  const lo = Math.max(1, n - 16);
  if (n < lo) return undefined;
  const found = new Map<number, number>();
  for (const r of prep(db, "SELECT local_seq AS s, hlc_timestamp AS h FROM changes WHERE device_id = ? AND local_seq BETWEEN ? AND ?").all(origin, lo, n) as Array<{ s: number; h: number }>) {
    found.set(r.s, r.h);
  }
  for (const r of db
    .prepare(
      `SELECT origin_seq AS s, json_extract(raw_record, '$.hlc_timestamp') AS h FROM quarantine
       WHERE origin_device_id = ? AND origin_seq BETWEEN ? AND ?
         AND json_valid(raw_record) AND json_type(raw_record, '$.hlc_timestamp') IN ('integer', 'real')`,
    )
    .all(origin, lo, n) as Array<{ s: number; h: number }>) {
    if (!found.has(r.s)) found.set(r.s, r.h);
  }
  for (let k = n; k >= lo; k--) {
    const h = found.get(k);
    if (h !== undefined) return h;
  }
  return undefined;
}

let skippedLogged = 0;

/**
 * Called when number `seq` of `origin` is RESOLVED (stored in order, set aside, or turned into a stub). Returns the trip
 * number when the origin produced more than haywireCount changes within haywireWindowMs of its own clock; the mark
 * keeps the LOWEST such number, pending rows above it are deleted. Never marks the own origin; a negative span (the
 * origin's clock went backwards) is skipped with a log line.
 */
export function evaluateRunaway(db: Database.Database, origin: string, seq: number, hlc: number | undefined, self: string): number | null {
  const C = LIMITS.haywireCount;
  if (origin === self || seq <= C) return null;
  const existing = markOf(db, origin);
  if (existing?.kind === "haywire" && existing.trip_seq !== null && existing.trip_seq <= seq) return null;
  const h = hlc ?? hlcNear(db, origin, seq);
  const h0 = hlcNear(db, origin, seq - C);
  if (h === undefined || h0 === undefined) return null; // fail open: cannot evaluate
  const d = h - h0;
  if (d < 0) {
    skippedLogged++;
    if (skippedLogged <= 5 || skippedLogged % 1000 === 0) {
      console.error(`[tide] runaway check skipped: clock went backwards (origin ${origin.slice(2, 10)}, ${skippedLogged} so far)`);
    }
    return null;
  }
  if (d >= LIMITS.haywireWindowMs) return null;
  db.prepare(
    `INSERT INTO producer_refusals (origin, kind, since_ms, refused, trip_seq) VALUES (?, 'haywire', ?, 0, ?)
     ON CONFLICT(origin) DO UPDATE SET
       trip_seq = CASE WHEN kind = 'haywire' AND trip_seq IS NOT NULL THEN MIN(trip_seq, excluded.trip_seq) ELSE excluded.trip_seq END,
       kind = 'haywire'`,
  ).run(origin, Date.now(), seq);
  db.prepare("DELETE FROM pending_changes WHERE device_id = ? AND local_seq > ?").run(origin, seq);
  console.error(`[tide] runaway: origin ${origin.slice(2, 10)} produced more than ${C} changes within its window; nothing above number ${seq} is accepted`);
  return seq;
}

// ---------------------------------------------------------------------------
// Start-up audit (log only; marks nothing, changes no row)
// ---------------------------------------------------------------------------

export function auditRunaway(db: Database.Database, self: string): void {
  const C = LIMITS.haywireCount;
  const origins = db
    .prepare("SELECT device_id AS d FROM changes GROUP BY device_id HAVING COUNT(*) > ?")
    .all(C) as Array<{ d: string }>;
  for (const { d } of origins) {
    if (d === self) continue;
    const hl = new Map<number, number>();
    for (const r of db.prepare("SELECT local_seq AS s, hlc_timestamp AS h FROM changes WHERE device_id = ? ORDER BY local_seq").iterate(d) as Iterable<{ s: number; h: number }>) hl.set(r.s, r.h);
    const near = (n: number): number | undefined => {
      for (let k = n; k >= Math.max(1, n - 16); k--) {
        const v = hl.get(k);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    let trip: number | null = null;
    let backward = 0;
    for (const [s, h] of hl) {
      if (s <= C) continue;
      const h0 = near(s - C);
      if (h0 === undefined) continue;
      const span = h - h0;
      if (span < 0) backward++;
      else if (span < LIMITS.haywireWindowMs && trip === null) trip = s;
    }
    const short = d.slice(2, 10);
    console.error(trip === null ? `[tide] audit: runaway would not trip (origin ${short})` : `[tide] audit: runaway would trip at number ${trip} (origin ${short})`);
    if (backward > 0) console.error(`[tide] audit: backward clock spans ${backward} (origin ${short})`);
  }
}

/** Warn above this many device_clock keys (design 2.2.7); a normal group has fewer than 20. */
export const CLOCK_KEYS_WARNING = 500;

/**
 * Start-up audit (design 2.2.9): LOG ONLY, changes nothing. Counts stored records over a limit or with a non-conforming
 * id, warns about a grown device_clock, lists the refusal marks, and runs the runaway rule over the stored history.
 */
export function runStartupAudit(db: Database.Database, self: string): void {
  try {
    // SQLite prefilter: only rows that can break a limit are parsed in JS (an ordinary row never is). One json_extract
    // test per limited field, a size bound, and the id lengths. shortcut: nesting depth is not prefiltered, so a
    // small deeply nested payload is not counted by this log line; the receive path still refuses it.
    let over = 0;
    const L = LIMITS;
    const v = (path: string): string => `length(json_extract(payload, '${path}'))`;
    const candidates = db
      .prepare(
        `SELECT * FROM changes WHERE length(payload) + length(causality_clock) > @rec
           OR length(entity_id) > @id OR length(field_path) > @fp
           OR ${v("$.value.title")} > @title OR ${v("$.value.description")} > @notes
           OR ${v("$.value.tz_id")} > @tz OR ${v("$.value.start_wall")} > @wall OR ${v("$.value.end_wall")} > @wall
           OR ${v("$.value.start_date")} > @wall OR ${v("$.value.end_date")} > @wall
           OR (entity_type = 'event' AND field_path IN ('title', 'description') AND ${v("$.value")} > @title)
           OR (entity_type = 'calendar' AND (${v("$.value")} > @cal))
           OR (entity_type = 'series' AND ${v("$.value")} > @rule)
           OR (entity_type = 'occurrence_override' AND ${v("$.value")} > @wall)`,
      )
      .iterate({ rec: L.recordBytes - 1000, id: L.idField, fp: L.fieldPath, title: Math.min(L.title, L.occurrenceTitle), notes: L.notes, tz: L.tzId, wall: L.wallString, cal: Math.min(L.calendarTitle, L.color), rule: L.recurrenceRule }) as Iterable<Record<string, unknown>>;
    for (const r of candidates) {
      try {
        const rec = { ...r, payload: JSON.parse(r.payload as string), causality_clock: JSON.parse(r.causality_clock as string) };
        if (checkRecordLimits(rec, { ids: false }) !== null) over++;
      } catch {
        over++;
      }
    }
    const badIds = (db.prepare("SELECT DISTINCT device_id AS d FROM changes").all() as Array<{ d: string }>).filter((x) => !isDeviceId(x.d)).length;
    console.error(`[tide] audit: ${over} stored records over a limit, ${badIds} origins without the standard id format`);
    const keys = (db.prepare("SELECT COUNT(*) AS n FROM device_clock").get() as { n: number }).n;
    if (keys > CLOCK_KEYS_WARNING) {
      console.error(
        `[tide] WARNING: this device's list of other devices holds ${keys} entries; a normal group has fewer than 20; saving will fail near 1,100; see TD-134`,
      );
    }
    for (const m of db.prepare("SELECT origin, kind, trip_seq FROM producer_refusals").all() as Array<{ origin: string; kind: string; trip_seq: number | null }>) {
      console.error(`[tide] audit: ${m.kind} mark on ${m.origin === GLOBAL_ORIGIN ? "all other devices" : `origin ${m.origin.slice(2, 10)}`}${m.trip_seq !== null ? ` at number ${m.trip_seq}` : ""}`);
    }
    auditRunaway(db, self);
  } catch (err) {
    console.error("[tide] audit failed:", err instanceof Error ? err.message : String(err));
  }
}
