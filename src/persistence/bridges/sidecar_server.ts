// Tide sidecar: stdio JSON-RPC host for the TS domain core.
//
// The Tauri (Rust) layer spawns this process with Node >= 23 (native TS type
// stripping) and speaks newline-delimited JSON over stdin/stdout. Every
// mutation is executed by src/persistence/database.ts's DC-07 ops, keeping
// change records + HLC/vector clocks authoritative in one place.
//
// Protocol (one JSON object per line):
//   request:  {"id": <num|string>, "op": "<name>", "args": {...}}
//   response: {"id": ..., "ok": true, "result": ...}
//             {"id": ..., "ok": false, "error": "..."}
//
// Ops:
//   ping                      -> {"pong": true, "device_id": "..."}
//   list_events {from_ms?, to_ms?}            -> CalendarEvent[]
//   create_event {input: EventInput}          -> CalendarEvent
//   update_event {id, input: EventInput}      -> CalendarEvent
//   delete_event {id}                         -> null
//   list_series {}                            -> SeriesRow[] (read-only)
//   update_series_rule {series_id, rule}      -> {seriesId, recurrenceRule}
//   make_series {event_id, rule}             -> {seriesId, recurrenceRule}  (existing single appointment starts repeating)
//   update_occurrence {series_id, recurrence_id, patch} -> {seriesId, recurrenceId, changed}

import { getBuildInfo } from "../../application/build_info.ts";
import { createInterface } from "node:readline";
import {
  EventCore,
  validateEventValues,
  validateRRule,
  validateRecurrenceId,
  OVERRIDE_FIELDS,
  type EventInput,
  type OverridePatch,
} from "./event_core.ts";
import {
  loadOrCreateIdentity,
  serveSync,
  connectSync,
  dialSocketCount,
  networkAllowsDial,
  setNetworkState,
  SYNC_DEFAULT_PORT,
  type InboundSession,
} from "../../network/sync_runtime.ts";
import { ed25519ToX25519PublicKey } from "../../network/noise_transport.ts";
import {
  EndpointCache,
  matchInstanceToPeer,
  resolveCandidates,
  type Candidate,
  type MdnsEvent,
} from "../../network/endpoint_bridge.ts";
import { instancePrefix, buildInstanceName, buildTxtRecord } from "../../network/discovery.ts";
import { buildExportInput, exportToIcs } from "../../interop/ics_export.ts";
import { parseIcs, planImport, applyImportPlan, buildExistingIndex } from "../../interop/ics_import.ts";
import type { DeviceIdentity } from "../../security/identity.ts";
import {
  createPairingOffer,
  acceptPairingPayload,
  sqlPeerStore,
  listTrustedPeers,
  recordPeerEndpoint,
} from "../../network/pairing_manager.ts";
import {
  makeEntityMutator,
  createSyncEngine,
} from "./sync_service.ts";
import {
  startSchedulerRuntime,
  makeSessionOpener,
} from "../../application/scheduler_runtime.ts";
import type { SchedulerSettings } from "../../application/scheduler.ts";
import { replayReminderHistory } from "../reminder_replay.ts";
import { backfillConflictState } from "../conflict_state.ts";
import { applyLimitOverrides, debugSetCalendar, engineCreateFault } from "./debug_seams.ts";
import { RecordLimitError, LIMITS } from "../../sync/record_limits.ts";
import { runStartupAudit } from "../storage_bounds.ts";
declare const __TIDE_DEBUG_SEAMS__: boolean;
import { createReminderRuntime, REMINDER_CHECK_INTERVAL_MS } from "../../application/reminder_runtime.ts";
import { deliverMessage, deliverNotification } from "../../application/notification_delivery.ts";
import { isIPv4 } from "node:net";
import { FIRES_DEFAULT_LIMIT, refreshReminderHost } from "../../application/reminder_host.ts";
import { AttentionNotifier } from "../../application/attention_notifier.ts";
// Smoke-test fix (2026-09-03): reminders on series events fired against the
// BASE row's stored instant only — a reminder set on any occurrence chip
// fired for the series' first occurrence (or, worse, for a re-anchored base
// instant), never for the occurrence the user set it on. The tick now feeds
// the engine one synthetic event row PER OCCURRENCE in the reminder window
// (id `<base>#<recurrence_id>`), so per-occurrence reminders work without
// touching the replicated reminder member (still one per event, DC-22 D5).
import {
  deviceNameViews,
  validateName,
  type DeviceNameView,
  type NameRule,
} from "../../domain/device_names.ts";

import {
  listQuarantine,
  countQuarantined,
  listQuarantineStats,
  listHardBlocks,
  unhardBlockProducer,
  listPeerInvalidTally,
  // TD-005 remainder: per-item retry/delete + resolved-row retention cap.
  deleteQuarantineByUser,
  dismissQuarantineWarning,
  pruneResolvedQuarantine,
} from "../database.ts";
// TD-005 remainder: per-item Retry shares the restart revalidation apply path.
import { markStillInvalidQuarantine, retryQuarantineRecord } from "../../sync/sync_engine.ts";
// Pkg5 (QA M-2): read-only Conflicts surface (DC-14 §3.2/§5) over the same
// DB handle — the view-model guarantees ConflictsViewModel-shaped responses.
import {
  ConflictsViewModel,
  type ResolutionOption,
} from "../../application/conflicts_ui.ts";
// DC-27 v4: local unpair (direct link only), Removed devices list.
import {
  isKnownRevoked,
  unpairLocal,
  UnpairError,
  listRemovedDevices,
} from "../../security/revocation_store.ts";
import { canSynchronize, shortDeviceId, type TrustStoreEntry } from "../../security/revocation.ts";
import { PeerClosedBeforeHelloError, RestoreSuspectedError, type SessionStats } from "../../sync/sync_engine.ts";
import {
  EDITING_OFF_TEXT, MARKER_FILE, SENT_MARK_FILE, SYNC_PAUSED_TEXT, RestoreState, StartupFilesError, retryStartupWrite,
} from "../restore_state.ts";
import { assertEditingAllowed, setLocalWriteHooks } from "../database.ts";
import { AnswerStore, NOT_OPEN_TEXT, openQuestions, type SameDeviceQuestion } from "../same_device_question.ts";
import {
  EXIT_FRESH_START,
  EXIT_FILES_LOCKED,
  NO_PEER_TEXT,
  exitCodeFor,
  EXIT_KEY_UNREADABLE,
  KeyUnreadableError,
  rollForward,
  SwitchError,
  upFrontChecks,
  writeIntent,
  type SwitchPaths,
} from "../identity_switch.ts";
// TD-006 / DC-16: Tier-1 tracker (in-memory) + state surface for the UI.
import {
  PeerMisbehaviorTracker,
  LADDER_LABELS,
  type PeerTier1State,
} from "../../sync/misbehavior.ts";

type Json = Record<string, unknown>;

export type Dispatcher = (op: string, args: Json) => unknown;

/**
 * DC-11 Appendix A.2(b): ask the shell for an on-demand mDNS query round (a
 * paired peer was unreachable in a scheduler session). No payload: the
 * shell rate-limits. Effective once scheduler sessions are wired (the DC-13
 * sweep is UNWIRED today; Sync now kicks from the shell directly).
 */
export function discoveryKickNoticeLine(): string {
  return JSON.stringify({ notice: "discovery_kick" });
}

/** A2: the restore warning was raised; the window re-reads the state (no names, no counts). */
export function restoreWarningNoticeLine(): string {
  return JSON.stringify({ notice: "restore_warning" });
}

/** TD-010 (DC-19 §3.3): the tray marker, on while a conflict or sync error is open. */
export function attentionNoticeLine(open: boolean): string {
  return JSON.stringify({ notice: "attention", open });
}

/** TD-156: the fire list file was rewritten (host reminder mode only); the Android service re-arms its alarm from it. */
export function remindersUpdatedNoticeLine(): string {
  return JSON.stringify({ notice: "reminders_updated" });
}

/** DC-26 §3.1 wire format of the data notice (exported for TR-1/TR-3). */
export function dataChangedNoticeLine(applied: number): string {
  return JSON.stringify({ notice: "data_changed", source: "sync", applied });
}

/**
 * DC-26 §3.1 decision seam (TR-1): exactly one notice when the session
 * changed local data — applied >= 1 received change (conflict outcomes
 * count as applied) or, since v2, deleted local rows via a full-state
 * snapshot — none otherwise. A throwing sink never fails the session.
 */
export function notifyDataChanged(
  stats: { receivedApplied: number; snapshotDeletions?: number },
  sink: ((applied: number) => void) | undefined,
): void {
  const changed = stats.receivedApplied + (stats.snapshotDeletions ?? 0);
  if (changed <= 0 || sink === undefined) return;
  try {
    sink(changed);
  } catch {
    /* a notice must never fail a completed session */
  }
}

/**
 * DC-27 §4.5: a session refused at the trust gate (after the handshake,
 * before any sync message). The message is the §4.12 log line itself:
 * decision + short id only (no keys, no full ids).
 */
