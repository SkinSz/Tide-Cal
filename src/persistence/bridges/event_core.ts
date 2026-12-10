// Tide bridge: calendar event storage wired through the TS domain core.
//
// This is the desktop-runtime adapter between the shell-local event CRUD
// surface (Tauri commands / sidecar protocol) and the approved DC-07
// transactional core in src/persistence/database.ts. All mutations go
// through createLocalChange(), so every entity mutation lands atomically
// with its change record and the device_clock advance (DC-07 §7 T1).
// The domain core itself is NOT modified — this file only supplies the
// entity-row `mutate` callbacks and the mapping to/from CalendarEvent.

import { createHash, randomUUID } from "node:crypto";

/** The series id make_series gives an existing appointment: the same on every device. */
export const makeSeriesId = (eventId: string): string => "ser-mk-" + createHash("sha256").update(`tide-mk-v1|${eventId}`).digest("hex").slice(0, 32);
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { openDatabase, createLocalChange, assertEditingAllowed } from "../database.ts";
import type { ChangeRecord } from "../../sync/change_record.ts";
import {
  Hist,
  RestoreRefused,
  baseEventOf,
  creatingChange,
  eventRepairPending,
  hasLiveDelete,
  makeCtx,
  planRestore,
  reconcileEventGroup,
  reconcileSeriesGroup,
  registerSelfDevice,
  ruleRepairPending,
  seriesOfBase,
  type RestoreOverrides,
} from "../conflict_state.ts";
import { makeEntityMutator } from "./sync_service.ts";
import { prep } from "../prepared.ts";
import { LIMITS, checkRecordLimits, limitError } from "../../sync/record_limits.ts";

export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  /** epoch ms */
  startMs: number;
  /** epoch ms */
  endMs: number;
  allDay: boolean;
}

export interface EventInput {
  title: string;
  description: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
  /**
   * DC-12 §2.1: optional RFC 5545 RRULE (e.g. "FREQ=WEEKLY;BYDAY=MO").
   * Honored on CREATE only — its presence turns the event into the base
   * event of a recurring series (a `series` row + a verbatim stored rule).
   * Rule edits on an existing series go through updateSeriesRule / the
   * update_series_rule op (their own conflict entity per DC-12 §3).
   */
  recurrenceRule?: string;
}

export const DEFAULT_CALENDAR_ID = "local";

/**
 * Monotone hybrid-logical-clock ticker (ms resolution, presentation-only
 * per DC-01 §4.4). Never goes backwards within a process lifetime.
 */
export class HlcTicker {
  private last = 0;

  now(): number {
    const wall = Date.now();
    this.last = wall > this.last ? wall : this.last + 1;
    return this.last;
  }
}

function loadOrCreateDeviceId(dbPath: string): string {
  const marker = `${dbPath}.device_id`;
  if (existsSync(marker)) {
    return readFileSync(marker, "utf8").trim();
  }
  const id = `dev-${randomUUID()}`;
  writeFileSync(marker, id, "utf8");
  return id;
}

