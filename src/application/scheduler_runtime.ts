// Tide DC-13 §5/§7 — scheduler RUNTIME wrapper (the thin timer layer).
//
// The decision logic lives in src/application/scheduler.ts (PURE, tested by
// tests/scheduler.test.ts). This module owns the real timers and translates
// Scheduler decisions into real sync sessions:
//
//   immediate-sync / push -> open engine sessions to paired peers, reusing
//     EXACTLY the sidecar's sync_now internals (connectSync + Noise handshake
//     bounded by withTimeout/SYNC_CONNECT_TIMEOUT_MS + SyncManager
//     .runEngineSession) — imported, not duplicated.
//   sweep  -> DELIBERATELY UNWIRED (standing constraint until the compaction
//     feature ships): scheduler may emit sweep actions; this runtime NO-OPs
//     them with a log line.
//   noop   -> nothing.
//
// Defaults per DC-13 §3.5: debounce 10s, sweep 10min, maxConcurrent 3.
// Backoff per DC-13 §6.1 (implemented in Scheduler); a manual trigger passes
// manualSyncBypassesBackoff=true (explicit human intent wins).
//
// WIRING STATUS (DC-13 runtime, this milestone): `startSchedulerRuntime()` is
// EXPORTED but NOT yet called from the sidecar's main() — sidecar_server.ts
// is under concurrent ownership (conflict-RPC work) and the 3-line startup
// call was deliberately deferred rather than collide with it. Wiring is a
// single guarded call at the end of sidecar main(): see startSchedulerRuntime.
//
// Endpoint note (honest v1): the DC-07 peers table stores NO host/port, and
// mDNS browse results are not yet plumbed into the sidecar. `listPeers`
// therefore supplies endpoints from whatever source the embedder has (v1
// production wiring: none yet — endpoints arrive with DC-11 wiring). Peers
// without an endpoint are skipped with a log line, never dialed blindly.

import {
  Scheduler,
  SWEEP_MINUTES_DEFAULT,
  type SchedulerSettings,
  type SyncDecision,
} from "./scheduler.ts";
export interface PeerEndpoint {
  host: string;
  port: number;
}

export interface RuntimePeer {
  deviceId: string;
  /**
   * TD-111: addresses to try in ONE attempt, in dial order. Empty = no known
   * address (skipped with a log line).
   */
  candidates: PeerEndpoint[];
}

export interface SessionOpenerArgs {
  deviceId: string;
  candidates: PeerEndpoint[];
}

export interface SchedulerRuntimeDeps {
  /** Injected pure scheduler (tests may share one; runtime only consumes). */
  scheduler: Scheduler;
  /** Injected clock, milliseconds (same domain as the scheduler's). */
  now(): number;
  /** Paired peers + currently known endpoints. Called per decision pass. */
  listPeers(): RuntimePeer[];
  /**
   * Opens ONE engine session to the peer. MUST throw or resolve false on
   * failure; the runtime maps either to scheduler.endSession(peer, false)
   * (exponential backoff, DC-13 §6.1).
   */
  openSession(args: SessionOpenerArgs): Promise<boolean>;
  /** Session-lifecycle observation hooks (tray SYNCING state, logs). */
  onSessionStart?(deviceId: string): void;
  onSessionEnd?(deviceId: string, success: boolean): void;
  /**
   * DC-11 Appendix A.2: a paired peer could not be reached (no endpoint
   * known, or the session failed). The sidecar turns this into a
   * rate-limited mDNS re-query in the shell. Carries no device id outward.
   */
  onPeerUnreachable?(): void;
  log?(message: string): void;
}

const defaultLog = (message: string): void => {
  console.log(`[tide-scheduler] ${message}`);
};

/**
 * Production session opener: ONE attempt over all candidates of a device
 * (TD-111). The injected `dial` is the sidecar's dialCandidates (connect per
 * address, attributed engine session with the D3 identity check, store of the
 * address that worked). It throws when no address synced, which the runtime
 * maps to a failed attempt (backoff arms only after the whole list failed).
 */
