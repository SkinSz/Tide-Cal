// Shared rig for the batch A1 (TD-070) tests. Not a test file.
// Every device is a REAL backend process (built bundle, real Noise TCP, real SQLite) from tests/real_sidecar.ts.
// Observation is by what a user can see (list_events, list_series, get_reminder, list_conflicts, conflict_detail)
// and by stored rows (read-only SQL on the device's own database). Conflict ids and updated/created clocks are
// local and are never compared (design section 12: the oracle compares meaning by name).
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { pairDevices, type RealSidecar } from "../real_sidecar.ts";
import { mkDevice, q, syncOnce } from "./stepb_real.ts";

export const RULE0 = "FREQ=WEEKLY;BYDAY=MO;COUNT=12";
export const RULE_X = "FREQ=WEEKLY;BYDAY=MO;COUNT=8";
export const RULE_Y = "FREQ=WEEKLY;BYDAY=MO;COUNT=6";
export const RULE_Z = "FREQ=WEEKLY;BYDAY=MO;COUNT=5";
/** Every other Monday from 18 Jan 2027: 25 Jan no longer fits, 1 Feb still does. */
export const RULE_BIWEEKLY = "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12";
export const RID_1 = "20270125T090000"; // second Monday (excluded by RULE_BIWEEKLY)
export const RID_2 = "20270201T090000"; // third Monday (still fits RULE_BIWEEKLY)
export const START = new Date(2027, 0, 18, 9, 0).getTime(); // Monday 09:00 Europe/Berlin
export const HOUR = 3_600_000;

export interface Trio {
  a: RealSidecar;
  b: RealSidecar;
  c: RealSidecar;
  all: RealSidecar[];
}

/** Three real devices; a line A - B - C (B relays), or a full mesh when `mesh` is true. */
export async function makeTrio(bundle: string, live: RealSidecar[], tag: string, mesh = false): Promise<Trio> {
  const a = mkDevice(`${tag}a`, bundle, live);
  const b = mkDevice(`${tag}b`, bundle, live);
  const c = mkDevice(`${tag}c`, bundle, live);
  for (const d of [a, b, c]) await d.ready();
  await pairDevices(a, b);
  await pairDevices(b, c);
  if (mesh) await pairDevices(a, c);
  return { a, b, c, all: [a, b, c] };
}

export async function sync(t: Trio, from: 0 | 1 | 2, to: 0 | 1 | 2): Promise<void> {
  await syncOnce(t.all[from]!, t.all[to]!);
}
export type Step = [0 | 1 | 2, 0 | 1 | 2];
/** Arrival orders at the three devices (0 = A, 1 = B the relay, 2 = C). [x, y] = x runs a session with y. */
export const ORDERS: Array<{ name: string; steps: Step[] }> = [
  { name: "relay pulls A then C", steps: [[1, 0], [1, 2]] },
  { name: "relay pulls C then A", steps: [[1, 2], [1, 0]] },
  { name: "A and C pull from the relay first", steps: [[0, 1], [2, 1]] },
  { name: "C and A pull from the relay first", steps: [[2, 1], [0, 1]] },
  { name: "A-relay both ways, then relay-C both ways", steps: [[1, 0], [0, 1], [1, 2], [2, 1]] },
  { name: "C-relay both ways, then relay-A both ways", steps: [[1, 2], [2, 1], [1, 0], [0, 1]] },
  { name: "duplicated sessions", steps: [[1, 0], [1, 0], [1, 2], [1, 2], [1, 0]] },
];
export async function runSteps(t: Trio, steps: Step[]): Promise<void> {
  for (const [x, y] of steps) await sync(t, x, y);
}
/** Exchange everything along the line until quiet (A-B, B-C, three rounds). */
export async function settleLine(t: Trio): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sync(t, 0, 1);
    await sync(t, 1, 0);
    await sync(t, 1, 2);
    await sync(t, 2, 1);
  }
}
export async function settleMesh(t: Trio): Promise<void> {
  for (let i = 0; i < 3; i++) {
    for (const [x, y] of [[0, 1], [1, 0], [1, 2], [2, 1], [0, 2], [2, 0]] as Step[]) await sync(t, x, y);
  }
}

// ---------------------------------------------------------------------------------------------
// what a device holds

export interface Rec {
  entity_id: string;
  field_path: string;
  participants: string[]; // change ids, sorted
}
export function openRecords(d: RealSidecar): Rec[] {
  const recs = q<{ conflict_id: string; entity_id: string; field_path: string }>(
    d,
    "SELECT conflict_id, entity_id, field_path FROM conflicts WHERE status = 'unresolved' ORDER BY entity_id, field_path",
  );
  return recs.map((r) => ({
    entity_id: r.entity_id,
    field_path: r.field_path,
    participants: q<{ change_id: string }>(d, "SELECT change_id FROM conflict_participants WHERE conflict_id = ?", r.conflict_id)
      .map((p) => p.change_id)
      .sort(),
  }));
}
const recKey = (r: Rec): string => `${r.entity_id}|${r.field_path}|${r.participants.join(",")}`;
export const openKeys = (d: RealSidecar): string[] => openRecords(d).map(recKey).sort();

