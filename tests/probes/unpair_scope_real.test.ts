// Probe: scope of an unpair. L unpairs W; M never does. Real sidecars, real Noise TCP. RECORDS observed behaviour.
import { afterAll, describe, expect, test } from "vitest";
import { join } from "node:path";
import { RealSidecar, REPO_ROOT, pairDevices, syncWith } from "../real_sidecar.ts";
import { q } from "../helpers/stepb_real.ts";

const BUNDLE = join(REPO_ROOT, "dist", "sidecar.mjs");
const all: RealSidecar[] = [];
afterAll(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const log = (s: string) => console.log(`PROBE ${s}`);
const mk = (n: string) => { const d = new RealSidecar(n, BUNDLE, 0, { TZ: "Europe/Berlin" }); all.push(d); d.start(); return d; };
const peerStatus = (d: RealSidecar, id: string) => q<{ status: string }>(d, "SELECT status FROM peers WHERE device_id = ?", id)[0]?.status;
const titles = async (d: RealSidecar) => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title).sort();
const START = Date.UTC(2027, 0, 20, 10), HOUR = 3_600_000;
const mkEv = (d: RealSidecar, title: string) => d.rpc("create_event", { input: { title, description: "", startMs: START, endMs: START + HOUR, allDay: false } });
async function tryDial(a: RealSidecar, b: RealSidecar): Promise<string> {
  try { const r = await syncWith(a, b); return `state=${r?.outcome?.state} outcome=${JSON.stringify(r?.outcome)}`; }
  catch (e) { return `ERROR ${e instanceof Error ? e.message : String(e)}`; }
}

describe("unpair scope: L unpairs W, M does not", () => {
  test("record observed behaviour", async () => {
    const L = mk("L"), M = mk("M"), W = mk("W");
    for (const d of [L, M, W]) await d.ready();
    await pairDevices(L, M); await pairDevices(M, W); await pairDevices(L, W);
    await mkEv(L, "pre-L"); await mkEv(M, "pre-M"); await mkEv(W, "pre-W");
    for (const [a, b] of [[L, M], [M, W], [L, W], [M, L], [W, M], [W, L]] as const) await syncWith(a, b);
    log(`baseline titles L=${await titles(L)} M=${await titles(M)} W=${await titles(W)}`);

    await L.rpc("unpair_device", { device_id: W.deviceId, confirm: true });
    log(`after unpair: L sees W=${peerStatus(L, W.deviceId)} M sees W=${peerStatus(M, W.deviceId)}`);
    expect(peerStatus(L, W.deviceId)).toBe("revoked");

    log(`L->M sync (carries record): ${await tryDial(L, M)}`);
    await tryDial(M, L);
    const mStatus = peerStatus(M, W.deviceId);
    const mRecs = q<any>(M, "SELECT revoked_device_id, revoked_after_seq, verification_state FROM revocation_records");
    log(`M sees W status=${mStatus} records=${JSON.stringify(mRecs)}`);

    await mkEv(W, "post-W"); await mkEv(M, "post-M");
    // Q1: does M accept a direct session with W (both directions)?
    const mw = await tryDial(M, W), wm = await tryDial(W, M);
    log(`Q1 M dials W: ${mw}`); log(`Q1 W dials M: ${wm}`);
    log(`Q1 stderr M (revok|reject|refus|untrust): ${M.stderr.filter((l) => /revok|reject|refus|untrust|not trusted/i.test(l)).slice(-8).join(" || ")}`);
    log(`Q1 stderr W: ${W.stderr.filter((l) => /revok|reject|refus|untrust|not trusted/i.test(l)).slice(-8).join(" || ")}`);
    // Q2
    await tryDial(L, M); await tryDial(M, L);
    const tM = await titles(M), tL = await titles(L), tW = await titles(W);
    log(`Q2 post-W on M: ${tM.includes("post-W")}; on L (via M): ${tL.includes("post-W")}`);
    // Q3
    log(`Q3 post-M on W: ${tW.includes("post-M")}`);
    log(`final titles L=${tL} M=${tM} W=${tW}`);
    log(`final peers: M sees W=${peerStatus(M, W.deviceId)} W sees M=${peerStatus(W, M.deviceId)} W sees L=${peerStatus(W, L.deviceId)}`);
    // sanity only: the observed facts are in the PROBE lines above
    expect(["trusted", "revoked"]).toContain(mStatus);
  }, 240_000);
});
