// Tide sync runtime: sidecar-side composition root for device-to-device
// synchronization (milestone: sidecar sync RPC + pairing flow).
//
// COMPOSITION ONLY — every cryptographic/protocol decision is made by the
// existing, tested modules; this file adds:
//   - persisted identity bootstrap (DC-05 §2: once per installation)
//   - length-prefix-framed TCP carrier for Noise frames
//   - host/connect session management over that carrier
//   - pairing payload convenience helper
import { createServer, connect, type Server, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import {
  generateIdentity,
  identityFromPrivateKey,
  type DeviceIdentity,
} from "../security/identity.ts";
import {
  CarrierClosedError,
  FramingError,
  handshakeOverTransport,
  IncompatibleVersionError,
  VERSION_REFUSAL_FRAME,
  type FramedByteTransport,
  type NoiseTransportHandle,
  type RawSessionHandle,
  NoiseSessionTransport,
} from "./noise_transport.ts";
import { SYNC_IDLE_TIMEOUT_MS } from "../sync/sync_engine.ts";
import { KeyUnreadableError } from "../persistence/identity_switch.ts";
import { fsyncDir, writeFileAtomic } from "../persistence/restore_state.ts";

const KEY_FILE = "device_identity.key";
export const SYNC_DEFAULT_PORT = 47471;
/**
 * DC-08 C.3 (batch B): after authentication one frame is at most 65,535 bytes (a Noise message). A frame header that
 * announces more closes the connection at the header, before anything of it is buffered.
 */
const MAX_FRAME = 65_535;
/** DC-05 B.17: bounds on the sockets of one listener. */
export const MAX_UNAUTHENTICATED = 16;
export const MAX_FINISHED_WAITING = 32;
export const MAX_LISTENER_CONNECTIONS = MAX_UNAUTHENTICATED + 16 + MAX_FINISHED_WAITING;
/**
 * TD-068: size limit for the frames read BEFORE the peer is authenticated
 * (the Noise_XX handshake messages: the responder reads 2, the initiator 1).
 * Those messages are about 100 bytes (a 32-byte key, a 48-byte encrypted key,
 * the 16-byte tag, the 11-byte version tag); 4 KiB leaves ample room. A longer
 * announced frame is refused at its header, before any of it is buffered.
 */
export const PRE_AUTH_MAX_FRAME = 4 * 1024;
const HANDSHAKE_FRAMES_INITIATOR = 1;
const HANDSHAKE_FRAMES_RESPONDER = 2;

export type SyncChannel = NoiseTransportHandle;

// ---------------------------------------------------------------------------
// Identity bootstrap
// ---------------------------------------------------------------------------

const KEY_PERMANENT_READ_ERRORS: ReadonlySet<string> = new Set(["EACCES", "EISDIR", "ELOOP", "ENOTDIR"]);

/**
 * Load or create this installation's Ed25519 identity (0600 key file).
 * A missing file is a first start: the key is written through a temp file, fsynced and renamed, so a crash leaves
 * either no key or a complete one. A file that exists but cannot be read, or is not exactly one 32-byte seed, is an
 * error (KeyUnreadableError, exit 79): the identity is never replaced silently.
 */
export function loadOrCreateIdentity(dataDir: string): DeviceIdentity {
  const path = join(dataDir, KEY_FILE);
  let bytes: Buffer | null = null;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      // Permanent causes only become exit 79. Everything else (EBUSY/EPERM: a virus scanner or another program holds
      // the file for a moment on Windows; EMFILE/ENFILE/EAGAIN: busy system; EIO: may pass) is an ordinary start failure,
      // which the shell restarts a few times and then reports, as before.
      if (code !== undefined && KEY_PERMANENT_READ_ERRORS.has(code)) {
        throw new KeyUnreadableError(`The key file ${path} cannot be read (${code}). Nothing was changed.`);
      }
      throw e;
    }
  }
  if (bytes !== null) {
    if (bytes.length !== 32) {
      throw new KeyUnreadableError(`The key file ${path} is damaged (${bytes.length} bytes instead of 32). Nothing was changed.`);
    }
    return identityFromPrivateKey(new Uint8Array(bytes));
  }
  const id = generateIdentity();
  writeFileAtomic(path, id.privateKey, 0o600);
  fsyncDir(dataDir);
  // NOTE(key custody): OS-keystore binding is a tracked pre-ship requirement;
  // until then the raw seed lives next to the DB with restrictive mode.
  return id;
}

