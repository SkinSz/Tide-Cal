// Batch E, gap G5 (DC-27 and Appendix C): TR-7, TR-12 and M8 on REAL built sidecars (mirrors tests/dc27_unpair.test.ts, which is in-process).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, seed, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, tryDial, tryBoth, sleep, dropFolders, startAgain, waitFor, writeEvents } from "./helpers/a2_real.ts";
import { q } from "./helpers/stepb_real.ts";
import { meteredRelay } from "./helpers/batchb_real.ts";
import { REVOKED_REPAIR_MESSAGE } from "../src/network/pairing_manager.ts";

const TAG = "eunpair";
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
const T = 600_000;
const START = Date.UTC(2027, 5, 7, 10);
let k = 0;
const mkEv = (d: RealSidecar, title: string) =>
  d.rpc("create_event", { input: { title, description: "", startMs: START + (k++) * 3_600_000, endMs: START + k * 3_600_000 - 1_800_000, allDay: false } });
const titles = async (d: RealSidecar): Promise<string[]> => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title).sort();
const unpair = (d: RealSidecar, w: RealSidecar) => d.rpc("unpair_device", { device_id: w.deviceId, confirm: true });
const status = (d: RealSidecar, id: string): string | undefined => q<{ status: string }>(d, "SELECT status FROM peers WHERE device_id = ?", id)[0]?.status;
const nChanges = (d: RealSidecar, origin?: string): number =>
  origin ? q<{ n: number }>(d, "SELECT COUNT(*) n FROM changes WHERE device_id = ?", origin)[0]!.n : q<{ n: number }>(d, "SELECT COUNT(*) n FROM changes")[0]!.n;

describe("TR-7: events of the removed device stay, also after a restart", () => {
  test("L unpairs W; titles and change rows are unchanged, the same after L restarts; the revoked mark survives the restart", async () => {
    const L = dev("L"), W = dev("W");
    await readyAllNamed([L, W]);
    await pairDevices(L, W);
    await mkEv(L, "L1"); await mkEv(W, "W1"); await mkEv(W, "W2"); await mkEv(W, "W3");
    await tryBoth(L, W);
    const before = await titles(L);
    expect(before).toEqual(["L1", "W1", "W2", "W3"]);
    const rows = nChanges(L);
    await unpair(L, W);
    expect(await titles(L)).toEqual(before);
    expect(nChanges(L)).toBe(rows);
    await L.restart({});
    expect(await titles(L), "same list after the restart").toEqual(before);
    expect(nChanges(L), "same rows after the restart").toBe(rows);
    expect(status(L, W.deviceId), "still unpaired after the restart").toBe("revoked");
    const r = await tryDial(W, L);
    expect(r.ok, "W is still refused after the restart").toBe(false);
  }, T);
});

describe("TR-12: re-pair after Start fresh", () => {
  test("W starts fresh (new identity), pairs with L again and receives ALL of L's events; a third device paired after the unpair gets them too; nobody was told of the old identity", async () => {
    const L = dev("L"), W = dev("W");
    await readyAllNamed([L, W]);
    await pairDevices(L, W);
    await mkEv(L, "L1"); await mkEv(W, "OLD-W-1"); await mkEv(W, "OLD-W-2");
    await tryBoth(L, W);
    const oldId = W.deviceId;
    await unpair(L, W);
    // Start fresh: the product exits, the supervisor (this test, as in a2_start_fresh_real) starts it again on the same folder
    await W.rpc("start_fresh", { confirmed: true }, 120_000);
    await W.exited;
    await startAgain(W);
    expect(W.deviceId, "a new identity").not.toBe(oldId);
    await readyAllNamed([W]);
    expect(await titles(W), "the new calendar starts empty").toEqual([]);
    await pairDevices(L, W);
    expect(status(L, W.deviceId)).toBe("trusted");
    expect(status(L, oldId), "the old id stays revoked").toBe("revoked");
    await tryBoth(W, L);
    expect(await titles(W), "W holds everything L holds").toEqual(await titles(L));
    expect(await titles(W)).toEqual(["L1", "OLD-W-1", "OLD-W-2"]);
    const T3 = dev("T3");
    await readyAllNamed([T3]);
    await pairDevices(L, T3);
    await tryBoth(T3, L);
    expect(await titles(T3), "a third device paired after the unpair gets everything").toEqual(["L1", "OLD-W-1", "OLD-W-2"]);
  }, T);
});

describe("M8: a peer unpaired mid-session is not served and nothing more is applied from it", () => {
  test("W and L both hold a large backlog and the session runs over a throttled relay; L unpairs W while it runs; L's applied count of W's changes stops growing, W's session does not complete, a later dial is refused", async () => {
    const L = dev("L"), W = dev("W");
    await readyAllNamed([L, W]);
    await pairDevices(L, W);
    await writeEvents(L, 1200, "lb");
    await writeEvents(W, 1200, "wb");
    // W dials L through a relay that throttles both directions
    const relay = await meteredRelay(() => L.port, { bytesPerSecFromTarget: 60_000, bytesPerSecToTarget: 60_000 });
    closers.push(() => relay.close());
    await seed(W, L, relay.port); // address only, no discovery trigger: the interrupted session is the manual one below
    let early: unknown;
    const running = W.rpc("sync_now", { device_id: L.deviceId }, 300_000).then((r) => ({ r }), (e: Error) => ({ e }));
    void running.then((x) => { early = x; });
    const start = Date.now();
    while ((relay.bytes.toTarget < 40_000 || relay.bytes.fromTarget < 40_000) && early === undefined && Date.now() - start < 90_000) await sleep(100);
    if (early !== undefined) throw new Error("setup: the session ended early: " + JSON.stringify(early).slice(0, 1000));
    await unpair(L, W);
    const out: any = await running;
    const fromW = nChanges(L, W.deviceId);
    await sleep(2500);
    expect(nChanges(L, W.deviceId), "L applies nothing more from W after the unpair").toBe(fromW);
    expect(fromW, "L did not receive all of W's backlog").toBeLessThan(1200);
    const outcome = out.r?.outcome;
    expect(outcome?.state === "complete", `W's session must not report complete: ${JSON.stringify(out).slice(0, 600)}`).toBe(false);
    expect(nChanges(W, L.deviceId), "L served W nothing after the unpair: W is missing part of L's backlog").toBeLessThan(1200);
    const connsAfter = relay.conns();
    await seed(W, L, relay.port); // r2: the new dial goes THROUGH the relay, so the refusal is seen on the wire
    const again = await W.rpc("sync_now", { device_id: L.deviceId }, 60_000).then(() => ({ ok: true }), () => ({ ok: false }));
    expect(again.ok, "a new dial of W is refused").toBe(false);
    expect(status(L, W.deviceId)).toBe("revoked");
    expect(relay.conns(), "the new dial really reached L (and was refused there)").toBeGreaterThan(connsAfter);
  }, 900_000);
});