export function makeSessionOpener(deps: {
  dial: (deviceId: string, candidates: PeerEndpoint[]) => Promise<unknown>;
}): (args: SessionOpenerArgs) => Promise<boolean> {
  return async ({ deviceId, candidates }) => {
    const result = await deps.dial(deviceId, candidates);
    // Completion rule A4: a session that was INTERRUPTED (the connection ended
    // before every change arrived) is continued once, at once, while the
    // connection is still possible. Never for a held change or changes the
    // other device cannot send: a retry cannot help there. A failing second
    // attempt is not an error of this one; the normal schedule continues.
    const outcome = (result as { session?: { outcome?: { state?: string; reason?: string } } } | undefined)
      ?.session?.outcome;
    if (outcome?.state === "incomplete" && outcome.reason === "interrupted") {
      try {
        await deps.dial(deviceId, candidates);
      } catch {
        /* the next scheduled attempt */
      }
    }
    return true;
  };
}

export class SchedulerRuntime {
  private readonly scheduler: Scheduler;
  private readonly deps: SchedulerRuntimeDeps;
  private readonly log: (m: string) => void;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** One in-flight session per peer: the lock shared by automatic attempts and manual Sync now. */
  private readonly inflight = new Map<string, Promise<unknown>>();
  /**
   * Peers due an automatic attempt that could not start yet (session in flight, backoff, concurrency cap).
   * Insertion order = first-in-first-out (DC-13 section 4.2). Drained when a session ends, a backoff passes,
   * or a manual session ends.
   */
  private readonly pending = new Set<string>();
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  /** True between stop() and the next start(): no trigger may act then. */
  private stopped = false;

  constructor(deps: SchedulerRuntimeDeps) {
    this.deps = deps;
    this.scheduler = deps.scheduler;
    this.log = deps.log ?? defaultLog;
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const sweepMinutes = this.scheduler.getSettings().sweepMinutes ?? SWEEP_MINUTES_DEFAULT;
    this.sweepTimer = setInterval(() => {
      this.consume(this.scheduler.onSweepTick(), { manual: false });
    }, sweepMinutes * 60_000);
    // A pending debounce (stop() cleared its timer, the Scheduler still holds the deadline) is re-armed.
    const pending = this.scheduler.getDebounceFireAtMs();
    if (pending !== null) this.armDebounce(pending);
    if (this.pending.size > 0) this.pump();
    this.log(`runtime started (sweep every ${sweepMinutes}min; sweep is UNWIRED/no-op)`);
  }

