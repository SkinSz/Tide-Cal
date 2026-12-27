// Batch E, gap G1 (DC-13 section 3.1, automatic sync): devices converge WITHOUT any test-called sync_now.
// REAL built sidecars, real TCP + Noise_XX, real SQLite. The only help a test gives is what the shell gives:
// the discovery answer (mdns_event "added", via announce) and the user's saved setting (update_settings, debounce 1 s,
// the minimum the product allows; no new knob). After that nothing but the product's own timers may move data.
// AMENDED in round 2 by the test owner (frozen r1 hash superseded by autosync-tests-r2.sha256), three reasons:
//  (i) mid-cut test: the 3rd relay connection was B's legitimate debounce push for its own trigger write, not a
//      second continuation. Fixed in the SETUP: both debounces are 120 s (no push can fire in the window), the
//      trigger write happens BEFORE the relay count is armed, and only B's discovery session dials through the relay.
//      The count stays exactly 2 (the cut one + one continuation).
//  (ii) "Start fresh quiesce": the process exits within milliseconds of the request, so a 3 s debounce could never
//      fire in the test. It now uses debounce 1 s and sends start_fresh 900 ms after the write, and its title says
//      what it proves (no pending write reaches the peer). The stopped-runtime property itself is proven by
//      tests/scheduler_runtime_r2.test.ts ("stop() with a pending debounce"); no real-instance seam can observe it.
//  (iii) the "reads ... settings save" test never saved settings; it now really sends update_settings and asserts no dial.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, announce, syncWith, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, sleep, dropFolders, countingRelay, tryDial, makeClaim, waitFor, hasMarker, writeEvents, stopKeep, startAgain } from "./helpers/a2_real.ts";
import { Relays, addEvents, eventIds, until } from "./completion_rule_helpers.ts";

const TAG = "eautosync";
let bundle = "";
const all: RealSidecar[] = [];
const relays = new Relays();
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  relays.closeAll();
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders([]);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;
const START = Date.UTC(2027, 3, 5, 10);
let k = 0;
const mkEv = (d: RealSidecar, title: string) =>
  d.rpc("create_event", { input: { title, description: "", startMs: START + (k++) * 3_600_000, endMs: START + k * 3_600_000 - 1_800_000, allDay: false } });
const titles = async (d: RealSidecar): Promise<string[]> => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title).sort();
const fast = (d: RealSidecar) => d.rpc("update_settings", { sync_debounce_seconds: 1 });
/** the discovery answers a running shell would give; no session is started by this */
async function discover(ds: RealSidecar[]): Promise<void> {
  for (const x of ds) for (const y of ds) if (x !== y) await announce(x, y);
}
/** Count the connections that reach a relay's target. */
const counted = (r: Awaited<ReturnType<Relays["route"]>>): { n: () => number } => {
  let n = 0;
  const orig = r._accept.bind(r);
  r._accept = (b, p) => { n++; orig(b, p); };
  return { n: () => n };
};

describe("G1: automatic sync on real instances, no sync_now anywhere", () => {
  test("three paired devices: a change made on one reaches both others by the product's own scheduler within 30 s; a second change too", async () => {
    const A = dev("A"), B = dev("B"), C = dev("C");
    await readyAllNamed([A, B, C]);
    await pairDevices(A, B); await pairDevices(B, C); await pairDevices(A, C);
    for (const d of [A, B, C]) await fast(d);
    await discover([A, B, C]);
    await mkEv(A, "auto-1");
    await until(async () => (await titles(B)).includes("auto-1") && (await titles(C)).includes("auto-1"), "auto-1 on B and C without any sync_now", 30_000);
    await mkEv(C, "auto-2");
    await until(async () => (await titles(A)).includes("auto-2") && (await titles(B)).includes("auto-2"), "auto-2 on A and B without any sync_now", 30_000);
    const ta = await titles(A);
    expect(ta).toEqual(["auto-1", "auto-2"]);
    expect(await titles(B)).toEqual(ta);
    expect(await titles(C)).toEqual(ta);
    expect(new Set(await eventIds(B)).size, "no duplicate events").toBe(2);
  }, T);

  test("a connection cut in the middle of an automatic session is continued once: the same final state as without the cut, no duplicates", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    const slow = (d: RealSidecar) => d.rpc("update_settings", { sync_debounce_seconds: 120 }); // no debounce push inside the counted window
    await slow(A); await slow(B);
    await addEvents(A, 800, "bulk"); // 800 records of about 800 bytes: 256 per batch, 4 batches
    await mkEv(B, "trigger"); // B's own change, written BEFORE the count is armed
    const route = await relays.route(A.port);
    const conns = counted(route);
    route.cutAfter(3); // the first connection ends cleanly after batch 3; a continuing one has only 32 records left
    await announce(B, A, route.port); // B's discovery session is the only thing that dials through the relay
    await until(async () => (await eventIds(B)).length >= 801, "B holds all 800 + its own without any sync_now", 60_000);
    const have = await eventIds(B);
    expect(new Set(have).size, "no duplicates").toBe(have.length);
    await until(async () => (await eventIds(A)).length >= 801, "A holds B's trigger event", 30_000);
    expect(new Set(await eventIds(A))).toEqual(new Set(await eventIds(B)));
    await sleep(1_000);
    expect(conns.n(), "the cut really happened and the continuation made exactly one more connection").toBe(2);
  }, T);
});

// ---- Variants (independent test author, round 1). Same rules: no sync_now / sync-triggering RPC after setup. ----
const quiet = (ms = 4_000) => sleep(ms); // lets announce-triggered (discovery) passes finish before a baseline count is taken

