// Tide DC-08 §4: Sync engine — canonical anti-entropy session flow.
// Transport-agnostic: a SyncTransport delivers JSON messages between two
// endpoints. The engine implements HELLO -> REQUEST/BATCH/ACK with the
// DC-02/DC-03/DC-04 receive pipeline.

import type { ChangeRecord, VectorClock } from "../sync/change_record.ts";
import { validateChangeRecord } from "../sync/change_record.ts";
import { LIMITS, STUB_CHARGE_BYTES, checkRecordLimits, isDeviceId, measuredBytes, usableOrigin } from "./record_limits.ts";
import {
  GLOBAL_ORIGIN,
  clearBudgetMarks,
  counterOf,
  countRefused,
  evaluateRunaway,
  foreignTotal,
  isExcludedFromPull,
  markOf,
  refusedByMark,
  setBudgetMark,
} from "../persistence/storage_bounds.ts";
type VC = VectorClock;
import {
  advanceByMerge,
} from "../sync/vector_clock.ts";
import {
  neededRanges,
  appliedThrough,
  emptyKnowledge,
  isDuplicate,
} from "../sync/knowledge_state.ts";
import {
  applyRemoteChangeDetailed,
  reapplyQuarantinedInPlace,
  recordWaitingNotice,
  missingPrerequisiteOrigin,
  DEPENDS_ON_QUARANTINED_REASON,
  DUPLICATE_DIFFERENT_CONTENT_REASON,
  WAITING_ON_CHANGE_REASON,
  appliedFrontierOf,
  bumpHeldSessions,
  gcHeldChanges,
  type ApplyOutcomeDetailed,
  type EntityMutator,
  quarantineRecord,
  markSeqSkipped,
  isSeqSkipped,
  makeHardBlockCheck,
  hardBlockProducer,
  appendInvalidTally,
  reconcileQuarantineResolutions,
  closeReplacedQuarantine,
  // TD-005 remainder (TD-008): silent resolved-row retention cap at startup.
  pruneResolvedQuarantine,
  markQuarantineResolved,
} from "../persistence/database.ts";
import { registerSelfDevice } from "../persistence/conflict_state.ts";
// TD-006 / DC-16: two-tier peer misbehavior handling (Tier-1 in-memory
// ladder + Tier-2 durable hard block via hardBlockProducer).
import {
  PeerMisbehaviorTracker,
  monotonicWallClock,
  DEFAULT_MISBEHAVIOR_CONFIG,
} from "./misbehavior.ts";
import type { Database } from "better-sqlite3";
// DC-08 Appendix C.4: byte-sized CHANGES_BATCH splitting.
import { BATCH_TARGET_BYTES, splitChangesByBytes } from "./batch_split.ts";
// DC-09 full-state snapshot construction/application (M-7 trigger layer).
import {
  SnapshotStream,
  buildSnapshot,
  heldCutoffs,
  readAppliedUpto,
  refusesDeclaredFrontier,
  type Snapshot,
  type SnapshotEntry,
} from "./full_state.ts";
import {
  GAP_ROUND_LIMIT,
  OfferDedup,
  TriggerStateTracker,
  offerSessionKey,
  resolveOfferRace,
} from "./full_state_triggers.ts";
// DC-10: revocation propagation rides every sync session as piggyback
// traffic (§2.2) with per-peer ACK bookkeeping (§2.5/§3).
import type {
  RevocationTriple,
  SignedRevocation,
} from "../security/revocation.ts";

