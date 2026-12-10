// Batch B (DC-01 3.5): limits and formats of a change record. Pure; used by both ends (the producer refuses its own
// over-limit save, the receiver sets an over-limit record aside). No I/O, no environment access: the harness-only
// overrides are applied by applyLimitOverrides in src/persistence/bridges/debug_seams.ts (absent from release bundles).

/** DC-01 3.5 c: MAX_RECORD_BYTES = 131,072 (128 KiB of wire JSON). The value of a release build. */
export const MAX_RECORD_BYTES = 131_072;
/** DC-08 C.11: the size of a stub in storage accounting (an estimate, rounded up). */
export const STUB_CHARGE_BYTES = 300;

export interface Limits {
  recordBytes: number;
  title: number;
  notes: number;
  occurrenceTitle: number;
  calendarTitle: number;
  color: number;
  recurrenceRule: number;
  idField: number; // entity_id, member_id, recurrence_id
  fieldPath: number;
  tzId: number;
  wallString: number;
  nesting: number;
  /** DC-08 Appendix F: per-origin allowance, global ceiling, unattributed bucket, runaway rule. */
  originBytes: number;
  globalBytes: number;
  unattributedBytes: number;
  haywireCount: number;
  haywireWindowMs: number;
}
const MiB = 1024 * 1024;
/** Live values. Mutated only by the harness-only override of a debug bundle. */
export const LIMITS: Limits = {
  recordBytes: MAX_RECORD_BYTES,
  title: 500,
  notes: 5_000,
  occurrenceTitle: 500,
  calendarTitle: 200,
  color: 64,
  recurrenceRule: 1_000,
  idField: 128,
  fieldPath: 256,
  tzId: 64,
  wallString: 32,
  nesting: 8,
  originBytes: 288 * MiB,
  globalBytes: 2.25 * 1024 * MiB,
  unattributedBytes: 1 * MiB,
  haywireCount: 100_000,
  haywireWindowMs: 86_400_000,
};

const ID_RE = /^d-[0-9a-f]{64}$/;
/** DC-01 3.5 a: d-<64 lowercase hex>. */
export function isDeviceId(s: unknown): boolean {
  return typeof s === "string" && ID_RE.test(s);
}

/** DC-01 3.5 d: UTF-8 length of the compact JSON text (independent of member order). */
export function recordBytes(record: unknown): number {
  const n = jsonBytes(record);
  return n >= 0 ? n : Buffer.byteLength(JSON.stringify(record), "utf8");
}

/**
 * UTF-8 length of JSON.stringify(v) computed without building the text (the receive path measured every record by
 * stringifying it: 64 of 88 MiB allocated in 10 s of a flood). Returns -1 for anything JSON.stringify treats specially
 * (undefined, functions, symbols, bigint, toJSON): the caller then uses the reference. Checked against the reference
 * in tests/record_bytes_exact.test.ts.
 */
function jsonBytes(v: unknown): number {
  if (v === null) return 4;
  switch (typeof v) {
    case "boolean": return v ? 4 : 5;
    case "number": return Number.isFinite(v) ? String(v).length : 4;
    case "string": return stringBytes(v);
    case "object": {
      if (typeof (v as { toJSON?: unknown }).toJSON === "function") return -1;
      let total = 2;
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const n = jsonBytes(v[i]);
          if (n < 0) return -1;
          total += n + (i > 0 ? 1 : 0);
        }
        return total;
      }
      let first = true;
      for (const k of Object.keys(v as object)) {
        const val = (v as Record<string, unknown>)[k];
        if (val === undefined || typeof val === "function" || typeof val === "symbol") return -1;
        const n = jsonBytes(val);
        if (n < 0) return -1;
        total += stringBytes(k) + 1 + n + (first ? 0 : 1);
        first = false;
      }
      return total;
    }
    default: return -1;
  }
}

function stringBytes(s: string): number {
  let n = 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) n += 2;
    else if (c < 0x20) n += 6;
    else if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } else n += 6; // lone surrogate is written as \udXXX
    } else if (c >= 0xdc00 && c <= 0xdfff) n += 6;
    else n += 3;
  }
  return n;
}

