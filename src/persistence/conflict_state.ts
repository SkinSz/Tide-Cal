// Tide batch A1 (TD-070): conflict state as a pure function of STORED history (design-A1 r3, sections 3, 4, 6).
//
// Everything here is derived from the rows of `changes` of one device:
//   * the candidates of a conflict entity E = (entity_id, field_path): every stored change on E, every stored whole-entity
//     remove of that entity, and (for an event) every whole-event set projected to the field (section 3);
//   * the participants M(E) = the candidates no other candidate dominates (arrival order never matters);
//   * E is OPEN iff |M(E)| >= 2 and the participants do not all hold the same value;
//   * the `conflicts` / `conflict_participants` rows are a materialised view of M(E), recomputed whenever a change is
//     stored (never accumulated), and an open record that no longer qualifies is closed;
//   * the calendar rows follow the same history (the row invariant, 6.1(b)): a field that is not open holds the value of
//     its participant; a field that is open is left alone (every device keeps its own value, F1).
// Row writes go through the shared entity mutator (sync_service.ts makeEntityMutator) so a remote apply, the start-up
// back-fill and a local resolution write rows in exactly one way. With no mutator only the records are maintained.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { validateChangeRecord, type ChangeRecord } from "../sync/change_record.ts";
import { checkRecordLimits } from "../sync/record_limits.ts";
import type { EntityMutator, MutateResult } from "./database.ts";
import { prep } from "./prepared.ts";
import { reconcileSeparation, sepIdFor, sepInfoOf, sepCandidates, sepDefaults, separatedDates, type SepInfo } from "./separation.ts";

type Db = Database.Database;

export const PROJECTED_FIELDS = ["title", "description", "schedule"] as const;
const DELETED_KEY = "\u0000deleted";

// ---------------------------------------------------------------------------------------------
// this device

const selfByDb = new WeakMap<object, string>();
/** The device id of the owner of `db` (set by EventCore / the sync engine). Unknown = nothing is "own". */
export function registerSelfDevice(db: Db, deviceId: string): void {
  selfByDb.set(db, deviceId);
}
export function selfDeviceOf(db: Db): string {
  return selfByDb.get(db) ?? "";
}

// ---------------------------------------------------------------------------------------------
// history access (one instance per top-level operation: no changes are inserted while it is alive)

const sepIndexByDb = new WeakMap<object, { rowid: number; changeId: string; map: Map<string, { seriesId: string; rid: string }> }>();

export class Hist {
  private byEntity = new Map<string, ChangeRecord[]>();
  private sepIndexCache: Map<string, { seriesId: string; rid: string }> | null = null;
  private validMemo = new Map<string, boolean>();
  private fitsMemo = new Map<string, boolean>();
  constructor(readonly db: Db) {}
  /** DC-12 R1: the stored change would pass today's receive validation (structure, then DC-01 3.5 limits). */
  valid(c: ChangeRecord): boolean {
    let v = this.validMemo.get(c.change_id);
    if (v === undefined) {
      try {
        validateChangeRecord(c);
        v = true;
      } catch {
        v = false;
      }
      this.validMemo.set(c.change_id, v);
    }
    return v;
  }
  /** DC-01 3.5 f: the stored change passes the size and field limits (the repair test; an id-format breach cannot be repaired by a new record). */
  fits(c: ChangeRecord): boolean {
    let v = this.fitsMemo.get(c.change_id);
    if (v === undefined) this.fitsMemo.set(c.change_id, (v = checkRecordLimits(c, { ids: false }) === null));
    return v;
  }
  validChanges(entityId: string): ChangeRecord[] {
    return this.changes(entityId).filter((c) => this.valid(c));
  }
  changes(entityId: string): ChangeRecord[] {
    let v = this.byEntity.get(entityId);
    if (v === undefined) {
      const rows = prep(this.db,

          `SELECT change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload,
                  hlc_timestamp, causality_clock, schema_version FROM changes WHERE entity_id = ? ORDER BY rowid`,
        )
        .all(entityId) as Array<Record<string, unknown>>;
      v = rows.map(parseRow);
      this.byEntity.set(entityId, v);
    }
    return v;
  }
  /** separate-appointment id -> (series, recurrence id), from the stored date changes. */
  sepIndex(hash: (seriesId: string, rid: string) => string): Map<string, { seriesId: string; rid: string }> {
    if (this.sepIndexCache === null) {
      // Kept per database and extended by the rows stored after the last look (a rowid range, no scan of the old rows):
      // sepInfoOf runs from targetWasDeleted once per set-aside row. If the row the cache ended at is gone or replaced
      // (compaction), it is rebuilt. Stale extra entries are harmless: sepInfoOf re-derives the verdict from the changes.
      let kept = sepIndexByDb.get(this.db);
      if (kept !== undefined && (prep(this.db, "SELECT change_id || '|' || hlc_timestamp AS c FROM changes WHERE rowid = ?").get(kept.rowid) as { c: string } | undefined)?.c !== kept.changeId) kept = undefined;
      const m = kept?.map ?? new Map<string, { seriesId: string; rid: string }>();
      const rows = prep(
        this.db,
        "SELECT DISTINCT entity_id, field_path FROM changes NOT INDEXED WHERE rowid > ? AND entity_type = 'occurrence_override'",
      ).all(kept?.rowid ?? 0) as Array<{ entity_id: string; field_path: string }>;
      for (const r of rows) {
        const mm = /^overrides\.([^.]+)\./.exec(r.field_path);
        if (mm) m.set(hash(r.entity_id, mm[1]!), { seriesId: r.entity_id, rid: mm[1]! });
      }
      // the row before the newest: the newest can be a record that is being set aside, and its row is rolled back.
      // With the time stamp: a refused save gives its row and change numbers back, and the next save uses them again
      const last = prep(this.db, "SELECT rowid AS r, change_id || '|' || hlc_timestamp AS c FROM changes ORDER BY rowid DESC LIMIT 1 OFFSET 1").get() as { r: number; c: string } | undefined;
      if (last !== undefined) sepIndexByDb.set(this.db, { rowid: last.r, changeId: last.c, map: m });
      this.sepIndexCache = m;
    }
    return this.sepIndexCache;
  }
}

