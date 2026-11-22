// TD-064 over the REAL transport: two real built sidecar processes (real TCP +
// Noise_XX, own temp data dirs, own ports away from 47471, real pairing).
// Permanent regression test for "a backlog above ~80 events never syncs and the
// puller reports success".
//
// What is asserted (precisely):
//   1. COMPLETENESS: a fresh B that pulls from A (holding N ordinary events)
//      ends up holding all N events (checked by list_events and by the set of
//      event ids, not only the count), within 3 pulls.
//   2. NO FALSE SUCCESS: for every pull, if B's sync_now resolved normally
//      (the "success" the user sees), B's own event count after that pull must
//      equal N, OR the pull must not have been the one that was cut short.
//      Concretely: a resolved sync_now whose result says receivedApplied 0 with
//      no error while B still lacks events is a FAILURE of the test, as is a
//      resolved sync_now after which A logged "inbound sync session failed"
//      (the responder knew the session died; the puller must not call it ok).
//   3. MISMATCHED BUILD: the new build must refuse a REAL OLD build (commit
//      a34add4, built by the test) clearly in both roles: as dialer, sync_now
//      fails with an "incompatible version" message; as listener, it logs an
//      "incompatible version" line; no silent success.
//
// Build rule: builds its own bundle from current source (see real_sidecar.ts);
// never reads dist/sidecar.mjs (TD-082).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cpSync } from "node:fs";
import {
  RealSidecar,
  buildOldSidecar,
  buildSidecar,
  freePort,
  pairDevices,
  removeBuild,
  syncWith,
} from "./real_sidecar.ts";

const TAG = "td064-real";
let bundle = "";
const live: RealSidecar[] = [];

async function spawnDevice(name: string, env: NodeJS.ProcessEnv = {}): Promise<RealSidecar> {
  const d = new RealSidecar(name, bundle, await freePort(), env);
  live.push(d);
  d.start();
  await d.ready();
  return d;
}

beforeAll(async () => {
  bundle = buildSidecar(TAG);
}, 120_000);
afterAll(async () => {
  for (const d of live) await d.stop();
  removeBuild(TAG);
});

const description = (i: number): string =>
  `Agenda #${i}: Quartalsplanung mit dem Team Nord. Dial-in +49 30 1234567, Raum 3.14. ` +
  `Links: https://example.invalid/m/${i} — Budget, Roadmap, Büro Nord ☕`;

async function addEvents(a: RealSidecar, from: number, to: number): Promise<void> {
  for (let i = from; i < to; i++) {
    const start = Date.UTC(2026, 8, 11 + (i % 60), 8 + (i % 10), 0, 0);
    await a.rpc("create_event", {
      input: {
        title: `Planning session ${i} — Büro Nord`,
        description: i % 25 === 0 ? description(i).repeat(12) : description(i),
        startMs: start,
        endMs: start + 3_600_000,
        allDay: false,
      },
    });
  }
}
const ids = async (d: RealSidecar): Promise<Set<string>> =>
  new Set(((await d.rpc("list_events", { from_ms: null, to_ms: null })) as { event_id?: string; id?: string }[]).map((e) => (e.event_id ?? e.id)!));

