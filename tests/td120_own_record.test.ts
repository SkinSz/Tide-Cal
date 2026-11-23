// TD-120 review-round-4 addition (INFERRED from code, now tested on real sidecars): two paired devices that
// share a label are named ONE way in a Sync now failure, the same way the device list names them.
// Plus: the Sync now op never reads the shared per-device record (source guard).
import { afterAll, beforeAll, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RealSidecar, announce, buildSidecar, freePort, pairDevices, removeBuild } from "./real_sidecar.ts";

const TAG = "td120-label";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 180_000);
afterAll(async () => {
  for (const d of live) await d.stop().catch(() => undefined);
  removeBuild(TAG);
});
const mk = async (name: string): Promise<RealSidecar> => {
  const d = new RealSidecar(name, bundle, await freePort());
  live.push(d);
  d.start();
  await d.ready();
  return d;
};

test("two devices that share a label are named one way in a failed Sync now", { timeout: 120_000 }, async () => {
  const a = await mk("lbl-a");
  const b = await mk("lbl-b");
  const c = await mk("lbl-c");
  await pairDevices(a, b);
  await pairDevices(a, c);
  await a.rpc("set_peer_nickname", { device_id: b.deviceId, nickname: "Anna's phone" });
  await a.rpc("set_peer_nickname", { device_id: c.deviceId, nickname: "Anna's phone" });
  const info = await a.rpc("device_info");
  const label = (info.paired_peers as Array<{ device_id: string; label: string }>).find((p) => p.device_id === b.deviceId)!.label;
  expect(label, "setup: the device list tells the two devices apart").toMatch(/^Anna's phone \([0-9a-f]{8}\)$/);
  const hole = await freePort(); // nothing listens: the dial is refused
  await announce(a, b, hole);
  const err = await a.rpc("sync_now", { device_id: b.deviceId }, 60_000).then(() => "", (e: Error) => e.message);
  expect(err, "the failure names the device as the device list does").toContain(`Could not connect to ${label}.`);
});

test("sync_now takes its result from its own dial, never from the shared per-device record", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "src/persistence/bridges/sidecar_server.ts"), "utf8");
  const start = src.indexOf('case "sync_now": {');
  const body = src.slice(start, src.indexOf('case "list_quarantine"', start));
  expect(body).not.toMatch(/lastSync|last_sync|peer_last_sync/);
});
