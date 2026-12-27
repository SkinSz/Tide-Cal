// Tide DC-23: iCalendar (.ics) import — CONTROLLED INGEST at the
// interoperability boundary (Spec §26 inverse). Architecture:
//
//   .ics bytes -> parseIcs() [pure] -> planImport() [pure] -> applyImportPlan()
//   (applier writes EXCLUSIVELY through EventCore — normal change records,
//   device-clock advances, validation; imported edits are indistinguishable
//   from ordinary local edits to sync peers)
//
// Contract (docs/contracts/DC-23_ics_import.md, owner-approved 2026-09-08):
//   §1.1  plan-then-apply atomicity: full plan parsed+validated before any
//         mutation; each applied entity is its own T1; a mid-apply failure
//         is reported and application continues; NO whole-file transaction.
//   §1.2  hostile-input posture: parser executes/fetches/touches nothing;
//         bounded parsing (§10.2 caps); accepted grammar = §3.1 subset only.
//   §3.1  accepted: VCALENDAR/VEVENT with DTSTART/DTEND (DATE + DATE-TIME,
//         TZID), SUMMARY, DESCRIPTION, UID, RRULE, RECURRENCE-ID,
//         STATUS:CANCELLED, SEQUENCE, DTSTAMP. Everything else (VTODO,
//         VJOURNAL, VFREEBUSY, VALARM, ATTENDEE, ORGANIZER, EXDATE, RDATE,
//         X- props, unknown props) is ignored WITH a report entry.
//   §3.2  CRLF + bare-LF + folding tolerance; non-calendar input = hard
//         error, no application at all.
//   §3.3  duplicate UID inside one file: first wins, rest skipped+reported.
//   §3.4  TZID known IANA -> tz_id+wall+UTC stored; unknown -> UTC fallback
//         (visible in report); embedded VTIMEZONE never authoritative (D3).
//   §3.5  all-day EXCLUSIVE DTEND -> Tide INCLUSIVE end_date (−1 day).
//   §4    identity resolution in the PLANNER: A match->UPDATE via normal
//         path (D1); B canonical evt-<uuid> absent -> CREATE with that id;
//         C foreign UID -> FRESH Tide id, foreign UID never persisted (D2);
//         D tombstone match -> SKIP+report (never resurrect).
//   §4.5  RRULE inside the DC-12 subset -> verbatim through createEvent's
//         recurrenceRule path; outside -> non-recurring single event +
//         visible "recurrence simplified" report entry; validator NEVER
//         weakened (D4).
//   §4.6  RECURRENCE-ID overrides via updateOccurrence; cancelled ->
//         cancelled: true; overrides of failed/skipped series -> skipped.
//   §4.7  ordering: bases before overrides regardless of file order.
//   §5    applier uses EventCore methods only, no raw SQL; report is the
//         truth surface (created/updated/skipped/failed with reasons).

//   Appendix A (2026-12-16, owner-approved; replaces what it names above):
//         A.2 foreign UID -> DERIVED Tide id (importEventId), resolved BEFORE
//         the live/deleted/absent decision; A.3 re-import: file wins for what
//         it carries, equal = no change record; A.4 VALARM -> reminder;
//         A.5 EXDATE; A.6 narrow rule simplification; A.7 Windows zones,
//         floating time, DURATION; A.8 LOCATION -> first line of the notes;
//         A.9 parser skips reach the report, grouped losses.

import { createHash } from "node:crypto";
import type { EventCore } from "../persistence/bridges/event_core.ts";
import { validateRRule, timezoneId, isReminderTime } from "../persistence/bridges/event_core.ts";
import { Hist, covers, hasLiveDelete } from "../persistence/conflict_state.ts";
import { expandOccurrences } from "../domain/recurrence_conflicts.ts";
import { LIMITS } from "../sync/record_limits.ts";
import { DEFAULT_ALL_DAY_REMINDER_TIME } from "../application/reminder_engine.ts";
import { isIANAZoneGuard } from "./ics_shared.ts";
import { WINDOWS_ZONES } from "./windows_zones.ts";

// ---------------------------------------------------------------------------
// Pure data model
// ---------------------------------------------------------------------------

/** A.9.2: what could not be taken over, by kind. */
export type LossKind =
  | "reminder" | "repeat" | "removed-date" | "timezone" | "place"
  | "attendees" | "attachments" | "links" | "categories" | "hour-off" | "changed-date" | "damaged" | "repeat-kept" | "kept-date" | "extra-date" | "first-date" | "other";
const LOSS_KINDS: readonly LossKind[] = [
  "reminder", "repeat", "removed-date", "timezone", "hour-off", "changed-date", "place", "attendees", "attachments", "links", "categories", "damaged", "repeat-kept", "kept-date", "extra-date", "first-date", "other",
];
const MAX_LOSS_TITLES = 20;

/** A date or date-time of EXDATE / RECURRENCE-ID: the written date, plus the instant when it has a time. */
export interface IcsMoment {
  /** "YYYY-MM-DD" exactly as written (the day of a DATE value). */
  date: string;
  /** UTC epoch ms; null for the DATE form and for a time without a zone. */
  utcMs: number | null;
  /** A time without a zone and without Z, "YYYYMMDDTHHMMSS": read in the zone of its series' DTSTART at plan time (A.5). */
  floating?: string;
}

/** One VALARM (A.4): the trigger as read; both null = unreadable. */
export interface ParsedAlarm {
  action: string;
  related: "START" | "END";
  /** Signed seconds from the related point (negative = before). */
  offsetSec: number | null;
  /** An absolute (UTC) trigger. */
  absoluteMs: number | null;
}

/** §3.1: exactly the VEVENT properties DC-23 accepts; all else ignored. */
export interface ParsedEvent {
  uid: string;
  summary: string;
  description: string;
  allDay: boolean;
  /** All-day: DATE "YYYY-MM-DD" strings. */
  startDate: string | null;
  /** All-day: Tide-INCLUSIVE end date (converted from EXCLUSIVE DTEND). */
  endDate: string | null;
  /** Timed: UTC epoch ms. */
  utcStartMs: number | null;
  utcEndMs: number | null;
  /** Timed: IANA zone the file named (known or mapped Windows name); null = floating or unknown. */
  tzId: string | null;
  /** Wall times "HH:MM(:SS)" for the timed form. */
  startWall: string | null;
  endWall: string | null;
  rrule: string | null;
  recurrenceId: string | null;
  cancelled: boolean;
  /** §3.3: true for duplicate-UID VEVENTs (first-wins; planner skips). */
  duplicate?: boolean;
  /** The zone DTSTART was read in ("UTC" for a Z time; this device's zone when it names none). Timed only. */
  startZone?: string;
  /** A.8 */
  location?: string;
  /** A.5 */
  exdates?: IcsMoment[];
  recurrenceMoment?: IcsMoment | null;
  /** A.4 */
  alarms?: ParsedAlarm[];
  /** A.4.7: the raw X-TIDE-REMINDER-OFF value. */
  reminderOff?: string | null;
}

export interface ParseResult {
  events: ParsedEvent[];
  /** §3.2/§3.1: every ignored/malformed thing, visible. */
  skipped: Array<{ kind: string; detail: string; lossKind?: LossKind; uid?: string; title?: string }>;
}

/** A.9.2: one thing that could not be taken over; counted once per appointment and kind. */
export interface PlanLoss { kind: LossKind; uid: string; title: string }

export interface ImportPlan {
  /** Order matters: bases first, then overrides (§4.7). */
  actions: ImportAction[];
  losses?: PlanLoss[];
}

export type ImportAction =
  | { kind: "create_event"; uid: string; eventId: string; allDay: boolean; title: string; description: string; startMs: number; endMs: number; rrule: string | null }
  | { kind: "update_event"; uid: string; eventId: string; title: string; description: string; startMs: number; endMs: number; allDay: boolean }
  | { kind: "create_series_base"; uid: string; eventId: string; allDay: boolean; title: string; description: string; startMs: number; endMs: number; rrule: string }
  | { kind: "update_series_base"; uid: string; eventId: string; title: string; description: string; startMs: number; endMs: number; allDay: boolean; rrule: string }
  /** A.3.4: a single appointment in Tide whose file copy repeats. */
  | { kind: "make_series"; uid: string; eventId: string; rrule: string }
  | { kind: "override"; uid: string; seriesId: string | null; eventId: string; recurrenceId: string; cancelled: boolean; title: string | null; startWall: string | null; endWall: string | null; uncancel?: boolean }
  | { kind: "reminder"; uid: string; eventId: string; allDay: boolean; enabled: boolean; minutesBefore: number; atTime: string | null }
  | { kind: "skip"; uid: string; reason: string; title?: string };

export interface ImportReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  skipped: Array<{ uid: string; reason: string; title?: string }>;
  failed: Array<{ uid: string; reason: string; title?: string }>;
  /** §3.1/§12: every ignored component/property, every lossy decision. */
  notices: string[];
  /** Reminders written in this run. */
  reminders: number;
  losses: Array<{ kind: LossKind; count: number; titles: string[] }>;
}

