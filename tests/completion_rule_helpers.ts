// Shared parts of the completion-rule tests (proposal-sync-completion-rule-2026-11-20, T1-T9).
// Not a test file.
//
// ---------------------------------------------------------------------------
// OBSERVABLE INTERFACE the tests are written against (INTENDED DESIGN: none of
// it exists on the stage-1 code, so the tests are red for the missing
// behaviour). The names are the test author's proposal for the rule's
// "outcome" (O1-O4) and "what the serving side knows" (S1-S4); the lead
// approves them with the tests-first commit.
//
//   sync_now { device_id }  resolves (O1 and O2) with the usual
//       { device_id, endpoint, attempts, session }  PLUS
//       outcome: {
//         state:    "complete" | "incomplete",           // O1 / O2, O3
//         needed:   number,   // C3: numbers needed at the start of THIS pull
//         received: number,   // C4: of those, applied or resolved
//         reason?:  "interrupted" | "round_limit"        // O2
//                 | "held"                               // O2 + A1
//                 | "not_servable",                      // O3 + A1
//         message?: string,   // plain wording for the reasons held / not_servable (A1)
//       }
//     O4 (FAILED: refused, incompatible version, transport error before HELLO,
//     protocol violation) stays a REJECTED sync_now, as today.
//
//   list_paired_devices -> devices[i].last_sync: null | {
//       at_ms: number,
//       pull:  outcome (as above) | { state: "failed", message: string },
//       peer:  "complete" | "may_not_have_all" | "unknown",   // S1-S3, from the
//   }                                                          // receiver's final ACK
//     (written on BOTH sides of a session: the dialer and the listener).
//
//   frontend/paired_devices.ts
//     shapePairedDevices(rows)[i].sync_line : string          (A2, one line per device)
//     manualSyncLine(deviceName, entry)     : string          (T9, manual Sync now)
//     entry = one element of the shell's per-device manual result:
//       { device_id, ok: true, result: <sync_now result> } | { device_id, ok: false, error }
//
//   shell: the per-device results of a manual Sync now are emitted to the
//     window as the event "tide://sync-results" (today they are log-only).
// ---------------------------------------------------------------------------
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, connect, type Server, type Socket } from "node:net";
import Database from "better-sqlite3";
import {
  RealSidecar,
  freePort,
  pairDevices,
  syncWith,
} from "./real_sidecar.ts";

export interface Outcome {
  state: "complete" | "incomplete";
  needed: number;
  received: number;
  reason?: string;
  message?: string;
}
export interface LastSync {
  at_ms: number;
  pull: { state: string; needed?: number; received?: number; reason?: string; message?: string };
  peer: string;
}


const DESC = "x".repeat(600);
export async function addEvents(a: RealSidecar, n: number, tag = "E"): Promise<void> {
  for (let i = 0; i < n; i++) {
    const start = Date.UTC(2026, 8, 11 + (i % 60), 8 + (i % 10));
    await a.rpc("create_event", {
      input: { title: `${tag}${i}`, description: DESC, startMs: start, endMs: start + 3_600_000, allDay: false },
    });
  }
}

export const eventIds = async (d: RealSidecar): Promise<string[]> =>
  ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as Array<{ event_id?: string; id?: string }>).map(
    (e) => (e.event_id ?? e.id)!,
  );

/** Stop a sidecar cleanly (stdin EOF) and wait for it to exit; its data dir stays. */
export async function halt(d: RealSidecar): Promise<void> {
  if (d.proc.exitCode !== null) return;
  d.proc.stdin!.end();
  await d.exited;
}

/** A fresh sidecar process on a COPY of another one's data directory (same identity, same trust). */
export async function cloneOf(
  src: RealSidecar,
  name: string,
  bundle: string,
  register: (d: RealSidecar) => void,
): Promise<RealSidecar> {
  const d = new RealSidecar(name, bundle, await freePort());
  register(d);
  cpSync(src.dir, d.dir, { recursive: true });
  d.start();
  await d.ready();
  return d;
}

/** Two paired sidecars that have converged once (so a later large import is the only difference). */
export async function convergedPair(
  mk: (name: string) => Promise<RealSidecar>,
  name: string,
): Promise<{ a: RealSidecar; b: RealSidecar }> {
  const a = await mk(`${name}-a`);
  const b = await mk(`${name}-b`);
  await pairDevices(a, b);
  await syncWith(b, a);
  await syncWith(a, b);
  return { a, b };
}