function parseRow(r: Record<string, unknown>): ChangeRecord {
  return {
    change_id: r.change_id as string,
    device_id: r.device_id as string,
    local_seq: r.local_seq as number,
    entity_id: r.entity_id as string,
    entity_type: r.entity_type as ChangeRecord["entity_type"],
    field_path: r.field_path as string,
    operation: r.operation as ChangeRecord["operation"],
    payload: JSON.parse(r.payload as string) as ChangeRecord["payload"],
    hlc_timestamp: r.hlc_timestamp as number,
    causality_clock: JSON.parse(r.causality_clock as string) as Record<string, number>,
    schema_version: r.schema_version as number,
  };
}

/** `y` is a change that has seen `x` (and is not x). */
export function covers(y: ChangeRecord, x: ChangeRecord): boolean {
  return y.change_id !== x.change_id && (y.causality_clock[x.device_id] ?? 0) >= x.local_seq;
}
export function concurrentChanges(a: ChangeRecord, b: ChangeRecord): boolean {
  return a.change_id !== b.change_id && !covers(a, b) && !covers(b, a);
}

// ---------------------------------------------------------------------------------------------
// candidates

export interface Cand {
  /** the change that gives this candidate its place in history (its clock and id) */
  c: ChangeRecord;
  deleted: boolean;
  /** a whole-entity remove (a delete of the appointment / the repeat) */
  entityRemove: boolean;
  /** normalised value, undefined when deleted */
  value: unknown;
  key: string;
  /** what the participant row stores */
  payload: unknown;
  mapped?: "event-set" | "override" | "cancel" | "series-delete" | "default";
}

export function cj(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(cj).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${cj(o[k])}`)
    .join(",")}}`;
}

function mkValue(value: unknown, c: ChangeRecord, payload: unknown, mapped?: Cand["mapped"]): Cand {
  return { c, deleted: false, entityRemove: false, value, key: cj(value), payload, ...(mapped ? { mapped } : {}) };
}
export const mkValueCand = mkValue;
export function mkRemove(c: ChangeRecord, mapped?: Cand["mapped"]): Cand {
  return { c, deleted: true, entityRemove: true, value: undefined, key: DELETED_KEY, payload: {}, ...(mapped ? { mapped } : {}) };
}
export function mkDefault(c: ChangeRecord, value: unknown): Cand {
  return mkValue(value, c, { value }, "default");
}

export function scheduleValue(v: { startMs?: unknown; endMs?: unknown; allDay?: unknown } | undefined): unknown {
  if (!v || typeof v.startMs !== "number" || typeof v.endMs !== "number") return undefined;
  return { startMs: v.startMs, endMs: Math.max(v.endMs, v.startMs), allDay: v.allDay === true };
}
export function reminderValue(v: { minutes_before?: unknown; enabled?: unknown; at_time?: unknown } | undefined | null): unknown {
  const o = v ?? {};
  return { minutes_before: o.minutes_before, enabled: !(o.enabled === 0 || o.enabled === false), at_time: o.at_time ?? null };
}

/** The candidate a stored change of E itself makes. */
function ownCand(c: ChangeRecord): Cand {
  if (c.operation === "remove" || c.operation === "member_remove") {
    return { c, deleted: true, entityRemove: c.field_path === "*", value: undefined, key: DELETED_KEY, payload: c.payload };
  }
  const pv = (c.payload as { value?: unknown }).value;
  if (c.entity_type === "reminder") return mkValue(reminderValue(pv as never), c, c.payload);
  if (c.entity_type === "event" && c.field_path === "schedule") return mkValue(scheduleValue(pv as never) ?? pv, c, c.payload);
  return mkValue(pv, c, c.payload);
}

function projection(c: ChangeRecord, field: string): Cand | null {
  const v = (c.payload as { value?: Record<string, unknown> }).value;
  if (!v || typeof v !== "object") return null;
  if (field === "title") return typeof v.title === "string" ? mkValue(v.title, c, { value: v.title }, "event-set") : null;
  if (field === "description") {
    const d = typeof v.description === "string" ? v.description : "";
    return mkValue(d, c, { value: d }, "event-set");
  }
  const sv = scheduleValue(v as never);
  return sv === undefined ? null : mkValue(sv, c, { value: sv }, "event-set");
}

