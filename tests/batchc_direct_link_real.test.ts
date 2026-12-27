// Batch C (owner 2026-12-10): unpairing cuts ONLY the direct link. Design C r2 section 8, tests R1, R2, R3, R4, R6.
// REAL built sidecars over real loopback TCP + Noise_XX + real SQLite. Nothing here is mocked; events are made through the
// real create_event op, syncs through the real sync_now op, unpairs through the real unpair_device op.
// Replaces tests/probes/unpair_scope_real.test.ts (which RECORDED the old mesh-wide behaviour).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, seed, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, tryDial, tryBoth, sleep, dropFolders, stopKeep, startAgain } from "./helpers/a2_real.ts";
import { q, openDb } from "./helpers/stepb_real.ts";
import { loadRecs } from "./helpers/batchb_real.ts";
import { meteredRelay } from "./helpers/batchb_real.ts";
import { REVOKED_REPAIR_MESSAGE } from "../src/network/pairing_manager.ts";

const TAG = "batchcdl";
let bundle = "";
const all: RealSidecar[] = [];
const closers: Array<() => void> = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const c of closers.splice(0)) { try { c(); } catch { /* best effort */ } }
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders([]);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 400_000;
const START = Date.UTC(2027, 0, 20, 10), HOUR = 3_600_000;
let k = 0;
const mkEv = (d: RealSidecar, title: string) => d.rpc("create_event", { input: { title, description: "", startMs: START + (k++) * HOUR, endMs: START + k * HOUR - 1_800_000, allDay: false } });
const titles = async (d: RealSidecar): Promise<string[]> => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title).sort();
const status = (d: RealSidecar, id: string): string | undefined => q<{ status: string }>(d, "SELECT status FROM peers WHERE device_id = ?", id)[0]?.status;
const noRevocationTables = (d: RealSidecar): boolean => q(d, "SELECT name FROM sqlite_master WHERE name LIKE 'revocation%'").length === 0;
const unpair = (d: RealSidecar, w: RealSidecar) => d.rpc("unpair_device", { device_id: w.deviceId, confirm: true });
const refusedLog = (d: RealSidecar): boolean => d.stderr.some((l) => /sync refused: DENY_REVOKED/.test(l));

/** Fully paired triangle L, M, W with every device holding one pre-existing appointment, all converged. */
async function triangle() {
  const L = dev("L"), M = dev("M"), W = dev("W");
  await readyAllNamed([L, M, W]);
  await pairDevices(L, M); await pairDevices(M, W); await pairDevices(L, W);
  await mkEv(L, "pre-L"); await mkEv(M, "pre-M"); await mkEv(W, "pre-W");
  await tryBoth(L, M); await tryBoth(M, W); await tryBoth(L, W); await tryBoth(L, M);
  expect(await titles(L), "setup: converged").toEqual(["pre-L", "pre-M", "pre-W"]);
  expect(await titles(M)).toEqual(["pre-L", "pre-M", "pre-W"]);
  expect(await titles(W)).toEqual(["pre-L", "pre-M", "pre-W"]);
  return { L, M, W };
}

describe("R1 (probe inverted): L unpairs W; M never does", () => {
  test("only the L-W link is cut: M still trusts W and syncs with it in both directions; W's and M's later changes reach L; all converge", async () => {
    const { L, M, W } = await triangle();
    const res = await unpair(L, W);
    expect(res).toMatchObject({ ok: true, already: false });
    expect("peers_to_tell" in res, "nothing is told").toBe(false);
    expect(status(L, W.deviceId)).toBe("revoked");

    await tryBoth(L, M); // the old build carried a signed record to M here
    expect(status(M, W.deviceId), "M never unpaired W: still trusted").toBe("trusted");
    expect(noRevocationTables(L) && noRevocationTables(M) && noRevocationTables(W), "no record or ACK store exists anywhere").toBe(true);

    await mkEv(W, "post-W"); await mkEv(M, "post-M");
    const mw = await tryDial(M, W), wm = await tryDial(W, M);
    expect(mw.ok, `M dials W: ${mw.error}`).toBe(true);
    expect(wm.ok, `W dials M: ${wm.error}`).toBe(true);
    expect(refusedLog(M), "M never refuses W").toBe(false);
    await tryBoth(L, M);
    expect(await titles(M)).toContain("post-W");
    expect(await titles(L), "post-W reaches L through M").toContain("post-W");
    expect(await titles(W), "post-M reaches W").toContain("post-M");
    expect(await titles(L)).toContain("post-M");

    // the L-W link itself is refused both ways
    const lw = await tryDial(L, W);
    expect(lw.ok, "L does not dial W").toBe(false);
    const wl = await tryDial(W, L);
    expect(wl.ok, "W dialing L is refused").toBe(false);
    expect(refusedLog(L), "L log: DENY_REVOKED").toBe(true);

    for (let i = 0; i < 2; i++) { await tryBoth(L, M); await tryBoth(M, W); }
    const tl = await titles(L), tm = await titles(M), tw = await titles(W);
    expect(tl).toEqual(tm);
    expect(tw).toEqual(tm);
    expect(tl).toEqual(["post-M", "post-W", "pre-L", "pre-M", "pre-W"]);
  }, T);
});

