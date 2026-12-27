// DC-22: the reminder timer's per-tick logic, shared by the sidecar's
// reminderTick and the tests (one code path). Delivery, dispatch logging and the
// delivered ledger's pruning/marking stay in sidecar_server.ts.
//
// Recurring series (DC-22 amendment, owner decision 2026-11-19): a reminder on the
// base event applies to EVERY occurrence; a moved occurrence fires the reminder's
// offset before its NEW start; a cancelled occurrence has no reminder; there are no
// per-occurrence reminder overrides in v1.
import type Database from "better-sqlite3";
import {
  rebuildSchedule,
  filterDelivered,
  type EventRow,
  type ReminderRow,
  type ScheduledFire,
} from "./reminder_engine.ts";
import { expandOccurrences } from "../domain/recurrence_conflicts.ts";
import { baseStartWall, msFromWallId } from "../domain/wall_time.ts";

/** A series that could not be expanded; the timer falls back to the base event only. */
export interface TickProblem {
  kind: "series_expansion_failed";
  seriesId: string;
  eventId: string;
  /** error class name only: messages can carry calendar content */
  errorName: string;
}

/** One log line for a problem: ids only, never titles, descriptions or times. */
export function formatTickProblem(p: TickProblem): string {
  return `[tide] reminder schedule: recurring event not expanded (${p.errorName}); only its first occurrence can fire: series=${p.seriesId} event=${p.eventId}`;
}

interface OverrideSqlRow {
  recurrence_id: string;
  cancelled: number;
  title: string | null;
  start_wall: string | null;
  end_wall: string | null;
}

export interface BuildOptions {
  /** Only this appointment (and its series / occurrences): used by the first-seen comparison at apply time. */
  eventId?: string;
  /**
   * true = do not apply this device's first-seen notes (DC-22 C.6): the set of ALL scheduled reminder times,
   * which is what "appears" is measured against. Default false: notes are read and applied.
   */
  ignoreNotes?: boolean;
}

/** End of a whole-day appointment: the local midnight after its last (inclusive) date. */
function allDayEndMs(endDate: string | null, startMs: number): number {
  const m = endDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return new Date(new Date(startMs).getFullYear(), new Date(startMs).getMonth(), new Date(startMs).getDate() + 1).getTime();
  return new Date(+m[1]!, +m[2]! - 1, +m[3]! + 1).getTime();
}

/** Whole calendar days a whole-day appointment spans (1 = a single day). */
function allDaySpanDays(startDate: string | null, endDate: string | null): number {
  const a = startDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const b = endDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!a || !b) return 1;
  const days = Math.round((Date.UTC(+b[1]!, +b[2]! - 1, +b[3]!) - Date.UTC(+a[1]!, +a[2]! - 1, +a[3]!)) / 86_400_000) + 1;
  return Math.max(days, 1);
}