/**
 * A converged pair whose B reaches A ONLY through a relay: A is restarted on a fresh port after pairing
 * (so the address B remembered from pairing is dead), and B's first successful sync goes through the
 * relay, which makes the relay B's remembered address (TD-111 dials the last working address first).
 */
export async function convergedViaRoute(
  mk: (name: string) => Promise<RealSidecar>,
  relays: Relays,
  name: string,
): Promise<{ a: RealSidecar; b: RealSidecar; route: Route }> {
  const a = await mk(`${name}-a`);
  const b = await mk(`${name}-b`);
  await pairDevices(a, b);
  await a.restart({ TIDE_SYNC_PORT: String(await freePort()) });
  const route = await relays.route(Number(a.extraEnv.TIDE_SYNC_PORT));
  await syncWith(b, a, { port: route.port });
  await syncWith(a, b);
  return { a, b, route };
}

/** Poll (with a hard deadline, as a TEST wait) until predicate returns a value. */
export async function until<T>(f: () => Promise<T | undefined | null | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    last = await f();
    if (last) return last as T;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function lastSyncOf(d: RealSidecar, peer: RealSidecar): Promise<LastSync | null | undefined> {
  const r = (await d.rpc("list_paired_devices")) as { devices: Array<{ device_id: string; last_sync?: LastSync | null }> };
  return r.devices.find((x) => x.device_id === peer.deviceId)?.last_sync;
}

export type SyncTry = { resolved: true; result: any } | { resolved: false; error: string };
export async function trySync(dialer: RealSidecar, peer: RealSidecar, port?: number): Promise<SyncTry> {
  try {
    return { resolved: true, result: await syncWith(dialer, peer, { port, timeoutMs: 120_000 }) };
  } catch (e) {
    return { resolved: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// --- relay: real bytes between two real sidecars; it only copies bytes -------------------------
//
// ONE stable relay per (dialer -> listener) pair. The dialer remembers the address that last worked
// (TD-111) and dials it first, so every sync of a test goes through the same relay port; the
// relay's behaviour is switched per CONNECTION (read when the connection is accepted).

export class Route {
  port = 0;
  private mode: { kind: "pass" } | { kind: "cut"; n: number } | { kind: "cutBeforeEnd" } | { kind: "resetAfterEnd" } | { kind: "hold" } | { kind: "resetBeforeHello" } = { kind: "pass" };
  private onHeld: () => void = () => {};
  private releaseFns: Array<() => void> = [];
  held: Promise<void> = Promise.resolve();

  pass(): void {
    this.mode = { kind: "pass" };
  }

  /**
   * Forward A->B frame by frame and, right after the n-th complete CHANGES_BATCH message (a frame
   * > 8 KiB and < 65,535 bytes ends a message; CHANGES_END and other small frames are not counted),
   * send B a clean FIN and drop A: what B sees when A ends with no unread data at that boundary
   * (the false-success probe of the debt-batch3 r2 review, internal/reviews/debt-batch3-r2/probes).
   */
  cutAfter(n: number): void {
    this.mode = { kind: "cut", n };
  }

  /**
   * Forward everything of an answer except its CHANGES_END: once a batch frame (> 8 KiB) has passed,
   * the first small frame (< 600 bytes, the CHANGES_END; a batch's last fragment is larger in the
   * tests that use this) is not forwarded; B gets a clean FIN and A is dropped.
   */
  /**
   * Forward the whole answer INCLUDING its CHANGES_END, then (after the answer falls silent) reset B's
   * connection (RST, not FIN): the pull is decided on B when the connection fails.
   */
  resetAfterEnd(): void {
    this.mode = { kind: "resetAfterEnd" };
  }

  /** Let the handshake through, then reset (before the listener's HELLO) B's connection: the session fails before any pull is decided. */
  resetBeforeHello(): void {
    this.mode = { kind: "resetBeforeHello" };
  }

  cutBeforeEnd(): void {
    this.mode = { kind: "cutBeforeEnd" };
  }

  /**
   * For the NEXT connection: hold everything the dialer sends once the listener's HELLO (its second
   * frame: handshake message 2, then HELLO) has passed, until release(). The test uses the pause to
   * change the listener's stored history AFTER it announced what it can serve.
   */
  holdAfterListenerHello(): { held: Promise<void>; release(): void } {
    this.mode = { kind: "hold" };
    this.held = new Promise<void>((r) => (this.onHeld = r));
    return { held: this.held, release: () => this.releaseFns.forEach((f) => f()) };
  }

  _accept(b: Socket, targetPort: number): void {
    const mode = this.mode;
    const a = connect({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true });
    let buf = Buffer.alloc(0);
    let ends = 0;
    let frames = 0;
    let sawBig = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let hold = false;
    let released = false;
    let pending: Buffer[] = [];
    this.releaseFns.push(() => {
      released = true;
      for (const c of pending) a.write(c);
      pending = [];
    });
    b.on("data", (c) => {
      if (done) return;
      if (hold && !released) pending.push(c);
      else a.write(c);
    });
    a.on("data", (c) => {
      if (done) return;
      buf = Buffer.concat([buf, c]);
      while (buf.length >= 4) {
        const l = buf.readUInt32BE(0);
        if (buf.length < 4 + l) break;
        if (mode.kind === "cutBeforeEnd") {
          if (l > 8192) sawBig = true;
          else if (sawBig && l < 600) {
            done = true;
            b.end();
            a.destroy();
            return;
          }
        }
        if (mode.kind === "resetBeforeHello" && frames === 1) {
          // the handshake is done (frame 1 passed); the listener's HELLO never reaches the dialer
          done = true;
          b.resetAndDestroy();
          a.destroy();
          return;
        }
        b.write(buf.subarray(0, 4 + l));
        buf = buf.subarray(4 + l);
        frames++;
        if (mode.kind === "resetAfterEnd") {
          // The answer is over when the peer falls silent (its CHANGES_END was the last frame): 250 ms
          // without a frame after the batches reset B's connection (RST). Frame sizes cannot tell the
          // END from the last fragment of a batch; silence can.
          if (l > 8192) sawBig = true;
          if (sawBig) {
            if (quiet !== undefined) clearTimeout(quiet);
            quiet = setTimeout(() => {
              done = true;
              b.resetAndDestroy();
              a.destroy();
            }, 250);
          }
        }
        if (mode.kind === "cut" && l > 8192 && l < 65535 && ++ends === mode.n) {
          done = true;
          b.end();
          a.destroy();
          return;
        }
        if (mode.kind === "hold" && frames === 2 && !hold) {
          hold = true;
          this.onHeld();
        }
      }
    });
    a.on("end", () => {
      if (!done) b.end();
    });
    a.on("error", () => {
      if (!done) b.resetAndDestroy();
    });
    b.on("end", () => {
      if (!done && !hold) a.end();
    });
    b.on("error", () => a.destroy());
  }
}

export class Relays {
  readonly servers: Server[] = [];
  closeAll(): void {
    for (const s of this.servers) s.close();
  }
  async route(targetPort: number): Promise<Route> {
    const r = new Route();
    r.port = await freePort();
    const srv = createServer({ allowHalfOpen: true }, (b: Socket) => r._accept(b, targetPort));
    this.servers.push(srv);
    await new Promise<void>((res) => srv.listen(r.port, "127.0.0.1", () => res()));
    return r;
  }
}

/** Change a STOPPED or running sidecar's stored history (a test-only way to model a device that cannot serve something). */
export function tamper(d: RealSidecar, fn: (db: Database.Database) => void): void {
  const db = new Database(join(d.dir, "tide.db"));
  try {
    db.pragma("busy_timeout = 5000");
    fn(db);
  } finally {
    db.close();
  }
}

export function cleanup(dirs: string[]): void {
  for (const x of dirs) rmSync(x, { recursive: true, force: true });
}

/** The stored changes a device produced itself, in sequence order (as the sender reads them for an answer). */
export function readOwnChanges(d: RealSidecar, origin: string): unknown[] {
  const db = new Database(join(d.dir, "tide.db"), { readonly: true });
  try {
    const rows = db
      .prepare(
        `SELECT change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload,
                hlc_timestamp, causality_clock, schema_version
         FROM changes WHERE device_id = ? ORDER BY local_seq`,
      )
      .all(origin) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload as string), causality_clock: JSON.parse(r.causality_clock as string) }));
  } finally {
    db.close();
  }
}

/** Words that must never reach the window (no internal jargon in user-visible text). */
export const JARGON =
  /sidecar|protocol|HELLO|responder|initiator|decryption|servable|request.?id|DC-\d|§|\d+\.\d+\.\d+\.\d+:\d+|connect_failed|session_failed|connect_timeout|identity_mismatch|Noise|ECONN|ENETUNREACH|no address synced|violation|EPIPE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|stalled|\d+ ?ms\b|closed in the middle of a message|SQLITE_|CHANGES_|timed out/i;
