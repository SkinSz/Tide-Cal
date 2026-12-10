// DC-27 Unpair a Device, batch C amendment (owner 2026-12-10): unpairing cuts ONLY the direct link.
// Rewritten from the mesh-wide version: no records, no cutoffs, no urgent push, no retired option.
// What stays proven here: the local unpair transaction, confirmation, idempotence, gate on all session
// paths, data kept, re-pair refusal of a revoked id, endpoint cleared, block/tally NOT cleared.
// Real seams: real SyncManager instances, real Noise_XX over loopback TCP, real SQLite, real pairing.
// The multi-device sync claims (R1-R6) live in tests/batchc_*.test.ts on built sidecars.
import { endOf } from "./session_helpers.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectSync, loadOrCreateIdentity } from "../src/network/sync_runtime.ts";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import {
  makeSyncDispatcher,
  SyncManager,
  SyncRefusedError,
} from "../src/persistence/bridges/sidecar_server.ts";
import { EndpointCache } from "../src/network/endpoint_bridge.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import {
  createSyncEngine,
  PeerClosedBeforeHelloError,
  type SyncMessage,
  type SyncTransport,
} from "../src/sync/sync_engine.ts";
import { isKnownRevoked } from "../src/security/revocation_store.ts";
import {
  acceptPairingPayload,
  createPairingOffer,
  listTrustedPeers,
  PairingRefusedError,
  REVOKED_REPAIR_MESSAGE,
  sqlPeerStore,
} from "../src/network/pairing_manager.ts";
import { buildSnapshot } from "../src/sync/full_state.ts";
import type { ChangeRecord } from "../src/sync/change_record.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

let root: string;
const live: Dev[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tide-dc27-"));
});
afterEach(() => {
  for (const d of live.splice(0)) {
    try {
      d.mgr.closeListener();
    } catch {
      /* already closed */
    }
    try {
      d.core.db.close();
    } catch {
      /* already closed */
    }
  }
  rmSync(root, { recursive: true, force: true });
});

interface Dev {
  label: string;
  dir: string;
  identity: ReturnType<typeof loadOrCreateIdentity>;
  core: EventCore;
  mgr: SyncManager;
  port: number;
}

function makeDev(label: string, dir?: string): Dev {
  const d = dir ?? mkdtempSync(join(root, label.replace(/\W/g, "") + "-"));
  mkdirSync(d, { recursive: true }); // the shell creates the data dir (create_dir_all)
  const identity = loadOrCreateIdentity(d);
  const core = new EventCore(join(d, "tide.db"), identity.deviceId);
  const mgr = new SyncManager(core, identity);
  const dev = { label, dir: d, identity, core, mgr, port: 0 };
  live.push(dev);
  return dev;
}

async function listen(d: Dev): Promise<number> {
  d.mgr.ensureListener(0);
  for (let i = 0; i < 300 && !d.port; i++) {
    await sleep(10);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    d.port = (d.mgr as any).host?.actualPort ?? 0;
  }
  expect(d.port).toBeGreaterThan(0);
  return d.port;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function addPeer(host: Dev, peer: Dev, status: "trusted" | "revoked" = "trusted"): void {
  host.core.db
    .prepare(
      "INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, ?)",
    )
    .run(peer.identity.deviceId, Buffer.from(peer.identity.publicKey), peer.label, 1, status);
}

function pairAll(...devs: Dev[]): void {
  for (const a of devs) for (const b of devs) if (a !== b) addPeer(a, b);
}

function addEvent(d: Dev, title: string): void {
  const t = Date.UTC(2026, 10, 20, 9);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  d.core.createEvent({ title, description: "", startMs: t, endMs: t + 3_600_000, allDay: false } as any);
}

const titles = (d: Dev): string[] =>
  (d.core.db.prepare("SELECT title FROM events ORDER BY title").all() as Array<{ title: string }>).map(
    (r) => r.title,
  );

const statusOf = (d: Dev, peer: Dev): string | undefined =>
  (
    d.core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(peer.identity.deviceId) as
      | { status: string }
      | undefined
  )?.status;

const totalChanges = (d: Dev): number =>
  (d.core.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;

const count = (d: Dev, sql: string, ...p: unknown[]): number =>
  (d.core.db.prepare(sql).get(...p) as { n: number }).n;

/** Wrap a session's transport so every message type is logged per direction. */
function tap(session: Awaited<ReturnType<typeof connectSync>>, onSend?: (m: SyncMessage) => void) {
  const sent: string[] = [];
  const received: string[] = [];
  const t = session.transport;
  const wrapped: SyncTransport & typeof t = Object.assign(Object.create(t), {
    send: async (m: SyncMessage) => {
      sent.push(m.type);
      onSend?.(m);
      return t.send(m);
    },
    receive: async () => {
      const m = await t.receive();
      received.push(m === null ? "<closed>" : m.type);
      return m;
    },
    close: () => t.close?.(),
  });
  return { session: { ...session, transport: wrapped }, sent, received };
}

/** `from` dials `to` (Sync now path when expected is undefined). */
async function dial(from: Dev, to: Dev, expected?: string) {
  const s = await connectSync(from.identity.privateKey, "127.0.0.1", to.port);
  try {
    return await from.mgr.runEngineSession(s, expected);
  } finally {
    await sleep(150); // the responder's half of the session settles
  }
}

async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(20);
  }
}

