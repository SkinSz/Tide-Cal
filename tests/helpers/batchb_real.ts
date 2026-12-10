// Shared rig for the batch B tests (design B section 5). Not a test file. Written by the independent test author.
//
// FIXED NAMES the builder must implement (SEAMS.md B-L). All exist ONLY in a `--debug-seams` bundle
// (dist/stepb/<tag>/sidecar.mjs); a release bundle ignores the environment entirely.
//   TIDE_LIMIT_RECORD_BYTES        MAX_RECORD_BYTES            (default 131072)
//   TIDE_LIMIT_TITLE               event title, UTF-16 units   (default 500)
//   TIDE_LIMIT_NOTES               event notes                 (default 5000)
//   TIDE_LIMIT_ORIGIN_BYTES        per-origin allowance        (default 288 MiB, confirmed)
//   TIDE_LIMIT_GLOBAL_BYTES        global ceiling              (default 2.25 GiB, confirmed)
//   TIDE_LIMIT_UNATTRIBUTED_BYTES  bucket per delivering peer  (default 1 MiB)
//   TIDE_LIMIT_HAYWIRE_COUNT       runaway count               (default 100000)
//   TIDE_LIMIT_HAYWIRE_WINDOW_MS   runaway window              (default 86400000)
//   TIDE_TEST_FAIL_ENGINE_CREATE   integer n: the next n inbound sessions throw inside createSyncEngine
//                                  (fault injection for design test 12; also debug bundle only)
// Other names this rig assumes of the product (also to be implemented):
//   device_info.device_clock_keys  number of keys of device_clock (design 2.2.7, the "status the shell reads")
//   stderr line at start-up: "[tide] WARNING: this device's list of other devices holds <N> entries" (N > 500)
//   stderr line of the runaway rule: "runaway check skipped: clock went backwards"
//   start-up audit lines: "[tide] audit: runaway would trip at number <N> (origin <short id>)" /
//                         "[tide] audit: runaway would not trip (origin <short id>)" /
//                         "[tide] audit: backward clock spans <n> (origin <short id>)"
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { RealSidecar, REPO_ROOT } from "../real_sidecar.ts";
import { openDb, q, sleep, startAgain, stopKeep } from "./stepb_real.ts";
import { generateIdentity, type DeviceIdentity } from "../../src/security/identity.ts";
import { NoiseSessionTransport, handshakeOverTransport, type RawSessionHandle } from "../../src/network/noise_transport.ts";
import type { SyncMessage } from "../../src/sync/sync_engine.ts";

export { q, sleep, openDb, stopKeep, startAgain };
export const MiB = 1024 * 1024;
export const KiB = 1024;

// ---------------------------------------------------------------------------------------------
// debug bundle and limit overrides

export function buildDebugBundle(tag: string): string {
  const dir = join(REPO_ROOT, "dist", "stepb", tag);
  rmSync(dir, { recursive: true, force: true });
  const outfile = join(dir, "sidecar.mjs");
  const r = spawnSync("npm", ["run", "--silent", "sidecar:build", "--", "--debug-seams", `--outfile=${outfile}`], { cwd: REPO_ROOT, encoding: "utf8" });
  if (r.status !== 0 || !existsSync(outfile)) throw new Error(`debug build failed (exit ${r.status}): ${r.stdout}${r.stderr}`);
  return outfile;
}
export const removeDebugBundle = (tag: string): void => rmSync(join(REPO_ROOT, "dist", "stepb", tag), { recursive: true, force: true });