function sigToHex(sig: Uint8Array): string {
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Pkg4 (QA M-3 / QA-1 F3, correlated BND-08): bounded per-message idle
 * timeout for the sync session's blocking receive points.
 *
 * SEMANTICS (deliberate, documented):
 *   - WHAT is timed: per-MESSAGE IDLE, not whole-session. The clock restarts
 *     on every received message, so a slow-but-alive peer that is actively
 *     transferring (e.g. a 60k-change migration batch arriving as ~235
 *     CHANGES_BATCH messages) can never false-time out, no matter how long
 *     the whole session runs.
 *   - VALUE (15s): the QA migration tests ran 60k changes over loopback at
 *     batch=256 (~235 batches); healthy per-message gaps there are
 *     milliseconds — three orders of magnitude below this bound — while a
 *     genuinely stalled/dead peer (laptop sleep, power loss, NAT timeout:
 *     no FIN, no data) is detected within 15s worst case. Consistent with
 *     the campaign's REQUEST_TIMEOUT (15s) convention; no literal constant
 *     of that name existed in the tree, so this is its canonical home.
 *   - TERMINATION: the initiator throws SyncIdleTimeoutError out of
 *     runSession. Applied batches stay committed (each batch is applied in
 *     its own transaction and is idempotent by change_id — nothing to roll
 *     back); unapplied ranges are simply not requested again this session.
 *   - RETRY: always safe. Sync is idempotent by change_id; the next sync
 *     recomputes neededRanges from knowledge state and re-requests exactly
 *     what is missing (applied_upto never regresses — it only advances
 *     transactionally per batch).
 *   - CALLER: the sidecar's sync_now surfaces the error as a deterministic
 *     ok:false ("sync session timed out waiting for peer ...") — it returns,
 *     never hangs, in every peer-failure mode (stall, power loss, FIN close,
 *     unroutable host — the last bounded separately by the sync_now connect
 *     watchdog in sidecar_server.ts).
 */
export const SYNC_IDLE_TIMEOUT_MS = 15_000;

/**
 * TD-020: bounded post-ACK drain length, in receiveWithTimeout polls.
 * Sibling messages (REVOCATIONS_ACK, late CHANGES_BATCH) sitting behind the
 * peer's CHANGES_ACK terminator are processed before the barrier exits; this
 * many consecutive quiet polls ends the drain. A poll-count bound (not a
 * time value): the idle/idle-bound semantics are untouched.
 */
const DRAIN_POST_ACK_POLLS = 10;

/** Sentinel for "the idle window elapsed" — distinct from null (peer closed). */
const IDLE_TICK = Symbol("pkg4-idle-timeout");

/**
 * Deterministic timeout failure for a stalled/dead peer. The message is
 * stable: it is the string sync_now callers see as ok:false error.
 */
export class SyncIdleTimeoutError extends Error {
  constructor(
    /** Which protocol point went idle (e.g. "HELLO", "pull/CHANGES_BATCH"). */
    readonly phase: string,
    readonly idleMs: number,
  ) {
    super(
      `sync session timed out waiting for peer (no message for ${idleMs}ms in ${phase})`,
    );
    this.name = "SyncIdleTimeoutError";
  }
}

function sigFromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export type SyncMessage =
  | {
      v: 1;
      type: "HELLO";
      /** Knowledge (DC-02): everything this device has heard about. */
      device_clock: VC;
      /**
       * Completion rule C1: per origin device, the highest sequence number this
       * device can actually SERVE (every change from 1 up to it is stored).
       */
      servable_upto: VC;
    }
  | {
      v: 1;
      type: "CHANGES_REQUEST";
      /** Completion rule M1: chosen by the receiver, echoed by BATCH and END. */
      request_id: number;
      ranges: Array<{ device_id: string; lo: number; hi: number }>;
    }
  | {
      v: 1;
      type: "CHANGES_BATCH";
      request_id: number;
      changes: ChangeRecord[];
    }
  | {
      v: 1;
      /** Completion rule M2: ends the answer to one request. */
      type: "CHANGES_END";
      request_id: number;
      ranges: Array<{
        device_id: string;
        lo: number;
        hi: number;
        /** Highest sequence number actually sent for this range (lo - 1 when none). */
        served_upto: number;
        /** Number of records actually sent for this range. */
        count: number;
      }>;
    }
  | {
      v: 1;
      type: "CHANGES_ACK";
      applied_upto: Record<string, number>;
      /** Completion rule M4: true only when the sender's pull COMPLETED (O1). */
      complete: boolean;
    }
  // --- DC-08 §3.6 full-state handshake carriers (DC-09 owns WHEN) ---
  | {
      v: 1;
      type: "FULL_STATE_OFFER";
      snapshot_clock: VC;
      snapshot_size_hint_bytes?: number;
      /** DC-08 Appendix B: the sender's applied frontier (absent on older peers). */
      applied_upto?: VC;
      /** DC-09 §3.2: set on user-initiated offers (diagnostics only). */
      user_initiated?: boolean;
      /**
       * Pkg1 (QA C-1): set when the offer is a DC-09 §3 Trigger A distress
       * signal (persistent unservable gaps). The receiver answers with its
       * own offer (a data request), never with the §7.3 device-id race —
       * the gapped side must RECEIVE full state, and when the gapped side
       * wins the id race it otherwise streams its own (useless) snapshot
       * instead, stranding the gap forever.
       */
      reason?: "GAP_ROUNDS";
      /**
       * Engine extension: sender device id so the receiver can run the
       * deterministic §7.3 race resolution without transport-level context.
       */
      sender_device_id?: string;
    }
  | { v: 1; type: "FULL_STATE_ACCEPT"; offer_snapshot_clock_digest?: string }
  | {
      v: 1;
      type: "FULL_STATE_SNAPSHOT";
      snapshot_clock: VC;
      /** DC-08 Appendix B: the sender's applied frontier (absent on older peers). */
      applied_upto?: VC;
      entities: SnapshotEntry[];
      tombstones?: Snapshot["tombstones"];
      /** Engine extension: marks the last message of the snapshot stream. */
      final?: boolean;
    }
  // --- DC-08 §3.7 / DC-10 §2.2–§3 revocation piggyback carriers ---
  | {
      v: 1;
      type: "REVOCATION_RECORDS";
      /** Hex-encoded detached signatures over canonical record bytes. */
      records: Array<{ record: SignedRevocation["record"]; signature_hex: string }>;
    }
  | { v: 1; type: "REVOCATIONS_ACK"; accepted: RevocationTriple[] };

/**
 * DC-10 boundary adapter handed to the engine by the composition root.
 * The engine calls it at the right points in the session flow; all trust
 * decisions stay inside the security layer (DC-10 §4).
 */
export interface RevocationChannel {
  /** §2.2: ALL accepted records not yet ACKed by this peer. */
  queueFor(peerDeviceId: string): SignedRevocation[];
  /** DC-05 §7.2 verify + store-once acceptance of one inbound record. */
  acceptInbound(signed: SignedRevocation, fromPeer: string): Promise<boolean>;
  /** Triples this device has ACCEPTED (sent as REVOCATIONS_ACK, §3). */
  acceptedTriples(): RevocationTriple[];
  /** §2.5: mark the peer's ack claims; stops re-sending to them. */
  recordAck(fromPeer: string, triples: RevocationTriple[]): void;
  /**
   * DC-05 Appendix A.2 (DC-27 P12): per known-revoked producer, the highest
   * history cutoff held. Changes with seq > cutoff are dropped on arrival
   * and never requested. Optional: channels without it reject nothing.
   */
  revokedCutoffs?(): Map<string, number>;
}

/**
 * DC-08 §3.7 / TR-7 (DC-27 TR-10): a VALID revocation naming the CURRENT
 * peer was accepted. The session stops: no further requests, batches or
 * ACKs (not even the REVOCATIONS_ACK for the record itself).
 */
export class PeerRevokedCutoff extends Error {
  constructor() {
    super("session ended: the peer was revoked during this session");
    this.name = "PeerRevokedCutoff";
  }
}

/**
 * DC-27 V8: the peer closed the channel before sending HELLO. Thrown only
 * after the transport (TCP + Noise handshake) was established, so a caller
 * can tell "closed after handshake" (e.g. the peer refused us at its trust
 * gate) from "unreachable" (connect/handshake failure).
 */
export class PeerClosedBeforeHelloError extends Error {
  constructor() {
    super("protocol violation: expected HELLO, got closed");
    this.name = "PeerClosedBeforeHelloError";
  }
}

export interface SyncTransport {
  /** Send one message to the peer; resolves when handed off. */
  send(msg: SyncMessage): Promise<void>;
  /** Resolve the next inbound message (or null when peer closes). */
  receive(): Promise<SyncMessage | null>;
  /**
   * TD-020: optional deterministic end-of-session signal. runSession invokes
   * this in a finally once the session is over so the PEER side's pending
   * receive resolves as clean EOF (null) instead of parking on an idle
   * bound. Implementations close the LOCAL inbound path and propagate EOF to
   * the peer per the carrier's semantics (FIN on TCP, waiter release on
   * in-memory pipes). Optional: test doubles without it are unaffected.
   */
  close?(): void;
  /**
   * DC-08 Appendix C.3: optional count of carrier frames (whole messages or
   * fragments) received so far. When present, the idle bound treats a
   * change as peer activity, so it measures silence, not the time a large
   * fragmented message takes. Transports without it keep the plain
   * per-message bound.
   */
  receivedFrames?(): number;
}

/**
 * A2 (design 2.1): what the restore rule found. The peer remembers more changes made BY THIS DEVICE than this device
 * holds (max of its device_clock and servable_upto entry for us, against our highest own number in `changes`).
 */
export interface RestoreSuspicion {
  peerId: string | null;
  peerClaim: number;
  ownMax: number;
}

/** Thrown right after HELLO when the restore rule fires: the session ends before any merge or pull. */
export class RestoreSuspectedError extends Error {
  constructor(readonly suspicion: RestoreSuspicion) {
    super("restore suspected: the peer remembers more of our changes than we hold");
    this.name = "RestoreSuspectedError";
  }
}

export interface SyncEngineDeps {
  db: Database;
  selfDeviceId: string;
  /**
   * A2 (design 2.1): when provided, the restore rule runs on every HELLO (before the merge of the peer's clock).
   * Called once, synchronously, before the session ends with RestoreSuspectedError.
   */
  onRestoreSuspected?: (s: RestoreSuspicion) => void;
  knowledge?: import("../sync/knowledge_state.ts").KnowledgeState;
  /** Entity mutation for an applied change (domain layer hook). */
  mutateEntity?: EntityMutator;
  maxBatchRecords?: number;
  /**
   * DC-09 §3 trigger bookkeeping (streaks persist across sessions when
   * provided); a fresh per-engine tracker is used otherwise.
   */
  triggers?: TriggerStateTracker;
  /** Stable identity of the connected peer, when known at session level. */
  peerDeviceId?: string;
  /**
   * DC-10 revocation propagation adapter (§2.2/§2.5). When provided,
   * REVOCATION_RECORDS / REVOCATIONS_ACK piggyback on every session.
   */
  revocations?: RevocationChannel;
  /**
   * TD-006 / DC-16: per-peer misbehavior tracker (Tier-1 in-memory ladder).
   * Shared instance across sessions keeps ladder state alive process-wide;
   * a fresh engine without one gets its own (in-memory fails OPEN either
   * way — restart always clears Tier-1 state, DC-16 §2.3).
   */
  misbehavior?: PeerMisbehaviorTracker;
  /**
   * Pkg4 (QA M-3): per-message idle bound in ms for the initiator's blocking
   * receive points (HELLO wait, pull-phase batch wait). Defaults to
   * SYNC_IDLE_TIMEOUT_MS (15s). Idle resets on EVERY received message, so
   * any value generous vs. per-message latency is safe for arbitrarily
   * large transfers. Tests inject small values (e.g. 300) for speed.
   */
  idleTimeoutMs?: number;
  /**
   * Full-state snapshots (offers, streams, applying them). Default OFF in
   * this release: a device never offers one, declines every incoming offer
   * and drops unsolicited snapshot messages. A gap that cannot be served is
   * simply requested again in the next session. Tests that exercise
   * snapshot traffic opt in with `snapshots: true`. The snapshot library
   * functions themselves are unaffected.
   */
  snapshots?: boolean;
}

export interface SyncEngine {
  runSession(transport: SyncTransport): Promise<SessionStats>;
}

export interface SessionStats {
  sent: number;
  receivedApplied: number;
  receivedBuffered: number;
  receivedDuplicate: number;
  /**
   * Changes whose target entity does not exist here yet (edit before create).
   * Not stored, read position not advanced; retried by the next pull.
   */
  receivedNotApplicableYet?: number;
  /**
   * Changes whose target (row) is gone while every prerequisite is in (e.g. an
   * edit of a deleted event, DC-27 TR-8): stored in history, read position
   * advances, no row write.
   */
  receivedTargetGone?: number;
  /**
   * A change (origin device, seq) arrived again with content that differs
   * from the stored copy (possible restore from an older backup). Detection
   * only: the stored copy is kept and a quarantine row records the arrival.
   */
  receivedDuplicateDifferentContent?: number;
  /** TD-001: records durably quarantined (outcome class is exclusive). */
  receivedQuarantined: number;
  /**
   * TD-006 / DC-16 §3: records dropped AT INTAKE while that producer was
   * throttled/suspended (one aggregated counter — no quarantine rows, skip
   * entries, or UI entries per packet). Hard-block drops are NOT counted
   * here (they cost nothing and are visible via the hard_blocks row).
   */
  receivedDroppedIntake: number;
  /** Records dropped on arrival because their producer is hard-blocked (counts only; decides the "not_accepted" reason). */
  receivedDroppedBlocked?: number;
  /**
   * DC-26 v2 (owner 2026-11-14, review MINOR-3): local rows a received
   * FULL_STATE snapshot deleted (absence rule + inherited tombstones).
   * Counted apart from receivedApplied so its meaning stays unchanged.
   */
  snapshotDeletions?: number;
  /**
   * DC-27 §4.14: changes dropped because their producer is known-revoked
   * and their seq is above the held cutoff (no quarantine row, no skip row).
   */
  receivedRejectedRevoked?: number;
  /** Batch B (DC-08 F.4): records dropped at the refusal gate (a mark, an allowance or the ceiling); never stored, never fed to the ladder. */
  refusedStorage?: number;
  /**
   * DC-09 Appendix A.2: full-state offers and snapshot messages declined
   * because the sender's declared applied frontier is missing, malformed or
   * above a held revocation cutoff. Silent; not a misbehavior signal.
   */
  snapshotsDeclined?: number;
  /** DC-27 TR-10: true when the session ended by the mid-session cutoff. */
  peerRevoked?: boolean;
  /**
   * Pkg6 (item 8): true when this session's HELLO carried the DC-02 §4.1
   * "impossible under honest operation" anomaly — the peer advertised a
   * clock component for OUR device id greater than our own (identity theft
   * or non-conformant same-id restore). Health cue only; also logged and
   * counted (getHelloClockAnomalyCount).
   */
  helloClockAnomaly?: boolean;
  /** Completion rule M1/M2: CHANGES_REQUEST messages this side sent in the session. */
  requestsSent: number;
  /**
   * Completion rule O1-O3: how THIS side's pull ended. Absent only when the
   * session ended before the pull phase decided (a failed session) or was cut
   * off by a revocation.
   */
  outcome?: PullOutcome;
  /**
   * Completion rule S1-S3: what this side knows about the OTHER side's pull,
   * from the other side's final CHANGES_ACK ("complete"). No ACK = may not
   * have received everything.
   */
  peerReceived?: "complete" | "may_not_have_all";
  /** The connection ended (or failed) during the pull: nothing more is sent or served. */
  connectionEnded?: boolean;
}

/**
 * Completion rule (DC-08 Appendix D): the outcome of one pull, decided by the
 * receiver. A clean close or an acknowledgement is never evidence of
 * completeness; only the count of needed numbers that are APPLIED or resolved
 * (C4) is.
 */
export interface PullOutcome {
  state: "complete" | "incomplete";
  /** C3: numbers needed from this peer at the start of the pull. */
  needed: number;
  /** Of those, applied or resolved at the end. */
  received: number;
  reason?: "interrupted" | "held" | "not_accepted" | "not_servable" | "storage_limit" | "runaway";
  /** reason held: the origin device whose change never arrived. */
  held_origin?: string;
  /** reason storage_limit / runaway: the refused origin (absent for the global ceiling). */
  limited_origin?: string;
  /** reason storage_limit: true when the overall ceiling (every foreign origin) is what holds. */
  overall?: boolean;
  /** reason not_servable: how many changes the peer announced but could not send. */
  unservable?: number;
}

/**
 * Pkg6 (item 8, pkg5b-review §3/§6-A recommendation): process-lifetime count
 * of HELLO clock anomalies (see noteHelloClockAnomaly). A health cue for
 * operators/diagnostics — NOT enforcement (DC-16 v1: the misbehavior ladder
 * is deliberately not fed; a warning log accompanies every increment).
 */
let helloClockAnomalyCount = 0;

export function getHelloClockAnomalyCount(): number {
  return helloClockAnomalyCount;
}

interface KnowledgeHolder {
  knowledge: NonNullable<SyncEngineDeps["knowledge"]> & {
    /** lastKnownClock(peer): what each peer has advertised/ACKed (DC-06 §2.1) */
    peerAdvertised?: Record<string, number>;
  };
}

/**
 * A change held (not applicable yet: a prerequisite from another device has
 * not arrived) at the END of this many sessions gets a visible "waiting on a
 * change from device X" item in the Sync Errors list. The count is stored in
 * the database (held_changes), so it survives a restart. The item never skips
 * the seq: the change keeps being held and re-requested.
 */
export const HELD_SESSIONS_BEFORE_NOTICE = 3;

/** One macrotask turn: applying a batch is synchronous, so other sockets (a second device's handshake) are served between batches. */
const yieldToEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  registerSelfDevice(deps.db, deps.selfDeviceId); // A1: "own" changes are the ones this device wrote (conflict_state.ts)
  const knowledge = deps.knowledge ?? loadKnowledgeFromDb(deps.db);
  // TD-001 (6): restart-time revalidation. ONLY unresolved rows whose reason
  // is explicitly retryable are re-checked (allow-list, see
  // revalidateQuarantine): now-valid records apply idempotently (skip row
  // removed, frontier may advance); still-invalid ones remain quarantined
  // with their skip row. Validation is NOT weakened.
  // Keep this an allow-list. Do NOT turn it into "all rows except ...":
  // re-running a duplicate-content warning applies its OTHER copy (the real
  // change is then replaced or skipped), and re-running a row the user
  // resolved undoes "Skip this change on this device". Any new quarantine
  // reason is therefore NOT re-checked unless it is added to the allow-list
  // deliberately.
  revalidateQuarantine(deps.db, deps.mutateEntity, knowledge);
  // TD-005 hook (one line, per integration note): after a revalidation pass
  // that applied formerly-quarantined records, mark those rows resolved.
  reconcileQuarantineResolutions(deps.db);
  closeReplacedQuarantine(deps.db); // DC-08 D.7: entries a stored valid whole-appointment record has made stale
  // TD-008 closure: resolved-row retention cap (keep newest 1,000). Silent
  // by design — resolved rows are non-actionable. Also re-run after each new
  // resolution (retryQuarantineRecord / reconcile paths call prune at the
  // engine boundary; see sidecar retry_quarantine op). Active rows are
  // NEVER pruned.
  pruneResolvedQuarantine(deps.db);
  const holder: KnowledgeHolder = { knowledge };
  const maxBatch = deps.maxBatchRecords ?? 256;
  // Pkg4 (QA M-3): per-message idle bound (see SYNC_IDLE_TIMEOUT_MS docs).
  const idleTimeoutMs = deps.idleTimeoutMs ?? SYNC_IDLE_TIMEOUT_MS;
  // DC-09 §3 trigger bookkeeping; streaks are per peer/direction. Session
  // start resets the Trigger-A streak (§3.1); dedup is per-session (§3.5).
  const triggers = deps.triggers ?? new TriggerStateTracker();
  let sessionDedup = new OfferDedup();
  // TD-006 / DC-16: Tier-1 tracker (in-memory, fails OPEN). The Tier-2 hard
  // block is written durably through the onHardBlock hook; the intake gate
  // re-checks the DURABLE row on every record so a hard block applies
  // instantly from any ladder level and survives restarts.
  const misbehavior =
    deps.misbehavior ??
    new PeerMisbehaviorTracker(DEFAULT_MISBEHAVIOR_CONFIG, monotonicWallClock);
  // The durable Tier-2 write ALWAYS goes through this engine's database,
  // including for an injected tracker (hook is attached, not replaced).
  //
  // TD-007 (4), documented constraint: the hook is a single slot, so every
  // engine built on a SHARED tracker re-points it at its own database (last
  // engine wins). The product builds one engine per session, all on the one
  // sidecar database, so every assignment is equivalent. A tracker shared by
  // engines on DIFFERENT databases would write hard blocks into whichever
  // database bound last: never share one tracker across databases.
  misbehavior.onHardBlock = (p) => hardBlockProducer(deps.db, p);
  // TD-007 (1): the intake gate runs per arriving record; prepare its
  // durable hard-block lookup once per engine, not once per record.
  const isHardBlocked = makeHardBlockCheck(deps.db);
  // Pkg6 (QA-1 F-6): drain zombie pending rows left by an aborted session
  // (frontier already past them) BEFORE the engine's knowledge is first used.
  gcZombiePending();

  /**
   * H-4: one cached pending receive per session/transport. Calling this
   * never starts a second overlapping transport.receive() while one is
   * already in flight; when it resolves (or rejects), the slot clears so
   * the next call starts a fresh receive.
   */
  function nextMessage(
    transport: SyncTransport,
  ): () => Promise<SyncMessage | null> {
    let pending: Promise<SyncMessage | null> | null = null;
    return (): Promise<SyncMessage | null> => {
      if (pending === null) {
        pending = transport.receive().then(
          (msg) => {
            pending = null;
            return msg;
          },
          (err) => {
            pending = null;
            throw err;
          },
        );
      }
      return pending;
    };
  }

  /**
   * Pkg4 (QA M-3): bounded receive for the session's BLOCKING await points —
   * the peer HELLO wait and the pull-phase CHANGES_BATCH wait. Races the
   * (H-4-cached) receive against ONE idle window of idleTimeoutMs.
   *
   *   - A received message resets the idle clock by definition: the window
   *     is per wait, so an actively progressing transfer never trips it.
   *   - null (peer closed cleanly) is returned as-is — existing null
   *     handling (break/return) is unchanged and remains deterministic.
   *   - On idle expiry we throw SyncIdleTimeoutError: the session terminates
   *     deterministically, applied batches stay committed, and the caller
   *     (sync_now) gets a deterministic error instead of hanging forever.
   *   - The abandoned pending receive gets a no-op catch so a late
   *     rejection (transport teardown) can never surface as an
   *     unhandledRejection after the session has terminated.
   */
  async function receiveIdleBounded(
    getNext: () => Promise<SyncMessage | null>,
    phase: string,
  ): Promise<SyncMessage | null> {
    const pending = getNext();
    // DC-08 Appendix C.3: frames received during the window (fragments of a
    // large message) are peer activity; the window re-arms with the SAME
    // value. A window with no frame at all still fails as before.
    const frames = (): number | undefined => sessionTransport?.receivedFrames?.();
    let seen = frames();
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<typeof IDLE_TICK>((resolve) => {
        timer = setTimeout(() => resolve(IDLE_TICK), idleTimeoutMs);
      });
      let msg: SyncMessage | null | typeof IDLE_TICK;
      try {
        msg = await Promise.race([pending, idle]);
      } catch (e) {
        clearTimeout(timer);
        throw e;
      }
      clearTimeout(timer);
      if (msg !== IDLE_TICK) return msg;
      const now = frames();
      if (now !== undefined && now !== seen) {
        seen = now;
        continue;
      }
      void pending.catch(() => {}); // late transport failure: not ours anymore
      throw new SyncIdleTimeoutError(phase, idleTimeoutMs);
    }
  }

  /**
   * Pkg6 (QA-1 F-6): zombie pending_changes GC. A pending row whose seq is
   * at/below the producer's durable applied_upto frontier can NEVER be
   * drained (drain only fires while the frontier advances through it; any
   * re-delivery at/below the frontier classifies as duplicate, and the
   * snapshot path's F3 cleanup covers only that one path) — a session
   * aborted mid-transfer leaves such zombies behind forever, polluting
   * post-restart knowledge. Delete every pending row at/below its producer
   * frontier; rows ABOVE the frontier (legitimately buffered, gap still
   * open) and rows for producers with no frontier row are untouched. The
   * in-memory knowledge mirror is refreshed from the DB only when something
   * was actually deleted. Runs at engine construction (covers the
   * abort-then-restart case) and at each session start (covers long-lived
   * engine instances whose frontier advanced past a buffered seq mid-life,
   * e.g. via snapshot application).
   */
  function gcZombiePending(): void {
    const res = deps.db
      .prepare(
        `DELETE FROM pending_changes WHERE (device_id, local_seq) IN (
           SELECT p.device_id, p.local_seq FROM pending_changes p
           JOIN applied_upto a ON a.producer_device_id = p.device_id
           WHERE p.local_seq <= a.applied_through)`,
      )
      .run();
    if (res.changes === 0) return;
    // Mirror the durable GC onto the caller-visible knowledge object.
    const fresh = loadKnowledgeFromDb(deps.db);
    holder.knowledge.pending = fresh.pending;
  }

  function getDeviceClockDb(): VC {
    const rows = deps.db
      .prepare("SELECT peer_device_id AS d, max_seq AS s FROM device_clock")
      .all() as Array<{ d: string; s: number }>;
    const clock: VC = {};
    for (const r of rows) clock[r.d] = r.s;
    return clock;
  }

  /**
   * Pkg6 (item 8, pkg5b-review §3/§6-A recommendation): HELLO clock-anomaly
   * signal. A peer advertising a clock component for OUR device id GREATER
   * than our own device_clock[self] is impossible under honest operation:
   * only our own T1 writes advance device_clock[self], so no honest peer can
   * know a higher self seq than we produced (DC-02 §4.1). Seeing one means
   * identity theft (another device operating under our id) or a
   * non-conformant raw same-id backup-restore (DC-05 §2.2 / DC-02 §4.3:
   * restore = new identity). v1 disposition per pkg5b-review: log a warning
   * + count it (getHelloClockAnomalyCount) + flag the session stats. This is
   * a HEALTH CUE ONLY, not enforcement: the misbehavior ladder is
   * deliberately NOT fed (an anomalous HELLO is not a record arrival), no
   * clock merge is skipped (the element-wise MAX merge makes inflation
   * harmless — pkg5b-review §4.3), and no session is terminated.
   */
  function noteHelloClockAnomaly(
    peerClock: VC,
    peerKey: string,
    stats: SessionStats,
  ): void {
    const advertised = peerClock[deps.selfDeviceId];
    if (typeof advertised !== "number" || !Number.isFinite(advertised)) return;
    const own = getDeviceClockDb()[deps.selfDeviceId] ?? 0;
    if (advertised <= own) return;
    helloClockAnomalyCount++;
    stats.helloClockAnomaly = true;
    console.warn(
      `[tide][health] HELLO clock anomaly: peer session (${peerKey}) ` +
        `advertises device_clock[${deps.selfDeviceId}] = ${advertised} > ` +
        `our own ${own}. Impossible under honest operation (DC-02 §4.1) — ` +
        `indicates identity theft or a non-conformant same-id restore. ` +
        `Health cue only; no enforcement action taken (DC-16 v1).`,
    );
  }

  function mergeDeviceClock(db: Database, clock: Record<string, number>): void {
    const upsert = db.prepare(`
      INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
      ON CONFLICT(peer_device_id) DO UPDATE SET
        max_seq = MAX(max_seq, excluded.max_seq)`);
    for (const [d, s] of Object.entries(clock)) upsert.run(d, s);
  }

  /**
   * Pkg5b (QA M-4 companion): seed the durable knowledge state with the
   * device's OWN contiguous frontier (applied_upto[self] = max own local_seq
   * across `changes` and `device_clock` — the same allocation rule T1 uses).
   *
   * A device has, by definition, applied every record it produced at T1
   * (the T1 transaction wrote both), so this is truthful knowledge, not a
   * shortcut. Before Pkg5b the value existed only by ACCIDENT: the
   * every-session Trigger A snapshot exchange merged snapshot_clock (which
   * contains self) into applied_upto. Fixing the trigger (neededRanges
   * excluding self) removed that accident, and T2 then misclassified
   * re-delivery of the device's OWN records (a peer echoing them back) as
   * buffer/apply instead of duplicate — qa5 probe P3 caught it. Seeding at
   * session start restores the correct dedup classification durably (T2
   * reloads knowledge from the DB inside its transaction) without a schema
   * or persistence-layer change. MAX-merge keeps it monotone with T2.
   */
  function seedSelfAppliedFrontier(): void {
    const row = deps.db
      .prepare<[string, string], { m: number | null }>(
        `SELECT MAX(s) AS m FROM (
           SELECT MAX(local_seq) AS s FROM changes WHERE device_id = ?
           UNION ALL
           SELECT (SELECT max_seq FROM device_clock WHERE peer_device_id = ?)
         )`,
      )
      .get(deps.selfDeviceId, deps.selfDeviceId);
    const frontier = row?.m ?? 0;
    if (!Number.isFinite(frontier) || frontier <= 0) return;
    deps.db
      .prepare(
        `INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, ?)
         ON CONFLICT(producer_device_id) DO UPDATE SET
           applied_through = MAX(applied_through, excluded.applied_through)`,
      )
      .run(deps.selfDeviceId, frontier);
    if ((holder.knowledge.appliedUpto[deps.selfDeviceId] ?? 0) < frontier) {
      holder.knowledge.appliedUpto[deps.selfDeviceId] = frontier;
    }
  }

  /** Changes held in the current session that were not applied later in it. */
  const sessionHeld = new Map<string, ChangeRecord>();
  /** receivedApplied when a change was last held: a retry can only help if something applied after it. */
  let appliedAtLastHold = -1;
  const heldKey = (r: ChangeRecord): string => `${r.device_id}#${r.local_seq}`;
  function noteHeldAtSessionEnd(): void {
    gcHeldChanges(deps.db);
    for (const record of sessionHeld.values()) {
      const n = bumpHeldSessions(deps.db, record.device_id, record.local_seq);
      if (n >= HELD_SESSIONS_BEFORE_NOTICE) {
        recordWaitingNotice(
          deps.db,
          record,
          missingPrerequisiteOrigin(deps.db, record) ?? record.device_id,
        );
      }
    }
    sessionHeld.clear();
  }

  /** The transport of the running session (idle-bound frame activity, C.3). */
  let sessionTransport: SyncTransport | undefined;

  async function runSession(transport: SyncTransport): Promise<SessionStats> {
    sessionHeld.clear();
    appliedAtLastHold = -1;
    sessionTransport = transport;
    const stats: SessionStats = {
      sent: 0,
      receivedApplied: 0,
      receivedBuffered: 0,
      receivedDuplicate: 0,
      receivedQuarantined: 0,
      receivedDroppedIntake: 0,
      requestsSent: 0,
    };
    try {
      return await runSessionInner(transport, stats);
    } catch (err) {
      if (!(err instanceof PeerRevokedCutoff)) {
        // The caller reports a failed session with what had been decided so
        // far (its pull outcome, what the peer acknowledged).
        if (typeof err === "object" && err !== null) {
          (err as { sessionStats?: SessionStats }).sessionStats = stats;
        }
        throw err;
      }
      // DC-08 §3.7: close the session cleanly; nothing further is sent.
      try {
        transport.close?.();
      } catch {
        /* close must never mask the session's own outcome */
      }
      stats.peerRevoked = true;
      return stats;
    } finally {
      // DC-09 §7.2 (TD-047): a stream the session did not finish writes
      // nothing; drop its staged rows.
      dropSnapshotStream();
      noteHeldAtSessionEnd();
    }
  }

  async function runSessionInner(
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<SessionStats> {
    // DC-09 §3.5: offers_made_this_session is in-memory only; a new session
    // gets fresh dedup state.
    sessionDedup = new OfferDedup();
    gapRounds = 0;
    // Pkg7 review (finding 1, sev 4): the stash is engine-scoped and must be
    // per-session too. A stale stashed CHANGES_ACK from session N-1 would be
    // consumed by the new stash-first barrier consult and satisfy the
    // session-end terminator before the real peer ACK arrives (closing the
    // transport on a phantom ACK). Same root as TD-019 F3; fixed here.
    stashed.length = 0;
    peerAckSeen = false;
    revocationAckDue = false;
    // DC-09 Appendix A.2: a declined snapshot stream stays declined.
    snapshotStreamDeclined = false;
    // Pkg5b: truthful self-frontier seeding BEFORE the pull loop (see doc).
    seedSelfAppliedFrontier();
    // Pkg6 (QA-1 F-6): same GC for long-lived engine instances — a frontier
    // that advanced past a buffered seq mid-life (e.g. snapshot application)
    // must not leave the zombie behind until the next restart.
    gcZombiePending();

    // DC-08 F.5: a budget mark clears at a session start once the count fell to 90 percent of its limit.
    clearBudgetMarks(deps.db, deps.selfDeviceId);

    // --- HELLO exchange ---
    const hello: SyncMessage = {
      v: 1,
      type: "HELLO",
      device_clock: getDeviceClockDb(),
      servable_upto: computeServableUpto(),
    };
    await transport.send(hello);
    stats.sent++;

    // Pkg4 (QA M-3): bounded — a peer that never answers HELLO (silent
    // accept, half-open TCP) terminates the session deterministically.
    const peerHello = await expectType(
      () => receiveIdleBounded(nextMessage(transport), "HELLO"),
      "HELLO",
    );
    assertServableUpto(peerHello.servable_upto);
    checkRestoreRule(peerHello);
    advancePeerKnowledge(peerHello.device_clock);
    // Stable key for per-peer trigger state (§3.1: streaks are per-peer,
    // per-direction). Prefer the configured peer id; fall back to the
    // advertised clock's producer set.
    const peerKey =
      deps.peerDeviceId ?? derivePeerKey(peerHello.device_clock);
    triggers.resetStreak(peerKey); // §3.1: streak resets at session start
    // Pkg6 (item 8): DC-02 §4.1 impossibility signal — health cue, not
    // enforcement (see noteHelloClockAnomaly doc).
    noteHelloClockAnomaly(peerHello.device_clock, peerKey, stats);

    // --- DC-10 §2.2: push our full revocation queue for this peer ---
    await pushRevocationQueue(transport, stats);

    // --- pull what we need (completion rule C2-C4, M1-M3, O1-O3) ---
    // C2: the session target is what the peer announced it can SERVE
    // (never its device_clock, which also holds numbers it only heard of),
    // lowered to the cutoff of a removed device (DC-27). It never moves.
    // Pkg5b (QA M-4): self-produced sequences are never needed.
    const target = pullTarget(peerHello.servable_upto);
    const neededTotal = missingNumbers(target);
    let unservable = 0;
    let interrupted: { detail?: string } | undefined;
    // M2: ONE request at a time; its answer is read up to its CHANGES_END
    // before the next request. A new request follows only after PROGRESS (a
    // change held for a prerequisite may become applicable once the
    // prerequisite arrived in the same answer). It never follows a round
    // without progress (a retry cannot help a held change, A4), an answer that
    // says the peer cannot send something (M3), or an interrupted connection.
    // Every round strictly lowers the missing count, so no round bound exists
    // that could end a session.
    let missingBefore = neededTotal;
    for (;;) {
      // A refused origin (sticky mark, global mark; also one that tripped during this very session) is not requested again.
      const ranges = clampRevoked(neededRanges(holder.knowledge, target, deps.selfDeviceId)).filter(
        (r) => r.device_id === deps.selfDeviceId || isExcludedFromPull(deps.db, r.device_id) === undefined,
      );
      if (ranges.length === 0) break;
      const requestId = stats.requestsSent + 1;
      await transport.send({ v: 1, type: "CHANGES_REQUEST", request_id: requestId, ranges });
      stats.sent++;
      stats.requestsSent++;
      const answer = await readAnswer(requestId, ranges, nextMessage(transport), transport, stats);
      if (answer.kind === "interrupted") {
        interrupted = { detail: answer.detail };
        break;
      }
      unservable += answer.unservable;
      const missingNow = missingNumbers(target);
      if (answer.unservable > 0 || missingNow >= missingBefore) break;
      // A change still held is only worth asking for again if something was
      // applied AFTER it was held (its prerequisite may have arrived since).
      if (sessionHeld.size > 0 && stats.receivedApplied === appliedAtLastHold) break;
      missingBefore = missingNow;
    }
    const missingAtEnd = missingNumbers(target);
    const received = Math.max(0, neededTotal - missingAtEnd);
    if (interrupted !== undefined) {
      // O1: the pull is COMPLETE when every needed number is HAVE, even if the
      // connection ended before the CHANGES_END arrived (a clean end proves
      // nothing, and here nothing is missing). Otherwise it is INCOMPLETE.
      stats.outcome =
        missingAtEnd === 0
          ? { state: "complete", needed: neededTotal, received }
          : {
              state: "incomplete",
              needed: neededTotal,
              received,
              reason: "interrupted",
              ...(interrupted.detail !== undefined ? { detail: interrupted.detail } : {}),
            };
      stats.connectionEnded = true;
      if (missingAtEnd === 0) {
        // The final ACK goes out if the connection still allows it (M4).
        try {
          await transport.send({ v: 1, type: "CHANGES_ACK", applied_upto: snapshotAppliedUpto(), complete: true });
          stats.sent++;
        } catch {
          /* the connection is gone; the peer sees no ACK (S3) */
        }
      }
      // Nothing more is served. The peer learns the outcome only from the ACK, if any (S3).
      stats.peerReceived = "may_not_have_all";
      try {
        transport.close?.();
      } catch {
        /* close must never mask the session's own outcome */
      }
      return stats;
    }
    if (deps.snapshots === true && unservable === 0 && hasKnowledgeGap(peerHello.device_clock, target)) {
      // DC-09 Trigger A (snapshots on only): the peer KNOWS of changes it
      // cannot serve (compacted history). They are not part of this pull's
      // target (C1), so they do not change its outcome; they drive the offer.
      recordGapRounds(peerKey);
    }
    const limited = limitedByStorage(peerHello.servable_upto);
    if (unservable > 0) {
      // DC-09 Trigger A bookkeeping: a number the peer announced but cannot serve.
      recordGapRounds(peerKey);
      stats.outcome = { state: "incomplete", needed: neededTotal, received, reason: "not_servable", unservable };
    } else if (limited !== undefined) {
      // DC-08 O3b / O3c: an origin was refused for its volume or as a runaway; it is not requested again.
      stats.outcome = {
        state: "incomplete",
        needed: neededTotal,
        received,
        reason: limited.reason,
        ...(limited.overall ? { overall: true } : { limited_origin: limited.origin }),
      };
    } else if (missingAtEnd > 0 && sessionHeld.size === 0 && stats.receivedDroppedIntake + (stats.receivedDroppedBlocked ?? 0) > 0) {
      // TD-119: served, nothing waits for a prerequisite, and this side dropped changes on arrival (DC-16 throttle).
      stats.outcome = { state: "incomplete", needed: neededTotal, received, reason: "not_accepted" };
    } else if (missingAtEnd > 0) {
      const heldRecord = sessionHeld.values().next().value as ChangeRecord | undefined;
      stats.outcome = {
        state: "incomplete",
        needed: neededTotal,
        received,
        reason: "held",
        held_origin:
          heldRecord !== undefined
            ? (missingPrerequisiteOrigin(deps.db, heldRecord) ?? heldRecord.device_id)
            : deps.peerDeviceId,
      };
    } else {
      stats.outcome = { state: "complete", needed: neededTotal, received };
      if (gapRounds === 0) triggers.resetStreak(peerKey); // servable outcome resets (§3.1)
    }

    // --- DC-09 §3 Trigger A: persistent unservable gaps -> FULL_STATE_OFFER
    // (the once-per-session-per-direction dedup of §3.5 applies) ---
    // Snapshots are off by default in this release: no offer is made, the
    // unserved range is requested again next session.
    if (deps.snapshots === true && gapRounds > 0 && triggers.shouldOfferTriggerA(peerKey)) {
      const key = offerSessionKey(deps.selfDeviceId, peerKey, "OUTGOING");
      if (sessionDedup.shouldOffer(key, "GAP_ROUNDS")) {
        sessionDedup.markOffered(key);
        // Pkg1: marked GAP_ROUNDS — the receiver answers with its full
        // state instead of racing, and we accept a rival offer instead of
        // streaming our own (the gap is on OUR side; we need THEIR data).
        await emitFullStateOffer(transport, stats, false, "GAP_ROUNDS");
        await driveFullStateOffer(nextMessage(transport), transport, stats, true);
      }
    }

    // --- ACK our applied frontier ---
    // DC-08 amendment (root-cause doc 2026-08-31): CHANGES_ACK is the
    // BIDIRECTIONAL SESSION-END BARRIER. Each side sends its own ACK
    // immediately after its pull completes, then keeps serving until it
    // receives the peer's ACK (or a clean EOF). This joins the two engine
    // runs' lifetimes: a responder with nothing to pull can no longer tear
    // down the shared session inside the initiator's HELLO/pull setup
    // window, because it still owes the session its post-ACK serve phase.
    //
    // TD-019 F5, documented (no code change): applied_upto is read from the
    // durable table at send time, so it is exact for everything applied so
    // far. It CAN lag what this side applies later in the same session (the
    // barrier serve phase below). That lag is the deliberate trade of DC-08
    // Appendix A.2.4 (barrier-phase applications are acknowledged by the
    // next session's ACK). It is safe: the frontier only ever under-reports
    // committed state, never over-reports it, and the peer max-merges it
    // (INVARIANT 14), so a lagging value can only delay compaction unlock,
    // never cause data loss. A second ACK would break A.2.1 (one per session).
    const ack: SyncMessage = {
      v: 1,
      type: "CHANGES_ACK",
      applied_upto: snapshotAppliedUpto(),
      // M4: true only when this side's pull COMPLETED; the serving side must
      // never report success for something this side did not get.
      complete: stats.outcome?.state === "complete",
    };
    await transport.send(ack);
    stats.sent++;

    // --- serve the peer's pull until the peer's session-end ACK / EOF ---
    try {
      await serveRequests(nextMessage(transport), transport, stats, 2, true);
    } catch (e) {
      // The pull is decided; a peer that then goes silent for the idle bound
      // gives no final ACK (S3). The bound ends the session, it does not fail it (O2).
      if (!(e instanceof SyncIdleTimeoutError)) throw e;
    } finally {
      // TD-020: deterministic end-of-session EOF. runSession never closed
      // the transport, so a side that finishes its barrier (peer ACK seen,
      // or EOF) left its PEER parked in receiveIdleBounded for the full
      // idle bound on transports without FIN propagation (in-memory pipes).
      // Signalling close here makes session end deterministic on every
      // transport shape. Never throws over session results; close() on an
      // already-dead session is a no-op by contract.
      try {
        transport.close?.();
      } catch {
        /* close must never mask the session's own outcome */
      }
    }

    // S1-S3: the serving side learns the other side's outcome only from its
    // final ACK; no ACK (the connection ended) means it may not have everything.
    if (!peerAckSeen) stats.peerReceived = "may_not_have_all";
    return stats;
  }

  async function serveRequests(
    nextMessage: (t: SyncTransport) => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
    /** stop when the queue is quiet for this many poll ticks */
    quietTicks = 2,
    /**
     * DC-08 amendment (root-cause doc 2026-08-31): session-end barrier mode.
     * Our own CHANGES_ACK has already been sent; keep serving the peer's
     * pull until (a) the peer's CHANGES_ACK arrives — the joint terminator,
     * or (b) a clean EOF (peer closed). Uses the Pkg4 idle bound so a peer
     * that neither ACKs nor closes still terminates deterministically
     * (SyncIdleTimeoutError) instead of hanging. No timeout value is
     * changed: the barrier reuses SYNC_IDLE_TIMEOUT_MS as designed.
     *
     * TD-020 (TRP-1/TRP-4b regression): on CHANGES_ACK the barrier no longer
     * returns immediately. A REVOCATIONS_ACK or a late CHANGES_BATCH may sit
     * in the same pipe behind the terminator; exiting at first sight of the
     * ACK stranded those siblings (A's revocation queue never drained — got
     * 1, want 0). Instead the barrier performs a BOUNDED post-ACK drain
     * using the pre-existing receiveWithTimeout poll helper (no timeout
     * value changes, no arbitrary timeout workarounds). Deterministic: after `drainPolls` quiet
     * polls the drain returns regardless. INVARIANT 14 holds — duplicated
     * or reordered siblings are idempotent (recordAck / duplicate-apply are
     * byte-level no-ops), so draining a little or a lot is safe.
     */
    untilPeerAck = false,
  ): Promise<void> {
    let quiet = 0;
    while (quiet < quietTicks) {
      // TD-020: consult the session stash FIRST — traffic stashed by the
      // offer-exchange helpers (receiveAndApplySnapshots, driveFullStateOffer)
      // is invisible to transport.receive() but must still be processed here;
      // a stashed CHANGES_ACK used to be missed and the barrier hung on the
      // idle bound waiting for a terminator that had already arrived.
      const stashedMsg = drainStashed();
      if (stashedMsg !== null) {
        const ended = await handleBarrierMessage(
          stashedMsg, transport, stats, nextMessage, untilPeerAck,
        );
        if (ended) return;
        quiet = 0;
        continue;
      }
      const msg = untilPeerAck
        ? await receiveIdleBounded(() => nextMessage(transport), "serve/barrier")
        : await receiveWithTimeout(() => nextMessage(transport), 5);
      if (msg === null) {
        if (untilPeerAck) {
          // DC-08 A.2.2: a clean end after our own pull is a valid end of
          // the barrier. It proves nothing about the pull, whose outcome was
          // decided from what was received (completion rule); and it is no
          // acknowledgement from the peer (S3).
          return;
        }
        quiet++;
        continue;
      }
      quiet = 0;
      const ended = await handleBarrierMessage(
        msg, transport, stats, nextMessage, untilPeerAck,
      );
      if (ended) return;
    }
  }

  /**
   * TD-020: dispatch one message inside the barrier serve loop. Returns true
   * when the barrier has satisfied its terminator condition AND its bounded
   * post-ACK drain completed (barrier mode only).
   */
  async function handleBarrierMessage(
    msg: SyncMessage,
    transport: SyncTransport,
    stats: SessionStats,
    nextMessage: (t: SyncTransport) => Promise<SyncMessage | null>,
    barrierMode: boolean,
  ): Promise<boolean> {
    switch (msg.type) {
      case "CHANGES_REQUEST": {
        await answerRequest(transport, msg, stats, true);
        return false;
      }
      case "CHANGES_BATCH":
        applyBatch(msg.changes, stats);
        await yieldToEventLoop();
        return false;
      case "FULL_STATE_OFFER":
        await handleIncomingOffer(msg, () => nextMessage(transport), transport, stats);
        return false;
      case "FULL_STATE_SNAPSHOT":
        applyIncomingSnapshot(msg, stats);
        return false;
      case "CHANGES_ACK":
        noteAck(msg, stats);
        if (barrierMode) {
          // TD-020: joint terminator seen — drain what remains (bounded)
          // so siblings (REVOCATIONS_ACK, late batches) are not stranded.
          await drainPostAck(nextMessage, transport, stats);
          return true;
        }
        return false;
      case "HELLO":
        advancePeerKnowledge(msg.device_clock);
        return false;
      case "REVOCATION_RECORDS":
        await handleRevocationRecords(msg, transport, stats);
        return false;
      case "REVOCATIONS_ACK":
        handleRevocationsAck(msg);
        return false;
      default:
        return false;
    }
  }

  /**
   * TD-020: bounded post-ACK drain. Processes whatever the peer sent behind
   * its terminator — sibling acks, late batches — until `drainPolls` quiet
   * polls elapse. Uses receiveWithTimeout's poll shape (the same helper the
   * GAP_ROUNDS exchange already uses); NO timeout value is changed and
   * nothing here can hang: the loop always terminates.
   */
  async function drainPostAck(
    nextMessage: (t: SyncTransport) => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    for (let poll = 0; poll < DRAIN_POST_ACK_POLLS; poll++) {
      // TD-044: while our revocation records are unanswered, wait for the answer (or the peer's close) with the idle
      // bound. The peer read the records before our CHANGES_ACK, so it answers or closes without waiting for us.
      const msg = revocationAckDue
        ? await receiveIdleBounded(() => nextMessage(transport), "serve/barrier")
        : await receiveWithTimeout(() => nextMessage(transport), 5);
      if (msg === null) return; // EOF: nothing further can arrive
      if (msg.type === "CHANGES_REQUEST") {
        // Pkg7 review (finding 5): stats.sent per message, like serveRequests.
        await answerRequest(transport, msg, stats, true);
      } else if (msg.type === "CHANGES_BATCH") {
        applyBatch(msg.changes, stats);
        await yieldToEventLoop();
      } else if (msg.type === "CHANGES_ACK") {
        noteAck(msg, stats); // duplicate terminator: no-op
      } else if (msg.type === "HELLO") {
        advancePeerKnowledge(msg.device_clock);
      } else if (msg.type === "REVOCATION_RECORDS") {
        await handleRevocationRecords(msg, transport, stats);
      } else if (msg.type === "REVOCATIONS_ACK") {
        handleRevocationsAck(msg); // THE stranded-sibling case TRP-1/4b caught
      } else if (msg.type === "FULL_STATE_SNAPSHOT") {
        applyIncomingSnapshot(msg, stats);
      } else if (msg.type === "FULL_STATE_OFFER") {
        // Pkg7 review (finding 4): the barrier exits immediately after the
        // drain, so stashing here would strand the offer until a LATER
        // session (the earlier comment overstated safety). Ignoring it is
        // safe by design: a dropped offer is re-triggered next session by
        // the same persistent-gap detection (DC-09 Trigger A), and INVARIANT
        // 14 makes the redelivery harmless.
      }
    }
  }

  /** The peer's CHANGES_ACK (joint session terminator) was seen this session. */
  let peerAckSeen = false;
  /** TD-044: REVOCATION_RECORDS sent this session and not answered yet. */
  let revocationAckDue = false;
  const stashed: SyncMessage[] = [];
  /**
   * DC-09 Appendix A.2: the current snapshot stream was declined (or
   * malformed); its remaining messages up to `final` are not applied either.
   * Still needed with atomic apply: without it the tail of a declined stream
   * would be staged as a new stream and committed on its own at `final`.
   */
  let snapshotStreamDeclined = false;
  /** DC-09 §5.1 (TD-047): the snapshot stream being staged in this session. */
  let snapshotStream: SnapshotStream | undefined;

  function dropSnapshotStream(): void {
    snapshotStream?.discard();
    snapshotStream = undefined;
  }

  function drainStashed(): SyncMessage | null {
    return stashed.shift() ?? null;
  }

  /**
   * Completion rule M2: read the answer to ONE request: every CHANGES_BATCH
   * up to the matching CHANGES_END. Interleaved traffic of the peer (its own
   * request, its ACK, revocations) is handled inline. The end of the
   * connection, or a failing receive, before the CHANGES_END ends the pull
   * INCOMPLETE ("interrupted"); it is never taken as completion. Returns how
   * many requested numbers the peer said it could not send (M3: counted from
   * the records it sent per range, so a gap in the MIDDLE of a range shows too).
   */
  async function readAnswer(
    requestId: number,
    asked: Array<{ device_id: string; lo: number; hi: number }>,
    firstNext: () => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<{ kind: "end"; unservable: number } | { kind: "interrupted"; detail?: string }> {
    let batchRecords = 0;
    const nextMessage = firstNext;
    for (;;) {
      let msg: SyncMessage | null;
      if (stashed.length > 0) {
        msg = drainStashed();
      } else {
        try {
          msg = await receiveIdleBounded(nextMessage, "pull/CHANGES_BATCH");
        } catch (e) {
          // A revoked peer ends the session as itself. A connection that
          // failed or ended, or a peer that went silent for the idle bound, is
          // an interruption: a bound may only END a pull INCOMPLETE (O2), and
          // FAILED is reserved for a session that could not run (O4).
          if (e instanceof PeerRevokedCutoff) throw e;
          return { kind: "interrupted", detail: e instanceof Error ? e.message : String(e) };
        }
      }
      if (msg === null) return { kind: "interrupted" };
      if (msg.type === "CHANGES_BATCH" && msg.v === 1) {
        if (msg.request_id !== requestId || !Array.isArray(msg.changes)) {
          throw new Error("protocol violation: CHANGES_BATCH does not belong to the open request");
        }
        batchRecords += msg.changes.length;
        applyBatch(msg.changes, stats);
        await yieldToEventLoop();
      } else if (msg.type === "CHANGES_END" && msg.v === 1) {
        if (msg.request_id !== requestId) {
          throw new Error("protocol violation: CHANGES_END does not belong to the open request");
        }
        return { kind: "end", unservable: checkEnd(msg, asked, batchRecords) };
      } else if (msg.type === "CHANGES_REQUEST") {
        await answerRequest(transport, msg, stats, false);
      } else if (msg.type === "HELLO") {
        advancePeerKnowledge(msg.device_clock);
      } else if (msg.type === "CHANGES_ACK") {
        noteAck(msg, stats);
      } else if (msg.type === "FULL_STATE_OFFER") {
        await handleIncomingOffer(msg, nextMessage, transport, stats);
      } else if (msg.type === "FULL_STATE_SNAPSHOT") {
        applyIncomingSnapshot(msg, stats);
      } else if (msg.type === "REVOCATION_RECORDS") {
        await handleRevocationRecords(msg, transport, stats);
      } else if (msg.type === "REVOCATIONS_ACK") {
        handleRevocationsAck(msg);
      }
    }
  }

  /**
   * M2/M3: compare the CHANGES_END with what was asked. Every asked range
   * must be answered; the number of records sent per range is compared with
   * the size of the range (so a gap anywhere in it counts, not only a short
   * tail); the records that arrived as batches must add up to the counts.
   */
  function checkEnd(
    end: Extract<SyncMessage, { type: "CHANGES_END" }>,
    asked: Array<{ device_id: string; lo: number; hi: number }>,
    batchRecords: number,
  ): number {
    if (!Array.isArray(end.ranges)) throw new Error("protocol violation: CHANGES_END without ranges");
    let unservable = 0;
    let counted = 0;
    for (const r of asked) {
      const e = end.ranges.find((x) => x?.device_id === r.device_id && x.lo === r.lo && x.hi === r.hi);
      const size = r.hi - r.lo + 1;
      if (
        e === undefined ||
        !Number.isInteger(e.count) ||
        e.count < 0 ||
        e.count > size ||
        !Number.isInteger(e.served_upto)
      ) {
        throw new Error("protocol violation: CHANGES_END does not answer the requested range");
      }
      counted += e.count;
      unservable += size - e.count;
    }
    if (counted !== batchRecords) {
      throw new Error("protocol violation: CHANGES_END count differs from the records received");
    }
    return unservable;
  }

  /** The peer's final ACK (M4): joint session terminator, and what it got (S1-S3). */
  function noteAck(msg: Extract<SyncMessage, { type: "CHANGES_ACK" }>, stats: SessionStats): void {
    if (typeof msg.complete !== "boolean") {
      throw new Error("protocol violation: CHANGES_ACK without a complete flag");
    }
    peerAckSeen = true;
    stats.peerReceived = msg.complete ? "complete" : "may_not_have_all";
    mergeAckIntoLastKnownClock(msg.applied_upto);
  }

  /**
   * C1: per origin device, the highest sequence number that can actually be
   * SERVED: every change from 1 up to it is stored here. device_clock also
   * holds numbers only heard about (TD-072) and is not used for this.
   */
  function computeServableUpto(): VC {
    const out: VC = {};
    // DC-08 Appendix D C1 (batch B, TD-118 (a)): the stored set of an origin is the union of its applied changes and
    // the ORIGINAL of every change set aside here (quarantine rows with a usable origin and an invalid-record or
    // depends-on-quarantined reason). The sender's own origin counts applied changes only. A run that starts ABOVE 1
    // is announced only when its first number is an applied change.
    const rows = deps.db
      .prepare(
        `SELECT d, MIN(s) AS mn, MAX(s) AS mx, COUNT(*) AS n FROM (
           SELECT device_id AS d, local_seq AS s FROM changes
           UNION
           SELECT origin_device_id, origin_seq FROM quarantine
            WHERE origin_device_id IS NOT NULL AND origin_device_id != ?
              AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = ?)
         ) GROUP BY d`,
      )
      .all(deps.selfDeviceId, DEPENDS_ON_QUARANTINED_REASON) as Array<{ d: string; mn: number; mx: number; n: number }>;
    const appliedAt = deps.db.prepare("SELECT 1 FROM changes WHERE device_id = ? AND local_seq = ?");
    const seqsOf = deps.db.prepare(
      `SELECT s FROM (
         SELECT local_seq AS s FROM changes WHERE device_id = @d
         UNION
         SELECT origin_seq FROM quarantine WHERE origin_device_id = @d AND @d != @self
           AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = @dq)
       ) ORDER BY s`,
    );
    for (const r of rows) {
      // A run that starts above 1 must start with an applied change (a forged set-aside number alone announces nothing).
      if (r.mn > 1 && appliedAt.get(r.d, r.mn) === undefined) continue;
      // C1: the first unbroken run of stored seqs, normally from 1. A history that was compacted (dormant DC-06
      // sweep) starts at its floor: it is announced from there, so the receiver's request shows the part that is
      // gone (M3) and the other devices that still hold it can serve it.
      if (r.n === r.mx - r.mn + 1) {
        out[r.d] = r.mx;
        continue;
      }
      let end = r.mn;
      for (const row of seqsOf.iterate({ d: r.d, self: deps.selfDeviceId, dq: DEPENDS_ON_QUARANTINED_REASON }) as Iterable<{ s: number }>) {
        if (row.s > end + 1) break;
        end = row.s;
      }
      out[r.d] = end;
    }
    return out;
  }

  /**
   * DC-09 §3.1: Trigger A needs GAP_ROUND_LIMIT consecutive failed rounds. The
   * single answer already shows the gap and a second identical request cannot
   * change it (M3), so the session books the rounds it would have repeated.
   */
  function recordGapRounds(peerKey: string): void {
    gapRounds = GAP_ROUND_LIMIT;
    for (let i = 0; i < GAP_ROUND_LIMIT; i++) triggers.recordGapRound(peerKey);
  }
  let gapRounds = 0;

  /** The peer's device_clock names changes above what it can serve and above what we hold. */
  function hasKnowledgeGap(peerClock: VC, target: VC): boolean {
    for (const [d, n] of Object.entries(peerClock)) {
      if (d === deps.selfDeviceId) continue;
      if (n > Math.max(target[d] ?? 0, appliedThrough(holder.knowledge, d))) return true;
    }
    return false;
  }

  /**
   * A2 (design 2.1): NOT our own device_clock[self] (inflated by merges and seeding): the highest number we really
   * hold as rows of our own. Runs before advancePeerKnowledge, noteHelloClockAnomaly and every pull.
   */
  function checkRestoreRule(peerHello: { device_clock?: unknown; servable_upto?: unknown }): void {
    if (deps.onRestoreSuspected === undefined) return;
    const entry = (v: unknown): number => {
      if (typeof v !== "object" || v === null) return 0;
      const n = (v as Record<string, unknown>)[deps.selfDeviceId];
      return typeof n === "number" && Number.isFinite(n) ? n : 0;
    };
    const peerClaim = Math.max(entry(peerHello.device_clock), entry(peerHello.servable_upto));
    if (peerClaim === 0) return;
    const ownMax = (
      deps.db
        .prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?")
        .get(deps.selfDeviceId) as { m: number }
    ).m;
    if (peerClaim <= ownMax) return;
    const suspicion = { peerId: deps.peerDeviceId ?? null, peerClaim, ownMax };
    deps.onRestoreSuspected(suspicion);
    throw new RestoreSuspectedError(suspicion);
  }

  function assertServableUpto(v: unknown): void {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw new Error("protocol violation: HELLO without servable_upto");
    }
    for (const n of Object.values(v)) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
        throw new Error("protocol violation: HELLO servable_upto is malformed");
      }
    }
  }

  /**
   * DC-08 O3b/O3c: the first announced origin that is refused (runaway mark first, then budget marks, then the global
   * mark) and of which the peer announced more numbers than are stored here.
   */
  function limitedByStorage(servable: VC): { reason: "runaway" | "storage_limit"; origin: string; overall: boolean } | undefined {
    let found: { reason: "runaway" | "storage_limit"; origin: string; overall: boolean } | undefined;
    for (const [d, n] of Object.entries(servable)) {
      if (d === deps.selfDeviceId) continue;
      const why = isExcludedFromPull(deps.db, d);
      if (why === undefined || missingNumbers({ [d]: n }) === 0) continue;
      const overall = why === "storage_limit" && markOf(deps.db, d) === undefined;
      if (found === undefined || (why === "runaway" && found.reason !== "runaway")) found = { reason: why, origin: d, overall };
    }
    return found;
  }

  /** C2: the session target per origin: what the peer can serve, lowered to a removed device's cutoff. */
  function pullTarget(servable: VC): VC {
    const cutoffs = currentCutoffs();
    const out: VC = {};
    for (const [d, n] of Object.entries(servable)) {
      if (d !== deps.selfDeviceId && isExcludedFromPull(deps.db, d) !== undefined) continue; // DC-08 F.5
      const c = cutoffs.get(d);
      out[d] = c === undefined ? n : Math.min(n, c);
    }
    return out;
  }

  /**
   * C3/C4: how many numbers up to the target are still not HAVE: not applied
   * and not resolved (skipped / quarantined / counted done). A buffered or
   * held change is not applied and counts as missing.
   */
  function missingNumbers(target: VC): number {
    let total = 0;
    for (const [d, t] of Object.entries(target)) {
      if (d === deps.selfDeviceId) continue;
      const have = appliedThrough(holder.knowledge, d);
      if (t <= have) continue;
      let n = t - have;
      const skipped = holder.knowledge.skipped?.get(d);
      if (skipped !== undefined) for (const q of skipped) if (q > have && q <= t) n--;
      total += n;
    }
    return total;
  }

  // -------------------------------------------------------------------------
  // DC-10 revocation piggyback (§2.2 push, §2.5 ack bookkeeping, §3 acks)
  // -------------------------------------------------------------------------

  function revocations(): RevocationChannel | undefined {
    return deps.revocations;
  }

  /** Send every record queued for the current peer (AT-LEAST-ONCE, §3). */
  async function pushRevocationQueue(
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    const ch = revocations();
    if (ch === undefined) return;
    const peer = deps.peerDeviceId ?? "unknown";
    const queued = ch.queueFor(peer);
    if (queued.length === 0) return; // nothing to send — no message at all
    await transport.send({
      v: 1,
      type: "REVOCATION_RECORDS",
      records: queued.map((s) => ({
        record: s.record,
        signature_hex: sigToHex(s.signature),
      })),
    });
    revocationAckDue = true;
    stats.sent++;
  }

  /**
   * Accept each inbound record (DC-05 §7.2 verify + store-once), then ACK
   * everything we hold in the same session (§3 delivery discipline).
   */
  async function handleRevocationRecords(
    msg: Extract<SyncMessage, { type: "REVOCATION_RECORDS" }>,
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    const ch = revocations();
    if (ch === undefined) return;
    const peer = deps.peerDeviceId ?? "unknown";
    let namesPeer = false;
    for (const wire of Array.isArray(msg.records) ? msg.records : []) {
      if (wire === null || typeof wire !== "object" || typeof wire.signature_hex !== "string") {
        continue; // malformed wire entry: nothing to verify
      }
      const accepted = await ch.acceptInbound(
        { record: wire.record, signature: sigFromHex(wire.signature_hex) },
        peer,
      );
      if (
        accepted &&
        deps.peerDeviceId !== undefined &&
        (wire.record as { revoked_device_id?: unknown } | null)?.revoked_device_id ===
          deps.peerDeviceId
      ) {
        namesPeer = true;
      }
    }
    // DC-08 §3.7 / TR-7: one abort path for all three receive loops.
    if (namesPeer) throw new PeerRevokedCutoff();
    await transport.send({
      v: 1,
      type: "REVOCATIONS_ACK",
      accepted: ch.acceptedTriples(),
    });
    stats.sent++;
  }

  function handleRevocationsAck(
    msg: Extract<SyncMessage, { type: "REVOCATIONS_ACK" }>,
  ): void {
    revocationAckDue = false;
    const ch = revocations();
    if (ch === undefined) return;
    ch.recordAck(deps.peerDeviceId ?? "unknown", msg.accepted);
  }

  // -------------------------------------------------------------------------
  // DC-09 full-state offer/accept/snapshot handling (M-7 trigger layer)
  // -------------------------------------------------------------------------

  /** Emit a FULL_STATE_OFFER carrying our current device clock (DC-08 §3.6). */
  async function emitFullStateOffer(
    transport: SyncTransport,
    stats: SessionStats,
    userInitiated = false,
    reason?: "GAP_ROUNDS",
  ): Promise<void> {
    await transport.send({
      v: 1,
      type: "FULL_STATE_OFFER",
      snapshot_clock: getDeviceClockDb(),
      applied_upto: readAppliedUpto(deps.db), // DC-08 Appendix B
      sender_device_id: deps.selfDeviceId,
      ...(userInitiated ? { user_initiated: true } : {}),
      ...(reason ? { reason } : {}),
    });
    stats.sent++;
  }

  /**
   * DC-09 §4/§4.4: stream current semantic state as FULL_STATE_SNAPSHOT
   * messages under the batch bound; identical snapshot_clock throughout,
   * `final` marks stream end (no resume tokens in v1).
   */
  async function streamFullStateSnapshot(
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    assertPeerNotRevoked();
    const chunks: Snapshot[] = [];
    buildSnapshot(deps.db, (s) => chunks.push(s));
    if (chunks.length === 0) {
      chunks.push({
        snapshot_clock: getDeviceClockDb(),
        applied_upto: readAppliedUpto(deps.db),
        entities: [],
        tombstones: [],
      });
    }
    for (let i = 0; i < chunks.length; i++) {
      const chunkMsg = chunks[i]!;
      await transport.send({
        v: 1,
        type: "FULL_STATE_SNAPSHOT",
        snapshot_clock: chunkMsg.snapshot_clock,
        applied_upto: chunkMsg.applied_upto, // DC-08 Appendix B
        entities: chunkMsg.entities,
        tombstones: chunkMsg.tombstones,
        final: i === chunks.length - 1,
      });
      stats.sent++;
    }
  }

  /**
   * DC-09 §5.1 / §7.2 (TD-047): stage each FULL_STATE_SNAPSHOT message of a
   * stream; at `final` apply the whole stream as one unit (one transaction).
   */
  function applyIncomingSnapshot(
    msg: Extract<SyncMessage, { type: "FULL_STATE_SNAPSHOT" }>,
    stats: SessionStats,
  ): void {
    assertPeerNotRevoked();
    // Snapshots are off by default in this release: an unsolicited snapshot
    // message is dropped, not applied.
    if (deps.snapshots !== true) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      console.warn("[tide][sync] full-state snapshot message dropped: snapshots are off in this version");
      return;
    }
    // DC-09 Appendix A.2: once one message of a stream is declined, the
    // rest of that stream (up to `final`) is declined too.
    if (snapshotStreamDeclined) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      if (msg.final) snapshotStreamDeclined = false;
      return;
    }
    snapshotStream ??= new SnapshotStream(deps.db);
    const outcome = snapshotStream.add({
      snapshot_clock: msg.snapshot_clock,
      applied_upto: msg.applied_upto,
      entities: msg.entities,
      tombstones: msg.tombstones ?? [],
    });
    if (outcome !== "staged") {
      // add() discarded everything staged so far: nothing is written.
      snapshotStream = undefined;
      if (outcome === "declined") {
        stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      }
      snapshotStreamDeclined = msg.final !== true;
      return;
    }
    if (msg.final !== true) return;
    const stream = snapshotStream;
    snapshotStream = undefined;
    const result = stream.commit(holder.knowledge);
    stats.receivedApplied += result.appliedEntities;
    stats.snapshotDeletions =
      (stats.snapshotDeletions ?? 0) + result.absenceTombstones + result.inheritedTombstones;
  }

  /** Send FULL_STATE_ACCEPT and consume the winner's snapshot stream. */
  async function acceptOffer(
    offer: Extract<SyncMessage, { type: "FULL_STATE_OFFER" }>,
    getNext: () => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    // DC-09 Appendix A.2: a receiver holding a cutoff declines (silently,
    // §7.4: no ACCEPT) an offer whose declared frontier is tainted/missing.
    if (refusesDeclaredFrontier(offer.applied_upto, heldCutoffs(deps.db))) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      return;
    }
    await transport.send({
      v: 1,
      type: "FULL_STATE_ACCEPT",
      offer_snapshot_clock_digest: JSON.stringify(offer.snapshot_clock),
    });
    stats.sent++;
    await receiveAndApplySnapshots(getNext, stats);
  }

  /** After ACCEPT was sent (or won race as loser): consume snapshots. */
  async function receiveAndApplySnapshots(
    getNext: () => Promise<SyncMessage | null>,
    stats: SessionStats,
  ): Promise<void> {
    for (let poll = 0; poll < 20; poll++) {
      const msg = await receiveWithTimeout(getNext, 5);
      if (msg === null) return;
      if (msg.type === "FULL_STATE_SNAPSHOT") {
        applyIncomingSnapshot(msg, stats);
        if (msg.final) return;
        continue;
      }
      stashed.push(msg); // unrelated traffic stays in order for later loops
    }
  }

  /**
   * After emitting our offer: wait briefly for an ACCEPT or a rival offer.
   * A silent decline/ignore (§7.4) just times out and ends the attempt.
   */
  async function driveFullStateOffer(
    getNext: () => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
    ourOfferGapTriggered = false,
  ): Promise<void> {
    for (let poll = 0; poll < 10; poll++) {
      const msg = await receiveWithTimeout(getNext, 5);
      if (msg === null) return;
      if (msg.type === "FULL_STATE_ACCEPT") {
        await streamFullStateSnapshot(transport, stats);
        return;
      }
      if (msg.type === "FULL_STATE_OFFER") {
        // Pkg1 (QA C-1): our offer was a Trigger A distress signal — we have
        // persistent unservable gaps and need the PEER's full state. The
        // §7.3 device-id race must not stand between us and the data: when
        // the gapped side wins the race it would stream its own (useless)
        // snapshot and the gap strands forever. Accept the rival's offer.
        if (ourOfferGapTriggered) {
          await acceptOffer(msg, getNext, transport, stats);
          return;
        }
        if (resolveOfferRace(deps.selfDeviceId, msg.sender_device_id ?? "")) {
          continue; // §7.3: ours stands; theirs declined silently
        }
        await acceptOffer(msg, getNext, transport, stats); // defer to winner
        return;
      }
      stashed.push(msg);
    }
  }

  /**
   * DC-09 §7.3 simultaneous-offer resolution for a RECEIVED offer:
   * higher device_id wins — proceed with OUR offer (declining theirs
   * silently); the lower side defers and accepts the winner's snapshot.
   */
  async function handleIncomingOffer(
    offer: Extract<SyncMessage, { type: "FULL_STATE_OFFER" }>,
    getNext: () => Promise<SyncMessage | null>,
    transport: SyncTransport,
    stats: SessionStats,
  ): Promise<void> {
    // Snapshots are off by default in this release: decline every offer the
    // way DC-09 Appendix A.2 declines one (counted, no ACCEPT sent).
    if (deps.snapshots !== true) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      return;
    }
    // Pkg1 (QA C-1): a Trigger A (GAP_ROUNDS) offer is a request for OUR
    // full state, not a competing data offer. Answer with our own offer so
    // the gapped sender accepts and receives it — running the §7.3 race
    // here would let the id ordering decide whether the gap can ever close.
    if (offer.reason === "GAP_ROUNDS") {
      const key = offerSessionKey(deps.selfDeviceId, offer.sender_device_id ?? "", "OUTGOING");
      if (sessionDedup.shouldOffer(key, "GAP_ROUNDS")) {
        sessionDedup.markOffered(key);
        await emitFullStateOffer(transport, stats);
        await driveFullStateOffer(getNext, transport, stats);
        return;
      }
      // Already offered this session: fall through to race handling.
    }
    const sender = offer.sender_device_id;
    if (sender !== undefined && resolveOfferRace(deps.selfDeviceId, sender)) {
      // Race victory: proceeding with our own offer is mandated by §7.3 and
      // bypasses session dedup (recorded so later automatic offers dedup).
      sessionDedup.markOffered(
        offerSessionKey(deps.selfDeviceId, sender, "OUTGOING"),
      );
      await emitFullStateOffer(transport, stats);
      await driveFullStateOffer(getNext, transport, stats);
      return;
    }
    // Lower device_id defers: accept theirs.
    await acceptOffer(offer, getNext, transport, stats);
  }

  /**
   * Completion rule M2 + DC-08 Appendix C.4: answer one CHANGES_REQUEST with
   * zero or more byte-sized CHANGES_BATCH messages and then exactly one
   * CHANGES_END carrying the request number and, per requested range, the
   * highest sequence number actually sent and the number of records sent.
   * `countSent` keeps each call site's existing stats.
   */
  async function answerRequest(
    transport: SyncTransport,
    req: Extract<SyncMessage, { type: "CHANGES_REQUEST" }>,
    stats: SessionStats,
    countSent: boolean,
  ): Promise<void> {
    if (!Number.isInteger(req.request_id) || !Array.isArray(req.ranges)) {
      throw new Error("protocol violation: malformed CHANGES_REQUEST");
    }
    assertPeerNotRevoked();
    const all: ChangeRecord[] = [];
    const info: Array<{ device_id: string; lo: number; hi: number; served_upto: number; count: number }> = [];
    for (const r of req.ranges) {
      if (
        typeof r?.device_id !== "string" ||
        !Number.isInteger(r.lo) ||
        !Number.isInteger(r.hi) ||
        r.lo < 1 ||
        r.hi < r.lo
      ) {
        throw new Error("protocol violation: malformed CHANGES_REQUEST range");
      }
      const recs = fetchRange(r);
      all.push(...recs);
      info.push({
        device_id: r.device_id,
        lo: r.lo,
        hi: r.hi,
        served_upto: recs.length === 0 ? r.lo - 1 : recs[recs.length - 1]!.local_seq,
        count: recs.length,
      });
    }
    if (all.length > 0) {
      for (const slice of splitChangesByBytes(all, BATCH_TARGET_BYTES, maxBatch)) {
        await transport.send({ v: 1, type: "CHANGES_BATCH", request_id: req.request_id, changes: slice });
        if (countSent) stats.sent++;
      }
    }
    await transport.send({ v: 1, type: "CHANGES_END", request_id: req.request_id, ranges: info });
    if (countSent) stats.sent++;
  }

  /**
   * H-4: poll the cached pending receive with a timeout race, but when the
   * timeout wins the pending promise is KEPT — the next call awaits the very
   * same promise, so a message that arrives late is delivered on a later
   * poll instead of being swallowed by Promise.race against receive().
   */
  async function receiveWithTimeout(
    nextMessage: () => Promise<SyncMessage | null>,
    maxPolls: number,
  ): Promise<SyncMessage | null> {
    for (let i = 0; i < maxPolls; i++) {
      const msg = await Promise.race([
        nextMessage(),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 2),
        ),
      ]);
      if (msg !== "timeout") return msg;
    }
    return null;
  }

  /** DC-27 §4.14: current cutoffs (re-read per call: mid-session acceptance). */
  function currentCutoffs(): Map<string, number> {
    return deps.revocations?.revokedCutoffs?.() ?? new Map();
  }

  /**
   * DC-27 V5: never REQUEST a revoked producer's seqs above the cutoff. They
   * would be dropped on arrival, the range would never shrink, and the pull
   * loop would count persistent gap rounds (DC-09 Trigger A) every session.
   */
  function clampRevoked(
    ranges: Array<{ device_id: string; lo: number; hi: number }>,
  ): Array<{ device_id: string; lo: number; hi: number }> {
    const cutoffs = currentCutoffs();
    if (cutoffs.size === 0) return ranges;
    const out: Array<{ device_id: string; lo: number; hi: number }> = [];
    for (const r of ranges) {
      const c = cutoffs.get(r.device_id);
      if (c === undefined) {
        out.push(r);
        continue;
      }
      const hi = Math.min(r.hi, c);
      if (r.lo <= hi) out.push({ device_id: r.device_id, lo: r.lo, hi });
    }
    return out;
  }

  /**
   * DC-08 §3.7 / DC-27 §4.3: once the CURRENT peer is known-revoked (local
   * unpair, or a record accepted in any session), nothing more is applied
   * from it or served to it: the session ends at this message boundary.
   */
  function assertPeerNotRevoked(cutoffs: Map<string, number> = currentCutoffs()): void {
    if (deps.peerDeviceId !== undefined && cutoffs.has(deps.peerDeviceId)) {
      throw new PeerRevokedCutoff();
    }
  }

  /** The drop point of the refusal gate: null = accepted; otherwise the key the drop is counted under. */
  function storageRefusal(usable: { origin: string; seq: number } | null, charge: number): string | null {
    const db = deps.db;
    if (usable !== null) {
      if (refusedByMark(db, usable.origin, usable.seq)) return usable.origin;
      if (counterOf(db, usable.origin) + charge > LIMITS.originBytes) {
        setBudgetMark(db, usable.origin);
        return usable.origin;
      }
      if (foreignTotal(db, deps.selfDeviceId) + charge > LIMITS.globalBytes) {
        setBudgetMark(db, GLOBAL_ORIGIN);
        return GLOBAL_ORIGIN;
      }
      return null;
    }
    const bucket = `unattributed:${deps.peerDeviceId ?? "unknown"}`;
    if (markOf(db, GLOBAL_ORIGIN) !== undefined) return bucket;
    return counterOf(db, bucket) + charge > LIMITS.unattributedBytes ? bucket : null;
  }

  /** DC-08 C.11 step 2: the stub of an over-limit record (identity fields only when well formed). */
  function makeStub(raw: unknown, size: number, usable: { origin: string; seq: number } | null): Record<string, unknown> {
    if (usable === null) return { tide_stub: "too_large", size };
    const stub: Record<string, unknown> = { tide_stub: "too_large", size, device_id: usable.origin, local_seq: usable.seq };
    if ((raw as { change_id?: unknown }).change_id === `${usable.origin}:${usable.seq}`) stub.change_id = `${usable.origin}:${usable.seq}`;
    return stub;
  }

  function applyBatch(changes: ChangeRecord[], stats: SessionStats): void {
    const cutoffs = currentCutoffs();
    assertPeerNotRevoked(cutoffs);
    const refusedPerOrigin = new Map<string, number>();
    try {
      applyBatchRecords(changes, stats, cutoffs, refusedPerOrigin);
    } finally {
      for (const [origin, n] of refusedPerOrigin) countRefused(deps.db, origin, n);
    }
  }

  function applyBatchRecords(
    changes: ChangeRecord[],
    stats: SessionStats,
    cutoffs: Map<string, number>,
    refusedPerOrigin: Map<string, number>,
  ): void {
    for (const raw of changes) {
      // TD-006 / DC-16 §2.1: per-PRODUCER key from the batch envelope's
      // record itself (cheap field read — no JSON parse / validation yet).
      const rawDevice: unknown = (raw as { device_id?: unknown } | null)
        ?.device_id;
      const producer: string =
        typeof rawDevice === "string" && rawDevice.length > 0
          ? rawDevice
          : (deps.peerDeviceId ?? "unknown");

      // --- TD-006 Tier 2 (durable): hard block drops EVERYTHING from this
      // producer BEFORE validation/parsing — bounded storage, near-zero
      // cost; nothing is quarantined, skipped, or listed while blocked.
      // Requests FROM the peer are still answered (serveRequests is
      // untouched; this gate is receive-of-data only).
      if (isHardBlocked(producer)) {
        stats.receivedDroppedBlocked = (stats.receivedDroppedBlocked ?? 0) + 1;
        continue;
      }

      // --- DC-05 §7.3 as amended (Appendix A.2, DC-27 P12): a change of a
      // known-revoked producer above the highest held cutoff is dropped on
      // arrival: no quarantine row, no skip row, no clock merge, no ladder
      // feed. Other producers' streams are untouched (V5).
      const revokedCutoff = cutoffs.get(producer);
      if (revokedCutoff !== undefined) {
        const seq = (raw as { local_seq?: unknown } | null)?.local_seq;
        if (typeof seq === "number" && Number.isInteger(seq) && seq > revokedCutoff) {
          stats.receivedRejectedRevoked = (stats.receivedRejectedRevoked ?? 0) + 1;
          continue;
        }
      }

      // --- TD-006 Tier 1 Level 2/3 (in-memory): throttle/suspend intake
      // drop. No quarantine rows, no skip entries, no per-packet UI
      // entries — one aggregated drop counter. Dropped arrivals still feed
      // the Tier-2 flood window (burst resistance, evaluated on ARRIVAL).
      if (misbehavior.isIntakeDropped(producer)) {
        misbehavior.recordDropped(producer);
        stats.receivedDroppedIntake++;
        continue;
      }

      // --- Batch B refusal gate (DC-08 Appendix F.4): BEFORE any stub or validation step. A record whose origin is
      // marked, or whose charge would pass the origin's allowance, the global ceiling or the delivering peer's
      // unattributed bucket, is dropped: nothing stored, nothing set aside, no skip row, the ladder is not fed.
      // A duplicate is not charged. The own origin is never marked or limited.
      const usable = usableOrigin(raw);
      // Too deep to measure (record_limits.measuredBytes) counts as over the limit: stub, charged, ladder fed.
      const measured = measuredBytes(raw);
      const size = Number.isFinite(measured) ? measured : LIMITS.recordBytes + 1;
      const foreign = usable === null || usable.origin !== deps.selfDeviceId;
      if (foreign && !(usable !== null && isDuplicate(holder.knowledge, usable.origin, usable.seq))) {
        const charge = size > LIMITS.recordBytes ? STUB_CHARGE_BYTES : size;
        const refusedAt = storageRefusal(usable, charge);
        if (refusedAt !== null) {
          stats.refusedStorage = (stats.refusedStorage ?? 0) + 1;
          refusedPerOrigin.set(refusedAt, (refusedPerOrigin.get(refusedAt) ?? 0) + 1);
          continue;
        }
      }
      // DC-08 C.11: a record over the size limit is never stored whole; it becomes a stub.
      // size 0 in the stub = too deep to measure: no size is shown (a number there would be invented)
      const item: unknown = size > LIMITS.recordBytes ? makeStub(raw, Number.isFinite(measured) ? size : 0, usable) : raw;

      // TD-001 (7): a seq that already carries a skip row is a duplicate
      // re-delivery of a previously quarantined record — drop silently and
      // merge clocks (DC-02 §7.1); never create a second quarantine row.
      const rawProducer = (raw as { device_id?: unknown } | null)?.device_id;
      const rawSeq = (raw as { local_seq?: unknown } | null)?.local_seq;
      if (
        typeof rawProducer === "string" &&
        rawProducer.length > 0 &&
        typeof rawSeq === "number" &&
        Number.isInteger(rawSeq) &&
        rawSeq > 0 &&
        isSeqSkipped(deps.db, rawProducer, rawSeq)
      ) {
        const cc = (raw as { causality_clock?: unknown }).causality_clock;
        // Only a record that passed the limits (not a stub) and whose keys are all device ids: a bad key would sit in our own saves.
        if (
          item === raw &&
          checkRecordLimits(raw) === null &&
          typeof cc === "object" &&
          cc !== null &&
          !Array.isArray(cc) &&
          Object.entries(cc).every(
            ([k, v]) => isDeviceId(k) && typeof v === "number" && Number.isInteger(v) && v >= 0,
          )
        ) {
          mergeDeviceClock(deps.db, cc as Record<string, number>);
        }
        stats.receivedDuplicate++;
        // TD-006: re-delivery of an already-skipped record is a normal
        // arrival (feeds the ratio denominator, never the invalid count).
        misbehavior.recordOk(producer);
        continue;
      }
      let record: ChangeRecord;
      try {
        record = validateChangeRecord(item);
      } catch (e) {
        // DC-04 §4.3: durable quarantine before dropping. Countable and
        // inspectable; the session keeps going (never blocking).
        quarantineRecord(deps.db, {
          reason:
            INVALID_RECORD_REASON_PREFIX +
            (e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120)),
          senderDeviceId: deps.selfDeviceId,
          rawRecord: item,
          deliveredBy: deps.peerDeviceId ?? "unknown",
        });
        // TD-001 (3): the quarantined seq is resolved for sequence progress
        // so later valid seqs can apply and pending above them drains. Only a record with a usable identity
        // (DC-08 C.11 step 2) can carry a skip row.
        const resolved = usableOrigin(item);
        if (resolved !== null) {
          const skippedProducer = resolved.origin;
          const seq = resolved.seq;
          markSeqSkipped(deps.db, skippedProducer, seq);
          // Mirror onto the live knowledge so this session's neededRanges
          // stops re-requesting the skipped position immediately.
          if (!holder.knowledge.skipped) holder.knowledge.skipped = new Map();
          let set = holder.knowledge.skipped.get(skippedProducer);
          if (!set) {
            set = new Set<number>();
            holder.knowledge.skipped.set(skippedProducer, set);
          }
          set.add(seq);
          // DC-08 F.6: a set-aside number is resolved too; the runaway rule counts it (a stub has no hlc of its own).
          const h = (item as { hlc_timestamp?: unknown }).hlc_timestamp;
          evaluateRunaway(deps.db, skippedProducer, seq, typeof h === "number" && Number.isFinite(h) ? h : undefined, deps.selfDeviceId);
        }
        stats.receivedQuarantined++;
        // TD-006 / DC-16 §2.1-2.2: this is the ONLY feed into the misbehavior
        // ladder — validation rejections reaching the quarantine branch.
        // Transport errors and snapshot-delivered records never reach here.
        misbehavior.recordInvalid(producer);
        appendInvalidTally(deps.db, producer); // §2.3 durable tally (informative only)
        continue;
      }
      const outcome = applyRemoteChangeDetailed(
        deps.db,
        record,
        holder.knowledge,
        deps.mutateEntity,
        { self: deps.selfDeviceId },
      );
      if (outcome === "applied" || outcome === "target_gone" || outcome === "quarantined") {
        sessionHeld.delete(heldKey(record));
      }
      if (outcome === "applied") stats.receivedApplied++;
      else if (outcome === "buffered") stats.receivedBuffered++;
      else if (outcome === "quarantined") {
        // The change's target is gone and a prerequisite was quarantined here.
        // Counted with the quarantined class; deliberately NOT fed to the
        // misbehavior ladder (not the peer's fault).
        stats.receivedQuarantined++;
        console.warn(
          `[tide][sync] change ${record.device_id}#${record.local_seq} ` +
            `(${record.entity_type} ${record.entity_id}) quarantined: a change it depends on was quarantined here`,
        );
      } else if (outcome === "target_gone") {
        // Target gone, every prerequisite in: counted as done (history + read
        // position advance, no row write).
        stats.receivedTargetGone =
          (stats.receivedTargetGone ?? 0) + 1;
        console.warn(
          `[tide][sync] change ${record.device_id}#${record.local_seq} ` +
            `(${record.entity_type} ${record.entity_id} ${record.field_path}) ` +
            `counted as done: its target no longer exists here`,
        );
      } else if (outcome === "duplicate_different_content") {
        stats.receivedDuplicate++;
        stats.receivedDuplicateDifferentContent =
          (stats.receivedDuplicateDifferentContent ?? 0) + 1;
        console.warn(
          `[tide][sync] WARNING: change ${record.device_id}#${record.local_seq} ` +
            `arrived again with DIFFERENT content than the stored copy; ` +
            `stored copy kept, incoming copy recorded in the quarantine list`,
        );
      } else if (outcome === "not_applicable") {
        // The change cannot be applied yet: a change it depends on has not
        // arrived. Nothing was stored and the read position did not move, so
        // the next pull re-requests it. Counted and logged (stderr only).
        stats.receivedNotApplicableYet = (stats.receivedNotApplicableYet ?? 0) + 1;
        sessionHeld.set(heldKey(record), record);
        appliedAtLastHold = stats.receivedApplied;
        console.warn(
          `[tide][sync] change ${record.device_id}#${record.local_seq} ` +
            `(${record.entity_type} ${record.entity_id} ${record.field_path}) ` +
            `not applicable yet: a change it depends on has not arrived; read position held`,
        );
      } else stats.receivedDuplicate++;
      // TD-006: a non-rejected outcome is a normal arrival — feeds the
      // window's ratio denominator (and can drive clean-window recovery).
      misbehavior.recordOk(producer);
    }
    retryHeld(stats);
  }

  /**
   * Held changes are retried within the session: after each batch is applied,
   * every change held so far in this session (its entity or a change it
   * depends on had not arrived) is tried again, and the rounds repeat while a
   * round applies at least one; the first round without progress stops. What
   * is still held afterwards stays held (counted as missing, C4) and is asked
   * for again next sync. No request is sent for this: the records are in hand.
   * (The engine before the batch work got the same effect by asking the peer
   * for the held numbers a second time and receiving them again.)
   */
  function retryHeld(stats: SessionStats): void {
    const cutoffs = currentCutoffs();
    for (;;) {
      let progress = false;
      for (const record of [...sessionHeld.values()]) {
        const cutoff = cutoffs.get(record.device_id);
        if (cutoff !== undefined && record.local_seq > cutoff) continue;
        const outcome = applyRemoteChangeDetailed(deps.db, record, holder.knowledge, deps.mutateEntity, { self: deps.selfDeviceId });
        if (outcome === "not_applicable") continue;
        sessionHeld.delete(heldKey(record));
        progress = true;
        if (outcome === "applied") stats.receivedApplied++;
        else if (outcome === "buffered") stats.receivedBuffered++;
        else if (outcome === "quarantined") stats.receivedQuarantined++;
        else if (outcome === "target_gone") stats.receivedTargetGone = (stats.receivedTargetGone ?? 0) + 1;
        else stats.receivedDuplicate++;
      }
      if (!progress) break;
    }
    // What is still held was just tried with everything this session has delivered.
    if (sessionHeld.size > 0) appliedAtLastHold = stats.receivedApplied;
  }

  function fetchRange(r: { device_id: string; lo: number; hi: number }): ChangeRecord[] {
    const applied = fetchApplied(r);
    if (r.device_id === deps.selfDeviceId) return applied; // a record claiming our own origin is never served
    // TD-118 (a): numbers with no applied change are served from the stored original of the change set aside here
    // (an applied change wins). The receiver validates every record again.
    const have = new Set(applied.map((x) => x.local_seq));
    const extra: ChangeRecord[] = [];
    const rowsQ = deps.db
      .prepare(
        `SELECT origin_seq AS s, raw_record FROM quarantine
         WHERE origin_device_id = ? AND origin_seq >= ? AND origin_seq <= ?
           AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = ?)
         ORDER BY origin_seq, quarantine_id`,
      )
      .all(r.device_id, r.lo, r.hi, DEPENDS_ON_QUARANTINED_REASON) as Array<{ s: number; raw_record: string }>;
    for (const q of rowsQ) {
      if (have.has(q.s)) continue;
      have.add(q.s);
      extra.push(JSON.parse(q.raw_record) as ChangeRecord);
    }
    if (extra.length === 0) return applied;
    return [...applied, ...extra].sort((a, b) => a.local_seq - b.local_seq);
  }

  function fetchApplied(r: { device_id: string; lo: number; hi: number }): ChangeRecord[] {
    const rows = deps.db
      .prepare(
        `SELECT change_id, device_id, local_seq, entity_id, entity_type,
                field_path, operation, payload, hlc_timestamp, causality_clock,
                schema_version
         FROM changes WHERE device_id = ? AND local_seq >= ? AND local_seq <= ?
         ORDER BY local_seq`,
      )
      .all(r.device_id, r.lo, r.hi) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      ...(row as unknown as ChangeRecord),
      payload: JSON.parse(row.payload as string),
      causality_clock: JSON.parse(row.causality_clock as string),
    }));
  }

  function advancePeerKnowledge(peerClock: VC): void {
    advanceByMerge(holder.knowledge.peerAdvertised ?? (holder.knowledge.peerAdvertised = {}), peerClock);
  }

  function mergeAckIntoLastKnownClock(applied: Record<string, number>): void {
    advanceByMerge(
      holder.knowledge.peerAdvertised ?? (holder.knowledge.peerAdvertised = {}),
      applied,
    );
  }

  function snapshotAppliedUpto(): Record<string, number> {
    const rows = deps.db
      .prepare("SELECT producer_device_id AS d, applied_through AS a FROM applied_upto")
      .all() as Array<{ d: string; a: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.d] = r.a;
    return out;
  }

  return { runSession };
}

