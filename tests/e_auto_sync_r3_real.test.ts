// Round 3 (independent test author), REAL built sidecars, real TCP + Noise_XX. Automatic sync review findings:
//  MINOR-3: after an unpair during a running session, the stored last outcome of that device is gone (DC-07 C.3: "the stored
//           last outcome goes with the pairing"), also after a restart, for an automatic and for a manual session.
//  MINOR-2: a stored last-known address plus an "added" push right after start (what the shell's push_snapshot does) is ONE
//           session, not two.
//  MINOR-4b: restore detection fires on the AUTOMATIC start-up pass (no manual sync, stored addresses kept).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { cpSync } from "node:fs";
import { buildSidecar, removeBuild, pairDevices, announce, seed, type RealSidecar } from "./real_sidecar.ts";
import { mk, readyAllNamed, sleep, dropFolders, writeEvents, tryBoth, ownMax, backupFolder, hasMarker, status, stopKeep, startAgain, waitFor } from "./helpers/a2_real.ts";
import { meteredRelay } from "./helpers/batchb_real.ts";
import { q, openDb } from "./helpers/stepb_real.ts";
import { until } from "./completion_rule_helpers.ts";
import { rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { shortDeviceId } from "../src/security/revocation.ts";

const TAG = "eautosync3";
let bundle = "";
const all: RealSidecar[] = [];
const closers: Array<() => void> = [];
const kept: string[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const c of closers.splice(0)) { try { c(); } catch { /* best effort */ } }
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders(kept);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;
const quiet = (d: RealSidecar) => d.rpc("update_settings", { sync_debounce_seconds: 120 });
const titles = async (d: RealSidecar): Promise<number> => ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).length;
const lastRows = (d: RealSidecar, id: string): number => q<{ n: number }>(d, "SELECT COUNT(*) AS n FROM peer_last_sync WHERE device_id = ?", id)[0]!.n;

describe("MINOR-3: unpair during a running session leaves no stored last outcome", () => {
  for (const mode of ["automatic", "manual"] as const) {
    test(`${mode} session to W in flight, L unpairs W: no peer_last_sync row once sessions settle, and none after a restart of L`, async () => {
      const L = dev("L"), W = dev("W");
      await readyAllNamed([L, W]);
      await pairDevices(L, W);
      await quiet(L); await quiet(W);
      await writeEvents(W, 300, "bk"); // W's backlog: L pulls it slowly over the throttled relay
      const relay = await meteredRelay(() => W.port, { bytesPerSecFromTarget: 60_000, bytesPerSecToTarget: 60_000 });
      closers.push(() => relay.close());
      let manual: Promise<unknown> = Promise.resolve();
      if (mode === "automatic") await announce(L, W, relay.port);
      else { await seed(L, W, relay.port); manual = L.rpc("sync_now", { device_id: W.deviceId }, 120_000).catch((e) => e); }
      await until(async () => relay.conns() >= 1 && relay.bytes.fromTarget > 20_000, "the session is moving data", 30_000);
      expect(await titles(L), "setup: the pull is not finished").toBeLessThan(300);
      const mark = L.stderr.length;
      await L.rpc("unpair_device", { device_id: W.deviceId, confirm: true });
      await manual;
      // settle: the stopped session reports its end in the log (the short id only); then give the rest a moment
      const ended = `sync with ${shortDeviceId(W.deviceId)}:`;
      await waitFor(() => L.stderr.slice(mark).some((l) => l.includes(ended)), 20_000, "the stopped session's end line").catch(() => undefined);
      await sleep(2_000);
      expect(lastRows(L, W.deviceId), "no stored last outcome for the unpaired device").toBe(0);
      await L.restart({});
      expect(lastRows(L, W.deviceId), "and still none after the restart").toBe(0);
    }, T);
  }
});

describe("MINOR-2: start-up pass plus the shell's 'added' push is one session", () => {
  test("stored last-known address, restart, 'added' for the same peer right after start: exactly one session to it", async () => {
    const A = dev("A"), B = dev("B");
    await readyAllNamed([A, B]);
    await pairDevices(A, B);
    await quiet(A); await quiet(B);
    const relay = await meteredRelay(() => B.port, { bytesPerSecFromTarget: 60_000, bytesPerSecToTarget: 60_000 });
    closers.push(() => relay.close());
    await seed(A, B, relay.port);
    await A.rpc("sync_now", { device_id: B.deviceId }, 60_000); // stores the address that worked
    expect(q<{ p: number | null }>(A, "SELECT last_endpoint_port AS p FROM peers WHERE device_id = ?", B.deviceId)[0]!.p, "setup: A stored B's address").toBe(relay.port);
    await writeEvents(B, 300, "bk"); // a backlog, so the start-up session is still running when the push arrives
    const before = relay.conns();
    await A.restart({}); // the start-up pass dials the stored address
    await announce(A, B, relay.port); // the shell's push_snapshot, right after start
    await until(async () => (await titles(A)) >= 300, "A holds B's backlog", 60_000);
    await sleep(4_000);
    expect(relay.conns() - before, "exactly one session to B after the restart").toBe(1);
  }, T);
});

describe("MINOR-4b: the restore warning appears on the automatic start-up pass", () => {
  test("restored folder keeps its stored peer address; start, no Sync now: the warning appears", async () => {
    const a = dev("Alpha"), b = dev("Bravo");
    await readyAllNamed([a, b]);
    await pairDevices(a, b);
    await quiet(a); await quiet(b);
    await writeEvents(a, 50, "Base");
    await tryBoth(a, b);
    const base = ownMax(a);
    expect(ownMax(b, a.deviceId), "setup: B holds all 50").toBe(base);
    const bak = await backupFolder(a, kept);
    await quiet(a);
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, b);
    expect(ownMax(b, a.deviceId), "setup: B knows the 5 lost changes").toBe(base + 5);
    await stopKeep(a);
    for (const n of readdirSync(a.dir)) rmSync(join(a.dir, n), { recursive: true, force: true });
    cpSync(bak, a.dir, { recursive: true }); // a restore; the stored peer address is NOT cleared
    const db = openDb(a, true);
    const stored = (db.prepare("SELECT last_endpoint_port AS p FROM peers WHERE device_id = ?").get(b.deviceId) as { p: number | null }).p;
    db.close();
    expect(stored, "setup: the restored folder still knows B's address").toBe(b.port);
    expect(hasMarker(a), "no warning before the start").toBe(false);
    await startAgain(a); // no tryDial, no sync_now: only the automatic start-up pass can find out
    await waitFor(() => hasMarker(a), 30_000, "the restore marker from the automatic start-up pass");
    const w = (await status(a)).restore_warning;
    expect(w, "status carries a warning").not.toBeNull();
    expect(JSON.stringify(w), "the warning names the reporting device").toContain(b.name);
  }, T);
});