describe("G1 variants: each trigger path on real instances", () => {
  test("peer announced AFTER the write: the change still arrives by itself (debounce/discovery, no stranded change)", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await fast(A); await fast(B);
    await mkEv(A, "late-announce");
    await sleep(2_500); // the debounce (1 s) fires while nobody is known by address
    await announce(A, B); await announce(B, A);
    await until(async () => (await titles(B)).includes("late-announce"), "late-announce on B without any sync_now", 30_000);
  }, T);

  test("peer offline at write time, then comes up: the change is delivered by itself (startup or discovery), not stranded", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await fast(A);
    await announce(A, B);
    await stopKeep(B); // B is off
    await mkEv(A, "while-offline");
    await sleep(3_000); // debounce fires, the dial fails or is skipped
    await startAgain(B); // B comes back (new port); the shell would announce it
    await announce(A, B); await announce(B, A);
    await until(async () => (await titles(B)).includes("while-offline"), "while-offline on B without any sync_now", 45_000);
  }, T);

  test("restart of a device with unsynced local changes: the startup pass delivers them (nothing announced after the restart)", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await syncWith(A, B); // stores B's last-known address on A
    await A.rpc("update_settings", { sync_debounce_seconds: 120 }); // the debounce can never fire before the restart
    await mkEv(A, "unsynced-at-restart");
    expect(await titles(B)).not.toContain("unsynced-at-restart");
    await stopKeep(A); await startAgain(A); // default debounce again; NO announce, NO write after the restart
    await until(async () => (await titles(B)).includes("unsynced-at-restart"), "unsynced-at-restart on B from A's startup pass", 30_000);
  }, T);

  test("no ping-pong: a change applied from a remote peer does not make the receiver dial back; one write = one session", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await fast(A); await fast(B);
    const toB = await countingRelay(() => B.port); // every A -> B dial
    const toA = await countingRelay(() => A.port); // every B -> A dial
    try {
      await announce(A, B, toB.port); await announce(B, A, toA.port);
      await quiet(); // baseline: whatever the announcements caused is over
      const b0 = toB.count(), a0 = toA.count();
      await mkEv(A, "one-write");
      await until(async () => (await titles(B)).includes("one-write"), "one-write on B", 30_000);
      await quiet(8_000); // far more than debounce (1 s) + backoff-free retry time
      expect(toB.count() - b0, "A made exactly one connection for its one write").toBe(1);
      expect(toA.count() - a0, "B never dialed back because of a change it received").toBe(0);
    } finally { toB.close(); toA.close(); }
  }, T);

  test("reads and repeated settings saves arm nothing: no connection after only reads and update_settings", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await fast(A); await fast(B);
    const toB = await countingRelay(() => B.port);
    try {
      await announce(A, B, toB.port); await announce(B, A);
      await quiet();
      const n0 = toB.count();
      for (let i = 0; i < 3; i++) {
        await A.rpc("list_events", { from_ms: null, to_ms: null });
        await A.rpc("device_info");
        await A.rpc("list_conflicts");
        await A.rpc("update_settings", { sync_debounce_seconds: 1 }); // a real settings save, repeated
      }
      await sleep(4_000);
      expect(toB.count() - n0, "reads and settings saves started no session").toBe(0);
    } finally { toB.close(); }
  }, T);

  test("Start fresh: a write still waiting for its debounce (due 100 ms after the request) never reaches the peer; the quiesce itself is proven in scheduler_runtime_r2", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    const toB = await countingRelay(() => B.port);
    try {
      await announce(A, B, toB.port); await announce(B, A);
      await quiet();
      await A.rpc("update_settings", { sync_debounce_seconds: 1 });
      await mkEv(A, "pending-at-quiesce");
      await sleep(900); // the debounce is due about 100 ms after the request
      const reply = await A.rpc("start_fresh", { confirmed: true }, 120_000); // quiesce happens before the reply
      expect(reply).toMatchObject({ ok: true, restarting: true });
      const n0 = toB.count();
      await A.exited;
      await sleep(5_000); // well past the 1 s the debounce would have needed
      expect(toB.count() - n0, "no dial after quiesce").toBe(0);
      expect(await titles(B)).not.toContain("pending-at-quiesce");
    } finally { toB.close(); }
  }, T);

  test("paused device dials nobody; after Start fresh and re-pairing, the peer's data flows by itself", async () => {
    const A = dev("A"), B = dev("B"), C = dev("C");
    await readyAllNamed([A, B, C]);
    await pairDevices(A, B); await pairDevices(A, C);
    await writeEvents(A, 2, "seed");
    await syncWith(B, A); await syncWith(C, A);
    await makeClaim(C, A.deviceId, 999);
    await tryDial(A, C);
    await waitFor(() => hasMarker(A), 20_000, "A paused by C's claim");
    await writeEvents(B, 2, "from-B"); // B has news; A is paused
    const toB = await countingRelay(() => B.port);
    try {
      await announce(A, B, toB.port); // the shell's discovery answer reaches the paused A
      await A.rpc("update_settings", { sync_debounce_seconds: 1 });
      await sleep(6_000);
      expect(toB.count(), "paused A made no outgoing connection").toBe(0);
    } finally { toB.close(); }
    await A.rpc("start_fresh", { confirmed: true }, 120_000);
    await A.exited; await startAgain(A); // the resume
    await pairDevices(A, B);
    await fast(A); await fast(B);
    await announce(A, B); await announce(B, A);
    await until(async () => (await titles(A)).some((t) => t.startsWith("from-B")), "B's data on resumed A without sync_now", 45_000);
  }, T);
});