function sameAs(a: { device_id: string }, b: { device_id: string }): boolean {
  return a.device_id === b.device_id;
}

async function expectType<T extends SyncMessage["type"]>(
  nextMessage: () => Promise<SyncMessage | null>,
  type: T,
): Promise<Extract<SyncMessage, { type: T }>> {
  const msg = await nextMessage();
  if (msg === null && type === "HELLO") throw new PeerClosedBeforeHelloError();
  if (msg === null || msg.type !== type || (msg as { v?: number }).v !== 1) {
    throw new Error(`protocol violation: expected ${type}, got ${msg?.type ?? "closed"}`);
  }
  return msg as Extract<SyncMessage, { type: T }>;
}

/**
 * TD-001 (5): rebuild in-memory knowledge from persisted tables (F4 fix):
 * applied_upto rows restore the contiguous frontiers, pending_changes rows
 * restore buffered out-of-order seqs, skipped_seqs rows restore the
 * quarantined-and-skipped positions. Without this, a restart regenerates an
 * empty state and re-requests/over-applies records it already holds.
 */
export function loadKnowledgeFromDb(db: Database) {
  const k = emptyKnowledge();
  k.skipped = new Map();
  const upto = db
    .prepare(
      "SELECT producer_device_id AS d, applied_through AS a FROM applied_upto",
    )
    .all() as Array<{ d: string; a: number }>;
  for (const r of upto) k.appliedUpto[r.d] = r.a;
  const pend = db
    .prepare("SELECT device_id AS d, local_seq AS s FROM pending_changes")
    .all() as Array<{ d: string; s: number }>;
  for (const r of pend) {
    let set = k.pending.get(r.d);
    if (!set) {
      set = new Set<number>();
      k.pending.set(r.d, set);
    }
    set.add(r.s);
  }
  const skipped = db
    .prepare(
      "SELECT producer_device_id AS d, local_seq AS s FROM skipped_seqs",
    )
    .all() as Array<{ d: string; s: number }>;
  for (const r of skipped) {
    let set = k.skipped.get(r.d);
    if (!set) {
      set = new Set<number>();
      k.skipped.set(r.d, set);
    }
    set.add(r.s);
  }
  return k;
}