// ---------------------------------------------------------------------------
// Network state (TD-149 WP 4): the platform tells the core whether it may dial.
// ---------------------------------------------------------------------------

interface NetworkState {
  wifi: boolean;
  ipv4: string | null;
}
let network: NetworkState = initialNetwork();
let dialSockets = 0;

function initialNetwork(): NetworkState {
  // Desktop leaves the variable unset and may dial at once; Android starts with "none" until the first report.
  return { wifi: process.env.TIDE_NETWORK_INITIAL !== "none", ipv4: null };
}

/** Test seam: forget what the platform reported and read the environment again. */
export function resetNetworkState(): void {
  network = initialNetwork();
  dialSockets = 0;
}

/** Stores the platform report; returns whether dialling was allowed before it. */
export function setNetworkState(wifi: boolean, ipv4: string | null): boolean {
  const before = network.wifi;
  network = { wifi, ipv4 };
  return before;
}

/** False when the platform said there is no Wi-Fi (or has not said yet and TIDE_NETWORK_INITIAL=none): no outgoing connection. */
export function networkAllowsDial(): boolean {
  return network.wifi;
}

/** Debug seam: how many outgoing sockets connectSync really opened since the start (or the last reset). */
export function dialSocketCount(): number {
  return dialSockets;
}

export const NO_NETWORK_TEXT = "No Wi-Fi connection, so Tide did not try to reach the other device.";

// ---------------------------------------------------------------------------
// TCP framing
// ---------------------------------------------------------------------------

/**
 * Length-prefix framing adapter over a TCP socket (4-byte BE header).
 * Tracks queued-but-unwritten bytes so owners can close only after flush.
 */