/** A.9.2: group losses by kind; count = appointments (a uid once per kind), titles capped at 20. */
export function groupLosses(losses: readonly PlanLoss[]): ImportReport["losses"] {
  const out: ImportReport["losses"] = [];
  for (const kind of LOSS_KINDS) {
    const seen = new Set<string>();
    const titles: string[] = [];
    let n = 0;
    for (const l of losses) {
      if (l.kind !== kind) continue;
      const key = l.uid === "" ? `#${n}` : l.uid; // no uid (a broken VEVENT) cannot be matched: each counts
      if (seen.has(key)) continue;
      seen.add(key);
      n++;
      if (l.title !== "" && titles.length < MAX_LOSS_TITLES && !titles.includes(l.title)) titles.push(l.title);
    }
    if (n > 0) out.push({ kind, count: n, titles });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bounded parsing helpers (§1.2/§10.2)
// ---------------------------------------------------------------------------

/** §10.2 resource bounds: hostile input cannot blow up the parser. */
const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_LINES = 200_000;
const MAX_EVENTS = 50_000;
/** Per VEVENT (A.10 M13). */
const MAX_ALARMS = 20;
const MAX_EXDATES = 2_000;

function failHard(reason: string): never {
  throw new Error(`ics import: ${reason}`);
}

type Prop = { name: string; params: string; value: string };

// ---------------------------------------------------------------------------
// parseIcs — pure, bounded, tolerant (§3.1–§3.5, §10)
// ---------------------------------------------------------------------------

export function parseIcs(text: string): ParseResult {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_FILE_BYTES) failHard(`input too large (${bytes} bytes > ${MAX_FILE_BYTES})`);
  const lines0 = text.split(/\r?\n/);
  if (lines0.length > MAX_LINES) failHard(`too many lines (${lines0.length} > ${MAX_LINES})`);

  const skipped: ParseResult["skipped"] = [];
  if (!/\bBEGIN:VCALENDAR\b/.test(text)) {
    failHard("input is not a VCALENDAR (no BEGIN:VCALENDAR found) — nothing imported");
  }
  if (!/\bBEGIN:VEVENT\b/.test(text)) {
    failHard("VCALENDAR contains no VEVENT components — nothing imported");
  }

  // §10: unfold first (continuation = single leading space/tab).
  const lines: string[] = [];
  for (const raw of lines0) {
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += raw.slice(1);
    } else {
      lines.push(raw);
    }
  }

  // Walk components; only VEVENTs inside the (first) VCALENDAR are read.
  const events: ParsedEvent[] = [];
  let inVtimezone = false;
  // A VALARM is nested in its VEVENT: its properties go to `alarm`, never to the appointment (A.4.1).
  let current: { props: Prop[]; alarms: Prop[][]; alarmsDropped: number } | null = null;
  let alarm: Prop[] | null = null;
  let inForeignComponent = false;
  let foreignName = "";
  let damaged = false;

  for (const line of lines) {
    if (line === "BEGIN:VTIMEZONE") { inVtimezone = true; continue; } // §3.4 D3: advisory only, not parsed
    if (line === "END:VTIMEZONE") { inVtimezone = false; continue; }
    if (inVtimezone && line === "BEGIN:VEVENT") { inVtimezone = false; damaged = true; } // a time zone block that was never closed
    if (inVtimezone) continue;

    if (line.startsWith("BEGIN:")) {
      const comp = line.slice(6).trim().toUpperCase();
      if (comp === "VALARM" && current !== null && !inForeignComponent) {
        alarm = [];
      } else if (comp === "VEVENT" && current === null && !inForeignComponent) {
        if (events.length >= MAX_EVENTS) failHard(`too many VEVENTs (> ${MAX_EVENTS})`);
        current = { props: [], alarms: [], alarmsDropped: 0 };
      } else if (comp === "VEVENT" && (current !== null || inForeignComponent)) {
        skipped.push({ kind: "VEVENT", detail: "nested or misplaced VEVENT ignored" });
        if (current !== null) damaged = true; // an appointment that was never closed
      } else if (comp !== "VCALENDAR") {
        // §3.1: unsupported component (VTODO, VJOURNAL, VFREEBUSY…)
        inForeignComponent = true;
        foreignName = comp;
      }
      continue;
    }
    if (line.startsWith("END:")) {
      const comp = line.slice(4).trim().toUpperCase();
      if (comp === "VALARM" && alarm !== null && current !== null) {
        if (current.alarms.length < MAX_ALARMS) current.alarms.push(alarm);
        else current.alarmsDropped++;
        alarm = null;
      } else if (comp === "VEVENT" && current !== null) {
        const ev = buildParsedEvent(current.props, current.alarms, current.alarmsDropped, skipped);
        if (ev) events.push(ev);
        current = null;
        alarm = null; // an unterminated VALARM ends with its VEVENT
      } else if (inForeignComponent && comp === foreignName) {
        inForeignComponent = false;
      }
      continue;
    }

    // Property line inside whatever component is open.
    const colon = propertyColon(line);
    if (colon < 0) {
      if (line.trim().length > 0) skipped.push({ kind: "line", detail: `unparseable line ignored: ${line.slice(0, 60)}`, lossKind: "other" });
      continue;
    }
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const semi = left.indexOf(";");
    const name = (semi >= 0 ? left.slice(0, semi) : left).trim().toUpperCase();
    const params = semi >= 0 ? left.slice(semi + 1) : "";
    if (inForeignComponent) {
      if (current === null) skipped.push({ kind: foreignName || "component", detail: `${name} inside unsupported component ignored` });
      continue;
    }
    if (current === null) {
      if (name !== "VERSION" && name !== "PRODID" && name !== "CALSCALE") {
        skipped.push({ kind: "property", detail: `${name} outside a component ignored` });
      }
      continue;
    }
    (alarm ?? current.props).push({ name, params, value });
  }

  // A.9.4: the file ends inside an appointment or a time zone block.
  if (current !== null || inVtimezone) damaged = true;
  if (damaged) skipped.push({ kind: "file", detail: "the file is damaged: an appointment or time zone block is not closed", lossKind: "damaged" });

  // §3.3: duplicate UIDs in one file — first wins, rest skipped+reported.
  // IMPORTANT: RECURRENCE-ID override VEVENTs legitimately SHARE their
  // base's UID (RFC 5545) — dedupe applies only to non-override VEVENTs.
  const seen = new Set<string>();
  const deduped: ParsedEvent[] = [];
  for (const e of events) {
    if (e.recurrenceId === null) {
      if (seen.has(e.uid)) {
        deduped.push({ ...e, duplicate: true }); // planner skips + reports
        continue;
      }
      seen.add(e.uid);
    }
    deduped.push(e);
  }
  return { events: deduped, skipped };
}

/** Find the property-value colon (first colon outside a quoted param). */
function propertyColon(line: string): number {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) return i;
  }
  return -1;
}

/** A.9.1: housekeeping without appointment content is a notice only; every other ignored property is a loss. */
const HOUSEKEEPING = new Set(["CREATED", "LAST-MODIFIED", "TRANSP", "CLASS", "PRIORITY"]);
const IGNORED_LOSS: Readonly<Record<string, LossKind>> = {
  ATTENDEE: "attendees", ORGANIZER: "attendees", ATTACH: "attachments", URL: "links", RDATE: "extra-date", CATEGORIES: "categories",
};
const lossKindOf = (name: string): LossKind | undefined =>
  HOUSEKEEPING.has(name) || name.startsWith("X-") ? undefined : (IGNORED_LOSS[name] ?? "other");

/** RFC 5545 duration -> signed seconds; null when malformed. Digits are bounded so nothing overflows. */
export function parseDuration(v: string): number | null {
  const m = /^([+-])?P(?:(\d{1,6})W)?(?:(\d{1,6})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,6})S)?)?$/i.exec(v.trim());
  if (!m || v.trim().replace(/^[+-]?P/i, "").replace(/^T/i, "") === "") return null;
  const n = (x: string | undefined) => (x ? Number(x) : 0);
  const sec = n(m[2]) * 604800 + n(m[3]) * 86400 + n(m[4]) * 3600 + n(m[5]) * 60 + n(m[6]);
  return m[1] === "-" ? -sec : sec;
}

/** The zone of a TZID value: IANA name, Windows name (A.7.1), or null when unknown. */
export function zoneFromTzid(name: string): string | null {
  if (isIANAZoneGuard(name)) return name;
  const w = Object.hasOwn(WINDOWS_ZONES, name) ? WINDOWS_ZONES[name] : undefined;
  if (typeof w === "string" && isIANAZoneGuard(w)) return w;
  // A prefix such as "/mozilla.org/20050126_1/Europe/Berlin": the IANA name is the tail.
  if (name.startsWith("/")) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length - 1; i++) {
      const tail = parts.slice(i).join("/");
      if (isIANAZoneGuard(tail)) return tail;
    }
  }
  return null;
}

