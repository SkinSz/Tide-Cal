// TD-149 WP 4: network_state. With no Wi-Fi nothing dials (counted at the socket seam and at a real listener);
// TIDE_NETWORK_INITIAL=none holds the start-up sync back until the first wifi:true.
import { afterEach, describe, expect, test } from "vitest";
import { createServer, connect, type Server, type Socket } from "node:net";
import { once } from "node:events";
import {
  connectSync, dialSocketCount, loadOrCreateIdentity, makePairingPayload, networkAllowsDial, resetNetworkState,
  setNetworkState,
} from "../src/network/sync_runtime.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealSidecar, buildSidecar, pairDevices, removeBuild, seed } from "./real_sidecar.ts";

afterEach(() => { delete process.env.TIDE_NETWORK_INITIAL; resetNetworkState(); });

/** A TCP listener that only counts connections. */
async function counter(): Promise<{ server: Server; port: number; count: () => number }> {
  let n = 0;
  const server = createServer((s) => { n++; s.destroy(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as { port: number }).port, count: () => n };
}

describe("network_state seam (in process)", () => {
  test("desktop default: allowed; TIDE_NETWORK_INITIAL=none: not allowed until reported", () => {
    resetNetworkState();
    expect(networkAllowsDial()).toBe(true);
    process.env.TIDE_NETWORK_INITIAL = "none";
    resetNetworkState();
    expect(networkAllowsDial()).toBe(false);
    setNetworkState(true, "192.168.1.5");
    expect(networkAllowsDial()).toBe(true);
  });

  test("wifi:false opens no socket at all; wifi:true opens one", async () => {
    const c = await counter();
    try {
      const seed32 = new Uint8Array(32).fill(5);
      process.env.TIDE_NETWORK_INITIAL = "none";
      resetNetworkState();
      for (let i = 0; i < 3; i++) await expect(connectSync(seed32, "127.0.0.1", c.port)).rejects.toThrow(/No Wi-Fi/);
      await new Promise((r) => setTimeout(r, 100));
      expect(dialSocketCount()).toBe(0);
      expect(c.count()).toBe(0);
      setNetworkState(true, null);
      await expect(connectSync(seed32, "127.0.0.1", c.port)).rejects.toThrow(); // handshake fails: the counter closes at once
      expect(dialSocketCount()).toBe(1);
      expect(c.count()).toBe(1);
    } finally { c.server.close(); }
  });

  test("the reported IPv4 replaces the address hint of the pairing payload", () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-net-"));
    try {
      const id = loadOrCreateIdentity(dir);
      setNetworkState(true, "10.9.8.7");
      expect(makePairingPayload(id, 4000).connect).toEqual({ ip: "10.9.8.7", port: 4000 });
      setNetworkState(true, null);
      expect(makePairingPayload(id, 4000).connect.ip).not.toBe("10.9.8.7");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

/** Forwards to the real peer and counts the connections that reach it. */
async function relay(toPort: number): Promise<{ server: Server; port: number; count: () => number }> {
  let n = 0;
  const live: Socket[] = [];
  const server = createServer((c) => {
    n++;
    const u = connect({ host: "127.0.0.1", port: toPort });
    live.push(c, u);
    c.pipe(u); u.pipe(c);
    c.on("error", () => u.destroy()); u.on("error", () => c.destroy());
  });
  server.on("close", () => live.forEach((s) => s.destroy()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as { port: number }).port, count: () => n };
}

describe("network_state (real services)", () => {
  test("TIDE_NETWORK_INITIAL=none: no dial at start, sync_now and the announce open nothing; the first wifi:true runs the start-up sync", async () => {
    const bundle = buildSidecar("wp4net");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    let r: Awaited<ReturnType<typeof relay>> | undefined;
    try {
      a.start(); b.start(); await a.ready(); await b.ready();
      await pairDevices(a, b);
      r = await relay(b.port);
      await seed(a, b, r.port);
      await a.rpc("sync_now", { device_id: b.deviceId }); // a real session through the relay: A now knows this address
      expect(r.count()).toBeGreaterThan(0);
      const before = r.count();

      await a.restart({ TIDE_NETWORK_INITIAL: "none" });
      await new Promise((x) => setTimeout(x, 2500)); // the start-up pass would have dialled by now
      expect(r.count()).toBe(before);
      await expect(a.rpc("sync_now", { device_id: b.deviceId })).rejects.toThrow(); // the existing "unreachable" answer
      expect(r.count()).toBe(before);

      const reply = await a.rpc("network_state", { wifi: true, ipv4: "127.0.0.1" });
      expect(reply).toEqual({});
      const t0 = Date.now();
      while (r.count() === before && Date.now() - t0 < 15_000) await new Promise((x) => setTimeout(x, 100));
      expect(r.count(), "the start-up sync ran after the first wifi:true").toBeGreaterThan(before);
      expect(a.stderr.join("\n")).toContain("network_state wifi=true ipv4=127.0.0.1");

      await a.rpc("network_state", { wifi: false, ipv4: null });
      const mid = r.count();
      await expect(a.rpc("sync_now", { device_id: b.deviceId })).rejects.toThrow();
      expect(r.count()).toBe(mid);
      await expect(a.rpc("network_state", { wifi: "yes" })).rejects.toThrow(/wifi must be a boolean/);
      await expect(a.rpc("network_state", { wifi: true, ipv4: "not an address" })).rejects.toThrow(/ipv4/);
    } finally {
      r?.server.close();
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("wp4net");
    }
  }, 120_000);

  test("debug_dial_count: unknown without TIDE_DEBUG_OPS; with it, counts real outgoing sockets (TD-149 WP 8)", async () => {
    const bundle = buildSidecar("wp8dbg");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    let r: Awaited<ReturnType<typeof relay>> | undefined;
    try {
      a.start(); b.start(); await a.ready(); await b.ready();
      await pairDevices(a, b);
      r = await relay(b.port);
      await seed(a, b, r.port);
      await a.rpc("sync_now", { device_id: b.deviceId }); // A learns this address
      await expect(a.rpc("debug_dial_count", {})).rejects.toThrow(/unknown op/);
      const before = r.count();
      await a.restart({ TIDE_DEBUG_OPS: "1", TIDE_NETWORK_INITIAL: "none" });
      expect(await a.rpc("debug_dial_count", {})).toEqual({ sockets: 0, wifi: false });
      await expect(a.rpc("sync_now", { device_id: b.deviceId })).rejects.toThrow();
      expect(await a.rpc("debug_dial_count", {})).toEqual({ sockets: 0, wifi: false });
      await a.rpc("network_state", { wifi: true, ipv4: "127.0.0.1" });
      await a.rpc("sync_now", { device_id: b.deviceId });
      const c = (await a.rpc("debug_dial_count", {})) as { sockets: number; wifi: boolean };
      expect(c.wifi).toBe(true);
      expect(c.sockets).toBeGreaterThan(0);
      expect(c.sockets).toBe(r.count() - before);
    } finally {
      r?.server.close();
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("wp8dbg");
    }
  }, 120_000);

  test("Wi-Fi coming back (false -> true) starts a sync by itself", async () => {
    const bundle = buildSidecar("wp4netc");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    let r: Awaited<ReturnType<typeof relay>> | undefined;
    try {
      a.start(); b.start(); await a.ready(); await b.ready();
      await pairDevices(a, b);
      r = await relay(b.port);
      await seed(a, b, r.port);
      await a.rpc("sync_now", { device_id: b.deviceId });
      await a.restart({ TIDE_NETWORK_INITIAL: "none" });
      await a.rpc("update_settings", { sync_debounce_seconds: 120 }); // only the network trigger may start a session
      await a.rpc("network_state", { wifi: true, ipv4: "127.0.0.1" }); // first report: the start-up pass
      await new Promise((x) => setTimeout(x, 2500));
      await a.rpc("network_state", { wifi: false, ipv4: null });
      await a.rpc("create_event", { input: { title: "edit", description: "", startMs: Date.now() + 3_600_000, endMs: Date.now() + 7_200_000, allDay: false } });
      await new Promise((x) => setTimeout(x, 1000));
      const before = r.count();
      await a.rpc("network_state", { wifi: true, ipv4: "127.0.0.1" });
      const t0 = Date.now();
      while (r.count() === before && Date.now() - t0 < 10_000) await new Promise((x) => setTimeout(x, 100));
      expect(r.count(), "a session started after Wi-Fi came back").toBeGreaterThan(before);
    } finally {
      r?.server.close();
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("wp4netc");
    }
  }, 120_000);

  test("network_state refuses an address that is not IPv4", async () => {
    const bundle = buildSidecar("wp4neti");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    try {
      a.start(); await a.ready();
      for (const bad of ["999.1.1.1", "1.2.3", "::1", "1.2.3.4.5"]) {
        await expect(a.rpc("network_state", { wifi: true, ipv4: bad })).rejects.toThrow(/ipv4/);
      }
      expect(await a.rpc("network_state", { wifi: true, ipv4: "192.168.0.7" })).toEqual({});
    } finally {
      try { await a.stop(); } catch { /* best effort */ }
      removeBuild("wp4neti");
    }
  }, 60_000);

  test("desktop (variable unset): the start-up sync dials at once, as before", async () => {
    const bundle = buildSidecar("wp4netd");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    let r: Awaited<ReturnType<typeof relay>> | undefined;
    try {
      a.start(); b.start(); await a.ready(); await b.ready();
      await pairDevices(a, b);
      r = await relay(b.port);
      await seed(a, b, r.port);
      await a.rpc("sync_now", { device_id: b.deviceId });
      const before = r.count();
      await a.restart({});
      const t0 = Date.now();
      while (r.count() === before && Date.now() - t0 < 15_000) await new Promise((x) => setTimeout(x, 100));
      expect(r.count()).toBeGreaterThan(before);
    } finally {
      r?.server.close();
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("wp4netd");
    }
  }, 120_000);
});