function socketFraming(
  sock: Socket,
  preAuthFrames: number,
): FramedByteTransport & { stopIntake(): void } {
  // DC-08 C.3.1: PULL-BASED. `buffer` holds raw bytes; a frame is cut out inside receive(). The socket is paused while
  // a complete frame waits (the session is not reading) and resumed when no complete frame is buffered, so what a peer
  // can make this side hold is one 64 KiB chunk plus one partial frame, whatever it sends.
  let buffer: Buffer = Buffer.alloc(0);
  let notify: (() => void) | null = null;
  let closed = false;
  let paused = false;
  // TD-018 (pkg9 review F1/F2): distinguish ERROR from CLEAN CLOSE. `closed`
  // alone resolves receive() as null (FIN = clean EOF). When the carrier
  // FAILED (RST / socket exception / oversized frame — 'error' event or
  // an over-limit frame header), receive() REJECTS with FramingError instead. The Noise
  // feed loop catches that rejection and pushes its sentinel frame, making
  // the session end LOUD (SessionError) rather than masquerading as a clean
  // converged close (DC-05 §6.3). The failure state lives on the framing
  // OBJECT itself — never on the raw socket (pkg9 F1: accessor on `sock`
  // was unreachable dead code).
  let failed = false;
  const wake = (): void => {
    if (notify) {
      const n = notify;
      notify = null;
      n();
    }
  };
  const fail = (err?: boolean): void => {
    closed = true;
    if (err) failed = true;
    wake();
  };

  let framesIn = 0;
  // After a session has ended (or a peer was refused) nothing more may be buffered: further bytes are read and
  // dropped (TD-068, discard mode). FIN / error detection does not depend on it.
  let intakeStopped = false;
  const limitNow = (): number => (framesIn < preAuthFrames ? PRE_AUTH_MAX_FRAME : MAX_FRAME);
  /** The header check is eager: an announced frame over the limit is refused before its body is waited for. */
  const headerOk = (): boolean => {
    if (buffer.length < 4) return true;
    if (buffer.readUInt32BE(0) <= limitNow()) return true;
    failed = true; // protocol-level framing violation: carrier failure
    // A reset, not a FIN: the peer is misbehaving, and a dialer that keeps its own half open must still see the end.
    try {
      sock.resetAndDestroy();
    } catch {
      sock.destroy();
    }
    return false;
  };
  const hasFrame = (): boolean => buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0);
  sock.on("data", (chunk: Buffer) => {
    if (intakeStopped) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (!headerOk()) return;
    if (hasFrame() && !paused) {
      paused = true;
      sock.pause();
    }
    wake();
  });
  sock.on("close", () => fail()); // FIN-path: clean close, NOT failed
  sock.on("error", () => fail(true)); // carrier failure
  sock.on("end", () => fail()); // peer half-close: clean, NOT failed

  const closedError = (): Error =>
    failed
      ? new FramingError("sync carrier failed (RST/socket error/oversize frame)")
      : new CarrierClosedError("sync connection already closed");
  const cut = (): Uint8Array | null => {
    if (!hasFrame()) return null;
    const len = buffer.readUInt32BE(0);
    const frame = new Uint8Array(buffer.subarray(4, 4 + len)); // ONE copy out of the receive buffer
    buffer = buffer.subarray(4 + len);
    framesIn++;
    if (!headerOk()) return frame;
    if (paused && !hasFrame() && !intakeStopped) {
      paused = false;
      sock.resume();
    }
    return frame;
  };
  return {
    stopIntake(): void {
      intakeStopped = true;
      buffer = Buffer.alloc(0);
      if (paused || sock.isPaused()) {
        paused = false;
        sock.resume();
      }
    },
    /**
     * Resolves when the frame has been handed to the kernel (the write
     * callback). DC-08 Appendix C.6: rejects with CarrierClosedError when
     * the connection was closed cleanly before the write, FramingError when
     * the carrier failed. Header and frame go out in ONE write, so a peer
     * FIN can never land between them.
     */
    async send(frame: Uint8Array): Promise<void> {
      if (failed || closed || sock.destroyed || sock.writableEnded) throw closedError();
      const head = Buffer.alloc(4);
      head.writeUInt32BE(frame.length, 0);
      try {
        await new Promise<void>((resolve, reject) => {
          sock.write(Buffer.concat([head, frame]), (e) => (e ? reject(e) : resolve()));
        });
      } catch {
        // The socket's 'error'/'end' event may follow the write callback;
        // let it land before classifying.
        await new Promise((r) => setImmediate(r));
        throw closedError();
      }
    },
    async receive(): Promise<Uint8Array | null> {
      for (;;) {
        const f = cut();
        if (f !== null) return f;
        // TD-018 (pkg9 F1/F2): a FAILED carrier REJECTS (FramingError) — the
        // Noise feed loop converts this into the loud SessionError sentinel.
        // A cleanly-closed carrier still resolves null (FIN = clean EOF).
        if (closed && failed) throw new FramingError("sync carrier failed (RST/socket error/oversize frame)");
        if (closed) return null;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Closing a session (DC-08 Appendix C.6)
// ---------------------------------------------------------------------------

/** Thrown by finish() when the closing drain made no progress for the idle bound. */
export class SyncDrainStalledError extends Error {
  constructor(idleMs: number) {
    super(`sync connection stalled while sending the last messages (no progress for ${idleMs}ms)`);
    this.name = "SyncDrainStalledError";
  }
}

/**
 * Wait until every queued frame has left. Bounded by the existing idle
 * value (SYNC_IDLE_TIMEOUT_MS), re-armed on progress like the engine's idle
 * wait (Appendix C.3): it measures a stalled connection, not the time a
 * large queue takes.
 */
async function drainQueued(raw: RawSessionHandle, idleMs: number): Promise<void> {
  const drained = raw.drain();
  let seen = raw.framesSent();
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise<"tick">((r) => {
      timer = setTimeout(() => r("tick"), idleMs);
    });
    try {
      const r = await Promise.race([drained, tick]);
      if (r !== "tick") return; // drained, or the peer closed cleanly first
    } finally {
      clearTimeout(timer);
    }
    const now = raw.framesSent();
    if (now === seen) {
      void drained.catch(() => {});
      throw new SyncDrainStalledError(idleMs);
    }
    seen = now;
  }
}

/** Reset that can neither throw nor leave the socket open. */
function resetSocket(sock: Socket): void {
  try {
    sock.resetAndDestroy();
  } catch {
    sock.destroy();
  }
}

/** Write the version refusal frame (4-byte length header) and end the socket. */
function refusalSender(sock: Socket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(VERSION_REFUSAL_FRAME.length, 0);
    sock.write(Buffer.concat([head, Buffer.from(VERSION_REFUSAL_FRAME)]), (e) => {
      if (e) reject(e);
      else {
        sock.end();
        resolve();
      }
    });
  });
}

