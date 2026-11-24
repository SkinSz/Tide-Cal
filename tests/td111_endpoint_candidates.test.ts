// TD-111: a device is dialed through ALL of its resolved addresses within one
// attempt; link-local addresses are never dialed; manual "Sync now" performs
// the DC-21 D3 identity check and stores the address that worked.
//
// INTENDED DESIGN (tests are written against this interface; none of it
// exists yet, so every test here is red on current code):
//   * mdns_event "added" carries `hosts: string[]` (all resolved addresses of
//     the device, one shared `port`) instead of the single `host`.
//   * The sidecar keeps, per device, only the LATEST answer (replaced on every
//     answer), drops link-local addresses (fe80::/10 with or without a zone,
//     169.254/16) and keeps at most 4 addresses (MAX_CANDIDATES = 4).
//   * `sync_endpoints` -> { endpoints: [{ device_id, candidates: [{host,port}] }] }
//     candidates in the fixed dial order: last working address first, then
//     IPv4, then global IPv6, de-duplicated; [] when nothing is known.
//   * `sync_now { device_id }` (replaces { host, port }) dials the candidates
//     in that order, with the D3 identity check against device_id, and returns
//       { device_id, endpoint: {host,port}, attempts: [{host,port,outcome}] }
//     outcome in "synced" | "connect_failed" | "connect_timeout" |
//     "identity_mismatch" | "session_failed". One failing address never ends
//     the attempt; it rejects only when no candidate synced.
//   * On disk exactly ONE address per device: the last one that worked, written
//     by the manual path too (never by a failed or mismatching dial).
//
// Real transport (owner proof rule): real built sidecars, real TCP + Noise_XX.
// All addresses of one mDNS answer share one port, so a deterministic
// "refuses at once" first candidate is built from the stored last-known
// endpoint (a port nobody listens on any more) followed by the live answer.
import { createServer, type Server, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { instancePrefix } from "../src/network/discovery.ts";
import {
  RealSidecar,
  buildSidecar,
  pairDevices,
  removeBuild,
} from "./real_sidecar.ts";

const TAG = "td111";
const CAP = 4;
let bundle = "";
const live: RealSidecar[] = [];

beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 180_000);
afterAll(async () => {
  for (const s of live) await s.stop();
  removeBuild(TAG);
});

// Ports: every sidecar binds an OS-assigned port (0) and `port` is read back after ready(); a restart({})
// likewise gets a fresh OS port. Only the two "takes over a just-released port" spots below ask for a
// specific port, after the previous owner has exited (and fail loudly with EADDRINUSE if lost).
async function start(name: string): Promise<RealSidecar> {
  const s = new RealSidecar(name, bundle);
  live.push(s);
  s.start();
  await s.ready();
  return s;
}

type Cand = { host: string; port: number };
type Attempt = Cand & { outcome: string };

const answer = (peer: RealSidecar, hosts: string[], port: number) => ({
  kind: "added",
  instance_name: `${instancePrefix(peer.deviceId)}-abcd`,
  hosts,
  port,
  interface: "",
  observed_at: Date.now(),
  ttl_ms: 120_000,
});

async function candidatesOf(a: RealSidecar, peer: RealSidecar): Promise<Cand[]> {
  const r = await a.rpc("sync_endpoints", {});
  const row = r.endpoints.find((e: { device_id: string }) => e.device_id === peer.deviceId);
  expect(row, "sync_endpoints must list the paired peer").toBeDefined();
  return row.candidates;
}

/** Same-port fixture: A paired with B; A has synced with B once at port p1. */
async function primedPair(): Promise<{ a: RealSidecar; b: RealSidecar; p1: number; p2: number }> {
  const a = await start("td111a");
  const b = await start("td111b");
  const p1 = b.port;
  await pairDevices(a, b);
  await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p1));
  const first = await a.rpc("sync_now", { device_id: b.deviceId });
  expect(first.endpoint).toEqual({ host: "127.0.0.1", port: p1 });
  // B moves to a new port: A's stored address (p1) now refuses at once.
  await b.restart({});
  const p2 = b.port;
  expect(p2, "setup: B really moved").not.toBe(p1);
  await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p2));
  return { a, b, p1, p2 };
}