/** The full schedule as the tick builds it (before the delivered/due filters). */
export function buildTickSchedule(
  db: Database.Database,
  nowMs: number,
  lastTickMs: number | null,
  onProblem?: (p: TickProblem) => void,
  onTimeFromMs?: number,
  opts: BuildOptions = {},
): ScheduledFire[] {
  // Real events schema: timed events carry utc_start_ms/utc_end_ms (the
  // authoritative INSTANT, tz_id-resolved) plus a TIME-ONLY start_wall
  // ("09:00:00"); all-day events carry start_date/end_date (midnight wall
  // convention, local by definition).
  // Only events with an active reminder can produce a fire: the tick must not expand every appointment of a large calendar.
  const baseEvents = db
    .prepare(
      `SELECT e.event_id AS entity_id, e.title,
              e.utc_start_ms, e.utc_end_ms,
              COALESCE(e.start_wall, e.start_date || 'T00:00') AS start_wall,
              COALESCE(e.end_wall, e.end_date || 'T23:59')      AS end_wall,
              e.all_day, e.start_date, e.end_date
       FROM events e
       WHERE EXISTS (SELECT 1 FROM reminders r WHERE r.entity_id = e.event_id AND (r.enabled IS NULL OR r.enabled = 1))${opts.eventId !== undefined ? " AND e.event_id = ?" : ""}`,
    )
    .all(...(opts.eventId !== undefined ? [opts.eventId] : [])) as Array<EventRow & { start_date: string | null; end_date: string | null }>;
  const seriesRows = db
    .prepare(`SELECT s.series_id, s.base_event_id, s.recurrence_rule FROM series s`)
    .all() as Array<{ series_id: string; base_event_id: string; recurrence_rule: string }>;
  const seriesByBase = new Map(seriesRows.map((s) => [s.base_event_id, s]));
  const overridesFor = db.prepare(
    `SELECT recurrence_id, cancelled, title, start_wall, end_wall
     FROM occurrence_overrides WHERE series_id = ?`,
  );
  // Window: 25h back (missed horizon, D1) to 1y forward.
  const WIN_LO = `${new Date(nowMs - 25 * 3_600_000).getFullYear()}0101T000000`;
  const WIN_HI = `${new Date(nowMs).getFullYear() + 1}1231T235959`;

  const events: EventRow[] = [];
  /** base event id -> synthetic occurrence ids that carry its reminders */
  const occurrencesOf = new Map<string, string[]>();
  for (const ev0 of baseEvents) {
    const allDay = ev0.all_day === 1;
    const timed = !allDay && ev0.utc_start_ms != null;
    // A timed event's label and wall come from its start INSTANT: the full local
    // date and time (the stored start_wall has no date). A whole-day event is floating (DC-07 2.3c): its
    // wall is its first date at local midnight and its end is derived from its last date in THIS zone.
    let ev: EventRow = timed ? { ...ev0, start_wall: baseStartWall(ev0.utc_start_ms as number) } : ev0;
    const spanDays = allDay ? allDaySpanDays(ev0.start_date, ev0.end_date) : 1;
    if (allDay) {
      ev = { ...ev, utc_start_ms: null, utc_end_ms: allDayEndMs(ev0.end_date, wallMs(ev0.start_wall)) };
    }
    const row = seriesByBase.get(ev.entity_id);
    if (!row || !(timed || allDay)) {
      events.push(ev);
      continue;
    }
    let occIds: string[] = [];
    try {
      occIds = expandOccurrences(
        {
          series_id: row.series_id,
          base_start_wall: ev.start_wall, // full "YYYY-MM-DDTHH:MM", as the calendar builds it
          tz_id: "local",
          recurrence_rule: row.recurrence_rule,
        },
        WIN_LO,
        WIN_HI,
      );
    } catch (err) {
      onProblem?.({
        kind: "series_expansion_failed",
        seriesId: row.series_id,
        eventId: ev.entity_id,
        errorName: err instanceof Error ? err.name : "Error",
      });
      events.push(ev); // degraded: base-row behavior
      continue;
    }
    if (occIds.length === 0) {
      events.push(ev);
      continue;
    }
    const overrides = new Map(
      (overridesFor.all(row.series_id) as OverrideSqlRow[]).map((o) => [o.recurrence_id, o]),
    );
    const durMs = Math.max((ev.utc_end_ms ?? 0) - (ev.utc_start_ms as number), 0);
    const kept: string[] = [];
    for (const occId of occIds) {
      const ov = overrides.get(occId);
      if (ov?.cancelled) continue; // cancelled occurrence: no reminder
      const startMs = ov?.start_wall ? msFromWallId(ov.start_wall) : msFromWallId(occId);
      const id = `${ev.entity_id}#${occId}`;
      kept.push(id);
      if (allDay) {
        // Whole-day occurrence (C.9): its own date, the base appointment's length in calendar days.
        const d0 = new Date(startMs);
        const endMs = ov?.end_wall
          ? msFromWallId(ov.end_wall)
          : new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + spanDays).getTime();
        events.push({
          ...ev,
          entity_id: id,
          title: ov?.title ?? ev.title,
          start_wall: baseStartWall(startMs),
          utc_start_ms: null,
          utc_end_ms: endMs,
        });
        continue;
      }
      const endMs = ov?.end_wall ? msFromWallId(ov.end_wall) : startMs + durMs;
      events.push({
        ...ev,
        entity_id: id,
        title: ov?.title ?? ev.title,
        start_wall: baseStartWall(startMs),
        utc_start_ms: startMs,
        utc_end_ms: endMs,
      });
    }
    occurrencesOf.set(ev.entity_id, kept);
  }

  const baseReminders = db
    .prepare(
      // DC-22 D5: disabled reminders (enabled = 0) are stored but INACTIVE
      // (NULL/1 = active). at_time: whole-day reminder time (DC-22 C.1).
      `SELECT member_id, entity_id, minutes_before, at_time FROM reminders
       WHERE (enabled IS NULL OR enabled = 1)${opts.eventId !== undefined ? " AND entity_id = ?" : ""}`,
    )
    .all(...(opts.eventId !== undefined ? [opts.eventId] : [])) as ReminderRow[];
  // A reminder on a series' base event applies to every occurrence.
  const reminders: ReminderRow[] = [];
  for (const rem of baseReminders) {
    const occ = occurrencesOf.get(rem.entity_id);
    if (occ === undefined) reminders.push(rem);
    else for (const id of occ) reminders.push({ ...rem, entity_id: id });
  }
  const firstSeen = opts.ignoreNotes === true ? undefined : loadFirstSeen(db);
  return rebuildSchedule(events, reminders, nowMs, lastTickMs, onTimeFromMs, firstSeen);
}

