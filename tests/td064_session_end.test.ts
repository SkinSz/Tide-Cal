// TD-064 / DC-08 Appendix C.6: how a sync session ends on the wire.
//
// Regression tests for the TD-064 blind review (2026-11-15):
//   - done() must not FIN while the Noise pump still holds queued frames
//     (review blocker; before the fix: "received 10/20, then error: ...
//     peer closed in the middle of a message", and over a throttled link
//     "listener ok ... dialer FAIL ... fresh events 4863/6000");
//   - an abandoned receive() in the middle of a message must not swallow it;
//   - every failure path through SyncManager.runEngineSession resets (the
//     peer reports FAILED); a refusal keeps the FIN (td064_batch_size).
//
// Real seams: real TCP + Noise_XX (serveSync / connectSync), real SQLite,
// the real SyncManager session path.
import { afterEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { closeDevices, makeDevice, type Device } from "./pkg1_helpers.ts";
import { connectSync, serveSync, type InboundSession } from "../src/network/sync_runtime.ts";
import { Fragmenter, buildFragment } from "../src/network/fragmentation.ts";
import { generateIdentity } from "../src/security/identity.ts";
import { JARGON } from "./completion_rule_helpers.ts";
import { SyncManager } from "../src/persistence/bridges/sidecar_server.ts";
import type { SyncMessage } from "../src/sync/sync_engine.ts";

const devices: Device[] = [];
afterEach(() => {
  closeDevices(devices);
  for (const d of devices.splice(0)) rmSync(d.dir, { recursive: true, force: true });
});
function dev(tag: string): Device {
  const d = makeDevice(tag);
  devices.push(d);
  return d;
}
function trust(host: Device, peer: Device): void {
  host.db
    .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
    .run(peer.identity.deviceId, Buffer.from(peer.identity.publicKey), peer.tag, Date.now());
}
const countEvents = (d: Device): number =>
  (d.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
function addEvents(d: Device, n: number, desc: (i: number) => string): void {
  const t0 = Date.UTC(2026, 10, 20, 9);
  for (let i = 0; i < n; i++) {
    d.core.createEvent({ title: `E${i}`, description: desc(i), startMs: t0 + i * 3_600_000, endMs: t0 + i * 3_600_000 + 1_800_000, allDay: false });
  }
}

/**
 * DC-01 3.5 / DC-08 C.9 (batch B): the ordinary write path now refuses text over its limit, so a giant record is PLANTED:
 * the stored change of the newest event gets `pad` extra characters in its payload value (as a peer would hold it).
 * `field` "description" plants an over-limit note itself; "pad" plants an in-limit record that is only large.
 */
function plantBig(d: Device, field: "description" | "pad", chars: number, fill: string): void {
  const row = d.db.prepare("SELECT change_id, payload FROM changes WHERE entity_type = 'event' ORDER BY rowid DESC LIMIT 1").get() as { change_id: string; payload: string };
  const p = JSON.parse(row.payload) as { value: Record<string, unknown> };
  p.value[field] = fill.repeat(chars);
  d.db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(JSON.stringify(p), row.change_id);
}

const desc = (i: number): string => `Agenda #${i}: ` + "Quartalsplanung mit dem Team Nord — Budget, Roadmap. ".repeat(18);

/** Record how a session closes (done / finish / reset / destroy). */
function recorded(s: InboundSession, closes: string[]): InboundSession {
  return {
    ...s,
    done: () => {
      closes.push("done");
      s.done();
    },
    finish: () => {
      closes.push("finish");
      return s.finish();
    },
    reset: () => {
      closes.push("reset");
      s.reset();
    },
    destroy: () => {
      closes.push("destroy");
      s.destroy();
    },
  };
}

type Outcome =
  | { ok: true; value: { receivedApplied: number; outcome?: { state: string; reason?: string } } }
  | { ok: false; error: string };
const settle = (p: Promise<{ receivedApplied: number }>): Promise<Outcome> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
  );

async function rawPair(): Promise<{ dialer: InboundSession; listener: InboundSession; close(): void }> {
  const a = generateIdentity();
  const b = generateIdentity();
  let listener: InboundSession | undefined;
  const host = await serveSync(b.privateKey, 0, (s) => {
    listener = s;
  });
  const dialer = await connectSync(a.privateKey, "127.0.0.1", host.actualPort);
  while (listener === undefined) await new Promise((r) => setImmediate(r));
  return { dialer, listener: listener!, close: () => host.close() };
}

/** Push one hand-made payload through the dialer's own send cipher. */
const pushRaw = (s: InboundSession, payload: Uint8Array): void =>
  s.raw.outbound.push(s.raw.sendCipher.EncryptWithAd(new Uint8Array(0), payload));

/** Listener side of a SyncManager session; dialer side is up to the test. */
async function listenWithManager(holder: Device, closes: string[]) {
  const mgr = new SyncManager(holder.core, holder.identity);
  let run: Promise<Outcome> | undefined;
  let session: InboundSession | undefined;
  const host = await serveSync(holder.identity.privateKey, 0, (s) => {
    session = recorded(s, closes);
    run = settle(mgr.runEngineSession(session, undefined, true));
  });
  return {
    port: host.actualPort,
    close: () => host.close(),
    outcome: async (): Promise<Outcome> => {
      while (run === undefined) await new Promise((r) => setImmediate(r));
      return run;
    },
    session: async (): Promise<InboundSession> => {
      while (session === undefined) await new Promise((r) => setImmediate(r));
      return session;
    },
  };
}

/** Read until EOF or error; returns the count and how it ended. */
async function readAll(s: InboundSession, delayMs = 0): Promise<{ got: number; end: string }> {
  let got = 0;
  for (;;) {
    try {
      const m = await s.transport.receive();
      if (m === null) return { got, end: "eof" };
      got++;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    } catch (e) {
      return { got, end: `error: ${(e as Error).message}` };
    }
  }
}

describe("Appendix C.6: done() sends FIN only after every queued frame left", () => {
  for (const readDelayMs of [0, 20]) {
    test(`20 x 1 MiB messages queued, then done(); reader delay ${readDelayMs} ms: all arrive, then a clean EOF`, { timeout: 60_000 }, async () => {
      const p = await rawPair();
      try {
        const N = 20;
        const pad = "x".repeat(1_048_000);
        for (let i = 0; i < N; i++) {
          await p.listener.transport.send({ v: 1, type: "PING", i, pad } as unknown as SyncMessage);
        }
        p.listener.done(); // what a successful session end did before the fix
        const r = await readAll(p.dialer, readDelayMs);
        console.error(`[td064-end] readDelay=${readDelayMs}ms: received ${r.got}/${N}, then ${r.end}`);
        expect(r).toEqual({ got: N, end: "eof" });
      } finally {
        p.close();
      }
    });
  }

  test("finish() resolves only after the queue drained; the peer then sees every message and EOF", { timeout: 60_000 }, async () => {
    const p = await rawPair();
    try {
      for (let i = 0; i < 8; i++) {
        await p.listener.transport.send({ v: 1, type: "PING", i, pad: "y".repeat(500_000) } as unknown as SyncMessage);
      }
      const reading = readAll(p.dialer, 5);
      await p.listener.finish();
      expect(p.listener.raw.framesSent()).toBeGreaterThanOrEqual(8 * 8);
      expect(await reading).toEqual({ got: 8, end: "eof" });
    } finally {
      p.close();
    }
  });
});

function throttledProxy(targetPort: number, bytesPerTick: number): Promise<{ port: number; close(): void }> {
  const srv = createServer((down: Socket) => {
    const up = connect({ host: "127.0.0.1", port: targetPort });
    down.on("data", (c) => up.write(c));
    const q: Buffer[] = [];
    let ended = false;
    up.on("data", (c) => {
      q.push(c);
      if (q.length > 4) up.pause();
    });
    const timer = setInterval(() => {
      let budget = bytesPerTick;
      while (budget > 0 && q.length > 0) {
        const c = q[0]!;
        if (c.length <= budget) {
          down.write(q.shift()!);
          budget -= c.length;
        } else {
          down.write(c.subarray(0, budget));
          q[0] = c.subarray(budget);
          budget = 0;
        }
      }
      if (q.length <= 4) up.resume();
      if (ended && q.length === 0) {
        clearInterval(timer);
        down.end();
      }
    }, 1);
    up.on("end", () => {
      ended = true;
    });
    up.on("error", () => {
      clearInterval(timer);
      down.resetAndDestroy();
    });
    down.on("end", () => up.end());
    down.on("error", () => {
      clearInterval(timer);
      up.resetAndDestroy();
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ port: (srv.address() as { port: number }).port, close: () => srv.close() })));
}

describe("Appendix C.6 end to end", () => {
  test("6,000-event backlog over a throttled link (~4 MB/s): both peers agree and every event arrives", { timeout: 600_000 }, async () => {
    const N = 6000;
    const holder = dev("HOLD");
    const fresh = dev("FRESH");
    trust(holder, fresh);
    trust(fresh, holder);
    addEvents(holder, N, desc);
    const lc: string[] = [];
    const dc: string[] = [];
    const l = await listenWithManager(holder, lc);
    const proxy = await throttledProxy(l.port, 4_000);
    try {
      const session = await connectSync(fresh.identity.privateKey, "127.0.0.1", proxy.port);
      const d = await settle(new SyncManager(fresh.core, fresh.identity).runEngineSession(recorded(session, dc)));
      const lo = await l.outcome();
      console.error(
        `[td064-end] throttled: listener ${JSON.stringify(lo)} (${lc.join(",")}); dialer ${JSON.stringify(d)} (${dc.join(",")}); fresh events ${countEvents(fresh)}/${N}`,
      );
      expect(lo.ok).toBe(true);
      expect(d.ok).toBe(true);
      expect(lc).toEqual(["finish"]);
      expect(dc).toEqual(["finish"]);
      expect(countEvents(fresh)).toBe(N);
    } finally {
      proxy.close();
      l.close();
    }
  });

  test("a session whose final drain fails (peer resets while our queue is full) reports FAILED", { timeout: 120_000 }, async () => {
    const holder = dev("HOLD");
    const peerId = generateIdentity();
    holder.db
      .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
      .run(peerId.deviceId, Buffer.from(peerId.publicKey), "PEER", Date.now());
    addEvents(holder, 6000, desc); // several MB: more than the socket buffers hold
    const lc: string[] = [];
    let finishing!: () => void;
    const finishCalled = new Promise<void>((r) => (finishing = r));
    const mgr = new SyncManager(holder.core, holder.identity);
    let run: Promise<Outcome> | undefined;
    const host = await serveSync(holder.identity.privateKey, 0, (s) => {
      const rec = recorded(s, lc);
      run = settle(
        mgr.runEngineSession({ ...rec, finish: () => (finishing(), rec.finish()) }, undefined, true),
      );
    });
    try {
      // A minimal hand-driven peer: asks for everything, ACKs, never reads.
      const peer = await connectSync(peerId.privateKey, "127.0.0.1", host.actualPort);
      await peer.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
      // Four times the whole backlog (~25 MB): far more than loopback socket
      // buffers absorb, so the listener's queue is still full at its end.
      for (let k = 0; k < 4; k++) {
        await peer.transport.send({
          v: 1,
          type: "CHANGES_REQUEST",
          request_id: 1,
          ranges: [{ device_id: holder.identity.deviceId, lo: 1, hi: 1_000_000 }],
        });
      }
      await peer.transport.send({ v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true });
      await finishCalled; // the listener's engine finished; its queue is still full
      peer.reset();
      while (run === undefined) await new Promise((r) => setImmediate(r));
      const lo = await run;
      console.error(`[td064-end] drain failure: listener ${JSON.stringify(lo)} (${lc.join(",")})`);
      expect(lo.ok).toBe(false);
      expect(lc).toContain("reset");
      // The device line shows THIS session (failed), never the previous one or nothing.
      const last = mgr.peerStateSnapshot(true).find((p) => p.device_id === peerId.deviceId)?.last_sync;
      expect(last, "the failed session is recorded").not.toBeNull();
      expect(last?.pull.state).toBe("failed");
      expect(JSON.stringify(last)).not.toMatch(JARGON);
    } finally {
      host.close();
    }
  });
});

describe("Appendix C.2/C.3 receive side over real TCP", () => {
  test("an abandoned receive() in the middle of a message does not swallow it; the next receive gets it", { timeout: 30_000 }, async () => {
    const p = await rawPair();
    try {
      const msg = { v: 1, type: "PING", pad: "q".repeat(3 * 65_503) };
      const parts = new Fragmenter().split(new TextEncoder().encode(JSON.stringify(msg)));
      expect(parts.length).toBe(4);
      let aSettled = false;
      void p.listener.transport.receive().then(
        () => (aSettled = true),
        () => (aSettled = true),
      ); // A, abandoned
      pushRaw(p.dialer, parts[0]!);
      pushRaw(p.dialer, parts[1]!);
      while (p.listener.transport.receivedFrames() < 2) await new Promise((r) => setImmediate(r));
      const b = p.listener.transport.receive(); // B replaces A's waiter
      pushRaw(p.dialer, parts[2]!);
      pushRaw(p.dialer, parts[3]!);
      expect(await b).toEqual(msg);
      expect(aSettled).toBe(false);
    } finally {
      p.dialer.destroy();
      p.close();
    }
  });

  test("a reset in the middle of a fragmented message fails the receive (not a clean end)", { timeout: 30_000 }, async () => {
    const p = await rawPair();
    try {
      const parts = new Fragmenter().split(new TextEncoder().encode(JSON.stringify({ v: 1, type: "PING", pad: "r".repeat(200_000) })));
      const pending = p.listener.transport.receive();
      pushRaw(p.dialer, parts[0]!);
      while (p.listener.transport.receivedFrames() < 1) await new Promise((r) => setImmediate(r));
      p.dialer.reset();
      await expect(pending).rejects.toThrow(/decryption failed/); // the TD-018 carrier-failure path
      expect(p.listener.transport.isDead()).toBe(true);
    } finally {
      p.close();
    }
  });
});

describe("Appendix C.6: every failure through runEngineSession resets", () => {
  test("a failing DIALER (its record is over the cap) resets; the listener reports FAILED", { timeout: 120_000 }, async () => {
    const listenerDev = dev("LIS");
    const dialerDev = dev("DIAL");
    trust(listenerDev, dialerDev);
    trust(dialerDev, listenerDev);
    addEvents(dialerDev, 1, () => "x"); // was: a 4,200,000-character note through the write path; now planted below
    plantBig(dialerDev, "description", 4_200_000, "Ä"); // 8,400,000 B: over the 8 MiB cap
    const lc: string[] = [];
    const dc: string[] = [];
    const l = await listenWithManager(listenerDev, lc);
    try {
      const session = await connectSync(dialerDev.identity.privateKey, "127.0.0.1", l.port);
      const d = await settle(new SyncManager(dialerDev.core, dialerDev.identity).runEngineSession(recorded(session, dc)));
      const lo = await l.outcome();
      console.error(`[td064-end] failing dialer: dialer ${JSON.stringify(d)} (${dc.join(",")}); listener ${JSON.stringify(lo)} (${lc.join(",")})`);
      expect(d.ok).toBe(false);
      expect(!d.ok && d.error).toMatch(/message too large to send/);
      expect(dc[0]).toBe("reset");
      // O2 (completion rule): the listener's pull was cut off by the dialer's reset. That is
      // INCOMPLETE (interrupted), reported as a resolved session that is never complete; it
      // used to be a rejected session. It is not a success.
      expect(lo.ok ? lo.value.outcome?.state : "failed").not.toBe("complete");
      expect(lo.ok ? lo.value.outcome?.reason : "interrupted").toBe("interrupted");
    } finally {
      l.close();
    }
  });

  test("a peer that closes right after the handshake: the listener's line says interrupted, not refused", { timeout: 60_000 }, async () => {
    const holder = dev("HELLO");
    const peerId = generateIdentity();
    holder.db
      .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
      .run(peerId.deviceId, Buffer.from(peerId.publicKey), "", Date.now());
    const mgr = new SyncManager(holder.core, holder.identity);
    let run: Promise<Outcome> | undefined;
    const host = await serveSync(holder.identity.privateKey, 0, (s) => {
      run = settle(mgr.runEngineSession(s, undefined, true));
    });
    try {
      const peer = await connectSync(peerId.privateKey, "127.0.0.1", host.actualPort);
      peer.done(); // FIN right after the handshake, before any HELLO
      while (run === undefined) await new Promise((r) => setImmediate(r));
      const lo = await run;
      expect(lo.ok).toBe(false);
      const last = mgr.peerStateSnapshot(true).find((p) => p.device_id === peerId.deviceId)?.last_sync;
      expect(last?.pull).toEqual({ state: "failed", message: "The connection was interrupted." });
    } finally {
      host.close();
    }
  });

  test("a reassembly violation from the peer: the listener fails with the violation and resets", { timeout: 60_000 }, async () => {
    const holder = dev("HOLD");
    const peerId = generateIdentity();
    holder.db
      .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
      .run(peerId.deviceId, Buffer.from(peerId.publicKey), "PEER", Date.now());
    const lc: string[] = [];
    const l = await listenWithManager(holder, lc);
    try {
      const peer = await connectSync(peerId.privateKey, "127.0.0.1", l.port);
      await peer.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
      // A small message sent as a fragment: C.3 violation.
      pushRaw(peer, buildFragment({ flags: 1, reserved: 0, messageId: 1, index: 0, totalLength: 100 }, new Uint8Array(100).fill(0x7b)));
      const lo = await l.outcome();
      const seen = await readAll(peer);
      console.error(`[td064-end] violation: listener ${JSON.stringify(lo)} (${lc.join(",")}); peer read ${seen.got} then ${seen.end}`);
      expect(lo.ok).toBe(false);
      expect(!lo.ok && lo.error).toMatch(/must be sent whole/);
      expect(lc[0]).toBe("reset");
      expect(seen.end).toMatch(/decryption failed/); // the peer sees a reset, not a clean end
    } finally {
      l.close();
    }
  });

  test("an idle timeout (peer silent after the handshake) resets; the peer sees a failure", { timeout: 60_000 }, async () => {
    const holder = dev("HOLD");
    const peerId = generateIdentity();
    holder.db
      .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
      .run(peerId.deviceId, Buffer.from(peerId.publicKey), "PEER", Date.now());
    const lc: string[] = [];
    const l = await listenWithManager(holder, lc);
    try {
      const peer = await connectSync(peerId.privateKey, "127.0.0.1", l.port);
      // Never send HELLO: the listener's engine hits the existing 15 s bound.
      const lo = await l.outcome();
      const seen = await readAll(peer);
      console.error(`[td064-end] idle: listener ${JSON.stringify(lo)} (${lc.join(",")}); peer read ${seen.got} then ${seen.end}`);
      expect(lo.ok).toBe(false);
      expect(!lo.ok && lo.error).toMatch(/timed out/);
      expect(lc[0]).toBe("reset");
      expect(seen.end).toMatch(/decryption failed/);
    } finally {
      l.close();
    }
  });
});
