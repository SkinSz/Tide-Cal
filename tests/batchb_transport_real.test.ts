// Batch B, TD-068 remainder (design B section 5, tests 1-13, 50 and the transport items of 4 and 8). REAL instances: real
// built sidecars (a --debug-seams bundle, so that fault injection exists), real TCP, real Noise_XX. Scripted peers are
// used only where a real instance cannot produce the stream (floods, held-open sockets, 16 live sessions); each says so.
// Independent test author; RED until built. Tests 7 and 9 also run on Windows (not run here).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cpSync } from "node:fs";
import { REPO_ROOT, RealSidecar, buildOldSidecar, pairDevices, syncWith, announce } from "./real_sidecar.ts";
import { decodePairingCode } from "../src/security/pairing.ts";
import {
  MiB, Scripted, buildDebugBundle, dial, evRec, fdCount, floodSession, fakeId, framer, lastSyncOf, logText, memLog, mkDev, openHandshaken, openRaw,
  openSession, q, readyAll, removeDebugBundle, rssBytes, runScripted, sampleRss, sleep, trustScripted, meteredRelay, waitUntil, countOrigin,
} from "./helpers/batchb_real.ts";
import { mk, writeEvents, tryBoth, tryDial, makeClaim, hasMarker, pairedView, waitFor, stopKeep, startAgain } from "./helpers/a2_real.ts";
import { handshakeOverTransport } from "../src/network/noise_transport.ts";
import { randomBytes } from "node:crypto";

/** Samples (time, RSS, rows applied for the given origins) of a running target every 100 ms. */
function sampleApplied(pid: number, d: RealSidecar, origins: string[]) {
  const pts: Array<{ rss: number; applied: number }> = [];
  const marks = origins.map(() => "?").join(",");
  const tick = (): void => {
    try { pts.push({ rss: rssBytes(pid), applied: q<{ n: number }>(d, `SELECT COUNT(*) n FROM changes WHERE device_id IN (${marks})`, ...origins)[0]!.n }); } catch { /* gone */ }
  };
  const h = setInterval(tick, 100);
  return {
    pts,
    applied: () => pts[pts.length - 1]?.applied ?? 0,
    stop: () => { clearInterval(h); tick(); },
    /** peak RSS among the samples up to the first one that reached `n` applied rows */
    peakAt: (n: number): number => { let m = 0; for (const x of pts) { m = Math.max(m, x.rss); if (x.applied >= n) break; } return m; },
  };
}
/** Wait until the applied count has not moved for 3 s (or the cap), so the receiver's queue has been worked off. */
async function untilSettled(sm: { applied(): number }, capMs: number): Promise<void> {
  const end = Date.now() + capMs;
  let last = -1, since = Date.now();
  while (Date.now() < end) {
    await sleep(250);
    if (sm.applied() !== last) { last = sm.applied(); since = Date.now(); } else if (Date.now() - since > 3000) return;
  }
}

