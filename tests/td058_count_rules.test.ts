// TD-058 / DC-05 B.1b: which session outcomes count, reset or leave neutral the
// refusal count behind the "doesn't accept the connection" line. Real TCP +
// Noise_XX and real SyncManager sessions in this process (the real-process
// versions of the main rules live in td058_one_sided_trust.test.ts); these
// cover rules a real process cannot be made to hit on demand.
import { afterEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { closeDevices, makeDevice, type Device } from "./pkg1_helpers.ts";
import { connectSync, serveSync, type InboundSession } from "../src/network/sync_runtime.ts";
import { SyncManager, dialCandidates, NoCandidateSyncedError } from "../src/persistence/bridges/sidecar_server.ts";

const devices: Device[] = [];
const hosts: Array<{ close(): void }> = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.close();
  closeDevices(devices);
  for (const d of devices.splice(0)) rmSync(d.dir, { recursive: true, force: true });
});
const dev = (tag: string): Device => {
  const d = makeDevice(tag);
  devices.push(d);
  return d;
};
function trust(host: Device, peer: Device): void {
  host.db
    .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
    .run(peer.identity.deviceId, Buffer.from(peer.identity.publicKey), peer.tag, Date.now());
}
const settle = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof Error ? e.name : "error"));
const refusedUs = (m: SyncManager, peer: Device): boolean | undefined =>
  m.peerStateSnapshot(true).find((p) => p.device_id === peer.identity.deviceId)?.refused_us;

/** `me` dials a stub listener that has `peer`'s identity and behaves as `onSession` says. */
async function dialStub(
  me: Device,
  mgr: SyncManager,
  peer: Device,
  onSession: (s: InboundSession) => void,
): Promise<string> {
  const host = await serveSync(peer.identity.privateKey, 0, onSession);
  hosts.push(host);
  const raw = await connectSync(me.identity.privateKey, "127.0.0.1", host.actualPort);
  return settle(mgr.runEngineSession({ ...raw, dialEndpoint: { host: "127.0.0.1", port: host.actualPort } }, peer.identity.deviceId, false));
}
const refuseNow = (s: InboundSession) => s.refuse();

async function primed(): Promise<{ a: Device; p: Device; mgr: SyncManager }> {
  const a = dev("A");
  const p = dev("P");
  trust(a, p);
  const mgr = new SyncManager(a.core, a.identity);
  expect(await dialStub(a, mgr, p, refuseNow)).toBe("PeerClosedBeforeHelloError");
  expect(refusedUs(mgr, p), "precondition: one refusal is counted").toBe(true);
  return { a, p, mgr };
}

