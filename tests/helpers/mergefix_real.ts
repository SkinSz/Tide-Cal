// Shared bits for the merge-fix tests (tests/mergefix_*.test.ts). Not a test file. Independent test author.
// Rigs and readers come from r53_real.ts / batchb_real.ts / real_sidecar.ts / a1_real.ts unchanged.
// Expected values come from DC-12 R1 / TR-9..TR-11 (+ the 2026-12-07 lead rulings), DC-01 3.5 f, DC-04 4.3 f and from what
// the user sees (the calendar draws a series by expanding its rule and then applying the date rows), never from the code.
import { expect } from "vitest";
import { expandOccurrences } from "../../src/domain/recurrence_conflicts.ts";
import { RealSidecar } from "../real_sidecar.ts";
import { q, stopKeep, startAgain, openDb, START, HOUR, RULE0, RID_1, sepIdOf, sepEvents, openKeys, syncWith, pairDevices } from "./r53_real.ts";
import { buildDebugBundle, removeDebugBundle, limitEnv, type Limits } from "./batchb_real.ts";

export * from "./r53_real.ts";
export * from "./r53_conf.ts";
export { buildDebugBundle, removeDebugBundle, limitEnv };
export const TZ = "Europe/Berlin";
export const RID_2 = "20270201T090000";
export const RID_3 = "20270208T090000";
export const RULE_WEEKLY6 = "FREQ=WEEKLY;BYDAY=MO;COUNT=6";
export const RULE_TUESDAYS = "FREQ=WEEKLY;BYDAY=TU;COUNT=10";
export const NOTE = "base note";
export const T = 900_000;
/** 26 Jan 2027, 15:00 Berlin (CET = UTC+1). */
export const TUE_15 = Date.UTC(2027, 0, 26, 14, 0);
export const BIG: Limits = { NOTES: 100_000 };

export async function start(name: string, bundle: string, live: RealSidecar[], limits: Limits = {}): Promise<RealSidecar> {
  const d = new RealSidecar(name, bundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300", ...limitEnv(limits) });
  live.push(d); d.start(); await d.ready(); return d;
}
export async function restart(d: RealSidecar, limits: Limits = {}): Promise<void> { await stopKeep(d); Object.assign(d.extraEnv, limitEnv(limits)); d.stderr.length = 0; await startAgain(d); }
export async function mesh(ds: RealSidecar[], rounds = 3): Promise<void> {
  for (let r = 0; r < rounds; r++) for (const x of ds) for (const y of ds) if (x !== y) await syncWith(x, y);
}
export const ev = (title: string, description = "", extra: Record<string, unknown> = {}) => ({ title, description, startMs: START, endMs: START + HOUR, allDay: false, ...extra });
export const idOf = async (d: RealSidecar, title: string): Promise<string> =>
  (((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).find((e) => e.title === title) as any).id as string;

export interface Chip { title: string; start: string; end: string }
const w16 = (s: string | null | undefined): string => (s ?? "").slice(0, 16);
/** What the calendar draws on `d`: every appointment row, a series expanded by its rule with the date rows applied (cancelled dates draw nothing). */
const BERLIN = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** "YYYY-MM-DDTHH:MM" in Berlin time from epoch ms (the stored start_wall column holds only the time of day). */
const wallFromMs = (ms: number): string => BERLIN.format(new Date(ms)).replace(" ", "T");
export function visible(d: RealSidecar): string[] {
  const evs = q<any>(d, "SELECT event_id, title, all_day, start_date, utc_start_ms FROM events");
  const sers = q<any>(d, "SELECT series_id, base_event_id, recurrence_rule FROM series");
  const ovs = q<any>(d, "SELECT series_id, recurrence_id, cancelled, title, start_wall FROM occurrence_overrides");
  const out: string[] = [];
  for (const e of evs) {
    const s = sers.find((x) => x.base_event_id === e.event_id);
    const base = e.all_day ? `${e.start_date}T00:00` : wallFromMs(e.utc_start_ms);
    if (!s) { out.push(`${e.title}|${e.all_day ? e.start_date : base}`); continue; }
    let occ: string[] = [];
    try { occ = expandOccurrences({ series_id: s.series_id, base_start_wall: `${base}:00`, tz_id: "", recurrence_rule: s.recurrence_rule }, "20260101T000000", "20291231T235959"); } catch { occ = []; }
    for (const id of occ) {
      const o = ovs.find((x) => x.series_id === s.series_id && x.recurrence_id === id);
      if (o?.cancelled) continue;
      const wall = o?.start_wall ? w16(o.start_wall) : `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}`;
      out.push(`${o?.title ?? e.title}|${e.all_day ? wall.slice(0, 10) : wall}`);
    }
  }
  return out.sort();
}
export const expectSameVisible = (ds: RealSidecar[], label: string): void => {
  const first = visible(ds[0]!);
  for (const d of ds.slice(1)) expect(visible(d), `${label}: ${d.name} draws what ${ds[0]!.name} draws`).toEqual(first);
};
export const allEvents = async (d: RealSidecar): Promise<any[]> => (await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[];
export const sepRow = (d: RealSidecar, id: string) => q<any>(d, "SELECT event_id, title, description, all_day, utc_start_ms, utc_end_ms, start_wall FROM events WHERE event_id = ?", id)[0];
export const rowsOf = (d: RealSidecar) => ({
  events: q(d, "SELECT event_id, title, description, all_day, start_wall, end_wall, utc_start_ms, utc_end_ms FROM events ORDER BY event_id"),
  series: q(d, "SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id"),
  reminders: q(d, "SELECT member_id, entity_id, minutes_before, enabled, at_time FROM reminders ORDER BY member_id"),
  overrides: q(d, "SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id FROM occurrence_overrides ORDER BY series_id, recurrence_id"),
});
export function expectSameRows(ds: RealSidecar[], label: string): void {
  const first = rowsOf(ds[0]!);
  for (const d of ds.slice(1)) expect(rowsOf(d), `${label}: ${d.name} holds the rows ${ds[0]!.name} holds`).toEqual(first);
}
export const seriesIdOf = async (d: RealSidecar, baseId: string): Promise<string> =>
  ((await d.rpc("list_series")) as any[]).find((s) => s.baseEventId === baseId).seriesId as string;
export { RealSidecar, q, stopKeep, startAgain, openDb, START, HOUR, RULE0, RID_1, sepIdOf, sepEvents, openKeys, syncWith, pairDevices };
