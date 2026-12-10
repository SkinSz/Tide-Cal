// One small check per entry: TD-010, 060, 108, 112, 115, 116, 133. TD-044, 119 and 043 sit next to their fixtures.
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AttentionNotifier } from "../src/application/attention_notifier.ts";
import { rebuildSchedule, renderNotification } from "../src/application/reminder_engine.ts";
import { EndpointCache } from "../src/network/endpoint_bridge.ts";
import { MAX_FINISHED_WAITING, connectSync, serveSync } from "../src/network/sync_runtime.ts";
import { SYNC_IDLE_TIMEOUT_MS } from "../src/sync/sync_engine.ts";
import { generateIdentity } from "../src/security/identity.ts";

const open: Array<{ close(): unknown }> = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of open.splice(0)) s.close();
  vi.resetModules();
});
async function listen(server: Server): Promise<number> {
  open.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

test("TD-010: the marker is reported at start and on each change, also with notifications off", () => {
  const counts = { conflicts: 1, syncErrors: 0 };
  const seen: boolean[] = [];
  const n = new AttentionNotifier({ read: () => ({ ...counts }), deliver: () => {}, now: () => 0, enabled: () => false, onOpenChange: (o) => seen.push(o) });
  n.prime();
  n.check();
  counts.syncErrors = 1;
  counts.conflicts = 0;
  n.check(); // still something open
  expect(seen).toEqual([true]);
  counts.syncErrors = 0;
  n.check();
  expect(seen).toEqual([true, false]);
});

test.each([[0, "starts now"], [1, "starts in 1 minute"], [10, "starts in 10 minutes"], [90, "starts in 1 hour 30 minutes"], [1440, "starts in 1 day"], [2880, "starts in 2 days"]])(
  "TD-112: a reminder %i minutes before reads '%s'",
  (minutes, text) => {
    const start = Date.parse("2027-01-25T09:00:00Z");
    const [f] = rebuildSchedule(
      [{ entity_id: "e", title: "Dentist", all_day: 0, start_wall: "2027-01-25T09:00", end_wall: "2027-01-25T10:00", utc_start_ms: start, utc_end_ms: start + 3_600_000 } as never],
      [{ member_id: "m", entity_id: "e", minutes_before: minutes } as never],
      start - 10 * 86_400_000,
    );
    expect(renderNotification(f!).summary).toBe(`Dentist ${text}`);
  },
);

test("TD-115: a restarted device's new answer replaces the one under its old name", () => {
  const cache = new EndpointCache();
  const ev = { kind: "added" as const, interface: "w", observed_at: Date.now(), ttl_ms: 60_000, hosts: ["192.168.1.5"] };
  cache.applyEvent({ ...ev, instance_name: "aa-old", port: 1 }, "d-a");
  cache.applyEvent({ ...ev, instance_name: "bb", port: 9 }, "d-b");
  cache.applyEvent({ ...ev, instance_name: "aa-new", port: 2 }, "d-a");
  expect(cache.getForDevice("d-a")?.port).toBe(2);
  expect(cache.getForDevice("d-b")?.port).toBe(9);
  cache.applyEvent({ ...ev, instance_name: "aa-old", port: 1, kind: "removed" }, "d-a"); // the late goodbye of the old name
  expect(cache.getForDevice("d-a")?.port).toBe(2);
});

test("TD-116: giving up an attempt closes its socket", async () => {
  let closed!: () => void;
  const gone = new Promise<void>((r) => (closed = r));
  const stop = new AbortController();
  const port = await listen(createServer((s) => {
    sockets.push(s);
    s.on("error", () => {}).on("close", closed).resume();
    stop.abort(); // connected, the handshake is never answered
  }));
  await expect(connectSync(generateIdentity().privateKey, "127.0.0.1", port, stop.signal)).rejects.toThrow();
  await gone;
});

test("TD-060: a connection that never finishes the handshake is closed at the deadline; a finished one stays", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const host = await serveSync(generateIdentity().privateKey, 0, () => {});
    open.push(host);
    const good = await connectSync(generateIdentity().privateKey, "127.0.0.1", host.actualPort);
    let ended = false;
    void good.json.receive().then(() => (ended = true), () => (ended = true));
    const silent = connect({ port: host.actualPort, host: "127.0.0.1" });
    sockets.push(silent);
    const closed = new Promise<void>((r) => silent.on("error", () => {}).on("close", () => r()).resume());
    await new Promise<void>((r) => silent.once("connect", r));
    await new Promise((r) => setImmediate(r)); // the listener has accepted it
    vi.advanceTimersByTime(SYNC_IDLE_TIMEOUT_MS + 1);
    await closed;
    expect(ended).toBe(false);
    good.destroy();
  } finally {
    vi.useRealTimers();
  }
});

test("TD-108: a dialed connection the peer never closes is dropped once more than the limit wait", async () => {
  const host = await serveSync(generateIdentity().privateKey, 0, () => {});
  open.push(host);
  // A relay that forwards data but never passes on an end: the dialer's finished sockets stay half-open.
  const dialers: Socket[] = [];
  const closed = new Set<Socket>();
  const port = await listen(createServer({ allowHalfOpen: true }, (c) => {
    const up = connect({ port: host.actualPort, host: "127.0.0.1" });
    dialers.push(c);
    sockets.push(c, up);
    up.on("error", () => {});
    c.on("error", () => {}).on("close", () => closed.add(c));
    c.on("data", (d) => up.write(d));
    up.on("data", (d) => c.write(d));
  }));
  const me = generateIdentity().privateKey;
  for (let i = 0; i <= MAX_FINISHED_WAITING; i++) {
    const s = await connectSync(me, "127.0.0.1", port);
    await s.finish();
  }
  await vi.waitFor(() => {
    for (const d of dialers) if (!d.destroyed) d.write("x"); // a write to a dropped connection is answered with a reset
    expect(closed.size).toBe(1);
  });
  expect(closed.has(dialers[0]!)).toBe(true);
}, 30_000);

describe("TD-133", () => {
  test("all locked files of one start share one waiting budget", async () => {
    const waits = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    vi.resetModules();
    const { retryStartupWrite } = await import("../src/persistence/restore_state.ts");
    const locked = (): never => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    for (let i = 0; i < 10; i++) expect(() => retryStartupWrite(`f${i}`, locked, 10, 500)).toThrow(/could not write/);
    expect(waits.mock.calls.reduce((sum, c) => sum + Number(c[3]), 0)).toBe(20_000);
    waits.mockRestore();
  });
});