export interface Limits {
  RECORD_BYTES?: number;
  TITLE?: number;
  NOTES?: number;
  ORIGIN_BYTES?: number;
  GLOBAL_BYTES?: number;
  UNATTRIBUTED_BYTES?: number;
  HAYWIRE_COUNT?: number;
  HAYWIRE_WINDOW_MS?: number;
}
export function limitEnv(l: Limits): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(l)) if (v !== undefined) env[`TIDE_LIMIT_${k}`] = String(v);
  return env;
}
/** A started (not yet ready) real device; `limits` and `env` need a debug bundle. */
export function mkDev(name: string, bundle: string, all: RealSidecar[], limits: Limits = {}, env: NodeJS.ProcessEnv = {}): RealSidecar {
  const s = new RealSidecar(name, bundle, 0, { TZ: "Europe/Berlin", TIDE_REMINDER_TICK_MS: "300", ...limitEnv(limits), ...env });
  all.push(s);
  s.start();
  return s;
}
export async function readyAll(ds: RealSidecar[]): Promise<void> {
  for (const d of ds) await d.ready();
}
/** Restart a device on its own folder with other limits (variables not named keep their value). */
export async function restartWith(d: RealSidecar, limits: Limits, env: NodeJS.ProcessEnv = {}): Promise<void> {
  await d.restart({ ...limitEnv(limits), ...env });
}

// ---------------------------------------------------------------------------------------------
// reading a device

export const rssBytes = (pid: number): number => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024;
export const fdCount = (pid: number): number => readdirSync(`/proc/${pid}/fd`).length;
export const count = (d: RealSidecar, table: string, where = "1=1", ...args: unknown[]): number =>
  q<{ n: number }>(d, `SELECT COUNT(*) n FROM ${table} WHERE ${where}`, ...args)[0]!.n;
export const countOrigin = (d: RealSidecar, origin: string): number => count(d, "changes", "device_id = ?", origin);
export const maxSeq = (d: RealSidecar, origin: string): number =>
  q<{ m: number }>(d, "SELECT COALESCE(MAX(local_seq),0) m FROM changes WHERE device_id = ?", origin)[0]!.m;
export const hasTable = (d: RealSidecar, name: string): boolean => q(d, "SELECT 1 FROM sqlite_master WHERE name = ?", name).length > 0;
export const refusals = (d: RealSidecar): Array<{ origin: string; kind: string; since_ms: number; refused: number; trip_seq: number | null }> =>
  hasTable(d, "producer_refusals") ? q(d, "SELECT origin, kind, since_ms, refused, trip_seq FROM producer_refusals ORDER BY origin") : [];
export const markOf = (d: RealSidecar, origin: string) => refusals(d).find((r) => r.origin === origin);
export const logText = (d: RealSidecar): string => d.stderr.join("\n");
export const quarantineOf = (d: RealSidecar, origin: string): any[] =>
  q(d, "SELECT * FROM quarantine WHERE json_valid(raw_record) AND json_extract(raw_record,'$.device_id') = ? ORDER BY quarantine_id", origin);

/** The counted-bytes formula of design 2.2.5 / DC-07 amendment G.5, written once more here as an independent oracle. */
export function recountBytes(d: RealSidecar): Map<string, number> {
  const m = new Map<string, number>();
  const add = (k: string, n: number): void => void m.set(k, (m.get(k) ?? 0) + n);
  const L = (c: string): string => `length(CAST(${c} AS BLOB))`;
  for (const r of q<{ k: string; n: number }>(
    d,
    `SELECT device_id k, SUM(${L("payload")} + ${L("causality_clock")} + ${L("change_id")} + ${L("entity_id")} + ${L("field_path")} + 64) n FROM changes GROUP BY device_id`,
  ))
    add(r.k, r.n);
  for (const r of q<{ k: string; n: number }>(d, `SELECT device_id k, SUM(${L("record_payload")} + 64) n FROM pending_changes GROUP BY device_id`)) add(r.k, r.n);
  if (hasTable(d, "producer_bytes")) {
    for (const r of q<{ k: string; n: number }>(d, `SELECT charged_to k, SUM(${L("raw_record")} + 64) n FROM quarantine WHERE charged_to IS NOT NULL GROUP BY charged_to`)) add(r.k, r.n);
  }
  let all = 0;
  for (const v of m.values()) all += v;
  m.set("*all", all);
  return m;
}
export const storedBytes = (d: RealSidecar): Map<string, number> => new Map(q<{ origin: string; bytes: number }>(d, "SELECT origin, bytes FROM producer_bytes").map((r) => [r.origin, r.bytes]));
export function expectCountersExact(d: RealSidecar): string[] {
  const want = recountBytes(d);
  const have = storedBytes(d);
  const bad: string[] = [];
  for (const [k, v] of want) if ((have.get(k) ?? 0) !== v) bad.push(`${k}: stored ${have.get(k) ?? "none"} recount ${v}`);
  for (const [k, v] of have) if (!want.has(k) && v !== 0) bad.push(`${k}: stored ${v} recount none`);
  return bad;
}