type Pull = { resolved: boolean; result?: Record<string, unknown>; error?: string };
async function pull(b: RealSidecar, a: RealSidecar): Promise<Pull> {
  try {
    // TD-111: sync_now is addressed by device id; the dialer learns A's address first.
    const result = await syncWith(b, a, { timeoutMs: 60_000 });
    return { resolved: true, result };
  } catch (e) {
    return { resolved: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function checkBacklog(a: RealSidecar, n: number): Promise<void> {
  const b = await spawnDevice(`b${n}`);
  await pairDevices(a, b);
  const expected = await ids(a);
  expect(expected.size).toBe(n);
  const log: string[] = [];
  for (let k = 1; k <= 3; k++) {
    const failuresBefore = a.stderr.filter((l) => /inbound sync session failed/.test(l)).length;
    const p = await pull(b, a);
    await new Promise((r) => setTimeout(r, 300)); // let A's log line land
    const have = await ids(b);
    const failuresNow = a.stderr.filter((l) => /inbound sync session failed/.test(l)).length;
    log.push(`pull ${k}: ${JSON.stringify(p)} B holds ${have.size}/${n}, A session failures +${failuresNow - failuresBefore}`);
    // O2 (completion rule): a resolved sync_now whose outcome is INCOMPLETE is an interruption, not
    // the success this test guards; only a COMPLETE outcome (or none) is claimed as "ok".
    if (p.resolved && (p.result as { outcome?: { state?: string } }).outcome?.state !== "incomplete") {
      // NO FALSE SUCCESS
      // A resolved sync_now means B holds EVERY event of A after THAT pull
      // (no "applied > 0" escape: partial delivery is not a success).
      expect.soft(
        have.size === n,
        `FALSE SUCCESS: sync_now resolved ok but B holds ${have.size}/${n}\n${log.join("\n")}`,
      ).toBe(true);
      expect.soft(
        failuresNow - failuresBefore,
        `FALSE SUCCESS: A logged a failed session but B's sync_now resolved ok\n${log.join("\n")}\nA stderr: ${a.stderr.slice(-3).join(" | ")}`,
      ).toBe(0);
    }
    if (have.size === n) break;
  }
  const have = await ids(b);
  const missing = [...expected].filter((id) => !have.has(id));
  expect.soft(missing.length, `B is missing ${missing.length}/${n} events\n${log.join("\n")}`).toBe(0);
}

describe("TD-064 real transport: backlog above one Noise message", () => {
  let a: RealSidecar;
  beforeAll(async () => {
    a = await spawnDevice("a");
  });

  test("500 ordinary events arrive in full and no false success", { timeout: 240_000 }, async () => {
    const t0 = Date.now();
    await addEvents(a, 0, 500);
    await checkBacklog(a, 500);
    console.log(`[td064] 500-event scenario took ${Date.now() - t0} ms`);
  });

  test("3001 ordinary events arrive in full and no false success", { timeout: 600_000 }, async () => {
    const t0 = Date.now();
    await addEvents(a, 500, 3001);
    await checkBacklog(a, 3001);
    console.log(`[td064] 3001-event scenario took ${Date.now() - t0} ms`);
  });
});

describe("TD-064 mismatched build: a real OLD build (commit a34add4, before the version signal)", () => {
  // Setup change (lead decision): the old peer is a REAL build of the commit
  // before the fix, not an env override. The old build cannot be changed; the
  // NEW build must refuse clearly in both roles. Old and new builds cannot PAIR
  // with each other, and since TD-111 a sync is addressed by a trusted device
  // id, so the trust is made first between two OLD builds; the second one's
  // data folder is then started under the NEW build (same identity, same trust).
  const INCOMPATIBLE = /incompatible version/i;
  let old: { bundle: string; cleanup(): void };
  beforeAll(() => {
    old = buildOldSidecar("a34add4");
  }, 120_000);
  afterAll(() => old?.cleanup());

  async function mixedPair(): Promise<{ oldA: RealSidecar; newB: RealSidecar }> {
    const oldA = new RealSidecar("old-a", old.bundle, await freePort());
    const oldB = new RealSidecar("old-b", old.bundle, await freePort());
    live.push(oldA, oldB);
    oldA.start();
    oldB.start();
    await oldA.ready();
    await oldB.ready();
    await pairDevices(oldA, oldB);
    oldB.proc.stdin!.end();
    await oldB.exited;
    const newB = new RealSidecar("new-b", bundle, await freePort());
    live.push(newB);
    cpSync(oldB.dir, newB.dir, { recursive: true });
    newB.start();
    await newB.ready();
    return { oldA, newB };
  }

  test("new build dials an old build: sync_now says incompatible version and logs it", { timeout: 90_000 }, async () => {
    const { oldA, newB } = await mixedPair();
    const p = await pull(newB, oldA);
    await new Promise((r) => setTimeout(r, 500));
    console.log(`[td064] new->old: ${JSON.stringify(p)} | old stderr: ${oldA.stderr.slice(-3).join(" | ")}`);
    expect(p.resolved, `new->old sync_now must fail, got ${JSON.stringify(p)}`).toBe(false);
    expect(p.error).toMatch(INCOMPATIBLE);
    expect(p.error, "no protocol jargon").not.toMatch(/noise|prologue|handshake did not complete/i);
    expect(newB.stderr.join("\n"), "new build must LOG the refusal as dialer").toMatch(INCOMPATIBLE);
  });

  test("old build dials a new build: the new build refuses, logs incompatible version; old side fails", { timeout: 90_000 }, async () => {
    const { oldA, newB } = await mixedPair();
    let oldErr = "";
    let oldResolved = false;
    try {
      // the OLD build still takes an explicit endpoint
      await oldA.rpc("sync_now", { host: "127.0.0.1", port: newB.port }, 30_000);
      oldResolved = true;
    } catch (e) {
      oldErr = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 500));
    console.log(`[td064] old->new: old says ${oldResolved ? "OK" : oldErr} | new stderr: ${newB.stderr.slice(-3).join(" | ")}`);
    expect(newB.stderr.join("\n"), "new build must LOG the refusal").toMatch(INCOMPATIBLE);
    expect(oldResolved, "old build must not see a success").toBe(false);
  });
});