export interface RevalidationResult {
  /** quarantine rows examined by this pass (DC-04 §4.3c countable) */
  examined: number;
  /** rows that became valid and were applied idempotently */
  revalidated: number;
  /** rows still invalid — remain quarantined with their skip row */
  stillInvalid: number;
}

// Rows whose original fails validateChangeRecord stay invalid for the life of this process (the check reads only the raw
// text and the limits fixed at start-up), so the per-session pass skips them. Rows set aside only because a prerequisite
// was set aside (DEPENDS_ON_QUARANTINED_REASON) hold a valid record, are never listed here, and are retried every session.
const knownInvalid = new WeakMap<Database, Set<number>>();
const isKnownInvalid = (db: Database, id: number): boolean => knownInvalid.get(db)?.has(id) === true;
function rememberInvalid(db: Database, id: number): void {
  let set = knownInvalid.get(db);
  if (set === undefined) knownInvalid.set(db, (set = new Set()));
  set.add(id);
}
/** Start-up: validate (no apply) every retryable row once, so the first session does not pay for rows that stay invalid. */
export function markStillInvalidQuarantine(db: Database): number {
  const rows = db
    .prepare(
      `SELECT quarantine_id, raw_record FROM quarantine
       WHERE resolved_at_hlc IS NULL AND substr(quarantine_reason, 1, ?) = ?`,
    )
    .all(INVALID_RECORD_REASON_PREFIX.length, INVALID_RECORD_REASON_PREFIX) as Array<{ quarantine_id: number; raw_record: string }>;
  for (const r of rows) {
    try {
      validateChangeRecord(JSON.parse(r.raw_record));
    } catch {
      rememberInvalid(db, r.quarantine_id);
    }
  }
  return rows.length;
}