/** "288 MB", "2.25 GB": the limits in the plain words of the user lines (DC-08 D.7). */
function plainBytes(n: number): string {
  const MiB = 1024 * 1024;
  if (n >= 1024 * MiB) return `${Number((n / (1024 * MiB)).toFixed(2))} GB`;
  if (n >= MiB) return `${Math.round(n / MiB)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** Completion rule O1-O3 in the form the window and the shell see (sync_now result, last_sync). */
export interface SyncOutcome {
  state: "complete" | "incomplete";
  needed: number;
  received: number;
  reason?: "interrupted" | "held" | "not_accepted" | "not_servable" | "removed" | "storage_limit" | "runaway";
  message?: string;
}

/** Completion rule A2: how the last session with one paired device ended. */
export interface LastSync {
  at_ms: number;
  pull: SyncOutcome | { state: "failed"; message: string };
  /** S1-S3: what the other device reported (its final ACK) about our serving. */
  peer: "complete" | "may_not_have_all" | "unknown";
}

/**
 * TD-120: the result record a session made of ITSELF, handed back with the error when that session
 * fails after its pull was decided. The dial passes it on to Sync now; nothing reads the shared
 * per-device record (last_sync) and nothing compares times. Keyed by the thrown object.
 */
const ownSessionRecord = new WeakMap<object, LastSync>();

/** DC-05 B.17: the 17th inbound session past the trust gate is reset, not served. */
export const MAX_INBOUND_SESSIONS = 16;
export class SyncBusyError extends Error {
  constructor() {
    super("too many sessions are open at once; this one was ended");
    this.name = "SyncBusyError";
  }
}

/** TD-111: DC-21 D3 refusal, typed so dialers can report the outcome. */
export class IdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityMismatchError";
  }
}

export class SyncRefusedError extends Error {
  constructor(
    readonly decision: string,
    deviceId?: string,
  ) {
    super(`sync refused: ${decision}${deviceId !== undefined ? " " + shortDeviceId(deviceId) : ""}`);
    this.name = "SyncRefusedError";
  }
}

/**
 * Sync runtime state for one sidecar process: identity + optional listener.
 * Data dir defaults to beside the DB (identity key must persist per install).
 */
/**
 * DC-28 §4.8: the user-facing refusal for an invalid name. Plain sentences,
 * never the name itself (the shell logs failed calls).
 */
function nameRefusal(rule: Exclude<NameRule, "id_prefix">): string {
  switch (rule) {
    case "too_many_characters":
      return "This name is too long. Use at most 32 characters.";
    case "too_many_bytes":
      return "This name is too long. Use fewer characters.";
    case "not_string":
      return "This name could not be read.";
    default:
      return "This name contains invisible or control characters. Remove them and try again.";
  }
}

export class SyncManager {
  readonly identity;
  /**
   * TD-006 / DC-16: process-wide Tier-1 tracker, shared by every engine
   * session this sidecar runs, so ladder state persists across sessions.
   * In-memory ONLY — a sidecar restart fails OPEN back to Level 0 (§2.3).
   */
  readonly misbehavior = new PeerMisbehaviorTracker();
  private host: { actualPort: number; close(): void } | null = null;
  /**
   * DC-26 §3.1: called once per engine session (any direction, any trigger)
   * that applied at least one received change, AFTER the applying
   * transactions committed. Wired to the stdout data notice in main();
   * unset in tests unless a test installs a spy.
   */
  onDataChanged: ((applied: number) => void) | undefined;
  /**
   * Owner 2026-11-23: called once per finished engine session with what it
   * applied and set aside, AFTER the applying transactions committed (same
   * point as onDataChanged). Drives the conflict / sync-error desktop
   * notification (attention_notifier.ts). Must never throw into the session.
   */
  onSessionEnded:
    | ((stats: { receivedApplied: number; receivedQuarantined: number }) => void)
    | undefined;
  /** DC-27 §4.3: live engine sessions per remote device (to end on unpair). */
  private readonly liveSessions = new Map<string, Set<InboundSession>>();

  /**
   * A2: the local restore-warning state (marker, mismatch, switch in progress). Installed by main() only; without
   * it (tests that build a SyncManager directly) nothing is ever paused.
   */
  restore: RestoreState | undefined;
  /** A2 (design 2.3): where the identity switch finds the files; installed by main(). */
  switchPaths: SwitchPaths | undefined;
  /** A2: called once when a session raised the warning (main() writes the window notice). */
  onRestoreWarning: (() => void) | undefined;
  /** A2: stop timers and runtimes before the switch exits (installed by main()). */
  quiesce: (() => void) | undefined;
  /** A2: the exit the service performs after the RPC reply has left (installed by main()). */
  requestExit: ((code: number) => void) | undefined;

  private answerStore: AnswerStore | undefined;
  private answers(): AnswerStore {
    return (this.answerStore ??= new AnswerStore(this.restore?.dataDir));
  }

  /** A2 (design 1.5): the open "same device starting fresh?" questions (derived from the peers table). */
  sameDeviceQuestions(): SameDeviceQuestion[] {
    return openQuestions(this.core.db, this.answers());
  }

  /**
   * A2 (design 1.5): answer one open question. "yes" unpairs the old entry here (an ordinary local unpair); "no" keeps both and is remembered, so the question is asked once per pair.
   */
  async answerSameDevice(oldId: unknown, newId: unknown, answer: unknown) {
    if (typeof oldId !== "string" || typeof newId !== "string") throw new Error("old_device_id and new_device_id required");
    if (answer !== "yes" && answer !== "no") throw new Error('answer must be "yes" or "no"');
    if (!this.sameDeviceQuestions().some((q) => q.old_device_id === oldId && q.new_device_id === newId)) {
      throw new Error(NOT_OPEN_TEXT);
    }
    if (answer === "no") {
      this.answers().addNo(oldId, newId);
      return { ok: true as const, answered: "no" as const };
    }
    const out = await this.unpairDevice(oldId, true);
    return { ok: true as const, answered: "yes" as const, already: out.already };
  }

  /** A2 (design 1.2): sessions still unwinding (their bookkeeping writes must finish before the database closes). */
  liveSessionTotal(): number {
    let n = 0;
    for (const set of this.liveSessions.values()) n += set.size;
    return n;
  }

  /** A2 (design 2.2): sync is paused (warning, mismatch or switch under way). */
  isPaused(): boolean {
    return this.restore?.paused() === true;
  }

  /** A2 (design 2.2, n4): end every live session with a reset, not a drain. Inbound and outgoing alike. */
  endAllSessions(): void {
    for (const set of [...this.liveSessions.values()]) {
      for (const s of [...set]) {
        try {
          s.reset();
        } catch {
          /* already closed */
        }
      }
    }
  }

  /** A2 (design 2.6): what device_info shows about the warning and the identity record. */
  restoreStatus(): {
    restore_warning: { peerLabel: string | null; peerId: string | null; source: "session" | "startup" } | null;
    identity_mismatch: { text: string } | null;
    identity_rebound: boolean;
    editing_off: boolean;
  } {
    const w = this.restore?.warning() ?? null;
    return {
      restore_warning:
        w === null
          ? null
          : { peerLabel: w.peerId === null ? null : this.labelOf(w.peerId), peerId: w.peerId, source: w.source },
      identity_mismatch:
        this.restore?.mismatch == null
          ? null
          : { text: "This calendar data belongs to a different device identity than the key Tide found. Nothing was changed." },
      identity_rebound: this.restore?.identityRebound === true,
      editing_off: this.isPaused(),
    };
  }

  /**
   * A2 (design 2.3): the RPC `start_fresh`. Up-front checks, stop, journal, answer; the exit follows the reply.
   * Refused in a healthy state when no trusted peer exists (m5); allowed in the identity-mismatch state.
   */
  startFresh(confirmed: unknown): { ok: true; restarting: true } {
    if (confirmed !== true) throw new Error("confirmed:true required");
    if (this.restore === undefined || this.switchPaths === undefined) throw new Error("Start fresh is not available here.");
    if (this.restore.switching) throw new SwitchError("A fresh start is already under way.");
    const hasPeer = listTrustedPeers(this.core.db).length > 0;
    if (!hasPeer && this.restore.mismatch === null) throw new SwitchError(NO_PEER_TEXT);
    upFrontChecks(this.switchPaths);
    // 2-3. new identity + journal FIRST: when this fails (plain sentence from writeIntent) nothing has been stopped,
    // so there is nothing to undo (design n5: no half-done state).
    writeIntent(this.switchPaths, this.identity.deviceId);
    // 1. stop sync, listener, alarms; end live sessions; flush the log into the main file. From here on the
    // journal exists, so even a crash completes the switch at the next start.
    this.restore.switching = true;
    this.quiesce?.();
    this.closeListener();
    this.endAllSessions();
    try {
      this.core.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      /* the -wal file travels with the database in the journal's list */
    }
    // 4. the exit follows the reply
    this.requestExit?.(EXIT_FRESH_START);
    return { ok: true, restarting: true };
  }
  /**
   * DC-27 P6/V8 + TD-058: per peer, how many of OUR dialed sessions in a row
   * ended "closed after the handshake, before HELLO" (they refused us at
   * their trust gate). In memory only, by choice: a restart resets it to 0,
   * which can delay a warning but never invent one (no schema change).
   */
  private readonly refusedBy = new Map<string, number>();
  /**
   * Completion rule A2: what the last session with each paired device ended
   * as, on both sides of a session (dialed or inbound). In memory only; shown
   * as one line per device in the paired-devices view.
   */
  private readonly lastSync = new Map<string, LastSync>();
  /**
   * DC-28 §4.2/§4.3: this device's own name, validated (§4.8), or null.
   * Held in memory only; the shell owns its persistence (config.toml
   * "device_name", P9) and pushes it at start and on every save. It leaves
   * the device ONLY inside the encrypted pairing payload (P3), never in the
   * pasted code (P5), mDNS (D2), sync messages (P6) or logs.
   */
  private ownName: string | null = null;

  get ownDeviceName(): string | null {
    return this.ownName;
  }

  /**
   * Validate and hold the own name ("" / null clears it). Throws a plain
   * sentence (no name text: the shell logs failed calls) when invalid.
   */
  setOwnName(raw: unknown): string | null {
    const r = validateName(raw === null || raw === undefined ? "" : raw);
    if (!r.ok) throw new Error(nameRefusal(r.rule));
    this.ownName = r.name;
    return this.ownName;
  }

  /**
   * DC-28 §4.4/P1: set (or clear with "") the local nickname of a paired
   * device. Stored in peers.display_name (DC-05 §3.1 user-assigned label);
   * never sent anywhere. Returns the device's new §4.9 view.
   */
  setPeerNickname(deviceId: unknown, raw: unknown): DeviceNameView {
    if (typeof deviceId !== "string" || deviceId.length === 0) {
      throw new Error("device_id required");
    }
    const r = validateName(raw === null || raw === undefined ? "" : raw);
    if (!r.ok) throw new Error(nameRefusal(r.rule));
    const info = this.core.db
      .prepare("UPDATE peers SET display_name = ? WHERE device_id = ? AND status = 'trusted'")
      .run(r.name ?? "", deviceId);
    if (info.changes === 0) throw new Error("This device is not paired.");
    const row = this.core.db
      .prepare("SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?")
      .get(deviceId) as { device_id: string; display_name: string; announced_name: string | null };
    return deviceNameViews([row], this.identity.deviceId)[0]!;
  }

  constructor(
    private readonly core: EventCore,
    /** Pre-loaded identity; must be the SAME one EventCore was built with. */
    identity?: DeviceIdentity,
    dataDir?: string,
  ) {
    this.identity =
      identity ??
      loadOrCreateIdentity(
        dataDir ?? core.dbPath.replace(/[/\\][^/\\]+$/, "") ?? ".",
      );
    this.loadLastSync();
  }

  /** TD-117 (DC-07 C.3): the stored last outcome per device, read once at start-up. */
  private loadLastSync(): void {
    const rows = this.core.db
      .prepare("SELECT device_id, at_ms, pull_state, needed, received, reason, message, peer_state FROM peer_last_sync")
      .all() as Array<{
      device_id: string; at_ms: number; pull_state: "complete" | "incomplete" | "failed";
      needed: number | null; received: number | null; reason: SyncOutcome["reason"] | null;
      message: string | null; peer_state: LastSync["peer"];
    }>;
    for (const r of rows) {
      const pull: LastSync["pull"] =
        r.pull_state === "failed"
          ? { state: "failed", message: r.message ?? "" }
          : {
              state: r.pull_state,
              needed: r.needed ?? 0,
              received: r.received ?? 0,
              ...(r.reason != null ? { reason: r.reason } : {}),
              ...(r.message != null ? { message: r.message } : {}),
            };
      this.lastSync.set(r.device_id, { at_ms: r.at_ms, pull, peer: r.peer_state });
    }
  }

  get deviceId(): string {
    return this.identity.deviceId;
  }

  /** The port this sidecar will listen on (requested, if binding pending). */
  private resolvedPort(requested?: number): number {
    return requested ??
      (process.env.TIDE_SYNC_PORT
        ? Number(process.env.TIDE_SYNC_PORT)
        : SYNC_DEFAULT_PORT);
  }

  ensureListener(port?: number): number {
    if (!this.host) {
      // Root-cause fix (2026-08-27 smoke test): serveSync rejects with
      // EADDRINUSE when the default sync port is already held (typically by
      // a sidecar from a previous session that outlived its GUI). The old
      // fire-and-forget chain had no catch, so the rejection went unhandled
      // and Node exited with code 1 — killing the sidecar and taking every
      // RPC surface down with it. Now: log, leave this.host null, and retry
      // on the next ensureListener() call.
      void serveSync(
        this.identity.privateKey,
        this.resolvedPort(port),
        (session) => this.onInbound(session),
      ).then(
        (h) => {
          this.host = h;
        },
        (err: unknown) => {
          console.error(
            `[tide] sync listener failed to start on port ${this.resolvedPort(port)}:`,
            err instanceof Error ? err.message : err,
          );
          console.error(
            "[tide] sync inbound connections are unavailable until the port frees up; the calendar itself is unaffected.",
          );
        },
      );
      // First listener creation is async; port is served shortly after.
      return this.resolvedPort();
    }
    return this.host.actualPort;
  }

  /**
   * Close the sync listener (if any). Called on stdin EOF: the parent GUI
   * is gone, so nothing can ever drain this listener again. NOTE: this
   * stops new accepts and drops the listen handle, but established peer
   * sockets and a pending pairing-offer listener (pairing_manager's own
   * serveSync host) are NOT touched — the process.exit(0) in the stdin
   * close handler is what guarantees teardown. Without that exit this
   * method alone would not drain the loop.
   * (investigation: docs/proposals/sidecar-orphan-investigation.md)
   */
  closeListener(): void {
    this.host?.close();
    this.host = null;
    // Also kill any pending pairing-offer listener (created by
    // createPairingOffer on an ephemeral port — outside this.host). An
    // uncancelled offer is a LIVE pairing surface that survives the GUI.
    this.cancelPendingOffer("sidecar listener shutdown");
  }

  /**
   * Registry of the current pending pairing offer (one at a time — creating
   * a new offer supersedes the previous one, matching the Devices UI flow).
   * Tracked so stdin-EOF shutdown and explicit cancel_pairing_offer can
   * close its listener. The stored promise is already caught by the
   * dispatcher; cancel() rejects it with a benign error.
   */
  private pendingOffer: {
    result: Promise<unknown>;
    cancel: () => void;
  } | null = null;

  /**
   * DC-05 Appendix B.6 (P7/P8): the status of the most recent offer, kept
   * after it ends so the displayer's UI can show that the code is no longer
   * valid. Holds the status function only, never the code text (B.2).
   */
  private latestOfferStatus: (() => string) | null = null;

  trackPairingOffer(offer: {
    result: Promise<unknown>;
    cancel: () => void;
    status?: () => string;
  }): void {
    // One live offer at a time: a newer offer supersedes (and closes) the
    // previous listener.
    this.cancelPendingOffer("superseded by a newer pairing offer");
    this.pendingOffer = { result: offer.result, cancel: offer.cancel };
    this.latestOfferStatus = offer.status ?? null;
  }

  /** "none" before any offer; otherwise the latest offer's status. */
  pairingOfferStatus(): string {
    return this.latestOfferStatus?.() ?? "none";
  }

  cancelPendingOffer(_reason: string): void {
    const offer = this.pendingOffer;
    this.pendingOffer = null;
    if (!offer) return;
    try {
      offer.cancel();
    } catch {
      // never throw during shutdown paths
    }
  }

  /** True when `offer` is the currently tracked pending offer. */
  hasPendingOffer(offer: { cancel: () => void }): boolean {
    return this.pendingOffer?.cancel === offer.cancel;
  }

  /** Drop the tracking entry without cancelling (ceremony completed). */
  untrackPairingOffer(offer: { cancel: () => void }): void {
    if (this.pendingOffer?.cancel === offer.cancel) this.pendingOffer = null;
  }


  /** Plain-language label of a device (paired name, else short id). */
  private labelOf(deviceId: string): string {
    // TD-120 (review r4): ONE label source with the device list. The label is disambiguated across all
    // paired devices (P7), so two devices that share a name are told apart here exactly as there.
    const rows = this.core.db
      .prepare("SELECT device_id, display_name, announced_name FROM peers WHERE status = 'trusted' ORDER BY paired_at, device_id")
      .all() as Array<{ device_id: string; display_name: string; announced_name: string | null }>;
    if (!rows.some((r) => r.device_id === deviceId)) {
      const own = this.core.db
        .prepare("SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?")
        .get(deviceId) as { device_id: string; display_name: string; announced_name: string | null } | undefined;
      rows.push(own ?? { device_id: deviceId, display_name: "", announced_name: null });
    }
    return deviceNameViews(rows, this.identity.deviceId).find((v) => v.device_id === deviceId)!.label;
  }

  /** "device 2ee25c62" / "device Anna's phone": never a doubled "Device Device ...". */
  private deviceRef(deviceId: string): string {
    const label = this.labelOf(deviceId);
    return label.startsWith("Device ") ? `device ${label.slice("Device ".length)}` : `device ${label}`;
  }

  /**
   * User-visible wording of a failed session or dial (plain sentences only; the raw
   * technical text goes to the log). One sentence per failure class.
   */
  plainFailure(err: unknown, peerId: string, inbound = false): string {
    const raw = (e: unknown): string => (e instanceof Error ? e.message : String(e ?? ""));
    if (err instanceof RestoreSuspectedError) return SYNC_PAUSED_TEXT;
    if (err instanceof Error && err.message === SYNC_PAUSED_TEXT) return SYNC_PAUSED_TEXT;
    const classify = (text: string, name: string | undefined, midSession = true): string => {
      if (/incompatible version/i.test(text)) {
        return "The other device runs an incompatible version of Tide. Update Tide on both devices to the same version.";
      }
      if (name === "IdentityMismatchError" || /identity mismatch/i.test(text)) {
        return "The device at that address is not the paired device.";
      }
      if (name === "PeerClosedBeforeHelloError" || /expected HELLO, got closed/i.test(text)) {
        // Only a session WE dialed means "they refused us"; an inbound dialer that hangs up early refused nothing.
        return inbound ? "The connection was interrupted." : "The other device refused the connection.";
      }
      // TD-120: a reset in the middle of a session is an interrupted connection, not a failed connect.
      if (midSession && /ECONNRESET/.test(text)) return "The connection was interrupted.";
      if (/Could not connect|ECONN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|connect timed out|did not answer as expected|closed during setup/i.test(text)) {
        return `Could not connect to ${this.labelOf(peerId)}.`;
      }
      if (/decryption failed|closed in the middle|reset|timed out|closed the connection|EPIPE|socket|stream|carrier/i.test(text)) {
        return "The connection was interrupted.";
      }
      return "The sync could not be completed.";
    };
    if (err instanceof NoCandidateSyncedError) {
      if (err.attempts.length === 0) return `No address is known for ${this.labelOf(peerId)} yet.`;
      for (const a of err.attempts) if (/incompatible version/i.test(a.detail ?? "")) return classify(a.detail!, undefined, false);
      if (err.attempts.some((a) => a.outcome === "identity_mismatch")) return classify("", "IdentityMismatchError");
      // A refusal in the attempt is shown even when another address broke off later.
      const session =
        err.attempts.find((a) => a.outcome === "session_failed" && /expected HELLO, got closed/i.test(a.detail ?? "")) ??
        [...err.attempts].reverse().find((a) => a.outcome === "session_failed");
      if (session !== undefined) return classify(session.detail ?? "", undefined, true); // dialed side
      const connect = err.attempts.find((a) => a.detail !== undefined);
      return connect !== undefined ? classify(connect.detail!, undefined, false) : `Could not connect to ${this.labelOf(peerId)}.`;
    }
    return classify(raw(err), err instanceof Error ? err.name : undefined);
  }

  /** The user-facing form of a pull outcome (completion rule O1-O3, A1). */
  private describePull(stats: SessionStats, peerId: string): SyncOutcome | undefined {
    const o = stats.outcome;
    // An unpair during the session stopped it (the engine's own check, or afterPeerRevoked closing the connection
    // under a running pull): one honest result on every surface.
    if ((stats.peerRevoked === true && (o === undefined || o.state !== "complete")) || (o !== undefined && o.state !== "complete" && isKnownRevoked(this.core.db, peerId))) {
      return {
        state: "incomplete",
        needed: o?.needed ?? 0,
        received: o?.received ?? 0,
        reason: "removed",
        message: `The sync with ${this.labelOf(peerId)} was stopped: the device was removed.`,
      };
    }
    if (o === undefined) return undefined;
    const out: SyncOutcome = { state: o.state, needed: o.needed, received: o.received };
    if (o.reason === undefined) return out;
    out.reason = o.reason;
    if (o.reason === "held") {
      out.message = `Waiting on a change from ${this.deviceRef(o.held_origin ?? peerId)}`;
    } else if (o.reason === "not_accepted") {
      const n = o.needed - o.received;
      out.message = `${n} change${n === 1 ? " was" : "s were"} not accepted. Paired devices shows whether a device is being held back.`;
    } else if (o.reason === "runaway") {
      out.message = `${this.labelOf(o.limited_origin ?? peerId)} produced far more changes than a person could (over ${LIMITS.haywireCount.toLocaleString("en-US")} within a day by its own clock), so this device stopped accepting changes from it. What it already sent is kept. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device.`;
    } else if (o.reason === "storage_limit") {
      out.message =
        o.overall === true || o.limited_origin === undefined
          ? `This device holds the most data it accepts from other devices (${plainBytes(LIMITS.globalBytes)}). New changes from other devices are not stored.`
          : `${this.labelOf(o.limited_origin)} has sent more data than this device accepts from one device (${plainBytes(LIMITS.originBytes)}). New changes from it are not stored; what is already stored stays. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device.`;
    } else if (o.reason === "not_servable") {
      const n = o.unservable ?? 0;
      out.message = `${this.labelOf(peerId)} couldn't pass on ${n} change${n === 1 ? "" : "s"}: it does not have ${n === 1 ? "it" : "them"}.`;
    } else {
      out.message = `The connection to ${this.labelOf(peerId)} ended before all changes arrived.`;
    }
    return out;
  }

  /** Remember (and log) how a session with `peerId` ended. */
  private recordSession(peerId: string, stats: SessionStats | undefined, failure?: unknown, inbound = false): LastSync {
    const described = stats === undefined ? undefined : this.describePull(stats, peerId);
    const pull: LastSync["pull"] =
      described ?? {
        state: "failed",
        // plain sentence for the window; the raw text only goes to the log below
        message: this.plainFailure(failure, peerId, inbound),
      };
    const rawText = failure instanceof Error ? failure.message : String(failure ?? "the sync did not run");
    const peer: LastSync["peer"] =
      stats?.outcome === undefined ? "unknown" : (stats.peerReceived ?? "may_not_have_all");
    const entry: LastSync = { at_ms: Date.now(), pull, peer };
    this.storeLastSync(peerId, entry);
    // Logs carry the short id only (DC-28 TR-8: no device name in a log line).
    const text =
      pull.state === "failed"
        ? `failed: ${rawText.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200)}`
        : pull.state === "complete"
          ? `complete (${pull.received} of ${pull.needed})`
          : `incomplete (${pull.received} of ${pull.needed}, ${pull.reason ?? "unknown"})`;
    console.error(
      `[tide] sync with ${shortDeviceId(peerId)}: ${text}; other device ${
        peer === "complete" ? "has everything" : peer === "unknown" ? "unknown" : "may not have received everything"
      }`,
    );
    return entry;
  }

  /** Keep `entry` as the last outcome of `peerId`: in memory and in the local-only row (DC-07 C.3). */
  storeLastSync(peerId: string, entry: LastSync): void {
    const pull = entry.pull;
    const peer = entry.peer;
    try {
      // DC-07 C.3: the outcome goes with the pairing. A session that ends after the unpair stores nothing.
      const row = this.core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(peerId) as
        | { status: string }
        | undefined;
      if (row?.status === "revoked") return;
    } catch {
      /* the guard is best effort; the write below reports its own failure */
    }
    this.lastSync.set(peerId, entry);
    try {
      // DC-07 C.3: written at the same moment as the in-memory outcome; one row per device.
      this.core.db
        .prepare(
          `INSERT OR REPLACE INTO peer_last_sync
             (device_id, at_ms, pull_state, needed, received, reason, message, peer_state)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          peerId, entry.at_ms, pull.state,
          pull.state === "failed" ? null : pull.needed,
          pull.state === "failed" ? null : pull.received,
          pull.state === "failed" ? null : (pull.reason ?? null),
          pull.message ?? null,
          peer,
        );
    } catch (err) {
      console.error("[tide] last sync outcome not stored:", err instanceof Error ? err.name : "error");
    }
  }
  /**
   * Run a sync engine session over an authenticated channel.
   *
   * DC-21 D3 (owner amendment, binding): BEFORE any session result is
   * trusted, the handshake's remote static key is verified against the trust
   * store row for `expectedDeviceId` (when the caller attributes the dial to
   * a paired peer — scheduler path). A mismatch throws BEFORE runSession, so
   * nothing is exchanged and nothing is persisted (DC-11 §4.6 silent drop).
   */
  async runEngineSession(
    session: InboundSession,
    expectedDeviceId?: string,
    /** True only for sessions a peer dialed to us (onInbound). */
    inbound = false,
    /**
     * DC-05 B.1b: one dial ATTEMPT (all addresses of one Sync now press or
     * scheduler pass) adds at most one refusal to the count. dialCandidates
     * passes one shared object per attempt; direct callers pass none.
     */
    attempt?: DialAttemptState,
  ): Promise<{
    sent: number;
    receivedApplied: number;
    receivedBuffered: number;
    receivedDuplicate: number;
    outcome?: SyncOutcome;
    remote_device_id: string;
  }> {
    const remoteKeyBuf = Buffer.from(session.raw.remoteStaticKey());
    // DC-08 Appendix C.6: once the deliberate-refusal checks below have
    // passed, a failure ends the connection with a reset (the peer reports
    // FAILED); refusals keep the clean FIN. Any thrown value counts as a
    // failure, including `throw undefined`.
    let resetOnFailure = false;
    let closed = false;
    let slotHeld = false;
    const closeOnFailure = (err: unknown): void => {
      if (closed) return; // the first close decides (FIN or reset)
      closed = true;
      if (resetOnFailure && !(err instanceof PeerClosedBeforeHelloError)) {
        session.reset();
      } else if (!resetOnFailure) {
        // A refusal (trust gate, identity checks): FIN, stop reading, and
        // close the socket fully once the FIN has left (TD-068).
        session.refuse();
      } else {
        session.done();
      }
    };
    try {
      // DC-05 §3.3 / DC-27 §4.5 gate, on EVERY path (inbound, Sync now,
      // scheduler): resolve the handshake key over ALL peers rows (trusted
      // AND revoked) and run canSynchronize before any sync message, and
      // before createSyncEngine (its constructor writes to the DB). Noise XX
      // authenticates a key, not membership.
      const trustedRemoteId = this.gateRemoteKey(remoteKeyBuf);
      if (expectedDeviceId !== undefined) {
        // D3: routing hints are NOT identity. Only the handshake result, checked
        // against the trust store, proves who is on the other end. This throw
        // is INSIDE the try below the finally scope guard (pkg10 F3): the
        // socket closes even on identity mismatch — no FD exhaustion via
        // repeated spoofed dials.
        const row = this.core.db
          .prepare(
            "SELECT public_key FROM peers WHERE device_id = ? AND status = 'trusted'",
          )
          .get(expectedDeviceId) as { public_key: Buffer } | undefined;
        const remoteX25519Hex = remoteKeyBuf.toString("hex");
        const trustedX25519Hex = row
          ? Buffer.from(
              ed25519ToX25519PublicKey(new Uint8Array(row.public_key)),
            ).toString("hex")
          : null;
        if (row === undefined || trustedX25519Hex !== remoteX25519Hex) {
          // DC-27 P9: short id only, no key material in the message.
          throw new IdentityMismatchError(
            `DC-21 D3 identity mismatch: endpoint attributed to ${shortDeviceId(expectedDeviceId)} ` +
              `presented a different handshake key — session aborted, endpoint NOT ` +
              `persisted (DC-11 §4.6 silent drop)`,
          );
        }
      }
      if (this.isPaused()) {
        // A2 (design 2.2): a paused device makes no outgoing session and answers an incoming one with the paused
        // close: HELLO, then close. The peer has seen a HELLO, so it counts an interrupted session, never a refusal.
        if (!inbound) throw new Error(SYNC_PAUSED_TEXT);
        resetOnFailure = true;
        closed = true;
        await session.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
        session.done();
        return { sent: 1, receivedApplied: 0, receivedBuffered: 0, receivedDuplicate: 0, remote_device_id: trustedRemoteId };
      }
      resetOnFailure = true;
      // DC-05 B.17 / TD-068: at most 16 inbound sessions past the trust gate. The check and the increment run in the
      // same synchronous step (no race); the 17th is ended with a connection reset (closeOnFailure), which the dialer
      // reports as an interrupted session and never counts as a refusal. Outbound sessions are not counted.
      if (inbound) {
        if (this.inboundActive >= MAX_INBOUND_SESSIONS) throw new SyncBusyError();
        this.inboundActive++;
        slotHeld = true;
      }
      if (typeof __TIDE_DEBUG_SEAMS__ !== "undefined" && __TIDE_DEBUG_SEAMS__ === true) engineCreateFault(inbound);
      const engine = createSyncEngine({
        db: this.core.db,
        selfDeviceId: this.identity.deviceId,
        mutateEntity: makeEntityMutator(),
        misbehavior: this.misbehavior,
        // DC-27 V2: the gate-resolved id; DC-09 trigger state is per engine (per session), so keying is unchanged
        // across sessions.
        peerDeviceId: trustedRemoteId,
        isPeerRevoked: (id) => isKnownRevoked(this.core.db, id),
        onRestoreSuspected: (s) => {
          // A2 (design 2.1/2.2): marker first (the pause must survive a crash), then end every live session.
          if (this.restore?.raise({ ...s, source: "session", at: Date.now() }) === true) {
            try {
              this.onRestoreWarning?.();
            } catch {
              /* a notice must never fail a session */
            }
          }
          console.error(
            `[tide] restore suspected: ${shortDeviceId(trustedRemoteId)} remembers ${s.peerClaim} changes of ours, we hold ${s.ownMax}; sync paused`,
          );
          this.endAllSessions();
        },
      });
      let stats;
      this.trackSession(trustedRemoteId, session);
      try {
        try {
          stats = await engine.runSession(session.transport);
          this.refusedBy.delete(trustedRemoteId);
        } catch (err) {
          // DC-27 V8/P6: closed after a completed handshake, before HELLO.
          // Only a session WE dialed means "they refused us"; an inbound
          // dialer that hangs up early refused nothing.
          if (!inbound) {
            // TD-058 / DC-05 B.1b: a dialed attempt that ends by a clean
            // close after the handshake counts one (at most one per
            // attempt); any other failure of a dialed session ends the streak.
            if (err instanceof PeerClosedBeforeHelloError) {
              if (attempt === undefined || !attempt.refusalCounted) {
                this.refusedBy.set(trustedRemoteId, (this.refusedBy.get(trustedRemoteId) ?? 0) + 1);
              }
              if (attempt !== undefined) attempt.refusalCounted = true;
            } else if (attempt !== undefined) {
              // Inside one attempt another address may still refuse: decide
              // at the end of the attempt (dialCandidates), never here.
              attempt.otherFailure = true;
            } else {
              this.refusedBy.delete(trustedRemoteId);
            }
          }
          const own = this.recordSession(
            trustedRemoteId,
            (err as { sessionStats?: SessionStats } | null)?.sessionStats,
            err,
            inbound,
          );
          if (typeof err === "object" && err !== null) ownSessionRecord.set(err, own);
          if (!inbound && attempt !== undefined && err instanceof PeerClosedBeforeHelloError) {
            attempt.refusalRecord ??= own;
          }
          throw err;
        }
        // Appendix C.6 (TD-064 review 5a): local bookkeeping runs BEFORE the
        // connection closes, so a local error here still resets and both
        // peers report the session as failed (after the FIN the peer has
        // already counted it as a success).
        //
        // DC-21 D6: record the endpoint only AFTER a successful authenticated
        // session with a KNOWN expected peer (scheduler path). Inbound sessions
        // (no expectedDeviceId) resolve identity from the trust store by key.
        if (session.dialEndpoint !== undefined && !stats.peerRevoked) {
          recordPeerEndpoint(
            this.core.db,
            trustedRemoteId,
            session.dialEndpoint.host,
            session.dialEndpoint.port,
            Date.now(),
          );
        }
        // DC-26 §3.1: one notice per session that changed local data. All
        // three session paths (inbound, scheduler, Sync now) end here, and
        // every apply transaction has committed by now. A conflict outcome
        // counts as applied (applyRemoteChange), so new conflicts notify too.
        notifyDataChanged(stats, this.onDataChanged);
        try {
          this.onSessionEnded?.(stats);
        } catch {
          /* a notification must never fail a completed session */
        }
        // Appendix C.6 (TD-064 review blocker): FIN only after every queued
        // frame has left. A failed drain is a failed session: reset.
        closed = true;
        if (stats.connectionEnded === true) {
          // The connection already ended or failed (the pull is INCOMPLETE,
          // not failed): close it without waiting for a drain that cannot finish.
          session.done();
        } else {
          try {
            await session.finish();
          } catch (err) {
            session.reset();
            // The device line shows THIS session (failed), never the previous one.
            const own = this.recordSession(trustedRemoteId, undefined, err, inbound);
            if (typeof err === "object" && err !== null) ownSessionRecord.set(err, own);
            throw err;
          }
        }
        this.recordSession(trustedRemoteId, stats);
      } finally {
        // Pkg4 (QA M-3/BND-08): the socket must never dangle on a failed
        // session; the outer catch closes it (reset or FIN) on every throw.
        this.untrackSession(trustedRemoteId, session);
      }
      return {
        ...stats,
        outcome: this.describePull(stats, trustedRemoteId),
        remote_device_id: trustedRemoteId,
      };
    } catch (err) {
      // pkg10 F3: session.done() is idempotent-safe — always run it when the
      // pre-exchange identity check or anything else throws before the
      // inner finally was reached. Re-throw to preserve the loud failure.
      closeOnFailure(err);
      throw err;
    } finally {
      if (slotHeld) this.inboundActive--;
    }
  }
  /** Inbound sessions past the trust gate that are alive (DC-05 B.17). */
  private inboundActive = 0;

  /**
   * DC-27 §4.5 gate: match the handshake's remote static key against EVERY
   * peers row (trusted and revoked) and evaluate DC-05 §3.3 canSynchronize
   * with the matched row's stored public key as the claim (the Noise static
   * is derived from it, DC-27 S10). Fails closed: any matching revoked row
   * refuses, even if a trusted row also matches. Returns the device id.
   */
  private gateRemoteKey(remoteKeyBuf: Buffer): string {
    const rows = this.core.db
      .prepare("SELECT device_id, public_key, status FROM peers")
      .all() as Array<{ device_id: string; public_key: Buffer; status: "trusted" | "revoked" }>;
    const remoteHex = remoteKeyBuf.toString("hex");
    const matches: typeof rows = [];
    for (const row of rows) {
      // One malformed stored key must not refuse every peer (review
      // 2026-11-14): skip it; it can never match a handshake key anyway.
      let x25519: Buffer;
      try {
        x25519 = Buffer.from(ed25519ToX25519PublicKey(new Uint8Array(row.public_key)));
      } catch {
        continue;
      }
      if (x25519.toString("hex") === remoteHex) matches.push(row);
    }
    if (matches.length === 0) throw new SyncRefusedError("DENY_UNPAIRED");
    // DC-05 §7.3: known-revoked = the user unpaired it on this device (row status).
    const revoked = matches.find((m) => m.status === "revoked");
    if (revoked !== undefined) throw new SyncRefusedError("DENY_REVOKED", revoked.device_id);
    const m = matches[0]!;
    // DC-05 §3.3 with the handshake as proof of possession: the remote
    // X25519 static equals ed25519ToX25519(stored key) (checked above), and
    // canSynchronize checks hash(stored key) == the row's device_id (DC-05
    // §2.2) plus status. A row whose id does not derive from its own key is
    // refused as DENY_KEY_MISMATCH.
    const store = new Map<string, TrustStoreEntry>([
      [m.device_id, { publicKey: new Uint8Array(m.public_key), status: m.status }],
    ]);
    const decision = canSynchronize(store, m.device_id, new Uint8Array(m.public_key));
    if (decision !== "ALLOW") throw new SyncRefusedError(decision, m.device_id);
    return m.device_id;
  }

  private trackSession(deviceId: string, session: InboundSession): void {
    let set = this.liveSessions.get(deviceId);
    if (set === undefined) {
      set = new Set();
      this.liveSessions.set(deviceId, set);
    }
    set.add(session);
  }

  private untrackSession(deviceId: string, session: InboundSession): void {
    const set = this.liveSessions.get(deviceId);
    set?.delete(session);
    if (set !== undefined && set.size === 0) this.liveSessions.delete(deviceId);
  }

  /** Number of live engine sessions with `deviceId` (tests, diagnostics). */
  liveSessionCount(deviceId: string): number {
    return this.liveSessions.get(deviceId)?.size ?? 0;
  }

  /** TD-058 / DC-05 B.1b: an attempt that never reached the peer (offline, unreachable, identity or own-gate refusal) ends the streak. */
  noteDialUnreachable(deviceId: string): void {
    this.refusedBy.delete(deviceId);
  }

  /**
   * TD-058: a completed ceremony with this device ends the old refusal mark
   * and the stored last outcome (a re-pair must not show the old failure).
   */
  noteCeremonyCompleted(deviceId: string): void {
    this.refusedBy.delete(deviceId);
    this.lastSync.delete(deviceId);
    try {
      this.core.db.prepare("DELETE FROM peer_last_sync WHERE device_id = ?").run(deviceId);
    } catch {
      /* best effort: local-only row */
    }
  }

  /**
   * DC-27 §4.3 / DC-08 §3.7: once a peer is unpaired here its live sessions end. The engine itself also stops at
   * its next message boundary (isPeerRevoked). The Tier-1 throttle is kept: the device's changes still arrive through
   * other devices (DC-16 §2.4 as amended).
   */
  private afterPeerRevoked(deviceId: string): void {
    this.refusedBy.delete(deviceId);
    // DC-07 C.3: the stored last outcome goes with the pairing.
    this.lastSync.delete(deviceId);
    try {
      this.core.db.prepare("DELETE FROM peer_last_sync WHERE device_id = ?").run(deviceId);
    } catch {
      /* best effort: the row is local-only and the device is no longer listed */
    }
    for (const s of this.liveSessions.get(deviceId) ?? []) {
      try {
        s.done();
      } catch {
        /* already closed */
      }
    }
  }

  /**
   * DC-27 §4.3: Unpair = cut the direct link only. Server-side confirmation (P2): refuses unless confirm === true.
   * Idempotent (§4.15): an already revoked peer is a no-op.
   */
  async unpairDevice(
    deviceId: unknown,
    confirm: unknown,
    opts: { beforeCommit?: () => void } = {},
  ): Promise<{ ok: true; already: boolean }> {
    if (confirm !== true) throw new UnpairError("ERR_CONFIRM", "confirm:true required");
    if (typeof deviceId !== "string" || deviceId.length === 0) {
      throw new UnpairError("ERR_NOT_PAIRED", "device_id required");
    }
    const out = unpairLocal(this.core.db, {
      deviceId,
      selfDeviceId: this.identity.deviceId,
      hlcNow: () => this.core.hlcNow(),
      beforeCommit: opts.beforeCommit,
    });
    if (out.already) {
      console.error(`[tide] unpair: ${shortDeviceId(deviceId)} already revoked; no-op`);
      return { ok: true, already: true };
    }
    this.afterPeerRevoked(deviceId);
    console.error(`[tide] unpair: ${shortDeviceId(deviceId)} revoked`);
    return { ok: true, already: false };
  }

  /** DC-27 P8: the Removed devices section. */
  removedDevices(): ReturnType<typeof listRemovedDevices> {
    return listRemovedDevices(this.core.db, this.identity.deviceId);
  }

  private onInbound(session: InboundSession): void {
    // A peer dialed our sync listener: run one engine session (gated on the
    // trust store inside runEngineSession).
    void this.runEngineSession(session, undefined, true).catch((err: unknown) => {
      // fail-closed: the session is dead. Logged with one throttle per
      // KIND (one line per minute each), so a stranger hammering the port
      // can neither bloat the log nor hide failures of paired peers.
      const msg = err instanceof Error ? err.message : String(err);
      const kind = err instanceof SyncRefusedError ? "refused" : "failed";
      const t = this.inboundLogThrottle[kind];
      const now = Date.now();
      if (now - t.last >= 60_000) {
        const extra = t.suppressed > 0 ? ` (+${t.suppressed} more since last report)` : "";
        // Peer-influenced text: strip control characters (no log-line
        // injection) and cap the length.
        const clean = msg.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
        // DC-27 §4.12: a refusal's message IS the "sync refused: ..." line.
        console.error(
          kind === "refused"
            ? `[tide] ${clean}${extra}`
            : `[tide] inbound sync session ${kind}: ${clean}${extra}`,
        );
        t.last = now;
        t.suppressed = 0;
      } else {
        t.suppressed++;
      }
    });
  }
  private readonly inboundLogThrottle = {
    refused: { last: 0, suppressed: 0 },
    failed: { last: 0, suppressed: 0 },
  };

  // ------------------------------------------------------------------
  // TD-006 / DC-16 §4: peer-state visibility + explicit recovery actions
  // ------------------------------------------------------------------

  /**
   * Per-peer misbehavior state for the UI (Sync-Errors badge + Paired
   * Devices). Merge of: paired peers, live Tier-1 ladder state, Tier-2
   * durable hard blocks, and the §2.3 durable invalid tally (history).
   */
  peerStateSnapshot(onlyPaired = false): Array<
    PeerTier1State & {
      paired: boolean;
      /** DC-27 P6: our last dialed session was refused after the handshake. */
      refused_us: boolean;
      /** TD-058 / DC-05 B.1b: the last two dialed sessions in a row ended in a refusal. */
      doesnt_accept: boolean;
      paired_at: number | null;
      ladder_label: string;
      hard_block:
        | {
            first_triggered_at: number;
            last_triggered_at: number;
            trigger_count: number;
          }
        | null;
      tally: { total_invalid: number; last_invalid_at: number } | null;
      /** Completion rule A2: how the last session with this device ended (null: none since start). */
      last_sync: LastSync | null;
    } & Omit<DeviceNameView, "device_id">
  > {
    const peers = listTrustedPeers(this.core.db);
    const blocks = new Map(listHardBlocks(this.core.db).map((b) => [b.producer_device_id, b]));
    const tally = new Map(
      listPeerInvalidTally(this.core.db).map((t) => [t.producer_device_id, t]),
    );
    const known = new Set<string>([
      ...peers.map((p) => p.device_id),
      ...this.misbehavior.knownPeers(),
      ...blocks.keys(),
      ...tally.keys(),
    ]);
    const out = [];
    const ids = Array.from(known)
      .sort()
      .filter((id) => !onlyPaired || peers.some((p) => p.device_id === id));
    // DC-28 §4.7/§4.9: labels computed here, disambiguated within THIS list (P7).
    const names = deviceNameViews(
      ids.map((id) => peers.find((p) => p.device_id === id) ?? { device_id: id }),
      this.identity.deviceId,
    );
    for (const [i, id] of ids.entries()) {
      const paired = peers.some((p) => p.device_id === id);
      const peer = peers.find((p) => p.device_id === id);
      const { device_id: _id, ...name } = names[i]!;
      const t1 = this.misbehavior.getState(id);
      const b = blocks.get(id) ?? null;
      const tl = tally.get(id) ?? null;
      out.push({
        ...t1,
        paired,
        refused_us: (this.refusedBy.get(id) ?? 0) >= 1,
        doesnt_accept: (this.refusedBy.get(id) ?? 0) >= REFUSED_STREAK_TO_WARN,
        ...name,
        paired_at: peer ? peer.paired_at * 1000 : null,
        ladder_label: LADDER_LABELS[t1.level],
        hard_block: b
          ? {
              first_triggered_at: b.first_triggered_at,
              last_triggered_at: b.last_triggered_at,
              trigger_count: b.trigger_count,
            }
          : null,
        tally: tl
          ? { total_invalid: tl.total_invalid, last_invalid_at: tl.last_invalid_at }
          : null,
        last_sync: this.lastSync.get(id) ?? null,
      });
    }
    return out;
  }

  /** §4.2 Tier-1 manual override: one click, back to Level 0 immediately. */
  resetPeerState(deviceId: string): void {
    this.misbehavior.resetPeer(deviceId);
  }

  /**
   * §4.2 Tier-2 Unblock (the UI enforces the two-step confirmation; this is
   * the actual action). Clears the durable row and returns the peer to
   * Tier-1 Level 0 observation.
   */
  unblockPeer(deviceId: string): boolean {
    const cleared = unhardBlockProducer(this.core.db, deviceId);
    this.misbehavior.resetPeer(deviceId);
    return cleared;
  }
}

// ---------------------------------------------------------------------------
// M-1 / BND-01 + BND-05: event identity & shape contract (authoritative
// sidecar boundary validation). All rejections are deterministic ok:false
// errors; a rejected request NEVER mutates state.
//
// Contract:
//   create_event: args.input must be exactly the five client-settable
//     fields; any `input.id` is rejected — ids are core-generated
//     (`evt-<uuid>`), client id allocation has no legitimate use because
//     the id IS the sync identity (change records, entity_versions, peer
//     convergence all key on it).
//   update_event: args.id (non-empty string) is the SOLE identity; any
//     `input.id` is rejected — even one equal to args.id — so the identity
//     channel is unambiguous. Clients that echo the full event back as
//     input must strip `id`.
//   delete_event: args.id must be a non-empty string.
//   Unknown/mistyped input fields are rejected (never echoed, never
//   persisted).
//
// Pkg 3 additions (same boundary, same rejection discipline):
//   - all five fields are REQUIRED on create AND update ("full input
//     required" — QA-2 F-2): partial input is a deterministic ok:false
//     naming the missing fields; nothing is defaulted (a missing allDay is
//     an error, never a silent false — BND-04) and no raw SQLite error can
//     surface over IPC.
//   - startMs/endMs: integral epoch ms, |v| <= MAX_EVENT_MS (8.64e15),
//     endMs >= startMs (BND-02/03) — shared canonical validator in
//     event_core.ts; binds to SQLite exactly as validated.
// ---------------------------------------------------------------------------

/** The only fields a client may set on an event. */
const EVENT_INPUT_KEYS: ReadonlySet<string> = new Set([
  "title",
  "description",
  "startMs",
  "endMs",
  "allDay",
  // DC-12: optional RRULE on CREATE (makes the event a series base event).
  // Rejected on update_event — series rule edits go through update_series_rule.
  "recurrenceRule",
]);

/** Same fields, in canonical contract order (error messages). */
const EVENT_INPUT_KEY_LIST = ["title", "description", "startMs", "endMs", "allDay"] as const;

function fail(msg: string): never {
  throw new Error(msg);
}

/**
 * Validate the raw `args.input` of create_event/update_event. Returns a
 * clean EventInput containing exactly the five known fields.
 *
 * Pkg 2 (M-1/BND-01): identity contract — input.id rejected, unknown fields
 * rejected, primitive types enforced.
 *
 * Pkg 3 (QA-2 F-2 / BND-02 / BND-03 / BND-04) extends, not replaces:
 *   - EVERY one of the five fields must be PRESENT. The contract is
 *     "full input required": partial input is a deterministic ok:false
 *     naming the missing fields (the shipped Rust EventInput always sends
 *     all five typed fields). Previously a partial update crashed later in
 *     the SQLite seam with `NOT NULL constraint failed: events.description`
 *     — that raw error can no longer surface over IPC. Nothing is
 *     defaulted: a missing allDay is an error, not a silent false (BND-04).
 *   - startMs/endMs must be integral epoch ms within +/-MAX_EVENT_MS with
 *     endMs >= startMs — delegated to the shared canonical validator in
 *     event_core.ts (validateEventValues) so the dispatcher and the domain
 *     core enforce IDENTICAL rules. No silent coercion anywhere: the values
 *     bound to SQLite are exactly the validated ones (integers, so INTEGER
 *     affinity is a no-op — the "42.5" REAL / 0-for-garbage BND-03 class is
 *     structurally closed).
 */
function validateEventInput(raw: unknown, op: string): EventInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail(
      `${op}: input must be an object with fields title, description, startMs, endMs, allDay`,
    );
  }
  const input = raw as Record<string, unknown>;
  if ("id" in input) {
    fail(
      `${op}: input.id is not accepted — event ids are assigned by the ` +
        `sidecar and are not client-settable (update_event targets the id ` +
        `in args.id); the request was rejected without any state change`,
    );
  }
  const unknown = Object.keys(input).filter((k) => !EVENT_INPUT_KEYS.has(k));
  if (unknown.length > 0) {
    fail(
      `${op}: unknown input field(s): ${unknown.join(", ")} — allowed: ` +
        `title, description, startMs, endMs, allDay`,
    );
  }
  const missing = EVENT_INPUT_KEY_LIST.filter((k) => !(k in input));
  if (missing.length > 0) {
    fail(
      `${op}: input is missing required field(s): ${missing.join(", ")} — ` +
        `the full event input (title, description, startMs, endMs, allDay) ` +
        `is required; partial updates are rejected without any state change`,
    );
  }
  if (typeof input.title !== "string") {
    fail(`${op}: input.title must be a string`);
  }
  if (typeof input.description !== "string") {
    fail(`${op}: input.description must be a string`);
  }
  for (const k of ["startMs", "endMs"] as const) {
    if (typeof input[k] !== "number" || !Number.isFinite(input[k])) {
      fail(`${op}: input.${k} must be a finite number`);
    }
  }
  if (typeof input.allDay !== "boolean") {
    fail(`${op}: input.allDay must be a boolean`);
  }
  const clean: EventInput = {
    title: input.title,
    description: input.description,
    startMs: input.startMs as number,
    endMs: input.endMs as number,
    allDay: input.allDay,
  };
  // DC-12: optional RRULE on create; deterministic rejection on update.
  if (input.recurrenceRule !== undefined) {
    if (op === "update_event") {
      fail(
        "update_event: input.recurrenceRule is not accepted — series rule " +
          "edits go through update_series_rule (the rule is its own DC-12 §3 " +
          "conflict entity)",
      );
    }
    if (typeof input.recurrenceRule !== "string") {
      fail("create_event: input.recurrenceRule must be a string");
    }
    clean.recurrenceRule = validateRRule(input.recurrenceRule, op);
  }
  // Shared canonical value rules (integral, bounded, endMs >= startMs).
  validateEventValues(clean, op);
  return clean;
}

/** Validate an op's target event id (update_event / delete_event). */
function requireEventId(raw: unknown, op: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    fail(`${op}: args.id must be a non-empty string`);
  }
  return raw;
}

/** The folder of the database: where the key, the markers and the reminder files live (as in main()). */
function dataDirOf(core: EventCore): string {
  return process.env.TIDE_DATA_DIR ?? core.dbPath.replace(/[/\\][^/\\]+$/, "");
}

/** Dispatcher ops that write local changes (DC-13 §3.1 local-change trigger). */
const LOCAL_WRITE_OPS: ReadonlySet<string> = new Set([
  "create_event", "update_event", "delete_event", "set_reminder", "clear_reminder",
  "update_series_rule", "make_series", "update_occurrence", "resolve_conflict", "import_ics",
]);

export function makeDispatcher(core: EventCore, sync?: SyncManager): Dispatcher {
  return (op, args) => {
    // Debug-only calendar write (design-A1 section 11). The typeof guard keeps the TypeScript source (vitest, no define)
    // from throwing; a release bundle defines the flag false and aliases the module to an empty stub, so the op name and
    // the implementation do not exist in anything that ships. It is never listed in the Rust sync_op ALLOWED list.
    if (typeof __TIDE_DEBUG_SEAMS__ !== "undefined" && __TIDE_DEBUG_SEAMS__ === true && op === "debug_set_calendar") {
      return debugSetCalendar(core, args);
    }
    // TD-149 WP 8: test-only read of the dial counter. The Android service sets TIDE_DEBUG_OPS only in debug builds
    // (like TIDE_DEBUG_EXIT); never in the Rust sync_op ALLOWED list, so the UI cannot reach it.
    if (op === "debug_dial_count" && process.env.TIDE_DEBUG_OPS === "1") {
      return { sockets: dialSocketCount(), wifi: networkAllowsDial() };
    }
    switch (op) {
      case "ping":
        return { pong: true, device_id: core.selfDeviceId };
      // TD-149 WP 4: the next fires for a host that delivers them itself (Android). Imports the delivered keys first,
      // writes <dataDir>/reminder_fires.json, then answers with the same list.
      case "reminders_upcoming": {
        if (typeof args.now_ms !== "number" || !Number.isFinite(args.now_ms)) fail("reminders_upcoming: args.now_ms must be a number");
        const limit = args.limit === undefined || args.limit === null ? FIRES_DEFAULT_LIMIT : args.limit;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
          fail("reminders_upcoming: args.limit must be an integer from 1 to 1000");
        }
        return { fires: refreshReminderHost(core.db, dataDirOf(core), Math.trunc(args.now_ms as number), limit as number) };
      }
      // DC-18 §5: export_ics is its own typed surface op (NOT part of the
      // sync_op allow-list semantics — registered here and in lib.rs's
      // ALLOWED list for the passthrough, mirroring the event-CRUD pattern).
      // READ-ONLY: buildExportInput is pure SELECT; the exporter is a pure
      // function; file placement happens in the shell, not here.
      case "export_ics": {
        if (args.now_ms !== undefined && args.now_ms !== null && typeof args.now_ms !== "number") {
          fail("export_ics: args.now_ms must be a number or null");
        }
        const nowMs =
          typeof args.now_ms === "number" && Number.isFinite(args.now_ms)
            ? Math.trunc(args.now_ms)
            : Date.now();
        const input = buildExportInput(core, nowMs);
        return { ics: exportToIcs(input) };
      }
      // DC-23 §6: import_ics — the applier runs INSIDE the sidecar (EventCore
      // lives here). The shell reads the file and passes the TEXT; the
      // importer stays fs-free. Report JSON is the truth surface.
      case "import_ics": {
        // A2: the import reports per-entry failures instead of throwing, so the refusal is made up front.
        assertEditingAllowed(core.db);
        if (typeof args.ics_text !== "string") {
          fail("import_ics: args.ics_text must be the raw .ics file text");
        }
        if (args.ics_text.length > 8 * 1024 * 1024) {
          fail("import_ics: ics_text exceeds the 8 MiB bound");
        }
        const existingIndex = buildExistingIndex(core);
        const { plan, notices } = planImport(parseIcs(args.ics_text), existingIndex);
        const report = applyImportPlan(core, plan);
        report.notices.push(...notices);
        return { report };
      }
      case "list_events": {
        const { from_ms: f, to_ms: t } = args;
        for (const [k, v] of [
          ["from_ms", f],
          ["to_ms", t],
        ] as const) {
          if (v !== undefined && v !== null && typeof v !== "number") {
            fail(`list_events: args.${k} must be a number or null`);
          }
        }
        return core.listEvents({
          fromMs: (f as number | null | undefined) ?? null,
          toMs: (t as number | null | undefined) ?? null,
        });
      }
      case "create_event":
        return core.createEvent(validateEventInput(args.input, "create_event"));
      case "update_event": {
        const id = requireEventId(args.id, "update_event");
        return core.updateEvent(id, validateEventInput(args.input, "update_event"));
      }
      case "delete_event":
        core.deleteEvent(requireEventId(args.id, "delete_event"));
        return null;
      // Pkg6 (BND-06 allow-list drift): read-only series listing. The op was
      // in lib.rs sync_op's ALLOWED list but unimplemented here (fell through
      // to `unknown op`). Grep evidence (pkg6-report §3): frontend/store.ts
      // listSeries() invokes "list_series" on the desktop path — removal from
      // the allow-list would have permanently disabled the recurrence
      // indicator decoration (the store tolerates absence, but wiring the
      // trivially-listable read restores the intended feature). EventCore
      // listSeries() is a pure SELECT over series + occurrence_overrides
      // (DC-12 §2) — no change records, no mutation, no args.
      case "list_series":
        return core.listSeries();
      // DC-22: reminder member write path (dialog "Remind me" checkbox).
      // Replicates as reminder member_add/update/remove (D5).
      case "get_reminder": {
        if (typeof args.event_id !== "string") fail("get_reminder: args.event_id required");
        const rem = core.reminderFor(args.event_id as string);
        // `count`: how many reminders the event holds (the dialog warns when > 1).
        return rem === null ? null : { ...rem, count: core.reminderCountFor(args.event_id as string) };
      }
      case "set_reminder": {
        if (typeof args.event_id !== "string") fail("set_reminder: args.event_id required");
        if (typeof args.minutes_before !== "number" || !Number.isInteger(args.minutes_before) || args.minutes_before < 0) {
          fail("set_reminder: args.minutes_before must be a non-negative integer");
        }
        if (typeof args.enabled !== "boolean") fail("set_reminder: args.enabled must be a boolean");
        // DC-22 C.1: optional time of day for a whole-day reminder ("HH:MM"); absent/null = none.
        if (args.at_time !== undefined && args.at_time !== null && typeof args.at_time !== "string") {
          fail("set_reminder: args.at_time must be a string or null");
        }
        core.setReminder(args.event_id as string, {
          minutesBefore: args.minutes_before as number,
          enabled: args.enabled as boolean,
          atTime: (args.at_time as string | null | undefined) ?? null,
        });
        return { set: true };
      }
      case "clear_reminder": {
        if (typeof args.event_id !== "string") fail("clear_reminder: args.event_id required");
        core.clearReminder(args.event_id as string);
        return { cleared: true };
      }
      // --- DC-12 §2.1/§3: series write paths. The rule is its own conflict
      // entity (series_id, "recurrence_rule"); occurrence overrides are
      // keyed (series_id, recurrence_id) with per-field DC-03 entities
      // "overrides.<rid>.<field>" (§2.2). Deterministic ok:false on any
      // validation failure; a rejected request never mutates state.
      case "update_series_rule": {
        if (
          typeof args.series_id !== "string" ||
          args.series_id.length === 0
        ) {
          fail("update_series_rule: args.series_id must be a non-empty string");
        }
        if (typeof args.rule !== "string") {
          fail("update_series_rule: args.rule must be a string (RFC 5545 RRULE)");
        }
        return core.updateSeriesRule(args.series_id, args.rule);
      }
      case "make_series": {
        if (typeof args.event_id !== "string" || args.event_id.length === 0) fail("make_series: args.event_id must be a non-empty string");
        if (typeof args.rule !== "string") fail("make_series: args.rule must be a string (RFC 5545 RRULE)");
        return core.makeSeries(args.event_id, args.rule);
      }
      case "update_occurrence": {
        if (
          typeof args.series_id !== "string" ||
          args.series_id.length === 0
        ) {
          fail("update_occurrence: args.series_id must be a non-empty string");
        }
        const rid = validateRecurrenceId(args.recurrence_id, "update_occurrence");
        const rawPatch = args.patch;
        if (rawPatch === null || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
          fail("update_occurrence: args.patch must be an object");
        }
        const patch = rawPatch as Record<string, unknown>;
        const unknown = Object.keys(patch).filter(
          (k) => !(OVERRIDE_FIELDS as readonly string[]).includes(k),
        );
        if (unknown.length > 0) {
          fail(
            `update_occurrence: unknown patch field(s): ${unknown.join(", ")} — ` +
              `allowed: ${OVERRIDE_FIELDS.join(", ")}`,
          );
        }
        if (Object.keys(patch).length === 0) {
          fail("update_occurrence: args.patch must set at least one field");
        }
        const clean: OverridePatch = {};
        if (patch.cancelled !== undefined) {
          if (typeof patch.cancelled !== "boolean") {
            fail("update_occurrence: patch.cancelled must be a boolean");
          }
          clean.cancelled = patch.cancelled;
        }
        for (const k of ["title", "start_wall", "end_wall", "tz_id"] as const) {
          const v = patch[k];
          if (v === undefined) continue;
          if (typeof v !== "string" || v.trim().length === 0) {
            fail(`update_occurrence: patch.${k} must be a non-empty string`);
          }
          clean[k] = v;
        }
        return core.updateOccurrence(args.series_id, rid, clean);
      }
      // --- Pkg5 (QA M-2): read-only Conflicts surface (DC-14 §3.1/§3.2/§5).
      // Delegates to ConflictsViewModel so response shapes are the exact
      // ConflictListItem / ConflictDetailView the frontend bridge consumes.
      // Deliberately READ-ONLY: resolve/skip are DC-14 §4.3 explicit user
      // actions and are NOT exposed over RPC in this package (the shell
      // bridge injection per frontend/conflicts.ts TODO(backend) is the
      // separate write-path work item).
      case "list_conflicts": {
        const vm = new ConflictsViewModel(core.db, core.selfDeviceId, core);
        const filter: { entity_id?: string } = {};
        if (
          args.entity_id !== undefined &&
          (typeof args.entity_id !== "string" || args.entity_id.length === 0)
        ) {
          fail("list_conflicts: args.entity_id must be a non-empty string");
        }
        if (typeof args.entity_id === "string" && args.entity_id.length > 0) {
          filter.entity_id = args.entity_id;
        }
        return {
          total_unresolved: vm.totalUnresolved(),
          conflicts: vm.listUnresolved(filter),
        };
      }
      case "conflict_detail": {
        if (
          typeof args.conflict_id !== "string" ||
          args.conflict_id.length === 0
        ) {
          fail("conflict_detail: args.conflict_id must be a non-empty string");
        }
        const vm = new ConflictsViewModel(core.db, core.selfDeviceId, core);
        return vm.getDetail(args.conflict_id);
      }
      // --- DC-14 §4.3 write path: resolve / skip over RPC. Both delegate to
      // ConflictsViewModel commands so the write transaction (winning-value
      // change record + status flip, §6.1) and the TR-2 skip no-op live in
      // exactly one place (the application layer).
      case "resolve_conflict": {
        if (
          typeof args.conflict_id !== "string" ||
          args.conflict_id.length === 0
        ) {
          fail("resolve_conflict: args.conflict_id must be a non-empty string");
        }
        const raw = args.option as Record<string, unknown> | undefined;
        if (raw === null || typeof raw !== "object") {
          fail("resolve_conflict: args.option must be an object");
        }
        let option: ResolutionOption;
        switch (raw.kind) {
          case "keep_mine":
            option = { kind: "keep_mine" };
            break;
          case "keep_theirs":
            if (
              raw.change_id !== undefined &&
              (typeof raw.change_id !== "string" || raw.change_id.length === 0)
            ) {
              fail(
                "resolve_conflict: args.option.change_id must be a non-empty string",
              );
            }
            option =
              raw.change_id === undefined
                ? { kind: "keep_theirs" }
                : { kind: "keep_theirs", change_id: raw.change_id };
            break;
          case "keep_both":
          case "resolved_custom": // frontend alias for resolved_custom value
            if (!("value" in raw)) {
              fail("resolve_conflict: args.option.value is required");
            }
            option = { kind: "keep_both", value: raw.value };
            break;
          default:
            fail(
              'resolve_conflict: args.option.kind must be "keep_mine" | "keep_theirs" | "resolved_custom"',
            );
        }
        const vm = new ConflictsViewModel(core.db, core.selfDeviceId, core);
        try {
          return vm.resolve(args.conflict_id, option);
        } catch (e) {
          // A change the user did not type (design 1.1): stored text from before the limits can break one now.
          if (e instanceof RecordLimitError) {
            const row = core.db.prepare("SELECT title FROM events WHERE event_id = ?").get(e.entityId) as { title: string } | undefined;
            const t = (row?.title ?? e.entityId).slice(0, 60);
            throw new Error(e.untyped(t));
          }
          throw e;
        }
      }
      case "skip_conflict": {
        if (
          typeof args.conflict_id !== "string" ||
          args.conflict_id.length === 0
        ) {
          fail("skip_conflict: args.conflict_id must be a non-empty string");
        }
        const vm = new ConflictsViewModel(core.db, core.selfDeviceId, core);
        vm.skip(args.conflict_id); // TR-2: intentional no-op, zero writes
        return null;
      }
      default:
        throw new Error(`unknown op: ${op}`);
    }
  };
}

/** Sync-specific dispatcher ops (kept separate for testability). */

/**
 * Pkg4 (BND-08): bound on the sync_now connect + Noise handshake phase.
 * Default 15s, matching SYNC_IDLE_TIMEOUT_MS (sync_engine.ts). Env override
 * exists for ops and tests (e.g. TIDE_SYNC_CONNECT_TIMEOUT_MS=500).
 */
export const SYNC_CONNECT_TIMEOUT_MS = (() => {
  const raw = process.env.TIDE_SYNC_CONNECT_TIMEOUT_MS;
  const n = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 15_000;
})();

/**
 * Pkg4: race `p` against a rejection timer. On timeout the underlying
 * promise gets a no-op catch so a late rejection (EHOSTUNREACH, handshake
 * failure of the still-in-flight connect) can never surface as an
 * unhandledRejection after sync_now has already returned.
 */
export function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return (async () => {
    try {
      return await Promise.race([p, guard]);
    } finally {
      clearTimeout(timer);
      void p.catch(() => {});
    }
  })();
}

function candidatesForPeer(
  cache: EndpointCache,
  p: {
    device_id: string;
    last_endpoint_host: string | null;
    last_endpoint_port: number | null;
    last_endpoint_seen: number | null;
  },
): Candidate[] {
  return resolveCandidates(
    cache,
    {
      deviceIds: () => [p.device_id],
      lastKnown: () =>
        p.last_endpoint_host != null &&
        p.last_endpoint_port != null &&
        p.last_endpoint_seen != null
          ? { host: p.last_endpoint_host, port: p.last_endpoint_port, seen: p.last_endpoint_seen }
          : null,
    },
    p.device_id,
  );
}

export type DialOutcome =
  | "synced"
  | "connect_failed"
  | "connect_timeout"
  | "identity_mismatch"
  | "session_failed";

export interface DialAttempt extends Candidate {
  outcome: DialOutcome;
  /** Why a session failed after connecting (engine error text), when known. */
  detail?: string;
  /** TD-120: what that session recorded of itself (its own result), when it got that far. */
  record?: LastSync;
}

export class NoCandidateSyncedError extends Error {
  constructor(
    readonly attempts: DialAttempt[],
  ) {
    super(
      attempts.length === 0
        ? "no address to dial for this device"
        : `no address synced: ` +
            attempts
              .map((a) => `${a.host}:${a.port} ${a.outcome}${a.detail ? ` (${a.detail})` : ""}`)
              .join(", "),
    );
    this.name = "NoCandidateSyncedError";
  }
}

/** State shared by the sessions of ONE dial attempt (DC-05 B.1b). */
export interface DialAttemptState {
  /** A refusal was already added to the count by this attempt. */
  refusalCounted: boolean;
  /** Some session of this attempt failed after the handshake without a refusal. */
  otherFailure: boolean;
  /** What the first refused session recorded of itself (kept visible, see dialCandidates). */
  refusalRecord?: LastSync;
}

/** DC-05 B.1b (owner decision 2026-11-23): dial attempts in a row that must end in a refusal before the warning shows. */
export const REFUSED_STREAK_TO_WARN = 2;

/**
 * TD-111: ONE attempt over all candidates of a device, in the given order.
 * Each address gets connect (bounded by SYNC_CONNECT_TIMEOUT_MS) + the
 * attributed engine session (DC-21 D3 identity check against deviceId; D6
 * stores the address only after success). One failing address never ends the
 * attempt; it rejects only when none synced. Worst case is
 * candidates x SYNC_CONNECT_TIMEOUT_MS (an address that refuses costs ~0).
 */
export async function dialCandidates(
  sync: SyncManager,
  deviceId: string,
  candidates: readonly Candidate[],
): Promise<{
  endpoint: Candidate;
  attempts: DialAttempt[];
  session: Awaited<ReturnType<SyncManager["runEngineSession"]>>;
}> {
  // A2 (design 2.2, n1): a paused device makes NO outgoing connection attempt, whatever the trigger.
  if (sync.isPaused()) throw new Error(SYNC_PAUSED_TEXT);
  const attempts: DialAttempt[] = [];
  // DC-05 B.1b: one count step per attempt, however many addresses refuse.
  const attempt: DialAttemptState = { refusalCounted: false, otherFailure: false };
  let reachedPeer = false;
  for (const { host, port } of candidates) {
    const timeoutMsg =
      `sync connect timed out waiting for peer ${host}:${port} ` +
      `(no TCP connect / Noise handshake within ${SYNC_CONNECT_TIMEOUT_MS}ms)`;
    let raw: Awaited<ReturnType<typeof connectSync>>;
    const abandon = new AbortController();
    try {
      raw = await withTimeout(
        connectSync(sync.identity.privateKey, host, port, abandon.signal),
        SYNC_CONNECT_TIMEOUT_MS,
        timeoutMsg,
      );
    } catch (err) {
      abandon.abort();
      const timedOut = err instanceof Error && err.message === timeoutMsg;
      attempts.push({
        host,
        port,
        outcome: timedOut ? "connect_timeout" : "connect_failed",
        // TD-064 port: the plain-wording reason of a failed connect/handshake
        // (generic failure or "incompatible version", DC-08 App. C.8) must
        // reach the user; TD-111's attempt list had dropped it.
        ...(!timedOut && err instanceof Error ? { detail: err.message } : {}),
      });
      continue;
    }
    try {
      const session = await sync.runEngineSession(
        { ...raw, dialEndpoint: { host, port } },
        deviceId,
        false,
        attempt,
      );
      attempts.push({ host, port, outcome: "synced" });
      return { endpoint: { host, port }, attempts, session };
    } catch (err) {
      // Identity mismatch and our own gate refusing the key happen before any
      // sync message: the peer was not reached (B.1b). Anything else after the
      // handshake reached it.
      if (!(err instanceof IdentityMismatchError) && !(err instanceof SyncRefusedError)) reachedPeer = true;
      attempts.push({
        host,
        port,
        outcome:
          err instanceof IdentityMismatchError ? "identity_mismatch" : "session_failed",
        ...(err instanceof Error && !(err instanceof IdentityMismatchError)
          ? { detail: err.message }
          : {}),
        ...(typeof err === "object" && err !== null && ownSessionRecord.has(err)
          ? { record: ownSessionRecord.get(err)! }
          : {}),
      });
    }
  }
  // No address reached the peer (offline, unreachable, identity mismatch, our
  // own gate refusing): the streak ends (DC-05 B.1b).
  if (!reachedPeer) sync.noteDialUnreachable(deviceId);
  else if (attempt.refusalCounted) {
    // A refusal in the attempt stays visible: a later session of the same attempt
    // (another address) must not hide it in the device line (DC-05 B.1b).
    if (attempt.refusalRecord !== undefined) sync.storeLastSync(deviceId, attempt.refusalRecord);
  } else if (attempt.otherFailure) sync.noteDialUnreachable(deviceId); // streak ends: no refusal in this attempt
  throw new NoCandidateSyncedError(attempts);
}

export function makeSyncDispatcher(
  sync: SyncManager,
  core: EventCore,
  endpoints: {
    // Live mDNS endpoint cache (DC-21 D2, sidecar-local); may be empty when
    // mdns browse is disabled — the last-known fallback still applies.
    endpointCache: EndpointCache;
    /** One session per peer: manual Sync now waits for an automatic one (DC-13 §4.1). Absent in tests that build no runtime. */
    exclusive?: <T>(deviceId: string, fn: () => Promise<T>) => Promise<T>;
  },
): Dispatcher {
  // DC-21 §4.3/D7 + TD-111: each TRUSTED peer's dial candidates (last
  // working address, then the live mDNS answer). Revoked peers never appear.
  const trustedEndpoints = (): Array<{
    device_id: string;
    candidates: Candidate[];
  }> => {
    const peers = listTrustedPeers(core.db);
    return peers.map((p) => ({
      device_id: p.device_id,
      candidates: candidatesForPeer(endpoints.endpointCache, p),
    }));
  };
  return (op, args) => {
    switch (op) {
      // TD-104: which commit this backend was built from (About screen).
      case "build_info":
        return getBuildInfo();
      case "device_info": {
        const peers = listTrustedPeers(core.db);
        return {
          device_id: sync.identity.deviceId,
          // DC-21 §3.4: identity the shell needs to REGISTER this device on
          // mDNS (instance_name must match the §3.3 prefilter the peer's
          // browse cache applies; txt carries only pv [+ dn when opted in],
          // DC-11 §2.3).
          instance_name: buildInstanceName(sync.identity.deviceId),
          txt: buildTxtRecord({}),
          // DC-28 §4.9: { device_id, label, nickname, announced_name,
          // short_id } per peer; label per §4.7, disambiguated in this list.
          paired_peers: deviceNameViews(peers, sync.identity.deviceId).map((v, i) => ({
            ...v,
            paired_at: peers[i]!.paired_at * 1000,
          })),
          // DC-21 §3.4/D4: the shell registers mDNS on this port (and
          // re-registers goodbye-first on change).
          listening_port: sync.ensureListener(),
          // Batch B (design 2.2.7): how many other devices this device keeps in its own changes; the shell shows a plain
          // line above 500 (it appears only after a forged-name flood).
          device_clock_keys: (core.db.prepare("SELECT COUNT(*) AS n FROM device_clock").get() as { n: number }).n,
          // A2 (design 2.6): the restore warning, the identity mismatch, and whether editing is off.
          ...sync.restoreStatus(),
        };
      }
      // DC-21 §4.3/D7 (bug #1b fix, owner decision B): the shell's manual
      // "Sync now" resolves each paired peer's endpoint through the SAME
      // priority chain the scheduler uses (live mDNS cache first, then
      // last-known from the peers table). No localhost fallback exists at
      // this layer — an unresolvable peer is reported, never guessed.
      case "sync_endpoints": {
        return { endpoints: trustedEndpoints() };
      }
      case "pairing_offer": {
        // NOTE: synchronous snapshot of an async ceremony — the offer object
        // keeps working after return; its state is read with pairing_offer_status.
        // The offer is TRACKED on the SyncManager: a newer offer supersedes
        // it, cancel_pairing_offer closes it, and stdin-EOF shutdown closes
        // it — an uncancelled offer would be a live pairing listener that
        // survives the GUI (security surface, not just a resource leak).
        const offerPromise = createPairingOffer({
          identity: sync.identity,
          port: typeof args.port === "number" ? args.port : undefined,
          // DC-28 P3: only the SAVED own name is sent (saving = consent);
          // a caller-supplied args.name is ignored, and the 12-character id
          // placeholder default is gone (no name set -> no "name" key).
          name: sync.ownDeviceName ?? undefined,
          store: sqlPeerStore(core.db),
        });
        void offerPromise
          .then((o) => {
            // Tracked WITHOUT the code text (DC-05 Appendix B.2).
            const handle = { result: o.result, cancel: o.cancel, status: o.status };
            o.result.then((r) => sync.noteCeremonyCompleted(r.peerDeviceId), () => {});
            sync.trackPairingOffer(handle);
            // Self-untrack when the ceremony completes either way (paired,
            // errored, or cancelled): nothing left to cancel afterwards.
            o.result.catch(() => {}).finally(() => {
              if (sync.hasPendingOffer(handle)) sync.untrackPairingOffer(handle);
            });
          })
          .catch(() => {});
        return offerPromise.then((o) => ({ qr_text: o.qrText }));
      }
      case "pairing_offer_status": {
        // DC-05 Appendix B.6 (P7/P8): read-only; lets the displayer's UI
        // replace an ended code with the single "no longer valid" text.
        // Values: none | open | pairing | paired | ended | refused | cancelled.
        return { status: sync.pairingOfferStatus() };
      }
      case "cancel_pairing_offer": {
        // Explicit user cancellation of the pending offer (Devices dialog).
        // Idempotent: no pending offer is a successful no-op.
        sync.cancelPendingOffer("user cancel");
        return { cancelled: true };
      }
      case "pairing_accept": {
        // A2 (design 1.2, n1): accepting a code dials the other device; a paused device makes no outgoing connection.
        if (sync.isPaused()) throw new Error(PAIRING_PAUSED_TEXT);
        if (typeof args.qr_text !== "string")
          throw new Error("qr_text required");
        // Errors: the DC-27 refusal text, or the single DC-05 P13 text for
        // every refused code (classified in acceptPairingPayload).
        return acceptPairingPayload({
          identity: sync.identity,
          qrText: args.qr_text,
          name: sync.ownDeviceName ?? undefined, // DC-28 P3 (see pairing_offer)
          store: sqlPeerStore(core.db),
        }).then((r) => {
          sync.noteCeremonyCompleted(r.peerDeviceId);
          return r;
        }).then((r) => ({
          peer_device_id: r.peerDeviceId,
          safety_number: r.safetyNumber,
        }));
      }
      case "sync_now": {
        if (typeof args.device_id !== "string" || args.device_id.length === 0) {
          throw new Error("device_id required");
        }
        const deviceId = args.device_id;
        const peer = listTrustedPeers(core.db).find((p) => p.device_id === deviceId);
        if (peer === undefined) throw new Error("device is not a trusted paired peer");
        // TD-111: ONE attempt over every candidate (last working address,
        // then the live answer), D3 identity check + store-after-success on
        // the same path the automatic sync uses. The connect + handshake
        // phase of each address is bounded by SYNC_CONNECT_TIMEOUT_MS (Pkg4
        // BND-08); once connected, mid-session failures are bounded by the
        // engine's per-message idle timeout, not a whole-session deadline.
        const dialOnce = (): ReturnType<typeof dialCandidates> =>
          dialCandidates(sync, deviceId, candidatesForPeer(endpoints.endpointCache, peer));
        return (endpoints.exclusive ? endpoints.exclusive(deviceId, dialOnce) : dialOnce()).then(
          (r) => ({
            device_id: deviceId,
            endpoint: r.endpoint,
            attempts: r.attempts.map(({ record: _r, ...a }) => a),
            session: r.session,
            outcome: r.session.outcome,
          }),
          (err: unknown) => {
            // The window gets one plain sentence; the technical text stays in the log.
            console.error(
              `[tide] sync with ${shortDeviceId(deviceId)} failed: ${(err instanceof Error ? err.message : String(err))
                .replace(/[\u0000-\u001f\u007f]/g, " ")
                .slice(0, 400)}`,
            );
            // TD-120: a session that failed AFTER its pull was decided passes its own result back
            // (complete / incomplete); Sync now returns that, like the device line shows it.
            if (err instanceof NoCandidateSyncedError) {
              // The NEWEST attempt that recorded anything decides, as the device line does: if that record
              // is a failure, fall through to the plain sentence (never "complete" from an older address).
              const own = [...err.attempts].reverse().find((a) => a.record !== undefined);
              if (own !== undefined && own.record!.pull.state !== "failed") {
                return {
                  device_id: deviceId,
                  endpoint: { host: own.host, port: own.port },
                  attempts: err.attempts.map(({ record: _r, ...a }) => a),
                  outcome: own.record!.pull,
                };
              }
            }
            throw new Error(sync.plainFailure(err, deviceId));
          },
        );
      }
      // TD-001 §2 Option A "Sync Errors": read-only quarantine listing for
      // the UI badge + dialog. No retry/delete surface exists by design.
      case "list_quarantine": {
        const limit =
          typeof args.limit === "number" && args.limit > 0
            ? Math.floor(args.limit)
            : undefined;
        return {
          rows: listQuarantine(core.db, { limit }),
          total: countQuarantined(core.db),
        };
      }
      // TD-005: active/resolved/total counts for the Sync-Errors badge
      // (badge counts ACTIVE only; resolved rows are archived diagnostics).
      case "quarantine_stats": {
        return listQuarantineStats(core.db);
      }
      // TD-005 remainder: per-item Retry — runs the single record through
      // the SAME revalidation apply path used at restart. Idempotent; safe
      // against concurrent restart (both paths are transactional and
      // dedupe on the changes UNIQUE key). Prune afterwards so the
      // resolved-row retention cap holds after each new resolution.
      case "retry_quarantine": {
        if (
          typeof args.quarantine_id !== "number" ||
          !Number.isInteger(args.quarantine_id)
        ) {
          throw new Error("quarantine_id required");
        }
        const result = retryQuarantineRecord(
          core.db,
          args.quarantine_id,
          makeEntityMutator(),
        );
        pruneResolvedQuarantine(core.db);
        return result;
      }
      // TD-005 remainder: per-item Delete (give up on record). Requires the
      // explicit confirm flag (defense-in-depth behind the UI's two-step
      // confirmation, DC-15 §3.5). Retains the row with
      // resolved_reason='user_deleted' and guarantees the skipped_seqs
      // entry exists so the stream stays unblocked.
      case "delete_quarantine": {
        if (
          typeof args.quarantine_id !== "number" ||
          !Number.isInteger(args.quarantine_id)
        ) {
          throw new Error("quarantine_id required");
        }
        const result = deleteQuarantineByUser(core.db, args.quarantine_id, {
          confirm: args.confirm === true,
        });
        pruneResolvedQuarantine(core.db);
        return result;
      }
      // Dismiss a duplicate-content warning: hides the warning row only.
      // Never skips a change (no skipped_seqs row, no change state touched).
      case "dismiss_quarantine_warning": {
        if (
          typeof args.quarantine_id !== "number" ||
          !Number.isInteger(args.quarantine_id)
        ) {
          throw new Error("quarantine_id required");
        }
        const result = dismissQuarantineWarning(core.db, args.quarantine_id);
        pruneResolvedQuarantine(core.db);
        return result;
      }
      // --- TD-006 / DC-16 §4: peer misbehavior visibility + recovery ------
      // Read-only per-peer state (Sync-Errors badge section + Paired Devices).
      case "peer_state": {
        return { peers: sync.peerStateSnapshot() };
      }
      // O4 Paired Devices list: identity id, display name, paired-since,
      // last-seen (null: not tracked), Tier-1 + Tier-2 state per device.
      case "list_paired_devices": {
        return {
          self_device_id: sync.identity.deviceId,
          devices: sync.peerStateSnapshot(true),
        };
      }
      // §4.2 Tier-1: "Reset peer state" — one click, no confirmation.
      case "reset_peer_state": {
        if (typeof args.device_id !== "string" || args.device_id.length === 0) {
          throw new Error("device_id required");
        }
        sync.resetPeerState(args.device_id);
        return { ok: true };
      }
      // §4.2 Tier-2: "Unblock" — two-step confirmation lives in the UI;
      // this executes the cleared action and returns to Level 0.
      case "unblock_peer": {
        if (typeof args.device_id !== "string" || args.device_id.length === 0) {
          throw new Error("device_id required");
        }
        return { ok: true, cleared: sync.unblockPeer(args.device_id) };
      }
      // DC-27 §4.2/§4.3: Unpair. The sidecar refuses without confirm:true
      // (P2) — the UI's two-step confirmation is not the only guard.
      case "unpair_device": {
        return sync.unpairDevice(args.device_id, args.confirm);
      }
      // A2 (design 1.5): the open "same device starting fresh?" questions and their answers.
      case "list_same_device_questions": {
        return { questions: sync.sameDeviceQuestions() };
      }
      case "answer_same_device_question": {
        return sync.answerSameDevice(args.old_device_id, args.new_device_id, args.answer);
      }
      // A2 (design 2.3): the identity switch. The reply leaves first; the exit follows it (see main()).
      case "start_fresh": {
        return sync.startFresh(args.confirmed);
      }
      // DC-27 §4.11 / P8: Removed devices.
      case "list_removed_devices": {
        return { removed: sync.removedDevices() };
      }
      // DC-28 §4.2/P9: the shell pushes the saved own name (at start and on
      // every save) and persists the normalized value this returns. Not in
      // the shell's sync_op allow-list: only the shell's own set/get device
      // name commands call it.
      case "set_device_name": {
        return { device_name: sync.setOwnName(args.name) };
      }
      // DC-28 §4.4/P1: local nickname for a paired device ("" clears).
      case "set_peer_nickname": {
        return sync.setPeerNickname(args.device_id, args.nickname);
      }
      default:
        throw new Error(`unknown op: ${op}`);
    }
  };
}

export async function handleLine(
  dispatcher: Dispatcher,
  line: string,
): Promise<string> {
  let response: Json;
  try {
    const req = JSON.parse(line) as {
      id?: unknown;
      op?: string;
      args?: Json;
      notification?: string;
    };
    // DC-21 §3.2(a): one-way notifications from Rust (no usable id, no
    // reply). Rust sends "id": null for notifications; anything null/absent
    // that carries a "notification" field is treated as one-way (pkg10 F2).
    // Currently only mdns_event; unknown notifications are logged and
    // dropped (fail-open, §6.1 Tier-1).
    if (req.id == null && typeof req.notification === "string") {
      if (req.notification === "mdns_event") {
        // The mdns dispatcher is registered by main() as a notification sink;
        // route through the dispatcher with a synthetic op name.
        void dispatcher("mdns_event", req.args ?? {});
      }
      return ""; // no reply line for notifications
    }
    if (typeof req.op !== "string") throw new Error("missing op");
    try {
      // Await async op results BEFORE building the envelope: JSON.stringify
      // serializes a raw Promise as {}, which silently dropped results for
      // async ops (pairing_offer, pairing_accept, sync_now, ...). await also
      // propagates rejections into the catch below → ok:false.
      response = {
        id: req.id ?? null,
        ok: true,
        result: await Promise.resolve(dispatcher(req.op, req.args ?? {})),
      };
    } catch (e) {
      response = {
        id: req.id ?? null,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  } catch (e) {
    response = {
      id: null,
      ok: false,
      error: `bad request line: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return JSON.stringify(response);
}

/**
 * A2 (design 2.7): identity binding in the database, the high-water file and the write hooks. Lives in the service
 * start-up ONLY, never in EventCore, so every test and tool that builds an EventCore with an arbitrary key is
 * unaffected (N-M2).
 */
export function startupRestoreChecks(
  db: EventCore["db"],
  identity: DeviceIdentity,
  restore: RestoreState,
  retry: { tries?: number; waitMs?: number } = {},
): void {
  const guarded = <T>(file: string, fn: () => T): T => retryStartupWrite(file, fn, retry.tries, retry.waitMs);
  const ownMax = (): number =>
    (db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?").get(identity.deviceId) as { m: number }).m;
  // (a) identity binding
  const row = db.prepare("SELECT device_id FROM identity WHERE singleton = 1").get() as { device_id: string } | undefined;
  if (row === undefined) {
    // Fresh install, after Start fresh, or an existing install on its first start of this build: trust on first use.
    db.prepare("INSERT INTO identity (singleton, device_id, public_key) VALUES (1, ?, ?)").run(
      identity.deviceId,
      Buffer.from(identity.publicKey),
    );
  } else if (row.device_id !== identity.deviceId) {
    if (listTrustedPeers(db).length === 0) {
      // Nothing is paired that could be hurt: re-bind loudly and go on (the old own rows stay as foreign history).
      db.prepare("UPDATE identity SET device_id = ?, public_key = ? WHERE singleton = 1").run(
        identity.deviceId,
        Buffer.from(identity.publicKey),
      );
      restore.identityRebound = true;
      guarded(SENT_MARK_FILE, () => restore.writeSentMark(0));
      console.error("[tide] identity file was missing: a new identity was created and the calendar was kept");
    } else {
      restore.mismatch = { database_device_id: row.device_id, key_device_id: identity.deviceId };
      console.error("[tide] this calendar data belongs to a different device identity than the key found; sync is off");
    }
  }
  // (b) the high-water file: a start-up check (no peer needed) and the keeper of the highest own number
  if (restore.mismatch === null) {
    const own = ownMax();
    const mark = restore.readSentMark();
    if (mark > own) {
      if (guarded(MARKER_FILE, () => restore.raise({ peerId: null, peerClaim: mark, ownMax: own, source: "startup", at: Date.now() }))) {
        console.error(`[tide] restore suspected at start: the high-water number ${mark} is ahead of the database (${own}); sync paused`);
      }
    } else if (!restore.sentMarkExists() || mark < own) {
      guarded(SENT_MARK_FILE, () => restore.writeSentMark(own));
    }
    restore.flushSentMark();
    restore.highWater = Math.max(mark, own);
  }
  setLocalWriteHooks(db, {
    editRefusal: () => (restore.paused() ? EDITING_OFF_TEXT : null),
    seqFloor: () => restore.highWater,
    afterCommit: (seq, committed) => {
      if (!committed) {
        restore.highWaterDirty = true; // settled after the outer transaction ended (settleHighWater)
        return;
      }
      restore.highWater = Math.max(restore.highWater, seq);
      restore.writeSentMark(restore.highWater);
    },
  });
}

/** Answer to every request that arrives after the Start fresh reply (the window shows it as an error line). */
export const PAIRING_PAUSED_TEXT = "Pairing is not available while syncing is paused on this device. Start fresh first.";
export const RESTARTING_TEXT = "Tide is restarting with a new identity. Please wait a moment.";

/**
 * A2 (design 2.3, step 1): once Start fresh has answered, NO new work may reach the database: every later request
 * is refused with RESTARTING_TEXT (notifications are dropped), so nothing can hit the database while it closes.
 * Only a repeated start_fresh passes (it refuses itself).
 */
export function makeSwitchGate(restore: Pick<RestoreState, "switching">, inner: Dispatcher): Dispatcher {
  return (op, args) => {
    if (!restore.switching || op === "start_fresh") return inner(op, args);
    if (op === "mdns_event" || op === "mdns_snapshot") return { applied: false };
    throw new Error(RESTARTING_TEXT);
  };
}

/**
 * A2 (design 2.3, step 4): the controlled exit. New work is already refused (the gate and the editing guard);
 * wait until the sessions that were reset have finished their own bookkeeping writes, close the database cleanly
 * (this also removes the -wal/-shm files), and only then exit. The wait is a liveness bound, not a pause: reset
 * sessions end within a few event-loop turns; after `maxTurns` we close anyway and say so.
 */
export async function finishSwitchExit(
  sync: Pick<SyncManager, "liveSessionTotal">,
  db: { close(): void },
  code: number,
  exit: (code: number) => void,
  maxTurns = 5000,
): Promise<void> {
  // One turn first: requests that arrived with the start_fresh line are answered (refused) before we leave.
  await new Promise<void>((r) => setImmediate(r));
  for (let i = 0; sync.liveSessionTotal() > 0; i++) {
    if (i >= maxTurns) {
      console.error("[tide] start fresh: sessions did not end in time; closing the database anyway");
      break;
    }
    await new Promise<void>((r) => setImmediate(r));
  }
  try {
    db.close();
  } catch (e) {
    console.error("[tide] start fresh: database close failed:", e instanceof Error ? e.message : String(e));
  }
  exit(code);
}

function main(): void {
  // Test seam (SEAMS S-4): shift this process's own clock by a whole number of milliseconds, once, before
  // anything reads it (the reminder runtime receives `now: Date.now` afterwards). Unset or invalid: no change.
  const clockOffsetRaw = process.env.TIDE_TEST_CLOCK_OFFSET_MS;
  if (clockOffsetRaw !== undefined && /^-?\d+$/.test(clockOffsetRaw.trim())) {
    const offsetMs = Number(clockOffsetRaw.trim());
    const realDateNow = Date.now.bind(Date);
    Date.now = (): number => realDateNow() + offsetMs;
    console.error("[tide] test clock offset active");
  }
  // Batch B (SEAMS.md B-L): harness-only limit overrides. A release build has no such module: the limits are constants.
  if (typeof __TIDE_DEBUG_SEAMS__ !== "undefined" && __TIDE_DEBUG_SEAMS__ === true) applyLimitOverrides(process.env);
  const dbPath = process.env.TIDE_DB_PATH;
  if (!dbPath) {
    console.error("tide-sidecar: TIDE_DB_PATH is required");
    process.exit(2);
  }
  // F1 fix (identity split): construct EventCore WITH the persisted Ed25519
  // deviceId so domain records, the sync engine, and the pairing identity all
  // share ONE producer id. The marker-file fallback in EventCore is never
  // reached here — a single installation can no longer split identities.
  const dataDir = process.env.TIDE_DATA_DIR ?? dbPath.replace(/[/\\][^/\\]+$/, "") ?? ".";
  const switchPaths: SwitchPaths = { dbPath, dataDir };
  // A2 (design 2.3): finish a pending identity switch BEFORE the key is loaded and before the database opens.
  let switched = false;
  try {
    switched = rollForward(switchPaths);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[tide] cannot start: ${msg}`);
    process.exit(exitCodeFor(e));
  }
  let syncIdentity: ReturnType<typeof loadOrCreateIdentity>;
  try {
    syncIdentity = loadOrCreateIdentity(dataDir);
  } catch (e) {
    // The key file is there but unusable: never replaced, the shell says what to do (exit 79, no restart loop).
    // Any other error (a brief lock, a failed first write) exits 1 so the shell restarts as before; 76 would say
    // "start fresh failed" to someone who never started fresh.
    console.error(`[tide] cannot start: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof KeyUnreadableError ? EXIT_KEY_UNREADABLE : 1);
  }
  console.error(`[tide] build ${getBuildInfo().label}`);
  const core = new EventCore(dbPath, syncIdentity.deviceId, { silentDefaultCalendar: switched });
  const restore = new RestoreState(dataDir);
  try {
    startupRestoreChecks(core.db, syncIdentity, restore);
  } catch (e) {
    // A2 (design M8): a file Tide must write at start-up stayed locked: loud, plain, and not a crash loop.
    console.error(`[tide] cannot start: ${e instanceof StartupFilesError ? e.message : e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof StartupFilesError ? EXIT_FILES_LOCKED : 1);
  }
  // design-A1 6.9: start-up order is schema (done by the open above) -> conflict back-fill and separation reconcile ->
  // reminder replay -> sync. The replay skips a reminder with an open conflict, so the records must exist first, and
  // the first session must not apply changes against missing records.
  try {
    const bf = backfillConflictState(core.db, makeEntityMutator());
    if (bf.separated.length > 0) {
      console.error(
        `[tide] start-up: ${bf.separated.length} date(s) you changed separately are now their own appointment(s) (separate appointments created)`,
      );
    }
  } catch (err) {
    // 6.9: the first session must not apply changes against missing records. Fail loudly (same path as a missing
    // TIDE_DB_PATH): the supervisor restarts the backend and tells the user if it keeps stopping.
    console.error("[tide] conflict back-fill failed, not starting:", err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  markStillInvalidQuarantine(core.db);
  runStartupAudit(core.db, syncIdentity.deviceId); // batch B: log only (design 2.2.9)
  // DC-22 / TD-073: rebuild reminder rows from reminder changes already in
  // history (idempotent; every start, before the first alarm check).
  try {
    const rr = replayReminderHistory(core.db);
    if (rr.applied > 0 || rr.unresolved > 0) {
      console.error(
        `[tide] reminder replay: examined=${rr.examined} applied=${rr.applied} unresolved=${rr.unresolved}`,
      );
    }
  } catch (err) {
    console.error("[tide] reminder replay failed:", err instanceof Error ? err.message : String(err));
  }
  const sync = new SyncManager(core, syncIdentity);
  sync.restore = restore;
  sync.switchPaths = switchPaths;
  sync.onRestoreWarning = () => process.stdout.write(restoreWarningNoticeLine() + "\n");
  // DC-26 §3.1/§3.2: id-less NDJSON notice on the same stdout channel as RPC
  // responses (one write per line, so lines never interleave). Count only:
  // no titles, entity ids or device ids (TR-3).
  sync.onDataChanged = (applied) => {
    refreshFires();
    process.stdout.write(dataChangedNoticeLine(applied) + "\n");
  };
  // Owner 2026-11-23: desktop notification when NEW conflicts or sync errors
  // arrive. Off switch: general.notify_attention (shell passes it as
  // TIDE_NOTIFY_ATTENTION at start; update_settings live-applies it).
  let notifyAttention = process.env.TIDE_NOTIFY_ATTENTION !== "0";
  const attention = new AttentionNotifier({
    onOpenChange: (open) => process.stdout.write(attentionNoticeLine(open) + "\n"),
    read: () => ({
      conflicts: new ConflictsViewModel(core.db, core.selfDeviceId, core).totalUnresolved(),
      syncErrors: listQuarantineStats(core.db).active,
    }),
    deliver: (summary, body) =>
      deliverMessage(summary, body, (ok) => {
        // Counts only in the log; never calendar content.
        console.error(`[tide] attention notice ${ok ? "shown" : "NOT shown (no notification service)"}`);
      }),
    now: () => Date.now(),
    enabled: () => notifyAttention,
  });
  attention.prime();
  sync.onSessionEnded = (stats) => {
    if (stats.receivedApplied > 0 || stats.receivedQuarantined > 0) attention.check();
  };
  // Review r1 M3: a rise held back by the 15-minute gap must not depend on a
  // later session applying data; re-check once a minute (two COUNT queries).
  const attentionTimer = setInterval(() => attention.check(), 60_000);
  attentionTimer.unref();
  const dispatchOps = makeDispatcher(core);
  // TD-149 WP 4: the host (Android alarm) delivers reminders; the core only keeps the fire list current.
  const hostReminders = process.env.TIDE_REMINDER_DELIVERY === "host";
  const refreshFires = (): void => {
    if (!hostReminders) return;
    try {
      refreshReminderHost(core.db, dataDir, Date.now());
      process.stdout.write(remindersUpdatedNoticeLine() + "\n");
    } catch (e) {
      console.error("[tide] reminder fire list not written:", e instanceof Error ? e.message : String(e));
    }
  };
  // reminders_upcoming rewrites the file too (TD-156): the alarm follows it, as after a data change.
  const dispatch: Dispatcher = (op, args) => {
    const r = dispatchOps(op, args);
    if (op === "reminders_upcoming" && hostReminders) process.stdout.write(remindersUpdatedNoticeLine() + "\n");
    return r;
  };
  // DC-21 D2: ONE endpoint cache; declared before the sync dispatcher so the
  // sync_endpoints op (bug #1b) resolves against the same cache the
  // mdns_event/mdns_snapshot notifications feed.
  const endpointCache = new EndpointCache();
  // DC-20: the scheduler runtime handle is registered when main() wires the
  // runtime (below); update_settings live-applies S1-S3 through it.
  let schedulerHandle: ReturnType<typeof startSchedulerRuntime> | null = null;
  // Set once the scheduler exists (see runStartupSync); network_state before that cannot arrive: no request is read yet.
  let onNetworkState: ((wifi: boolean, ipv4: string | null) => void) | null = null;
  const syncDispatch = makeSyncDispatcher(sync, core, {
    endpointCache,
    exclusive: (id, fn) => (schedulerHandle ? schedulerHandle.runExclusive(id, fn) : fn()),
  });
  // DC-13 §3.1 local change: a SUCCESSFUL local write arms the debounce. Only this non-sync path is hooked;
  // remote changes arrive through sync sessions and never pass here (no ping-pong). Reads never arm.
  const afterLocalWrite = (op: string, result: unknown): unknown => {
    if (!LOCAL_WRITE_OPS.has(op)) return result;
    const arm = (): void => {
      schedulerHandle?.onLocalChange();
      refreshFires();
    };
    if (result instanceof Promise) return result.then((r) => (arm(), r));
    arm();
    return result;
  };
  // retry_quarantine applies held-back remote changes: the fire list changes, but it is no local edit to push (TD-156).
  const afterRetry = (op: string, result: unknown): unknown => {
    if (op !== "retry_quarantine") return result;
    if (result instanceof Promise) return result.then((r) => (refreshFires(), r));
    refreshFires();
    return result;
  };
  const combined: Dispatcher = (op, args) =>
    op === "update_settings"
      ? (() => {
          // DC-20 §7.1: live-apply scheduler settings (S1-S3). The Rust
          // shell has already persisted config.toml and clamped; clamp
          // again here (defence in depth) via Scheduler.updateSettings.
          if (schedulerHandle === null) {
            throw new Error("scheduler runtime not started");
          }
          // The wire keys are snake_case; Scheduler.updateSettings reads these camelCase fields (before, every
          // saved value was silently ignored: the keys never matched).
          const partial: Partial<SchedulerSettings> = {};
          const num = (k: string): number | undefined => {
            const v = (args as Record<string, unknown>)[k];
            return typeof v === "number" && Number.isFinite(v) ? v : undefined;
          };
          partial.debounceSeconds = num("sync_debounce_seconds");
          partial.sweepMinutes = num("sweep_interval_minutes");
          partial.maxConcurrentSessions = num("max_concurrent_sessions");
          schedulerHandle.updateSchedulerSettings(partial);
          const na = (args as Record<string, unknown>).notify_attention;
          if (typeof na === "boolean") notifyAttention = na;
          return { applied: true, next_start_only: "max_incremental_backlog" };
        })()
      : op.startsWith("sync_") || op === "device_info" || op === "build_info" ||
    op === "pairing_offer" || op === "pairing_accept" ||
    op === "cancel_pairing_offer" || op === "pairing_offer_status" ||
    op === "list_quarantine" || op === "quarantine_stats" ||
    op === "retry_quarantine" || op === "delete_quarantine" ||
    op === "dismiss_quarantine_warning" ||
    op === "peer_state" || op === "list_paired_devices" ||
    op === "reset_peer_state" || op === "unblock_peer" ||
    op === "unpair_device" || op === "list_removed_devices" || op === "start_fresh" ||
    op === "list_same_device_questions" || op === "answer_same_device_question" ||
    // DC-28: own name (shell-only) + local nickname
    op === "set_device_name" || op === "set_peer_nickname"
      ? afterRetry(op, syncDispatch(op, args))
      : afterLocalWrite(op, dispatch(op, args));
  // DC-21 §3.2/D2: the ONE endpoint cache (declared above with the sync
  // dispatcher). Fed by `mdns_event` pushes from Rust; seeded once at
  // startup by `mdns_snapshot`. Never persisted (§7 privacy).
  // DC-21 §3.3/D3 prefilter source: paired, trusted peer device ids.
  const pairedDeviceIds = (): string[] =>
    listTrustedPeers(core.db).map((p) => p.device_id);
  const expectedPrefixes = (): Map<string, string> => {
    const map = new Map<string, string>();
    for (const deviceId of pairedDeviceIds()) {
      map.set(instancePrefix(deviceId), deviceId);
    }
    return map;
  };
  // Review r1 M3: re-check the attention counts after the user resolves
  // something, so the baseline drops before the next sync can raise it again
  // (otherwise resolve-one-then-get-one-new reads as "unchanged").
  const ATTENTION_OPS = new Set([
    "resolve_conflict",
    "retry_quarantine",
    "delete_quarantine",
    "dismiss_quarantine_warning",
  ]);
  const withAttention: Dispatcher = (op, args) => {
    const out = combinedWithMdns(op, args);
    if (ATTENTION_OPS.has(op)) {
      void Promise.resolve(out).then(
        () => attention.check(),
        () => attention.check(),
      );
    }
    return out;
  };
  const combinedWithMdns: Dispatcher = (op, args) => {
    if (op === "mdns_event") {
      // DC-21 §3.2(a): push notification, one per browse transition.
      // Prefilter by instance prefix (D3): non-paired instances are dropped
      // here — sidecar-local, in-memory only, never logged above debug.
      const e = args as unknown as MdnsEvent;
      if (
        (e.kind !== "added" && e.kind !== "removed") ||
        typeof e.instance_name !== "string" ||
        !Array.isArray(e.hosts) ||
        !e.hosts.every((h) => typeof h === "string") ||
        typeof e.port !== "number"
      ) {
        console.error("[tide] mdns_event: malformed event ignored");
        return { applied: false };
      }
      const deviceId = matchInstanceToPeer(e.instance_name, pairedDeviceIds());
      if (deviceId === undefined) {
        // Non-paired discovery result: ignored silently (privacy §7).
        return { applied: false };
      }
      // The shell re-sends every live entry as "added" about every 25 s: only a REAL appearance (no live entry
      // before, or another port/address set) starts a session; a repeat of the same answer starts nothing.
      const before = endpointCache.getForDevice(deviceId);
      endpointCache.applyEvent(e, deviceId);
      const now = endpointCache.getForDevice(deviceId);
      const appeared =
        e.kind === "added" &&
        now !== undefined &&
        (before === undefined || before.port !== now.port || [...before.hosts].sort().join(",") !== [...now.hosts].sort().join(","));
      if (appeared) schedulerHandle?.onPeerDiscovered(deviceId);
      return { applied: true };
    }
    // TD-149 WP 4: the platform reports Wi-Fi. Without it nothing dials; the first wifi:true runs the start-up pass.
    if (op === "network_state") {
      const a = args as { wifi?: unknown; ipv4?: unknown };
      if (typeof a.wifi !== "boolean") fail("network_state: args.wifi must be a boolean");
      const ip = a.ipv4 === undefined ? null : a.ipv4;
      if (ip !== null && (typeof ip !== "string" || !isIPv4(ip))) {
        fail("network_state: args.ipv4 must be a dotted IPv4 address or null");
      }
      onNetworkState?.(a.wifi as boolean, ip as string | null);
      return {};
    }
    if (op === "mdns_snapshot") {
      // DC-21 §3.2(b): one-shot cache seed at sidecar start (§5.1/§6.3).
      // Rust returns its current browse cache; entries are prefiltered here.
      const entries = (args as { entries?: Array<Omit<MdnsEvent, "kind">> })
        .entries;
      if (!Array.isArray(entries)) {
        // §6.1: mdns unavailable/failed — explicit empty result; the sidecar
        // never guesses why (INVARIANT 12). Falls back to last-known only.
        return { applied: 0, available: false };
      }
      const applied = endpointCache.applySnapshot(entries, expectedPrefixes());
      return { applied, available: true };
    }
    return combined(op, args);
  };
  const rl = createInterface({ input: process.stdin });
  const gated: Dispatcher = makeSwitchGate(restore, (op, args) => withAttention(op, args));
  // A2 (design 2.3 step 4): set by start_fresh once the journal is on disk; the exit follows ITS reply.
  let pendingExit: number | null = null;
  const isStartFresh = (l: string): boolean => /"op"\s*:\s*"start_fresh"/.test(l);
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void handleLine(gated, trimmed).then((out) => {
      try {
        restore.settleHighWater(core.db, syncIdentity.deviceId); // before the reply: the file is current when the window sees it
      } catch (e) {
        // A safeguard file must never swallow the reply: say it loudly and go on.
        console.error("[tide] high-water file not updated:", e instanceof Error ? e.message : String(e));
      }
      const exitCode = pendingExit !== null && isStartFresh(trimmed) ? pendingExit : null;
      // DC-21 §3.2(a): notifications return "" — write nothing (an empty
      // stdout line would corrupt the request/response id correlation on
      // the Rust reader side).
      const leave = (): void => void finishSwitchExit(sync, core.db, exitCode!, (c) => process.exit(c));
      if (out !== "") process.stdout.write(out + "\n", exitCode === null ? undefined : leave);
      else if (exitCode !== null) leave();
    });
  });
  // DC-13 §5/§7 runtime: timers drive the pure Scheduler (debounced push,
  // periodic sweep). DC-21 §4.3/D7: listPeers resolves each peer's endpoint
  // by precedence — live mDNS cache entry > last-known endpoint (peers
  // table) > skip with log. D6: successful sessions write last-known via
  // runEngineSession (dialEndpoint); failed dials write nothing (§6.2).
  // DC-22 §3.1/§3.2/§8: reminder engine — pure rebuild from local DB state,
  // evaluated on a 30s tick plus immediately at sidecar start (§3.2: nothing
  // persisted; restart rebuilds). Idempotency via deterministic schedule
  // keys + in-session delivered-once guard (D10); missed policy per D1;
  // delivery via the OS desktop notification service (D7), Tier-1 degraded
  // failures (§7.1/D11). Delivery is an EPHEMERAL LOCAL SIDE EFFECT (D9) —
  // nothing here ever enters the changelog.
  // DC-22 B (TD-080): the runtime lives in application/reminder_runtime.ts (shared with the tests);
  // the delivered-once guard is the local table delivered_reminders, so it survives a restart.
  // TIDE_REMINDER_TICK_MS overrides ONLY the check interval (test seam); the label rule keeps its
  // fixed 30 s window.
  // TD-149 WP 4: with TIDE_REMINDER_DELIVERY=host there is no runtime, no first check, no timer and no delivery tool:
  // the host delivers, the core imports what it delivered and writes the next fires (refreshFires).
  let reminderTimer: ReturnType<typeof setInterval> | undefined;
  if (hostReminders) {
    refreshFires();
  } else {
    const reminderRuntime = createReminderRuntime({
      db: core.db,
      now: Date.now,
      deliver: deliverNotification,
    });
    // §3.2: initial check immediately at start.
    reminderRuntime.tick();
    const tickOverride = Number(process.env.TIDE_REMINDER_TICK_MS);
    reminderTimer = setInterval(
      () => reminderRuntime.tick(),
      Number.isFinite(tickOverride) && tickOverride > 0 ? tickOverride : REMINDER_CHECK_INTERVAL_MS,
    );
  }

  const schedulerRuntime = startSchedulerRuntime({
    now: () => Date.now(),
    onPeerUnreachable: () => {
      process.stdout.write(discoveryKickNoticeLine() + "\n");
    },
    listPeers: () => {
      // pkg10 review F6: ONE query per decision pass, not N+1.
      const peers = listTrustedPeers(core.db);
      // A2 (design 2.2, n1): a paused device dials nobody. TD-149 WP 4: neither does a device without Wi-Fi.
      if (sync.isPaused() || !networkAllowsDial()) return [];
      return peers.map((p) => ({
        deviceId: p.device_id,
        candidates: candidatesForPeer(endpointCache, p),
      }));
    },
    openSession: makeSessionOpener({
      dial: (deviceId, candidates) => dialCandidates(sync, deviceId, candidates),
    }),
    log: (m: string) => console.error(`[tide] ${m}`),
  });
  // DC-20 §7.1: register the runtime handle so the update_settings op
  // (Rust shell, after an options-window Save) can live-apply S1-S3
  // without a restart.
  schedulerHandle = schedulerRuntime;
  // DC-13 §3.1 startup: sync every trusted peer once (a paused device dials nobody; the pause only ends with
  // a restart, which runs this pass again).
  // TD-149 WP 4: without Wi-Fi (Android until the first network_state) the start-up pass waits for the first wifi:true.
  let startupDone = false;
  const runStartupSync = (): void => {
    if (startupDone || !networkAllowsDial()) return;
    startupDone = true;
    schedulerRuntime.onStartup();
  };
  onNetworkState = (wifi, ipv4) => {
    const wasUp = setNetworkState(wifi, ipv4);
    console.error(`[tide] network_state wifi=${wifi} ipv4=${ipv4 ?? "none"}`);
    // The first wifi:true runs the start-up pass; later false -> true changes use the scheduler's network trigger.
    if (!startupDone) runStartupSync();
    else if (wifi && !wasUp) schedulerRuntime.onNetworkChange();
  };
  runStartupSync();
  // A2 (design 2.3 step 1): Start fresh stops the timers and the scheduler, then the exit follows the reply.
  sync.quiesce = () => {
    if (reminderTimer !== undefined) clearInterval(reminderTimer);
    clearInterval(attentionTimer);
    schedulerRuntime.stop();
  };
  sync.requestExit = (code) => {
    pendingExit = code;
  };
  rl.on("close", () => {
    restore.flushSentMark();
    // Parent GUI closed our stdin — it is dead or dying (hard kill included:
    // no Rust Drop runs there, but the pipe still EOFs). Close the sync
    // listener (hygiene; established sockets are NOT drained — see
    // SyncManager.closeListener), close the DB, then EXIT unconditionally.
    // The exit is the actual orphan fix: db.close() is synchronous
    // (better-sqlite3, WAL checkpoint included) and runs before the
    // scheduled exit fires; if the DB layer ever becomes async, move
    // exit into its completion callback.
    sync.closeListener();
    setImmediate(() => process.exit(0));
    core.db.close();
  });
}

// Only auto-run the stdio loop when executed as a script (not under vitest).
const self = process.argv[1] ?? "";
if (process.env.VITEST === undefined && /sidecar\.(mjs|ts|cjs)$/.test(self)) {
  main();
}