/** What a user sees of the last session with a paired device. */
export async function lastSyncOf(d: RealSidecar, peerId: string): Promise<any> {
  const r = await d.rpc("list_paired_devices");
  return r.devices.find((x: any) => x.device_id === peerId);
}
/** One dial; a failure is returned, never thrown. */
export async function dial(dialer: RealSidecar, peer: RealSidecar, port: number = peer.port): Promise<{ ok: boolean; error?: string; result?: any }> {
  try {
    const { announce } = await import("../real_sidecar.ts");
    await announce(dialer, peer, port);
    return { ok: true, result: await dialer.rpc("sync_now", { device_id: peer.deviceId }, 120_000) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
/** Sync until nothing changes (bounded rounds) between a line of devices, in both directions. */
export async function rounds(pairs: Array<[RealSidecar, RealSidecar]>, n = 3): Promise<void> {
  for (let i = 0; i < n; i++) for (const [x, y] of pairs) { await dial(x, y); await dial(y, x); }
}

// ---------------------------------------------------------------------------------------------
// records and planting (a STOPPED origin's database gets records no real instance can produce, makeClaim pattern)

export interface Rec {
  change_id: string;
  device_id: string;
  local_seq: number;
  entity_id: string;
  entity_type: string;
  field_path: string;
  operation: string;
  payload: any;
  hlc_timestamp: number;
  causality_clock: Record<string, number>;
  schema_version: number;
}
const T_EV = Date.UTC(2028, 0, 3, 9);
/** A small valid honest record: the creation of its own event (no dependency on any other change). */
export function evRec(origin: string, seq: number, hlc: number, o: { title?: string; description?: string; extraClock?: Record<string, number>; tag?: string } = {}): Rec {
  return {
    change_id: `${origin}:${seq}`,
    device_id: origin,
    local_seq: seq,
    entity_id: `evt-${o.tag ?? "p"}-${origin.slice(2, 10)}-${seq}`,
    entity_type: "event",
    field_path: "event",
    operation: "set",
    payload: { value: { title: o.title ?? `p${seq}`, description: o.description ?? "", startMs: T_EV + seq * 60_000, endMs: T_EV + seq * 60_000 + 30_000, allDay: false } },
    hlc_timestamp: hlc,
    causality_clock: { ...(o.extraClock ?? {}), [origin]: seq },
    schema_version: 1,
  };
}
/** Well-formed invented device ids (id format of DC-01 3.5 a). */
export const fakeId = (n: number | string): string => "d-" + createHash("sha256").update(`tide-fake-device|${n}`).digest("hex");

/** Insert records into a STOPPED device's database as stored changes (device_clock follows). */
export function plantChanges(d: RealSidecar, recs: Rec[]): void {
  const db: Database.Database = openDb(d, false);
  try {
    const ins = db.prepare(
      "INSERT INTO changes (change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload, hlc_timestamp, causality_clock, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    );
    const clk = db.prepare("INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?) ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)");
    db.transaction(() => {
      for (const r of recs) {
        ins.run(r.change_id, r.device_id, r.local_seq, r.entity_id, r.entity_type, r.field_path, r.operation, JSON.stringify(r.payload), r.hlc_timestamp, JSON.stringify(r.causality_clock), r.schema_version);
        clk.run(r.device_id, r.local_seq);
      }
    })();
  } finally {
    db.close();
  }
}
/** Plant `n` honest records numbered from the origin's current maximum + 1 with hlc(i) (i = 1-based position in this run). */
export function plantStream(d: RealSidecar, origin: string, n: number, hlcOf: (i: number, seq: number) => number, o: { startSeq?: number; extraClock?: Record<string, number> } = {}): number {
  const start = o.startSeq ?? ((q<{ m: number }>(d, "SELECT COALESCE(MAX(local_seq),0) m FROM changes WHERE device_id = ?", origin)[0]!.m) + 1);
  const recs: Rec[] = [];
  for (let i = 1; i <= n; i++) recs.push(evRec(origin, start + i - 1, hlcOf(i, start + i - 1), { extraClock: o.extraClock }));
  plantChanges(d, recs);
  return start + n - 1;
}
/** Plant a record as a SET-ASIDE original (quarantine row) in a stopped device. */
export function plantQuarantine(d: RealSidecar, raw: unknown, reason = "invalid_change_record:invalid entity_type bogus", sender = ""): void {
  const db = openDb(d, false);
  try {
    const hasCols = db.prepare("SELECT 1 FROM pragma_table_info('quarantine') WHERE name = 'origin_device_id'").get() !== undefined;
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    const rec = typeof raw === "string" ? undefined : (raw as any);
    db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record) VALUES (?,?,?,?)").run(reason, Date.now(), sender, text);
    if (hasCols && rec && typeof rec.device_id === "string" && Number.isInteger(rec.local_seq)) {
      db.prepare("UPDATE quarantine SET origin_device_id = ?, origin_seq = ?, charged_to = ? WHERE quarantine_id = last_insert_rowid()").run(rec.device_id, rec.local_seq, rec.device_id);
    }
  } finally {
    db.close();
  }
}

/** Independent oracle of the runaway rule (design 2.2.8): lowest s (1-based number) with 0 <= h[s]-h[s-C] < W, or null. */
export function oracleTrip(hlc: (s: number) => number | undefined, n: number, C: number, W: number, fallback = 16): number | null {
  const at = (s: number): number | undefined => {
    for (let k = 0; k <= fallback; k++) {
      const v = hlc(s - k);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  for (let s = C + 1; s <= n; s++) {
    const h = hlc(s);
    const h0 = at(s - C);
    if (h === undefined || h0 === undefined) continue;
    const d = h - h0;
    if (d >= 0 && d < W) return s;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// scripted peers (a generated identity that is inserted as a trusted `peers` row before it connects)

export class Scripted {
  readonly ident: DeviceIdentity = generateIdentity();
  get id(): string { return this.ident.deviceId; }
  get seed(): Uint8Array { return this.ident.privateKey; }
}
/** Make the scripted identities trusted peers of `target` (stop, write the `peers` rows, start again). */
export async function trustScripted(target: RealSidecar, peers: Scripted[]): Promise<void> {
  await stopKeep(target);
  const db = openDb(target, false);
  const ins = db.prepare("INSERT OR REPLACE INTO peers (device_id, public_key, display_name, paired_at, status, last_known_clock) VALUES (?,?,?,?, 'trusted', '{}')");
  for (const p of peers) ins.run(p.id, Buffer.from(p.ident.publicKey), "", Date.now());
  db.close();
  await startAgain(target);
}

export interface Range { device_id: string; lo: number; hi: number }
export type ServeFn = (ranges: Range[]) => Array<{ range: Range; records: unknown[] }>;
export interface ScriptOpts {
  announce?: Record<string, number>;
  deviceClock?: Record<string, number>;
  serve?: ServeFn;
  /** records per CHANGES_BATCH message */
  perBatch?: number;
  /** after the exchange keep the connection open (a finished-and-waiting or active socket) */
  holdOpen?: boolean;
  /** do not ACK and do not read on after the target's HELLO: the session stays active */
  stallAfterHello?: boolean;
  /** shuffle the order of the batches inside one answer (forces buffering through pending_changes) */
  shuffleBatches?: boolean;
  /** give up after this many ms (test harness bound, never product behaviour) */
  maxMs?: number;
  /** build the JSON text of a CHANGES_BATCH from its records (so a record that JSON.stringify cannot print, e.g. 20,000 levels deep, can be sent) */
  batchText?: (requestId: number, records: unknown[]) => string;
}
/** Send already-built JSON text as one SyncMessage: same fragmenting, cipher and queue as NoiseSessionTransport.send, without JSON.stringify. */
export function sendJsonText(session: ScriptSession, text: string): void {
  const frag = (session.transport as any).fragmenter as { split(b: Uint8Array): Uint8Array[] };
  const frames = frag.split(new TextEncoder().encode(text)).map((p) => session.raw.sendCipher.EncryptWithAd(new Uint8Array(0), p));
  for (const f of frames) session.raw.outbound.push(f);
}
/** A Noise session of a scripted peer over a socket that stays half-open when the target ends its side (like a client
 *  that has not closed yet): the target's finished-and-waiting state is therefore observable. */
export interface ScriptSession {
  sock: Socket;
  transport: NoiseSessionTransport;
  raw: RawSessionHandle;
  /** the target's FIN or an error arrived on the socket */
  ended(): boolean;
  /** an error code seen on the socket (ECONNRESET ...), "" while none */
  lastError(): string;
  /** flush what we queued, then end our side */
  done(): Promise<void>;
  destroy(): void;
}
export async function openSession(port: number, seed: Uint8Array): Promise<ScriptSession> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port, allowHalfOpen: true }, () => resolve(s));
    s.once("error", reject);
  });
  let ended = false, err = "";
  sock.on("end", () => (ended = true));
  sock.on("close", () => (ended = true));
  sock.on("error", (e: NodeJS.ErrnoException) => { ended = true; err = e.code ?? String(e); });
  const raw = await handshakeOverTransport("initiator", framer(sock), seed);
  const transport = new NoiseSessionTransport(raw.sendCipher, raw.receiveCipher, raw.handshakeHash(), raw.remoteStaticKey(), raw.inbound, raw.outbound, "initiator", undefined, raw);
  return {
    sock, transport, raw,
    ended: () => ended,
    lastError: () => err,
    done: async () => { try { await raw.drain(); } catch { /* closed */ } sock.end(); },
    destroy: () => sock.destroy(),
  };
}

export interface ScriptResult {
  received: SyncMessage[];
  session: ScriptSession | null;
  error?: string;
  requests: Range[][];
}
export async function runScripted(target: RealSidecar, peer: Scripted, o: ScriptOpts = {}): Promise<ScriptResult> {
  const res: ScriptResult = { received: [], session: null, requests: [] };
  let session: ScriptSession;
  try {
    session = await openSession(target.port, peer.seed);
  } catch (e) {
    res.error = `connect: ${e instanceof Error ? e.message : String(e)}`;
    return res;
  }
  res.session = session;
  const t = session.transport;
  const deadline = Date.now() + (o.maxMs ?? 120_000);
  try {
    await t.send({ v: 1, type: "HELLO", device_clock: o.deviceClock ?? o.announce ?? {}, servable_upto: o.announce ?? {} });
    for (;;) {
      if (Date.now() > deadline) { res.error = "script bound reached"; break; }
      const m = await t.receive();
      if (m === null) break;
      res.received.push(m);
      if (m.type === "HELLO" && o.stallAfterHello === true) break;
      if (m.type === "CHANGES_REQUEST") {
        res.requests.push(m.ranges);
        const answered = (o.serve ?? ((rs) => rs.map((range) => ({ range, records: [] }))))(m.ranges);
        let batches: unknown[][] = [];
        const per = o.perBatch ?? 200;
        for (const a of answered) for (let i = 0; i < a.records.length; i += per) batches.push(a.records.slice(i, i + per));
        if (o.shuffleBatches === true) batches = shuffleDet(batches);
        for (const b of batches) {
          if (o.batchText) sendJsonText(session, o.batchText(m.request_id, b));
          else await t.send({ v: 1, type: "CHANGES_BATCH", request_id: m.request_id, changes: b as any });
        }
        await t.send({
          v: 1,
          type: "CHANGES_END",
          request_id: m.request_id,
          ranges: answered.map((a) => ({
            device_id: a.range.device_id, lo: a.range.lo, hi: a.range.hi,
            served_upto: a.records.length === 0 ? a.range.lo - 1 : Math.max(...(a.records as any[]).map((r) => r.local_seq)),
            count: a.records.length,
          })),
        });
      }
      if (m.type === "CHANGES_ACK") {
        await t.send({ v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true });
        break;
      }
    }
  } catch (e) {
    res.error = e instanceof Error ? e.message : String(e);
  }
  if (o.holdOpen !== true && o.stallAfterHello !== true) { try { await session.done(); } catch { /* closed */ } }
  return res;
}
function shuffleDet<T>(a: T[]): T[] {
  const out = a.slice();
  let s = 12345;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
/** A ServeFn that serves records generated for fake/real origin streams: gen(origin, seq) -> record. */
export function serveStreams(gen: (origin: string, seq: number) => unknown | undefined): ServeFn {
  return (ranges) => ranges.map((range) => {
    const records: unknown[] = [];
    for (let s = range.lo; s <= range.hi; s++) { const r = gen(range.device_id, s); if (r === undefined) break; records.push(r); }
    return { range, records };
  });
}

/** Raw socket + Noise handshake with any key (unpaired strangers, idle trusted peers that never speak). */
export function framer(sock: Socket) {
  let buf = Buffer.alloc(0);
  const queue: Buffer[] = [];
  let waiter: ((b: Buffer | null) => void) | null = null;
  let ended = false;
  sock.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const l = buf.readUInt32BE(0);
      if (buf.length < 4 + l) break;
      const f = Buffer.from(buf.subarray(4, 4 + l));
      buf = buf.subarray(4 + l);
      if (waiter) { const w = waiter; waiter = null; w(f); } else queue.push(f);
    }
  });
  sock.on("end", () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
  sock.on("close", () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
  sock.on("error", () => {});
  return {
    async send(f: Uint8Array) {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(f.length);
      sock.write(Buffer.concat([h, f]));
    },
    async receive() {
      if (queue.length) return new Uint8Array(queue.shift()!);
      if (ended) return null;
      return new Promise<Uint8Array | null>((r) => (waiter = (b) => r(b && new Uint8Array(b))));
    },
  };
}
export interface Raw { sock: Socket; closed: () => boolean; reset: () => boolean; ended: () => boolean; lastError: () => string }
export function openRaw(port: number): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port, allowHalfOpen: true }, () => {
      let closed = false, reset = false, ended = false, err = "";
      sock.on("close", () => (closed = true));
      sock.on("end", () => (ended = true));
      sock.on("error", (e: NodeJS.ErrnoException) => { err = e.code ?? String(e); if (e.code === "ECONNRESET") reset = true; });
      sock.on("data", () => {});
      resolve({ sock, closed: () => closed, reset: () => reset, ended: () => ended, lastError: () => err });
    });
    sock.once("error", reject);
  });
}
/** Open a socket and complete the Noise handshake with `seed` (any key), then return the socket, silent from there. */
export async function openHandshaken(port: number, seed: Uint8Array): Promise<Raw> {
  const r = await new Promise<Raw>((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port, allowHalfOpen: true }, () => {
      let closed = false, reset = false, ended = false, err = "";
      sock.on("close", () => (closed = true));
      sock.on("end", () => (ended = true));
      sock.on("error", (e: NodeJS.ErrnoException) => { err = e.code ?? String(e); if (e.code === "ECONNRESET") reset = true; });
      resolve({ sock, closed: () => closed, reset: () => reset, ended: () => ended, lastError: () => err });
    });
    sock.once("error", reject);
  });
  await handshakeOverTransport("initiator", framer(r.sock), seed);
  r.sock.on("data", () => {});
  return r;
}

