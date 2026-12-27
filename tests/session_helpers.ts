// Test helpers for scripted peers.
//
// runScripted: runs an engine session against a SCRIPTED peer that may end its stream while changes
// are still outstanding. The engine reports that as an INCOMPLETE pull (completion rule O2: stats.outcome),
// not as an exception; these older scenario tests assert on what the engine did with the scripted traffic.
import type { SessionStats, SyncTransport } from "../src/sync/sync_engine.ts";

export async function runScripted(
  engine: { runSession(t: SyncTransport): Promise<SessionStats> },
  transport: SyncTransport,
): Promise<SessionStats> {
  return engine.runSession(transport);
}

// --- completion-rule wire helpers for scripted peers ---------------------------------------------
// The wire now carries servable_upto in HELLO, request_id in REQUEST/BATCH/END and complete in ACK
// (DC-08 Appendix D). Scripted peers that stand in for a real device build their messages with these.
import type { SyncMessage } from "../src/sync/sync_engine.ts";
import type { ChangeRecord } from "../src/sync/change_record.ts";

type Clock = Record<string, number>;
type Range = { device_id: string; lo: number; hi: number };

/** HELLO of a scripted peer that can serve everything its clock names (servable_upto defaults to device_clock). */
export const helloOf = (device_clock: Clock, servable_upto: Clock = device_clock): Extract<SyncMessage, { type: "HELLO" }> => ({
  v: 1,
  type: "HELLO",
  device_clock,
  servable_upto,
});

export const ackOf = (applied_upto: Clock = {}, complete = true): Extract<SyncMessage, { type: "CHANGES_ACK" }> => ({
  v: 1,
  type: "CHANGES_ACK",
  applied_upto,
  complete,
});

/** A request as a scripted peer would send it (the request number is its own choice). */
export const requestOf = (ranges: Range[], request_id = 1): Extract<SyncMessage, { type: "CHANGES_REQUEST" }> => ({
  v: 1,
  type: "CHANGES_REQUEST",
  request_id,
  ranges,
});

/** One batch of an answer. */
export const batchOf = (changes: ChangeRecord[], request_id = 1): Extract<SyncMessage, { type: "CHANGES_BATCH" }> => ({
  v: 1,
  type: "CHANGES_BATCH",
  request_id,
  changes,
});

/**
 * The CHANGES_END an honest server sends for `records` against `ranges`: per range, the highest
 * sequence number sent and how many records were sent.
 */
export function endOf(records: ChangeRecord[], ranges: Range[], request_id = 1): Extract<SyncMessage, { type: "CHANGES_END" }> {
  return {
    v: 1,
    type: "CHANGES_END",
    request_id,
    ranges: ranges.map((r) => {
      const inRange = records.filter((c) => c.device_id === r.device_id && c.local_seq >= r.lo && c.local_seq <= r.hi);
      return {
        ...r,
        served_upto: inRange.length === 0 ? r.lo - 1 : Math.max(...inRange.map((c) => c.local_seq)),
        count: inRange.length,
      };
    }),
  };
}

/** The whole answer to a request: the batch (when something matches) and the CHANGES_END. */
export function answerOf(records: ChangeRecord[], req: Extract<SyncMessage, { type: "CHANGES_REQUEST" }>): SyncMessage[] {
  const matching = records.filter((c) => req.ranges.some((r) => c.device_id === r.device_id && c.local_seq >= r.lo && c.local_seq <= r.hi));
  return [...(matching.length > 0 ? [batchOf(matching, req.request_id)] : []), endOf(matching, req.ranges, req.request_id)];
}