/** The calendar rows a device holds, compared by meaning (no clocks, no local ids). */
export function rows(d: RealSidecar) {
  return {
    calendars: q(d, "SELECT calendar_id, title, color FROM calendars ORDER BY calendar_id"),
    events: q(
      d,
      `SELECT event_id, calendar_id, title, description, all_day, start_date, end_date, start_wall, end_wall, tz_id,
              utc_start_ms, utc_end_ms FROM events ORDER BY event_id`,
    ),
    series: q(d, "SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id"),
    overrides: q(
      d,
      `SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms
       FROM occurrence_overrides ORDER BY series_id, recurrence_id`,
    ),
    reminders: q<any>(d, "SELECT member_id, entity_id, minutes_before, enabled, at_time FROM reminders ORDER BY member_id").map((r) => ({
      ...r,
      enabled: r.enabled === null ? 1 : r.enabled,
      at_time: r.at_time ?? null,
    })),
  };
}
export const stateOf = (d: RealSidecar) => ({ ...rows(d), open: openKeys(d) });

export function expectSameState(t: Trio, label: string): void {
  const [sa, sb, sc] = [stateOf(t.a), stateOf(t.b), stateOf(t.c)];
  expect(sb, `${label}: B holds what A holds`).toEqual(sa);
  expect(sc, `${label}: C holds what A holds`).toEqual(sa);
}
/** R5 while a record is OPEN: identical open records on every device (F1 = 1a: the rows of the open entity may differ). */
export function expectSameRecords(ds: RealSidecar[], label: string): void {
  const first = openKeys(ds[0]!);
  for (const d of ds.slice(1)) expect(openKeys(d), `${label}: ${d.name} holds the records ${ds[0]!.name} holds`).toEqual(first);
}
/** Rows and records of every device with the rows of ONE series (series row, base event row, its reminders,
 *  its date overrides) left out: those are the OPEN entity, where each device keeps its own value (F1 = 1a, 7.3). */
export function stateWithoutSeries(d: RealSidecar, sid: string, baseEventId: string) {
  const s = stateOf(d);
  return {
    ...s,
    events: s.events.filter((e: any) => e.event_id !== baseEventId),
    series: s.series.filter((x: any) => x.series_id !== sid),
    overrides: s.overrides.filter((o: any) => o.series_id !== sid),
    reminders: s.reminders.filter((r: any) => r.entity_id !== baseEventId),
  };
}
export function expectSameStateWithoutSeries(t: Trio, sid: string, baseEventId: string, label: string): void {
  const sa = stateWithoutSeries(t.a, sid, baseEventId);
  expect(stateWithoutSeries(t.b, sid, baseEventId), `${label}: B holds what A holds (open series left out)`).toEqual(sa);
  expect(stateWithoutSeries(t.c, sid, baseEventId), `${label}: C holds what A holds (open series left out)`).toEqual(sa);
}
/** Rows and records with the rows of the named appointments (the OPEN entities, F1 = 1a) left out. */
export function expectSameStateWithoutEntities(ds: RealSidecar[], entityIds: string[], label: string): void {
  const strip = (d: RealSidecar) => {
    const s = stateOf(d);
    return {
      ...s,
      events: s.events.filter((e: any) => !entityIds.includes(e.event_id)),
      reminders: s.reminders.filter((r: any) => !entityIds.includes(r.entity_id)),
    };
  };
  const first = strip(ds[0]!);
  for (const d of ds.slice(1)) expect(strip(d), `${label}: ${d.name} holds what ${ds[0]!.name} holds (open entities left out)`).toEqual(first);
}
export function expectSameRowsAndRecords(ds: RealSidecar[], label: string): void {
  const first = stateOf(ds[0]!);
  for (const d of ds.slice(1)) expect(stateOf(d), `${label}: ${d.name} holds what ${ds[0]!.name} holds`).toEqual(first);
}

export function changesOf(d: RealSidecar, entityId: string, field?: string) {
  return q<{ change_id: string; device_id: string; entity_type: string; field_path: string; operation: string; payload: string }>(
    d,
    `SELECT change_id, device_id, entity_type, field_path, operation, payload FROM changes
     WHERE entity_id = ? ${field === undefined ? "" : "AND field_path = ?"} ORDER BY device_id, local_seq`,
    ...(field === undefined ? [entityId] : [entityId, field]),
  ).map((r) => ({ ...r, payloadObj: JSON.parse(r.payload) as any }));
}
export const changeCount = (d: RealSidecar): number => q<{ n: number }>(d, "SELECT COUNT(*) n FROM changes")[0]!.n;

// ---------------------------------------------------------------------------------------------
// user-level actions

export interface Seeded {
  evId: string;
  sid: string;
  memberId: string;
}
/** A creates a weekly appointment with a 10 minute reminder; everything reaches B and C. */
export async function seedSeries(t: Trio, opts: { rule?: string; settle?: (t: Trio) => Promise<void> } = {}): Promise<Seeded> {
  const ev = await t.a.rpc("create_event", {
    input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: opts.rule ?? RULE0 },
  });
  await t.a.rpc("set_reminder", { event_id: ev.id, minutes_before: 10, enabled: true });
  await (opts.settle ?? settleLine)(t);
  const sid = (await t.c.rpc("list_series"))[0].seriesId as string;
  const memberId = q<{ member_id: string }>(t.c, "SELECT member_id FROM reminders WHERE entity_id = ?", ev.id)[0]!.member_id;
  return { evId: ev.id as string, sid, memberId };
}