function tzidParam(params: string): string | null {
  const m = /TZID=("[^"]+"|[^;:]+)/i.exec(params);
  return m ? m[1]!.replace(/"/g, "").trim() : null;
}

/** Build one ParsedEvent from a VEVENT's property list (§3.1 subset) and its VALARMs. */
function buildParsedEvent(
  props: Prop[],
  alarmProps: Prop[][],
  alarmsDropped: number,
  skipped: ParseResult["skipped"],
): ParsedEvent | null {
  let uid = "";
  let summary = "";
  let description = "";
  let location = "";
  let dtstart: { value: string; params: string } | null = null;
  let dtend: { value: string; params: string } | null = null;
  let durationSec: number | null = null;
  let rrule: string | null = null;
  let recurrenceId: string | null = null;
  let recurrenceMoment: IcsMoment | null = null;
  let cancelled = false;
  let reminderOff: string | null = null;
  const exdates: IcsMoment[] = [];
  let exdatesDropped = 0;
  // Everything ignored in this VEVENT; titled and pushed once the summary is known.
  const notes: Array<{ kind: string; detail: string; lossKind?: LossKind }> = [];
  const noted = new Set<string>();
  const note = (kind: string, detail: string, lossKind?: LossKind) => {
    if (!noted.has(detail)) { noted.add(detail); notes.push({ kind, detail, lossKind }); }
  };
  const flush = () => {
    for (const n of notes) skipped.push({ ...n, uid, title: summary });
  };
  /** A.7: no TZID = this device's own time (floating); unknown TZID = UTC, reported. */
  const zoneOf = (params: string): string => {
    const t = tzidParam(params);
    if (t === null) return timezoneId();
    const z = zoneFromTzid(t);
    if (z !== null) return z;
    note("timezone", `TZID "${t}" unknown — falling back to UTC`, "timezone");
    return "UTC";
  };
  const moment = (value: string, params: string): IcsMoment | null => {
    const v = value.trim();
    if (/VALUE=DATE(?!-)/i.test(params) || /^\d{8}$/.test(v)) {
      const date = dateFromIcs(v);
      return date ? { date, utcMs: null } : null;
    }
    // Without Z and TZID the zone is the series' DTSTART's, known only at plan time (DTSTART may even come later).
    if (!/Z$/i.test(v) && tzidParam(params) === null) {
      const naive = parseDateTime(v, "UTC");
      return naive === null ? null : { date: dateFromIcs(v)!, utcMs: null, floating: v };
    }
    const ms = parseDateTime(v, zoneOf(params));
    return ms === null ? null : { date: dateFromIcs(v)!, utcMs: ms };
  };

  for (const p of props) {
    switch (p.name) {
      case "UID": uid = p.value.trim(); break;
      case "SUMMARY": summary = unescapeText(p.value); break;
      case "DESCRIPTION": description = unescapeText(p.value); break;
      case "LOCATION": location = unescapeText(p.value).trim().replace(/\s*\r?\n\s*/g, ", "); break; // A.8: always one line
      case "DTSTART": dtstart = { value: p.value, params: p.params }; break;
      case "DTEND": dtend = { value: p.value, params: p.params }; break;
      case "DURATION": durationSec = parseDuration(p.value); break;
      case "RRULE": rrule = p.value.trim(); break;
      case "RECURRENCE-ID":
        recurrenceId = p.value.trim();
        if (/RANGE=THISANDFUTURE/i.test(p.params)) note("property", "RECURRENCE-ID RANGE=THISANDFUTURE not supported — treated as one date", "other");
        recurrenceMoment = moment(p.value, p.params);
        break;
      case "EXDATE": {
        const room = MAX_EXDATES - exdates.length;
        const parts = p.value.split(",", room + 1); // bounded: a hostile line cannot allocate more
        for (const part of parts.slice(0, room)) {
          const m = part.trim() === "" ? null : moment(part, p.params);
          if (m) exdates.push(m);
          else note("property", "EXDATE value unreadable — ignored", "removed-date");
        }
        if (parts.length > room) exdatesDropped++;
        break;
      }
      case "X-TIDE-REMINDER-OFF": reminderOff = p.value.trim(); break;
      case "STATUS":
        if (p.value.trim().toUpperCase() === "CANCELLED") cancelled = true;
        else note("property", "STATUS not supported — ignored");
        break;
      case "SEQUENCE":
      case "DTSTAMP":
        break; // accepted, unused (§3.1)
      default:
        note("property", `${p.name} not supported — ignored`, lossKindOf(p.name));
    }
  }
  if (exdatesDropped > 0) note("property", `more than ${MAX_EXDATES} EXDATE values — the rest ignored`, "removed-date");
  if (alarmsDropped > 0) note("VALARM", `more than ${MAX_ALARMS} alarms — the rest ignored`, "reminder");

  const alarms: ParsedAlarm[] = alarmProps.map((ps) => {
    const a: ParsedAlarm = { action: "", related: "START", offsetSec: null, absoluteMs: null };
    let trigger: Prop | null = null;
    for (const p of ps) {
      if (p.name === "ACTION" && a.action === "") a.action = p.value.trim().toUpperCase();
      else if (p.name === "TRIGGER" && trigger === null) trigger = p;
    }
    if (trigger !== null) {
      if (/RELATED=END/i.test(trigger.params)) a.related = "END";
      if (/VALUE=DATE-TIME/i.test(trigger.params)) {
        const v = trigger.value.trim();
        a.absoluteMs = v.endsWith("Z") ? parseDateTime(v, "UTC") : null; // an absolute trigger is UTC by RFC 5545
      } else {
        a.offsetSec = parseDuration(trigger.value);
      }
    }
    return a;
  });

  if (!uid) {
    note("VEVENT", "VEVENT without UID ignored", "other");
    flush();
    return null;
  }
  if (!dtstart) {
    note("VEVENT", `VEVENT without DTSTART ignored`, "other");
    flush();
    return null;
  }

  // DTSTART/DTEND resolution (§3.4/§3.5).
  const allDay = (dtstart.params.match(/VALUE=DATE(?!-)/i) !== null) || /^\d{8}$/.test(dtstart.value.trim());
  let startDate: string | null = null;
  let endDate: string | null = null;
  let utcStartMs: number | null = null;
  let utcEndMs: number | null = null;
  let tzId: string | null = null;
  let startWall: string | null = null;
  let endWall: string | null = null;
  let startZone: string | undefined;

  if (allDay) {
    startDate = dateFromIcs(dtstart.value);
    if (!startDate) {
      note("VEVENT", "VEVENT has a malformed all-day start — ignored", "other");
      flush();
      return null;
    }
    // §3.5: EXCLUSIVE DTEND -> Tide INCLUSIVE end_date (−1 day). A.7.3: DURATION when DTEND is absent.
    if (dtend) endDate = inclusiveEndFromExclusive(dateFromIcs(dtend.value));
    else if (durationSec !== null && durationSec >= 86400) endDate = inclusiveEndFromExclusive(addDays(startDate, Math.floor(durationSec / 86400)));
    else endDate = startDate;
    // A.9.5: an end equal to (or before) the start, or an unreadable one, is one day.
    if (!endDate || endDate < startDate) endDate = startDate;
  } else {
    startZone = zoneOf(dtstart.params);
    const tzParam = tzidParam(dtstart.params);
    tzId = tzParam !== null ? zoneFromTzid(tzParam) : null;
    const s = parseDateTime(dtstart.value, startZone);
    if (s === null) {
      note("VEVENT", "VEVENT has a malformed start — ignored", "other");
      flush();
      return null;
    }
    const e = dtend ? parseDateTime(dtend.value, tzidParam(dtend.params) !== null ? zoneOf(dtend.params) : startZone) : null;
    startZone = /Z$/i.test(dtstart.value.trim()) ? "UTC" : startZone;
    utcStartMs = s;
    utcEndMs = e ?? (dtend === null && durationSec !== null && durationSec >= 0 ? s + durationSec * 1000 : s);
    if (tzId) {
      // Wall times for the Tide timed representation (local date basis is
      // derived at plan time from the UTC instants, mirroring DC-18).
      startWall = wallFromUtc(utcStartMs, tzId);
      endWall = wallFromUtc(utcEndMs, tzId);
    }
  }
  flush();

  return {
    uid,
    summary,
    description,
    allDay,
    startDate,
    endDate,
    utcStartMs,
    utcEndMs,
    tzId,
    startWall,
    endWall,
    startZone,
    rrule,
    recurrenceId,
    cancelled,
    location,
    exdates,
    recurrenceMoment,
    alarms,
    reminderOff,
  };
}

/** "YYYYMMDD" or "YYYY-MM-DD" -> "YYYY-MM-DD"; null on malformed. */
function dateFromIcs(v: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(v.trim().replace(/-/g, ""));
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** "YYYY-MM-DD" plus whole days. */
function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + n));
  const p = (x: number) => String(x).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

/** Whole days from one "YYYY-MM-DD" to another. */
function daysBetween(a: string, b: string): number {
  return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
}

/** "YYYY-MM-DDTHH:MM" plus minutes, as plain wall-clock arithmetic. */
function addMinutes(wall: string, min: number): string {
  return new Date(Date.parse(`${wall}:00Z`) + min * 60_000).toISOString().slice(0, 16);
}

/** §3.5: EXCLUSIVE end DATE -> Tide INCLUSIVE end DATE (subtract a day). */
function inclusiveEndFromExclusive(excl: string | null): string {
  return excl ? addDays(excl, -1) : "";
}

/**
 * Parse a DATE-TIME value in the given zone ("Z" values are UTC whatever the zone).
 * Floating times are passed this device's zone by the caller (A.7.2).
 */
function parseDateTime(v: string, zone: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v.trim());
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S, Z] = m;
  const utcMs = Date.UTC(+Y!, +Mo! - 1, +D!, +H!, +Mi!, S ? +S : 0);
  if (!Number.isFinite(utcMs)) return null;
  if (Z) return utcMs;
  // naive-UTC guess then offset-correct (same math as DC-18).
  return zonedEpoch(utcMs, zone);
}

/** Offset-correct a naive-UTC parse against a known IANA zone. */
function zonedEpoch(naiveUtcMs: number, tz: string): number {
  const off1 = tzOffsetMs(naiveUtcMs, tz);
  const corrected = naiveUtcMs - off1;
  const off2 = tzOffsetMs(corrected, tz);
  return off1 === off2 ? corrected : naiveUtcMs - off2;
}

const offsetFormats = new Map<string, Intl.DateTimeFormat>(); // building a formatter costs about 50 microseconds
function tzOffsetMs(utcMs: number, tz: string): number {
  try {
    const t = Math.floor(utcMs / 1000) * 1000;
    let f = offsetFormats.get(tz);
    if (f === undefined) {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hour12: false,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
      offsetFormats.set(tz, f);
    }
    const parts = f.formatToParts(new Date(t));
    const get = (type: string) => Number(parts.find((x) => x.type === type)?.value);
    return Date.UTC(get("year")!, get("month")! - 1, get("day")!, get("hour")! % 24, get("minute")!, get("second")!) - t;
  } catch {
    return NaN;
  }
}

/** Local wall "HH:MM:SS" of a UTC instant in the zone (for Tide columns). */
function wallFromUtc(utcMs: number, tz: string): string {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "00";
  return `${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}:${get("second")}`;
}

/** Local date (YYYY-MM-DD) of a UTC instant in the zone. */
function localDateOf(utcMs: number, tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(utcMs));
    const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return new Date(utcMs).toISOString().slice(0, 10);
  }
}

/** The canonical recurrence key "YYYYMMDDTHHMMSS" (DC-12 2.3) of an instant, as the wall clock of `zone`. */
function wallKey(utcMs: number, zone: string): string {
  return localDateOf(utcMs, zone).replace(/-/g, "") + "T" + wallFromUtc(utcMs, zone).replace(/:/g, "");
}

/**
 * Inverse of DC-18 escapeText (§T5): single-pass scan so an ESCAPED
 * backslash followed by a special char decodes correctly (blind-review
 * minor: sequential replace mis-decoded `\\n` as backslash+newline).
 */
