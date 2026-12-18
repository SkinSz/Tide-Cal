// Shared helpers for the calendar-move tests (DC-23 Appendix A, DC-18 Appendix A). Not a test file.
// Everything here is written from the contracts: the id derivations are an INDEPENDENT implementation of
// DC-23 A.2.1 / A.4.8 and DC-12 2.1 (checked against python3 constants in ics_move.test.ts), never an import of the product's.
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../../src/persistence/bridges/event_core.ts";
import { makeDispatcher } from "../../src/persistence/bridges/sidecar_server.ts";

// ---------------------------------------------------------------- ids (independent of the product)
export function idOf(uid: string): string {
  const h = Buffer.from(createHash("sha256").update(`tide-ics-v1|${uid.trim()}`).digest().subarray(0, 16));
  h[6] = (h[6]! & 0x0f) | 0x80;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `evt-${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
export const remIdOf = (eventId: string): string =>
  "rem-ics-" + createHash("sha256").update(`tide-ics-rem-v1|${eventId}`).digest("hex").slice(0, 32);
export const serIdOf = (eventId: string): string =>
  "ser-mk-" + createHash("sha256").update(`tide-mk-v1|${eventId}`).digest("hex").slice(0, 32);

// ---------------------------------------------------------------- cores
const dirs: string[] = [];
export function cleanupCores(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
export function newCore(name = "dev"): EventCore {
  const dir = mkdtempSync(join(tmpdir(), "tide-move-"));
  dirs.push(dir);
  // A real device id ("d-" + 64 hex). With any other form the changes are invalid (DC-01 3.5 f) and no date is ever separated (DC-12 R1).
  return new EventCore(join(dir, "tide.db"), "d-" + createHash("sha256").update(`move-test-${name}`).digest("hex"));
}
const dispatchers = new WeakMap<EventCore, ReturnType<typeof makeDispatcher>>();
export function dispatch(core: EventCore): ReturnType<typeof makeDispatcher> {
  let d = dispatchers.get(core);
  if (!d) dispatchers.set(core, (d = makeDispatcher(core)));
  return d;
}

export interface Loss { kind: string; count: number; titles: string[] }
export interface Report {
  created: string[]; updated: string[]; unchanged: string[];
  skipped: Array<{ uid: string; reason: string }>; failed: Array<{ uid: string; reason: string }>;
  notices: string[]; reminders: number; losses: Loss[];
}
/** The sidecar op the app calls: import_ics { ics_text } -> { report }. */
export function importText(core: EventCore, text: string): Report {
  return (dispatch(core)("import_ics", { ics_text: text }) as { report: Report }).report;
}
export const exportText = (core: EventCore, nowMs: number): string =>
  (dispatch(core)("export_ics", { now_ms: nowMs }) as { ics: string }).ics;

export const lossOf = (r: Report, kind: string): Loss | undefined => r.losses?.find((l) => l.kind === kind);
/** The loss entry of a kind; a missing one is an assertion failure, not a TypeError. */
export function needLoss(r: Report, kind: string): Loss {
  expect(Array.isArray(r.losses), "report.losses is a list (interface)").toBe(true);
  const l = lossOf(r, kind);
  expect(l, `report.losses has an entry of kind "${kind}"`).toBeDefined();
  return l!;
}
export const lossTitles = (r: Report, kind: string): string[] => lossOf(r, kind)?.titles ?? [];

// ---------------------------------------------------------------- ics building
export const cal = (...parts: string[][]): string =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//move-test//EN", ...parts.flat(), "END:VCALENDAR", ""].join("\r\n");
export const vevent = (...lines: string[]): string[] => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
export const alarm = (trigger: string, action = "DISPLAY", extra: string[] = []): string[] =>
  ["BEGIN:VALARM", `ACTION:${action}`, "DESCRIPTION:Reminder", trigger, ...extra, "END:VALARM"];
export const BERLIN = "Europe/Berlin";
/** A timed appointment in Europe/Berlin on 2027-06-15 10:00-11:00 (CEST, 08:00Z-09:00Z). */
export const timedLines = (uid: string, title: string, extra: string[] = []): string[] => [
  `UID:${uid}`, "DTSTAMP:20270101T000000Z",
  "DTSTART;TZID=Europe/Berlin:20270615T100000", "DTEND;TZID=Europe/Berlin:20270615T110000",
  `SUMMARY:${title}`, ...extra,
];
/** A whole-day appointment on 2027-06-20. */
export const dayLines = (uid: string, title: string, extra: string[] = []): string[] => [
  `UID:${uid}`, "DTSTAMP:20270101T000000Z",
  "DTSTART;VALUE=DATE:20270620", "DTEND;VALUE=DATE:20270621",
  `SUMMARY:${title}`, ...extra,
];
export const utcZ = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

// ---------------------------------------------------------------- database views
export interface Rem { member_id: string; entity_id: string; minutes_before: number; enabled: number; at_time: string | null }
export function remindersOf(core: EventCore, eventId?: string): Rem[] {
  const all = core.db.prepare("SELECT member_id, entity_id, minutes_before, enabled, at_time FROM reminders ORDER BY entity_id, member_id").all() as any[];
  return all
    .map((r) => ({ ...r, enabled: r.enabled === null ? 1 : r.enabled, at_time: r.at_time ?? null }) as Rem)
    .filter((r) => eventId === undefined || r.entity_id === eventId);
}
export function eventRow(core: EventCore, eventId: string): any | undefined {
  return core.db.prepare("SELECT * FROM events WHERE event_id = ?").get(eventId);
}
export const eventCount = (core: EventCore): number => (core.db.prepare("SELECT COUNT(*) n FROM events").get() as any).n;
export const changeCount = (core: EventCore): number => (core.db.prepare("SELECT COUNT(*) n FROM changes").get() as any).n;
export const changesFor = (core: EventCore, entityId: string): number =>
  (core.db.prepare("SELECT COUNT(*) n FROM changes WHERE entity_id = ?").get(entityId) as any).n;
export const seriesRows = (core: EventCore): Array<{ series_id: string; base_event_id: string; recurrence_rule: string }> =>
  core.db.prepare("SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id").all() as any;
export const overridesOf = (core: EventCore): Array<{ series_id: string; recurrence_id: string; cancelled: number; title: string | null; start_wall: string | null; end_wall: string | null }> =>
  core.db.prepare("SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall FROM occurrence_overrides ORDER BY series_id, recurrence_id").all() as any;

/** What the user holds, by meaning (no clocks): events, series, overrides, reminders (no member ids). */
export function meaning(core: EventCore) {
  const db = core.db;
  const rem = (db.prepare("SELECT entity_id, minutes_before, enabled, at_time FROM reminders ORDER BY entity_id, minutes_before").all() as any[])
    .map((r) => ({ ...r, enabled: r.enabled === null ? 1 : r.enabled }));
  return {
    events: db.prepare("SELECT event_id, title, description, all_day, start_date, end_date, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms FROM events ORDER BY event_id").all(),
    series: db.prepare("SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id").all(),
    overrides: db.prepare("SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id FROM occurrence_overrides ORDER BY series_id, recurrence_id").all(),
    reminders: rem,
  };
}
/** Everything including clocks: two equal dumps mean nothing was written at all. */
export function fullDump(core: EventCore): string {
  const db = core.db;
  const q = (s: string) => db.prepare(s).all();
  return JSON.stringify({
    events: q("SELECT * FROM events ORDER BY event_id"), series: q("SELECT * FROM series ORDER BY series_id"),
    overrides: q("SELECT * FROM occurrence_overrides ORDER BY series_id, recurrence_id"),
    reminders: q("SELECT * FROM reminders ORDER BY member_id"), changes: q("SELECT change_id FROM changes ORDER BY change_id"),
  });
}
/** Each uid of the file appears in exactly one of created/updated/unchanged (instruction: report shape). */
export function expectEachOnce(r: Report, uids: string[]): void {
  expect(Array.isArray(r.unchanged), "report.unchanged is a list (interface)").toBe(true);
  const all = [...r.created, ...r.updated, ...(r.unchanged ?? [])];
  for (const u of uids) expect(all.filter((x) => x === u).length, `uid ${u} counted exactly once`).toBe(1);
}

// ---------------------------------------------------------------- a fixed seed for the export tests (X4 golden, M7)
/** Fixed ids so that two runs (and the golden file made on the base commit) are byte-comparable. */
export const X4_IDS = {
  plain: "evt-aaaaaaaa-0000-4000-8000-000000000001",
  day: "evt-aaaaaaaa-0000-4000-8000-000000000002",
  weekly: "evt-aaaaaaaa-0000-4000-8000-000000000003",
};
export const X4_NOW = Date.parse("2027-01-10T12:00:00Z");
/** Appointments WITHOUT any reminder: a timed one, a whole-day one, a weekly series with a cancelled and a changed date. */
export function seedNoReminders(core: EventCore): void {
  core.createEventWithId(X4_IDS.plain, { title: "Plain, with; punctuation", description: "line1\nline2", startMs: Date.UTC(2027, 5, 15, 8, 0), endMs: Date.UTC(2027, 5, 15, 9, 0), allDay: false });
  core.createEventWithId(X4_IDS.day, { title: "Offsite", description: "", startMs: new Date(2027, 5, 20).getTime(), endMs: new Date(2027, 5, 22, 23, 59, 59, 999).getTime(), allDay: true });
  core.createEventWithId(X4_IDS.weekly, { title: "Weekly", description: "", startMs: Date.UTC(2027, 5, 15, 7, 0), endMs: Date.UTC(2027, 5, 15, 7, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=8" });
  const sid = serIdOf(X4_IDS.weekly);
  core.updateOccurrence(sid, "20270622T090000", { cancelled: true });
  core.updateOccurrence(sid, "20270629T090000", { title: "Weekly moved", start_wall: "2027-06-29T10:00", end_wall: "2027-06-29T10:30" });
}

// ---------------------------------------------------------------- what the calendar SHOWS (DC-23 M14)
// The calendar path of the window: load the events of the view range, then expandSeriesEvents (frontend/calendar.ts), the
// function render() calls. The reminder tick reads the same override fields, so what is shown is also when a reminder rings.
import { expandSeriesEvents } from "../../frontend/calendar.ts";
export interface Chip { title: string; start: string; end: string; allDay: boolean }
/** Local "YYYY-MM-DDTHH:MM" of an instant in the process zone (the form the window writes). */
export function stamp(ms: number): string {
  const d = new Date(ms), p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function shown(core: EventCore, from: Date, to: Date): Chip[] {
  const evs = core.listEvents({ fromMs: from.getTime(), toMs: to.getTime() });
  return expandSeriesEvents(evs, core.listSeries(), from, to)
    .map((c) => ({ title: c.title, start: stamp(c.startMs), end: stamp(c.endMs), allDay: c.allDay === true }))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.title < b.title ? -1 : 1));
}
/** A day range in the process zone: [y-m-d 00:00, y2-m2-d2 00:00). */
export const range = (y: number, m: number, d: number, y2: number, m2: number, d2: number): [Date, Date] => [new Date(y, m - 1, d), new Date(y2, m2 - 1, d2)];

/**
 * The days of the calendar on which each chip is drawn, by the SAME filter the month and week view use
 * (frontend/calendar.ts dayColumn: start <= end of the day and end - 1 ms >= start of the day).
 * Returns "title|YYYY-MM-DD" for every chip and day in [from, to).
 */
export function daysOf(core: EventCore, from: Date, to: Date): string[] {
  const evs = core.listEvents({ fromMs: from.getTime(), toMs: to.getTime() });
  const chips = expandSeriesEvents(evs, core.listSeries(), from, to);
  const out: string[] = [];
  const p = (n: number): string => String(n).padStart(2, "0");
  for (let d = new Date(from); d < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const lo = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const hi = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
    for (const c of chips) if (c.startMs <= hi && c.endMs - 1 >= lo) out.push(`${c.title}|${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  }
  return out.sort();
}