function closers(
  sock: Socket,
  raw: RawSessionHandle,
  stopIntake: () => void,
  onFinished?: () => void,
): Pick<InboundSession, "done" | "finish" | "destroy" | "reset" | "refuse"> {
  let finishing: Promise<void> | undefined;
  const finish = (): Promise<void> => {
    if (finishing === undefined) {
      // DC-08 C.3.1: from the START of the end handling nothing the peer sends is used any more (the engine finished;
      // later frames are duplicates). Reading and dropping it keeps a peer that is still draining its own queue from
      // stalling on a full receive window.
      stopIntake();
      finishing = drainQueued(raw, SYNC_IDLE_TIMEOUT_MS).then(() => {
        sock.end();
        onFinished?.(); // finished-and-waiting: our FIN left; bounded per listener (DC-05 B.17)
      });
    }
    return finishing;
  };
  return {
    finish,
    done: () => {
      finish().catch((err: unknown) => {
        console.warn(
          "[tide] sync connection could not deliver its last messages; resetting:",
          err instanceof Error ? err.message : String(err),
        );
        resetSocket(sock);
      });
    },
    refuse: () => {
      // Stop reading at once; once the FIN has left, close the socket fully
      // (no half-open readable socket, no timers). An honest dialer still
      // sees the FIN before any message, which it reports as a refusal.
      stopIntake();
      sock.once("finish", () => sock.destroy());
      finish().catch(() => resetSocket(sock));
    },
    destroy: () => sock.destroy(),
    reset: () => resetSocket(sock),
  };
}

// ---------------------------------------------------------------------------
// Host / connect
// ---------------------------------------------------------------------------