describe("R2: L accepts W's changes relayed via M, at any seq", () => {
  test("changes W made before the unpair that L never got, and later ones, arrive via M; nothing is dropped, no quarantine", async () => {
    const { L, M, W } = await triangle();
    await mkEv(W, "w-before-1"); await mkEv(W, "w-before-2");
    await tryBoth(M, W); // M has them, L has not
    const lAppliedBefore = q<{ n: number }>(L, "SELECT COALESCE(MAX(local_seq),0) n FROM changes WHERE device_id = ?", W.deviceId)[0]!.n;
    await unpair(L, W);
    await mkEv(W, "w-after-1"); await mkEv(W, "w-after-2");
    await tryBoth(M, W);
    await tryBoth(L, M);
    const t = await titles(L);
    for (const x of ["w-before-1", "w-before-2", "w-after-1", "w-after-2"]) expect(t, x).toContain(x);
    const lAppliedAfter = q<{ n: number }>(L, "SELECT MAX(local_seq) n FROM changes WHERE device_id = ?", W.deviceId)[0]!.n;
    expect(lAppliedAfter, "seqs above what L held at unpair time are stored").toBeGreaterThan(lAppliedBefore + 3);
    expect(q(L, "SELECT 1 FROM quarantine WHERE raw_record LIKE ?", `%${W.deviceId}%`)).toHaveLength(0);
    expect(noRevocationTables(L)).toBe(true);
  }, T);

  test("a W change held in pending_changes on L at unpair time drains later (reverse of the old delete above the cutoff)", async () => {
    const { L, M, W } = await triangle();
    await mkEv(W, "gap-1"); await mkEv(W, "gap-2"); await mkEv(W, "gap-3");
    await tryBoth(M, W);
    const recs = loadRecs(M, W.deviceId);
    const top = recs[recs.length - 1]!;
    const base = q<{ n: number }>(L, "SELECT COALESCE(MAX(local_seq),0) n FROM changes WHERE device_id = ?", W.deviceId)[0]!.n;
    expect(top.local_seq, "setup: W's newest seq is beyond L's frontier by at least two").toBeGreaterThanOrEqual(base + 2);
    // L holds only W's newest change, parked in pending_changes (waiting for the gap), exactly as a mid-stream arrival would be.
    await stopKeep(L);
    const db = openDb(L, false);
    try {
      db.prepare("INSERT INTO pending_changes (device_id, local_seq, record_payload, received_at_hlc) VALUES (?,?,?,?)")
        .run(W.deviceId, top.local_seq, JSON.stringify(top), top.hlc_timestamp);
      // start-up is an automatic session and would drain the held change at once: L restarts knowing no
      // peer address, so the later Sync now calls are its first sessions.
      db.prepare("UPDATE peers SET last_endpoint_host = NULL, last_endpoint_port = NULL, last_endpoint_seen = NULL").run();
    } finally { db.close(); }
    await startAgain(L);
    expect(q(L, "SELECT 1 FROM pending_changes WHERE device_id = ?", W.deviceId), "setup: the held change is there").toHaveLength(1);
    await unpair(L, W);
    expect(q(L, "SELECT 1 FROM pending_changes WHERE device_id = ?", W.deviceId), "unpair keeps the held change").toHaveLength(1);
    await tryBoth(L, M);
    await tryBoth(L, M);
    expect(q(L, "SELECT 1 FROM pending_changes WHERE device_id = ?", W.deviceId), "the gap filled through M: the held change drained").toHaveLength(0);
    expect(await titles(L)).toEqual(expect.arrayContaining(["gap-1", "gap-2", "gap-3"]));
  }, T);
});

