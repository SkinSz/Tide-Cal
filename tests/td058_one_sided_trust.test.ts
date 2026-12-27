// TD-058: one-sided trust after a failed pairing ceremony.
//
// Contract asserted here (independent of how TD-058 is fixed, option a or b):
// when a pairing ceremony does NOT complete (the displayer refuses, fails,
// is cancelled, or the connection drops before the scanner has PAIRING_OK),
// the scanner must hold NO trusted row for the displayer, and the displayer
// must hold none for the scanner. Trust exists on both sides or on neither.
//
// The scanner is always a REAL built sidecar process (real stdio, real TCP +
// Noise_XX, real SQLite; bundle built from current source, see
// real_sidecar.ts). The displayer is one of:
//   - a second REAL sidecar (case "revoked", happy-path control);
//   - the REAL createPairingOffer code in this process over real TCP, with a
//     store/hook that fails or cancels at the exact failure point;
//   - a scripted displayer (real TCP + Noise, real proof check) that ends the
//     ceremony in a chosen way after receiving the scanner's payload. On the
//     wire, DC-05 B.7 strict-decode failure, V2 session-key failure, P8 expiry,
//     and a displayer-side store error are all "close without PAIRING_OK" (the
//     displayer sends nothing on those paths), so one scripted close stands
//     for each; the in-process real-code cases below cover cancel and store
//     error through the real displayer code path.
//
// Every failure case first asserts the scanner REACHED the point where today's
// code writes trust (the displayer saw the scanner's ceremony payload), so a
// pass cannot come from a ceremony that never started.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { rmSync, readFileSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { join } from "node:path";
import { generateIdentity } from "../src/security/identity.ts";
import {
  decodeCeremonyPayload,
  encodePairingCode,
  freshNonce,
  freshPairingSecret,
  decodePairingCode,
  verifyPairingProof,
} from "../src/security/pairing.ts";
import { createPairingOffer, type TrustedPeerStore, type PairingOffer } from "../src/network/pairing_manager.ts";
import { serveSync, type InboundSession } from "../src/network/sync_runtime.ts";
import { RealSidecar, announce, buildSidecar, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";
import { instancePrefix } from "../src/network/discovery.ts";
import { acceptPairingPayload } from "../src/network/pairing_manager.ts";
import { shapePairedDevices } from "../frontend/paired_devices.ts";
import { ONE_SIDED_LINE } from "../frontend/one_sided_line.ts";

const TAG = "td058-onesided";
let bundle = "";
const live: RealSidecar[] = [];
const offers: PairingOffer[] = [];
const servers: Array<{ close(): void }> = [];

let crashBundle = "";
beforeAll(() => {
  bundle = buildSidecar(TAG);
  // The crash-after-handshake peer is bundled like the sidecar (src uses syntax node cannot strip).
  crashBundle = join(bundle, "..", "crash_peer.mjs");
  const r = spawnSync(
    join(import.meta.dirname, "..", "node_modules", ".bin", "esbuild"),
    [join(import.meta.dirname, "helpers", "crash_peer.ts"), "--bundle", "--platform=node", "--format=esm",
      "--external:better-sqlite3", `--outfile=${crashBundle}`, "--log-level=error"],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`crash peer build failed: ${r.stderr}`);
}, 120_000);
afterEach(() => {
  for (const o of offers.splice(0)) o.cancel();
  for (const s of servers.splice(0)) s.close();
});
afterAll(async () => {
  for (const d of live) await d.stop();
  removeBuild(TAG);
});

async function spawnDevice(name: string): Promise<RealSidecar> {
  const d = new RealSidecar(name, bundle);
  live.push(d);
  d.start();
  await d.ready();
  return d;
}

async function trusts(d: RealSidecar, peerId: string): Promise<boolean> {
  const info = await d.rpc("device_info");
  return info.paired_peers.some((p: { device_id: string }) => p.device_id === peerId);
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

/** Run pairing_accept on the scanner; returns the rejection text, or null when it succeeded. */
async function scan(scanner: RealSidecar, qrText: string): Promise<string | null> {
  try {
    await scanner.rpc("pairing_accept", { qr_text: qrText }, 20_000);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Point a real displayer's code at loopback (the code's hint may be a LAN ip). */
function loopbackCode(qrText: string): string {
  const c = decodePairingCode(qrText);
  return encodePairingCode({ ...c, connect: { ip: "127.0.0.1", port: c.connect.port } });
}

type ScriptedEnd = "close" | "destroy_after_payload" | "refused_revoked" | "ok";

/** Scripted displayer: real Noise + real proof check, then ends as told. */
async function scripted(end: ScriptedEnd) {
  const id = generateIdentity();
  const secret = freshPairingSecret();
  const seen = { scannerPayload: false };
  const host = await serveSync(id.privateKey, 0, (s: InboundSession) => {
    void (async () => {
      const proof = await s.json.receiveBounded(4096);
      if (!proof.ok || !verifyPairingProof(proof.value, secret, s.raw.handshakeHash())) {
        s.destroy();
        return;
      }
      await s.json.send({ v: 2, device_id: id.deviceId, public_key: b64(id.publicKey), nonce: freshNonce() });
      const got = await s.json.receiveBounded(4096);
      if (!got.ok) return s.destroy();
      decodeCeremonyPayload(got.value);
      seen.scannerPayload = true;
      if (end === "refused_revoked") await s.json.send({ kind: "PAIRING_REFUSED", code: "revoked" });
      if (end === "ok") await s.json.send({ kind: "PAIRING_OK" });
      // Give the frame time to flush, then close like a displayer that ended.
      await new Promise((r) => setTimeout(r, 100));
      s.destroy();
    })().catch(() => s.destroy());
  });
  servers.push(host);
  const qr = encodePairingCode({
    v: 2,
    device_id: id.deviceId,
    public_key: b64(id.publicKey),
    nonce: freshNonce(),
    secret: secret.toString("base64"),
    connect: { ip: "127.0.0.1", port: host.actualPort },
  });
  return { id, qr, seen };
}

/** Real createPairingOffer in this process with a recording store. */
async function realOffer(hooks: { onRevokedCheck?: () => void; storeThrows?: boolean; id?: ReturnType<typeof generateIdentity> }) {
  const id = hooks.id ?? generateIdentity();
  const stored: string[] = [];
  const store: TrustedPeerStore = {
    store(p) {
      if (hooks.storeThrows) throw new Error("simulated displayer store error");
      stored.push(p.deviceId);
      return true;
    },
    isRevoked() {
      hooks.onRevokedCheck?.();
      return false;
    },
  };
  const o = await createPairingOffer({ identity: id, store });
  offers.push(o);
  const settled = o.result.then(() => "paired", (e: Error) => `ended:${e.message}`);
  return { id, o, stored, settled, qr: loopbackCode(o.qrText) };
}

describe("TD-058: no one-sided trust after a failed ceremony", () => {
  test("control: a completed ceremony stores trust on BOTH real sidecars", async () => {
    const a = await spawnDevice("td058-a");
    const b = await spawnDevice("td058-b");
    await pairDevices(a, b); // throws unless both sides show the other
    expect(await trusts(a, b.deviceId)).toBe(true);
    expect(await trusts(b, a.deviceId)).toBe(true);
  }, 60_000);

  test("control: scripted displayer that sends PAIRING_OK makes the scanner store (harness is valid)", async () => {
    const sc = await spawnDevice("td058-sc-ok");
    const d = await scripted("ok");
    expect(await scan(sc, d.qr)).toBeNull();
    expect(d.seen.scannerPayload).toBe(true);
    expect(await trusts(sc, d.id.deviceId)).toBe(true);
  }, 60_000);

  test("displayer closes after the payload without PAIRING_OK (cancel / expiry / B.7 / V2 / store error on the wire)", async () => {
    const sc = await spawnDevice("td058-sc-close");
    const d = await scripted("close");
    const err = await scan(sc, d.qr);
    expect(d.seen.scannerPayload).toBe(true);
    expect(err).not.toBeNull();
    expect(await trusts(sc, d.id.deviceId)).toBe(false);
  }, 60_000);

  test("displayer drops the connection right after the scanner's payload", async () => {
    const sc = await spawnDevice("td058-sc-drop");
    const d = await scripted("destroy_after_payload");
    const err = await scan(sc, d.qr);
    expect(d.seen.scannerPayload).toBe(true);
    expect(err).not.toBeNull();
    expect(await trusts(sc, d.id.deviceId)).toBe(false);
  }, 60_000);

  test("displayer sends PAIRING_REFUSED revoked (scripted frame)", async () => {
    const sc = await spawnDevice("td058-sc-refused");
    const d = await scripted("refused_revoked");
    const err = await scan(sc, d.qr);
    expect(d.seen.scannerPayload).toBe(true);
    expect(err).not.toBeNull();
    expect(await trusts(sc, d.id.deviceId)).toBe(false);
  }, 60_000);

  test("real displayer code: offer cancelled while the ceremony runs", async () => {
    const sc = await spawnDevice("td058-sc-cancel");
    const ref: { o?: PairingOffer } = {};
    const d = await realOffer({ onRevokedCheck: () => ref.o!.cancel() });
    ref.o = d.o;
    const err = await scan(sc, d.qr);
    expect(await d.settled).toMatch(/^ended:/); // the displayer really aborted mid-ceremony
    expect(err).not.toBeNull();
    expect(d.stored).toEqual([]); // displayer stored nothing
    expect(await trusts(sc, d.id.deviceId)).toBe(false);
  }, 60_000);

  test("real displayer code: displayer's own store throws", async () => {
    const sc = await spawnDevice("td058-sc-storeerr");
    const d = await realOffer({ storeThrows: true });
    const err = await scan(sc, d.qr);
    expect(await d.settled).toMatch(/^ended:/);
    expect(err).not.toBeNull();
    expect(d.stored).toEqual([]);
    expect(await trusts(sc, d.id.deviceId)).toBe(false);
  }, 60_000);

  test("two REAL sidecars: displayer has the scanner revoked (DC-27 A.2) -> neither side trusts", async () => {
    const a = await spawnDevice("td058-disp");
    const c = await spawnDevice("td058-scan");
    await pairDevices(a, c);
    // A removes C, then C starts with a fresh database but the same identity,
    // so C holds no row for A while A still has C revoked.
    await a.rpc("unpair_device", { device_id: c.deviceId, confirm: true }, 20_000);
    await wipeDatabase(c);
    expect(await trusts(c, a.deviceId)).toBe(false); // precondition

    const offer = await a.rpc("pairing_offer", {});
    const err = await scan(c, loopbackCode(offer.qr_text));
    expect(err).not.toBeNull(); // C is told no
    expect(await trusts(c, a.deviceId)).toBe(false); // scanner holds no one-sided row
    expect(await trusts(a, c.deviceId)).toBe(false); // displayer holds none either
  }, 90_000);
});

/** Stop a device, delete its database (same identity kept), start it again: it holds no row for anyone. */
async function wipeDatabase(d: RealSidecar): Promise<void> {
  // The device comes back on the SAME port it had (peers remember it): a deliberate re-use after the
  // previous owner has exited; if the port were lost, ready() fails loudly (EADDRINUSE is reported).
  const port = d.port;
  await (d as unknown as { halt(): Promise<void> }).halt();
  for (const f of ["tide.db", "tide.db-wal", "tide.db-shm"]) rmSync(join(d.dir, f), { force: true });
  await d.restart({ TIDE_SYNC_PORT: String(port) }); // halt is a no-op here (already exited); resets stderr, starts, ready()
}

const halt = (d: RealSidecar) => (d as unknown as { halt(): Promise<void> }).halt();
const failSync = async (a: RealSidecar, b: RealSidecar) => {
  await expect(syncWith(a, b, { timeoutMs: 30_000 })).rejects.toThrow();
};

/** A sync_now by device id that must fail; addresses come from the announce already made. */
const failSync2 = async (a: RealSidecar, b: RealSidecar) => {
  await expect(a.rpc("sync_now", { device_id: b.deviceId }, 30_000)).rejects.toThrow();
};

/** A real process that exits right after the Noise handshake, listening as `d` (its identity, its port). */
async function crashPeerAs(d: RealSidecar, stay = false): Promise<ChildProcess> {
  const seed = readFileSync(join(d.dir, "device_identity.key")).toString("hex");
  const env: NodeJS.ProcessEnv = { ...process.env, CP_PORT: String(d.port), CP_SEED: seed, ...(stay ? { CP_STAY: "1" } : {}) };
  delete env.VITEST;
  const p = spawn(process.execPath, [crashBundle], { env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((res, rej) => {
    p.stdout!.once("data", () => res());
    p.once("exit", (c) => rej(new Error(`crash peer exited early (${c})`)));
  });
  return p;
}
const crashSync = async (a: RealSidecar, b: RealSidecar) => {
  const p = await crashPeerAs(b);
  try {
    await failSync(a, b);
  } finally {
    p.kill("SIGKILL");
  }
};

/** What the Paired Devices list shows for `peer` on `d` (real backend rows through the real frontend shaping). */
async function lineFor(d: RealSidecar, peerId: string): Promise<{ line: string; refusedUs: boolean }> {
  const st = await d.rpc("list_paired_devices");
  const views = shapePairedDevices(st.devices);
  const v = views.find((x) => x.device_id === peerId)!;
  return { line: v.sync_line, refusedUs: v.refused_us };
}

describe("TR-B14: scanner's own store fails after a valid PAIRING_OK (residual R4)", () => {
  test("scanner shows an error and holds no row; displayer's row is the documented residual; a new ceremony heals it", async () => {
    const disp = await spawnDevice("td058-r4-disp");
    const scanId = generateIdentity();
    let storeCalls = 0;
    const failing: TrustedPeerStore = {
      store() {
        storeCalls++;
        throw new Error("simulated scanner store failure");
      },
      isRevoked: () => false,
    };
    const offer1 = await disp.rpc("pairing_offer", {});
    await expect(
      acceptPairingPayload({ identity: scanId, qrText: loopbackCode(offer1.qr_text), store: failing }),
    ).rejects.toThrow(/simulated scanner store failure/);
    expect(storeCalls).toBe(1); // the scanner got as far as PAIRING_OK and tried to write
    // Residual: the displayer wrote before sending OK.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await trusts(disp, scanId.deviceId))) await new Promise((r) => setTimeout(r, 100));
    expect(await trusts(disp, scanId.deviceId)).toBe(true);
    // Healing: a new code and a working store replace the entry on both sides.
    const rows: string[] = [];
    const offer2 = await disp.rpc("pairing_offer", {});
    await acceptPairingPayload({
      identity: scanId,
      qrText: loopbackCode(offer2.qr_text),
      store: { store: (p) => (rows.push(p.deviceId), true), isRevoked: () => false },
    });
    expect(rows).toEqual([disp.deviceId]);
    expect(await trusts(disp, scanId.deviceId)).toBe(true);
  }, 60_000);
});

describe("TD-058: a failed re-pair leaves the existing entry untouched", () => {
  test("scanner's entry for an already paired device is identical after a failed re-pair (incl. paired_at)", async () => {
    const sc = await spawnDevice("td058-repair-sc");
    const id = generateIdentity();
    const ok = await realOffer({ id });
    expect(await scan(sc, ok.qr)).toBeNull();
    const before = (await sc.rpc("device_info")).paired_peers.find((p: { device_id: string }) => p.device_id === id.deviceId);
    expect(before).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1200)); // paired_at has 1 s resolution
    const bad = await realOffer({ id, storeThrows: true }); // same identity, displayer fails
    expect(await scan(sc, bad.qr)).not.toBeNull();
    const after = (await sc.rpc("device_info")).paired_peers.find((p: { device_id: string }) => p.device_id === id.deviceId);
    expect(after).toEqual(before);
  }, 60_000);
});

describe("TD-058 visibility: a one-sided entry is shown in the device line", () => {
  test("a real refusal from a real peer shows the line; pairing again removes it", async () => {
    const a = await spawnDevice("td058-vis-a");
    const b = await spawnDevice("td058-vis-b");
    await pairDevices(a, b);
    await wipeDatabase(b); // b no longer trusts a; a still trusts b (one-sided)
    expect(await trusts(a, b.deviceId)).toBe(true);
    expect(await trusts(b, a.deviceId)).toBe(false);
    await failSync(a, b);
    // One refusal is not enough (owner decision: two in a row).
    const one = await lineFor(a, b.deviceId);
    expect(one.refusedUs).toBe(true);
    expect(one.line).not.toBe(ONE_SIDED_LINE);
    await failSync(a, b);
    const shown = await lineFor(a, b.deviceId);
    expect(shown.line).toBe(ONE_SIDED_LINE);
    expect(ONE_SIDED_LINE).toBe("This device doesn't accept the connection. Try syncing again; if it keeps happening, pair again or unpair.");
    // Pair again (b displays, a scans... either direction): the line goes away.
    const offer = await b.rpc("pairing_offer", {});
    await a.rpc("pairing_accept", { qr_text: loopbackCode(offer.qr_text) });
    expect(await trusts(b, a.deviceId)).toBe(true);
    // m3: the stored old failure is gone too, not only the mark.
    expect((await lineFor(a, b.deviceId)).line).toBe("No sync yet");
    // The stored row is gone too: after a restart the old failure does not come back.
    await a.restart({});
    expect((await lineFor(a, b.deviceId)).line).toBe("No sync yet");
  }, 90_000);

  test("the mark is cleared on the DISPLAYER side of a completed pairing (and the old failure row with it)", async () => {
    const a = await spawnDevice("td058-dvis-a");
    const b = await spawnDevice("td058-dvis-b");
    await pairDevices(a, b);
    await wipeDatabase(b);
    await failSync(a, b);
    await failSync(a, b);
    expect((await lineFor(a, b.deviceId)).line).toBe(ONE_SIDED_LINE);
    // Now a DISPLAYS and b scans: a is the offer side of the ceremony.
    const offer = await a.rpc("pairing_offer", {});
    await b.rpc("pairing_accept", { qr_text: loopbackCode(offer.qr_text) });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await trusts(b, a.deviceId))) await new Promise((r) => setTimeout(r, 100));
    const shown = await lineFor(a, b.deviceId);
    expect(shown.refusedUs).toBe(false);
    expect(shown.line).toBe("No sync yet");
  }, 90_000);

  test("R4 in real processes: scanner's store fails after OK; the displayer's line shows the warning after two refused sessions, and an offline attempt ends the streak", async () => {
    const a = await spawnDevice("td058-r4v-disp");
    const b = await spawnDevice("td058-r4v-scan");
    // Make b's own trust write fail for real: a trigger in its database.
    await (b as unknown as { halt(): Promise<void> }).halt();
    const db = new Database(join(b.dir, "tide.db"));
    db.exec("CREATE TRIGGER td058_block BEFORE INSERT ON peers BEGIN SELECT RAISE(ABORT, 'simulated store failure'); END");
    db.close();
    b.stderr = [];
    b.start();
    await b.ready();
    const offer = await a.rpc("pairing_offer", {});
    expect(await scan(b, loopbackCode(offer.qr_text))).not.toBeNull();
    expect(await trusts(b, a.deviceId)).toBe(false);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await trusts(a, b.deviceId))) await new Promise((r) => setTimeout(r, 100));
    expect(await trusts(a, b.deviceId)).toBe(true); // residual R4
    await failSync(a, b);
    await failSync(a, b);
    expect((await lineFor(a, b.deviceId)).line).toBe(ONE_SIDED_LINE);
    // Owner rule: an attempt that does not reach the peer (peer off) ends the streak.
    await halt(b);
    await failSync(a, b);
    expect((await lineFor(a, b.deviceId)).line).not.toBe(ONE_SIDED_LINE);
  }, 90_000);

  test("M1: a peer that crashes right after the handshake does NOT show the line (one session)", async () => {
    const a = await spawnDevice("td058-m1-a");
    const b = await spawnDevice("td058-m1-b");
    await pairDevices(a, b);
    await halt(b);
    await crashSync(a, b);
    const shown = await lineFor(a, b.deviceId);
    expect(shown.refusedUs).toBe(true); // the DC-27 P6 hint is unchanged
    expect(shown.line).not.toBe(ONE_SIDED_LINE);
  }, 90_000);

  test("every single refusal stays visible as the plain last-sync text, with and without a restart in between (no two-strike warning needed)", async () => {
    const REFUSED_TEXT = "Last sync failed: The other device refused the connection.";
    const a = await spawnDevice("td058-vis1-a");
    const b = await spawnDevice("td058-vis1-b");
    await pairDevices(a, b);
    await wipeDatabase(b); // b refuses a
    // (1) one refusal, no restart.
    await failSync(a, b);
    let shown = await lineFor(a, b.deviceId);
    expect(shown.line).toBe(REFUSED_TEXT);
    expect(shown.line).not.toBe(ONE_SIDED_LINE);
    // (2) restart a's backend: the in-memory count is back to 0, the next single refusal still shows.
    await a.restart({});
    await failSync(a, b);
    shown = await lineFor(a, b.deviceId);
    expect(shown.refusedUs).toBe(true);
    expect(shown.line).toBe(REFUSED_TEXT);
    expect(shown.line).not.toBe(ONE_SIDED_LINE);
    // Restart again and look BEFORE any new attempt: the stored last outcome is still shown.
    await a.restart({});
    expect((await lineFor(a, b.deviceId)).line).toBe(REFUSED_TEXT);
  }, 120_000);

  test("F1: one peer known under TWO addresses, both refuse, ONE Sync now: no warning (one attempt)", async () => {
    const a = await spawnDevice("td058-f1-a");
    const b = await spawnDevice("td058-f1-b");
    await pairDevices(a, b);
    await halt(b);
    const p = await crashPeerAs(b, true); // keeps refusing every connection
    try {
      // the one-shot cache seed (no discovery trigger): this test counts the attempts of its own Sync now
      await a.rpc("mdns_snapshot", { entries: [{
        instance_name: `${instancePrefix(b.deviceId)}-abcd`,
        hosts: ["127.0.0.1", "127.0.0.2"], port: b.port, interface: "", observed_at: Date.now(), ttl_ms: 120_000,
      }] });
      await expect(a.rpc("sync_now", { device_id: b.deviceId }, 30_000)).rejects.toThrow();
      const one = await lineFor(a, b.deviceId);
      expect(one.refusedUs).toBe(true);
      expect(one.line).not.toBe(ONE_SIDED_LINE); // two sessions, one attempt: count is 1
      await expect(a.rpc("sync_now", { device_id: b.deviceId }, 30_000)).rejects.toThrow();
      expect((await lineFor(a, b.deviceId)).line).toBe(ONE_SIDED_LINE); // second attempt
    } finally {
      p.kill("SIGKILL");
    }
  }, 120_000);

  test("F2: an attempt answered by the WRONG device (identity mismatch / own gate) ends the streak", async () => {
    const a = await spawnDevice("td058-f2-a");
    const b = await spawnDevice("td058-f2-b");
    const c = await spawnDevice("td058-f2-c"); // paired with a: identity mismatch when it answers for b
    const d = await spawnDevice("td058-f2-d"); // not paired with a: a's own gate refuses its key
    await pairDevices(a, b);
    await pairDevices(a, c);
    await wipeDatabase(b); // b refuses a
    for (const wrong of [c, d]) {
      await failSync(a, b); // refusal: count 1
      expect((await lineFor(a, b.deviceId)).refusedUs).toBe(true);
      await announce(a, b, wrong.port); // b's name now points at the wrong device
      await failSync2(a, b);
      const after = await lineFor(a, b.deviceId);
      expect(after.refusedUs, "an attempt that never reached b ends the streak").toBe(false);
      await announce(a, b, b.port); // back to b
      await failSync2(a, b); // refusal again: count 1, not 2
      expect((await lineFor(a, b.deviceId)).line).not.toBe(ONE_SIDED_LINE);
      await announce(a, b, wrong.port);
      await failSync2(a, b); // reset again for the next round
    }
  }, 180_000);

  test("refusal, good sync, refusal: no warning (the good sync resets the count)", async () => {
    const a = await spawnDevice("td058-rgr-a");
    const b = await spawnDevice("td058-rgr-b");
    await pairDevices(a, b);
    await halt(b);
    await crashSync(a, b); // refusal-like #1
    b.start();
    await b.ready();
    await syncWith(a, b, { timeoutMs: 30_000 }); // good session
    await halt(b);
    await crashSync(a, b); // refusal-like #2, but not consecutive
    expect((await lineFor(a, b.deviceId)).line).not.toBe(ONE_SIDED_LINE);
  }, 120_000);

  test("refusal, offline attempt, refusal: no warning (the rule gives: offline ends the streak)", async () => {
    const a = await spawnDevice("td058-rof-a");
    const b = await spawnDevice("td058-rof-b");
    await pairDevices(a, b);
    await wipeDatabase(b); // b refuses a
    await failSync(a, b); // refusal #1
    await halt(b);
    await failSync(a, b); // offline: connect fails, streak ends
    b.start();
    await b.ready();
    await failSync(a, b); // refusal, count is 1 again
    const shown = await lineFor(a, b.deviceId);
    expect(shown.refusedUs).toBe(true);
    expect(shown.line).not.toBe(ONE_SIDED_LINE);
    await failSync(a, b); // second in a row since the offline attempt
    expect((await lineFor(a, b.deviceId)).line).toBe(ONE_SIDED_LINE);
  }, 120_000);

  test("an offline / unreachable peer does NOT show the line", async () => {
    const a = await spawnDevice("td058-off-a");
    const b = await spawnDevice("td058-off-b");
    await pairDevices(a, b);
    await (b as unknown as { halt(): Promise<void> }).halt(); // b is simply off
    await expect(syncWith(a, b, { timeoutMs: 30_000 })).rejects.toThrow();
    const shown = await lineFor(a, b.deviceId);
    expect(shown.refusedUs).toBe(false);
    expect(shown.line).not.toBe(ONE_SIDED_LINE);
  }, 90_000);
});
