// Sync now reports ONLY its own outcome (review round 3, MAJOR, PROVEN): while B's Sync now keeps failing
// to connect, another session (A dials B) completes. B's Sync now must not report that session's result.
// Real built sidecars, real TCP + Noise. B's remembered address for A is dead and the announced one is a
// black hole (accepts TCP, never answers the handshake, so the dial times out).
import { afterAll, beforeAll, expect, test } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { RealSidecar, announce, buildSidecar, freePort, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";
import { JARGON, addEvents, eventIds } from "./completion_rule_helpers.ts";
import { manualSyncLine } from "../frontend/sync_lines.ts";

const TAG = "td064-ownresult";
let bundle = "";
const live: RealSidecar[] = [];
const servers: Server[] = [];
const socks: Socket[] = [];
beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 180_000);
afterAll(async () => {
  for (const s of socks) s.destroy();
  for (const s of servers) s.close();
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

test("a Sync now whose own attempts never connected does not report another session's result", { timeout: 120_000 }, async () => {
  const a = await mk("own-a");
  const b = await mk("own-b");
  await pairDevices(a, b);
  await a.restart({ TIDE_SYNC_PORT: String(await freePort()) }); // B's remembered address for A is now dead
  await syncWith(a, b); // converge (A dials B)
  const hole = await freePort();
  const srv = createServer((s) => void socks.push(s)); // accepts, never answers
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(hole, "127.0.0.1", () => r()));
  await addEvents(a, 50, "P");
  await announce(b, a, hole);
  let bSettled = false;
  const bNow = b
    .rpc("sync_now", { device_id: a.deviceId }, 120_000)
    .then((r) => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, e: e.message }))
    .finally(() => {
      bSettled = true;
    });
  await new Promise((r) => setTimeout(r, 1500)); // B's attempts are waiting on the black hole
  const aRes = await syncWith(a, b); // an inbound session on B, completes
  expect(aRes.outcome?.state, "test setup: the other session completed").toBe("complete");
  // Precondition (review r4): the other session finished while B's Sync now was still running;
  // otherwise this test could not see a borrowed result. A flag, not a clock.
  expect(bSettled, "test setup: B's Sync now is still pending when the other session completes").toBe(false);
  await addEvents(a, 20, "Q"); // after that session: B does not have these
  const res = await bNow;
  const attempts = res.ok ? res.r.attempts : [];
  expect(attempts.some((x: { outcome: string }) => x.outcome === "synced"), "none of B's own attempts connected").toBe(false);
  expect(res.ok, `B's Sync now must not report a result it did not make: ${JSON.stringify(res).slice(0, 300)}`).toBe(false);
  if (!res.ok) {
    expect(res.e, "plain wording").not.toMatch(JARGON);
    expect(manualSyncLine("Anna's phone", { device_id: a.deviceId, ok: false, error: res.e })).not.toMatch(/complete/i);
  }
  expect((await eventIds(b)).length, "B holds what the other session delivered").toBeGreaterThanOrEqual(50);
});