function dump(d: Dev, tables: string[]): string {
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    out[t] = (d.core.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all() as Array<
      Record<string, unknown>
    >).map((r) =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? v.toString("hex") : v]),
      ),
    );
  }
  return JSON.stringify(out);
}

const TRUST_TABLES = ["peers", "hard_blocks", "peer_invalid_tally", "pending_changes"];

// ---------------------------------------------------------------------------
// TR-1  gate on all three session paths (+ never-paired key, inbound)
// ---------------------------------------------------------------------------

describe("TR-1 gate on every session path", () => {
  test("TR-1 (a) inbound, (b) Sync now, (c) scheduler: refused after the handshake, zero messages, zero writes on L", { timeout: 60_000 }, async () => {
    const L = makeDev("Linux PC");
    const W = makeDev("Windows PC");
    const stranger = makeDev("Stranger");
    pairAll(L, W);
    addEvent(L, "L-ONLY");
    addEvent(W, "W-ONLY");
    addEvent(stranger, "STRANGER");
    await listen(L);
    await listen(W);
    await listen(stranger);
    await L.mgr.unpairDevice(W.identity.deviceId, true);
    const before = totalChanges(L);
    const dumpBefore = dump(L, [...TRUST_TABLES, "events", "changes"]);

    // (a) inbound: W dials L. L closes after the handshake; W receives nothing.
    const a = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
    const ta = tap(a);
    await expect(W.mgr.runEngineSession(ta.session)).rejects.toBeInstanceOf(PeerClosedBeforeHelloError);
    expect(ta.received).toEqual(["<closed>"]);

    // (b) Sync now from L to W's endpoint: L refuses before sending anything.
    const b = await connectSync(L.identity.privateKey, "127.0.0.1", W.port);
    const tb = tap(b);
    await expect(L.mgr.runEngineSession(tb.session)).rejects.toMatchObject({
      name: "SyncRefusedError",
      decision: "DENY_REVOKED",
    });
    expect(tb.sent).toEqual([]);

    // (c) scheduler path (attributed dial): same refusal, nothing sent.
    const c = await connectSync(L.identity.privateKey, "127.0.0.1", W.port);
    const tc = tap(c);
    await expect(L.mgr.runEngineSession(tc.session, W.identity.deviceId)).rejects.toBeInstanceOf(
      SyncRefusedError,
    );
    expect(tc.sent).toEqual([]);

    // never-paired key on the inbound path: same result.
    const s = await connectSync(stranger.identity.privateKey, "127.0.0.1", L.port);
    const ts = tap(s);
    const eng = createSyncEngine({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: stranger.core.db as any,
      selfDeviceId: stranger.identity.deviceId,
      mutateEntity: makeEntityMutator(),
    });
    await expect(eng.runSession(ts.session.transport)).rejects.toThrow(/expected HELLO, got closed/);
    expect(ts.received).toEqual(["<closed>"]);
    s.done();
    await sleep(300);

    expect(totalChanges(L)).toBe(before);
    expect(dump(L, [...TRUST_TABLES, "events", "changes"])).toBe(dumpBefore);
    expect(titles(L)).toEqual(["L-ONLY"]);
    expect(titles(W)).toEqual(["W-ONLY"]);
    expect(titles(stranger)).toEqual(["STRANGER"]);
  });
});

// ---------------------------------------------------------------------------
// TR-2  atomicity
// ---------------------------------------------------------------------------