  stop(): void {
    this.running = false;
    this.stopped = true;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  // ------------------------------------------------------------------
  // Trigger events (DC-13 §3.1) — thin timers over pure decisions
  // ------------------------------------------------------------------

  /** Local change applied: (re)arm the debounce timer (every change restarts). */
  onLocalChange(): void {
    if (this.stopped) return;
    this.armDebounce(this.scheduler.onLocalChange().fireAtMs);
  }

  private armDebounce(fireAtMs: number): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    const delay = Math.max(0, fireAtMs - this.deps.now());
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const availablePeers = this.deps
        .listPeers()
        .filter((p) => p.candidates.length > 0)
        .map((p) => p.deviceId);
      // The Scheduler clears its dirty flag here and keeps only the peers free right now; a peer that is busy,
      // in backoff or over the cap must not lose the change, so ALL of them are queued.
      if (this.stopped || this.scheduler.onDebounceFired(availablePeers).action === "noop") return;
      this.enqueue(availablePeers);
    }, delay);
  }

  /**
   * Manual "Sync now" (tray menu / toolbar, DC-19 §4.2): immediate-sync with
   * manualSyncBypassesBackoff=true. NOT debounced.
   */
  manualSyncNow(): void {
    this.consume({ action: "immediate-sync" }, { manual: true });
  }

  /**
   * Manual Sync now: run `fn` (the click's OWN session) once no other session to this peer is in flight.
   * An automatic attempt that finds a session running is DEFERRED (queued, started when it ends); a manual one waits.
   */
  async runExclusive<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    for (let p = this.inflight.get(deviceId); p !== undefined; p = this.inflight.get(deviceId)) {
      await p.catch(() => undefined);
    }
    const run = fn();
    this.inflight.set(deviceId, run);
    try {
      const result = await run;
      // A session that returned is a success, as for an automatic one (a failure throws): its backoff ends.
      this.scheduler.recordSuccess(deviceId);
      return result;
    } finally {
      this.inflight.delete(deviceId);
      this.pump();
    }
  }

  private enqueue(ids: Iterable<string>): void {
    for (const id of ids) this.pending.add(id);
    this.pump();
  }

  /** Start the queued peers in FIFO order; whatever cannot start yet stays queued. */
  private pump(): void {
    if (this.stopped) return;
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    if (this.pending.size === 0) return;
    const peers = this.deps.listPeers();
    let wakeAt: number | null = null;
    for (const id of [...this.pending]) {
      const peer = peers.find((p) => p.deviceId === id);
      if (peer === undefined) {
        this.pending.delete(id); // no longer a trusted peer
        continue;
      }
      if (peer.candidates.length > 0) {
        if (this.inflight.has(id)) continue; // pump runs again when that session ends
        if (this.scheduler.isBackoffActive(id)) {
          const at = this.scheduler.nextAttemptAllowedAt(id);
          if (wakeAt === null || at < wakeAt) wakeAt = at;
          continue;
        }
        if (!this.scheduler.canStartSession()) break; // FIFO: nobody overtakes the head
      }
      this.pending.delete(id);
      void this.attempt(peer, false);
    }
    if (wakeAt !== null) {
      this.pendingTimer = setTimeout(() => this.pump(), Math.max(0, wakeAt - this.deps.now()));
    }
  }

  /** DC-13 §3.1 startup: immediate sync with every trusted peer (not debounced). */
  onStartup(): void {
    this.consume(this.scheduler.onStartup(), { manual: false });
  }

  /** DC-13 §3.4 Wi-Fi came back (TD-149 WP 4, from network_state): immediate attempt, backoff-bounded. */
  onNetworkChange(): void {
    this.consume(this.scheduler.onNetworkChange(), { manual: false });
  }

  /** DC-21 peer discovery: a trusted peer appeared; sync that peer only (per-peer lock/backoff/cap coalesce). */
  onPeerDiscovered(deviceId: string): void {
    if (this.stopped) return;
    if (this.inflight.has(deviceId)) return; // a session to this peer is running (DC-13 §4.1); later writes stay covered by the debounce
    this.enqueue([deviceId]);
  }

  /** Exposed for tests/embedders that drive decisions directly. */
  consume(decision: SyncDecision, opts: { manual: boolean }): void {
    if (this.stopped) return; // no trigger after stop() (quiesce, settings restart window)
    switch (decision.action) {
      case "noop":
        return;
      case "sweep":
        // Standing constraint: the sweep stays UNWIRED until the compaction
        // feature ships. The scheduler may emit sweep actions; the runtime
        // must not wire them. Log and do nothing.
        this.log("sweep action received: UNWIRED (compaction feature pending) — no-op");
        return;
      case "immediate-sync":
        if (!opts.manual) return this.enqueue(this.deps.listPeers().map((p) => p.deviceId));
        for (const peer of this.deps.listPeers()) void this.attempt(peer, true);
        return;
      case "push": {
        const wanted = new Set(decision.peers);
        if (!opts.manual) return this.enqueue(this.deps.listPeers().map((p) => p.deviceId).filter((id) => wanted.has(id)));
        for (const peer of this.deps.listPeers()) if (wanted.has(peer.deviceId)) void this.attempt(peer, true);
        return;
      }
    }
  }

  // ------------------------------------------------------------------
  // Session lifecycle (§4.1 one session per peer, §4.2 concurrency cap)
  // ------------------------------------------------------------------

  private async attempt(peer: RuntimePeer, manual: boolean): Promise<void> {
    if (peer.candidates.length === 0) {
      this.log(`peer ${peer.deviceId}: no endpoint known — skipped`);
      this.deps.onPeerUnreachable?.();
      return;
    }
    if (this.inflight.has(peer.deviceId)) {
      this.log(`peer ${peer.deviceId}: session not started (another session to this peer is running)`);
      return;
    }
    const ok = this.scheduler.tryBeginSession(peer.deviceId, {
      manualSyncBypassesBackoff: manual,
    });
    if (!ok) {
      this.log(
        `peer ${peer.deviceId}: session not started ` +
          `(active / backoff / concurrency cap${manual ? "; manual bypass did not apply" : ""})`,
      );
      return;
    }
    this.deps.onSessionStart?.(peer.deviceId);
    let success = false;
    let done!: () => void;
    this.inflight.set(peer.deviceId, new Promise<void>((r) => (done = r)));
    try {
      success = await this.deps.openSession({
        deviceId: peer.deviceId,
        candidates: peer.candidates,
      });
    } catch (err) {
      this.log(
        `peer ${peer.deviceId}: session failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      success = false;
    } finally {
      this.inflight.delete(peer.deviceId);
      done();
      this.scheduler.endSession(peer.deviceId, success);
      this.deps.onSessionEnd?.(peer.deviceId, success);
      if (!success) this.deps.onPeerUnreachable?.();
    }
    this.log(
      `peer ${peer.deviceId}: session ${success ? "succeeded" : "failed"}` +
        (success ? "" : " — exponential backoff armed (DC-13 §6.1)"),
    );
    this.pump(); // a slot and this peer are free again: the queued peers go next
  }
}

export interface SchedulerRuntimeHandle {
  scheduler: Scheduler;
  runtime: SchedulerRuntime;
  manualSyncNow(): void;
  onLocalChange(): void;
  onStartup(): void;
  onNetworkChange(): void;
  runExclusive<T>(deviceId: string, fn: () => Promise<T>): Promise<T>;
  onPeerDiscovered(deviceId: string): void;
  stop(): void;
  /**
   * DC-20 §7.1 live-apply: clamp+apply partial scheduler settings. The
   * runtime restarts its timers so the new intervals take effect without
   * an app restart (in-flight sessions are unaffected). Clamped to DC-13
   * §3.5 bounds by Scheduler.updateSettings.
   */
  updateSchedulerSettings(partial: Partial<SchedulerSettings>): void;
}

/**
 * Factory used by the sidecar main() (wiring deferred — see header note).
 * `settings` fall back to the DC-13 §3.5 defaults and clamp to bounds.
 */
export function startSchedulerRuntime(deps: {
  now(): number;
  listPeers(): RuntimePeer[];
  openSession(args: SessionOpenerArgs): Promise<boolean>;
  onSessionStart?(deviceId: string): void;
  onSessionEnd?(deviceId: string, success: boolean): void;
  onPeerUnreachable?(): void;
  log?(message: string): void;
  settings?: Partial<SchedulerSettings>;
}): SchedulerRuntimeHandle {
  const scheduler = new Scheduler({ now: deps.now, settings: deps.settings });
  const runtime = new SchedulerRuntime({ ...deps, scheduler });
  runtime.start();
  return {
    scheduler,
    runtime,
    manualSyncNow: () => runtime.manualSyncNow(),
    onLocalChange: () => runtime.onLocalChange(),
    onStartup: () => runtime.onStartup(),
    onNetworkChange: () => runtime.onNetworkChange(),
    runExclusive: (id, fn) => runtime.runExclusive(id, fn),
    onPeerDiscovered: (id) => runtime.onPeerDiscovered(id),
    stop: () => runtime.stop(),
    // DC-20 §7.1: live-apply — stop (clears timers), update the Scheduler's
    // clamped settings, restart (rebuilds the sweep interval timer; the
    // debounce timer is only armed by the next local change). In-flight
    // sessions are unaffected (beginSession/endSession bookkeeping lives in
    // the Scheduler, not the timers).
    updateSchedulerSettings: (partial) => {
      runtime.stop();
      scheduler.updateSettings(partial);
      runtime.start();
      const s = scheduler.getSettings();
      deps.log?.(
        `settings live-applied (debounce=${s.debounceSeconds}s, sweep=${s.sweepMinutes}min, maxConcurrent=${s.maxConcurrentSessions})`,
      );
    },
  };
}