/** This device's first-seen notes (DC-22 C.6): schedule key -> first_seen_ms. Read only. */
export function loadFirstSeen(db: Database.Database): Map<string, number> {
  const rows = db.prepare("SELECT schedule_key, first_seen_ms FROM reminder_first_seen").all() as Array<{
    schedule_key: string;
    first_seen_ms: number;
  }>;
  return new Map(rows.map((r) => [r.schedule_key, r.first_seen_ms]));
}

function wallMs(wall: string): number {
  return msFromWallId(wall);
}

/**
 * Fires to deliver on this tick: the schedule minus already-delivered keys,
 * only those due at `nowMs`. Does NOT mark anything delivered (the caller marks
 * on confirmed dispatch).
 */
export function computeDueReminders(
  db: Database.Database,
  nowMs: number,
  lastTickMs: number | null,
  delivered: Set<string>,
  onProblem?: (p: TickProblem) => void,
  onTimeFromMs?: number,
): ScheduledFire[] {
  const schedule = buildTickSchedule(db, nowMs, lastTickMs, onProblem, onTimeFromMs);
  // FUTURE fires (fire_at_ms > now) stay in the schedule and fire on a later
  // tick; only fires that are DUE NOW are delivered (smoke-test bug 2026-09-04).
  return filterDelivered(schedule, delivered).filter((f) => f.fire_at_ms <= nowMs);
}

/**
 * The next fires for a platform that delivers them itself (Android alarm): the same schedule as the tick, minus
 * delivered keys, ascending, at most `limit`. Includes fires already due and not yet delivered (labelled missed).
 */
export function computeUpcomingReminders(
  db: Database.Database,
  nowMs: number,
  delivered: Set<string>,
  limit: number,
  onProblem?: (p: TickProblem) => void,
  onTimeFromMs?: number,
): ScheduledFire[] {
  const schedule = buildTickSchedule(db, nowMs, null, onProblem, onTimeFromMs);
  return filterDelivered(schedule, delivered)
    .sort((a, b) => a.fire_at_ms - b.fire_at_ms || (a.key < b.key ? -1 : 1))
    .slice(0, limit);
}