export interface InboundSession {
  /** Raw cipher handle (transport-level access). */
  raw: RawSessionHandle;
  /** SyncMessage-typed channel — what createSyncEngine consumes. */
  transport: NoiseTransportHandle;
  /** Free-form JSON channel for the pairing ceremony. */
  json: JsonChannel;
  /**
   * Ends the connection with a FIN once every queued frame has left
   * (DC-08 Appendix C.6). Never throws or rejects; a failure while
   * draining is logged and the connection is reset instead.
   */
  done(): void;
  /**
   * Like done(), but the caller learns the outcome: resolves after the FIN
   * when every queued frame left (or the peer closed cleanly first, Appendix
   * A.2.2); rejects when the carrier failed or the drain made no progress
   * for SYNC_IDLE_TIMEOUT_MS. On rejection the connection is NOT yet closed:
   * the caller resets it.
   */
  finish(): Promise<void>;
  /**
   * A refused session (trust gate, DC-27): stops accepting inbound data at
   * once and closes the socket fully once the FIN has left. The peer sees a
   * clean end before any message.
   */
  refuse(): void;
  /**
   * Drops the connection at once, without flushing (DC-05 Appendix B.4:
   * a connection without a valid proof is closed without any message).
   */
  destroy(): void;
  /**
   * DC-08 Appendix C.6: ends the connection with a TCP reset, so the peer
   * reports the session as FAILED (a FIN would read as a clean end).
   * For engine/transport failures only; refusals keep done(). Safe to call
   * on an already-closed socket.
   */
  reset(): void;
  /**
   * DC-21 D6: the endpoint this session DIALED (scheduler/connectSync path
   * only; undefined for inbound sessions). Recorded into the peers table as
   * the last-known endpoint ONLY after a successful authenticated session.
   */
  dialEndpoint?: { host: string; port: number };
}

function evictOldest(set: Set<Socket>, max: number, reset: boolean): void {
  while (set.size > max) {
    const oldest = set.values().next().value as Socket;
    set.delete(oldest);
    if (reset) oldest.resetAndDestroy();
    else oldest.destroy();
  }
}

/** TD-108: connections this device dialed, finished, and waiting for the peer to close. Same bound as on a listener. */
const dialedFinished = new Set<Socket>();

/**
 * Listen for inbound Noise_XX RESPONDER sessions on `port`.
 * `onSession` is invoked per authenticated connection with a RAW cipher
 * handle plus ready-made SyncMessage and JSON channels over it.
 */
export function serveSync(
  identitySeed: Uint8Array,
  port: number,
  onSession: (s: InboundSession) => void,
): Promise<{ actualPort: number; close(): void }> {
  // DC-05 B.17: every accepted socket is in ONE counted state. UNAUTHENTICATED (handshake not finished): at most 16, a
  // 17th destroys the OLDEST (so 16 idle strangers cannot lock legitimate peers out), and each has a deadline (TD-060).
  // ACTIVE: bounded by the session cap of the sync manager. FINISHED-AND-WAITING (our drain completed and our FIN left):
  // at most 32, a 33rd destroys the oldest, and only after its drain, so no message of ours is cut.
  const unauthenticated = new Set<Socket>();
  const finishedWaiting = new Set<Socket>();
  // `reset`: an unauthenticated stranger has been sent nothing, so a reset loses nothing and the peer sees the end at
  // once even when it keeps its own half open. A finished-and-waiting socket already sent its FIN and its last data:
  // it is closed plainly so that nothing in flight to the peer is discarded.
  const server: Server = createServer((sock) => {
    unauthenticated.add(sock);
    evictOldest(unauthenticated, MAX_UNAUTHENTICATED, true);
    sock.once("close", () => {
      unauthenticated.delete(sock);
      finishedWaiting.delete(sock);
    });
    // TD-060: the dialing side gives up after the same time, so no honest connection is cut.
    const deadline = setTimeout(() => sock.destroy(), SYNC_IDLE_TIMEOUT_MS);
    sock.once("close", () => clearTimeout(deadline));
    void (async () => {
      try {
        const inner = socketFraming(sock, HANDSHAKE_FRAMES_RESPONDER);
        const raw = await handshakeOverTransport(
          "responder",
          inner,
          identitySeed,
        );
        clearTimeout(deadline);
        unauthenticated.delete(sock); // authenticated: now an ACTIVE session
        onSession({
          raw,
          transport: new NoiseSessionTransport(
            raw.sendCipher,
            raw.receiveCipher,
            raw.handshakeHash(),
            raw.remoteStaticKey(),
            raw.inbound,
            raw.outbound,
            "responder",
            undefined,
            raw,
          ),
          json: makeJsonChannel(raw),
          ...closers(sock, raw, inner.stopIntake, () => {
            if (sock.destroyed) return;
            finishedWaiting.add(sock);
            evictOldest(finishedWaiting, MAX_FINISHED_WAITING, false);
          }),
        });
      } catch (err) {
        if (err instanceof IncompatibleVersionError && !sock.destroyed) {
          console.error(
            "[tide] refused a connection: the other device runs an incompatible version of Tide",
          );
          // One plaintext refusal frame naming our version, then close; the
          // dialer treats it as proof of a version mismatch (DC-08 C.8).
          const stop = (): void => {
            sock.destroy();
          };
          sock.once("finish", stop);
          void refusalSender(sock).catch(stop);
          return;
        }
        // Fail-closed: any handshake error kills the socket, no plaintext path.
        sock.destroy();
      }
    })();
  });

  server.maxConnections = MAX_LISTENER_CONNECTIONS; // a descriptor backstop: 16 + 16 + 32
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      const addr = server.address();
      const actualPort =
        typeof addr === "object" && addr !== null ? addr.port : port;
      resolve({ actualPort, close: () => server.close() });
    });
  });
}

