// REFERENCE implementation of the normative definitions of DC-01 3.5 (d) and design B 2.2.5, written by the test author
// from the contract TEXT, independent of src/. Used by the measurement (design test 25) and to check the built
// implementation (`recordBytes`, the SQL counter formula) against it. Not a test file.

/** DC-01 3.5 d: the compact JSON text of a value; members in sorted order (the byte count does not depend on order). */
export function refJsonText(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean": return v ? "true" : "false";
    case "number": return Object.is(v, -0) ? "0" : String(v); // "numbers as JavaScript prints them"
    case "string": return refString(v);
    case "object": {
      if (Array.isArray(v)) return "[" + v.map(refJsonText).join(",") + "]";
      const o = v as Record<string, unknown>;
      return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => refString(k) + ":" + refJsonText(o[k])).join(",") + "}";
    }
    default: throw new Error(`reference recordBytes: unsupported value of type ${typeof v}`);
  }
}
function refString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0");
    else if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) { out += s[i]! + s[i + 1]!; i++; } // a proper pair stays as it is
      else out += "\\u" + c.toString(16).padStart(4, "0"); // lone surrogate
    } else if (c >= 0xdc00 && c <= 0xdfff) out += "\\u" + c.toString(16).padStart(4, "0"); // lone low surrogate
    else out += s[i]!;
  }
  return out + '"';
}
/** UTF-8 length of the compact JSON text (the escaped lone surrogates are ASCII, so Buffer.byteLength is exact). */
export function refRecordBytes(record: unknown): number {
  return Buffer.byteLength(refJsonText(record), "utf8");
}

/** The counted bytes of one stored change row (design 2.2.5 / DC-07 amendment G.5): payload + causality_clock +
 *  change_id + entity_id + field_path as blobs + 64. `row` is the stored row (payload and clock as JSON TEXT). */
export function refCountedBytes(row: { payload: string; causality_clock: string; change_id: string; entity_id: string; field_path: string }): number {
  const b = (s: string): number => Buffer.byteLength(s, "utf8");
  return b(row.payload) + b(row.causality_clock) + b(row.change_id) + b(row.entity_id) + b(row.field_path) + 64;
}
export const refCountedBytesOfRecord = (r: { payload: unknown; causality_clock: Record<string, number>; change_id: string; entity_id: string; field_path: string }): number =>
  refCountedBytes({ ...r, payload: JSON.stringify(r.payload), causality_clock: JSON.stringify(r.causality_clock) });

export function stats(xs: number[]): { n: number; min: number; median: number; mean: number; p90: number; max: number } {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  const at = (p: number): number => s[Math.min(n - 1, Math.floor(p * n))]!;
  return { n, min: s[0]!, median: at(0.5), mean: Math.round(s.reduce((a, b) => a + b, 0) / n), p90: at(0.9), max: s[n - 1]! };
}
/** Design 2.2.5 rule: allowance = 1.5 x (182,500 changes x counted bytes per change), rounded up to a multiple of 16 MiB. */
export function allowanceRule(bytesPerChange: number): number {
  const MiB = 1024 * 1024;
  return Math.ceil((1.5 * 182_500 * bytesPerChange) / (16 * MiB)) * 16 * MiB;
}