describe("R3: unpair while a session with W is running (relay-throttled real session)", () => {
  test("the running L-W session ends with reason 'removed'; L opens no new session with W; M-W is unaffected", async () => {
    // No earlier L-W contact: L knows W only by the throttled relay address.
    const L = dev("L"), M = dev("M"), W = dev("W");
    await readyAllNamed([L, M, W]);
    await pairDevices(L, M); await pairDevices(M, W); await pairDevices(L, W);
    for (let i = 0; i < 1500; i++) await mkEv(W, `bulk-${i}`);
    const relay = await meteredRelay(() => W.port, { bytesPerSecFromTarget: 60_000 });
    closers.push(() => relay.close());
    await seed(L, W, relay.port); // address only: the click below is the ONLY session on the throttled relay
    let early: unknown;
    const running = L.rpc("sync_now", { device_id: W.deviceId }, 300_000).then((r) => ({ r }), (e: Error) => ({ e }));
    void running.then((x) => { early = x; });
    const start = Date.now();
    while (relay.bytes.fromTarget < 50_000 && early === undefined && Date.now() - start < 60_000) await sleep(100);
    if (early !== undefined) throw new Error("setup: the sync ended early: " + JSON.stringify(early).slice(0, 1500));
    expect(relay.bytes.fromTarget, "setup: the L-W session is really transferring").toBeGreaterThan(0);
    await unpair(L, W);
    const out: any = await running;
    const outcome = out.r?.outcome;
    expect(outcome?.reason ?? out.e?.message, "the session ends as removed").toMatch(/removed/);
    const connsAfter = relay.conns();
    const again = await tryDial(L, W);
    expect(again.ok, "no new L-W session").toBe(false);
    expect(relay.conns(), "L opened no new connection to W").toBe(connsAfter);
    // M-W is untouched and moves the data
    const mw = await tryDial(M, W);
    expect(mw.ok, `M dials W: ${mw.error}`).toBe(true);
    expect((await titles(M)).filter((x) => x.startsWith("bulk-")).length, "M receives W's backlog").toBeGreaterThan(0);
  }, 900_000);
});

describe("R4: stolen-device semantics under direct-link unpairing", () => {
  test("W paired with L, M, N. Unpair on L only: W's later changes still reach L via M/N. Then unpair on M and N: nothing new from W reaches anyone; what is applied stays", async () => {
    const L = dev("L"), M = dev("M"), N = dev("N"), W = dev("W");
    await readyAllNamed([L, M, N, W]);
    for (const [a, b] of [[L, M], [L, N], [M, N], [W, L], [W, M], [W, N]] as const) await pairDevices(a, b);
    await mkEv(W, "w1");
    for (const x of [L, M, N]) await tryBoth(W, x);
    await tryBoth(L, M); await tryBoth(M, N);
    for (const x of [L, M, N]) expect(await titles(x), "setup").toContain("w1");

    await unpair(L, W);
    await mkEv(W, "w2");
    await tryBoth(W, M); await tryBoth(W, N);
    await tryBoth(L, M); await tryBoth(L, N);
    expect(await titles(L), "L unpaired W but W's later change still reaches L via M/N").toContain("w2");

    // W's w3 is received by M only; M then unpairs W, and so does N. L still gets what M already holds (accepted consequence, pinned).
    await mkEv(W, "w3");
    await tryBoth(W, M);
    await unpair(M, W); await unpair(N, W);
    await mkEv(W, "w4");
    for (const x of [L, M, N]) { const r = await tryDial(W, x); expect(r.ok, `W dials ${x.name} after every device unpaired it`).toBe(false); }
    await tryBoth(M, L); await tryBoth(N, L); await tryBoth(M, N);
    expect(await titles(L), "w3 was already applied on M before M unpaired: it still reaches L").toContain("w3");
    for (const x of [L, M, N]) expect(await titles(x), `${x.name}: nothing made after the last unpair arrives`).not.toContain("w4");
    for (const x of [L, M, N]) expect(await titles(x), `${x.name}: what was applied stays`).toContain("w1");
  }, T);
});

describe("R6: unpaired on every device", () => {
  test("W is isolated; pre-unpair data stays everywhere; W dialing any device is refused; re-pair with the same id is refused; a fresh id pairs", async () => {
    const { L, M, W } = await triangle();
    await unpair(L, W); await unpair(M, W);
    await mkEv(W, "lonely");
    for (const x of [L, M]) {
      const r = await tryDial(W, x);
      expect(r.ok, `W dialing ${x.name} is refused`).toBe(false);
      expect(refusedLog(x), `${x.name} logs DENY_REVOKED`).toBe(true);
    }
    await tryBoth(L, M);
    for (const x of [L, M]) {
      expect(await titles(x), `${x.name} keeps what W made before`).toEqual(["pre-L", "pre-M", "pre-W"]);
    }
    // same id: L shows a code, W scans it: refused with the approved sentence
    const offer = await L.rpc("pairing_offer", { name: "L" });
    let err = "";
    try { await W.rpc("pairing_accept", { qr_text: offer.qr_text, name: "W" }); } catch (e) { err = (e as Error).message; }
    expect(err).toContain(REVOKED_REPAIR_MESSAGE);
    expect(status(L, W.deviceId)).toBe("revoked");
    // a fresh id (a new device that started fresh) pairs and receives everything
    const F = dev("F");
    await readyAllNamed([F]);
    const offer2 = await L.rpc("pairing_offer", { name: "L" });
    await F.rpc("pairing_accept", { qr_text: offer2.qr_text, name: "F" });
    await tryBoth(F, L);
    expect(await titles(F)).toEqual(["pre-L", "pre-M", "pre-W"]);
  }, T);
});