describe("TD-111 real transport: first candidate fails, second works, one attempt", () => {
  test("manual sync_now succeeds via the second candidate in ONE attempt, stores it, tries it first next time", async () => {
    const { a, b, p1, p2 } = await primedPair();

    // Dial order: last working (p1, now dead) first, then the live answer.
    expect(await candidatesOf(a, b)).toEqual([
      { host: "127.0.0.1", port: p1 },
      { host: "127.0.0.1", port: p2 },
    ]);

    const r = await a.rpc("sync_now", { device_id: b.deviceId });
    const attempts: Attempt[] = r.attempts;
    expect(attempts.map((x) => [x.port, x.outcome])).toEqual([
      [p1, "connect_failed"],
      [p2, "synced"],
    ]);
    expect(r.endpoint).toEqual({ host: "127.0.0.1", port: p2 });

    // After success the working address leads the list ...
    expect((await candidatesOf(a, b))[0]).toEqual({ host: "127.0.0.1", port: p2 });
    // ... and the NEXT attempt tries it first and needs no second dial.
    const again = await a.rpc("sync_now", { device_id: b.deviceId });
    expect(again.attempts.map((x: Attempt) => [x.port, x.outcome])).toEqual([[p2, "synced"]]);

    // On disk exactly one address: after a restart (memory empty) only the
    // working one is left, the dead one is gone.
    await a.restart({});
    expect(await candidatesOf(a, b)).toEqual([{ host: "127.0.0.1", port: p2 }]);
  }, 120_000);

  test("automatic path (urgent push to the remaining peer on unpair) also gets through in one attempt", async () => {
    // A trusts B and X; B trusts A and X. A unpairs X: the revocation must
    // reach B although A's first candidate for B is dead. (The scheduler's
    // timers are not wired to local changes in the sidecar today, so the
    // urgent-push path is the automatic dialer that can be driven for real.)
    const { a, b, p2 } = await primedPair();
    const x = await start("td111x");
    await pairDevices(a, x);
    await pairDevices(b, x);
    await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p2));

    a.stderr.length = 0;
    await a.rpc("unpair_device", { device_id: x.deviceId, confirm: true });
    const deadline = Date.now() + 20_000;
    let seen = true;
    while (Date.now() < deadline) {
      const info = await b.rpc("device_info");
      seen = info.paired_peers.some((p: { device_id: string }) => p.device_id === x.deviceId);
      if (!seen) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(seen, `B never learned of the revocation; A log:\n${a.stderr.join("\n")}`).toBe(false);
    expect(a.stderr.join("\n")).not.toMatch(/urgent push to \w+ failed/);
  }, 180_000);
});

describe("TD-111: link-local addresses are dropped", () => {
  test("a link-local address is filtered before any connect", async () => {
    const a = await start("td111a");
    const b = await start("td111b");
    await pairDevices(a, b);
    await a.rpc("mdns_event", answer(b, ["fe80::1%2", "fe80::abcd:1", "169.254.9.9", "127.0.0.1"], b.port));

    const cands = await candidatesOf(a, b);
    expect(cands).toEqual([{ host: "127.0.0.1", port: b.port }]);

    const r = await a.rpc("sync_now", { device_id: b.deviceId });
    const dialed: string[] = r.attempts.map((x: Attempt) => x.host);
    expect(dialed.filter((h) => /^fe80:|^169\.254\./i.test(h))).toEqual([]);
    expect(r.attempts.map((x: Attempt) => x.outcome)).toEqual(["synced"]);
  }, 60_000);

  test("an answer with only link-local addresses leaves nothing to dial (nothing dialed, nothing stored)", async () => {
    const a = await start("td111a");
    const b = await start("td111b");
    await pairDevices(a, b);
    await a.rpc("mdns_event", answer(b, ["fe80::1%2", "fe80::2"], b.port));
    expect(await candidatesOf(a, b)).toEqual([]);
    await expect(a.rpc("sync_now", { device_id: b.deviceId })).rejects.toThrow();
    await a.restart({});
    expect(await candidatesOf(a, b)).toEqual([]);
  }, 60_000);
});

describe("TD-111: manual Sync now performs the identity check (DC-21 D3)", () => {
  test("an address answered by a DIFFERENT paired device is refused and never stored", async () => {
    // X is paired with A too, so the handshake itself is trusted: only the
    // D3 comparison against the expected device can refuse it.
    const a = await start("td111a");
    const b = await start("td111b");
    const x = await start("td111x");
    await pairDevices(a, b);
    await pairDevices(a, x);
    await a.rpc("mdns_event", answer(b, ["127.0.0.1"], x.port)); // B's "address" is really X

    await expect(a.rpc("sync_now", { device_id: b.deviceId })).rejects.toThrow(/not the paired device/i);
    // nothing was stored for B
    await a.restart({});
    expect(await candidatesOf(a, b)).toEqual([]);
  }, 90_000);

  test("after an identity mismatch the attempt continues with the next candidate", async () => {
    const a = await start("td111a");
    const b = await start("td111b");
    const p1 = b.port;
    const x = await start("td111x");
    await pairDevices(a, b);
    await pairDevices(a, x);
    await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p1));
    await a.rpc("sync_now", { device_id: b.deviceId }); // stores B@p1

    // B moves away; X (a different paired device) takes over B's old port.
    await b.restart({});
    const p2 = b.port;
    expect(p2, "setup: B really moved").not.toBe(p1);
    await x.restart({ TIDE_SYNC_PORT: String(p1) }); // the deliberate re-use: B has exited, p1 is released
    await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p2));

    const r = await a.rpc("sync_now", { device_id: b.deviceId });
    expect(r.attempts.map((t: Attempt) => [t.port, t.outcome])).toEqual([
      [p1, "identity_mismatch"],
      [p2, "synced"],
    ]);
    // the stored address is B's real one, not X's
    await a.restart({});
    expect(await candidatesOf(a, b)).toEqual([{ host: "127.0.0.1", port: p2 }]);
  }, 150_000);
});

