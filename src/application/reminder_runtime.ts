// DC-22 (amendment B, TD-080): the reminder runtime. One check = tick(). Constructing the runtime
// is the service start (startedAtMs). Used by the background service with the real clock and the
// real notification delivery; the tests drive the same code with a simulated clock.
//
// - Delivered reminders are kept in the local table delivered_reminders (DC-07 C.2), one row per
//   OCCURRENCE (the schedule key carries the occurrence's fire time), loaded into the guard at start.
// - A record is removed once its occurrence ended and when its appointment is deleted (B.2); the same
//   holds for the local first-seen notes (reminder_first_seen, C.6), which this runtime only reads.
// - Label (B.3): MISSED exactly when fire time < max(start, now - 30 s).
// Logs carry schedule keys only, never titles or other calendar content.
import type Database from "better-sqlite3";
import type { ScheduledFire } from "./reminder_engine.ts";
import { computeDueReminders, formatTickProblem } from "./reminder_tick.ts";

/** DC-22 §10.6: the check interval, also the width of the on-time window of the label rule. */
export const REMINDER_CHECK_INTERVAL_MS = 30_000;

export interface ReminderRuntimeDeps {
  db: Database.Database;
  now: () => number;
  deliver: (fire: ScheduledFire, onResult: (ok: boolean) => void) => void;
  log?: (line: string) => void;
}

/**
 * B.2 (also used by the host-delivery mode, which has no runtime): drop delivered records of ended occurrences and of
 * deleted appointments, and the first-seen notes of the same moments (C.6). Returns the schedule keys removed.
 */
export function removeObsoleteDelivered(db: Database.Database, nowMs: number): string[] {
  const rows = db.prepare("SELECT schedule_key, event_id, ends_at_ms FROM delivered_reminders").all() as Array<{
    schedule_key: string; event_id: string; ends_at_ms: number;
  }>;
  const exists = db.prepare("SELECT 1 FROM events WHERE event_id = ?");
  const del = db.prepare("DELETE FROM delivered_reminders WHERE schedule_key = ?");
  const removed: string[] = [];
  for (const r of rows) {
    if (r.ends_at_ms <= nowMs || exists.get(r.event_id) === undefined) {
      del.run(r.schedule_key);
      removed.push(r.schedule_key);
    }
  }
  db.prepare(
    "DELETE FROM reminder_first_seen WHERE ends_at_ms <= ? OR event_id NOT IN (SELECT event_id FROM events)",
  ).run(nowMs);
  return removed;
}

export function createReminderRuntime(deps: ReminderRuntimeDeps): { tick(): void; startedAtMs: number } {
  const { db, now } = deps;
  const log = deps.log ?? ((line: string): void => console.error(line));
  const startedAtMs = now();
  const guard = new Set<string>(
    (db.prepare("SELECT schedule_key FROM delivered_reminders").all() as Array<{ schedule_key: string }>).map(
      (r) => r.schedule_key,
    ),
  );
  const inFlight = new Set<string>(); // dispatched, outcome not known yet
  const reportedProblems = new Set<string>();
  const insert = db.prepare(
    "INSERT OR REPLACE INTO delivered_reminders (schedule_key, event_id, ends_at_ms, delivered_at_ms) VALUES (?,?,?,?)",
  );

  /** B.2: drop records of ended occurrences and of deleted appointments. */
  const removeObsolete = (nowMs: number): void => {
    for (const key of removeObsoleteDelivered(db, nowMs)) guard.delete(key);
  };

  const tick = (): void => {
    try {
      const nowMs = now();
      removeObsolete(nowMs);
      const due = computeDueReminders(
        db,
        nowMs,
        null,
        guard,
        (p) => {
          if (reportedProblems.has(p.seriesId)) return;
          reportedProblems.add(p.seriesId);
          log(formatTickProblem(p));
        },
        Math.max(startedAtMs, nowMs - REMINDER_CHECK_INTERVAL_MS),
      );
      for (const fire of due) {
        if (inFlight.has(fire.key)) continue;
        inFlight.add(fire.key);
        log(`[tide] reminder dispatch: key=${fire.key} missed=${fire.missed}`);
        deps.deliver(fire, (ok) => {
          inFlight.delete(fire.key);
          if (!ok) {
            log(`[tide] reminder delivery FAILED (will retry next tick): key=${fire.key}`);
            return;
          }
          try {
            // Marked ONLY after the notification service confirmed (DC-22 B.1).
            guard.add(fire.key);
            insert.run(fire.key, fire.entity_id.split("#")[0]!, fire.event_end_ms ?? nowMs, now());
            log(`[tide] reminder delivered: key=${fire.key}`);
          } catch (err) {
            log(`[tide] reminder record not stored: ${err instanceof Error ? err.name : "error"}`);
          }
        });
      }
    } catch (err) {
      // §7.4/D11: a failed check logs (no content) and retries on the next tick.
      log(`[tide] reminder rebuild failed (will retry): ${err instanceof Error ? err.name : "error"}`);
    }
  };

  return { tick, startedAtMs };
}