const TAG = "batchbtr";
let bundle = "";
const all: RealSidecar[] = [];
const held: Array<{ destroy(): void }> = [];
beforeAll(() => { bundle = buildDebugBundle(TAG); }, 240_000);
afterAll(() => { removeDebugBundle(TAG); });
afterEach(async () => {
  for (const h of held.splice(0)) { try { h.destroy(); } catch { /* gone */ } }
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const dev = (n: string, env: NodeJS.ProcessEnv = {}): RealSidecar => mkDev(n, bundle, all, {}, env);
const T = 600_000;
const holdSock = (s: { sock: { destroy(): void } }): void => void held.push({ destroy: () => s.sock.destroy() });

describe("B4: the existing TD-068 tests stay", () => {
  test("B4 td068_preauth_flood and td068_refusal_close are still in the suite (the builder must keep them green)", () => {
    expect(existsSync(join(REPO_ROOT, "tests", "td068_preauth_flood.test.ts"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "tests", "td068_refusal_close.test.ts"))).toBe(true);
  });
});

describe("B1-B3: back-pressure and the frame limit after authentication", () => {
  test("B1 a paired scripted peer floods ~300 MiB of valid batches (honouring back-pressure): bytes accepted by the receiver but not yet applied stay below 32 MiB throughout, the sender stalls, and a real second device completes a sync meanwhile (RSS is reported only)", async () => {
    const warm = async (t: RealSidecar, p: Scripted): Promise<void> => { // one warm-up session before the baseline (ruling 3a)
      const w = await openSession(t.port, p.seed);
      holdSock(w);
      await floodSession(w, [fakeId("warm0"), fakeId("warm1")], { budgetBytes: 4 * MiB, maxMs: 30_000 });
      w.destroy();
      await sleep(1000);
    };
    const target = dev("fl-target"), real = dev("fl-real");
    await readyAll([target, real]);
    await pairDevices(real, target);
    await writeEvents(real, 40);
    const p = new Scripted();
    await trustScripted(target, [p]);
    const pid = target.proc.pid!;
    await warm(target, p);
    const base = rssBytes(pid);
    const origins = Array.from({ length: 16 }, (_, i) => fakeId(`flood${i}`));
    const live = { written: 0, records: 0 };
    const s = sampleApplied(pid, target, origins);
    // in-flight bytes = bytes sent - applied rows x measured bytes per record, sampled every 100 ms over the flood and the drain (follow-up ruling, r5.3.2)
    let maxInFlight = 0;
    const iv = setInterval(() => {
      if (live.records === 0) return;
      maxInFlight = Math.max(maxInFlight, live.written - s.applied() * (live.written / live.records));
    }, 100);
    const session = await openSession(target.port, p.seed);
    holdSock(session);
    const flood = floodSession(session, origins, { budgetBytes: 300 * MiB, maxMs: 60_000, live });
    await sleep(3000);
    const r = await dial(real, target); // the real device completes its sync while the flood runs
    const res = await flood;
    session.destroy();
    await untilSettled(s, 240_000); // the receiver works its queue off
    clearInterval(iv);
    s.stop();
    const peak = Math.max(...s.pts.map((x) => x.rss));
    memLog("B1 flood 300 MiB", base, peak, rssBytes(pid));
    console.log(`[B1] flood wrote ${(res.written / MiB).toFixed(0)} MiB real bytes (${res.records} records, ${(res.written / res.records).toFixed(0)} B/record) in ${res.ms} ms, stopped by ${res.stoppedBy}; accepted before stall ${res.stalledAtBytes === undefined ? "(never stalled)" : (res.stalledAtBytes / MiB).toFixed(1) + " MiB"}; applied ${s.applied()}; max in flight ${(maxInFlight / MiB).toFixed(1)} MiB; sync of the real device ok=${r.ok}`);
    expect(r.ok, `the real second device must complete a sync meanwhile: ${r.error}`).toBe(true);
    expect(r.result?.outcome?.state).toBe("complete");
    expect(res.stalledAtBytes, "the sender stalled on back-pressure at least once").toBeDefined();
    expect(res.stalledAtBytes!, "bytes the socket accepted before the sender stalled").toBeLessThan(32 * MiB);
    expect(maxInFlight, "bytes accepted by the receiver's socket but not yet applied").toBeLessThan(32 * MiB);
  }, T);

  test("B2 an UNPAIRED key that completes the handshake and floods: refused at once, connection closed, memory flat, a real sync still works", async () => {
    const target = dev("un-target"), real = dev("un-real");
    await readyAll([target, real]);
    await pairDevices(real, target);
    const pid = target.proc.pid!;
    const base = rssBytes(pid);
    const fds0 = fdCount(pid);
    const s = sampleRss(pid, 100);
    const raw = await openHandshaken(target.port, new Uint8Array(randomBytes(32)));
    holdSock({ sock: raw.sock });
    const junk = Buffer.concat([Buffer.from([0, 0, 0xff, 0xff]), randomBytes(65_535)]);
    let sent = 0;
    for (let i = 0; i < 1600 && !raw.closed(); i++) { // about 100 MiB
      if (!raw.sock.write(junk)) await new Promise<void>((r) => { raw.sock.once("drain", r); raw.sock.once("close", r); setTimeout(r, 1000); });
      sent += junk.length;
    }
    await waitUntil(() => raw.closed(), 5000, "the refused unpaired connection is closed by the target");
    await sleep(500);
    const peak = s.stop();
    memLog("B2 unpaired flood", base, peak, rssBytes(pid));
    expect(sent, "the target cut us off long before 100 MiB were accepted").toBeLessThan(40 * MiB);
    expect(peak - base).toBeLessThan(24 * MiB);
    expect(fdCount(pid), "no descriptor left behind").toBeLessThanOrEqual(fds0 + 2);
    const r = await dial(real, target);
    expect(r.ok, r.error).toBe(true);
  }, T);

  test("B3 a post-authentication frame header announcing 70,000 bytes closes the connection AT THE HEADER (nothing waits for the body)", async () => {
    const target = dev("hd-target");
    await target.ready();
    const p = new Scripted();
    await trustScripted(target, [p]);
    const raw = await openHandshaken(target.port, p.seed);
    holdSock({ sock: raw.sock });
    const head = Buffer.alloc(4);
    head.writeUInt32BE(70_000);
    raw.sock.write(Buffer.concat([head, Buffer.alloc(100, 7)])); // the header and 100 bytes of the body only
    await waitUntil(() => raw.closed(), 4000, "destroyed at the header, before the 70,000 byte body arrived");
    const v = await lastSyncOf(target, p.id);
    expect(v === undefined || v.last_sync === null || v.last_sync?.pull?.state === "failed", "if recorded at all, the session failed").toBe(true);
  }, T);

  test("B3 a frame of exactly 65,535 bytes after authentication is still accepted by the framing (a real sync of a large batch works)", async () => {
    const a = dev("fr-a"), b = dev("fr-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    await writeEvents(a, 400);
    const r = await syncWith(b, a);
    expect(r.outcome.state).toBe("complete");
  }, T);
});

describe("B5/B6/B13: connection counts", () => {
  test("B5 40 idle TCP connections: at most 16 stay, the first 24 are closed oldest first, a real peer completes meanwhile, descriptors <= baseline + 64", async () => {
    const a = dev("c5-a"), b = dev("c5-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    await writeEvents(b, 5);
    const pid = a.proc.pid!;
    const fds0 = fdCount(pid);
    const socks = [];
    for (let i = 0; i < 40; i++) { const s = await openRaw(a.port); socks.push(s); held.push({ destroy: () => s.sock.destroy() }); await sleep(20); }
    await sleep(1500);
    const alive = socks.map((s) => !s.closed());
    console.log(`[B5] alive after 40 idle connections: ${alive.filter(Boolean).length}; first 24 closed: ${alive.slice(0, 24).every((x) => !x)}`);
    expect(alive.filter(Boolean).length, "at most 16 unauthenticated connections").toBeLessThanOrEqual(16);
    expect(alive.slice(0, 24).every((x) => !x), "the OLDEST 24 were evicted").toBe(true);
    expect(alive.slice(24).every(Boolean), "the newest 16 are still open").toBe(true);
    expect(fdCount(pid) - fds0, "descriptors at most baseline + 64").toBeLessThanOrEqual(64);
    const r = await dial(a, b);
    expect(r.ok, `a legitimate peer completes meanwhile: ${r.error}`).toBe(true);
    const r2 = await dial(b, a);
    expect(r2.ok, `and can dial us meanwhile: ${r2.error}`).toBe(true);
  }, T);

  test("B6 200 mixed attempts (idle, unpaired handshake, paired idle, finished-and-silent): descriptors never above baseline + 64, back to baseline afterwards", async () => {
    const a = dev("c6-a");
    await a.ready();
    const peers = Array.from({ length: 8 }, () => new Scripted());
    await trustScripted(a, peers);
    const pid = a.proc.pid!;
    const fds0 = fdCount(pid);
    let maxFd = fds0;
    const socks: Array<{ sock: { destroy(): void } }> = [];
    for (let i = 0; i < 200; i++) {
      const kind = i % 4;
      try {
        if (kind === 0) socks.push(await openRaw(a.port));
        else if (kind === 1) socks.push(await openHandshaken(a.port, new Uint8Array(randomBytes(32))));
        else if (kind === 2) socks.push(await openHandshaken(a.port, peers[i % peers.length]!.seed));
        else { const r = await runScripted(a, peers[i % peers.length]!, { holdOpen: true, maxMs: 8000 }); if (r.session) socks.push(r.session); }
      } catch { /* a refused connection is an acceptable result */ }
      if (i % 5 === 0) maxFd = Math.max(maxFd, fdCount(pid));
    }
    maxFd = Math.max(maxFd, fdCount(pid));
    console.log(`[B6] descriptors: baseline ${fds0}, max ${maxFd}`);
    expect(maxFd - fds0, "never above baseline + 64").toBeLessThanOrEqual(64);
    for (const s of socks) held.push({ destroy: () => s.sock.destroy() });
    for (const h of held.splice(0)) h.destroy();
    await waitUntil(() => fdCount(pid) <= fds0 + 3, 15_000, "descriptors return to baseline");
  }, T);

  test("B6 the 33rd (here: up to the 40th) finished-and-waiting socket evicts the OLDEST only after its drain: no message of ours is cut; a peer still writing gets a reset", async () => {
    const a = dev("c6b-a");
    await a.ready();
    const peers = Array.from({ length: 40 }, () => new Scripted());
    await trustScripted(a, peers);
    const pid = a.proc.pid!;
    const fds0 = fdCount(pid);
    const runs = [];
    for (let i = 0; i < 40; i++) {
      const r = await runScripted(a, peers[i]!, { holdOpen: true, maxMs: 15_000 });
      runs.push(r);
      expect(r.error, `session ${i}`).toBeUndefined();
      held.push({ destroy: () => r.session?.sock.destroy() });
      if (i === 0) { // the oldest keeps WRITING after the target finished
        const w = setInterval(() => { try { r.session!.sock.write(Buffer.alloc(2048, 1)); } catch { /* closed */ } }, 50);
        held.push({ destroy: () => clearInterval(w) });
      }
    }
    await sleep(1500);
    // at most 32 finished-and-waiting: the 33rd evicted the oldest
    expect(fdCount(pid) - fds0, "at most 32 finished-and-waiting descriptors after 40 sessions (+ 1 slack)").toBeLessThanOrEqual(33);
    const first = runs[0]!;
    expect(first.session!.ended(), "the oldest socket was closed by the target").toBe(true);
    expect(first.session!.lastError(), "a peer that was still writing gets a reset (documented behaviour, 6.9)").toMatch(/ECONNRESET|EPIPE/);
    for (const r of runs) {
      const types = r.received.map((m) => m.type);
      expect(types, "every session received our HELLO and our ACK before anything was cut").toEqual(expect.arrayContaining(["HELLO", "CHANGES_ACK"]));
    }
    for (const r of runs.slice(8)) expect(r.session!.lastError(), "the newest 32 were not reset").toBe("");
  }, T);

  test("B13 the pairing offer port: 40 idle connections, at most 16 held, a real second device still completes the ceremony", async () => {
    const a = dev("c13-a"), b = dev("c13-b");
    await readyAll([a, b]);
    const offer = await a.rpc("pairing_offer", { name: a.name });
    const port = decodePairingCode(offer.qr_text).connect.port;
    const socks = [];
    for (let i = 0; i < 40; i++) { const s = await openRaw(port); socks.push(s); held.push({ destroy: () => s.sock.destroy() }); await sleep(20); }
    await sleep(1500);
    const alive = socks.filter((s) => !s.closed()).length;
    console.log(`[B13] alive on the pairing offer port: ${alive}`);
    expect(alive, "at most 16 unauthenticated connections on the offer listener").toBeLessThanOrEqual(16);
    await b.rpc("pairing_accept", { qr_text: offer.qr_text, name: b.name });
    await waitUntil(async () => (await a.rpc("device_info")).paired_peers.some((p: any) => p.device_id === b.deviceId), 10_000, "A trusts B after the ceremony");
  }, T);
});

describe("B7/B8/B9: sessions finish cleanly under back-pressure; throughput", () => {
  test("B7 both sides finish large queues at once (3,000 changes each way): both COMPLETE, no drain stall, clean exit", async () => {
    const a = dev("q7-a"), b = dev("q7-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    await writeEvents(a, 3000, "A7");
    await writeEvents(b, 3000, "B7");
    const [ra, rb] = await Promise.all([syncWith(a, b, { timeoutMs: 300_000 }), syncWith(b, a, { timeoutMs: 300_000 })]);
    expect(ra.outcome.state, "a pulled").toBe("complete");
    expect(rb.outcome.state, "b pulled").toBe("complete");
    const r2 = await syncWith(a, b);
    expect(r2.outcome.state).toBe("complete");
    expect(countOrigin(a, b.deviceId)).toBe(countOrigin(b, b.deviceId));
    for (const d of [a, b]) expect(logText(d), d.name).not.toMatch(/SyncDrainStalled|stalled while sending/i);
    for (const d of [a, b]) { d.proc.stdin!.end(); const { code } = await d.exited; expect(code, `${d.name} exits with status 0`).toBe(0); }
  }, T);

  test("B7 the same through a throttled metered relay (about 300 KB/s from the target): both COMPLETE", async () => {
    const a = dev("q7t-a"), b = dev("q7t-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    await writeEvents(a, 1500, "A7t");
    await writeEvents(b, 1500, "B7t");
    const relay = await meteredRelay(() => b.port, { bytesPerSecFromTarget: 300_000 });
    held.push({ destroy: () => relay.close() });
    const r = await syncWith(a, b, { port: relay.port, timeoutMs: 400_000 });
    expect(r.outcome.state).toBe("complete");
    const r2 = await syncWith(b, a, { timeoutMs: 400_000 });
    expect(r2.outcome.state).toBe("complete");
    expect(relay.bytes.fromTarget, "the relay really carried the data").toBeGreaterThan(500_000);
    for (const d of [a, b]) expect(logText(d), d.name).not.toMatch(/SyncDrainStalled|stalled while sending/i);
  }, T);

  test("B8 throughput: the 6,000-change real-transport sync, before (f281c2e) and after, wall time reported, at most 1.5x slower", async () => {
    const time = async (bundlePath: string, label: string): Promise<number> => {
      const x = new RealSidecar(`tp-${label}-a`, bundlePath), y = new RealSidecar(`tp-${label}-b`, bundlePath);
      all.push(x, y); x.start(); y.start();
      await readyAll([x, y]);
      await pairDevices(x, y);
      await writeEvents(x, 6000, "TP");
      const t0 = Date.now();
      const r = await syncWith(y, x, { timeoutMs: 600_000 });
      const ms = Date.now() - t0;
      expect(r.outcome.state).toBe("complete");
      return ms;
    };
    const old = buildOldSidecar("f281c2e");
    let before = 0, after = 0;
    try { before = await time(old.bundle, "old"); } finally { old.cleanup(); }
    for (const d of all.splice(0)) await d.stop();
    after = await time(bundle, "new");
    console.log(`[B8] 6,000-change sync: before ${before} ms, after ${after} ms, ratio ${(after / before).toFixed(2)}`);
    expect(after / before, `after ${after} ms vs before ${before} ms`).toBeLessThanOrEqual(1.5);
  }, 1_200_000);

  test("B9 discard mode: after our engine finished the peer keeps sending 10 MiB; it is drained and dropped, memory flat, the peer's close completes", async () => {
    const target = dev("ds-target");
    await target.ready();
    const p = new Scripted();
    await trustScripted(target, [p]);
    const pid = target.proc.pid!;
    const w = await runScripted(target, p, {}); // one warm-up session before the baseline, as in the other memory tests (r6)
    expect(w.error).toBeUndefined();
    await sleep(1000);
    const base = rssBytes(pid);
    const r = await runScripted(target, p, { holdOpen: true });
    expect(r.error).toBeUndefined();
    const sock = r.session!.sock;
    holdSock(r.session!);
    // Design r5 test 9 / DC-08 C.3.1: the junk starts only AFTER our engine finished. Observable signal: the target's FIN (it leaves only after the
    // engine's drain, sync_runtime finish().then; our socket is half-open so the FIN is seen, never answered). A clean FIN, not a reset.
    await waitUntil(() => r.session!.ended(), 10_000, "the target finished its session and sent its FIN");
    expect(r.session!.lastError(), "the target's session ended cleanly (FIN, no reset)").toBe("");
    expect(sock.destroyed, "our socket is still open: only the target's side is finished").toBe(false);
    const junk = Buffer.concat([Buffer.from([0, 0, 0xff, 0xff]), randomBytes(65_535)]);
    const t0 = Date.now();
    for (let i = 0; i < 160; i++) { // 10 MiB
      if (sock.destroyed) break;
      if (!sock.write(junk)) await new Promise<void>((res) => { sock.once("drain", res); sock.once("close", res); setTimeout(res, 3000); });
    }
    const wrote = Date.now() - t0;
    expect(sock.destroyed && r.session!.lastError() !== "", `the target must not reset a peer that is still draining (error ${r.session!.lastError()})`).toBe(false);
    await r.session!.done();
    await waitUntil(() => sock.destroyed, 8000, "the connection ends after our close");
    const after = rssBytes(pid);
    console.log(`[B9] 10 MiB written in ${wrote} ms; rss ${(base / MiB).toFixed(0)} -> ${(after / MiB).toFixed(0)} MiB`);
    expect(after - base).toBeLessThan(24 * MiB);
  }, T);

  test("B9b undecryptable bytes while our session is still running fail closed: connection closed, failure visible, nothing used, process lives, the next session completes", async () => {
    // Earlier in the session instead of the post-ACK window (5 ms polls, not deterministic): after the target's HELLO the target waits for our
    // messages; one frame that fails AEAD kills the transport (DC-05 6.3, fail closed), nothing of it reaches the engine.
    const target = dev("dj-target");
    await target.ready();
    const p = new Scripted();
    await trustScripted(target, [p]);
    const pid = target.proc.pid!;
    const before = target.stderr.length;
    const r = await runScripted(target, p, { stallAfterHello: true, maxMs: 20_000 });
    expect(r.received.map((m) => m.type), "session was running: we got the target's HELLO").toContain("HELLO");
    holdSock(r.session!);
    const frame = Buffer.concat([Buffer.from([0, 0, 0, 100]), randomBytes(100)]);
    r.session!.sock.write(frame);
    await waitUntil(() => r.session!.ended(), 10_000, "the target closed the connection after the undecryptable frame");
    const failLog = target.stderr.slice(before).join("\n");
    console.log(`[B9b] log after junk: ${failLog.split("\n").filter((l) => /decrypt|session|fail|sync/i.test(l)).slice(0, 5).join(" | ")}`);
    expect(failLog, "the failure is visible in the log").toMatch(/inbound sync session failed/);
    expect(countOrigin(target, p.id), "nothing from the junk was applied").toBe(0);
    expect(q<any>(target, "SELECT 1 FROM quarantine WHERE origin_device_id = ?", p.id).length, "nothing was set aside either").toBe(0);
    expect(() => process.kill(pid, 0), "the process lives").not.toThrow();
    expect(target.proc.exitCode, "the process did not exit").toBeNull();
    r.session!.sock.destroy();
    const r2 = await runScripted(target, p, {});
    expect(r2.error, "the next normal session completes").toBeUndefined();
    expect(r2.received.map((m) => m.type)).toEqual(expect.arrayContaining(["HELLO", "CHANGES_ACK"]));
  }, T);

  test("B9c a batch with a good record, a record nested 20,000 levels deep and another good record: both good ones applied, one stub without the raw value, process lives, next session works", async () => {
    // DC-08 C.11 step 2: deeper than 64 levels is not measured and counts as over the limit -> stub. Scripted peer: the deep text cannot go through JSON.stringify.
    const target = dev("dp-target");
    await target.ready();
    const p = new Scripted();
    await trustScripted(target, [p]);
    const pid = target.proc.pid!;
    const hl = (n: number) => 1_900_000_000_000 + n;
    const good = (n: number) => evRec(p.id, n, hl(n));
    const DEPTH = 20_000;
    const deepText = (n: number): string => { // built without recursion: prefix + repeated openers + repeated closers + suffix
      const head = JSON.stringify({ ...good(n), payload: "@@" });
      const [pre, post] = head.split('"@@"') as [string, string];
      return pre + '{"value":' + '{"a":'.repeat(DEPTH) + "1" + "}".repeat(DEPTH) + "}" + post;
    };
    const marker = (n: number) => ({ local_seq: n, __deep: true });
    const text = (rid: number, recs: unknown[]) =>
      `{"v":1,"type":"CHANGES_BATCH","request_id":${rid},"changes":[${recs.map((x: any) => (x.__deep ? deepText(x.local_seq) : JSON.stringify(x))).join(",")}]}`;
    const serve = (rs: Array<{ device_id: string; lo: number; hi: number }>) => rs.map((range) => ({ range, records: [good(1), marker(2), good(3)].filter((x: any) => x.local_seq >= range.lo && x.local_seq <= range.hi) }));
    const r = await runScripted(target, p, { announce: { [p.id]: 3 }, serve, batchText: text, perBatch: 10, maxMs: 60_000 });
    expect(r.error, "our side of the session ran through").toBeUndefined();
    expect(r.requests.length, "the target asked for numbers 1-3").toBeGreaterThan(0);
    await waitUntil(() => countOrigin(target, p.id) >= 2, 15_000, "both good records applied");
    expect(countOrigin(target, p.id), "numbers 1 and 3 applied, 2 not").toBe(2);
    expect(q<any>(target, "SELECT local_seq FROM changes WHERE device_id = ? ORDER BY local_seq", p.id).map((x) => x.local_seq)).toEqual([1, 3]);
    const rows = q<any>(target, "SELECT * FROM quarantine WHERE origin_device_id = ?", p.id);
    expect(rows.length, "exactly one set-aside stub").toBe(1);
    expect(rows[0].origin_seq).toBe(2);
    const stub = JSON.parse(rows[0].raw_record);
    expect(stub.tide_stub).toBe("too_large");
    expect(rows[0].raw_record.length, "stub without the raw value").toBeLessThan(1000);
    expect(rows[0].raw_record).not.toMatch(/"a"\s*:\s*\{/);
    expect(String(rows[0].quarantine_reason)).toMatch(/record_too_large/);
    expect(() => process.kill(pid, 0), "the process lives").not.toThrow();
    expect(target.proc.exitCode).toBeNull();
    const r2 = await runScripted(target, p, { announce: { [p.id]: 3 } });
    expect(r2.error, "the next session works").toBeUndefined();
    expect(r2.received.map((m) => m.type)).toEqual(expect.arrayContaining(["HELLO", "CHANGES_ACK"]));
    expect(countOrigin(target, p.id)).toBe(2);
    expect(q<any>(target, "SELECT 1 FROM quarantine WHERE origin_device_id = ?", p.id).length, "still one stub").toBe(1);
  }, T);
});

describe("B10-B12: the inbound session cap", () => {
  async function sixteenLive(target: RealSidecar) {
    const peers = Array.from({ length: 16 }, () => new Scripted());
    await trustScripted(target, peers);
    const live = [];
    for (const p of peers) {
      const r = await runScripted(target, p, { stallAfterHello: true, maxMs: 20_000 });
      expect(r.error, "a session below the cap is served").toBeUndefined();
      expect(r.received.map((m) => m.type)).toContain("HELLO");
      live.push(r);
      held.push({ destroy: () => r.session?.sock.destroy() });
    }
    return live;
  }
  test("B10 16 live inbound sessions, then a real third device dials: the 17th is reset, the dialer reports 'The connection was interrupted.', no refusal is counted, the next dial works once a session ends", async () => {
    const a = dev("c10-a"), c = dev("c10-c");
    await readyAll([a, c]);
    await pairDevices(a, c);
    const live = await sixteenLive(a);
    for (let i = 0; i < 2; i++) {
      const r = await dial(c, a);
      expect(r.ok, "the 17th session is not served").toBe(false);
      expect(r.error).toMatch(/The connection was interrupted\./);
      expect(r.error).not.toMatch(/refused the connection|doesn't accept/i);
    }
    const v = await pairedView(c, a.deviceId);
    expect(v.doesnt_accept, "no 'doesn't accept the connection' line after two attempts").toBe(false);
    expect(v.refused_us, "never shown as a refusal").toBe(false);
    live[0]!.session!.sock.destroy();
    await waitUntil(async () => (await dial(c, a)).ok, 15_000, "after one of the 16 ends, the next dial succeeds", 500);
  }, T);

  test("B11 unpaired handshakes while 16 sessions are live: still DENY_UNPAIRED (a clean close), not a reset", async () => {
    const a = dev("c11-a");
    await a.ready();
    await sixteenLive(a);
    const raw = await openHandshaken(a.port, new Uint8Array(randomBytes(32)));
    holdSock({ sock: raw.sock });
    await waitUntil(() => raw.ended() || raw.closed(), 5000, "refused");
    expect(raw.reset(), "a clean close, not a reset").toBe(false);
    expect(raw.lastError()).toBe("");
    expect(logText(a)).toMatch(/DENY_UNPAIRED/);
  }, T);

  test("B12 a throw inside createSyncEngine does not leak a slot: 17 failing attempts, then 16 sessions and a good dial still work", async () => {
    const a = dev("c12-a", { TIDE_TEST_FAIL_ENGINE_CREATE: "17" }), c = dev("c12-c");
    await readyAll([a, c]);
    await pairDevices(a, c);
    for (let i = 0; i < 17; i++) {
      const r = await dial(c, a);
      expect(r.ok, `attempt ${i + 1} fails by fault injection`).toBe(false);
    }
    expect((await dial(c, a)).ok, "the 18th attempt is served").toBe(true);
    await sixteenLive(a);
    expect(logText(a)).not.toMatch(/busy|session cap/i); // 16 sessions fit: no slot was leaked
  }, T);

  test("B12 a paused device (A2) with 16 live inbound sessions still answers 'HELLO then close': an honest peer sees an interrupted session, never a refusal", async () => {
    const a = mk("Alpha", bundle, all), b = mk("Bravo", bundle, all), c = mk("Charlie", bundle, all);
    for (const d of [a, b, c]) await d.ready();
    await pairDevices(a, b); await pairDevices(a, c);
    await writeEvents(a, 3);
    await tryBoth(a, b); await tryBoth(a, c);
    const live = await sixteenLive(a);
    expect(live.length).toBe(16);
    await makeClaim(c, a.deviceId, 999);
    await tryDial(a, c);
    await waitFor(() => hasMarker(a), 20_000, "A paused by C's claim");
    for (let i = 0; i < 3; i++) await tryDial(b, a);
    const v = await pairedView(b, a.deviceId);
    expect(v.refused_us, "B is never refused").toBe(false);
    expect(v.doesnt_accept).toBe(false);
    expect(v.last_sync?.pull?.state, "not failed").not.toBe("failed");
  }, T);
});

describe("B50: the version tag", () => {
  test("B50 the previous build (tide-sync/3, f281c2e) and the new one refuse each other on both sides; two new builds sync", async () => {
    const prev = buildOldSidecar("f281c2e");
    try {
      const pa = new RealSidecar("t50-pa", prev.bundle), pb = new RealSidecar("t50-pb", prev.bundle);
      all.push(pa, pb); pa.start(); pb.start();
      await readyAll([pa, pb]);
      await pairDevices(pa, pb);
      await stopKeep(pb);
      const nb = new RealSidecar("t50-nb", bundle);
      all.push(nb);
      cpSync(pb.dir, nb.dir, { recursive: true });
      nb.start();
      await nb.ready();
      const r1 = await dial(nb, pa);
      expect(r1.ok, "new dials previous").toBe(false);
      expect(r1.error).toMatch(/incompatible version/i);
      const r2 = await dial(pa, nb);
      expect(r2.ok, "previous dials new").toBe(false);
      expect(r2.error).toMatch(/incompatible version/i);
      expect(logText(nb)).toMatch(/incompatible version/i);
    } finally { prev.cleanup(); }
    const x = dev("t50-x"), y = dev("t50-y");
    await readyAll([x, y]);
    await pairDevices(x, y);
    await writeEvents(x, 3);
    expect((await syncWith(y, x)).outcome.state).toBe("complete");
  }, T);
});