export interface Violation {
  kind: "record_too_large" | "field_too_long" | "bad_id";
  field: string;
  limit: number;
  actual: number;
}

/** The identity predicate of design 2.2.4 step 2 (one definition for arrival, backfill, serving and de-duplication). */
export function usableOrigin(raw: unknown): { origin: string; seq: number } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as { device_id?: unknown; local_seq?: unknown };
  if (!isDeviceId(r.device_id)) return null;
  if (typeof r.local_seq !== "number" || !Number.isInteger(r.local_seq) || r.local_seq <= 0) return null;
  return { origin: r.device_id as string, seq: r.local_seq };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function depthOf(v: unknown, cap: number): number {
  let max = 0;
  const stack: Array<[unknown, number]> = [[v, 1]];
  while (stack.length > 0) {
    const [cur, d] = stack.pop()!;
    if (typeof cur !== "object" || cur === null) continue;
    if (d > max) max = d;
    if (max > cap) return max;
    for (const c of Array.isArray(cur) ? cur : Object.values(cur)) stack.push([c, d + 1]);
  }
  return max;
}

/** First text limit broken by the fields of a record (DC-01 3.5 b), or null. */
function fieldViolation(rec: Record<string, unknown>): Violation | null {
  const L = LIMITS;
  const over = (field: string, s: unknown, limit: number): Violation | null =>
    typeof s === "string" && s.length > limit ? { kind: "field_too_long", field, limit, actual: s.length } : null;
  let v = over("entity_id", rec.entity_id, L.idField) ?? over("field_path", rec.field_path, L.fieldPath);
  if (v !== null) return v;
  const payload = isObj(rec.payload) ? rec.payload : {};
  const value = payload.value;
  const path = typeof rec.field_path === "string" ? rec.field_path : "";
  const type = rec.entity_type;
  const eventFields = (o: Record<string, unknown>): Violation | null =>
    over("title", o.title, L.title) ?? over("description", o.description, L.notes) ??
    over("tz_id", o.tz_id, L.tzId) ??
    over("start_wall", o.start_wall, L.wallString) ?? over("end_wall", o.end_wall, L.wallString) ??
    over("start_date", o.start_date, L.wallString) ?? over("end_date", o.end_date, L.wallString);
  if (type === "event") {
    if (path === "title") v = over("title", value, L.title);
    else if (path === "description") v = over("description", value, L.notes);
    else if (isObj(value)) v = eventFields(value);
  } else if (type === "calendar") {
    if (path === "title") v = over("calendar_title", value, L.calendarTitle);
    else if (path === "color") v = over("color", value, L.color);
  } else if (type === "series") {
    if (path === "recurrence_rule") v = over("recurrence_rule", value, L.recurrenceRule);
  } else if (type === "occurrence_override") {
    const m = /^overrides\.([^.]+)\.([a-z_]+)$/.exec(path);
    if (m !== null) {
      v = over("recurrence_id", m[1], L.idField);
      if (v === null) {
        const f = m[2]!;
        v = f === "title" ? over("title", value, L.occurrenceTitle)
          : f === "tz_id" ? over("tz_id", value, L.tzId)
          : f === "start_wall" || f === "end_wall" ? over(f, value, L.wallString)
          : null;
      }
    }
  } else if (type === "reminder") {
    const m = /^reminders\.(.+)$/.exec(path);
    if (m !== null) v = over("member_id", m[1], L.idField);
    v = v ?? over("member_id", payload.member_id, L.idField);
  }
  if (v !== null) return v;
  return null; // payload depth is decided by depthViolation, which runs first
}

/** Walk depth beyond which a record is not measured at all (fixed number: the outcome never depends on stack size). */
const MEASURE_DEPTH = 64;

/** recordBytes, or Infinity when the record is too deep to measure: the caller treats that as over the size limit. */
export function measuredBytes(record: unknown): number {
  return depthOf(record, MEASURE_DEPTH) > MEASURE_DEPTH ? Infinity : recordBytes(record);
}