describe("TD-058 B.1b count rules (runEngineSession level)", () => {
  test("a dialed session that fails any other way ends the streak", async () => {
    const { a, p, mgr } = await primed();
    const r = await dialStub(a, mgr, p, (s) => s.reset());
    expect(r).not.toBe("ok");
    expect(r).not.toBe("PeerClosedBeforeHelloError");
    expect(refusedUs(mgr, p)).toBe(false);
  }, 60_000);

  test("a dialed session whose final drain fails leaves no mark (the exchange itself succeeded and already ended the streak)", { timeout: 120_000 }, async () => {
    const { a, p, mgr } = await primed();
    const t0 = Date.UTC(2026, 10, 20, 9);
    const text = "Quartalsplanung mit dem Team Nord - Budget, Roadmap. ".repeat(18);
    for (let i = 0; i < 6000; i++) {
      a.core.createEvent({ title: `E${i}`, description: `Agenda #${i}: ${text}`, startMs: t0 + i * 3_600_000, endMs: t0 + i * 3_600_000 + 1_800_000, allDay: false });
    }
    let finished = false;
    let finishing!: () => void;
    const finishCalled = new Promise<void>((r) => (finishing = r));
    // A hand-driven peer on the listening side asks for everything, never reads.
    const stub = await serveSync(p.identity.privateKey, 0, (s) => {
      void (async () => {
        await s.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
        for (let k = 0; k < 4; k++) {
          await s.transport.send({ v: 1, type: "CHANGES_REQUEST", request_id: 1, ranges: [{ device_id: a.identity.deviceId, lo: 1, hi: 1_000_000 }] });
        }
        await s.transport.send({ v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true });
        await finishCalled;
        s.reset();
      })().catch(() => {});
    });
    hosts.push(stub);
    const raw = await connectSync(a.identity.privateKey, "127.0.0.1", stub.actualPort);
    const r = await settle(
      mgr.runEngineSession(
        { ...raw, dialEndpoint: { host: "127.0.0.1", port: stub.actualPort }, finish: () => ((finished = true), finishing(), raw.finish()) },
        p.identity.deviceId,
        false,
      ),
    );
    expect(finished, "the engine finished and the final drain ran").toBe(true);
    expect(r, "the session must fail in the final drain").not.toBe("ok");
    expect(refusedUs(mgr, p)).toBe(false);
  });

  test("an early close by a peer that DIALED us leaves no mark", async () => {
    const a = dev("A");
    const p = dev("P");
    trust(a, p);
    const mgr = new SyncManager(a.core, a.identity);
    let run: Promise<string> | undefined;
    const host = await serveSync(a.identity.privateKey, 0, (s) => {
      run = settle(mgr.runEngineSession(s, undefined, true));
    });
    hosts.push(host);
    const peer = await connectSync(p.identity.privateKey, "127.0.0.1", host.actualPort);
    peer.refuse(); // hangs up before HELLO
    while (run === undefined) await new Promise((r) => setImmediate(r));
    expect(await run).toBe("PeerClosedBeforeHelloError");
    expect(refusedUs(mgr, p)).toBe(false);
  }, 60_000);

  test("a good session the peer dialed ends the streak", async () => {
    const { a, p, mgr } = await primed();
    trust(p, a);
    const mgrP = new SyncManager(p.core, p.identity);
    let run: Promise<string> | undefined;
    const host = await serveSync(a.identity.privateKey, 0, (s) => {
      run = settle(mgr.runEngineSession(s, undefined, true));
    });
    hosts.push(host);
    const raw = await connectSync(p.identity.privateKey, "127.0.0.1", host.actualPort);
    const dialed = await settle(
      mgrP.runEngineSession({ ...raw, dialEndpoint: { host: "127.0.0.1", port: host.actualPort } }, a.identity.deviceId, false),
    );
    expect(dialed).toBe("ok");
    while (run === undefined) await new Promise((r) => setImmediate(r));
    expect(await run).toBe("ok");
    expect(refusedUs(mgr, p)).toBe(false);
  }, 60_000);

  // M1 of review r3: one attempt, two addresses, one refuses and the other breaks off mid-session.
  for (const order of ["refuse-then-reset", "reset-then-refuse"] as const) {
    test(`mixed attempt (${order}): the refusal counts once and stays visible`, async () => {
      const { p, mgr } = await primed(); // count is 1
      const hostFor = async (f: (s: InboundSession) => void) => {
        const h = await serveSync(p.identity.privateKey, 0, f);
        hosts.push(h);
        return { host: "127.0.0.1", port: h.actualPort };
      };
      const refuse = await hostFor(refuseNow);
      const reset = await hostFor((s) => s.reset());
      const cands = order === "refuse-then-reset" ? [refuse, reset] : [reset, refuse];
      let err: unknown;
      await dialCandidates(mgr, p.identity.deviceId, cands).catch((e) => (err = e));
      expect(err).toBeInstanceOf(NoCandidateSyncedError);
      const row = mgr.peerStateSnapshot(true).find((x) => x.device_id === p.identity.deviceId)!;
      expect(row.refused_us, "the attempt counted once: 1 + 1").toBe(true);
      expect(row.doesnt_accept, "two attempts in a row").toBe(true);
      expect(row.last_sync?.pull).toEqual({ state: "failed", message: "The other device refused the connection." });
      // The text Sync now returns names the refusal too.
      expect(mgr.plainFailure(err, p.identity.deviceId)).toBe("The other device refused the connection.");
    }, 60_000);
  }

  test("an attempt whose addresses all break off mid-session (no refusal) still ends the streak", async () => {
    const { p, mgr } = await primed();
    const h = await serveSync(p.identity.privateKey, 0, (s) => s.reset());
    hosts.push(h);
    await dialCandidates(mgr, p.identity.deviceId, [{ host: "127.0.0.1", port: h.actualPort }]).catch(() => {});
    expect(refusedUs(mgr, p)).toBe(false);
  }, 60_000);
});