export function candidatesOf(h: Hist, id: string, field: string): Cand[] {
  const out: Cand[] = [];
  for (const c of h.changes(id)) {
    if (c.field_path === field) out.push(ownCand(c));
    else if (c.field_path === "*" && c.operation === "remove") {
      if (c.entity_type === "series" && field.startsWith("overrides.")) continue; // DC-12 4.2 D7
      out.push(mkRemove(c));
    } else if (
      c.entity_type === "event" &&
      c.field_path === "event" &&
      c.operation === "set" &&
      (PROJECTED_FIELDS as readonly string[]).includes(field)
    ) {
      const p = projection(c, field);
      if (p) out.push(p);
    }
  }
  const sep = sepInfoOf(h, id);
  if (sep !== null) out.push(...sepCandidates(h, sep, field));
  // A delete of the appointment that did not know the repeat (it was made at the same time elsewhere, make_series)
  // has no series-level remove: it still disputes the creating rule, like any delete against an edit.
  if (field === "recurrence_rule") {
    const base = baseEventOf(h, id, "series");
    if (base !== null) {
      for (const c of h.changes(base)) {
        if (c.entity_type === "event" && c.field_path === "*" && c.operation === "remove") out.push(mkRemove(c));
      }
      // ...and so does a cancel of the date the separate appointment came from, made without seeing the separation
      const bsep = sepInfoOf(h, base);
      if (bsep !== null) {
        const seen = new Set(out.map((x) => x.c.change_id));
        for (const m of sepCandidates(h, bsep, "title")) {
          if (m.entityRemove && !seen.has(m.c.change_id)) out.push(mkRemove(m.c, m.mapped));
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// state of one conflict entity

export interface State {
  id: string;
  field: string;
  etype: ChangeRecord["entity_type"];
  cands: Cand[];
  M: Cand[];
  open: boolean;
}

export function stateOf(h: Hist, id: string, field: string): State {
  const cands = candidatesOf(h, id, field);
  const M = cands
    .filter((x) => !cands.some((y) => y !== x && covers(y.c, x.c)))
    .sort((a, b) => (a.c.change_id < b.c.change_id ? -1 : a.c.change_id > b.c.change_id ? 1 : 0));
  // the same change can appear once only; identical ids (a projection and its own field) cannot both exist
  // Two edits of the same DATE that disagree are one conflict, about the date (its own record); seen as fields of the
  // date's separate appointment they would repeat that record, so they open one only against something else (8.4).
  const open = M.length >= 2 && new Set(M.map((x) => x.key)).size > 1 && !M.every((x) => x.mapped === "override");
  const typed = cands.find((x) => !x.entityRemove && x.mapped === undefined) ?? cands.find((x) => !x.entityRemove) ?? cands[0];
  const etype: ChangeRecord["entity_type"] = field.startsWith("reminders.")
    ? "reminder"
    : field === "recurrence_rule"
      ? "series"
      : field.startsWith("overrides.")
        ? "occurrence_override"
        : (typed?.c.entity_type === "calendar" ? "calendar" : "event");
  return { id, field, etype, cands, M, open };
}

/** Make the stored record of E equal M(E): create, replace the participants, or close it. */
export function refreshRecord(db: Db, st: State, closedBy?: string): void {
  const existing = prep(db,
      "SELECT conflict_id FROM conflicts WHERE entity_id = ? AND field_path = ? AND status = 'unresolved'")
    .get(st.id, st.field) as { conflict_id: string } | undefined;
  if (!st.open) {
    if (existing !== undefined) {
      db.prepare(
        "UPDATE conflicts SET status = 'obsolete', resolved_value = ?, resolved_at_hlc = ? WHERE conflict_id = ?",
      ).run(JSON.stringify({ closed_by: closedBy ?? st.M[0]?.c.change_id ?? null }), Date.now(), existing.conflict_id);
    }
    return;
  }
  let conflictId = existing?.conflict_id;
  if (conflictId === undefined) {
    conflictId = randomUUID();
    db.prepare(
      "INSERT INTO conflicts (conflict_id, entity_id, field_path, status, detected_at_hlc) VALUES (?, ?, ?, 'unresolved', ?)",
    ).run(conflictId, st.id, st.field, Date.now());
  }
  const have = new Set(
    (db.prepare("SELECT change_id FROM conflict_participants WHERE conflict_id = ?").all(conflictId) as Array<{ change_id: string }>).map(
      (r) => r.change_id,
    ),
  );
  const want = new Set(st.M.map((m) => m.c.change_id));
  for (const id of have) if (!want.has(id)) db.prepare("DELETE FROM conflict_participants WHERE conflict_id = ? AND change_id = ?").run(conflictId, id);
  const ins = db.prepare(
    `INSERT OR REPLACE INTO conflict_participants (conflict_id, change_id, device_id, local_seq, causality_clock, payload)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const m of st.M) {
    ins.run(conflictId, m.c.change_id, m.c.device_id, m.c.local_seq, JSON.stringify(m.c.causality_clock), JSON.stringify(m.payload));
  }
}

// ---------------------------------------------------------------------------------------------
// reconcile context

export interface Ctx {
  db: Db;
  h: Hist;
  mutate?: EntityMutator;
  self: string;
  /** the change being applied now: a "target_absent" answer for it is reported to the apply loop */
  incoming?: ChangeRecord;
  absent: boolean;
  /** separate appointments created by this operation */
  created: string[];
}
export function makeCtx(db: Db, mutate: EntityMutator | undefined, opts: { incoming?: ChangeRecord } = {}): Ctx {
  return {
    db,
    h: new Hist(db),
    ...(mutate ? { mutate } : {}),
    self: selfDeviceOf(db),
    ...(opts.incoming ? { incoming: opts.incoming } : {}),
    absent: false,
    created: [],
  };
}

function write(cx: Ctx, rec: ChangeRecord): MutateResult {
  if (cx.mutate === undefined) return undefined;
  const res = cx.mutate(cx.db, rec);
  if (res === "target_absent" && cx.incoming !== undefined && rec.change_id === cx.incoming.change_id) cx.absent = true;
  return res;
}

// ---------------------------------------------------------------------------------------------
// what a row holds

function rowKey(db: Db, st: State): string | null {
  const { id, field, etype } = st;
  if (etype === "calendar") {
    const r = prep(db, "SELECT title, color FROM calendars WHERE calendar_id = ?").get(id) as { title: string; color: string | null } | undefined;
    if (!r) return null;
    return cj(field === "color" ? r.color : r.title);
  }
  if (field === "title" || field === "description" || field === "schedule") {
    const r = prep(db,
      "SELECT title, description, all_day, utc_start_ms, utc_end_ms FROM events WHERE event_id = ?")
      .get(id) as { title: string; description: string; all_day: number; utc_start_ms: number | null; utc_end_ms: number | null } | undefined;
    if (!r) return null;
    if (field === "title") return cj(r.title);
    if (field === "description") return cj(r.description);
    return cj({ startMs: r.utc_start_ms, endMs: r.utc_end_ms, allDay: r.all_day === 1 });
  }
  if (field.startsWith("reminders.")) {
    const r = prep(db,
      "SELECT entity_id, minutes_before, enabled, at_time FROM reminders WHERE member_id = ?")
      .get(field.slice("reminders.".length)) as { entity_id: string; minutes_before: number; enabled: number | null; at_time: string | null } | undefined;
    if (!r || r.entity_id !== id) return null;
    return cj({ minutes_before: r.minutes_before, enabled: r.enabled !== 0, at_time: r.at_time ?? null });
  }
  if (field === "recurrence_rule") {
    const r = prep(db, "SELECT recurrence_rule FROM series WHERE series_id = ?").get(id) as { recurrence_rule: string } | undefined;
    return r ? cj(r.recurrence_rule) : null;
  }
  const m = /^overrides\.([^.]+)\.([a-z_]+)$/.exec(field);
  if (m) {
    const r = prep(db, "SELECT * FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?").get(id, m[1]) as Record<string, unknown> | undefined;
    if (!r) return null;
    const col = r[m[2]!];
    if (m[2] === "cancelled") return cj(col === 1);
    return col === null || col === undefined ? null : cj(col);
  }
  return null;
}

/** The record the mutator needs to write `t` into the row of E. */
function synth(st: State, t: Cand | "absent"): ChangeRecord {
  if (t === "absent") {
    const tmpl = st.M[0]?.c ?? st.cands[0]!.c;
    return { ...tmpl, entity_id: st.id, entity_type: "reminder", field_path: st.field, operation: "member_remove", payload: { value: null } };
  }
  const c = t.c;
  if (t.deleted) return { ...c, entity_id: st.id, entity_type: st.etype, field_path: st.field, operation: "member_remove", payload: { value: null } };
  if (st.etype === "event") {
    return { ...c, entity_id: st.id, entity_type: "event", field_path: st.field, operation: "set", payload: { value: t.value } as never };
  }
  if (st.etype === "series") {
    return { ...c, entity_id: st.id, entity_type: "series", field_path: st.field, operation: "set", payload: { value: t.value } as never };
  }
  if (st.etype === "reminder" && t.mapped === "default") {
    return { ...c, entity_id: st.id, entity_type: "reminder", field_path: st.field, operation: "member_update", payload: { value: t.value } as never };
  }
  return c;
}

export interface TargetOpts {
  restoring: boolean;
  entityExists: boolean;
  defaultCand?: Cand | undefined;
  self: string;
}

/** What the row of E should hold: a candidate, "absent", or null = leave the row alone. */
export function fieldTarget(st: State, o: TargetOpts): Cand | "absent" | null {
  const { M, open } = st;
  if (open) {
    if (!o.restoring) return null;
    const nd = M.filter((c) => !c.deleted);
    if (nd.length === 0) return null;
    return nd.find((c) => c.c.device_id === o.self) ?? nd[0]!;
  }
  if (M.length === 0) return o.defaultCand ?? null;
  const m = M[0]!;
  if (!m.deleted) return m;
  if (m.entityRemove) {
    if (!o.entityExists) return null;
    const rest = st.cands.filter((c) => !c.entityRemove);
    const live = rest.filter((x) => !rest.some((y) => y !== x && covers(y.c, x.c))).sort((a, b) => (a.c.change_id < b.c.change_id ? -1 : 1));
    const pick = live[0];
    if (pick === undefined) return o.defaultCand ?? null;
    return pick.deleted ? "absent" : pick;
  }
  return "absent";
}

/**
 * Bring the row of E to its target. The incoming change itself is ALWAYS offered to the mutator when it is the target
 * (design 6.1: "write for incoming c") when its row is missing, because the mutator is what tells the apply loop that
 * the target row is missing. A row that already holds the value is never rewritten (DC-03 3.1). `onlyIncoming`: the row of the entity is absent, offer nothing else.
 */
function ensureFieldRow(cx: Ctx, st: State, o: TargetOpts & { onlyIncoming?: boolean }): void {
  if (cx.mutate === undefined) return;
  const t = fieldTarget(st, o);
  if (t === null) return;
  const forced = t !== "absent" && cx.incoming !== undefined && t.c.change_id === cx.incoming.change_id;
  if (o.onlyIncoming === true && !forced) return;
  const cur = rowKey(cx.db, st);
  if (t === "absent") {
    if (cur !== null) write(cx, synth(st, t));
    return;
  }
  if (cur === t.key) return;
  write(cx, synth(st, t));
}

// ---------------------------------------------------------------------------------------------
// events

const rowExists = (db: Db, table: string, col: string, id: string): boolean =>
  prep(db, `SELECT 1 FROM ${table} WHERE ${col} = ?`).get(id) !== undefined;

const noSeries = new WeakMap<Db, Set<string>>();
/**
 * The series whose base event is `eventId` (from the series row, else from stored history), or null. Events without a
 * repeat are remembered (negative cache) so a stored change does not scan the history for them; the entry is dropped
 * when a creating change of a series is stored (postStore).
 */
export function seriesOfBase(db: Db, eventId: string): string | null {
  let neg = noSeries.get(db);
  if (neg === undefined) noSeries.set(db, (neg = new Set()));
  if (neg.has(eventId)) return null;
  const row = prep(db, "SELECT series_id FROM series WHERE base_event_id = ?").get(eventId) as { series_id: string } | undefined;
  if (row !== undefined) return row.series_id;
  const r = prep(db,
      "SELECT entity_id FROM changes WHERE entity_type = 'series' AND field_path = 'recurrence_rule' AND json_extract(payload, '$.base_event_id') = ? LIMIT 1")
    .get(eventId) as { entity_id: string } | undefined;
  if (r === undefined) neg.add(eventId);
  return r?.entity_id ?? null;
}
export function creatingChange(h: Hist, seriesId: string, validOnly = false): ChangeRecord | null {
  return (
    h.changes(seriesId).find((c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && typeof (c.payload as { base_event_id?: unknown }).base_event_id === "string" && (!validOnly || h.valid(c))) ??
    null
  );
}

/**
 * DC-01 3.5 f, REPAIR PENDING from the stored history (design B r5.3, 1.1 a): some stored change of `X` breaks the limits and
 * no stored whole-record (`covering`) that itself fits has seen it. Reads only the indexed history of X (no scan of `changes`).
 */
function repairPendingIn(h: Hist, id: string, isTarget: (c: ChangeRecord) => boolean, isCover: (c: ChangeRecord) => boolean): boolean {
  const all = h.changes(id);
  const bad = all.filter((c) => c.operation === "set" && isTarget(c) && !h.fits(c));
  if (bad.length === 0) return false;
  const covering = all.filter((c) => isCover(c) && h.fits(c));
  return bad.some((b) => !covering.some((s) => covers(s, b)));
}
export function eventRepairPending(h: Hist, eventId: string): boolean {
  return repairPendingIn(
    h,
    eventId,
    (c) => c.entity_type === "event" && ["title", "description", "schedule", "event"].includes(c.field_path),
    (c) => c.entity_type === "event" && c.field_path === "event" && c.operation === "set",
  );
}
/** The same test for the repeat rule of series `sid`; the covering record is a series creating form. */
export function ruleRepairPending(h: Hist, sid: string): boolean {
  return repairPendingIn(
    h,
    sid,
    (c) => c.entity_type === "series" && c.field_path === "recurrence_rule",
    (c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && c.operation === "set" && typeof (c.payload as { base_event_id?: unknown }).base_event_id === "string",
  );
}

export function eventFieldList(h: Hist, id: string, sep: SepInfo | null): string[] {
  const set = new Set<string>();
  let hasSet = false;
  for (const c of h.changes(id)) {
    if (c.field_path === "event" && c.operation === "set") hasSet = true;
    else if (c.field_path !== "*") set.add(c.field_path);
  }
  if (hasSet || sep !== null) for (const f of PROJECTED_FIELDS) set.add(f);
  if (sep !== null) for (const f of sepDefaults(h, sep).members.keys()) set.add(`reminders.${f}`);
  return [...set];
}

function ruleConcurrent(cx: Ctx, eventId: string, r: ChangeRecord): boolean {
  const sid = seriesOfBase(cx.db, eventId);
  if (sid === null) return false;
  return cx.h.changes(sid).some((y) => y.field_path === "recurrence_rule" && y.operation === "set" && concurrentChanges(y, r));
}

/**
 * Removes that reach a separate appointment from its DATE (a cancel of the date, a series delete that saw the date) and
 * that nothing has superseded: not a later change on the appointment's own id, not a later candidate of the same date
 * that saw it (section 3 dominance).
 */
export function liveMappedRemoves(h: Hist, id: string, sep: SepInfo): ChangeRecord[] {
  const all = h.changes(id);
  const dateCands = [...sepCandidates(h, sep, "title"), ...sepCandidates(h, sep, "schedule")];
  const out: ChangeRecord[] = [];
  for (const m of dateCands) {
    if (!m.entityRemove || out.some((x) => x.change_id === m.c.change_id)) continue;
    if (all.some((y) => covers(y, m.c))) continue;
    if (dateCands.some((y) => y.c.change_id !== m.c.change_id && covers(y.c, m.c))) continue;
    out.push(m.c);
  }
  return out;
}

/** Removes of the appointment that no stored change has superseded. */
function liveRemoves(cx: Ctx, id: string, sep: SepInfo | null): ChangeRecord[] {
  const all = cx.h.changes(id);
  const out: ChangeRecord[] = [];
  const seen = new Set<string>();
  for (const r of all) {
    if (r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r))) {
      out.push(r);
      seen.add(r.change_id);
    }
  }
  if (sep !== null) {
    for (const r of liveMappedRemoves(cx.h, id, sep)) {
      if (seen.has(r.change_id) || sepUncancelled(cx, sep, r)) continue;
      out.push(r);
      seen.add(r.change_id);
    }
  }
  return out;
}
/** The date was brought back (cancelled=false made after seeing the cancel). */
function sepUncancelled(cx: Ctx, sep: SepInfo, cancel: ChangeRecord): boolean {
  return cx.h
    .changes(sep.seriesId)
    .some((o) => o.field_path === `overrides.${sep.rid}.cancelled` && (o.payload as { value?: unknown }).value === false && covers(o, cancel));
}

/**
 * Design B r5.3 2.4e: a separate appointment that is no longer listed loses its rows, children first (DC-12 4.2 D7, foreign
 * keys): its own repeats (with their separate appointments and overrides), its reminders, then the events row. History stays.
 */
function dropSeparateRows(db: Db, id: string): void {
  for (const r of db.prepare("SELECT series_id FROM series WHERE base_event_id = ?").all(id) as Array<{ series_id: string }>) {
    for (const f of db.prepare("SELECT DISTINCT field_path FROM changes WHERE entity_id = ? AND entity_type = 'occurrence_override'").all(r.series_id) as Array<{ field_path: string }>) {
      const rid = /^overrides\.([^.]+)\./.exec(f.field_path)?.[1];
      const child = rid === undefined ? null : sepIdFor(r.series_id, rid);
      if (child !== null && rowExists(db, "events", "event_id", child)) dropSeparateRows(db, child);
    }
    db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(r.series_id);
    db.prepare("DELETE FROM series WHERE series_id = ?").run(r.series_id);
  }
  db.prepare("DELETE FROM reminders WHERE entity_id = ?").run(id);
  db.prepare("DELETE FROM events WHERE event_id = ?").run(id);
}
/** The date's override row after `forceOverrideRow` was undone: empty, so its own changes (the ovStates pass) rebuild it. */
function resetOverrideRow(db: Db, sid: string, rid: string): void {
  db.prepare(
    "UPDATE occurrence_overrides SET cancelled = 0, title = NULL, start_wall = NULL, end_wall = NULL, tz_id = NULL, utc_start_ms = NULL, utc_end_ms = NULL WHERE series_id = ? AND recurrence_id = ?",
  ).run(sid, rid);
}

/** The event (and, through it, the repeat) are brought to what stored history says. */
export function reconcileEvent(cx: Ctx, id: string, viaSeries = false): void {
  const { db, h } = cx;
  const sep = sepInfoOf(h, id);
  const fields = eventFieldList(h, id, sep);
  const states = new Map<string, State>();
  for (const f of fields) {
    const st = stateOf(h, id, f);
    states.set(f, st);
    refreshRecord(db, st);
  }
  if (cx.mutate === undefined) return;
  if (sep !== null) {
    // TD-139: copied reminder rows that the anchor in force no longer names (the anchor moved to a change that lacks the
    // reminder) are not in the field list, so nothing above reaches them: remove them. Local consequence, no change record.
    const wanted = new Set(fields.filter((f) => f.startsWith("reminders.")).map((f) => f.slice("reminders.".length)));
    for (const r of db.prepare("SELECT member_id FROM reminders WHERE entity_id = ? AND member_id LIKE 'rem-sep-%'").all(id) as Array<{ member_id: string }>) {
      if (!wanted.has(r.member_id)) db.prepare("DELETE FROM reminders WHERE member_id = ?").run(r.member_id);
    }
  }
  if (sep === null && id.startsWith("evt-sep-")) {
    // a separate appointment's row exists only while its date is listed (2.4e); its own changes stay and apply again then
    if (rowExists(db, "events", "event_id", id)) {
      dropSeparateRows(db, id);
      const e = h.sepIndex(sepIdFor).get(id);
      if (e !== undefined && !separatedDates(h, e.seriesId).some((s) => s.rid === e.rid)) {
        resetOverrideRow(db, e.seriesId, e.rid);
        if (!viaSeries) reconcileSeries(cx, e.seriesId);
      }
    } else {
      // no row to keep: offer the incoming change to the mutator, which answers "target_absent" (the apply loop holds it)
      for (const st of states.values()) ensureFieldRow(cx, st, { restoring: false, entityExists: true, self: cx.self, onlyIncoming: true });
    }
    return;
  }
  const live = liveRemoves(cx, id, sep);
  const heldBy = (r: ChangeRecord): boolean => {
    for (const st of states.values()) if (st.open && st.M.some((m) => m.c.change_id === r.change_id)) return true;
    if (sep === null) return ruleConcurrent(cx, id, r);
    // a separate appointment with a repeat of its own: the repeat's open rule record may hold the cancel of its date
    const own = seriesOfBase(db, id);
    if (own === null) return false;
    const rs = stateOf(h, own, "recurrence_rule");
    return rs.open && rs.M.some((m) => m.c.change_id === r.change_id);
  };
  // "own" delete (F1 = 1a, 7.3): the device that wrote a delete or a cancel shows the appointment gone while the record
  // about it is open; a remove that comes from elsewhere is held back by an open record.
  const removed = live.filter((r) => r.device_id === cx.self || !heldBy(r));
  let exists = rowExists(db, "events", "event_id", id);
  if (removed.length > 0) {
    const r = removed.find((x) => x.change_id === cx.incoming?.change_id) ?? removed[0]!;
    const rec: ChangeRecord = r.entity_id === id && r.entity_type === "event" ? r : { ...r, entity_id: id, entity_type: "event", field_path: "*", operation: "remove", payload: {} };
    if (exists || (sep === null && cx.incoming?.change_id === r.change_id)) write(cx, rec);
    return;
  }
  let restoring = false;
  if (!exists) {
    const content: Record<string, unknown> = {};
    const defaults = sep === null ? null : sepDefaults(h, sep);
    for (const f of PROJECTED_FIELDS) {
      const st = states.get(f);
      const t = st ? fieldTarget(st, { restoring: true, entityExists: true, defaultCand: defaults?.fields.get(f), self: cx.self }) : null;
      if (t === null || t === "absent") {
        // nothing to restore from here (the creation is not stored yet): offer the incoming change to the mutator,
        // which answers "target_absent" and the apply loop holds it or counts it done, by the one prerequisite rule
        for (const [f, st] of states) ensureFieldRow(cx, st, { restoring: false, entityExists: true, self: cx.self, onlyIncoming: true });
        return;
      }
      content[f] = t.value;
    }
    const sched = content.schedule as { startMs: number; endMs: number; allDay: boolean };
    const tmpl =
      sep !== null
        ? sep.anchor
        : [...h.changes(id)].reverse().find((c) => c.field_path === "event" && c.operation === "set") ?? h.changes(id)[0];
    if (tmpl === undefined) return;
    const rec: ChangeRecord = {
      ...tmpl,
      entity_id: id,
      entity_type: "event",
      field_path: "event",
      operation: "set",
      payload: { value: { title: content.title, description: content.description, startMs: sched.startMs, endMs: sched.endMs, allDay: sched.allDay } } as never,
    };
    const res = cx.mutate(db, rec);
    if (res === "target_absent") {
      if (cx.incoming && (cx.incoming.entity_id === id || rec.change_id === cx.incoming.change_id)) cx.absent = true;
      return;
    }
    restoring = true;
    exists = true;
    if (sep !== null) {
      cx.created.push(id);
    }
  }
  const defaults = sep === null ? null : sepDefaults(h, sep);
  for (const [f, st] of states) {
    const dc = f.startsWith("reminders.") ? defaults?.members.get(f.slice("reminders.".length)) : defaults?.fields.get(f);
    ensureFieldRow(cx, st, { restoring, entityExists: true, defaultCand: dc, self: cx.self });
  }
}

// ---------------------------------------------------------------------------------------------
// series

export function reconcileSeries(cx: Ctx, sid: string): void {
  const { db, h } = cx;
  const creating = creatingChange(h, sid);
  const all = h.changes(sid);
  const ruleSt = stateOf(h, sid, "recurrence_rule");
  const sepList = separatedDates(h, sid);
  const sepRids = new Set(sepList.map((s) => s.rid));
  const ovFields = new Set<string>();
  for (const c of all) if (c.entity_type === "occurrence_override") ovFields.add(c.field_path);
  const ovStates: State[] = [];
  for (const f of ovFields) {
    const mm = /^overrides\.([^.]+)\./.exec(f);
    if (mm && sepRids.has(mm[1]!)) {
      refreshRecord(db, stateOf(h, sid, f));
      continue;
    }
    ovStates.push(stateOf(h, sid, f));
  }
  refreshRecord(db, ruleSt);
  for (const st of ovStates) refreshRecord(db, st);
  if (cx.mutate !== undefined) {
    // 2.4e: a date that is no longer separated loses its appointment before the override rows are brought to history
    const listed = new Set(sepList.filter((s) => s.appointment).map((s) => s.rid));
    for (const f of ovFields) {
      const rid = /^overrides\.([^.]+)\./.exec(f)?.[1];
      if (rid !== undefined && !listed.has(rid) && rowExists(db, "events", "event_id", sepIdFor(sid, rid))) reconcileEvent(cx, sepIdFor(sid, rid), true);
    }
    // DC-12 stale removal: a date that was separated and is not any more keeps no hiding of its own. Only a row that looks
    // exactly like forceOverrideRow left it (cancelled, every value cleared) while stored changes hold values for the date
    // and none of them cancels it. A cancel whose change is stored is never undone here.
    // Compaction (not wired today) could drop the cancel and keep a value change: see the last amendment of DC-06.
    for (const f of ovFields) {
      const rid = /^overrides\.([^.]+)\./.exec(f)?.[1];
      if (rid === undefined || sepRids.has(rid) || ovFields.has(`overrides.${rid}.cancelled`)) continue;
      if (!f.startsWith(`overrides.${rid}.`) || f.endsWith(".cancelled")) continue;
      if (
        prep(
          db,
          "SELECT 1 FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ? AND cancelled = 1 AND title IS NULL AND start_wall IS NULL AND end_wall IS NULL AND tz_id IS NULL AND utc_start_ms IS NULL AND utc_end_ms IS NULL",
        ).get(sid, rid) !== undefined
      ) resetOverrideRow(db, sid, rid);
    }
    const live = all.filter((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)));
    // a delete of the repeat that comes from elsewhere is held back while its appointment is kept here (7.3: the
    // appointment, its repeat and its reminders stay together) or while the rule conflict holds it
    const baseKept = creating !== null && rowExists(db, "events", "event_id", (creating.payload as { base_event_id: string }).base_event_id);
    const removed = live.filter(
      (r) => r.device_id === cx.self || !((ruleSt.open && ruleSt.M.some((m) => m.c.change_id === r.change_id)) || baseKept),
    );
    let exists = rowExists(db, "series", "series_id", sid);
    let restoring = false;
    if (removed.length > 0) {
      const r = removed.find((x) => x.change_id === cx.incoming?.change_id) ?? removed[0]!;
      if (exists || cx.incoming?.change_id === r.change_id) write(cx, r);
      exists = false;
    } else if (!exists && creating !== null) {
      const t = fieldTarget(ruleSt, { restoring: true, entityExists: true, self: cx.self });
      if (t !== null && t !== "absent") {
        const rec: ChangeRecord = { ...creating, payload: { value: t.value, base_event_id: (creating.payload as { base_event_id: string }).base_event_id } as never };
        const res = cx.mutate(db, rec);
        if (res === "target_absent") {
          if (cx.incoming?.change_id === creating.change_id) cx.absent = true;
        } else {
          exists = true;
          restoring = true;
        }
      }
    }
    if (exists || removed.length === 0) {
      // (a series row that is absent without a delete to explain it: the mutator answers "target_absent" for the
      // incoming change and the apply loop holds it or counts it done, by the one prerequisite rule)
      ensureFieldRow(cx, ruleSt, { restoring, entityExists: true, self: cx.self });
      for (const st of ovStates) ensureFieldRow(cx, st, { restoring, entityExists: true, self: cx.self });
    }
  }
  reconcileSeparation(cx, sid, sepList);
}

// ---------------------------------------------------------------------------------------------
// calendars

export function reconcileCalendar(cx: Ctx, id: string): void {
  for (const f of ["title", "color"]) {
    const st = stateOf(cx.h, id, f);
    if (st.cands.length === 0) continue;
    refreshRecord(cx.db, st);
    ensureFieldRow(cx, st, { restoring: false, entityExists: true, self: cx.self });
  }
}

// ---------------------------------------------------------------------------------------------
// entry points

/** Bring everything that belongs to the appointment `eventId` (its repeat, its dates) to what history says. */
export function reconcileEventGroup(cx: Ctx, eventId: string): void {
  reconcileEvent(cx, eventId);
  const sid = seriesOfBase(cx.db, eventId);
  if (sid !== null) reconcileSeries(cx, sid);
}
export function reconcileSeriesGroup(cx: Ctx, seriesId: string): void {
  const creating = creatingChange(cx.h, seriesId);
  const base = creating === null ? null : (creating.payload as { base_event_id: string }).base_event_id;
  if (base !== null) reconcileEvent(cx, base);
  reconcileSeries(cx, seriesId);
}

/**
 * Called after the change `c` is stored (remote apply, quarantine retry, local write). Updates the conflict records of
 * everything `c` touches and, with a mutator, the rows. Returns "target_absent" when `c` itself could not be applied
 * for want of a target row (the apply loop then holds it or counts it done, by the one prerequisite rule).
 */
export function postStore(db: Db, c: ChangeRecord, mutate: EntityMutator | undefined): MutateResult {
  const created = (c.payload as { base_event_id?: unknown }).base_event_id;
  if (c.entity_type === "series" && typeof created === "string") noSeries.get(db)?.delete(created);
  const cx = makeCtx(db, mutate, { incoming: c });
  switch (c.entity_type) {
    case "event":
    case "reminder":
      reconcileEventGroup(cx, c.entity_id);
      break;
    case "series":
    case "occurrence_override":
      reconcileSeriesGroup(cx, c.entity_id);
      break;
    case "calendar":
      reconcileCalendar(cx, c.entity_id);
      break;
    default:
      break;
  }
  return cx.absent ? "target_absent" : undefined;
}

/** A local write: only the records are maintained here (the writer wrote its own rows). */
export function recordsAfterLocal(db: Db, c: ChangeRecord): void {
  postStore(db, c, undefined);
}

/**
 * Start-up back-fill (6.8): every conflict record and every row follows stored history, identically on every device.
 * Idempotent. Returns the separate appointments it created.
 */
export function backfillConflictState(db: Db, mutate: EntityMutator): { separated: string[] } {
  const created: string[] = [];
  db.transaction(() => {
    const ids = db
      .prepare("SELECT DISTINCT entity_id, entity_type FROM changes WHERE entity_type IN ('event','reminder','series','occurrence_override','calendar')")
      .all() as Array<{ entity_id: string; entity_type: string }>;
    const done = new Set<string>();
    const cx = makeCtx(db, mutate);
    for (const { entity_id, entity_type } of ids) {
      if (entity_type === "calendar") {
        reconcileCalendar(cx, entity_id);
        continue;
      }
      const key = entity_type === "series" || entity_type === "occurrence_override" ? `s:${entity_id}` : `e:${entity_id}`;
      if (done.has(key)) continue;
      done.add(key);
      if (key.startsWith("s:")) reconcileSeriesGroup(cx, entity_id);
      else reconcileEventGroup(cx, entity_id);
    }
    // separate appointments not reached through their series (their id has own changes only)
    created.push(...cx.created);
    // records that no longer qualify: whole-entity ('*') and whole-event ('event') records of older builds, and any
    // record whose conflict entity is not open any more
    const open = db.prepare("SELECT conflict_id, entity_id, field_path FROM conflicts WHERE status = 'unresolved'").all() as Array<{
      conflict_id: string;
      entity_id: string;
      field_path: string;
    }>;
    const h = new Hist(db);
    for (const r of open) {
      if (r.field_path === "*" || r.field_path === "event") {
        db.prepare("UPDATE conflicts SET status = 'obsolete', resolved_value = ?, resolved_at_hlc = ? WHERE conflict_id = ?").run(
          JSON.stringify({ closed_by: null }),
          Date.now(),
          r.conflict_id,
        );
        continue;
      }
      refreshRecord(db, stateOf(h, r.entity_id, r.field_path));
    }
  })();
  return { separated: created };
}

// ---------------------------------------------------------------------------------------------
// restore (6.5): a write against an appointment that has a stored, unsuperseded delete goes out as one bundle

export class RestoreRefused extends Error {
  constructor() {
    super("Decide the other differences first");
    this.name = "RestoreRefused";
  }
}

/** The appointment (event id) a write to `id` of type `etype` is about, for the delete check. */
export function baseEventOf(h: Hist, entityId: string, etype: string): string | null {
  if (etype === "series" || etype === "occurrence_override") {
    const cr = creatingChange(h, entityId);
    return cr === null ? null : (cr.payload as { base_event_id: string }).base_event_id;
  }
  if (etype === "event" || etype === "reminder") return entityId;
  return null;
}

/** W1: the event (or its series) has a stored `*` remove that no other stored change on it has superseded. */
export function hasLiveDelete(h: Hist, eventId: string): boolean {
  const live = (id: string): boolean => {
    const all = h.changes(id);
    return all.some((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)));
  };
  if (live(eventId)) return true;
  // a cancel of the date that a separate appointment came from counts like a delete (7.3, N2)
  const sep = sepInfoOf(h, eventId);
  if (sep !== null && liveMappedRemoves(h, eventId, sep).length > 0) return true;
  const sid = seriesOfBase(h.db, eventId);
  return sid !== null && live(sid);
}

export interface RestoreOverrides {
  fields?: Partial<Record<"title" | "description" | "schedule", unknown>>;
  rule?: string;
  /** member field ("reminders.<id>") -> the reminder value being written, or null when the write removes it */
  members?: Map<string, { minutes_before: unknown; enabled: boolean; at_time: string | null } | null>;
}
export interface RestorePlan {
  event: { title: string; description: string; startMs: number; endMs: number; allDay: boolean } | null;
  rule: { seriesId: string; baseEventId: string; value: string } | null;
  members: Array<{ field: string; value: { minutes_before: unknown; enabled: boolean; at_time: string | null } }>;
}

/** The unique non-delete value that is maximal in history, null when none; throws when two differ. */
function uniqueMaximal(cands: Cand[]): Cand | null {
  const live = cands.filter((c) => !c.entityRemove);
  const max = live.filter((x) => !live.some((y) => y !== x && covers(y.c, x.c)));
  if (max.length === 0) return null;
  if (new Set(max.map((m) => m.key)).size > 1) throw new RestoreRefused();
  return [...max].sort((a, b) => (a.c.change_id < b.c.change_id ? -1 : 1))[0]!;
}

export function planRestore(h: Hist, eventId: string, ov: RestoreOverrides): RestorePlan {
  const plan: RestorePlan = { event: null, rule: null, members: [] };
  // a separate appointment has no creating whole-event set: its content is the fold of design 8.3 (the date's own
  // changes and the changes on its own id, over the values inherited from the base appointment)
  const sep = sepInfoOf(h, eventId);
  const defaults = sep === null ? null : sepDefaults(h, sep);
  const hasSet = sep !== null || h.changes(eventId).some((c) => c.field_path === "event" && c.operation === "set");
  const content: Record<string, unknown> = {};
  let complete = hasSet;
  for (const f of PROJECTED_FIELDS) {
    if (ov.fields && f in ov.fields) {
      content[f] = ov.fields[f];
      continue;
    }
    const u = uniqueMaximal(candidatesOf(h, eventId, f)) ?? defaults?.fields.get(f) ?? null;
    if (u === null) complete = false;
    else content[f] = u.value;
  }
  if (complete || (ov.fields && Object.keys(ov.fields).length > 0 && PROJECTED_FIELDS.every((f) => f in content))) {
    const s = content.schedule as { startMs: number; endMs: number; allDay: boolean };
    plan.event = { title: content.title as string, description: content.description as string, startMs: s.startMs, endMs: s.endMs, allDay: s.allDay };
  }
  const sid = seriesOfBase(h.db, eventId);
  if (sid !== null) {
    const value = ov.rule ?? (uniqueMaximal(candidatesOf(h, sid, "recurrence_rule"))?.value as string | undefined);
    if (typeof value === "string") plan.rule = { seriesId: sid, baseEventId: eventId, value };
  }
  const memberFields = new Set<string>();
  for (const c of h.changes(eventId)) if (c.entity_type === "reminder" && c.field_path.startsWith("reminders.")) memberFields.add(c.field_path);
  for (const f of ov.members?.keys() ?? []) memberFields.add(f);
  if (defaults !== null) for (const m of defaults.members.keys()) memberFields.add(`reminders.${m}`);
  for (const f of memberFields) {
    if (ov.members?.has(f)) {
      const v = ov.members.get(f);
      if (v) plan.members.push({ field: f, value: v });
      continue;
    }
    const cands = candidatesOf(h, eventId, f).filter((c) => !c.entityRemove);
    const max = cands.filter((x) => !cands.some((y) => y !== x && covers(y.c, x.c)));
    if (max.length === 0) {
      const d = defaults?.members.get(f.slice("reminders.".length));
      if (d !== undefined) plan.members.push({ field: f, value: d.value as never });
      continue;
    }
    const vals = new Set(max.map((m) => m.key));
    if (vals.size > 1) throw new RestoreRefused();
    const top = [...max].sort((a, b) => (a.c.change_id < b.c.change_id ? -1 : 1))[0]!;
    if (top.deleted) continue; // removed on purpose: stays removed
    plan.members.push({ field: f, value: top.value as never });
  }
  return plan;
}