test("TR-2 a fault inside the unpair transaction leaves every trust table byte-identical", async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  const w = W.identity.deviceId;
  L.core.db.prepare("UPDATE peers SET last_endpoint_host='10.0.0.9', last_endpoint_port=47471, last_endpoint_seen=5 WHERE device_id=?").run(w);
  L.core.db.prepare("INSERT INTO hard_blocks VALUES (?, 1, 2, 3)").run(w);
  L.core.db.prepare("INSERT INTO peer_invalid_tally VALUES (?, 7, 8)").run(w);
  L.core.db.prepare("INSERT INTO pending_changes VALUES (?, 9, '{}', 1)").run(w);
  const before = dump(L, TRUST_TABLES);
  await expect(
    L.mgr.unpairDevice(w, true, {
      beforeCommit: () => {
        throw new Error("injected fault");
      },
    }),
  ).rejects.toThrow("injected fault");
  expect(dump(L, TRUST_TABLES)).toBe(before);
  expect(statusOf(L, W)).toBe("trusted");
});
// ---------------------------------------------------------------------------
// TR-4  confirmation (sidecar side; the UI state machine is in
// tests/dc27_unpair_ui.test.ts)
// ---------------------------------------------------------------------------

test("TR-4 unpair_device without confirm:true fails and changes nothing", async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  const dispatch = makeSyncDispatcher(L.mgr, L.core, { endpointCache: new EndpointCache() });
  const before = dump(L, TRUST_TABLES);
  for (const args of [
    { device_id: W.identity.deviceId },
    { device_id: W.identity.deviceId, confirm: "true" },
    { device_id: W.identity.deviceId, confirm: 1 },
    { device_id: W.identity.deviceId, confirm: false },
  ]) {
    await expect(Promise.resolve().then(() => dispatch("unpair_device", args))).rejects.toThrow(
      "ERR_CONFIRM: confirm:true required",
    );
  }
  expect(dump(L, TRUST_TABLES)).toBe(before);
  await expect(
    Promise.resolve().then(() => dispatch("unpair_device", { device_id: "d-unknown", confirm: true })),
  ).rejects.toThrow(/^ERR_NOT_PAIRED/);
  expect(dump(L, TRUST_TABLES)).toBe(before);
});

// ---------------------------------------------------------------------------
// TR-5  idempotence, no record, no push (batch C)
// ---------------------------------------------------------------------------

test("TR-5 a second unpair returns already:true; concurrent calls flip once; no record or ACK table exists", async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  const P = makeDev("P");
  pairAll(L, W, P);
  const first = await L.mgr.unpairDevice(W.identity.deviceId, true);
  expect(first).toEqual({ ok: true, already: false });
  expect("peers_to_tell" in first).toBe(false);
  const second = await L.mgr.unpairDevice(W.identity.deviceId, true);
  expect(second).toEqual({ ok: true, already: true });
  const results = await Promise.all([
    L.mgr.unpairDevice(P.identity.deviceId, true),
    L.mgr.unpairDevice(P.identity.deviceId, true),
  ]);
  expect(results.map((r) => r.already).sort()).toEqual([false, true]);
  expect(statusOf(L, P)).toBe("revoked");
  const gone = (t: string) => count(L, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?", t);
  expect(gone("revocation_records")).toBe(0);
  expect(gone("revocation_acks")).toBe(0);
});

test("TR-5b the unpair stamps peers.revoked_at (ms); a second unpair does not move it", async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  const t0 = Date.now();
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  const at = () => (L.core.db.prepare("SELECT revoked_at AS t FROM peers WHERE device_id=?").get(W.identity.deviceId) as { t: number }).t;
  const first = at();
  expect(first).toBeGreaterThanOrEqual(t0 - 1000);
  expect(first).toBeLessThanOrEqual(Date.now() + 1000);
  await sleep(20);
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  expect(at()).toBe(first);
});


// ---------------------------------------------------------------------------
// TR-7  data kept
// ---------------------------------------------------------------------------

test("TR-7 events W produced before the unpair stay listed on L, also after a restart", { timeout: 30_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  addEvent(L, "L1");
  addEvent(W, "W1");
  addEvent(W, "W2");
  addEvent(W, "W3");
  await listen(L);
  await dial(W, L);
  const before = titles(L);
  expect(before).toEqual(["L1", "W1", "W2", "W3"]);
  const changesBefore = count(L, "SELECT COUNT(*) AS n FROM changes");
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  expect(titles(L)).toEqual(before);
  expect(count(L, "SELECT COUNT(*) AS n FROM changes")).toBe(changesBefore);
  // restart
  L.mgr.closeListener();
  L.core.db.close();
  const reopened = new EventCore(join(L.dir, "tide.db"), L.identity.deviceId);
  try {
    const t = (reopened.db.prepare("SELECT title FROM events ORDER BY title").all() as Array<{ title: string }>).map((r) => r.title);
    expect(t).toEqual(before);
  } finally {
    reopened.db.close();
  }
});

