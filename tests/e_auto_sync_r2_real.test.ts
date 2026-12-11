// Round 2 (independent test author), REAL built sidecars, real TCP + Noise_XX. Automatic sync review findings:
//  MAJOR-1: only a REAL appearance of a peer starts an automatic session. The Rust shell re-sends every live mDNS entry as
//           "added" about every 25 s; a re-announcement with the same address must start nothing.
//  MAJOR-2: with max_concurrent_sessions = 1 a push reaches every peer (queued), not just the first.
//  m1:      the production mix: an automatic discovery session is in flight, then Sync now waits and returns its OWN result.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, announce, seed, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, sleep, dropFolders, countingRelay, writeEvents } from "./helpers/a2_real.ts";
import { meteredRelay } from "./helpers/batchb_real.ts";
import { until } from "./completion_rule_helpers.ts";
import { instancePrefix } from "../src/network/discovery.ts";

const TAG = "eautosync2";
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
const T = 300_000;
const START = Date.UTC(2027, 6, 5, 10);
let k = 0;
const mkEv = (d: RealSidecar, title: string) =>
  d.rpc("create_event", { input: { title, description: "", startMs: START + (k++) * 3_600_000, endMs: START + k * 3_600_000 - 1_800_000, allDay: false } });
const titles = async (d: RealSidecar): Promise<string[]> => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title).sort();
const removed = (dialer: RealSidecar, peer: RealSidecar) =>
  dialer.rpc("mdns_event", { kind: "removed", instance_name: `${instancePrefix(peer.deviceId)}-abcd`, hosts: ["127.0.0.1"], port: peer.port, interface: "", observed_at: Date.now(), ttl_ms: 120_000 });

describe("MAJOR-1: only a real appearance starts a session", () => {
  test("the same 'added' answer again and again starts nothing; a changed address, or a removal followed by a new answer, starts exactly one session each", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    const r1 = await countingRelay(() => B.port), r2 = await countingRelay(() => B.port);
    closers.push(() => r1.close(), () => r2.close());
    const total = () => r1.count() + r2.count();
    await announce(A, B, r1.port); // first sight of B: a real appearance
    await until(async () => total() >= 1, "the first answer starts a session", 20_000);
    await sleep(3_000);
    expect(total(), "one answer = one session").toBe(1);
    for (let i = 0; i < 3; i++) { await announce(A, B, r1.port); await sleep(300); } // what the 25 s browse loop does
    await sleep(3_000);
    expect(total(), "identical answers (same host and port) start no session").toBe(1);
    await announce(A, B, r2.port); // B's address changed: a real change
    await until(async () => total() >= 2, "a changed address starts a session", 20_000);
    await sleep(3_000);
    expect(total(), "the changed address made exactly one session").toBe(2);
    await removed(A, B); // B went away and is seen again: a real appearance
    await announce(A, B, r2.port);
    await until(async () => total() >= 3, "removed, then seen again, starts a session", 20_000);
    await sleep(3_000);
    expect(total(), "exactly one session for the reappearance").toBe(3);
  }, T);
});

describe("MAJOR-2: the concurrency cap queues, it does not drop", () => {
  test("max_concurrent_sessions 1, two paired peers: one write on A reaches BOTH without any sync_now", async () => {
    const A = dev("A"), B = dev("B"), C = dev("C");
    await readyAllNamed([A, B, C]);
    await pairDevices(A, B); await pairDevices(A, C);
    await A.rpc("update_settings", { sync_debounce_seconds: 1, max_concurrent_sessions: 1 });
    await seed(A, B); await seed(A, C); // addresses known, no discovery trigger: the debounce push is the only trigger
    await mkEv(A, "cap-1");
    await until(async () => (await titles(B)).includes("cap-1") && (await titles(C)).includes("cap-1"), "cap-1 on B and on C", 40_000);
  }, T);
});

describe("production mix: automatic discovery session in flight, then Sync now", () => {
  test("Sync now waits for the automatic session to end, then runs its OWN session and returns its OWN result", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await A.rpc("update_settings", { sync_debounce_seconds: 120 }); // only the discovery session may start by itself
    await writeEvents(A, 300, "mix"); // a backlog that takes a few seconds over the throttled relay
    const relay = await meteredRelay(() => B.port, { bytesPerSecFromTarget: 80_000, bytesPerSecToTarget: 80_000 });
    closers.push(() => relay.close());
    await announce(A, B, relay.port); // automatic session: 1 connection, throttled
    await until(async () => relay.conns() >= 1 && relay.bytes.toTarget > 20_000, "the automatic session is moving data", 30_000);
    let done = false;
    const manual = A.rpc("sync_now", { device_id: B.deviceId }, 120_000).then((r) => { done = true; return r; });
    await sleep(500);
    expect(done, "Sync now waits while the automatic session is still running").toBe(false);
    expect(relay.conns(), "and has not dialed in parallel").toBe(1);
    const r: any = await manual;
    expect(relay.conns(), "Sync now ran its OWN session after the automatic one (a second connection)").toBe(2);
    expect(r?.outcome?.state, `its own result: ${JSON.stringify(r).slice(0, 400)}`).toBe("complete");
    expect((await titles(B)).length, "B holds the backlog").toBe(300);
  }, T);
});
