// Tide batch A1 (TD-070): dates that no longer fit a changed repeat rule become their own appointment
// (design-A1 r3 section 8; DC-12 R1). Separation is a pure function of STORED changes and only ever grows:
//   * a date (override of recurrence id `rid`) is SEPARATED iff some stored rule change or base-start change R excludes
//     `rid` (evaluated with the rule and start valid in R's causal past) and R is not causally before one of the
//     date's own changes O (O made after seeing R is an ordinary date);
//   * the separate appointment has the id `evt-sep-<hash>` and is created as a local consequence (no change record),
//     identically on every device, from: the base appointment's values in the causal past of the anchor R* (the
//     excluding R with the lowest change id), the date's own changes, and changes made on the appointment's own id;
//   * the date's changes are candidates of the appointment's fields (8.4), a series delete that saw the date and the
//     rule change is a delete candidate of the appointment (8.5), a cancel of the date is one too.
import { createHash } from "node:crypto";
import type { ChangeRecord } from "../sync/change_record.ts";
import { expandOccurrences, parseRule } from "../domain/recurrence_conflicts.ts";
import {
  candidatesOf,
  covers,
  creatingChange,
  mkDefault,
  mkRemove,
  mkValueCand,
  reconcileEventGroup,
  reminderValue,
  scheduleValue,
  type Cand,
  type Ctx,
  type Hist,
} from "./conflict_state.ts";

export interface SepInfo {
  seriesId: string;
  rid: string;
  baseId: string;
  sepId: string;
  anchor: ChangeRecord;
  /** false: a date that was only cancelled disappears without an appointment (N4(a)) */
  appointment: boolean;
}

export function sepIdFor(seriesId: string, rid: string): string {
  return "evt-sep-" + createHash("sha256").update(`tide-sep-v1|${seriesId}|${rid}`).digest("hex").slice(0, 32);
}
const memberIdFor = (sepId: string, baseMember: string): string =>
  "rem-sep-" + createHash("sha256").update(`${sepId}|${baseMember}`).digest("hex").slice(0, 32);

const byId = (a: ChangeRecord, b: ChangeRecord): number => (a.change_id < b.change_id ? -1 : a.change_id > b.change_id ? 1 : 0);
const maximal = (xs: ChangeRecord[]): ChangeRecord[] => xs.filter((x) => !xs.some((y) => covers(y, x))).sort(byId);

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}
function wallStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** "YYYYMMDDTHHMMSS" (recurrence id) or "YYYY-MM-DDTHH:MM[:SS]" (override wall) to a local epoch ms. */
function wallToMs(s: string): number | null {
  const a = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(s) ?? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!a) return null;
  return new Date(+a[1]!, +a[2]! - 1, +a[3]!, +a[4]!, +a[5]!, a[6] ? +a[6] : 0).getTime();
}

const startOf = (c: ChangeRecord): number | null => {
  const v = (c.payload as { value?: { startMs?: unknown } }).value;
  return v && typeof v.startMs === "number" ? v.startMs : null;
};
const ruleOf = (c: ChangeRecord): string | null => {
  const v = (c.payload as { value?: unknown }).value;
  return typeof v === "string" ? v : null;
};

const planMemo = new WeakMap<Hist, Map<string, SepInfo[]>>();

/** The separated dates of series `sid` (pure function of the stored changes). */
export function separatedDates(h: Hist, sid: string): SepInfo[] {
  let memo = planMemo.get(h);
  if (memo === undefined) planMemo.set(h, (memo = new Map()));
  const hit = memo.get(sid);
  if (hit !== undefined) return hit;
  // Parents first, in a loop: compute asks whether the base is a listed separate appointment, and a forged chain or ring
  // of series must not recurse. In a ring every series meets the empty placeholder, so none of them lists a date.
  const chain: string[] = [];
  for (let s: string | undefined = sid; s !== undefined && !memo.has(s); s = parentSeries(h, s)) {
    memo.set(s, []);
    chain.push(s);
  }
  for (const s of chain.reverse()) memo.set(s, compute(h, s));
  return memo.get(sid)!;
}

/** The series whose separated date is the base appointment of `sid`. */
function parentSeries(h: Hist, sid: string): string | undefined {
  const c = creatingChange(h, sid, true);
  const base = c === null ? "" : (c.payload as { base_event_id: string }).base_event_id;
  return base.startsWith("evt-sep-") ? h.sepIndex(sepIdFor).get(base)?.seriesId : undefined;
}