test("TR-10 a local unpair ends a live session with the removed device at once", { timeout: 30_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  await listen(L);
  // W connects and stays silent: L's engine waits for HELLO (idle bound 15 s)
  const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
  await waitFor(() => L.mgr.liveSessionCount(W.identity.deviceId) === 1);
  const t0 = Date.now();
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  await waitFor(() => L.mgr.liveSessionCount(W.identity.deviceId) === 0, 3_000);
  // W sees L's HELLO (sent before the unpair), then the connection end
  const got: Array<string | null> = [];
  for (let i = 0; i < 5; i++) {
    const m = await s.transport.receive();
    got.push(m === null ? null : m.type);
    if (m === null) break;
  }
  expect(got).toEqual(["HELLO", null]);
  expect(Date.now() - t0).toBeLessThan(3_000);
  s.done();
});

// ---------------------------------------------------------------------------
// TR-9  cleanup (batch C: block and tally SURVIVE, the endpoint is cleared)
// ---------------------------------------------------------------------------

test("TR-9 unpair keeps hard_blocks, tally and Tier-1 state of the removed device; clears its endpoint and every dial list", async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  const P = makeDev("P");
  pairAll(L, W, P);
  const w = W.identity.deviceId;
  L.core.db.prepare("UPDATE peers SET last_endpoint_host='10.0.0.9', last_endpoint_port=47471, last_endpoint_seen=5").run();
  L.core.db.prepare("INSERT INTO hard_blocks VALUES (?, 1, 2, 3)").run(w);
  L.core.db.prepare("INSERT INTO peer_invalid_tally VALUES (?, 7, 8)").run(w);
  for (let i = 0; i < 600 && L.mgr.misbehavior.getState(w).level === 0; i++) L.mgr.misbehavior.recordInvalid(w);
  const level = L.mgr.misbehavior.getState(w).level;
  expect(level).toBeGreaterThan(0);
  const dispatch = makeSyncDispatcher(L.mgr, L.core, { endpointCache: new EndpointCache() });
  await dispatch("unpair_device", { device_id: w, confirm: true });
  // W's changes still arrive through other devices: a producer that earned a block stays blocked.
  expect(count(L, "SELECT COUNT(*) AS n FROM hard_blocks WHERE producer_device_id=?", w)).toBe(1);
  expect(count(L, "SELECT COUNT(*) AS n FROM peer_invalid_tally WHERE producer_device_id=?", w)).toBe(1);
  expect(L.mgr.misbehavior.knownPeers()).toContain(w);
  expect(L.mgr.misbehavior.getState(w).level).toBe(level);
  const row = L.core.db.prepare("SELECT last_endpoint_host h, last_endpoint_port p, last_endpoint_seen s FROM peers WHERE device_id=?").get(w);
  expect(row).toEqual({ h: null, p: null, s: null });
  expect(listTrustedPeers(L.core.db).map((p) => p.device_id)).toEqual([P.identity.deviceId]);
  const eps = (dispatch("sync_endpoints", {}) as { endpoints: Array<{ device_id: string }> }).endpoints;
  expect(eps.map((e) => e.device_id)).toEqual([P.identity.deviceId]);
  const listed = (dispatch("list_paired_devices", {}) as { devices: Array<{ device_id: string }> }).devices;
  expect(listed.map((d) => d.device_id)).not.toContain(w);
  const src = readFileSync(join(__dirname, "../src/persistence/bridges/sidecar_server.ts"), "utf8");
  expect(src).toMatch(/const pairedDeviceIds = \(\): string\[\] =>\s*listTrustedPeers\(core\.db\)/);
  expect(src).toMatch(/listPeers: \(\) => \{\s*(?:\/\/[^\n]*\n\s*)*const peers = listTrustedPeers\(core\.db\);/);
});


// ---------------------------------------------------------------------------
// TR-11  same-id re-pair refused (P10)
// ---------------------------------------------------------------------------