/** Outcome of running ONE quarantined raw record through the apply path. */
type SingleRevalidation =
  | { outcome: "invalid" } // validateChangeRecord still rejects it
  | { outcome: "failed" } // apply path threw (e.g. domain mutation)
  | { outcome: "applied" }
  | { outcome: "duplicate" }
  | { outcome: "buffered" };

/**
 * TD-005 remainder: revalidation of a SINGLE quarantined raw record —
 * extracted verbatim from revalidateQuarantine's loop body so the per-item
 * Retry action and the restart pass share ONE implementation (same
 * validation, same atomic skip-row removal + apply, same restore-on-failure).
 * Idempotent: re-applying an already-applied record classifies as duplicate.
 */
function revalidateOneQuarantineRaw(
  db: Database,
  rawRecord: string,
  mutate?: EntityMutator,
  knowledge?: NonNullable<SyncEngineDeps["knowledge"]>,
  reason?: string,
): SingleRevalidation {
  let record: ChangeRecord;
  try {
    record = validateChangeRecord(JSON.parse(rawRecord));
  } catch {
    return { outcome: "invalid" }; // still invalid: quarantine + skip unchanged
  }
  // A change quarantined because a prerequisite was rejected: the read
  // position already passed it, so re-run the readiness rule for real
  // instead of letting the arrival path call it a duplicate.
  if (
    reason === DEPENDS_ON_QUARANTINED_REASON &&
    appliedFrontierOf(db, record.device_id) >= record.local_seq
  ) {
    const r = reapplyQuarantinedInPlace(db, record, mutate);
    if (r === "applied") return { outcome: "applied" };
    if (r === "duplicate") return { outcome: "duplicate" };
    return { outcome: "failed" }; // still blocked: the row stays active
  }
  try {
    let outcome: ApplyOutcomeDetailed | undefined;
    // Atomic per row: the skip-row removal and the apply share one
    // transaction (applyRemoteChange's inner transaction nests safely).
    db.transaction(() => {
      db.prepare(
        "DELETE FROM skipped_seqs WHERE producer_device_id = ? AND local_seq = ?",
      ).run(record.device_id, record.local_seq);
      const k = knowledge ?? loadKnowledgeFromDb(db);
      const res = applyRemoteChangeDetailed(db, record, k, mutate);
      outcome = res;
    })();
    if (outcome === "applied" || outcome === "target_gone") {
      return { outcome: "applied" };
    }
    if (outcome === "buffered") return { outcome: "buffered" };
    if (outcome === "not_applicable" || outcome === "quarantined") {
      // Still blocked: the row stays active. A "waiting" notice never skips
      // the seq (the change keeps being held and re-requested); every other
      // row keeps its skip row.
      if (reason !== WAITING_ON_CHANGE_REASON) {
        markSeqSkipped(db, record.device_id, record.local_seq);
      }
      return { outcome: "failed" };
    }
    // duplicate (already have it): the skip row is legitimately gone.
    return { outcome: "duplicate" };
  } catch {
    // Domain mutation failed: remain quarantined, restore the skip row.
    markSeqSkipped(db, record.device_id, record.local_seq);
    return { outcome: "failed" };
  }
}