/** Plain one-off appointment created by A and delivered to all. */
export async function seedPlain(t: Trio, title = "Plain"): Promise<string> {
  const ev = await t.a.rpc("create_event", {
    input: { title, description: "", startMs: START, endMs: START + HOUR, allDay: false },
  });
  await settleLine(t);
  return ev.id as string;
}

const idOf = (e: { event_id?: string; id?: string }): string => (e.event_id ?? e.id)!;
export async function editEvent(
  d: RealSidecar,
  id: string,
  patch: { title?: string; description?: string },
): Promise<any> {
  const evs = (await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[];
  const cur = evs.find((e) => idOf(e) === id);
  if (!cur) throw new Error(`${d.name}: no event ${id} to edit`);
  return d.rpc("update_event", {
    id,
    input: {
      title: patch.title ?? cur.title,
      description: patch.description ?? cur.description,
      startMs: cur.startMs,
      endMs: cur.endMs,
      allDay: cur.allDay,
    },
  });
}
export const setReminder = (d: RealSidecar, evId: string, minutes: number, enabled = true) =>
  d.rpc("set_reminder", { event_id: evId, minutes_before: minutes, enabled });

export async function listConflicts(d: RealSidecar): Promise<Array<{ conflict_id: string; entity_id: string; field_path: string; participant_count: number }>> {
  return (await d.rpc("list_conflicts", {})).conflicts;
}
export async function conflictFor(d: RealSidecar, entityId: string, field: string) {
  const hit = (await listConflicts(d)).filter((c) => c.entity_id === entityId && c.field_path === field);
  expect(hit, `${d.name}: exactly one open conflict about ${entityId} ${field}`).toHaveLength(1);
  return hit[0]!;
}
export const detailOf = (d: RealSidecar, conflictId: string) => d.rpc("conflict_detail", { conflict_id: conflictId });

/** The participant (candidate) of a record that was written by `author`. */
export async function candidateBy(d: RealSidecar, conflictId: string, author: RealSidecar) {
  const det = await detailOf(d, conflictId);
  const hit = det.candidates.filter((c: any) => c.device_id === author.deviceId);
  expect(hit.length, `${d.name}: a candidate written by ${author.name} in ${conflictId}`).toBeGreaterThan(0);
  return hit[hit.length - 1];
}
export async function keepMine(d: RealSidecar, conflictId: string) {
  return d.rpc("resolve_conflict", { conflict_id: conflictId, option: { kind: "keep_mine" } });
}
export async function keepVersionOf(d: RealSidecar, conflictId: string, author: RealSidecar) {
  const cand = await candidateBy(d, conflictId, author);
  return d.rpc("resolve_conflict", { conflict_id: conflictId, option: { kind: "keep_theirs", change_id: cand.change_id } });
}
export async function noOpenConflicts(t: Trio, label: string): Promise<void> {
  for (const d of t.all) {
    expect(openKeys(d), `${label}: ${d.name} has no open conflict`).toEqual([]);
    expect((await d.rpc("list_conflicts", {})).total_unresolved, `${label}: ${d.name} shows none`).toBe(0);
  }
}

export const sepIdOf = (sid: string, rid: string): string =>
  "evt-sep-" + createHash("sha256").update(`tide-sep-v1|${sid}|${rid}`).digest("hex").slice(0, 32);

export const FORBIDDEN_WORDS = /\b(identity|sequence|clock|participant|hash|orphan|override|tombstone)\b/i;

/** Titles of the appointments a device holds, sorted. */
export async function titlesOf(d: RealSidecar): Promise<string[]> {
  return ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => `${idOf(e)}=${e.title}`).sort();
}
export const hasEvent = (d: RealSidecar, id: string): boolean => q(d, "SELECT 1 FROM events WHERE event_id = ?", id).length === 1;
export const hasSeries = (d: RealSidecar, sid: string): boolean => q(d, "SELECT 1 FROM series WHERE series_id = ?", sid).length === 1;
export const eventTitle = (d: RealSidecar, id: string): string | null => q<any>(d, "SELECT title FROM events WHERE event_id = ?", id)[0]?.title ?? null;
export const ruleOf = (d: RealSidecar, sid: string): string | null => q<any>(d, "SELECT recurrence_rule r FROM series WHERE series_id = ?", sid)[0]?.r ?? null;
export const reminderMinutes = (d: RealSidecar, evId: string): number[] =>
  q<any>(d, "SELECT minutes_before m FROM reminders WHERE entity_id = ? ORDER BY member_id", evId).map((r) => r.m);
export const sepEvents = (d: RealSidecar): string[] =>
  q<any>(d, "SELECT event_id FROM events WHERE event_id LIKE 'evt-sep-%' ORDER BY event_id").map((r) => r.event_id);