/** Outbound session to a peer: connect TCP, run Noise_XX INITIATOR. */
export async function connectSync(
  identitySeed: Uint8Array,
  host: string,
  port: number,
  /** TD-116: aborting closes the socket of an attempt whose caller no longer waits. */
  signal?: AbortSignal,
): Promise<InboundSession> {
  signal?.throwIfAborted(); // an attempt given up before it started opens no socket
  if (!network.wifi) throw new Error(NO_NETWORK_TEXT); // the one choke point of every outgoing connection
  dialSockets++;
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect({ host, port }, () => resolve(s));
    s.once("error", reject);
    signal?.addEventListener("abort", () => s.destroy(new Error("connection attempt given up")), { once: true });
  });
  const inner = socketFraming(sock, HANDSHAKE_FRAMES_INITIATOR);
  let raw: RawSessionHandle;
  try {
    raw = await handshakeOverTransport("initiator", inner, identitySeed);
  } catch (err) {
    if (err instanceof IncompatibleVersionError) {
      console.error(
        `[tide] could not sync with ${host}:${port}: the other device runs an incompatible version of Tide`,
      );
    }
    sock.destroy();
    throw err;
  }
  return {
    raw,
    transport: new NoiseSessionTransport(
      raw.sendCipher,
      raw.receiveCipher,
      raw.handshakeHash(),
      raw.remoteStaticKey(),
      raw.inbound,
      raw.outbound,
      "initiator",
      undefined,
      raw,
    ),
    json: makeJsonChannel(raw),
    ...closers(sock, raw, inner.stopIntake, () => {
      if (sock.destroyed) return;
      dialedFinished.add(sock);
      sock.once("close", () => dialedFinished.delete(sock));
      evictOldest(dialedFinished, MAX_FINISHED_WAITING, false);
    }),
  };
}

// ---------------------------------------------------------------------------
// JSON channel over a raw session (pairing ceremony framing)
// ---------------------------------------------------------------------------

export interface JsonChannel {
  send(obj: unknown): Promise<void>;
  receive(): Promise<unknown>;
  /**
   * DC-05 Appendix B.3/B.4: receive ONE small frame (the pairing proof).
   * The ciphertext is capped at `maxCipherBytes` BEFORE decryption; an
   * oversize, undecryptable or non-JSON frame and a closed channel all give
   * { ok: false } without throwing and without any text derived from the
   * frame (a JSON.parse error message can echo its input).
   */
  receiveBounded(maxCipherBytes: number): Promise<{ ok: true; value: unknown } | { ok: false }>;
}

/** Set to log channel lifecycle (debug). */
export const JSON_CHANNEL_DEBUG = false;
function jdbg(m: string): void {
  if ((globalThis as { __TIDE_JDBG?: boolean }).__TIDE_JDBG)
    console.error("[json]", m);
}