export function retryQuarantineRecord(
  db: Database,
  quarantineId: number,
  mutate?: EntityMutator,
):
  | { outcome: "applied" | "duplicate" | "buffered"; resolved: boolean }
  | { outcome: "invalid" | "failed"; resolved: false }
  | { outcome: "already_resolved" | "not_found"; resolved: false } {
  const row = db
    .prepare(
      "SELECT raw_record, resolved_at_hlc, quarantine_reason FROM quarantine WHERE quarantine_id = ?",
    )
    .get(quarantineId) as
    | { raw_record: string; resolved_at_hlc: number | null; quarantine_reason: string }
    | undefined;
  if (!row) return { outcome: "not_found", resolved: false };
  if (row.resolved_at_hlc !== null) {
    return { outcome: "already_resolved", resolved: false }; // idempotent
  }
  if (row.quarantine_reason === DUPLICATE_DIFFERENT_CONTENT_REASON) {
    // A duplicate-content warning has nothing to re-check or apply: the stored
    // copy is kept. Retry is a no-op that says so (it can only be dismissed).
    return { outcome: "failed", resolved: false };
  }
  const res = revalidateOneQuarantineRaw(
    db,
    row.raw_record,
    mutate,
    undefined,
    row.quarantine_reason,
  );
  if (res.outcome === "invalid" || res.outcome === "failed") {
    return { outcome: res.outcome, resolved: false };
  }
  // Applied/duplicate/buffered: the record is now durably present (changes
  // row exists, or it is buffered waiting for a gap that reconcile will
  // close later). Mark resolved via the existing machinery; idempotent.
  const resolved = markQuarantineResolved(db, quarantineId, "retried_by_user");
  return { outcome: res.outcome, resolved };
}

