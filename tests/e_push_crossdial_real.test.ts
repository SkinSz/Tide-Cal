// Batch E, gaps G3 and G8 (DC-08 completion rule; DC-13 section 4.1 one session per pair). REAL built sidecars, real TCP + Noise_XX.
// G3: no false success when the LISTENER is the receiver (the dialer pushes: it answers the listener's request, and the byte
//     relay cuts the dialer's side). The listener must not record a complete pull, and the dialer must not learn "peer complete".
// G8: A dials B while B dials A at the same moment: both end with the same state, no loss, no duplicate apply.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createServer, connect, type Socket } from "node:net";
import { buildSidecar, removeBuild, pairDevices, seed, listenAny, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, dropFolders } from "./helpers/a2_real.ts";
import { q } from "./helpers/stepb_real.ts";
import { addEvents, eventIds, lastSyncOf, until, trySync } from "./completion_rule_helpers.ts";

const TAG = "epushx";
let bundle = "";
const all: RealSidecar[] = [];
const servers: Array<{ close(): void }> = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const s of servers.splice(0)) { try { s.close(); } catch { /* best effort */ } }
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders([]);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;

/**
 * Byte relay for the DIALER's outgoing side (dialer -> listener), frame by frame. After the n-th complete batch frame
 * (> 8 KiB, < 65,535 bytes) of the dialer: "fin" ends the listener's side cleanly, "reset" sends the listener an RST.
 * The dialer's connection is dropped. It only copies bytes otherwise.
 */
async function pushCutRelay(targetPort: number, how: "fin" | "reset"): Promise<{ port: number; cuts: () => number; arm(n: number): void }> {
  let cuts = 0, n = Infinity;
  const srv = createServer({ allowHalfOpen: true }, (dialer: Socket) => {
    const lis = connect({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true });
    let buf = Buffer.alloc(0), big = 0, done = false;
    dialer.on("data", (c) => {
      if (done) return;
      buf = Buffer.concat([buf, c]);
      while (buf.length >= 4) {
        const l = buf.readUInt32BE(0);
        if (buf.length < 4 + l) break;
        lis.write(buf.subarray(0, 4 + l));
        const isBatch = l > 8192 && l < 65535;
        buf = buf.subarray(4 + l);
        if (isBatch && ++big === n) {
          done = true; cuts++;
          if (how === "fin") lis.end(); else lis.resetAndDestroy();
          dialer.destroy();
          return;
        }
      }
    });
    lis.on("data", (c) => { if (!done) dialer.write(c); });
    lis.on("end", () => { if (!done) dialer.end(); });
    lis.on("error", () => dialer.destroy());
    dialer.on("end", () => { if (!done) lis.end(); });
    dialer.on("error", () => lis.destroy());
  });
  const port = await listenAny(srv);
  servers.push({ close: () => srv.close() });
  return { port, cuts: () => cuts, arm: (m: number) => { n = m; } };
}

describe("G3: push direction, the listener is the receiver", () => {
  for (const how of ["fin", "reset"] as const) {
    test(`the dialer's data stream is cut (${how}) after batch 2 of 800: the listener does not report a complete pull, holds only what arrived, and the next sync completes it once`, async () => {
      const L = dev("L"), D = dev("D"); // L listens and receives; D dials and sends
      await readyAllNamed([L, D]);
      await pairDevices(L, D);
      await D.rpc("update_settings", { sync_debounce_seconds: 120 }); // r2: D's own writes must not start an automatic push into the cut
      const relay = await pushCutRelay(L.port, how); // D's remembered address for L is the relay from its first sync on
      await trySync(D, L, relay.port); await trySync(L, D); // converged, clean history, relay passes everything
      await addEvents(D, 800, "push");
      relay.arm(2);
      const first = await trySync(D, L, relay.port);
      expect(relay.cuts(), "setup: the cut happened").toBe(1);
      const held = (await eventIds(L)).length;
      expect(held, "L holds fewer than D made (the cut was real)").toBeLessThan(800);
      // the listener's own record of this session
      await new Promise((r) => setTimeout(r, 1500));
      const ls = await lastSyncOf(L, D);
      expect(ls?.pull?.state, `L must not say its pull from D is complete while events are missing: ${JSON.stringify(ls)}`).not.toBe("complete");
      // the dialer must not conclude that the other side has everything
      if (first.resolved) {
        const dls = await lastSyncOf(D, L);
        expect(dls?.peer, `D must not learn "complete" about L: ${JSON.stringify(dls)} / ${JSON.stringify(first.result?.outcome)}`).not.toBe("complete");
      }
      // resume: one clean sync from L's side pulls the rest, exactly once
      const second = await trySync(L, D);
      expect(second.resolved, JSON.stringify(second)).toBe(true);
      const have = await eventIds(L);
      expect(new Set(have).size, "no duplicates").toBe(have.length);
      expect(new Set(have)).toEqual(new Set(await eventIds(D)));
      expect(have.length).toBe(800);
    }, T);
  }
});

describe("G8: simultaneous cross-dial", () => {
  test("A dials B while B dials A, both with a backlog: both end with the union, no duplicate apply, no lost change, and every change row exists exactly once", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await seed(A, B); await seed(B, A);
    await addEvents(A, 300, "fromA");
    await addEvents(B, 300, "fromB");
    const base = q<{ n: number }>(A, "SELECT COUNT(*) n FROM changes")[0]!.n + q<{ n: number }>(B, "SELECT COUNT(*) n FROM changes")[0]!.n;
    const [x, y] = await Promise.all([trySync(A, B), trySync(B, A)]);
    // a second concurrent session of the same pair may be refused or coalesced; neither may be a silent success with missing data
    // r2: the former `received >= 0` check could not fail and is gone; the real checks are the final state and last_sync below
    expect(x.resolved || y.resolved, "at least one of the two concurrent sessions ran to an answer: " + JSON.stringify([x, y])).toBe(true);
    // converge by plain sequential syncs afterwards (bounded)
    for (let i = 0; i < 3; i++) { await trySync(A, B); await trySync(B, A); }
    const ia = await eventIds(A), ib = await eventIds(B);
    expect(ia.length, "A holds 600").toBe(600);
    expect(new Set(ia).size).toBe(600);
    expect(new Set(ia)).toEqual(new Set(ib));
    for (const d of [A, B]) {
      expect(q<{ n: number }>(d, "SELECT COUNT(*) n FROM changes")[0]!.n, `${d.name}: one change row per change (own + peer's rows counted before the sync)`).toBe(base);
      expect(q(d, "SELECT 1 FROM quarantine")).toHaveLength(0);
      expect(q(d, "SELECT 1 FROM pending_changes")).toHaveLength(0);
    }
    // each side's own record of the exchange exists and does not claim an incomplete pull
    for (const [d, p] of [[A, B], [B, A]] as const) {
      const ls = await until(async () => (await lastSyncOf(d, p))?.pull, `${d.name}'s last_sync`, 10_000);
      expect(ls.state, `${d.name}: ${JSON.stringify(ls)}`).toBe("complete");
    }
  }, T);
});