describe("TR-11 same-id re-pair refused", () => {
  test("TR-11 L shows the code, removed W scans it: refused, nothing stored, row stays revoked", { timeout: 30_000 }, async () => {
    const L = makeDev("L");
    const W = makeDev("W");
    pairAll(L, W);
    await L.mgr.unpairDevice(W.identity.deviceId, true);
    const before = dump(L, TRUST_TABLES);
    const offer = await createPairingOffer({ identity: L.identity, store: sqlPeerStore(L.core.db), name: "L" });
    const offerResult = offer.result.then(
      () => "resolved",
      (e: unknown) => e,
    );
    await expect(
      acceptPairingPayload({ identity: W.identity, qrText: offer.qrText, store: sqlPeerStore(W.core.db), name: "W" }),
    ).rejects.toThrow(REVOKED_REPAIR_MESSAGE);
    expect(await offerResult).toBeInstanceOf(PairingRefusedError);
    expect(dump(L, TRUST_TABLES)).toBe(before);
    expect(statusOf(L, W)).toBe("revoked");
  });

  test("TR-11 removed W shows the code, L scans it: refused before connecting", { timeout: 30_000 }, async () => {
    const L = makeDev("L");
    const W = makeDev("W");
    pairAll(L, W);
    await L.mgr.unpairDevice(W.identity.deviceId, true);
    const before = dump(L, TRUST_TABLES);
    const offer = await createPairingOffer({ identity: W.identity, store: sqlPeerStore(W.core.db), name: "W" });
    try {
      await expect(
        acceptPairingPayload({ identity: L.identity, qrText: offer.qrText, store: sqlPeerStore(L.core.db), name: "L" }),
      ).rejects.toBeInstanceOf(PairingRefusedError);
    } finally {
      offer.cancel();
      await offer.result.catch(() => undefined);
    }
    expect(dump(L, TRUST_TABLES)).toBe(before);
  });

  test("TR-11 a device that never paired W and was told nothing accepts W's id: only the unpairing device refuses it", async () => {
    const L = makeDev("L");
    const W = makeDev("W");
    const T = makeDev("T"); // paired with L after the unpair
    pairAll(L, W);
    await L.mgr.unpairDevice(W.identity.deviceId, true);
    addPeer(T, L);
    addPeer(L, T);
    await listen(L);
    await dial(T, L);
    expect(isKnownRevoked(T.core.db, W.identity.deviceId)).toBe(false);
    const store = sqlPeerStore(T.core.db);
    expect(store.isRevoked!(W.identity.deviceId)).toBe(false);
    expect(() =>
      store.store({ deviceId: W.identity.deviceId, publicKey: Buffer.from(W.identity.publicKey), announcedName: "W", pairedAtMs: Date.now() }),
    ).not.toThrow();
    expect(statusOf(T, W)).toBe("trusted");
    // and on L the revoked row can never be flipped back by the upsert
    expect(() =>
      sqlPeerStore(L.core.db).store({ deviceId: W.identity.deviceId, publicKey: Buffer.from(W.identity.publicKey), announcedName: "W", pairedAtMs: Date.now() }),
    ).toThrow(PairingRefusedError);
    expect(statusOf(L, W)).toBe("revoked");
  });
});

// ---------------------------------------------------------------------------
// TR-12  fresh-start re-pair (Path B)
// ---------------------------------------------------------------------------

test("TR-12 W started on a renamed data folder pairs with L under a new id and receives ALL of L's events, also a third device paired after the unpair", { timeout: 60_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  addEvent(L, "L1");
  addEvent(W, "OLD-W-1");
  addEvent(W, "OLD-W-2");
  await listen(L);
  await dial(W, L);
  const oldId = W.identity.deviceId;
  await L.mgr.unpairDevice(oldId, true);

  // Path B step 2-4: quit W, rename its data folder, start fresh at the
  // same path.
  W.mgr.closeListener();
  W.core.db.close();
  live.splice(live.indexOf(W), 1);
  renameSync(W.dir, W.dir + ".old");
  const W2 = makeDev("W", W.dir);
  expect(W2.identity.deviceId).not.toBe(oldId);
  expect(titles(W2)).toEqual([]);

  // Step 5: real pairing ceremony (L shows the code, fresh W scans it).
  const offer = await createPairingOffer({ identity: L.identity, store: sqlPeerStore(L.core.db), name: "L" });
  await acceptPairingPayload({ identity: W2.identity, qrText: offer.qrText, store: sqlPeerStore(W2.core.db), name: "W" });
  await offer.result;
  expect(statusOf(L, W2)).toBe("trusted");
  expect(L.core.db.prepare("SELECT status FROM peers WHERE device_id=?").get(oldId)).toEqual({ status: "revoked" });

  await dial(W2, L);
  expect(titles(W2)).toEqual(titles(L));
  expect(titles(W2)).toEqual(["L1", "OLD-W-1", "OLD-W-2"]);
  expect(isKnownRevoked(W2.core.db, oldId)).toBe(false); // no record travels: W2 was never told

  // a third device paired with L after the unpair
  const T = makeDev("T");
  addPeer(T, L);
  addPeer(L, T);
  await dial(T, L);
  expect(titles(T)).toEqual(["L1", "OLD-W-1", "OLD-W-2"]);
});