// ---------------------------------------------------------------------------------------------
// metered relay: counts bytes per direction and can throttle (design 5, "meteredRelay")

export interface MeteredRelay {
  port: number;
  bytes: { toTarget: number; fromTarget: number };
  conns(): number;
  close(): void;
}
export async function meteredRelay(target: () => number, o: { bytesPerSecFromTarget?: number; bytesPerSecToTarget?: number } = {}): Promise<MeteredRelay> {
  const st = { toTarget: 0, fromTarget: 0 };
  let n = 0;
  const socks = new Set<Socket>();
  const pipeThrottled = (src: Socket, dst: Socket, key: "toTarget" | "fromTarget", rate: number | undefined): void => {
    let free = 0;
    let lastWrite = Promise.resolve();
    src.on("data", (c: Buffer) => {
      st[key] += c.length;
      if (!rate) { if (!dst.destroyed) dst.write(c); return; }
      const now = Date.now();
      free = Math.max(free, now) + (c.length / rate) * 1000;
      const at = free;
      lastWrite = lastWrite.then(() => new Promise<void>((res) => setTimeout(() => { if (!dst.destroyed) dst.write(c); res(); }, Math.max(0, at - Date.now()))));
    });
    src.on("end", () => { void lastWrite.then(() => dst.end()); });
  };
  const srv: Server = createServer((down) => {
    n++;
    socks.add(down);
    const up = connect({ host: "127.0.0.1", port: target() });
    socks.add(up);
    pipeThrottled(down, up, "toTarget", o.bytesPerSecToTarget);
    pipeThrottled(up, down, "fromTarget", o.bytesPerSecFromTarget);
    const end = (): void => { down.destroy(); up.destroy(); };
    down.on("error", end); up.on("error", end);
    down.on("close", () => up.destroy()); up.on("close", () => down.destroy());
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as { port: number }).port,
    bytes: st,
    conns: () => n,
    close: () => { for (const s of socks) s.destroy(); srv.close(); },
  };
}

