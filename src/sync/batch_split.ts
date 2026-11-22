// Tide DC-08 Appendix C.4 (TD-064): byte-sized CHANGES_BATCH splitting.
//
// Greedy, in the given order: a batch takes records while its COMPLETE
// serialized message ({"v":1,"type":"CHANGES_BATCH","changes":[...]}) stays
// at or below targetBytes AND its record count stays at or below maxRecords.
// A record whose one-record message is already over targetBytes goes alone.
// The size is exact: JSON.stringify of an array is "[" + items joined by ","
// + "]", so envelope + record bytes + separators equals the bytes sent.

/** C.4: target size of one CHANGES_BATCH message (1 MiB). */
export const BATCH_TARGET_BYTES = 1_048_576;
/** C.4: second bound, the record count cap of §6.1. */
export const BATCH_MAX_RECORDS = 256;

/** UTF-8 bytes of the CHANGES_BATCH envelope with an empty changes array. */
const EMPTY_BATCH_BYTES = Buffer.byteLength(
  JSON.stringify({ v: 1, type: "CHANGES_BATCH", changes: [] }),
  "utf8",
);

/** UTF-8 bytes of a CHANGES_BATCH message carrying exactly `records`. */
export function changesBatchBytes(records: readonly unknown[]): number {
  let n = EMPTY_BATCH_BYTES + Math.max(0, records.length - 1);
  for (const r of records) n += Buffer.byteLength(JSON.stringify(r), "utf8");
  return n;
}

export function splitChangesByBytes<T>(
  records: readonly T[],
  targetBytes: number = BATCH_TARGET_BYTES,
  maxRecords: number = BATCH_MAX_RECORDS,
): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let curBytes = EMPTY_BATCH_BYTES;
  for (const r of records) {
    const rb = Buffer.byteLength(JSON.stringify(r), "utf8");
    const added = rb + (cur.length > 0 ? 1 : 0);
    if (cur.length > 0 && (cur.length >= maxRecords || curBytes + added > targetBytes)) {
      out.push(cur);
      cur = [];
      curBytes = EMPTY_BATCH_BYTES;
      curBytes += rb;
    } else {
      curBytes += added;
    }
    cur.push(r);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}