/** Local-timezone calendar day (YYYY-MM-DD) for an epoch-ms instant. */
function localDateStr(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local wall-clock time HH:MM:SS for an epoch-ms instant. */
function localWallStr(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * All-day end_date derivation (GATE-2026-09-22, DC-07 'inclusive' restored).
 * The ms convention is EXCLUSIVE (wholeDay stores endMs = next local
 * midnight; grid/reminder code already uses `endMs - 1`). The
 * `end_date` column is INCLUSIVE (DC-07 line 109) — the LAST covered day.
 * Deriving the date from the exclusive instant wrote the next day's date
 * (a 1-day event stored `start=end+1`), which then exported as a 2-day
 * DTEND range into Google Calendar. Subtract 1 ms before taking the local
 * date. 23:59:59.999-style rows (importer) are unchanged by the -1ms.
 */
function inclusiveEndDateFromExclusiveMs(endMs: number): string {
  return localDateStr(endMs - 1);
}

// Building an Intl formatter costs about 50 microseconds; the zone only changes when process.env.TZ does.
let tzCache: { env: string | undefined; id: string } | null = null;
function timezoneId(): string {
  if (tzCache !== null && tzCache.env === process.env.TZ) return tzCache.id;
  let id: string;
  try {
    id = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    id = "UTC";
  }
  tzCache = { env: process.env.TZ, id };
  return id;
}

interface EventRow {
  event_id: string;
  title: string;
  description: string;
  all_day: number;
  start_date: string | null;
  end_date: string | null;
  start_wall: string | null;
  end_wall: string | null;
  utc_start_ms: number | null;
  utc_end_ms: number | null;
}

/**
 * M-1 / BND-01 identity guard (defense-in-depth behind the sidecar
 * dispatcher's validation): an EventInput must NEVER carry an `id`.
 *
 * The event identity is owned by the domain core — `createEvent` generates
 * it, `updateEvent` takes it from the op's target argument. Historically
 * `updateEvent` built `{id, ...input}`, so a client-supplied `input.id`
 * silently overrode the real target: the row write (upsert) missed the
 * target and INSERTED a phantom row while the change records were still
 * written under the target's entity — record/row divergence that survives
 * restart and diverges sync peers. This guard makes the violation an
 * explicit, deterministic error at the domain layer too, so even callers
 * that bypass the sidecar dispatcher cannot corrupt state.
 */
function assertNoInjectedId(input: EventInput, op: "create" | "update"): void {
  if (input !== null && typeof input === "object" && "id" in input) {
    throw new Error(
      `${op}_event: input.id is not accepted — event ids are assigned by ` +
        `the sidecar (update targets come from the op's id argument) and a ` +
        `client-injected id is rejected without any state change`,
    );
  }
}

// ---------------------------------------------------------------------------
// Pkg 3 (QA M-5/BND-02, M-6/BND-03): canonical VALUE-level event validation.
//
// Single source of truth for the numeric/temporal rules, shared by the
// sidecar dispatcher (wire boundary) and the domain core itself
// (defense-in-depth, holds even if the dispatcher is bypassed). Every
// violation throws a deterministic error BEFORE any createLocalChange() /
// row write, so persistent state (rows + change log + entity_versions) is
// byte-identical after a rejected request.
//
// Rules (see docs/qa/remediation/pkg3-report.md §2):
//   - startMs/endMs must be INTEGRAL epoch milliseconds. Fractional values
//     are rejected, never rounded: the events table declares
//     utc_start_ms/utc_end_ms with INTEGER affinity, so binding 42.5 would
//     silently store a REAL — the BND-03 class of seam-level coercion.
//   - |startMs|/|endMs| <= MAX_EVENT_MS. The epoch-ms domain is bounded at
//     ±8.64e15 (ECMAScript Date range, ±100M days). Wider integers up to
//     2^53 would pass an integer check but make Date arithmetic return
//     Invalid Date, silently writing "NaN-NaN-NaN" into the derived
//     start_date/end_date columns — the same silent-garbage class. The
//     bound also guarantees exact JSON round-trips to sync peers.
//   - endMs >= startMs (BND-02). Inverted ranges are REJECTED, never
//     clamped: the baseline clamp made the response echo, the stored row,
//     and the change-record payload carry three different values.
//   - Negative timestamps and 0 are VALID (pre-1970 instants; epoch 0).
//     The domain has no historical lower bound, and every persistence,
//     derived-column, and sync path round-trips negatives exactly.
// ---------------------------------------------------------------------------

/** Inclusive |epoch ms| bound: ECMAScript Date range (±100,000,000 days). */
export const MAX_EVENT_MS = 8_640_000_000_000_000;

export function validateEventValues(input: EventInput, op: string): void {
  for (const k of ["startMs", "endMs"] as const) {
    const v = input[k];
    if (typeof v !== "number" || !Number.isInteger(v)) {
      throw new Error(
        `${op}: input.${k} must be an integer number of epoch ` +
          `milliseconds (fractional/non-numeric values are rejected, ` +
          `never coerced)`,
      );
    }
    if (Math.abs(v) > MAX_EVENT_MS) {
      throw new Error(
        `${op}: input.${k} ${v} is outside the epoch-ms domain ` +
          `(+/-${MAX_EVENT_MS}); values beyond it are rejected because ` +
          `Date-derived columns and exact JSON round-trips cannot represent them`,
      );
    }
  }
  if (input.endMs < input.startMs) {
    throw new Error(
      `${op}: input.endMs (${input.endMs}) must be >= input.startMs ` +
        `(${input.startMs}) — inverted ranges are rejected without any ` +
        `state change`,
    );
  }
}

// ---------------------------------------------------------------------------
// DC-12 §2.1: RRULE validation. Tide defines NO custom recurrence DSL — the
// RFC 5545 RRULE string is stored and exchanged VERBATIM. This validator is
// the write-path gate (create_event / update_series_rule): it accepts the
// common RFC 5545 subset the rule builder produces (FREQ required; optional
// INTERVAL, BYDAY, COUNT, UNTIL), rejects everything else deterministically
// BEFORE any change record / row write, and stores the string byte-identical.
// ---------------------------------------------------------------------------

const RRULE_FREQS = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const RRULE_KEYS = new Set(["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL"]);
const RRULE_DAYS = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);

/** Canonical recurrence_id form (DC-12 §2.3): "YYYYMMDDTHHMMSS". */
const RECURRENCE_ID_RE = /^\d{8}T\d{6}$/;

/**
 * Validate an RRULE string (DC-12 §2.1). Returns the rule verbatim on
 * success; throws a deterministic error otherwise. Never rewrites the rule.
 */
export function validateRRule(rule: unknown, op: string): string {
  if (typeof rule !== "string" || rule.trim().length === 0) {
    throw new Error(`${op}: recurrence_rule must be a non-empty RRULE string`);
  }
  // Batch B (DC-01 3.5): the rule length limit is checked HERE, before any write, so a create with a too long rule never
  // leaves its event row behind (the series record is written in a second transaction).
  if (rule.length > LIMITS.recurrenceRule) {
    throw limitError({ kind: "field_too_long", field: "recurrence_rule", limit: LIMITS.recurrenceRule, actual: rule.length }, "", null);
  }
  const segments = rule.split(";");
  let sawFreq = false;
  for (const seg of segments) {
    const eq = seg.indexOf("=");
    if (eq <= 0) {
      throw new Error(
        `${op}: recurrence_rule segment "${seg}" is not KEY=VALUE — ` +
          `the rule must be a semicolon-separated RFC 5545 RRULE`,
      );
    }
    const key = seg.slice(0, eq).trim().toUpperCase();
    const value = seg.slice(eq + 1).trim();
    if (!RRULE_KEYS.has(key)) {
      throw new Error(
        `${op}: recurrence_rule key "${key}" is not supported — allowed: ` +
          `FREQ, INTERVAL, BYDAY, COUNT, UNTIL`,
      );
    }
    if (value.length === 0) {
      throw new Error(`${op}: recurrence_rule key "${key}" has an empty value`);
    }
    switch (key) {
      case "FREQ": {
        const f = value.toUpperCase();
        if (!RRULE_FREQS.has(f)) {
          throw new Error(
            `${op}: recurrence_rule FREQ "${value}" is not supported — ` +
              `allowed: DAILY, WEEKLY, MONTHLY, YEARLY`,
          );
        }
        sawFreq = true;
        break;
      }
      case "INTERVAL": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(
            `${op}: recurrence_rule INTERVAL "${value}" must be an integer >= 1`,
          );
        }
        break;
      }
      case "COUNT": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(
            `${op}: recurrence_rule COUNT "${value}" must be an integer >= 1`,
          );
        }
        break;
      }
      case "UNTIL": {
        // Two RFC 5545-legal forms (GATE-2026-09-22 widening, owner-approved):
        // `YYYYMMDD` (Tide's storage canon, DTSTART=DATE series) and
        // `YYYYMMDDTHHMMSSZ` (required by RFC §3.3.10 when DTSTART is a
        // DATE-TIME — e.g. re-importing a Tide-exported / Google-written
        // timed series). Both are form-checked; nothing is loosened.
        if (!/^\d{8}$/.test(value) && !/^\d{8}T\d{6}Z$/.test(value)) {
          throw new Error(
            `${op}: recurrence_rule UNTIL "${value}" must be YYYYMMDD or ` +
              `YYYYMMDDTHHMMSSZ (RFC 5545 §3.3.10)`,
          );
        }
        break;
      }
      case "BYDAY": {
        for (const d of value.split(",")) {
          if (!RRULE_DAYS.has(d.trim().toUpperCase())) {
            throw new Error(
              `${op}: recurrence_rule BYDAY value "${d}" is not a weekday ` +
                `(MO TU WE TH FR SA SU)`,
            );
          }
        }
        break;
      }
    }
  }
  if (!sawFreq) {
    throw new Error(`${op}: recurrence_rule is missing required FREQ`);
  }
  return rule;
}

/** Validate a canonical recurrence_id (DC-12 §2.3 "YYYYMMDDTHHMMSS"). */
export function validateRecurrenceId(rid: unknown, op: string): string {
  if (typeof rid !== "string" || !RECURRENCE_ID_RE.test(rid)) {
    throw new Error(
      `${op}: recurrence_id must be the canonical wall-clock form ` +
        `"YYYYMMDDTHHMMSS" (DC-12 §2.3), got: ${JSON.stringify(rid)}`,
    );
  }
  return rid;
}

/** Override fields a client may set (DC-12 §2.2 / DC-07). */
export const OVERRIDE_FIELDS = [
  "cancelled",
  "title",
  "start_wall",
  "end_wall",
  "tz_id",
] as const;

export type OverridePatch = Partial<{
  cancelled: boolean;
  title: string;
  start_wall: string;
  end_wall: string;
  tz_id: string;
}>;

/**
 * Row removal for an event delete in FK order (overrides -> series -> event).
 * Shared by the local delete (EventCore.deleteEvent) and the remote apply
 * (sync_service) so both materialize a delete identically.
 */
export function deleteEventRows(
  db: import("better-sqlite3").Database,
  eventId: string,
  seriesId?: string,
): void {
  if (seriesId !== undefined) {
    db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(seriesId);
    db.prepare("DELETE FROM series WHERE series_id = ?").run(seriesId);
  }
  // DC-22: an event's reminders go with the event. A local consequence of
  // applying the delete (this function runs for the local delete AND for a
  // remote one); no separate reminder-delete change records are written.
  db.prepare("DELETE FROM reminders WHERE entity_id = ?").run(eventId);
  db.prepare("DELETE FROM events WHERE event_id = ?").run(eventId);
}

