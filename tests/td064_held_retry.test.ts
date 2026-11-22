// Held changes are retried inside the session (regression found with the owner's data):
// a change whose prerequisite (a change of ANOTHER origin) arrives later in the same pull must still be
// applied in that pull, as the engine before the TD-064 batch did. Real built sidecars, real TCP + Noise.
//
//   (a) two origins, each with a change that depends on a change of the other, the dependent one first
//       in the answer -> everything arrives in ONE sync, outcome complete.
//   (b) a dependency chain more than two levels deep over three origins (R1 -> Q -> P -> R2), relayed
//       through one device, listed in the worst order for the receiver -> ONE sync, outcome complete.
//
// The ranges of an answer come in ascending device-id order, so the roles are chosen by sorting the
// device ids: the dependent changes sit in the origins that are listed FIRST.
// Baseline: with TD_HELD_BASELINE=<commit> (e.g. d7ae762) the same test runs against a real build of that
// commit (which reports no outcome); it then asserts on stored rows only.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { RealSidecar, buildOldSidecar, buildSidecar, freePort, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";

const BASE = process.env.TD_HELD_BASELINE;
const TAG = "td064-held";
let bundle = "";
let cleanup: () => void = () => undefined;
const live: RealSidecar[] = [];

beforeAll(() => {
  if (BASE) {
    const o = buildOldSidecar(BASE);
    bundle = o.bundle;
    cleanup = o.cleanup;
  } else {
    bundle = buildSidecar(TAG);
  }
}, 240_000);
afterAll(async () => {
  for (const d of live) await d.stop().catch(() => undefined);
  if (BASE) cleanup();
  else removeBuild(TAG);
});

async function mk(name: string): Promise<RealSidecar> {
  const d = new RealSidecar(name, bundle, await freePort());
  live.push(d);
  d.start();
  await d.ready();
  return d;
}
const T0 = Date.UTC(2026, 8, 20, 9);
const input = (title: string) => ({ title, description: "", startMs: T0, endMs: T0 + 3_600_000, allDay: false });
const idOf = (e: { event_id?: string; id?: string }): string => (e.event_id ?? e.id)!;
type Ev = { event_id?: string; id?: string; title: string };
const titles = async (d: RealSidecar): Promise<string[]> =>
  ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as Ev[]).map((e) => `${idOf(e)}=${e.title}`).sort();

/** Roles by ascending device id, so that P's origin is listed first in an answer, then Q, then R. */
async function roles(n: number): Promise<RealSidecar[]> {
  const ds = await Promise.all(Array.from({ length: n }, (_, i) => mk(`held-${n}-${i}`)));
  return ds.sort((x, y) => (x.deviceId < y.deviceId ? -1 : 1));
}

/** B, fresh, pulls ONCE from the relay: everything must be there afterwards. */
async function oneSync(relay: RealSidecar): Promise<void> {
  const b = await mk("held-b");
  await pairDevices(relay, b);
  const expected = await titles(relay);
  expect(expected.length, "test setup: the relay holds the events").toBeGreaterThan(0);
  const res = await syncWith(b, relay);
  const have = await titles(b);
  const log = b.stderr.filter((l) => /not applicable yet/.test(l)).join("\n");
  expect(have, `B must hold the final state after ONE sync (held-change log:\n${log})\noutcome ${JSON.stringify(res.outcome)}`).toEqual(expected);
  if (!BASE) {
    expect(res.outcome?.state, `outcome ${JSON.stringify(res.outcome)}`).toBe("complete");
    expect(res.outcome?.received).toBe(res.outcome?.needed);
  }
}

// A change is held when the entity it changes does not exist here yet (an edit before the create, another
// origin's change); later changes of the SAME origin wait behind it (buffered). So an answer listing P, Q, R
// in that order holds an edit of P's before Q's creation arrives.
describe("held changes are retried within one sync", () => {
  test("(a) two origins whose changes depend on each other, the dependent one first", { timeout: 120_000 }, async () => {
    const [p, q] = await roles(2);
    const relay = await mk("held-relay-a");
    await pairDevices(relay, p!);
    await pairDevices(relay, q!);
    const ec = idOf(await q!.rpc("create_event", { input: input("q-creates-c") })); // q1
    await syncWith(q!, relay);
    await syncWith(p!, relay); // P learns q1
    await p!.rpc("update_event", { id: ec, input: input("p-edits-c") }); // p1 depends on q1 (Q's)
    const ea = idOf(await p!.rpc("create_event", { input: input("p-creates-a") })); // p2 (waits behind p1)
    await syncWith(p!, relay);
    await syncWith(q!, relay); // Q learns p1, p2
    await q!.rpc("update_event", { id: ea, input: input("q-edits-a") }); // q2 depends on p2 (P's)
    await syncWith(q!, relay);
    await oneSync(relay);
  });

  test("(b) a chain over three origins, deeper than two levels, relayed through one device", { timeout: 180_000 }, async () => {
    const [p, q, r] = await roles(3);
    const relay = await mk("held-relay-b");
    for (const d of [p!, q!, r!]) await pairDevices(relay, d);
    const er = idOf(await r!.rpc("create_event", { input: input("r-creates") })); // r1
    await syncWith(r!, relay);
    await syncWith(q!, relay);
    await q!.rpc("update_event", { id: er, input: input("q-edits-r") }); // q1 depends on r1
    const eq = idOf(await q!.rpc("create_event", { input: input("q-creates") })); // q2 (behind q1)
    await syncWith(q!, relay);
    await syncWith(p!, relay);
    await p!.rpc("update_event", { id: eq, input: input("p-edits-q") }); // p1 depends on q2
    const ep = idOf(await p!.rpc("create_event", { input: input("p-creates") })); // p2 (behind p1)
    await syncWith(p!, relay);
    await syncWith(r!, relay);
    await r!.rpc("update_event", { id: ep, input: input("r-edits-p") }); // r2 depends on p2
    await syncWith(r!, relay);
    await oneSync(relay);
  });
});