function compute(h: Hist, sid: string): SepInfo[] {
  // DC-12 R1: only stored changes that pass today's receive validation take part (no borrowing from invalid records)
  if (!h.changes(sid).some((c) => c.entity_type === "occurrence_override" && c.operation === "set")) return []; // cheap exit before any validation
  const creating = creatingChange(h, sid, true);
  if (creating === null) return [];
  const baseId = (creating.payload as { base_event_id: string }).base_event_id;
  // a base that is itself a separate appointment counts only while its own date is listed (DC-12 TR-10)
  if (baseId.startsWith("evt-sep-") && sepInfoOf(h, baseId) === null) return [];
  const sc = h.validChanges(sid);
  const ovs = sc.filter((c) => c.entity_type === "occurrence_override" && c.operation === "set");
  if (ovs.length === 0) return [];
  const ruleChanges = sc.filter((c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && c.operation === "set" && ruleOf(c) !== null);
  const startChanges = h
    .validChanges(baseId)
    .filter((c) => c.entity_type === "event" && c.operation === "set" && (c.field_path === "schedule" || c.field_path === "event") && startOf(c) !== null);
  if (ruleChanges.length === 0 || startChanges.length === 0) return [];
  const RS = [...ruleChanges, ...startChanges];
  const expMemo = new Map<string, Set<string>>();
  const expansion = (rule: string, startMs: number): Set<string> => {
    const key = `${rule}|${startMs}`;
    let s = expMemo.get(key);
    if (s === undefined) {
      const wall = wallStr(startMs);
      const pr = parseRule(rule);
      const baseYear = +wall.slice(0, 4);
      const endYear = pr.until ? Math.max(baseYear, +pr.until.slice(0, 4)) + 1 : baseYear + 10;
      s = new Set(expandOccurrences({ series_id: sid, base_start_wall: wall, tz_id: "", recurrence_rule: rule }, `${baseYear}0101T000000`, `${endYear}1231T235959`));
      expMemo.set(key, s);
    }
    return s;
  };
  // A rule change with no valid start in its causal past, or a start change with no valid rule in its past, decides
  // nothing (null): no whole-set fallback, so a verdict never depends on later arrivals (design B r5.3, N1).
  const expOf = new Map<string, Set<string> | null>();
  const expansionAt = (R: ChangeRecord): Set<string> | null => {
    let e = expOf.get(R.change_id);
    if (e === undefined) {
      const isRule = R.entity_type === "series";
      const pastRules = isRule ? [R] : maximal(ruleChanges.filter((y) => covers(R, y)));
      const pastStarts = isRule ? maximal(startChanges.filter((y) => covers(R, y))) : [R];
      e = pastRules[0] === undefined || pastStarts[0] === undefined ? null : expansion(ruleOf(pastRules[0])!, startOf(pastStarts[0])!);
      expOf.set(R.change_id, e);
    }
    return e;
  };
  // DC-12 R1: a start change with no valid rule in its past is judged, per date change o, with the lowest-id maximal valid
  // rule in o's past; only if its past holds a valid whole-appointment record of the base (an evt-sep- base: always)
  const wholeOf = new Map<string, boolean>();
  const holdsWhole = (R: ChangeRecord): boolean => {
    let w = wholeOf.get(R.change_id);
    if (w === undefined) {
      w =
        baseId.startsWith("evt-sep-") ||
        h.validChanges(baseId).some((y) => y.entity_type === "event" && y.field_path === "event" && y.operation === "set" && (y.change_id === R.change_id || covers(R, y)));
      wholeOf.set(R.change_id, w);
    }
    return w;
  };
  const ruleSeenBy = (R: ChangeRecord, o: ChangeRecord): Set<string> | null => {
    if (R.entity_type === "series" || !holdsWhole(R)) return null;
    const r = maximal(ruleChanges.filter((y) => covers(o, y)))[0];
    return r === undefined ? null : expansion(ruleOf(r)!, startOf(R)!);
  };
  const rids = new Set<string>();
  for (const o of ovs) {
    const m = /^overrides\.([^.]+)\./.exec(o.field_path);
    if (m) rids.add(m[1]!);
  }
  const out: SepInfo[] = [];
  for (const rid of [...rids].sort()) {
    const mine = ovs.filter((o) => o.field_path.startsWith(`overrides.${rid}.`));
    const ex = RS.filter((R) =>
      mine.some((o) => {
        if (covers(o, R)) return false;
        const e = expansionAt(R) ?? ruleSeenBy(R, o);
        return e !== null && !e.has(rid);
      }),
    ).sort(byId);
    if (ex.length === 0) continue;
    const perField = new Map<string, ChangeRecord[]>();
    for (const o of mine) {
      const f = o.field_path.slice(`overrides.${rid}.`.length);
      perField.set(f, [...(perField.get(f) ?? []), o]);
    }
    let content = false;
    for (const [f, cs] of perField) if (f !== "cancelled" && maximal(cs).length > 0) content = true;
    out.push({ seriesId: sid, rid, baseId, sepId: sepIdFor(sid, rid), anchor: ex[0]!, appointment: content });
  }
  return out;
}

/** Info of the separate appointment `id`, or null when `id` is not (or not yet) one. */
export function sepInfoOf(h: Hist, id: string): SepInfo | null {
  if (!id.startsWith("evt-sep-")) return null;
  const e = h.sepIndex(sepIdFor).get(id);
  if (e === undefined) return null;
  return separatedDates(h, e.seriesId).find((s) => s.rid === e.rid && s.appointment) ?? null;
}

// ---------------------------------------------------------------------------------------------
// inherited values (layer L0), read in the causal past of the anchor

interface Base {
  title: string;
  description: string;
  allDay: boolean;
  length: number;
}
const baseMemo = new WeakMap<ChangeRecord, Base>();
function baseAt(h: Hist, info: SepInfo): Base {
  const hit = baseMemo.get(info.anchor);
  if (hit !== undefined) return hit;
  const pick = (field: string): Cand | undefined => {
    const cs = candidatesOf(h, info.baseId, field).filter(
      (x) => !x.entityRemove && h.valid(x.c) && (x.c.change_id === info.anchor.change_id || covers(info.anchor, x.c)),
    );
    const live = cs.filter((x) => !cs.some((y) => y !== x && covers(y.c, x.c))).sort((a, b) => byId(a.c, b.c));
    return live[0];
  };
  const sched = pick("schedule")?.value as { startMs: number; endMs: number; allDay: boolean } | undefined;
  const b: Base = {
    title: (pick("title")?.value as string | undefined) ?? "",
    description: (pick("description")?.value as string | undefined) ?? "",
    allDay: sched?.allDay === true,
    length: sched ? sched.endMs - sched.startMs : 3_600_000,
  };
  baseMemo.set(info.anchor, b);
  return b;
}

function ridStart(info: SepInfo, b: Base): number {
  const ms = wallToMs(info.rid) ?? 0;
  if (!b.allDay) return ms;
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function scheduleFrom(info: SepInfo, b: Base, startWall: string | undefined, endWall: string | undefined): unknown {
  let start = ridStart(info, b);
  if (startWall !== undefined) {
    const ms = wallToMs(startWall);
    if (ms !== null) {
      const d = new Date(ms);
      start = b.allDay ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() : ms;
    }
  }
  let end = start + b.length;
  if (endWall !== undefined) {
    const ms = wallToMs(endWall);
    if (ms !== null && ms >= start) end = ms;
  }
  return scheduleValue({ startMs: start, endMs: end, allDay: b.allDay });
}

export interface SepDefaults {
  fields: Map<string, Cand>;
  /** base member id (without prefix) of the copy -> default reminder candidate; keyed by the NEW member id */
  members: Map<string, Cand>;
}
const defaultsMemo = new WeakMap<ChangeRecord, SepDefaults>();
export function sepDefaults(h: Hist, info: SepInfo): SepDefaults {
  const hit = defaultsMemo.get(info.anchor);
  if (hit !== undefined && (hit as unknown as { sepId?: string }).sepId === info.sepId) return hit;
  const b = baseAt(h, info);
  const fields = new Map<string, Cand>();
  fields.set("title", mkDefault(info.anchor, b.title));
  fields.set("description", mkDefault(info.anchor, b.description));
  fields.set("schedule", mkDefault(info.anchor, scheduleFrom(info, b, undefined, undefined)));
  const members = new Map<string, Cand>();
  const perMember = new Map<string, ChangeRecord[]>();
  for (const c of h.validChanges(info.baseId)) {
    if (c.entity_type !== "reminder" || !c.field_path.startsWith("reminders.")) continue;
    if (!(c.change_id === info.anchor.change_id || covers(info.anchor, c))) continue;
    perMember.set(c.field_path, [...(perMember.get(c.field_path) ?? []), c]);
  }
  for (const [field, cs] of perMember) {
    const top = maximal(cs)[0];
    if (top === undefined || top.operation === "member_remove") continue;
    const v = reminderValue((top.payload as { value?: never }).value);
    members.set(memberIdFor(info.sepId, field.slice("reminders.".length)), mkDefault(info.anchor, v));
  }
  const d: SepDefaults & { sepId: string } = { fields, members, sepId: info.sepId };
  defaultsMemo.set(info.anchor, d);
  return d;
}

// ---------------------------------------------------------------------------------------------
// the date's changes and the series delete as candidates of the appointment (8.4, 8.5)

export function sepCandidates(h: Hist, info: SepInfo, field: string): Cand[] {
  const b = baseAt(h, info);
  const sc = h.validChanges(info.seriesId);
  const prefix = `overrides.${info.rid}.`;
  const mine = sc.filter((o) => o.entity_type === "occurrence_override" && o.operation === "set" && o.field_path.startsWith(prefix));
  const out: Cand[] = [];
  if (field === "title") {
    for (const o of mine) {
      const v = (o.payload as { value?: unknown }).value;
      if (o.field_path === `${prefix}title` && typeof v === "string") out.push(mkValueCand(v, o, { value: v }, "override"));
    }
  } else if (field === "schedule") {
    for (const o of mine) {
      const f = o.field_path.slice(prefix.length);
      if (f !== "start_wall" && f !== "end_wall" && f !== "tz_id") continue;
      const past = mine.filter((x) => x.change_id === o.change_id || covers(o, x));
      const latest = (name: string): string | undefined => {
        const m = maximal(past.filter((x) => x.field_path === `${prefix}${name}`))[0];
        const v = m && (m.payload as { value?: unknown }).value;
        return typeof v === "string" ? v : undefined;
      };
      const value = scheduleFrom(info, b, latest("start_wall"), latest("end_wall"));
      out.push(mkValueCand(value, o, { value }, "override"));
    }
  }
  // 8.4: cancelled=true on the date is a whole-appointment remove candidate of its appointment
  for (const o of mine) {
    if (
      o.field_path === `${prefix}cancelled` &&
      (o.payload as { value?: unknown }).value === true &&
      !mine.some((u) => u.field_path === `${prefix}cancelled` && (u.payload as { value?: unknown }).value === false && covers(u, o))
    ) {
      out.push(mkRemove(o, "cancel"));
    }
  }
  for (const d of sc) {
    if (d.entity_type === "series" && d.field_path === "*" && d.operation === "remove" && covers(d, info.anchor) && mine.every((o) => covers(d, o))) {
      out.push(mkRemove(d, "series-delete"));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// reconcile (rows)

function forceOverrideRow(cx: Ctx, info: SepInfo): void {
  const { db } = cx;
  if (db.prepare("SELECT 1 FROM series WHERE series_id = ?").get(info.seriesId) === undefined) return;
  const row = db
    .prepare("SELECT cancelled, title, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?")
    .get(info.seriesId, info.rid) as Record<string, unknown> | undefined;
  if (row === undefined) {
    db.prepare("INSERT INTO occurrence_overrides (series_id, recurrence_id, cancelled, updated_hlc) VALUES (?, ?, 1, ?)").run(
      info.seriesId,
      info.rid,
      info.anchor.hlc_timestamp,
    );
    return;
  }
  if (row.cancelled !== 1 || row.title !== null || row.start_wall !== null || row.end_wall !== null || row.tz_id !== null || row.utc_start_ms !== null || row.utc_end_ms !== null) {
    db.prepare(
      "UPDATE occurrence_overrides SET cancelled = 1, title = NULL, start_wall = NULL, end_wall = NULL, tz_id = NULL, utc_start_ms = NULL, utc_end_ms = NULL WHERE series_id = ? AND recurrence_id = ?",
    ).run(info.seriesId, info.rid);
  }
}

/** Rows of the separated dates: the series stops drawing them, their own appointments follow history. */
export function reconcileSeparation(cx: Ctx, _sid: string, list: SepInfo[]): void {
  for (const info of list) {
    if (cx.mutate !== undefined) forceOverrideRow(cx, info);
    // the group, not only the event: a repeat made on the separate appointment disputes the cancel of its date too
    if (info.appointment) reconcileEventGroup(cx, info.sepId);
  }
}