/** DC-22 C.1: a reminder time of day, "HH:MM" 24-hour, zero-padded. */
export function isReminderTime(v: unknown): v is string {
  return typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

/**
 * The one row write for a reminder member (DC-22): used by EventCore.setReminder
 * and by applying a remote member_add / member_update. Upsert by member_id;
 * `hlc` is the ORIGIN change's hlc (never "now"), which the late-configuration
 * discard in the alarm engine depends on. A member id that already belongs to
 * another event is left untouched.
 */
export function upsertReminderRow(
  db: import("better-sqlite3").Database,
  r: { memberId: string; eventId: string; minutesBefore: number; enabled: boolean; hlc: number; atTime?: string | null },
): void {
  db.prepare(
    `INSERT INTO reminders (member_id, entity_id, collection_path, minutes_before, enabled, updated_hlc, at_time)
     VALUES (?, ?, 'reminders', ?, ?, ?, ?)
     ON CONFLICT(member_id) DO UPDATE SET
       minutes_before = excluded.minutes_before,
       enabled = excluded.enabled,
       updated_hlc = excluded.updated_hlc,
       at_time = excluded.at_time
     WHERE reminders.entity_id = excluded.entity_id`,
  ).run(r.memberId, r.eventId, r.minutesBefore, r.enabled ? 1 : 0, r.hlc, r.atTime ?? null);
}

/** Delete one reminder member row (local clear / remote member_remove). */
export function deleteReminderRow(db: import("better-sqlite3").Database, memberId: string): void {
  db.prepare("DELETE FROM reminders WHERE member_id = ?").run(memberId);
}

/** occurrence_overrides row shape (the fields this bridge reads/writes). */
interface OverrideRow {
  series_id: string;
  recurrence_id: string;
  cancelled: number;
  title: string | null;
  start_wall: string | null;
  end_wall: string | null;
  tz_id: string | null;
  updated_hlc?: number;
}

export class EventCore {
  readonly db: ReturnType<typeof openDatabase>;
  readonly dbPath: string;
  private readonly deviceId: string;
  private readonly hlc = new HlcTicker();
  private readonly mutate = makeEntityMutator();

  /**
   * DC-27 V3: the ONE hybrid logical clock of this process, the same ticker
   * that stamps local change records (revoked_at_hlc must come from it).
   */
  hlcNow(): number {
    return this.hlc.now();
  }

  constructor(dbPath: string, deviceId?: string, opts: { silentDefaultCalendar?: boolean } = {}) {
    this.dbPath = dbPath;
    this.db = openDatabase({ path: dbPath, selfDeviceId: deviceId });
    // Explicit id keeps one device = ONE identity across core + sync engine;
    // the marker-file fallback stays for legacy/standalone constructions.
    this.deviceId = deviceId ?? loadOrCreateDeviceId(dbPath);
    registerSelfDevice(this.db, this.deviceId);
    if (opts.silentDefaultCalendar === true) this.ensureDefaultCalendarSilently();
    else this.ensureDefaultCalendar();
  }

  /**
   * A2 (Start fresh): the first start of a NEW identity writes no change at all (its calendar must hold exactly what
   * the other devices send back, none under the new id). The default calendar row, which events reference, is created
   * without a change record and with hlc 0, so the calendar change that arrives from the other devices wins.
   */
  private ensureDefaultCalendarSilently(): void {
    this.db
      .prepare(
        `INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
         VALUES (?, 'My Calendar', NULL, 0, 0) ON CONFLICT(calendar_id) DO NOTHING`,
      )
      .run(DEFAULT_CALENDAR_ID);
  }

  get selfDeviceId(): string {
    return this.deviceId;
  }

  // -------------------------------------------------------------------------
  // DC-22: reminder members (collection members; replicate per D5).
  // -------------------------------------------------------------------------

  /**
   * Read the event's reminder the dialog shows, or null. An event can hold
   * several reminders (two devices adding offline); the dialog shows the one
   * with the LOWEST member_id, the same on every device.
   */
  reminderFor(eventId: string): { minutesBefore: number; enabled: boolean; atTime: string | null } | null {
    const row = this.db
      .prepare<[string], { minutes_before: number; enabled: number | null; at_time: string | null }>(
        "SELECT minutes_before, enabled, at_time FROM reminders WHERE entity_id = ? ORDER BY member_id LIMIT 1",
      )
      .get(eventId);
    if (row === undefined) return null;
    return { minutesBefore: row.minutes_before, enabled: row.enabled !== 0, atTime: row.at_time ?? null };
  }

  /** How many reminders the event holds (the dialog warns when more than one). */
  reminderCountFor(eventId: string): number {
    return (
      this.db
        .prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM reminders WHERE entity_id = ?")
        .get(eventId)?.n ?? 0
    );
  }

  /** Member ids of the event's reminders, lowest first (the dialog rule's order). */
  private reminderMemberIds(eventId: string): string[] {
    return this.db
      .prepare<[string], { member_id: string }>(
        "SELECT member_id FROM reminders WHERE entity_id = ? ORDER BY member_id",
      )
      .all(eventId)
      .map((r) => r.member_id);
  }

  /**
   * Set this event's reminder (v1 UI: one reminder shown per event). Updates
   * the lowest-member_id reminder (member_update) or creates one (member_add).
   * Any EXTRA reminders (added concurrently on other devices) are removed as
   * ordinary member_remove changes, so saving keeps exactly one everywhere.
   */
  setReminder(
    eventId: string,
    reminder: { minutesBefore: number; enabled: boolean; atTime?: string | null },
  ): void {
    if (!Number.isInteger(reminder.minutesBefore) || reminder.minutesBefore < 0) {
      throw new Error("setReminder: minutes_before must be a non-negative integer");
    }
    // DC-22 C.1: at_time is "HH:MM" (24-hour) or absent/null; absent writes no time (and clears an old one).
    const atTime = reminder.atTime ?? null;
    if (atTime !== null && !isReminderTime(atTime)) {
      throw new Error("setReminder: at_time must be HH:MM (24-hour) or empty");
    }
    // The event must exist — a reminder for a non-entity is an orphan.
    if (this.getEventRow(eventId) === undefined) {
      throw new Error(`setReminder: event not found: ${eventId}`);
    }
    const ids = this.reminderMemberIds(eventId);
    const value = {
      minutes_before: reminder.minutesBefore,
      enabled: reminder.enabled ? 1 : 0,
      ...(atTime !== null ? { at_time: atTime } : {}),
    };
    const keep = ids[0];
    const memberId = keep ?? `rem-${randomUUID()}`;
    const hlc = this.hlc.now();
    if (this.liveDeleteFor(eventId)) {
      // W1 (design-A1 6.5): the appointment has a stored delete nobody has superseded; the edit goes out as the restore bundle
      this.writeBundle(eventId, {
        members: new Map([[`reminders.${memberId}`, { minutes_before: reminder.minutesBefore, enabled: reminder.enabled, at_time: atTime }]]),
      });
      for (const extra of ids.slice(1)) this.removeReminderMember(eventId, extra);
      return;
    }
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: eventId,
        entity_type: "reminder",
        field_path: `reminders.${memberId}`,
        operation: keep !== undefined ? "member_update" : "member_add",
        payload: { value },
        hlc_now: () => hlc,
      },
      (db) => {
        upsertReminderRow(db, { memberId, eventId, minutesBefore: reminder.minutesBefore, enabled: reminder.enabled, hlc, atTime });
      },
    );
    for (const extra of ids.slice(1)) this.removeReminderMember(eventId, extra);
  }

  /** Remove ALL of the event's reminders (member_remove each). Idempotent. */
  clearReminder(eventId: string): void {
    assertEditingAllowed(this.db); // A2: refused while editing is off even when there is nothing to clear
    const ids = this.reminderMemberIds(eventId);
    this.db.transaction(() => {
      if (ids.length > 0 && this.liveDeleteFor(eventId)) {
        // W1 (design-A1 6.5): restore the appointment (and its repeat) first, then remove the reminders
        this.writeBundle(eventId, { members: new Map(ids.map((m) => [`reminders.${m}`, null])) });
      }
      for (const memberId of ids) this.removeReminderMember(eventId, memberId);
    })();
  }

  private removeReminderMember(eventId: string, memberId: string): void {
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: eventId,
        entity_type: "reminder",
        field_path: `reminders.${memberId}`,
        operation: "member_remove",
        payload: { value: null },
        hlc_now: () => hlc,
      },
      (db) => {
        deleteReminderRow(db, memberId);
      },
    );
  }

  /**
   * Bootstrap the shell-local calendar through the same T1 path so even
   * this bootstrap produces an auditable change record.
   *
   * Pkg6 (QA-2 F-1): the bootstrap change is emitted ONLY when the calendar
   * row is MISSING. Previously the T1 ran unconditionally, so every
   * sidecar restart emitted a fresh authoritative "title='My Calendar'"
   * change for an entity that already existed — a spurious change per
   * restart (QA-2 s5_cycles.json: changes_delta=1 x N). Beyond noise, that
   * is a latent LWW data-loss trap: once calendar rename ships, a restart
   * would re-assert the DEFAULT title over a peer-renamed calendar. An
   * existing row (local or synced) is left completely untouched — no
   * change record, no device_clock advance, no updated_hlc churn.
   */
  private ensureDefaultCalendar(): void {
    const exists = this.db
      .prepare<[string], unknown>(
        "SELECT 1 FROM calendars WHERE calendar_id = ?",
      )
      .get(DEFAULT_CALENDAR_ID);
    if (exists !== undefined) return; // already bootstrapped: no-op
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: DEFAULT_CALENDAR_ID,
        entity_type: "calendar",
        field_path: "title",
        operation: "set",
        payload: { value: "My Calendar" },
        hlc_now: () => hlc,
      },
      (db) => {
        db.prepare(
          `INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
           VALUES (?, ?, NULL, ?, ?)
           ON CONFLICT(calendar_id) DO NOTHING`,
        ).run(DEFAULT_CALENDAR_ID, "My Calendar", hlc, hlc);
      },
    );
  }

  listEvents(range?: { fromMs?: number | null; toMs?: number | null }): CalendarEvent[] {
    let rows: EventRow[];
    if (range?.fromMs != null && range?.toMs != null) {
      rows = this.db
        .prepare<[number, number], EventRow>(
          `SELECT event_id, title, description, all_day, start_date, end_date,
                  start_wall, end_wall, utc_start_ms, utc_end_ms
           FROM events WHERE utc_start_ms IS NOT NULL
             AND utc_start_ms < ?
             AND (utc_end_ms > ?
                  OR event_id IN (SELECT base_event_id FROM series))
           ORDER BY utc_start_ms`,
        )
        // TD-129: a series' stored row is its FIRST occurrence, so a series
        // that began before the range end is returned even when its own
        // first date is earlier than the range; the calendar's expansion
        // step decides which (if any) occurrences fall inside the range.
        .all(range.toMs, range.fromMs);
    } else {
      rows = this.db
        .prepare<[], EventRow>(
          `SELECT event_id, title, description, all_day, start_date, end_date,
                  start_wall, end_wall, utc_start_ms, utc_end_ms
           FROM events ORDER BY utc_start_ms`,
        )
        .all();
    }
    return rows.map(rowToEvent).sort(byStart);
  }

  /** The series row + its change record (own conflict entity, DC-12 §3); shared by every path that makes a series. */
  private insertSeries(baseEventId: string, rule: string): string {
    // Derived from the appointment id on EVERY creation path, so two devices can never end up with two different series for one appointment.
    const seriesId = makeSeriesId(baseEventId);
    const seriesHlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: seriesId,
        entity_type: "series",
        field_path: "recurrence_rule",
        operation: "set",
        // base_event_id lets a receiving device materialize the series row.
        payload: { value: rule, base_event_id: baseEventId },
        hlc_now: () => seriesHlc,
      },
      (db) => {
        db.prepare(
          `INSERT INTO series (series_id, base_event_id, recurrence_rule, created_hlc, updated_hlc)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(seriesId, baseEventId, rule, seriesHlc, seriesHlc);
      },
    );
    return seriesId;
  }

  /** Make an existing single appointment repeat: same series change record as a create-time rule; the event is untouched. */
  makeSeries(eventId: string, rule: string): { seriesId: string; recurrenceRule: string } {
    if (typeof eventId !== "string" || eventId.length === 0) throw new Error("make_series: event_id must be a non-empty string");
    const validated = validateRRule(rule, "make_series");
    if (this.getEventRow(eventId) === undefined) throw new Error(`make_series: event not found: ${eventId}`);
    if (this.db.prepare("SELECT 1 FROM series WHERE base_event_id = ?").get(eventId) !== undefined) {
      throw new Error(`make_series: event already repeats: ${eventId}`);
    }
    return { seriesId: this.insertSeries(eventId, validated), recurrenceRule: validated };
  }

  createEvent(input: EventInput): CalendarEvent {
    // M-1/BND-01: identity is core-owned. Explicit field pick instead of
    // `{id, ...input}` so a client-injected `input.id` can never override
    // the generated id even if the dispatcher guard were bypassed.
    assertNoInjectedId(input, "create"); // same guard, importer path
    // DC-12 §2.1: validate the RRULE BEFORE any write so an invalid rule
    // leaves rows + change log byte-identical (no orphan series, no event).
    const rule =
      input.recurrenceRule !== undefined
        ? validateRRule(input.recurrenceRule, "create_event")
        : undefined;
    const event: CalendarEvent = {
      id: `evt-${randomUUID()}`,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay,
    };
    // Pkg 3: canonical value validation BEFORE any change record / row write
    // (BND-02 inverted range, BND-03 non-integral timestamps) — a rejected
    // create leaves rows + change log + entity_versions byte-identical.
    validateEventValues(event, "create_event");
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: event.id,
        entity_type: "event",
        field_path: "event",
        operation: "set",
        payload: { value: eventFields(event) },
        hlc_now: () => hlc,
      },
      (db, _record) => {
        insertEventRow(db, event, hlc);
      },
    );
    // DC-12 §2.1: a create-time RRULE makes this event a series base event.
    // The series row + its change record land in a SECOND T1 (separate entity:
    // the rule is its own conflict entity, DC-12 §3) only after the event
    // write succeeded — a failed event create never leaves a dangling series.
    if (rule !== undefined) {
      this.insertSeries(event.id, rule);
    }
    return event;
  }

  /**
   * DC-23 §4 Case B: create an event with a CALLER-SUPPLIED canonical Tide
   * id (import identity resolution). Same T1/validation machinery as
   * createEvent — the ONLY difference is the id source. Guard: the id must
   * match the canonical evt-<uuid> shape AND not already exist (a collision
   * is a hard error, never a silent upsert). Non-canonical ids are refused
   * here so the M-1 invariant (core-owned identity) keeps holding for the
   * ordinary createEvent path — this method exists for the importer only
   * and is NOT exposed on any surface op.
   */
  createEventWithId(
    id: string,
    input: EventInput,
  ): CalendarEvent {
    if (!/^evt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error(`create_event_with_id: id is not canonical evt-<uuid> shape: ${id}`);
    }
    assertNoInjectedId(input, "create"); // same guard, importer path
    if (this.getEventRow(id) !== undefined) {
      throw new Error(`create_event_with_id: event already exists: ${id}`);
    }
    const rule =
      input.recurrenceRule !== undefined
        ? validateRRule(input.recurrenceRule, "create_event")
        : undefined;
    const event: CalendarEvent = {
      id,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay,
    };
    validateEventValues(event, "create_event");
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: event.id,
        entity_type: "event",
        field_path: "event",
        operation: "set",
        payload: { value: eventFields(event) },
        hlc_now: () => hlc,
      },
      (db, _record) => {
        insertEventRow(db, event, hlc);
      },
    );
    if (rule !== undefined) {
      this.insertSeries(event.id, rule);
    }
    return event;
  }

  updateEvent(id: string, input: EventInput): CalendarEvent & { settles?: string[]; separated?: number } {
    // M-1/BND-01: the target identity is FROZEN to the op's `id` argument.
    // A client-supplied input.id is an explicit error (see
    // assertNoInjectedId) — never a silent re-target, and never a phantom
    // insert. The updated row/result are built by explicit field pick so
    // `input` cannot smuggle the identity (or any other field) in.
    assertNoInjectedId(input, "update");
    const existing = this.getEventRow(id);
    if (!existing) throw new Error(`event not found: ${id}`);
    const before = rowToEvent(existing);
    const updated: CalendarEvent = {
      id,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay,
    };
    // Pkg 3: canonical value validation on the MERGED event (the full input
    // the dispatcher required) BEFORE any change record / row write —
    // BND-02's inverted-range clamp (and its response/row/record value
    // split) is now a deterministic rejection.
    validateEventValues(updated, "update_event");

    // One T1 record per logical field group that actually changed
    // (DC-01 field-level semantics: title / description / schedule).
    const groups: Array<{
      field_path: string;
      value: unknown;
      changed: boolean;
    }> = [
      {
        field_path: "title",
        value: input.title,
        changed: before.title !== input.title,
      },
      {
        field_path: "description",
        value: input.description,
        changed: before.description !== input.description,
      },
      {
        field_path: "schedule",
        value: { startMs: input.startMs, endMs: input.endMs, allDay: input.allDay },
        changed:
          before.startMs !== input.startMs ||
          before.endMs !== input.endMs ||
          before.allDay !== input.allDay,
      },
    ];

    const changed = groups.filter((g) => g.changed);
    const settles = this.settlesOf(id, changed.map((g) => g.field_path));
    let separated = 0;
    this.db.transaction(() => {
      // DC-01 3.5 f: with a repair pending, the save is ONE whole-appointment record carrying the STORED time (a changed
      // time follows as its own schedule record), also when nothing was typed
      const live = this.liveDeleteFor(id);
      const whole = !live && this.repairWanted(id, { title: input.title, description: input.description, startMs: before.startMs, endMs: before.endMs, allDay: before.allDay });
      let wroteWhole = whole;
      if (whole) {
        this.writeWhole(id, { title: input.title, description: input.description, startMs: before.startMs, endMs: before.endMs, allDay: before.allDay });
        const t = groups[2]!;
        if (t.changed) this.writeGroup(updated, t.field_path, t.value);
      } else if (changed.length > 0 && live) {
        // W1 (design-A1 6.5): the appointment has a stored delete nobody has superseded; the edit goes out as the
        // restore bundle (whole appointment, repeat, reminders), so every device ends with the appointment and the new value.
        const fields: NonNullable<RestoreOverrides["fields"]> = {};
        for (const g of changed) fields[g.field_path as "title" | "description" | "schedule"] = g.value;
        this.writeBundle(id, { fields });
      } else {
        for (const g of changed) this.writeGroup(updated, g.field_path, g.value);
        // 1.3: an edit that settled the last open question leaves the repair to this save; the values the rows now show
        if (settles.length > 0) {
          const r = this.getEventRow(id);
          if (r) {
            const v = rowToEvent(r);
            const val = { title: v.title, description: v.description, startMs: v.startMs, endMs: v.endMs, allDay: v.allDay };
            if (this.repairWanted(id, val)) {
              this.writeWhole(id, val);
              wroteWhole = true;
            }
          }
        }
      }
      // the whole-appointment record is a base-start change too: it can complete a rule/start pair (DC-12 R1)
      if (wroteWhole || changed.some((g) => g.field_path === "schedule")) separated = this.reconcileGroup(id, "event");
    })();
    if (settles.length > 0 || separated > 0) {
      return { ...updated, ...(settles.length > 0 ? { settles } : {}), ...(separated > 0 ? { separated } : {}) };
    }
    return updated;
  }

  /** One field-group record plus its row rewrite (the existing per-group write). */
  private writeGroup(updated: CalendarEvent, fieldPath: string, value: unknown): void {
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: updated.id, entity_type: "event", field_path: fieldPath, operation: "set", payload: { value }, hlc_now: () => hlc },
      // Row rewrite inside the same transaction as each change record; updated_hlc mirrors the record's HLC timestamp.
      (db) => insertEventRow(db, updated, hlc, true),
    );
  }

  /** The whole-appointment record (the creating form) of `id` with `v`; the row follows it. */
  private writeWhole(id: string, v: { title: string; description: string; startMs: number; endMs: number; allDay: boolean }): void {
    const hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: id, entity_type: "event", field_path: "event", operation: "set", payload: { value: v }, hlc_now: () => hlc },
      (db) => insertEventRow(db, { id, ...v }, hlc, true),
    );
  }

  /**
   * DC-01 3.5 f (design B r5.3 1.1): write the whole-appointment record now? The repair of `id` is pending (history test, no
   * row test), `id` is not a separate appointment, title, notes and time have no open question, and the record built from
   * `v` fits the limits. A save without a pending repair never gets here.
   */
  private repairWanted(id: string, v: { title: string; description: string; startMs: number; endMs: number; allDay: boolean }): boolean {
    if (id.startsWith("evt-sep-") || !eventRepairPending(new Hist(this.db), id)) return false;
    if (this.settlesOf(id, ["title", "description", "schedule"]).length > 0) return false;
    return checkRecordLimits({ entity_type: "event", entity_id: id, field_path: "event", operation: "set", payload: { value: v } }, { ids: false }) === null;
  }

  deleteEvent(id: string): void {
    const existing = this.getEventRow(id);
    if (!existing) return; // idempotent delete, matches shell-store behavior
    this.deleteBundle(id);
  }

  /**
   * The delete of an appointment: event `*` remove, plus the series `*` remove when it has a repeat (DC-12 4.2 D7).
   * Also the winner of a resolution toward a delete (design-A1 6.4), where the rows may already be gone here.
   * Returns the last change written.
   */
  deleteBundle(id: string): ChangeRecord {
    // Resolve the series identity BEFORE any delete (it is needed both for
    // the row cleanup below and for the D7 series tombstone record).
    const series = this.seriesForBaseEvent(id);
    const seriesId = series?.series_id ?? seriesOfBase(this.db, id) ?? undefined;
    const hlc = this.hlc.now();
    let last = createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: id,
        entity_type: "event",
        field_path: "*",
        operation: "remove",
        payload: {},
        hlc_now: () => hlc,
      },
      (db) => {
        // D7 delete order respects the FK graph (foreign_keys = ON):
        // overrides -> series -> base event, all in the one T1 transaction.
        // DC-12 §4.2 RULE D7: the series tombstone structurally dominates
        // its overrides — deterministic, NOT a conflict, even vs concurrent
        // override edits. One series-level remove record carries the
        // structure; no per-override records, no resurrection path.
        deleteEventRows(db, id, series?.series_id);
      },
    );
    // D7 series-level tombstone (own entity per DC-01 §6 / DC-12 §4.2).
    if (seriesId !== undefined) {
      const seriesHlc = this.hlc.now();
      last = createLocalChange(
        this.db,
        this.deviceId,
        {
          entity_id: seriesId,
          entity_type: "series",
          field_path: "*",
          operation: "remove",
          payload: {},
          hlc_now: () => seriesHlc,
        },
        (db) => {
          db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(seriesId);
          db.prepare("DELETE FROM series WHERE series_id = ?").run(seriesId);
        },
      );
    }
    // 8.5: a delete of the repeat that saw its separate dates takes their own appointments with it (a local consequence)
    this.reconcileGroup(id, "event");
    return last;
  }

  // -------------------------------------------------------------------------
  // design-A1 6.5 (W1-W4): restore bundle, resolution writer, settles
  // -------------------------------------------------------------------------

  /** W1: the appointment (or its series) has a stored delete that nothing has superseded. */
  private liveDeleteFor(eventId: string): boolean {
    return hasLiveDelete(new Hist(this.db), eventId);
  }

  /** Fields with an OPEN conflict that a write to `fields` of `id` settles (reported to the dialog, 6.11). */
  private settlesOf(id: string, fields: string[]): string[] {
    if (fields.length === 0) return [];
    const rows = this.db
      .prepare<[string], { field_path: string }>("SELECT field_path FROM conflicts WHERE entity_id = ? AND status = 'unresolved'")
      .all(id);
    return rows.map((r) => r.field_path).filter((f) => fields.includes(f));
  }

  /**
   * The restore bundle (6.5), in ONE transaction, each change through createLocalChange WITH the entity mutator:
   * the whole appointment from history (with the value being written applied on top), the repeat's creating form with
   * the old series id, one explicit reminder re-assertion per reminder. Refused (nothing written) when a field, the
   * rule or a reminder is disputed (W3). Returns the last change written.
   */
  writeBundle(eventId: string, ov: RestoreOverrides): ChangeRecord {
    const plan = planRestore(new Hist(this.db), eventId, ov); // throws RestoreRefused before anything is written
    let last: ChangeRecord | undefined;
    const put = (input: { entity_id: string; entity_type: ChangeRecord["entity_type"]; field_path: string; operation: ChangeRecord["operation"]; payload: ChangeRecord["payload"] }): void => {
      const hlc = this.hlc.now();
      last = createLocalChange(this.db, this.deviceId, { ...input, hlc_now: () => hlc }, (db, rec) => this.mutate(db, rec));
    };
    this.db.transaction(() => {
      if (plan.event !== null) put({ entity_id: eventId, entity_type: "event", field_path: "event", operation: "set", payload: { value: plan.event } });
      if (plan.rule !== null) {
        put({ entity_id: plan.rule.seriesId, entity_type: "series", field_path: "recurrence_rule", operation: "set", payload: { value: plan.rule.value, base_event_id: plan.rule.baseEventId } });
      }
      for (const m of plan.members) {
        put({
          entity_id: eventId,
          entity_type: "reminder",
          field_path: m.field,
          operation: "member_update",
          payload: { value: { minutes_before: m.value.minutes_before, enabled: m.value.enabled ? 1 : 0, ...(m.value.at_time !== null ? { at_time: m.value.at_time } : {}) } } as never,
        });
      }
      // N3: the repeat's date changes are replayed from stored history; rows follow history
      reconcileEventGroup(makeCtx(this.db, this.mutate), eventId);
    })();
    if (last === undefined) throw new RestoreRefused();
    return last;
  }

  /**
   * Resolution writer (6.3, 6.4): write the chosen participant's own change (same type, entity, field, operation and
   * payload) through the entity mutator, so the resolver's own row changes in the same transaction. A winner that is
   * a delete writes the appointment's remove and the repeat's remove. A write against an appointment with a stored,
   * unsuperseded delete goes out as the restore bundle (W1).
   */
  resolveWrite(spec:
    | { kind: "delete"; eventId: string }
    | { kind: "change"; entity_type: ChangeRecord["entity_type"]; entity_id: string; field_path: string; operation: ChangeRecord["operation"]; payload: ChangeRecord["payload"] }): ChangeRecord {
    if (spec.kind === "delete") return this.deleteBundle(spec.eventId);
    const h = new Hist(this.db);
    const x = baseEventOf(h, spec.entity_id, spec.entity_type);
    if (x !== null && hasLiveDelete(h, x)) {
      const ov: RestoreOverrides = {};
      const v = (spec.payload as { value?: unknown }).value;
      if (spec.entity_type === "event" && (spec.field_path === "title" || spec.field_path === "description" || spec.field_path === "schedule")) {
        ov.fields = { [spec.field_path]: v };
      } else if (spec.entity_type === "reminder") {
        const o = (v ?? {}) as { minutes_before?: unknown; enabled?: unknown; at_time?: unknown };
        ov.members = new Map([[spec.field_path, spec.operation === "member_remove" ? null : { minutes_before: o.minutes_before, enabled: !(o.enabled === 0 || o.enabled === false), at_time: (o.at_time as string | null | undefined) ?? null }]]);
      } else if (spec.entity_type === "series" && spec.field_path === "recurrence_rule" && typeof v === "string") {
        ov.rule = v;
      }
      // the restore bundle first, then the participant's OWN change (DC-03 4.4): a member_remove, a date change, ... is
      // written as itself, in the same transaction (never only the bundle: N1)
      let last!: ChangeRecord;
      this.db.transaction(() => {
        last = this.writeBundle(x, ov);
        if (spec.entity_type === "occurrence_override" || spec.entity_type === "reminder") last = this.writeSpec(spec);
        this.reconcileAnswered(spec);
      })();
      return last;
    }
    // DC-01 3.5 f / design B r5.3 1.3: the answer that leaves no question open on title, notes or time finishes a pending repair
    const out = this.db.transaction(() => {
      const rec = this.writeSpec(spec);
      if (spec.entity_type === "event" && (spec.field_path === "title" || spec.field_path === "description" || spec.field_path === "schedule")) {
        const r = this.getEventRow(spec.entity_id);
        if (r) {
          const v = rowToEvent(r);
          const val = { title: v.title, description: v.description, startMs: v.startMs, endMs: v.endMs, allDay: v.allDay };
          if (this.repairWanted(spec.entity_id, val)) this.writeWhole(spec.entity_id, val);
        }
      }
      this.reconcileAnswered(spec);
      return rec;
    })();
    return out;
  }

  /** After an answer: the group of the appointment, reminder, repeat or date it is about follows history now, in the same transaction (not at the next start). */
  private reconcileAnswered(spec: { entity_type: ChangeRecord["entity_type"]; entity_id: string }): void {
    if (spec.entity_type === "event" || spec.entity_type === "reminder") this.reconcileGroup(spec.entity_id, "event");
    else if (spec.entity_type === "series" || spec.entity_type === "occurrence_override") this.reconcileGroup(spec.entity_id, "series");
  }

  private writeSpec(spec: { entity_type: ChangeRecord["entity_type"]; entity_id: string; field_path: string; operation: ChangeRecord["operation"]; payload: ChangeRecord["payload"] }): ChangeRecord {
    const hlc = this.hlc.now();
    return createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: spec.entity_id, entity_type: spec.entity_type, field_path: spec.field_path, operation: spec.operation, payload: spec.payload, hlc_now: () => hlc },
      (db, rec) => this.mutate(db, rec),
    );
  }

  /** Bring the appointment's group (repeat, dates, separate appointments) to what history says; returns the separate appointments created. */
  private reconcileGroup(id: string, type: "event" | "series"): number {
    const cx = makeCtx(this.db, this.mutate);
    if (type === "event") reconcileEventGroup(cx, id);
    else reconcileSeriesGroup(cx, id);
    return cx.created.length;
  }

  private getEventRow(id: string): EventRow | undefined {
    return this.db
      .prepare<[string], EventRow>(
        `SELECT event_id, title, description, all_day, start_date, end_date,
                start_wall, end_wall, utc_start_ms, utc_end_ms
         FROM events WHERE event_id = ?`,
      )
      .get(id);
  }

  private seriesForBaseEvent(
    baseEventId: string,
  ): { series_id: string; recurrence_rule: string } | undefined {
    return this.db
      .prepare<[string], { series_id: string; recurrence_rule: string }>(
        `SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?`,
      )
      .get(baseEventId);
  }

  /**
   * DC-12 §2.1 / §3: edit the series' recurrence rule. Its own conflict
   * entity (series_id, "recurrence_rule"); stored VERBATIM (validated first).
   * No-op (no change record) when the rule is byte-identical.
   */
  updateSeriesRule(
    seriesId: string,
    rule: string,
  ): { seriesId: string; recurrenceRule: string; separated: number; settles?: string[] } {
    if (typeof seriesId !== "string" || seriesId.length === 0) {
      throw new Error("update_series_rule: series_id must be a non-empty string");
    }
    const validated = validateRRule(rule, "update_series_rule");
    const row = this.db
      .prepare<[string], { series_id: string; recurrence_rule: string }>(
        `SELECT series_id, recurrence_rule FROM series WHERE series_id = ?`,
      )
      .get(seriesId);
    if (!row) throw new Error(`series not found: ${seriesId}`);
    if (row.recurrence_rule === validated) {
      return { seriesId, recurrenceRule: validated, separated: 0 }; // idempotent no-op
    }
    const settles = this.settlesOf(seriesId, ["recurrence_rule"]);
    let separated = 0;
    this.db.transaction(() => {
      const x = baseEventOf(new Hist(this.db), seriesId, "series");
      if (x !== null && this.liveDeleteFor(x)) {
        this.writeBundle(x, { rule: validated }); // W1
      } else {
        const hlc = this.hlc.now();
        createLocalChange(
          this.db,
          this.deviceId,
          {
            entity_id: seriesId,
            entity_type: "series",
            field_path: "recurrence_rule",
            operation: "set",
            // DC-01 3.5 f: a pending rule repair (history test) writes the creating form, so a device that refused the
            // original can create the series from it; the new rule fits (an own record over the limit is refused above)
            payload: ruleRepairPending(new Hist(this.db), seriesId) && x !== null ? { value: validated, base_event_id: x } : { value: validated },
            hlc_now: () => hlc,
          },
          (db) => {
            db.prepare(
              `UPDATE series SET recurrence_rule = ?, updated_hlc = ? WHERE series_id = ?`,
            ).run(validated, hlc, seriesId);
          },
        );
      }
      // 8.7: dates that no longer fit become their own appointment, in the same transaction
      separated = this.reconcileGroup(seriesId, "series");
    })();
    return { seriesId, recurrenceRule: validated, separated, ...(settles.length > 0 ? { settles } : {}) };
  }

  /**
   * DC-12 §2.2/§2.3/§4.1: create or edit ONE occurrence override, keyed
   * (series_id, recurrence_id). recurrence_id is the canonical wall-clock
   * form of the ORIGINAL occurrence start (never rewritten — R2). Each
   * changed field is its own DC-03 conflict entity
   * (series_id, "overrides.<rid>.<field>") — exactly one change record per
   * field per DC-01 §3.1. Unchanged fields produce nothing (TR-8 idempotence).
   */
  updateOccurrence(
    seriesId: string,
    recurrenceId: string,
    patch: OverridePatch,
  ): { seriesId: string; recurrenceId: string; changed: string[] } {
    if (typeof seriesId !== "string" || seriesId.length === 0) {
      throw new Error("update_occurrence: series_id must be a non-empty string");
    }
    const rid = validateRecurrenceId(recurrenceId, "update_occurrence");
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("update_occurrence: patch must be an object");
    }
    const unknown = Object.keys(patch).filter(
      (k) => !(OVERRIDE_FIELDS as readonly string[]).includes(k),
    );
    if (unknown.length > 0) {
      throw new Error(
        `update_occurrence: unknown patch field(s): ${unknown.join(", ")} — ` +
          `allowed: ${OVERRIDE_FIELDS.join(", ")}`,
      );
    }
    if (Object.keys(patch).length === 0) {
      throw new Error("update_occurrence: patch must set at least one field");
    }
    for (const k of ["title", "start_wall", "end_wall", "tz_id"] as const) {
      const v = patch[k];
      if (v !== undefined && typeof v !== "string") {
        throw new Error(`update_occurrence: patch.${k} must be a string`);
      }
      if (typeof v === "string" && v.trim().length === 0) {
        throw new Error(`update_occurrence: patch.${k} must be a non-empty string`);
      }
    }
    if (
      patch.cancelled !== undefined &&
      typeof patch.cancelled !== "boolean"
    ) {
      throw new Error("update_occurrence: patch.cancelled must be a boolean");
    }
    const series = this.db
      .prepare<[string], { series_id: string }>(
        `SELECT series_id FROM series WHERE series_id = ?`,
      )
      .get(seriesId);
    if (!series) throw new Error(`series not found: ${seriesId}`);

    const existing = this.db
      .prepare<[string, string], OverrideRow>(
        `SELECT series_id, recurrence_id, cancelled, title, start_wall,
                end_wall, tz_id, updated_hlc
         FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?`,
      )
      .get(seriesId, rid);

    // Normalize to column values; skip fields whose stored value is identical
    // (re-delivery of the same edit is a no-op beyond clock advancement).
    const wanted: OverridePatch = {};
    if (patch.cancelled !== undefined && (existing?.cancelled ?? 0) !== (patch.cancelled ? 1 : 0)) {
      wanted.cancelled = patch.cancelled;
    }
    for (const k of ["title", "start_wall", "end_wall", "tz_id"] as const) {
      if (patch[k] !== undefined && (existing?.[k] ?? null) !== patch[k]) {
        wanted[k] = patch[k] as string;
      }
    }
    if (Object.keys(wanted).length === 0) {
      return { seriesId, recurrenceId: rid, changed: [] }; // idempotent
    }

    const merged: OverrideRow = {
      series_id: seriesId,
      recurrence_id: rid,
      cancelled: wanted.cancelled !== undefined ? (wanted.cancelled ? 1 : 0) : (existing?.cancelled ?? 0),
      title: wanted.title ?? existing?.title ?? null,
      start_wall: wanted.start_wall ?? existing?.start_wall ?? null,
      end_wall: wanted.end_wall ?? existing?.end_wall ?? null,
      tz_id: wanted.tz_id ?? existing?.tz_id ?? null,
    };
    // One change record per changed field (DC-01 §3.1), each atomic with the
    // merged row write. Field names in the entity paths use the DC-07 column
    // names verbatim (cancelled/title/start_wall/end_wall/tz_id).
    // the W1 bundle, the date-field changes and the separation reconcile are ONE transaction
    this.db.transaction(() => {
    {
      // W1 (design-A1 6.5): the repeat has a stored delete nobody has superseded: restore it first (one bundle)
      const x = baseEventOf(new Hist(this.db), seriesId, "series");
      if (x !== null && this.liveDeleteFor(x)) this.writeBundle(x, {});
    }
    for (const field of OVERRIDE_FIELDS) {
      if (!(field in wanted)) continue;
      const fieldHlc = this.hlc.now();
      const value = field === "cancelled" ? wanted.cancelled : wanted[field];
      createLocalChange(
        this.db,
        this.deviceId,
        {
          entity_id: seriesId,
          entity_type: "occurrence_override",
          field_path: `overrides.${rid}.${field}`,
          operation: "set",
          payload: { value },
          hlc_now: () => fieldHlc,
        },
        (db) => {
          db.prepare(
            `INSERT INTO occurrence_overrides (series_id, recurrence_id, cancelled,
                title, start_wall, end_wall, tz_id, updated_hlc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(series_id, recurrence_id) DO UPDATE SET
                cancelled = excluded.cancelled,
                title = excluded.title,
                start_wall = excluded.start_wall,
                end_wall = excluded.end_wall,
                tz_id = excluded.tz_id,
                updated_hlc = excluded.updated_hlc`,
          ).run(
            seriesId,
            rid,
            merged.cancelled,
            merged.title,
            merged.start_wall,
            merged.end_wall,
            merged.tz_id,
            fieldHlc,
          );
        },
      );
    }
    // 8.6: a date edit written locally into a date that is already separated must not leave its values in the override
    // row (the row stays cancelled with cleared values, as on every device that applies the same change); this also
    // re-reads separation, which a local date edit can complete.
    this.reconcileGroup(seriesId, "series");
    })();
    return {
      seriesId,
      recurrenceId: rid,
      changed: Object.keys(wanted),
    };
  }

  /**
   * READ-ONLY series listing for recurrence surfacing (DC-12 §2): every
   * series row with its verbatim RRULE joined to its occurrence_overrides.
   * No change records, no mutation — pure SELECT over stored state.
   */
  listSeries(): Array<{
    seriesId: string;
    baseEventId: string;
    recurrenceRule: string;
    overrides: Array<{
      recurrenceId: string;
      cancelled: boolean;
      title: string | null;
      startWall: string | null;
      endWall: string | null;
      tzId: string | null;
    }>;
  }> {
    const rows = this.db
      .prepare<
        [],
        { series_id: string; base_event_id: string; recurrence_rule: string }
      >(`SELECT series_id, base_event_id, recurrence_rule FROM series`)
      .all();
    const overrides = this.db
      .prepare<
        [],
        {
          series_id: string;
          recurrence_id: string;
          cancelled: number;
          title: string | null;
          start_wall: string | null;
          end_wall: string | null;
          tz_id: string | null;
        }
      >(
        `SELECT series_id, recurrence_id, cancelled, title, start_wall,
                end_wall, tz_id
         FROM occurrence_overrides ORDER BY recurrence_id`,
      )
      .all();
    const bySeries = new Map<
      string,
      Array<{
        recurrenceId: string;
        cancelled: boolean;
        title: string | null;
        startWall: string | null;
        endWall: string | null;
        tzId: string | null;
      }>
    >();
    for (const o of overrides) {
      let list = bySeries.get(o.series_id);
      if (!list) bySeries.set(o.series_id, (list = []));
      list.push({
        recurrenceId: o.recurrence_id,
        cancelled: o.cancelled !== 0,
        title: o.title,
        startWall: o.start_wall,
        endWall: o.end_wall,
        tzId: o.tz_id,
      });
    }
    return rows.map((r) => ({
      seriesId: r.series_id,
      baseEventId: r.base_event_id,
      recurrenceRule: r.recurrence_rule,
      overrides: bySeries.get(r.series_id) ?? [],
    }));
  }
}

export function eventFields(e: CalendarEvent) {
  return {
    title: e.title,
    description: e.description,
    startMs: e.startMs,
    endMs: e.endMs,
    allDay: e.allDay,
  };
}

export function insertEventRow(
  db: ReturnType<typeof openDatabase>,
  e: CalendarEvent,
  hlc: number,
  upsert = false,
): void {
  const derived = derivedScheduleColumns(e);
  if (upsert) {
    // NOTE: INSERT ... ON CONFLICT DO UPDATE is NOT usable here — SQLite
    // evaluates table CHECK constraints during the INSERT phase, BEFORE the
    // conflict branch runs, so flipping all_day on an existing row (timed ->
    // all-day or the reverse) fails the CHECK no matter what values the
    // UPDATE would write. All-schedule-column UPDATEs are instead routed
    // through updateEventRowDerived / upsertEventRow.
    const exists = !!prep(db, "SELECT 1 FROM events WHERE event_id = ?").get(e.id);
    if (!exists) {
      insertNewEventRow(db, e, hlc, derived);
    } else {
      updateEventRowDerived(db, e.id, e, hlc, derived);
    }
    return;
  }
  insertNewEventRow(db, e, hlc, derived);
}

/** Schedule-derived columns exactly as the schema CHECK requires them. */
export function derivedScheduleColumns(e: CalendarEvent): {
  all_day: number;
  start_date: string | null;
  end_date: string | null;
  start_wall: string | null;
  end_wall: string | null;
  tz_id: string | null;
  utc_start_ms: number;
  utc_end_ms: number;
} {
  return {
    all_day: e.allDay ? 1 : 0,
    start_date: e.allDay ? localDateStr(e.startMs) : null,
    end_date: e.allDay ? inclusiveEndDateFromExclusiveMs(Math.max(e.endMs, e.startMs)) : null,
    start_wall: e.allDay ? null : localWallStr(e.startMs),
    end_wall: e.allDay ? null : localWallStr(e.endMs),
    tz_id: e.allDay ? null : timezoneId(),
    utc_start_ms: e.startMs,
    utc_end_ms: Math.max(e.endMs, e.startMs),
  };
}

function insertNewEventRow(
  db: ReturnType<typeof openDatabase>,
  e: CalendarEvent,
  hlc: number,
  d: ReturnType<typeof derivedScheduleColumns>,
): void {
  prep(db, `INSERT INTO events (event_id, calendar_id, title, description,
      all_day, start_date, end_date, start_wall, end_wall, tz_id,
      utc_start_ms, utc_end_ms, created_hlc, updated_hlc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    e.id,
    DEFAULT_CALENDAR_ID,
    e.title,
    e.description,
    d.all_day,
    d.start_date,
    d.end_date,
    d.start_wall,
    d.end_wall,
    d.tz_id,
    d.utc_start_ms,
    d.utc_end_ms,
    hlc,
    hlc,
  );
}

/**
 * Update ALL schedule-derived columns consistently. Because every column the
 * CHECK constraint inspects changes in one statement, allDay flips are safe.
 * Returns rows-affected so callers can detect "unknown event".
 */
export function updateEventRowDerived(
  db: ReturnType<typeof openDatabase>,
  eventId: string,
  e: CalendarEvent,
  hlc: number,
  d: ReturnType<typeof derivedScheduleColumns>,
): boolean {
  const info = db.prepare(`
    UPDATE events SET title = ?, description = ?, all_day = ?, start_date = ?,
      end_date = ?, start_wall = ?, end_wall = ?, tz_id = ?,
      utc_start_ms = ?, utc_end_ms = ?, updated_hlc = ?
    WHERE event_id = ?`).run(
    e.title,
    e.description,
    d.all_day,
    d.start_date,
    d.end_date,
    d.start_wall,
    d.end_wall,
    d.tz_id,
    d.utc_start_ms,
    d.utc_end_ms,
    hlc,
    eventId,
  );
  return info.changes > 0;
}

/** Insert-or-update with correct column derivation either way. */
export function upsertEventRow(
  db: ReturnType<typeof openDatabase>,
  e: CalendarEvent,
  hlc: number,
): void {
  const derived = derivedScheduleColumns(e);
  const updated = updateEventRowDerived(db, e.id, e, hlc, derived);
  if (!updated) {
    insertNewEventRow(db, e, hlc, derived);
  }
}

export function rowToEvent(r: EventRow): CalendarEvent {
  let startMs = r.utc_start_ms;
  let endMs = r.utc_end_ms;
  if (startMs == null || endMs == null) {
    // Legacy rows written by the pre-core shell store have no UTC columns;
    // reconstruct from wall/date fields in the local zone.
    if (r.all_day && r.start_date && r.end_date) {
      startMs = new Date(`${r.start_date}T00:00:00`).getTime();
      endMs = new Date(`${r.end_date}T23:59:59.999`).getTime();
    } else if (r.start_wall && r.end_wall && r.start_date) {
      startMs = new Date(`${r.start_date}T${r.start_wall}`).getTime();
      endMs = new Date(`${r.start_date}T${r.end_wall}`).getTime();
    } else {
      startMs = 0;
      endMs = 0;
    }
  }
  return {
    id: r.event_id,
    title: r.title,
    description: r.description,
    startMs: startMs!,
    endMs: endMs!,
    allDay: r.all_day !== 0,
  };
}

function byStart(a: CalendarEvent, b: CalendarEvent): number {
  return a.startMs - b.startMs || a.title.localeCompare(b.title);
}