function unescapeText(v: string): string {
  let out = "";
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === "\\" && i + 1 < v.length) {
      const n = v[++i]!;
      if (n === "n" || n === "N") out += "\n";
      else out += n; // ; , \ and unknown escapes: pass the char through
    } else {
      out += c;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// planImport — pure; resolves identity A/B/D on the DERIVED id (A.2), rules (A.6), reminders (A.4)
// ---------------------------------------------------------------------------

/** Canonical Tide event_id shape: evt-<uuid> (DC-07). */
const TIDE_ID_RE = /^evt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A.2.1: the Tide id of a file UID. A canonical Tide id is kept; any other UID gives a UUID-shaped id
 * (version 8, RFC 9562 variant) from SHA-256("tide-ics-v1|" + UID), so every device derives the same one.
 */
export function importEventId(uid: string): string {
  if (TIDE_ID_RE.test(uid)) return uid;
  const b = createHash("sha256").update(`tide-ics-v1|${uid.trim()}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `evt-${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A.4.8: the member id of a reminder the importer creates (same on every device). */
export function importReminderMemberId(eventId: string): string {
  return "rem-ics-" + createHash("sha256").update(`tide-ics-rem-v1|${eventId}`).digest("hex").slice(0, 32);
}

export interface ExistingIndex {
  /** live event ids */
  liveIds: ReadonlySet<string>;
  /** tombstoned event/series entity ids (never resurrect) */
  tombstonedIds: ReadonlySet<string>;
  /** base_event_id -> series_id (live series) */
  seriesByBase: ReadonlyMap<string, string>;
  /** event_id -> stored tz_id of a timed event (the zone EventCore wrote, for keys and override walls) */
  tzByBase: ReadonlyMap<string, string>;
  /** event_id -> stored times of a timed appointment: tells whether an import rewrites its row (and so its zone to the device's). */
  scheduleByEvent?: ReadonlyMap<string, { startMs: number; endMs: number }>;
  /** event_id -> the stored appointment and, for a series base, its rule and changed / removed dates (A.5). */
  stored?: ReadonlyMap<string, StoredEvent>;
  /** A.2.7: appointments whose "deleted or kept" question is still open (a delete and a change nobody has seen the other of). */
  undecidedIds?: ReadonlySet<string>;
}

/** A changed or removed date as Tide holds it; walls are "YYYY-MM-DDTHH:MM" (or a time alone, from older imports). */
export interface StoredOv { cancelled: boolean; title: string | null; startWall: string | null; endWall: string | null }
export interface StoredEvent {
  title: string; description: string; startMs: number; endMs: number; allDay: boolean;
  rule: string | null; overrides: ReadonlyMap<string, StoredOv>;
}

const DAY_NAMES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

/** A.6: every BYDAY day lies in the same week, seen from the start, whether weeks begin on `wkst` or on Monday. */
function sameWeeks(wkst: string, byday: string | undefined, startDate: string): boolean {
  const w = DAY_NAMES.indexOf(wkst);
  if (w < 0) return false;
  const start = (new Date(`${startDate}T00:00:00Z`).getUTCDay() + 6) % 7;
  const days = byday === undefined ? [start] : byday.split(",").map((d) => DAY_NAMES.indexOf(d.trim().toUpperCase()));
  const pos = (d: number) => (d - w + 7) % 7;
  return days.every((d) => d >= 0 && (pos(d) < pos(start)) === (d < start));
}

/** A.6: remove a rule part ONLY when the rule selects exactly the same dates without it. */
export function simplifyRule(rule: string, startDate: string): string {
  const parts = rule.split(";").map((p) => p.trim()).filter((p) => p !== "").map((raw) => {
    const i = raw.indexOf("=");
    return { raw, k: i < 0 ? "" : raw.slice(0, i).toUpperCase(), v: i < 0 ? "" : raw.slice(i + 1).trim() };
  });
  if (parts.some((p) => p.k === "")) return rule; // the validator names the broken part
  const get = (k: string) => parts.find((p) => p.k === k)?.v;
  const freq = get("FREQ")?.toUpperCase();
  const interval = get("INTERVAL");
  const day = Number(startDate.slice(8, 10));
  const month = Number(startDate.slice(5, 7));
  const drop = new Set<string>();
  const wkst = get("WKST");
  if (wkst !== undefined && (wkst.toUpperCase() === "MO" || interval === undefined || Number(interval) === 1 || freq !== "WEEKLY" || sameWeeks(wkst.toUpperCase(), get("BYDAY"), startDate))) drop.add("WKST");
  if (get("BYDAY") === undefined) {
    const md = get("BYMONTHDAY");
    const mo = get("BYMONTH");
    const mdOk = md !== undefined && /^\d+$/.test(md) && Number(md) === day;
    const moOk = mo !== undefined && /^\d+$/.test(mo) && Number(mo) === month;
    if (freq === "MONTHLY" && mdOk) drop.add("BYMONTHDAY");
    if (freq === "YEARLY" && moOk && (md === undefined || mdOk)) {
      drop.add("BYMONTH");
      if (mdOk) drop.add("BYMONTHDAY");
    }
  }
  return drop.size === 0 ? rule : parts.filter((p) => !drop.has(p.k)).map((p) => p.raw).join(";");
}

/** A.3.3: two rules are equal when they select the same dates as far as the text shows; UNTIL as a date or as the UTC instant Tide exports for it. */
export function rulesEqual(a: string, b: string, zone: string | null): boolean {
  const norm = (r: string) =>
    r.split(";").map((p) => {
      const i = p.indexOf("=");
      const k = (i < 0 ? p : p.slice(0, i)).trim().toUpperCase();
      let v = i < 0 ? "" : p.slice(i + 1).trim().toUpperCase();
      const m = k === "UNTIL" ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v) : null;
      if (m) v = localDateOf(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!), zone ?? "UTC").replace(/-/g, "");
      return `${k}=${v}`;
    }).sort().join(";");
  return norm(a) === norm(b);
}

interface Rem { enabled: boolean; minutesBefore: number; atTime: string | null }
const MAX_BEFORE_SEC = 366 * 86400;

/** A.4: the reminder a VEVENT carries (closest to the start wins), or null. `lose` reports what is not taken over. */
function pickReminder(e: ParsedEvent, repeats: boolean, spanSec: number, lose: () => void): Rem | null {
  const secs: number[] = [];
  for (const a of e.alarms ?? []) {
    if (a.action === "NONE") continue; // A.4.1: no report line
    if (a.action !== "DISPLAY" && a.action !== "AUDIO") { lose(); continue; }
    let sec: number | null = null; // seconds before the start
    if (a.offsetSec !== null) {
      if (a.related === "START") sec = -a.offsetSec;
      else if (!repeats) sec = -a.offsetSec - spanSec; // END-related: only for a single appointment (A.4.2)
    } else if (a.absoluteMs !== null && !repeats && !e.allDay) {
      sec = (e.utcStartMs! - a.absoluteMs) / 1000;
    }
    // A.4.2-A.4.4: timed 0..366 days; whole-day: the day before only (more than 0, at most 24 h).
    if (sec === null || !(sec >= 0) || sec > MAX_BEFORE_SEC || (e.allDay && (sec <= 0 || sec > 86400))) { lose(); continue; }
    secs.push(sec);
  }
  if (secs.length > 0) {
    secs.sort((x, y) => x - y);
    for (let i = 1; i < secs.length; i++) lose(); // A.4.5: the others are named
    const sec = secs[0]!;
    if (e.allDay) {
      const m = Math.floor((86400 - sec) / 60); // rounds to the earlier minute
      const p = (n: number) => String(n).padStart(2, "0");
      return { enabled: true, minutesBefore: 0, atTime: `${p(Math.floor(m / 60))}:${p(m % 60)}` };
    }
    return { enabled: true, minutesBefore: Math.ceil(sec / 60) || 0, atTime: null }; // rounds to the earlier minute
  }
  const off = e.reminderOff;
  if (off === null || off === undefined) return null;
  if (e.allDay) {
    if (isReminderTime(off)) return { enabled: false, minutesBefore: 0, atTime: off };
  } else if (/^\d{1,7}$/.test(off) && Number(off) <= MAX_BEFORE_SEC / 60) {
    return { enabled: false, minutesBefore: Number(off), atTime: null };
  }
  lose();
  return null;
}

interface SeriesInfo {
  seriesId: string | null;
  eventId: string;
  allDay: boolean;
  /** The zone EventCore stores the series in (null = whole day). */
  zone: string | null;
  /** The zone of the series' DTSTART in the file: what a time without a zone means (A.5). */
  fileZone: string;
  /** "YYYY-MM-DDTHH:MM:SS" of the first date in that zone, when the file's base is known. */
  startWall?: string;
  durMs?: number;
  title?: string;
  rule?: string;
  rem: Rem | null | undefined;
  /** Notes of the series' appointment, and its length in days (whole-day). */
  description?: string;
  lenDays?: number;
  /** The changed and removed dates as they will stand (stored, then planned); keyed by recurrence id. */
  ov: Map<string, StoredOv>;
  /** The dates of the series up to `hi` (a day "YYYYMMDD"), expanded once and grown by doubling. */
  occ?: { hi: string; set: Set<string> } | null;
  /** A.7.5: the series was translated from another zone; EXDATE / RECURRENCE-ID are matched in the file's zone. */
  shift?: SeriesShift;
  /** Time of day "HHMMSS" of the series' start in the FILE's zone (a DATE-form value takes it). */
  fileTime?: string;
}

/** The recurrence key (DC-12 2.3) of an EXDATE / RECURRENCE-ID value in the zone the series is stored in; null when it cannot be known. */
function keyOf(m: IcsMoment, info: SeriesInfo): string | null {
  const day = m.date.replace(/-/g, "");
  if (info.allDay) return `${day}T000000`;
  if (info.zone === null) return null;
  const utc = m.floating !== undefined ? parseDateTime(m.floating, info.fileZone) : m.utcMs;
  if (info.shift) {
    // A.7.5 b: match the date in the file's zone, write the key of the SAME date of the series in Tide.
    const fileKey = utc !== null ? wallKey(utc, info.fileZone) : info.fileTime ? `${day}T${info.fileTime}` : null;
    if (fileKey === null || fileKey.slice(9) !== info.fileTime || !info.startWall) return null;
    return `${addDays(`${fileKey.slice(0, 4)}-${fileKey.slice(4, 6)}-${fileKey.slice(6, 8)}`, info.shift.delta).replace(/-/g, "")}T${info.startWall.slice(11, 19).replace(/:/g, "")}`;
  }
  if (utc !== null) return wallKey(utc, info.zone);
  return info.startWall ? `${day}T${info.startWall.slice(11, 19).replace(/:/g, "")}` : null; // DATE form: the series' own time of day
}

/**
 * Is `rid` a date of the series? true / false; null = cannot be checked (no rule known).
 * Expands only as far as the date asked for (doubling when a later one comes), and charges the work to the import's
 * budget; when that is used up the date counts as not checkable-and-not-written (the caller reports it).
 */
function isDate(info: SeriesInfo, rid: string, budget: { left: number; hit: boolean }): boolean | null {
  if (!info.rule || !info.startWall) return null;
  const need = rid.slice(0, 8);
  if (info.occ === undefined || info.occ === null || need > info.occ.hi) {
    if (budget.left <= 0) { budget.hit = true; return false; }
    const start = info.startWall.slice(0, 10);
    const days = (d: string) => Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`) / 86_400_000;
    const span = Math.max(days(need) - days(start.replace(/-/g, "")), 0);
    const prev = info.occ ? days(info.occ.hi) - days(start.replace(/-/g, "")) : 0;
    const hi = addDays(start, Math.min(Math.max(span, prev * 2), 3_000_000)).replace(/-/g, "");
    const stats = { generated: 0 };
    try {
      info.occ = { hi, set: new Set(expandOccurrences(
        { series_id: "", base_start_wall: info.startWall, tz_id: info.zone ?? "", recurrence_rule: info.rule }, start, hi, stats)) };
    } catch { info.occ = null; return null; }
    budget.left -= stats.generated + 1;
  }
  return info.occ.set.has(rid);
}

/** All-day Tide row -> epoch ms at local midnight (matches event_core). */
function allDayStartMs(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00`).getTime();
}
function allDayEndMs(dateStr: string): number {
  return new Date(`${dateStr}T23:59:59.999`).getTime();
}

/** The rule with an UNTIL instant (Z) replaced by the local last date of the series in `zone`: the last date whose start is not after it. */
function untilAsLocalDate(rule: string, startMs: number, zone: string): string {
  const m = /(^|;)UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(;|$)/i.exec(rule);
  if (!m) return rule;
  const ms = Date.UTC(+m[2]!, +m[3]! - 1, +m[4]!, +m[5]!, +m[6]!, +m[7]!);
  const day = localDateOf(ms, zone);
  const last = wallFromUtc(ms, zone) < wallFromUtc(startMs, zone) ? addDays(day, -1) : day;
  return rule.replace(m[0], `${m[1]}UNTIL=${last.replace(/-/g, "")}${m[8]}`);
}

/** A.7.5: a repeating appointment of another zone, translated to the zone Tide stores it in. */
export interface SeriesShift {
  /** The rule as Tide stores it: BYDAY moved by `delta` days, UNTIL a date. */
  rule: string;
  /** Days the start's date moves (-1, 0, +1). */
  delta: number;
  /** Some date within two years is an hour off in Tide (the zones change their clocks on different days). */
  hourOff: boolean;
}

const sameOffsets = new Map<string, boolean>();
const MAX_SHIFT_YEARS = 10;

/**
 * A.7.5 a, b, c. Returns "same" when the two zones never differ (nothing to translate), null when the moved rule would not
 * select the same dates over the next ten years (the caller imports a single appointment), else the translation.
 * `budget.left` bounds the expansion work of a whole import (a hostile file cannot make it run long).
 */
const translated = new Map<string, SeriesShift | "same" | null>(); // the same series of a big file is translated once
export function translateSeries(
  rule: string, startMs: number, fileZone: string, storedZone: string, budget: { left: number } = { left: Infinity },
): SeriesShift | "same" | null {
  const key = `${rule}|${startMs}|${fileZone}|${storedZone}`;
  const hit = translated.get(key);
  if (hit !== undefined) return hit;
  if (translated.size > 5000) translated.clear();
  const r = translateUncached(rule, startMs, fileZone, storedZone, budget);
  if (budget.left > 0 || r !== null) translated.set(key, r); // a refusal for lack of budget is not cached
  return r;
}

function translateUncached(
  rule: string, startMs: number, fileZone: string, storedZone: string, budget: { left: number },
): SeriesShift | "same" | null {
  if (fileZone === storedZone) return "same";
  const sampleKey = `${fileZone}|${storedZone}|${Math.floor(startMs / 604_800_000)}`;
  let same = sameOffsets.get(sampleKey);
  if (same === undefined) {
    same = true;
    for (let k = 0; k <= 104 && same; k++) {
      const t = startMs + k * 604_800_000; // weekly samples over the next two years
      if (tzOffsetMs(t, fileZone) !== tzOffsetMs(t, storedZone)) same = false;
    }
    sameOffsets.set(sampleKey, same);
  }
  if (same) return "same";

  const dF = localDateOf(startMs, fileZone), wF = wallFromUtc(startMs, fileZone);
  const dS = localDateOf(startMs, storedZone), wS = wallFromUtc(startMs, storedZone);
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  const delta = day(dS) - day(dF);
  if (Math.abs(delta) > 1) return null;

  const parts = rule.split(";").map((p) => p.trim()).filter((p) => p !== "").map((raw) => {
    const i = raw.indexOf("=");
    return { k: raw.slice(0, i).toUpperCase(), v: raw.slice(i + 1).trim() };
  });
  // UNTIL is an instant or a date: the last date of the series in the file's zone.
  let untilF: string | null = null;
  const u = parts.find((p) => p.k === "UNTIL")?.v;
  if (u !== undefined) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(u);
    if (!m) return null;
    if (m[4] === undefined) untilF = `${m[1]}-${m[2]}-${m[3]}`;
    else {
      const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
      untilF = wallFromUtc(ms, fileZone) < wF ? addDays(localDateOf(ms, fileZone), -1) : localDateOf(ms, fileZone);
    }
  }
  const build = (shiftDays: number) =>
    parts.map((p) => {
      if (p.k === "UNTIL" && untilF !== null) return `UNTIL=${addDays(untilF, shiftDays).replace(/-/g, "")}`;
      if (p.k === "BYDAY") return `BYDAY=${p.v.split(",").map((d) => DAY_NAMES[(DAY_NAMES.indexOf(d.trim().toUpperCase()) + shiftDays + 7) % 7]).join(",")}`;
      return `${p.k}=${p.v}`;
    }).join(";");
  const ruleF = build(0);
  const ruleS = build(delta);
  const endF = addDays(dF, 365 * MAX_SHIFT_YEARS);
  const series = (rule_: string, d: string, w: string) => ({ series_id: "", base_start_wall: `${d}T${w}`, tz_id: "", recurrence_rule: rule_ });
  if (budget.left <= 0) return null;
  const stats = { generated: 0 };
  const occF = expandOccurrences(series(ruleF, dF, wF), dF, endF, stats);
  const occS = expandOccurrences(series(ruleS, dS, wS), dS, addDays(endF, delta), stats);
  budget.left -= stats.generated;
  // The moved rule must select the same dates, each moved by delta.
  const datesS = new Set(occS.map((id) => id.slice(0, 8)));
  const compact = (d: string) => d.replace(/-/g, "");
  const moved = occF.map((id) => (delta === 0 ? id.slice(0, 8) : compact(addDays(`${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`, delta))));
  if (moved.length !== datesS.size || moved.some((d) => !datesS.has(d))) return null;

  const wallS = wS.replace(/:/g, "");
  const limit = compact(addDays(dF, 730));
  // The same date as an instant in each zone: an hour apart where the zones' clocks changed on different days.
  const hourOff = occF.some((id, i) => id.slice(0, 8) <= limit && parseDateTime(id, fileZone) !== parseDateTime(`${moved[i]}T${wallS}`, storedZone));
  return { rule: ruleS, delta, hourOff };
}

/**
 * Build the ImportPlan. PURE: reads only (parsed, existing). The caller
 * (applyImportPlan's host) supplies `existing` from DB reads — the planner
 * itself touches nothing.
 */
export function planImport(
  parsed: ParseResult,
  existing: ExistingIndex,
): { plan: ImportPlan; notices: string[] } {
  const notices: string[] = [];
  const actions: ImportAction[] = [];
  const losses: PlanLoss[] = [];
  const lose = (kind: LossKind, uid: string, title: string) => losses.push({ kind, uid, title });
  /** series planned or known, by Tide id (bases first; overrides reference) */
  const plannedSeries = new Map<string, SeriesInfo>();
  const skippedUids = new Set<string>();
  // A.2.6: a UID that is the id of an appointment Tide knows (live or deleted, any form, such as a separate date) names it.
  const fileDates = parsed.events.filter((x) => !x.cancelled && !x.duplicate && (x.utcStartMs !== null || x.allDay));
  const idOf = (uid: string): string => {
    const t = uid.trim();
    return existing.liveIds.has(t) || existing.tombstonedIds.has(t) || existing.undecidedIds?.has(t) ? t : importEventId(uid);
  };
  const expandBudget = { left: 8_000_000, hit: false }; // dates examined while expanding rules, for the whole import
  /** Bases that Tide keeps as one appointment (no repeat, or a rule it does not support), with the actions planned for them. */
  const plain = new Map<string, { base: ParsedEvent; actions: ImportAction[] }>();
  const dead = new Set<ImportAction>();

  // A.9.1: everything the parser ignored reaches the report: grouped notices, and losses where they matter.
  const grouped = new Map<string, number>();
  parsed.skipped.forEach((s, i) => {
    grouped.set(s.detail, (grouped.get(s.detail) ?? 0) + 1);
    if (s.lossKind !== undefined) lose(s.lossKind, s.uid ?? `parser-${i}`, s.title ?? "");
  });
  for (const [detail, n] of [...grouped].slice(0, 100)) notices.push(n > 1 ? `${detail} (${n} times)` : detail);

  // Pass 1: non-override VEVENTs (bases and plain events), file order.
  for (const e of parsed.events) {
    if (e.recurrenceId !== null) continue; // pass 2
    if (e.duplicate) {
      // §3.3 first-wins: the duplicate itself is planned as an explicit skip so the report counts it.
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "the same appointment is in the file twice; only the first was read" });
      continue;
    }
    planSingle(e);
  }
  for (const e of parsed.events) {
    if (e.duplicate) notices.push(`duplicate UID "${e.uid}" in file — occurrence after the first skipped`);
  }

  // Pass 2: RECURRENCE-ID overrides (duplicate pairs: first wins, visible notice).
  const seenOverrides = new Set<string>();
  const anyDateAlarm = parsed.events.some((x) => x.recurrenceId !== null && ((x.alarms?.length ?? 0) > 0 || !!x.reminderOff));
  const noDay = { cancelled: false, title: null, startWall: null, endWall: null } as const;
  for (const e of parsed.events) {
    if (e.recurrenceId === null || e.duplicate) continue;
    const key = `${e.uid}|${e.recurrenceId}`;
    if (seenOverrides.has(key)) {
      notices.push(`duplicate override for UID "${e.uid}" RECURRENCE-ID ${e.recurrenceId} — occurrence after the first skipped`);
      continue;
    }
    seenOverrides.add(key);
    if (skippedUids.has(e.uid)) continue; // the base is already reported as left out
    const id = idOf(e.uid);
    if (existing.tombstonedIds.has(id) || existing.undecidedIds?.has(id)) continue; // never brought back by a date of it
    let info = plannedSeries.get(id);
    if (info === undefined && !plain.has(id) && existing.seriesByBase.has(id) && existing.liveIds.has(id)) {
      info = storedInfo(id, e);
      plannedSeries.set(id, info);
    }
    if (info === undefined) { planSeparate(e, id); continue; }
    const rid = e.recurrenceMoment ? keyOf(e.recurrenceMoment, info) : null;
    const isOne = rid === null ? false : isDate(info, rid, expandBudget);
    if (rid === null || isOne === false) {
      lose(e.cancelled ? "removed-date" : "other", e.uid, e.summary); // A.5: not a date of the series: reported, writes nothing
      continue;
    }
    const cur = info.ov.get(rid);
    if (e.cancelled) {
      actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: info.eventId, recurrenceId: rid, cancelled: true, title: null, startWall: null, endWall: null });
      info.ov.set(rid, { ...noDay, cancelled: true });
      continue;
    }
    if (cur?.cancelled) { lose("removed-date", e.uid, e.summary); continue; } // A.5 b: removed in Tide stays removed
    // A.4.6: a changed date's reminder is the series' (DC-22); a different one is reported.
    // A date without an alarm in a series that has one counts as different, unless no changed date of the file has any
    // (many apps never write one there).
    const ov = pickReminder(e, true, 0, () => lose("reminder", e.uid, e.summary));
    if (ov !== null ? (info.rem !== undefined && JSON.stringify(ov) !== JSON.stringify(info.rem)) : (info.rem != null && anyDateAlarm)) lose("reminder", e.uid, e.summary);
    // A.5 a: full wall clocks in the series' own zone (updateOccurrence reads them there), whatever zone the file used.
    const day = `${rid.slice(0, 4)}-${rid.slice(4, 6)}-${rid.slice(6, 8)}`;
    const full = (w: string | null) => (w === null ? null : /^\d{2}:\d{2}/.test(w) ? `${day}T${w.slice(0, 5)}` : w.slice(0, 16));
    let startWall: string | null = null;
    let endWall: string | null = null;
    if (e.allDay !== info.allDay) {
      lose("changed-date", e.uid, e.summary); // A.5 c: whole-day / timed switch: the date stays as the series has it
    } else if (info.allDay) {
      // Start and end are written together (A.5 a); the end is the last day at 23:59, as the window writes it. An end
      // of 00:00 on a later day is the exclusive form and means the day before.
      if (e.startDate !== null && e.endDate !== null) {
        const effStart = full(cur?.startWall ?? null)?.slice(0, 10) ?? day;
        const ew = full(cur?.endWall ?? null);
        const effEnd = ew === null ? addDays(effStart, (info.lenDays ?? 1) - 1) : ew.slice(11, 16) === "00:00" && ew.slice(0, 10) > effStart ? addDays(ew.slice(0, 10), -1) : ew.slice(0, 10);
        if (e.startDate !== effStart || e.endDate !== effEnd) { startWall = `${e.startDate}T00:00`; endWall = `${e.endDate}T23:59`; }
      }
    } else if (e.utcStartMs !== null && e.utcEndMs !== null && info.zone !== null) {
      const at = (ms: number) => `${localDateOf(ms, info.zone!)}T${wallFromUtc(ms, info.zone!).slice(0, 5)}`;
      const s0 = at(e.utcStartMs);
      const e0 = at(e.utcEndMs);
      const defStart = `${day}T${rid.slice(9, 11)}:${rid.slice(11, 13)}`;
      const defEnd = info.durMs === undefined ? null : addMinutes(defStart, Math.round(info.durMs / 60000));
      if (s0 !== (full(cur?.startWall ?? null) ?? defStart) || e0 !== (full(cur?.endWall ?? null) ?? defEnd)) { startWall = s0; endWall = e0; }
    }
    if (!e.allDay && e.tzId !== null && e.tzId !== info.fileZone) {
      notices.push(`"${e.summary}": a changed date is in zone "${e.tzId}", the series in "${info.fileZone}" — times re-expressed in the series zone`);
    }
    // A.5 c: own notes or place that differ from the series cannot be held by a changed date.
    if ((e.description !== "" || e.location) && info.description !== undefined && withPlace(e) !== info.description) lose("changed-date", e.uid, e.summary);
    const want = e.summary !== "" ? e.summary : (info.title ?? "");
    const title = info.title === undefined ? (e.summary !== "" ? e.summary : null) : want !== (cur?.title ?? info.title) ? want : null;
    if (title === null && startWall === null) continue; // already as the file has it
    actions.push({
      kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: info.eventId,
      recurrenceId: rid, cancelled: false, title, startWall, endWall,
    });
    info.ov.set(rid, { cancelled: false, title: title ?? cur?.title ?? null, startWall: startWall ?? cur?.startWall ?? null, endWall: endWall ?? cur?.endWall ?? null });
  }
  if (expandBudget.hit) notices.push("The file has more repeating appointments than Tide can check date by date; the changed and removed dates that were not checked were left out.");

  return { plan: { actions: dead.size === 0 ? actions : actions.filter((x) => !dead.has(x)), losses }, notices };

  /** A series Tide already holds, for a changed or removed date whose base is not in this file. */
  function storedInfo(id: string, e: ParsedEvent): SeriesInfo {
    const st = existing.stored?.get(id);
    const allDay = st ? st.allDay : e.allDay;
    const zone = allDay ? null : (existing.tzByBase.get(id) ?? timezoneId());
    const info: SeriesInfo = {
      seriesId: existing.seriesByBase.get(id)!, eventId: id, allDay, zone, fileZone: timezoneId(), rem: undefined,
      ov: new Map(st?.overrides), title: st?.title, description: st?.description, rule: st?.rule ?? undefined,
    };
    if (st) {
      const d0 = localDateOf(st.startMs, zone ?? timezoneId());
      info.startWall = allDay ? `${d0}T00:00:00` : `${d0}T${wallFromUtc(st.startMs, zone!)}`;
      if (allDay) info.lenDays = daysBetween(d0, localDateOf(st.endMs, timezoneId())) + 1;
      else info.durMs = st.endMs - st.startMs;
    }
    return info;
  }

  /** A.5 d: a changed date with no series to belong to is an appointment of its own (id from UID + the date's key). */
  function planSeparate(e: ParsedEvent, id: string): void {
    if (e.cancelled) return; // a removed date without a series writes nothing
    const m = e.recurrenceMoment;
    if (!m) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "the date it changes could not be read" });
      return;
    }
    const ms = m.utcMs ?? (m.floating !== undefined ? parseDateTime(m.floating, timezoneId()) : null);
    const b = plain.get(id);
    const first = b !== undefined && (b.base.allDay ? m.date === b.base.startDate : ms !== null && ms === b.base.utcStartMs);
    if (b !== undefined && first) {
      // The first date of a series Tide keeps as one appointment: its values go to that appointment.
      b.actions.forEach((x) => dead.add(x));
      const o = b.base;
      planSingle({
        ...e, uid: o.uid, summary: e.summary || o.summary, description: e.description || o.description, location: e.location || o.location,
        recurrenceId: null, recurrenceMoment: null, rrule: null, exdates: [], cancelled: false, duplicate: false,
        alarms: e.alarms?.length ? e.alarms : o.alarms, reminderOff: e.reminderOff ?? o.reminderOff,
      });
      return;
    }
    const key = ms !== null && !(e.allDay && m.utcMs === null) ? new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z") : m.date.replace(/-/g, "");
    planSingle({ ...e, uid: `${e.uid}|${key}`, recurrenceId: null, recurrenceMoment: null, rrule: null, exdates: [], duplicate: false });
  }

  // ---- inner: plan one non-override VEVENT (cases A, B, D on the derived id) ----
  function planSingle(e: ParsedEvent): void {
    if (e.uid === "" || skippedUids.has(e.uid)) return;
    // A.3.5: an appointment cancelled as a whole is not imported (one Tide has already stays).
    if (e.cancelled) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "cancelled in the file" });
      skippedUids.add(e.uid);
      return;
    }
    // A.2.3: the id is resolved FIRST; live / deleted / absent is decided on it.
    const id = idOf(e.uid);

    // Case D — tombstone: never resurrect.
    if (existing.tombstonedIds.has(id)) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "deleted earlier in Tide — not brought back" });
      skippedUids.add(e.uid);
      return;
    }
    if (existing.undecidedIds?.has(id)) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "it is deleted on one device and changed on another; decide that first" });
      skippedUids.add(e.uid);
      return;
    }
    const match = existing.liveIds.has(id);
    const seriesId = existing.seriesByBase.get(id);
    const from = actions.length;

    // A timed appointment is stored in this device's zone (EventCore). One that exists keeps its zone only while the
    // import leaves its times alone: a changed time rewrites the row, and the row takes the device's zone.
    const stored = match && !e.allDay ? existing.tzByBase.get(id) : undefined;
    const kept = (() => {
      const sched = existing.scheduleByEvent?.get(id);
      return sched === undefined || (sched.startMs === e.utcStartMs && sched.endMs === e.utcEndMs);
    })();
    const zone = e.allDay ? null : (kept ? stored : undefined) ?? timezoneId();
    let startMs: number;
    let endMs: number;
    let spanSec: number;
    if (e.allDay) {
      startMs = allDayStartMs(e.startDate!);
      endMs = allDayEndMs(e.endDate ?? e.startDate!);
      spanSec = (Date.parse(`${addDays(e.endDate ?? e.startDate!, 1)}T00:00:00Z`) - Date.parse(`${e.startDate}T00:00:00Z`)) / 1000;
    } else {
      startMs = e.utcStartMs!;
      endMs = e.utcEndMs!;
      spanSec = (endMs - startMs) / 1000;
    }
    const startDate = e.allDay ? e.startDate! : localDateOf(startMs, zone!);
    const fileZone = e.allDay ? timezoneId() : (e.startZone ?? timezoneId());

    // A.6 then D4: simplify only what selects the same dates (in the file's own calendar), then the validator decides.
    let rrule: string | null = null;
    let shift: SeriesShift | undefined;
    let repeatNotice: string | null = null; // set when the file's repeat cannot be taken over (A.3.6, A.6)
    if (e.rrule) {
      try {
        rrule = validateRRule(simplifyRule(e.rrule, e.allDay ? startDate : localDateOf(startMs, fileZone)), "import_ics");
        // A.7.5 a: an UNTIL instant means the LOCAL last date, also in the zone Tide stores the series in
        if (!e.allDay) rrule = untilAsLocalDate(rrule, startMs, fileZone);
      } catch {
        repeatNotice = `"${e.summary}": the repeat rule "${e.rrule}" is outside Tide's supported subset`;
      }
      if (rrule !== null && !e.allDay) {
        // A.7.5: the series of another zone is translated to the zone Tide stores it in.
        let t: ReturnType<typeof translateSeries> = null;
        try {
          t = translateSeries(rrule, startMs, fileZone, zone!, expandBudget);
          if (t !== null && t !== "same") validateRRule(t.rule, "import_ics");
        } catch { t = null; }
        if (t === null) {
          rrule = null;
          repeatNotice = `"${e.summary}": in this device's time zone the repeat would fall on other weekdays or dates than in the file`;
        } else if (t !== "same") {
          rrule = t.rule;
          shift = t;
          if (t.hourOff) lose("hour-off", e.uid, e.summary); // A.7.5 c: the series is still imported
        }
      }
    }
    if (rrule === null && (e.exdates?.length ?? 0) > 0) lose("removed-date", e.uid, e.summary);
    if (rrule === null && match && seriesId !== undefined) {
      // A.3.6: Tide has the series and the file brings no repeat Tide can take over: the repeat stays
      lose("repeat-kept", e.uid, e.summary);
      notices.push(`"${e.summary}": the file has no repeat Tide can take over — the repeat in Tide stays, the other details were taken over`);
    } else if (repeatNotice !== null) {
      lose("repeat", e.uid, e.summary);
      notices.push(`${repeatNotice} — imported as a single appointment (it no longer repeats)`);
    }

    const description = withPlace(e);
    const common = { uid: e.uid, eventId: id, title: e.summary, description, startMs, endMs, allDay: e.allDay };
    const repeats = rrule !== null;
    const rem = pickReminder(e, repeats, spanSec, () => lose("reminder", e.uid, e.summary));
    const info: SeriesInfo = {
      seriesId: seriesId ?? null, eventId: id, allDay: e.allDay, zone, fileZone,
      startWall: `${startDate}T${e.allDay ? "00:00:00" : wallFromUtc(startMs, zone!)}`,
      durMs: e.allDay ? undefined : endMs - startMs,
      title: e.summary, description, rule: rrule ?? undefined, rem, shift,
      ov: new Map(match ? existing.stored?.get(id)?.overrides : undefined),
      lenDays: e.allDay ? daysBetween(e.startDate!, e.endDate ?? e.startDate!) + 1 : undefined,
      fileTime: shift && !e.allDay ? wallFromUtc(startMs, fileZone).replace(/:/g, "") : undefined,
    };

    // A.9.7: Tide shows only the dates of the rule; a first date that is not one of them is not shown
    if (rrule !== null && info.startWall && isDate(info, info.startWall.slice(0, 19).replace(/[-:]/g, ""), expandBudget) === false && !expandBudget.hit) lose("first-date", e.uid, e.summary);

    if (match) {
      if (seriesId !== undefined) {
        // Case A on a series base. rrule "" = the file's rule is absent or unsupported: KEEP the stored rule.
        if (rrule !== null) plannedSeries.set(id, info);
        // A.5 e: the file moves the time of day of the series: dates changed or removed in Tide stay on the same day.
        // A recurrence id is never rewritten (DC-12 R2) and a changed date left on its old key is separated into an
        // appointment of its own (R1). So each one that moves is first cancelled on the old key (a cancelled date is
        // not separated), then the base changes, then the same values are written on the new key.
        const moves: Array<{ k: string; nk: string; o: StoredOv; back: boolean }> = [];
        const old = existing.stored?.get(id);
        if (rrule !== null && old !== undefined && !old.allDay && !e.allDay) {
          const oldTod = wallFromUtc(old.startMs, existing.tzByBase.get(id) ?? zone!).replace(/:/g, "");
          const newTod = wallFromUtc(startMs, zone!).replace(/:/g, "");
          if (oldTod !== newTod) {
            for (const [k, o] of [...info.ov]) {
              if (k.slice(9) !== oldTod) continue;
              const nk = `${k.slice(0, 9)}${newTod}`;
              const there = info.ov.get(nk);
              if ((there !== undefined && (!there.cancelled || o.cancelled)) || isDate(info, nk, expandBudget) === false) continue;
              moves.push({ k, nk, o, back: there !== undefined });
            }
          }
        }
        // A.3.7: a date that no longer fits the changed rule or start becomes its own appointment (DC-12 R1). When the file
        // carries the same one (start, end, title) the old one is cancelled first, else it is reported.
        if (rrule !== null && old !== undefined && old.rule !== null && (old.startMs !== startMs || !rulesEqual(old.rule, rrule, zone))) {
          const wallMs = (w: string) => parseDateTime(`${w.slice(0, 10).replace(/-/g, "")}T${w.slice(11, 16).replace(":", "")}00`, zone!);
          for (const [k, o] of [...info.ov]) {
            if (o.cancelled || (o.title === null && o.startWall === null) || moves.some((m) => m.k === k) || isDate(info, k, expandBudget) !== false || expandBudget.hit) continue;
            const title = o.title ?? old.title;
            const day = `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
            const sMs = wallMs(o.startWall ?? `${day}T${k.slice(9, 11)}:${k.slice(11, 13)}`);
            const eMs = o.endWall ? wallMs(o.endWall) : info.durMs !== undefined && sMs !== null ? sMs + info.durMs : null;
            // only a file entry that is really written counts (not one deleted or undecided in Tide)
            const written = (f: ParsedEvent) => !existing.tombstonedIds.has(idOf(f.uid)) && !existing.undecidedIds?.has(idOf(f.uid));
            let twin: boolean;
            if (e.allDay) {
              const sDay = (o.startWall ?? day).slice(0, 10);
              const ew = o.endWall;
              const eDay = ew ? (ew.slice(11, 16) === "00:00" && ew.slice(0, 10) > sDay ? addDays(ew.slice(0, 10), -1) : ew.slice(0, 10)) : addDays(sDay, (info.lenDays ?? 1) - 1);
              twin = fileDates.some((f) => f.allDay && f.startDate === sDay && (f.endDate ?? f.startDate) === eDay && f.summary === title && written(f));
            } else {
              twin = sMs !== null && eMs !== null && fileDates.some((f) => f.utcStartMs === sMs && f.utcEndMs === eMs && f.summary === title && written(f));
            }
            if (twin) {
              actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: k, cancelled: true, title: null, startWall: null, endWall: null });
              info.ov.set(k, { ...o, cancelled: true });
            } else lose("kept-date", e.uid, title);
          }
        }
        for (const m of moves) {
          if (m.o.cancelled) continue;
          actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: m.k, cancelled: true, title: null, startWall: null, endWall: null });
          info.ov.set(m.k, { ...m.o, cancelled: true });
        }
        actions.push({ kind: "update_series_base", ...common, rrule: rrule ?? "" });
        for (const m of moves) {
          // a date that comes back to a key which an earlier move cancelled must be un-cancelled
          actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: m.nk, cancelled: m.o.cancelled, title: m.o.title, startWall: m.o.startWall, endWall: m.o.endWall, uncancel: m.back && !m.o.cancelled });
          info.ov.set(m.nk, m.o);
        }
      } else {
        actions.push({ kind: "update_event", ...common });
        if (rrule !== null) {
          // A.3.4: a single appointment whose file copy repeats is made to repeat.
          plannedSeries.set(id, info);
          actions.push({ kind: "make_series", uid: e.uid, eventId: id, rrule });
        }
      }
    } else if (rrule !== null) {
      plannedSeries.set(id, info);
      actions.push({ kind: "create_series_base", uid: e.uid, eventId: id, allDay: e.allDay, title: e.summary, description, startMs, endMs, rrule });
    } else {
      actions.push({ kind: "create_event", uid: e.uid, eventId: id, allDay: e.allDay, title: e.summary, description, startMs, endMs, rrule: null });
    }

    // A.5: each EXDATE of a repeating appointment becomes a cancelled date.
    if (rrule !== null) {
      const done = new Set<string>();
      for (const m of e.exdates ?? []) {
        const rid = keyOf(m, info);
        if (rid === null || isDate(info, rid, expandBudget) === false) { lose("removed-date", e.uid, e.summary); continue; }
        if (done.has(rid)) continue;
        done.add(rid);
        info.ov.set(rid, { cancelled: true, title: null, startWall: null, endWall: null });
        actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: rid, cancelled: true, title: null, startWall: null, endWall: null });
      }
    }
    if (rem !== null) actions.push({ kind: "reminder", uid: e.uid, eventId: id, allDay: e.allDay, ...rem });
    if (rrule === null) plain.set(id, { base: e, actions: actions.slice(from) });
  }

  /**
   * A.8: the place is the first line of the notes, never twice, and never at the cost of cutting the notes.
   * A file with a place and no notes leaves the notes Tide holds: only their first `Location:` line is replaced or added.
   */
  function withPlace(e: ParsedEvent): string {
    if (!e.location) return e.description;
    const line = `Location: ${e.location}`;
    let notes = e.description;
    if (notes === "") {
      const held = existing.stored?.get(idOf(e.uid))?.description ?? "";
      notes = /^Location: [^\n]*(\n|$)/.test(held) ? held.replace(/^Location: [^\n]*\n?/, "") : held;
    }
    if (notes === line || notes.startsWith(`${line}\n`)) return notes;
    const d = notes === "" ? line : `${line}\n${notes}`;
    if (d.length > LIMITS.notes) {
      lose("place", e.uid, e.summary);
      return e.description === "" ? (existing.stored?.get(idOf(e.uid))?.description ?? "") : e.description;
    }
    return d;
  }
}

// ---------------------------------------------------------------------------
// applyImportPlan — the ONLY writer (EventCore methods exclusively, §5)
// ---------------------------------------------------------------------------

/**
 * Caller-side helper (DB reads, like DC-18's buildExportInput): snapshot the
 * existing-identity index the planner needs — live ids, tombstoned ids
 * (deleted entities; never resurrect), and series-by-base. Tombstone
 * detection covers BOTH representations: the entities_tombstones table
 * (sync/full-state path) and the latest `remove` change record (the local
 * delete path — deleteEvent writes operation='remove', DC-01).
 */
export function buildExistingIndex(core: EventCore): ExistingIndex {
  const liveIds = new Set<string>();
  const scheduleByEvent = new Map<string, { startMs: number; endMs: number }>();
  for (const e of core.listEvents()) {
    liveIds.add(e.id);
    if (!e.allDay) scheduleByEvent.set(e.id, { startMs: e.startMs, endMs: e.endMs });
  }
  const tombstonedIds = new Set<string>(
    core.db
      .prepare<[], { entity_id: string }>(
        "SELECT DISTINCT entity_id FROM entities_tombstones WHERE entity_type IN ('event','series')",
      )
      .all()
      .map((r) => r.entity_id),
  );
  // Local deletes (A.2.7): decided by the causal order of the changes (DC-01, DC-03), never by the clock of a device.
  // Only appointments that have a delete record are looked at, so the cost does not grow with the calendar.
  const undecidedIds = new Set<string>();
  const hist = new Hist(core.db);
  const removed = core.db
    .prepare<[], { entity_id: string }>("SELECT DISTINCT entity_id FROM changes WHERE entity_type = 'event' AND field_path = '*' AND operation = 'remove'")
    .all();
  for (const { entity_id: id } of removed) {
    const all = hist.changes(id);
    const live = all.filter((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)));
    if (live.length === 0 && !hasLiveDelete(hist, id)) continue; // a later change has brought it back
    // a change that neither saw the delete nor was seen by it: "deleted or kept" is open, only the user answers it
    const open = live.some((r) => all.some((y) => y !== r && !(y.field_path === "*" && y.operation === "remove") && !covers(y, r) && !covers(r, y)));
    liveIds.delete(id);
    (open ? undecidedIds : tombstonedIds).add(id);
  }
  const seriesList = core.listSeries();
  const seriesByBase = new Map<string, string>(seriesList.map((s) => [s.baseEventId, s.seriesId]));
  const stored = new Map<string, StoredEvent>();
  const ruleByBase = new Map(seriesList.map((s) => [s.baseEventId, s]));
  for (const e of core.listEvents()) {
    const sr = ruleByBase.get(e.id);
    stored.set(e.id, {
      title: e.title, description: e.description, startMs: e.startMs, endMs: e.endMs, allDay: e.allDay,
      rule: sr?.recurrenceRule ?? null,
      overrides: new Map((sr?.overrides ?? []).map((o) => [o.recurrenceId, { cancelled: o.cancelled, title: o.title, startWall: o.startWall, endWall: o.endWall }])),
    });
  }
  // The zone each timed appointment is stored in (DC-07 events.tz_id): keys and override walls are read in it.
  const tzRows = core.db
    .prepare<[], { event_id: string; tz_id: string | null }>(
      "SELECT event_id, tz_id FROM events WHERE tz_id IS NOT NULL",
    )
    .all();
  const tzByBase = new Map<string, string>();
  for (const row of tzRows) tzByBase.set(row.event_id, row.tz_id!);
  return { liveIds, tombstonedIds, seriesByBase, tzByBase, scheduleByEvent, stored, undecidedIds };
}

/** A.9.2: why Tide refused an appointment, in plain words (no field names, ids or numbers). */
function plainFailure(msg: string): string {
  if (/endMs|inverted/i.test(msg)) return "its end is before its start";
  if (/startMs|not a valid|integer/i.test(msg)) return "its date or time is not valid";
  // A sentence the core already wrote for people (the limits) is kept; one with internal names is not shown.
  if (/[a-z]+_[a-z_]+:|input\.|\bMs\b|\b(?:evt|ser|rem)-/.test(msg)) return "Tide could not store it";
  return msg;
}

export function applyImportPlan(core: EventCore, plan: ImportPlan): ImportReport {
  const report: ImportReport = { created: [], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0, losses: [] };
  const stored = new Map(core.listEvents().map((ev) => [ev.id, ev]));
  // This device's last change number: constant time (indexed), and every write of the importer is one of its own.
  const lastSeq = core.db.prepare<[string], { n: number }>("SELECT COALESCE(MAX(local_seq), 0) AS n FROM changes WHERE device_id = ?");
  const changeCount = () => lastSeq.get(core.selfDeviceId)!.n;
  const titles = new Map<string, string>();
  for (const a of plan.actions) if ("title" in a && typeof a.title === "string" && a.title !== "" && !titles.has(a.uid)) titles.set(a.uid, a.title);
  const seriesOf = (eventId: string) =>
    core.db.prepare<[string], { series_id: string; recurrence_rule: string }>(
      "SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?",
    ).get(eventId);
  const zoneOf = (eventId: string) =>
    core.db.prepare<[string], { tz_id: string | null }>("SELECT tz_id FROM events WHERE event_id = ?").get(eventId)?.tz_id ?? null;
  const sameLastDay = (a: number, b: number) => new Date(a - 1).toDateString() === new Date(b - 1).toDateString();
  // One appointment, one state: created, updated (a change record was written) or unchanged (A.3.3).
  const state = new Map<string, "created" | "updated" | "unchanged">();
  const failedUids = new Set<string>();

  /** The appointment's own fields; what the file does not carry stays (A.3.2), and an equal end day keeps the stored end. */
  const updateBase = (a: { eventId: string; title: string; description: string; startMs: number; endMs: number; allDay: boolean }) => {
    const cur = stored.get(a.eventId);
    const endMs = cur && cur.allDay && a.allDay && cur.startMs === a.startMs && sameLastDay(cur.endMs, a.endMs) ? cur.endMs : a.endMs;
    core.updateEvent(a.eventId, {
      title: a.title !== "" ? a.title : (cur?.title ?? a.title),
      description: a.description !== "" ? a.description : (cur?.description ?? ""),
      startMs: a.startMs, endMs, allDay: a.allDay,
    });
  };

  for (const a of plan.actions) {
    if (a.kind === "skip") {
      report.skipped.push({ uid: a.uid, reason: a.reason, ...(a.title ? { title: a.title } : {}) });
      continue;
    }
    if (failedUids.has(a.uid)) continue; // A.9.2: a failed appointment counts once; what followed it is not written
    const before = changeCount();
    let created = false;
    try {
      switch (a.kind) {
        case "create_event":
          core.createEventWithId(a.eventId, { title: a.title, description: a.description, startMs: a.startMs, endMs: a.endMs, allDay: a.allDay });
          created = true;
          break;
        case "create_series_base":
          core.createEventWithId(a.eventId, {
            title: a.title, description: a.description, startMs: a.startMs, endMs: a.endMs, allDay: a.allDay, recurrenceRule: a.rrule,
          });
          created = true;
          break;
        case "update_event":
          updateBase(a);
          break;
        case "update_series_base": {
          updateBase(a);
          const series = a.rrule !== "" ? seriesOf(a.eventId) : undefined;
          if (series && !rulesEqual(series.recurrence_rule, a.rrule, zoneOf(a.eventId))) core.updateSeriesRule(series.series_id, a.rrule);
          break;
        }
        case "make_series":
          if (seriesOf(a.eventId) === undefined) core.makeSeries(a.eventId, a.rrule);
          break;
        case "override": {
          const seriesId = a.seriesId ?? seriesOf(a.eventId)?.series_id;
          if (!seriesId) throw new Error(`override: no series found for base ${a.eventId}`);
          const patch = {
            ...(a.cancelled ? { cancelled: true } : a.uncancel ? { cancelled: false } : {}),
            ...(a.title !== null ? { title: a.title } : {}),
            ...(a.startWall !== null ? { start_wall: a.startWall } : {}),
            ...(a.endWall !== null ? { end_wall: a.endWall } : {}),
          };
          if (Object.keys(patch).length > 0) core.updateOccurrence(seriesId, a.recurrenceId, patch);
          break;
        }
        case "reminder": {
          const cur = core.reminderFor(a.eventId);
          const equal =
            cur !== null && core.reminderCountFor(a.eventId) === 1 && cur.enabled === a.enabled &&
            (a.allDay ? (cur.atTime ?? DEFAULT_ALL_DAY_REMINDER_TIME) === a.atTime : cur.minutesBefore === a.minutesBefore);
          if (!equal) {
            core.setReminder(a.eventId, { minutesBefore: a.minutesBefore, enabled: a.enabled, atTime: a.atTime }, importReminderMemberId(a.eventId));
            report.reminders++;
          }
          break;
        }
      }
    } catch (err) {
      // §5.2: report + continue (per-entity atomicity, no rollback).
      failedUids.add(a.uid);
      report.failed.push({ uid: a.uid, reason: plainFailure(err instanceof Error ? err.message : String(err)), ...(titles.has(a.uid) ? { title: titles.get(a.uid) } : {}) });
      if (changeCount() > before && !state.has(a.uid)) state.set(a.uid, "updated"); // part of it was written
      continue;
    }
    const prev = state.get(a.uid);
    state.set(a.uid, created || prev === "created" ? "created" : changeCount() > before || prev === "updated" ? "updated" : "unchanged");
  }
  for (const [uid, st] of state) report[st].push(uid);
  report.losses = groupLosses(plan.losses ?? []);
  return report;
}