// ---------------------------------------------------------------------------
// TR-14  logging
// ---------------------------------------------------------------------------

test("TR-14 unpair / refusal log lines carry short ids only (runtime); no record or telling any more", { timeout: 60_000 }, async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
  try {
    const L = makeDev("Linux PC");
    const W = makeDev("Windows PC");
    const P = makeDev("Phone");
    pairAll(L, W, P);
    await listen(L);
    await listen(P);
    await L.mgr.unpairDevice(W.identity.deviceId, true); // unpair line
    await L.mgr.unpairDevice(W.identity.deviceId, true); // already line
    await dial(P, L);
    const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
    await W.mgr.runEngineSession(s).catch(() => undefined);
    await sleep(300);

    const relevant = lines.filter((l) => /unpair:|revocation:|sync refused/.test(l));
    expect(relevant.some((l) => /unpair: d-[0-9a-f]{14}… revoked/.test(l))).toBe(true);
    expect(relevant.some((l) => /unpair: d-[0-9a-f]{14}… already revoked; no-op/.test(l))).toBe(true);
    expect(relevant.some((l) => /sync refused: DENY_REVOKED d-[0-9a-f]{14}…/.test(l))).toBe(true);
    for (const l of relevant) {
      expect(l, "no record is stored or told any more").not.toMatch(/record stored|telling|revocation:/);
    }
    const secrets = [L, W, P].flatMap((d) => [
      d.identity.deviceId,
      Buffer.from(d.identity.publicKey).toString("hex"),
      Buffer.from(d.identity.publicKey).toString("base64"),
      Buffer.from(d.identity.privateKey).toString("hex"),
      d.label,
    ]);
    for (const l of relevant) {
      for (const sec of secrets) expect(l).not.toContain(sec);
      expect(l).not.toMatch(/[0-9a-f]{32,}/i);
      expect(l).not.toMatch(/127\.0\.0\.1/);
    }
  } finally {
    spy.mockRestore();
  }
});

test("TR-14 static: every unpair / refusal log line interpolates only short ids, codes and counts", () => {
  const files = ["../src/security/revocation_store.ts", "../src/persistence/bridges/sidecar_server.ts"];
  const allowed = /^(shortDeviceId\([^)]*\)|from|code|decision|clean|extra|deviceId !== undefined \? " " \+ shortDeviceId\(deviceId\) : "")$/;
  let checked = 0;
  for (const f of files) {
    const src = readFileSync(join(__dirname, f), "utf8");
    const re = /`([^`]*(?:unpair:|sync refused)[^`]*)`/g;
    for (const m of src.matchAll(re)) {
      const start = m.index!;
      const stmt = src.slice(start, src.indexOf(";", start));
      for (const i of stmt.matchAll(/\$\{([^}]*(?:\([^)]*\))?[^}]*)\}/g)) {
        expect(i[1]!.trim(), `${f}: ${stmt}`).toMatch(allowed);
      }
      checked++;
    }
  }
  expect(checked).toBeGreaterThanOrEqual(2);
});


// ---------------------------------------------------------------------------
// TR-15  owner acceptance rehearsal (the real check is the two-machine
// smoke test; this only rehearses its script on one machine)
// ---------------------------------------------------------------------------

test("TR-15 rehearsal: unpair W on L, W can no longer sync, L keeps all appointments, W fresh start + pair works", { timeout: 60_000 }, async () => {
  const L = makeDev("Linux PC");
  const W = makeDev("Windows PC");
  pairAll(L, W);
  addEvent(L, "Dentist");
  addEvent(W, "Team call");
  await listen(L);
  await listen(W);
  await dial(W, L);
  const all = titles(L);
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  addEvent(W, "After unpair");
  const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
  await expect(W.mgr.runEngineSession(s)).rejects.toBeInstanceOf(PeerClosedBeforeHelloError);
  // V8 / P6: W can tell "refused after handshake" apart and shows the hint.
  expect(W.mgr.peerStateSnapshot().find((p) => p.device_id === L.identity.deviceId)?.refused_us).toBe(true);
  expect(titles(L)).toEqual(all);
  W.mgr.closeListener();
  W.core.db.close();
  live.splice(live.indexOf(W), 1);
  renameSync(W.dir, W.dir + ".old");
  const W2 = makeDev("Windows PC", W.dir);
  const offer = await createPairingOffer({ identity: L.identity, store: sqlPeerStore(L.core.db), name: "Linux PC" });
  await acceptPairingPayload({ identity: W2.identity, qrText: offer.qrText, store: sqlPeerStore(W2.core.db), name: "Windows PC" });
  await offer.result;
  await dial(W2, L);
  expect(titles(W2)).toEqual(all);
});