/**
 * VB-9 / TR-B10: the debug trace shows the SHAPE of a frame only (its
 * top-level keys and serialized length), never a value. Pairing frames
 * carry the proof and the code's identity; values stay out of the trace.
 */
export function describeFrame(obj: unknown, serializedLength: number): string {
  const shape =
    typeof obj === "object" && obj !== null && !Array.isArray(obj)
      ? `keys=[${Object.keys(obj).join(",")}]`
      : `type=${obj === null ? "null" : Array.isArray(obj) ? "array" : typeof obj}`;
  return `${shape} len=${serializedLength}`;
}

/**
 * JSON-per-frame codec over a raw Noise session. Every frame is AEAD
 * encrypted/decrypted by the same cipher states the engine path uses —
 * no plaintext route exists.
 */
function makeJsonChannel(raw: RawSessionHandle): JsonChannel {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let dead = false;
  const kill = (): void => {
    dead = true;
    try { raw.sendCipher.free(); raw.receiveCipher.free(); } catch {}
  };
  return {
    async send(obj: unknown): Promise<void> {
      const text = JSON.stringify(obj);
      jdbg("send " + describeFrame(obj, text.length));
      if (dead) throw new Error("json channel dead");
      const frame = raw.sendCipher.EncryptWithAd(
        new Uint8Array(0),
        enc.encode(text),
      );
      raw.outbound.push(frame);
    },
    async receive(): Promise<unknown> {
      if (dead) { jdbg("receive on dead"); throw new Error("json channel dead"); }
      const frame = await raw.inbound.receive();
      if (frame === null) { jdbg("receive -> null (closed)"); return null; }
      let plain: Uint8Array;
      try {
        plain = raw.receiveCipher.DecryptWithAd(new Uint8Array(0), frame);
      } catch (err) {
        kill();
        throw new Error(`json channel decrypt failed (fail-closed): ${String(err)}`);
      }
      const text = dec.decode(plain);
      const obj = JSON.parse(text) as unknown;
      jdbg("receive ok " + describeFrame(obj, text.length));
      return obj;
    },
    async receiveBounded(maxCipherBytes: number): Promise<{ ok: true; value: unknown } | { ok: false }> {
      if (dead) return { ok: false };
      const frame = await raw.inbound.receive();
      if (frame === null) { jdbg("receive -> null (closed)"); return { ok: false }; }
      if (frame.length > maxCipherBytes) {
        jdbg(`receive oversize len=${frame.length}`);
        kill();
        return { ok: false };
      }
      let text: string;
      try {
        text = dec.decode(raw.receiveCipher.DecryptWithAd(new Uint8Array(0), frame));
      } catch {
        jdbg("receive decrypt failed");
        kill();
        return { ok: false };
      }
      try {
        const obj = JSON.parse(text) as unknown;
        jdbg("receive ok " + describeFrame(obj, text.length));
        return { ok: true, value: obj };
      } catch {
        jdbg(`receive not json len=${text.length}`);
        return { ok: false };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Pairing payload convenience (DC-05 §5.1)
// ---------------------------------------------------------------------------

/**
 * Build this device's code fields except the nonce and the secret — both
 * are per-offer state owned by the offer (DC-05 §5.1a, Appendix B.2).
 */
export function makePairingPayload(
  identity: DeviceIdentity,
  port: number,
): {
  v: 2;
  device_id: string;
  public_key: string;
  connect: { ip: string; port: number };
} {
  return {
    v: 2,
    device_id: identity.deviceId,
    public_key: Buffer.from(identity.publicKey).toString("base64"),
    connect: { ip: network.ipv4 ?? localIpHint(), port },
    // DC-28 P5: no "name" — the code travels through screens/clipboards.
  };
}

/** Best-effort LAN address hint (first non-internal IPv4). */
function localIpHint(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}