describe("TD-111: the in-memory candidate list is bounded and replaced", () => {
  test("more addresses than the cap keep at most the cap; a new answer replaces the old list", async () => {
    const a = await start("td111a");
    const b = await start("td111b");
    await pairDevices(a, b);
    const sent = ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4", "10.0.0.5", "10.0.0.6"];
    await a.rpc("mdns_event", answer(b, sent, 40001));
    const first = await candidatesOf(a, b);
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.length).toBeLessThanOrEqual(CAP);
    for (const c of first) {
      expect(sent).toContain(c.host);
      expect(c.port).toBe(40001);
    }

    await a.rpc("mdns_event", answer(b, ["10.9.9.9"], 40002));
    expect(await candidatesOf(a, b)).toEqual([{ host: "10.9.9.9", port: 40002 }]);
  }, 60_000);

  test("fixed order: IPv4 before global IPv6, whatever order the answer used", async () => {
    const a = await start("td111a");
    const b = await start("td111b");
    await pairDevices(a, b);
    await a.rpc("mdns_event", answer(b, ["2001:db8::5", "10.0.0.7", "2001:db8::6", "10.0.0.8"], 40003));
    const hosts = (await candidatesOf(a, b)).map((c) => c.host);
    const firstV6 = hosts.findIndex((h) => h.includes(":"));
    expect(firstV6).toBeGreaterThan(0);
    expect(hosts.slice(firstV6).every((h) => h.includes(":"))).toBe(true);
    expect(hosts.slice(0, firstV6).every((h) => !h.includes(":"))).toBe(true);
  }, 60_000);
});

describe("TD-111 real transport: the backend owns the timeout of a manual sync", () => {
  test("remembered address accepts TCP but never answers: no outcome until the backend's final answer, then synced via the next address", async () => {
    // A runs with the production connect bound (15 s, the sidecar default).
    const a = new RealSidecar("td111slowA", bundle, 0, { TIDE_SYNC_CONNECT_TIMEOUT_MS: "15000" });
    live.push(a);
    a.start();
    await a.ready();
    const b = await start("td111slowB");
    const p1 = b.port;
    await pairDevices(a, b);
    await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p1));
    expect((await a.rpc("sync_now", { device_id: b.deviceId })).endpoint.port).toBe(p1); // A remembers p1

    // B moves to p2; p1 is now taken by a listener that accepts and never answers.
    await b.restart({});
    const p2 = b.port;
    expect(p2, "setup: B really moved").not.toBe(p1);
    const socks: Socket[] = [];
    const hole: Server = createServer((c) => socks.push(c));
    await new Promise<void>((res) => hole.listen(p1, "127.0.0.1", res)); // the deliberate re-use: B has exited, p1 is released
    try {
      await a.rpc("mdns_event", answer(b, ["127.0.0.1"], p2));
      expect(await candidatesOf(a, b)).toEqual([
        { host: "127.0.0.1", port: p1 },
        { host: "127.0.0.1", port: p2 },
      ]);

      const t0 = Date.now();
      let settled = false;
      const pending = a.rpc("sync_now", { device_id: b.deviceId }, 60_000).finally(() => (settled = true));
      // Past the shell's old 15 s request limit's neighbourhood (and well into
      // the stalled first address) nothing has been reported yet.
      await new Promise((r) => setTimeout(r, 10_000));
      expect(settled, "an outcome was reported before the backend's final answer").toBe(false);
      expect(socks.length, "the stalled address was really dialed").toBeGreaterThan(0);

      const r = await pending;
      const elapsed = Date.now() - t0;
      expect(r.attempts.map((x: Attempt) => [x.port, x.outcome])).toEqual([
        [p1, "connect_timeout"],
        [p2, "synced"],
      ]);
      expect(r.endpoint).toEqual({ host: "127.0.0.1", port: p2 });
      expect(elapsed).toBeGreaterThanOrEqual(14_000); // the backend's 15 s connect bound decided it
    } finally {
      for (const c of socks) c.destroy();
      await new Promise<void>((res) => hole.close(() => res()));
    }
  }, 120_000);
});