// ---------------------------------------------------------------------------
// V8  "closed after handshake" vs "unreachable" over real TCP
// ---------------------------------------------------------------------------

test("V8 a refused dial surfaces as PeerClosedBeforeHelloError every time; an unreachable peer fails at connect", { timeout: 60_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  addEvent(W, "W1");
  await listen(L);
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  for (let i = 0; i < 10; i++) {
    const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
    await expect(W.mgr.runEngineSession(s)).rejects.toBeInstanceOf(PeerClosedBeforeHelloError);
  }
  expect(W.mgr.peerStateSnapshot().find((p) => p.device_id === L.identity.deviceId)?.refused_us).toBe(true);
  // unreachable: no TCP connect at all -> a different error, before any session
  await expect(connectSync(W.identity.privateKey, "127.0.0.1", 1)).rejects.toThrow(/ECONNREFUSED/);
});
// ---------------------------------------------------------------------------
// Mid-session guards (still local: the unpairing device stops accepting from the removed one)
// ---------------------------------------------------------------------------

function changeRecords(d: Dev, producer: string): ChangeRecord[] {
  const rows = d.core.db
    .prepare(
      `SELECT change_id, device_id, local_seq, entity_id, entity_type, field_path,
              operation, payload, hlc_timestamp, causality_clock, schema_version
       FROM changes WHERE device_id = ? ORDER BY local_seq`,
    )
    .all(producer) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    ...(r as unknown as ChangeRecord),
    payload: JSON.parse(r.payload as string),
    causality_clock: JSON.parse(r.causality_clock as string),
  }));
}

const maxSeq = (d: Dev, producer: string): number =>
  (d.core.db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS n FROM changes WHERE device_id=?").get(producer) as { n: number }).n;

const appliedThrough = (d: Dev, producer: string): number | undefined =>
  (d.core.db.prepare("SELECT applied_through AS n FROM applied_upto WHERE producer_device_id=?").get(producer) as { n: number } | undefined)?.n;

/** Read W's side of a raw session until a message of `type` arrives. */
async function readUntil(s: Awaited<ReturnType<typeof connectSync>>, type: string): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; i < 20; i++) {
    const m = await s.transport.receive();
    seen.push(m === null ? "<closed>" : m.type);
    if (m === null || m.type === type) return seen;
  }
  return seen;
}

/** In-memory transport the test scripts message by message (engine-level tests). */
function scriptedTransport() {
  const inbox: Array<SyncMessage | null> = [];
  const waiters: Array<(m: SyncMessage | null) => void> = [];
  const sent: SyncMessage[] = [];
  const transport: SyncTransport = {
    send: async (m) => {
      sent.push(m);
    },
    receive: () =>
      inbox.length > 0 ? Promise.resolve(inbox.shift()!) : new Promise((r) => waiters.push(r)),
    close: () => {
      const w = waiters.shift();
      if (w) w(null);
    },
  };
  const push = (m: SyncMessage | null): void => {
    const w = waiters.shift();
    if (w) w(m);
    else inbox.push(m);
  };
  return { transport, sent, push };
}
test("M5/M8 after unpair the removed peer's still-open sending side cannot apply anything, also records claiming a third device's id", { timeout: 30_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  const P = makeDev("P");
  pairAll(L, W, P);
  await listen(L);
  // P's genuine changes, never synced to L. Records of a NON-revoked
  // producer are not filtered by the per-record cutoff check, so only the
  // session-level guard in applyBatch can stop them.
  addEvent(P, "P-VIA-W");
  const pRecords = changeRecords(P, P.identity.deviceId);
  expect(pRecords.length).toBeGreaterThan(0);
  // W dials L and drives the protocol by hand up to L's barrier.
  const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
  await s.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
  expect(await readUntil(s, "CHANGES_ACK")).toContain("CHANGES_ACK");
  expect(L.mgr.liveSessionCount(W.identity.deviceId)).toBe(1);
  // L unpairs W. session.done() only ends L's sending side (sock.end());
  // L's engine still reads. W sends at once, before it processes L's FIN.
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  await s.transport.send({ v: 1, type: "CHANGES_BATCH", request_id: 1, changes: pRecords });
  await s.transport.send({ v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true });
  await waitFor(() => L.mgr.liveSessionCount(W.identity.deviceId) === 0, 5_000);
  s.done();
  await sleep(100);
  expect(titles(L)).not.toContain("P-VIA-W");
  expect(count(L, "SELECT COUNT(*) AS n FROM changes WHERE device_id=?", P.identity.deviceId)).toBe(0);
  expect(count(L, "SELECT COUNT(*) AS n FROM pending_changes WHERE device_id=?", P.identity.deviceId)).toBe(0);
  expect(appliedThrough(L, P.identity.deviceId)).toBeUndefined();
});

