// DC-22 C.6 / C.13 (DC-07 amendment D.3): the apply-time first-seen note.
//
// A note is written ONLY here, inside the transaction in which a change is applied on this device (a
// local edit through createLocalChange, or a synced change through the receive path). The rule:
//   (a) the change makes the reminder time APPEAR: its schedule key is in the schedule AFTER the change
//       and was not in the schedule immediately BEFORE it (both computed from the local rows, inside the
//       same transaction, with notes ignored);
//   (b) its moment is more than 30 s past on this device's clock (Date.now()), and
//   (c) its appointment (occurrence) has not ended.
// An existing note is never overwritten. A rebuild, a check, an app start or a service restart never
// call this: the runtime only reads notes. Nothing here is synced, exported or copied by full-state sync.
import type Database from "better-sqlite3";
import type { ChangeRecord } from "../sync/change_record.ts";
import { FIRST_SEEN_MARGIN_MS, type ScheduledFire } from "../application/reminder_engine.ts";
import { buildTickSchedule } from "../application/reminder_tick.ts";

/** The appointment a change can affect, or null when it cannot affect any reminder time. */
function affectedEvent(db: Database.Database, record: ChangeRecord): string | null {
  switch (record.entity_type) {
    case "event":
    case "reminder":
      return record.entity_id;
    case "series": {
      const base = (record.payload as { base_event_id?: unknown }).base_event_id;
      if (typeof base === "string") return base;
      const r = db.prepare("SELECT base_event_id FROM series WHERE series_id = ?").get(record.entity_id) as
        | { base_event_id: string }
        | undefined;
      return r?.base_event_id ?? null;
    }
    case "occurrence_override": {
      const r = db.prepare("SELECT base_event_id FROM series WHERE series_id = ?").get(record.entity_id) as
        | { base_event_id: string }
        | undefined;
      return r?.base_event_id ?? null;
    }
    default:
      return null;
  }
}

function scheduledTimes(db: Database.Database, eventId: string, nowMs: number): Map<string, ScheduledFire> {
  const hasReminder = db.prepare("SELECT 1 FROM reminders WHERE entity_id = ? LIMIT 1").get(eventId) !== undefined;
  if (!hasReminder) return new Map();
  const out = new Map<string, ScheduledFire>();
  for (const f of buildTickSchedule(db, nowMs, null, undefined, undefined, { eventId, ignoreNotes: true })) {
    out.set(f.key, f);
  }
  return out;
}

/**
 * Run `apply` (the entity mutation of ONE change, inside the caller's transaction) and write the
 * first-seen notes for the reminder times it makes appear late. Returns what `apply` returns.
 *
 * Cost (M1b): only a time that is already late (moment more than 30 s past) and whose appointment has not
 * ended can get a note. The schedule AFTER the change is computed first; when it holds no such candidate
 * (the common case: a title edit, a future reminder) nothing else is computed. Only when a candidate exists
 * is the schedule BEFORE the change needed: the change is rolled back to a savepoint, the before schedule is
 * read from the restored rows, and `apply` runs again (it is a pure row mutation of this one change).
 */
export function applyWithFirstSeen<T>(db: Database.Database, record: ChangeRecord, apply: () => T): T {
  if (!db.inTransaction) throw new Error("applyWithFirstSeen must run inside the apply transaction");
  const nowMs = Date.now();
  const eventBefore = affectedEvent(db, record);
  db.exec("SAVEPOINT first_seen_apply");
  let result: T;
  let eventAfter: string | null;
  let candidates: Array<[string, ScheduledFire]>;
  try {
    result = apply();
    eventAfter = affectedEvent(db, record) ?? eventBefore;
    candidates = [];
    if (eventAfter !== null) {
      for (const [key, f] of scheduledTimes(db, eventAfter, nowMs)) {
        if (nowMs - f.fire_at_ms <= FIRST_SEEN_MARGIN_MS) continue; // (b) moment not more than 30 s past
        const end = f.event_end_ms;
        if (end === undefined || end <= nowMs) continue; // (c) the appointment has ended
        candidates.push([key, f]);
      }
    }
    if (candidates.length === 0) {
      db.exec("RELEASE first_seen_apply");
      return result;
    }
    // A late candidate exists: read the "before" schedule from the pre-change rows, then re-apply.
    db.exec("ROLLBACK TO first_seen_apply");
    const before = eventBefore === null ? new Map<string, ScheduledFire>() : scheduledTimes(db, eventBefore, nowMs);
    result = apply();
    db.exec("RELEASE first_seen_apply");
    const insert = db.prepare(
      "INSERT OR IGNORE INTO reminder_first_seen (schedule_key, event_id, first_seen_ms, ends_at_ms) VALUES (?,?,?,?)",
    );
    for (const [key, f] of candidates) {
      if (before.has(key)) continue; // (a) it was already scheduled
      insert.run(key, eventAfter as string, nowMs, f.event_end_ms as number);
    }
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK TO first_seen_apply"); db.exec("RELEASE first_seen_apply"); } catch { /* transaction already unwound */ }
    throw err;
  }
}
