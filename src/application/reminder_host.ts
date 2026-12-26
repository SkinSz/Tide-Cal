// TD-149 WP 4: reminders on a platform where the host delivers them (TIDE_REMINDER_DELIVERY=host, Android).
// The core never delivers; it hands the host the next fires in <dataDir>/reminder_fires.json and imports what the
// host has delivered from <dataDir>/delivered/<sha256 of schedule_key>.json (one file per key, so no lock is needed).
// Format of both files: ReminderAlarm.kt (header comment). Logs carry counts and keys only, never calendar content.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { computeUpcomingReminders, formatTickProblem } from "./reminder_tick.ts";
import { renderNotification } from "./reminder_engine.ts";
import { REMINDER_CHECK_INTERVAL_MS, removeObsoleteDelivered } from "./reminder_runtime.ts";
import { fsyncDir, writeFileAtomic } from "../persistence/restore_state.ts";

export const FIRES_FILE = "reminder_fires.json";
export const DELIVERED_DIR = "delivered";
export const FIRES_DEFAULT_LIMIT = 64;

export interface Fire {
  at_ms: number;
  schedule_key: string;
  event_id: string;
  ends_at_ms: number;
  summary: string;
  body: string;
  missed: boolean;
  /** The same fire worded as missed (DC-22 B.3): the receiver uses it when it posts later than 30 s after at_ms. */
  missed_summary: string;
  missed_body: string;
}

/** File access of the import, replaceable in tests (order and races). */
export interface HostIo {
  list(dir: string): string[];
  read(path: string): string;
  writeFires(path: string, data: string): void;
  remove(path: string): void;
}

export const realIo: HostIo = {
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  },
  read: (p) => readFileSync(p, "utf8"),
  writeFires: (p, data) => {
    writeFileAtomic(p, data, 0o600);
    fsyncDir(join(p, ".."));
  },
  remove: (p) => unlinkSync(p),
};

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * Upcoming fires, ascending, without delivered keys. `now_ms` decides the missed label like the tick does
 * (missed = earlier than now minus the check interval).
 */
export function upcomingFires(db: Database.Database, nowMs: number, limit: number = FIRES_DEFAULT_LIMIT): Fire[] {
  const delivered = new Set(
    (db.prepare("SELECT schedule_key FROM delivered_reminders").all() as Array<{ schedule_key: string }>).map((r) => r.schedule_key),
  );
  const seen = new Set<string>();
  return computeUpcomingReminders(
    db, nowMs, delivered, limit,
    (p) => { if (!seen.has(p.seriesId)) { seen.add(p.seriesId); console.error(formatTickProblem(p)); } },
    nowMs - REMINDER_CHECK_INTERVAL_MS,
  ).map((f) => {
    const { summary, body } = renderNotification(f);
    const m = renderNotification({ ...f, missed: true });
    return {
      at_ms: f.fire_at_ms, schedule_key: f.key, event_id: f.entity_id.split("#")[0]!,
      ends_at_ms: f.event_end_ms ?? f.fire_at_ms, summary, body, missed: f.missed,
      missed_summary: m.summary, missed_body: m.body,
    };
  });
}

interface DeliveredFile {
  file: string;
  key: string;
  eventId: string;
  endsAtMs: number;
  deliveredAtMs: number;
  posted: boolean;
  /** The receiver dropped it on purpose: the event had already ended (DC-22 D1); not a refused notification. */
  discarded: boolean;
}

/** Reads the listed files; a file that is not a valid marker for its own name is left alone (and reported). */
function readDelivered(dir: string, names: string[], io: HostIo): DeliveredFile[] {
  const out: DeliveredFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // temp files of a receiver that is still writing
    try {
      const j = JSON.parse(io.read(join(dir, name))) as Record<string, unknown>;
      const key = j.schedule_key, eventId = j.event_id, ends = j.ends_at_ms, at = j.delivered_at_ms;
      if (typeof key !== "string" || typeof eventId !== "string" || typeof ends !== "number" || typeof at !== "number" ||
          !Number.isFinite(ends) || !Number.isFinite(at) || sha256(key) + ".json" !== name) {
        throw new Error("not a delivered marker");
      }
      out.push({ file: name, key, eventId, endsAtMs: ends, deliveredAtMs: at, posted: j.posted !== false, discarded: j.discarded === true });
    } catch (e) {
      console.error(`[tide] delivered marker ${name} ignored: ${e instanceof Error ? e.message : "unreadable"}`);
    }
  }
  return out;
}

/**
 * The hand-over, in this order: list the folder, insert every key into delivered_reminders (a key twice is one row),
 * make the database durable, build the new list, write the fires file atomically, and only then delete the imported
 * files. A file created after the listing is imported by the next call; nothing is renamed or truncated.
 * `posted:false` is logged but not stored: delivered_reminders has no column for it (a schema change is WP 7's call).
 */
export function refreshReminderHost(
  db: Database.Database,
  dataDir: string,
  nowMs: number,
  limit: number = FIRES_DEFAULT_LIMIT,
  io: HostIo = realIo,
): Fire[] {
  const dir = join(dataDir, DELIVERED_DIR);
  const files = readDelivered(dir, io.list(dir), io);
  if (files.length > 0) {
    const insert = db.prepare(
      "INSERT OR IGNORE INTO delivered_reminders (schedule_key, event_id, ends_at_ms, delivered_at_ms) VALUES (?,?,?,?)",
    );
    db.transaction(() => { for (const f of files) insert.run(f.key, f.eventId, f.endsAtMs, f.deliveredAtMs); })();
    // synchronous=FULL (database.ts): the commit returned after the WAL was fsynced; the checkpoint makes the file itself durable.
    db.pragma("wal_checkpoint(PASSIVE)");
    const unposted = files.filter((f) => !f.posted).length;
    const discarded = files.filter((f) => f.discarded).length;
    console.error(`[tide] reminders: imported ${files.length} delivered key(s)${unposted > 0 ? `, ${unposted} not posted by the host` : ""}${discarded > 0 ? `, ${discarded} discarded (event ended)` : ""}`);
  }
  removeObsoleteDelivered(db, nowMs); // B.2: the tick does this in desktop mode; host mode has no tick
  const fires = upcomingFires(db, nowMs, limit);
  io.writeFires(join(dataDir, FIRES_FILE), JSON.stringify({ fires }));
  for (const f of files) {
    try { io.remove(join(dir, f.file)); } catch (e) { console.error(`[tide] delivered marker ${f.file} not removed: ${e instanceof Error ? e.message : "error"}`); }
  }
  return fires;
}