export async function waitUntil(fn: () => boolean | Promise<boolean>, ms: number, what: string, every = 150): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(every); }
  if (!(await fn())) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
}

// ---------------------------------------------------------------------------------------------
// flood: a scripted peer that announces many origins and answers the first request with batches as fast as the
// socket takes them (valid, unsolicited-free data: every record is a real small honest record)

/** stalledAtBytes: bytes the socket had accepted when the sender first had to wait more than 2 s for a drain (undefined = never stalled). */
export interface FloodResult { written: number; records: number; ms: number; stoppedBy: "budget" | "time" | "closed"; error?: string; stalledAtBytes?: number }
export async function floodSession(
  session: ScriptSession,
  origins: string[],
  o: { budgetBytes: number; maxMs: number; perBatch?: number; onTick?: () => void; live?: { written: number; records: number } },
): Promise<FloodResult> {
  const t = session.transport;
  const per = o.perBatch ?? 250;
  const upto = 100_000;
  const announce: Record<string, number> = Object.fromEntries(origins.map((x) => [x, upto]));
  await t.send({ v: 1, type: "HELLO", device_clock: announce, servable_upto: announce });
  let reqId = 0;
  for (;;) {
    const m = await t.receive();
    if (m === null) return { written: 0, records: 0, ms: 0, stoppedBy: "closed" };
    if (m.type === "CHANGES_REQUEST") { reqId = m.request_id; break; }
  }
  const t0 = Date.now();
  const next = new Map<string, number>(origins.map((x) => [x, 1]));
  let written = 0, records = 0, i = 0;
  let stalledAtBytes: number | undefined;
  try {
    for (;;) {
      if (written >= o.budgetBytes) return { written, records, ms: Date.now() - t0, stoppedBy: "budget", stalledAtBytes };
      if (Date.now() - t0 > o.maxMs) return { written, records, ms: Date.now() - t0, stoppedBy: "time", stalledAtBytes };
      if (session.ended()) return { written, records, ms: Date.now() - t0, stoppedBy: "closed", stalledAtBytes };
      const origin = origins[i++ % origins.length]!;
      const from = next.get(origin)!;
      const batch: Rec[] = [];
      for (let s = from; s < from + per; s++) batch.push(evRec(origin, s, 1_800_000_000_000 + s));
      next.set(origin, from + per);
      const msg = { v: 1 as const, type: "CHANGES_BATCH" as const, request_id: reqId, changes: batch as any };
      await t.send(msg);
      written += Buffer.byteLength(JSON.stringify(msg)); // real bytes (the old per*330 under-counted 1.64x)
      records += per;
      if (o.live) { o.live.written = written; o.live.records = records; }
      // honour back-pressure like a real sender (ruling 3a): wait until the socket has drained what it accepted
      const w0 = Date.now();
      while (session.sock.writableNeedDrain && !session.ended() && Date.now() - t0 <= o.maxMs) {
        await new Promise<void>((r) => setTimeout(r, 20));
        if (stalledAtBytes === undefined && Date.now() - w0 > 2000) stalledAtBytes = written;
      }
      o.onTick?.();
    }
  } catch (e) {
    return { written, records, ms: Date.now() - t0, stoppedBy: "closed", error: e instanceof Error ? e.message : String(e), stalledAtBytes };
  }
}
/** Sample a process's RSS every `every` ms until stopped; returns the maximum seen. */
export function sampleRss(pid: number, every = 200): { stop(): number; peak(): number } {
  let peak = rssBytes(pid);
  const h = setInterval(() => { try { peak = Math.max(peak, rssBytes(pid)); } catch { /* gone */ } }, every);
  return { stop: () => (clearInterval(h), peak), peak: () => peak };
}
export const memLines: string[] = [];
export function memLog(label: string, base: number, peak: number, after: number): void {
  const line = `[B51] ${label}: baseline ${(base / MiB).toFixed(0)} MiB, peak ${(peak / MiB).toFixed(0)} MiB, after ${(after / MiB).toFixed(0)} MiB (growth ${((peak - base) / MiB).toFixed(0)} MiB)`;
  memLines.push(line);
  console.log(line);
}