/**
 * Quarantine reasons of an unparsable or invalid record start with this
 * prefix (followed by a detail). Together with DEPENDS_ON_QUARANTINED_REASON
 * it is the whole list of rows the session-start re-check may re-run.
 */
export const INVALID_RECORD_REASON_PREFIX = "invalid_change_record:";

/**
 * TD-001 (6): restart-time revalidation pass. Iterates every UNRESOLVED
 * retryable quarantine row (allow-list, see the query) and re-runs validateChangeRecord + the full apply path against current
 * durable state. Now-valid records apply idempotently (dedupe by changes
 * UNIQUE), their skipped_seqs row is removed, and if the stalled seq becomes
 * nextExpected the frontier advances honestly. Still-invalid records remain
 * quarantined and skipped. Validation is never weakened; quarantine rows are
 * never deleted (DC-04 §4.3b/TR-10).
 */
export function revalidateQuarantine(
  db: Database,
  mutate?: EntityMutator,
  knowledge?: NonNullable<SyncEngineDeps["knowledge"]>,
): RevalidationResult {
  const rows = db
    // ALLOW-LIST: only unresolved rows with an explicitly retryable reason are
    // re-run. Warnings, waiting notices, resolved rows (skipped, dismissed,
    // applied) and any other or future row type are never re-checked.
    .prepare(
      `SELECT quarantine_id, quarantine_reason FROM quarantine
       WHERE resolved_at_hlc IS NULL
         AND (quarantine_reason = ? OR substr(quarantine_reason, 1, ?) = ?)
       ORDER BY quarantine_id`,
    )
    .all(
      DEPENDS_ON_QUARANTINED_REASON,
      INVALID_RECORD_REASON_PREFIX.length,
      INVALID_RECORD_REASON_PREFIX,
    ) as Array<{ quarantine_id: number; quarantine_reason: string }>;
  const rawOf = db.prepare("SELECT raw_record FROM quarantine WHERE quarantine_id = ?"); // read only for rows that are run
  const result: RevalidationResult = {
    examined: 0,
    revalidated: 0,
    stillInvalid: 0,
  };
  for (const row of rows) {
    if (isKnownInvalid(db, row.quarantine_id)) {
      result.stillInvalid++;
      continue;
    }
    result.examined++;
    // TD-005 remainder: single-record logic extracted and shared with the
    // per-item Retry action (retryQuarantineRecord) — one apply path, both
    // entry points.
    const res = revalidateOneQuarantineRaw(
      db,
      (rawOf.get(row.quarantine_id) as { raw_record: string }).raw_record,
      mutate,
      knowledge,
      row.quarantine_reason,
    );
    if (res.outcome === "applied") result.revalidated++;
    else if (res.outcome === "invalid" || res.outcome === "failed") {
      if (res.outcome === "invalid") rememberInvalid(db, row.quarantine_id);
      result.stillInvalid++; // remain quarantined with their skip row
    }
    // duplicate/buffered: skip row legitimately gone / gap still open.
  }
  return result;
}

/** Fallback per-peer trigger key when no explicit peer id is configured. */
function derivePeerKey(clock: VC): string {
  const producers = Object.keys(clock).sort();
  return producers.length > 0 ? producers.join(",") : "unknown";
}