/**
 * Engine level: L's engine in a session with W reaches its barrier, L
 * unpairs W (real local unpair), then W's next message is `inject(...)`.
 */
async function injectAfterUnpair(inject: (L: Dev, P: Dev) => SyncMessage) {
  const L = makeDev("L");
  const W = makeDev("W");
  const P = makeDev("P");
  pairAll(L, W, P);
  addEvent(L, "L-OWN");
  addEvent(P, "P-SNAP");
  const t = scriptedTransport();
  const engine = createSyncEngine({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db: L.core.db as any,
    selfDeviceId: L.identity.deviceId,
    mutateEntity: makeEntityMutator(),
    peerDeviceId: W.identity.deviceId,
    snapshots: true,
    isPeerRevoked: (id: string) => isKnownRevoked(L.core.db, id), // batch C dependency (design section 2)
  } as Parameters<typeof createSyncEngine>[0]);
  const run = engine.runSession(t.transport);
  t.push({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
  await waitFor(() => t.sent.some((m) => m.type === "CHANGES_ACK"));
  await L.mgr.unpairDevice(W.identity.deviceId, true);
  const before = t.sent.length;
  t.push(inject(L, P));
  t.push({ v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true });
  t.push(null);
  const stats = (await run) as { peerRevoked?: boolean };
  return { L, P, stats, sentAfter: t.sent.slice(before).map((m) => m.type) };
}

test("M8 engine level: once the peer is revoked mid-session, its CHANGES_REQUEST is not served", { timeout: 30_000 }, async () => {
  const { stats, sentAfter } = await injectAfterUnpair((L) => ({
    v: 1,
    type: "CHANGES_REQUEST",
    request_id: 1,
    ranges: [{ device_id: L.identity.deviceId, lo: 1, hi: maxSeq(L, L.identity.deviceId) }],
  }));
  expect(sentAfter).toEqual([]);
  expect(stats.peerRevoked).toBe(true);
});

test("M8 engine level: once the peer is revoked mid-session, its FULL_STATE_SNAPSHOT is not applied", { timeout: 30_000 }, async () => {
  const { L, stats } = await injectAfterUnpair((_L, P) => {
    const chunks: Array<{ snapshot_clock: Record<string, number>; entities: unknown[]; tombstones: unknown[] }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buildSnapshot(P.core.db, (c) => chunks.push(c as any));
    const c = chunks[0]!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { v: 1, type: "FULL_STATE_SNAPSHOT", snapshot_clock: c.snapshot_clock, entities: c.entities, tombstones: c.tombstones, final: true } as any;
  });
  expect(titles(L)).toEqual(["L-OWN"]);
  expect(stats.peerRevoked).toBe(true);
});

test("MINOR-4 an inbound dialer that hangs up before HELLO is not marked as refusing us", { timeout: 30_000 }, async () => {
  const L = makeDev("L");
  const W = makeDev("W");
  pairAll(L, W);
  await listen(L);
  const spy = vi.spyOn(L.mgr, "runEngineSession");
  const s = await connectSync(W.identity.privateKey, "127.0.0.1", L.port);
  s.done(); // W hangs up right after the handshake
  await waitFor(() => spy.mock.results.length > 0);
  const err = await (spy.mock.results[0]!.value as Promise<unknown>).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PeerClosedBeforeHelloError);
  expect(L.mgr.peerStateSnapshot().find((p) => p.device_id === W.identity.deviceId)?.refused_us ?? false).toBe(false);
  spy.mockRestore();
});