/** DC-01 3.5 b: nesting of the whole record (payload at most 8; the record itself adds one level), decided without recursion. */
function depthViolation(record: unknown): Violation | null {
  const cap = LIMITS.nesting + 1;
  const whole = depthOf(record, cap);
  if (whole <= cap) return null;
  const payload = isObj(record) ? depthOf(record.payload, LIMITS.nesting) : 0;
  return payload > LIMITS.nesting
    ? { kind: "field_too_long", field: "payload", limit: LIMITS.nesting, actual: payload }
    : { kind: "field_too_long", field: "record", limit: cap, actual: whole };
}

/** First violation of DC-01 3.5 by a record (nesting, size, id format, then field limits); deterministic. */
export function checkRecordLimits(record: unknown, opts: { ids?: boolean } = {}): Violation | null {
  const deep = depthViolation(record);
  if (deep !== null) return deep;
  const size = recordBytes(record);
  if (size > LIMITS.recordBytes) return { kind: "record_too_large", field: "record", limit: LIMITS.recordBytes, actual: size };
  if (!isObj(record)) return null;
  if (opts.ids === false) return fieldViolation(record); // an own record: its identity comes from the key, never from input
  if (!isDeviceId(record.device_id)) return { kind: "bad_id", field: "device_id", limit: 66, actual: String(record.device_id).length };
  const clock = record.causality_clock;
  if (isObj(clock)) for (const k of Object.keys(clock)) if (!isDeviceId(k)) return { kind: "bad_id", field: "causality_clock", limit: 66, actual: k.length };
  return fieldViolation(record);
}

// ---------------------------------------------------------------------------
// Local refusal (DC-01 3.5 e): the plain sentences of the owner-approved design (no internal words).
// ---------------------------------------------------------------------------
const n = (x: number): string => x.toLocaleString("en-US");

/** An own save that would break a limit. `message` is the sentence of a change the user typed. */
export class RecordLimitError extends Error {
  constructor(
    message: string,
    readonly violation: Violation,
    readonly entityId: string,
    /** The same case for a change the user did not type (resolution, undo, restore); `title` names the appointment. */
    readonly untyped: (title: string) => string,
  ) {
    super(message);
    this.name = "RecordLimitError";
  }
}

export function limitError(v: Violation, entityId: string, clockEntries: number | null): RecordLimitError {
  const generic = "This change is too big to keep and share. Shorten the text and save again.";
  const untypedGeneric = (t: string): string => `Tide could not finish this: a change to "${t}" is too big to keep and share. Shorten the text first, then try again.`;
  if (clockEntries !== null) {
    const m = `Tide cannot save changes right now: this device's list of other devices has grown to an unusual size (${n(clockEntries)} entries; a normal group has fewer than 20). This points to a damaged or hostile paired device. Nothing was saved. Your calendar stays readable.`;
    return new RecordLimitError(m, v, entityId, () => m);
  }
  if (v.kind === "record_too_large") return new RecordLimitError(generic, v, entityId, untypedGeneric);
  const untyped = (word: string) => (t: string): string =>
    `Tide could not finish this: the ${word} of "${t}" is longer than the limit (${n(v.actual)} characters, the most is ${n(v.limit)}). Shorten the ${word} first, then try again.`;
  if (v.field === "title") {
    return new RecordLimitError(`The title is too long: ${n(v.actual)} characters, the most is ${n(v.limit)}.`, v, entityId, untyped("title"));
  }
  if (v.field === "calendar_title") {
    return new RecordLimitError(`The calendar name is too long: ${n(v.actual)} characters, the most is ${n(v.limit)}.`, v, entityId, untyped("name"));
  }
  if (v.field === "description") {
    return new RecordLimitError(
      `The notes are too long: ${n(v.actual)} characters, the most Tide can keep and share is ${n(v.limit)}. Shorten them and save again. Nothing was saved.`,
      v, entityId, untyped("notes"));
  }
  if (v.field === "recurrence_rule") {
    return new RecordLimitError("The repeat pattern is too long to keep and share.", v, entityId, untyped("repeat pattern"));
  }
  return new RecordLimitError(generic, v, entityId, untypedGeneric);
}