/** All stored records of one origin of a device (read-only; works while the device runs), in number order, as wire records. */
export function loadRecs(d: RealSidecar, origin: string): Rec[] {
  return q<any>(d, "SELECT * FROM changes WHERE device_id = ? ORDER BY local_seq", origin).map((r) => ({
    change_id: r.change_id, device_id: r.device_id, local_seq: r.local_seq, entity_id: r.entity_id, entity_type: r.entity_type,
    field_path: r.field_path, operation: r.operation, payload: JSON.parse(r.payload), hlc_timestamp: r.hlc_timestamp,
    causality_clock: JSON.parse(r.causality_clock), schema_version: r.schema_version,
  }));
}
export const hlcMap = (recs: Rec[]): Map<number, number> => new Map(recs.map((r) => [r.local_seq, r.hlc_timestamp]));
/** A ServeFn over in-memory records of several origins. */
export function serveRecs(by: Record<string, Rec[]>, replace: (r: Rec) => unknown = (r) => r): ServeFn {
  return (ranges) => ranges.map((range) => {
    const all = by[range.device_id] ?? [];
    return { range, records: all.filter((r) => r.local_seq >= range.lo && r.local_seq <= range.hi).map(replace) };
  });
}
export const shortOf = (id: string): string => id.slice(2, 10);
