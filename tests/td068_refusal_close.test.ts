// MAJOR-2 of the batch-3 review: a refused session must stop accepting inbound
// data at once and the socket must be fully closed once the refusal has been
// sent. Real built sidecar, real TCP + Noise_XX.
//
//  1. An unpaired host completes the handshake with a random key (anyone can),
//     IGNORES the FIN, and floods 4 MiB frames. The connection must be
//     destroyed and resident memory bounded: growth below MAX_RSS_GROWTH.
//     (Before the fix: 4 connections took the sidecar from 79 to 1301 MiB.)
//  2. An honest dialer that was paired and then unpaired still sees the
//     refusal as today: it ends with the same "closed before HELLO" outcome and
//     the peer is marked as having refused us (refused_us), not a generic error.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { JARGON } from "./completion_rule_helpers.ts";
import { RealSidecar, buildSidecar, freePort, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";
import { handshakeOverTransport } from "../src/network/noise_transport.ts";

const MiB = 1024 * 1024;
const MAX_RSS_GROWTH = 96 * MiB;
const TAG = "td068-refusal";
let bundle = "";
beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 120_000);
afterAll(() => removeBuild(TAG));

const rss = (pid: number): number => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024;

function framer(sock: Socket) {
  let buf = Buffer.alloc(0);
  const q: Buffer[] = [];
  let w: ((b: Buffer | null) => void) | null = null;
  let ended = false;
  sock.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const l = buf.readUInt32BE(0);
      if (buf.length < 4 + l) break;
      const f = Buffer.from(buf.subarray(4, 4 + l));
      buf = buf.subarray(4 + l);
      if (w) {
        const x = w;
        w = null;
        x(f);
      } else q.push(f);
    }
  });
  sock.on("end", () => {
    ended = true;
    if (w) {
      const x = w;
      w = null;
      x(null);
    }
  });
  sock.on("error", () => {});
  return {
    async send(f: Uint8Array) {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(f.length);
      sock.write(Buffer.concat([h, f]));
    },
    async receive() {
      if (q.length) return new Uint8Array(q.shift()!);
      if (ended) return null;
      return new Promise<Uint8Array | null>((r) => (w = (b) => r(b && new Uint8Array(b))));
    },
  };
}

describe("TD-068: a refused session is closed and stops taking data", () => {
  test("unpaired host: handshake with a random key, ignores the FIN, floods; memory bounded, connection destroyed", { timeout: 120_000 }, async () => {
    const sc = new RealSidecar("refusal-listener", bundle, await freePort());
    sc.start();
    await sc.ready();
    try {
      const pid = sc.proc.pid!;
      const before = rss(pid);
      const socks: Socket[] = [];
      for (let c = 0; c < 4; c++) {
        const sock = await new Promise<Socket>((res, rej) => {
          const s = connect({ host: "127.0.0.1", port: sc.port, allowHalfOpen: true }, () => res(s));
          s.once("error", rej);
        });
        sock.on("error", () => {});
        await handshakeOverTransport("initiator", framer(sock), new Uint8Array(randomBytes(32)));
        socks.push(sock);
      }
      const frame = Buffer.alloc(4 + 4 * MiB - 64);
      frame.writeUInt32BE(4 * MiB - 64);
      let peak = before;
      for (let i = 0; i < 16; i++) {
        for (const s of socks) {
          if (s.destroyed) continue;
          if (!s.write(frame)) await new Promise((r) => (s.once("drain", r), s.once("close", r), setTimeout(r, 2000)));
        }
        peak = Math.max(peak, rss(pid));
      }
      await new Promise((r) => setTimeout(r, 3000));
      peak = Math.max(peak, rss(pid));
      const destroyed = socks.map((s) => s.destroyed);
      console.log(`[td068] refusal flood: rss ${(before / MiB).toFixed(0)} -> peak ${(peak / MiB).toFixed(0)} MiB, destroyed ${destroyed}`);
      for (const s of socks) s.destroy();
      expect.soft(destroyed.every(Boolean), "refused connections must be fully closed").toBe(true);
      expect.soft(peak - before, "resident memory must stay bounded").toBeLessThan(MAX_RSS_GROWTH);
    } finally {
      await sc.stop();
    }
  });

  test("an honest dialer that was paired and then unpaired still sees a refusal", { timeout: 60_000 }, async () => {
    const a = new RealSidecar("refusal-a", bundle, await freePort());
    const b = new RealSidecar("refusal-b", bundle, await freePort());
    a.start();
    b.start();
    await a.ready();
    await b.ready();
    try {
      await pairDevices(a, b);
      await a.rpc("unpair_device", { device_id: b.deviceId, confirm: true });
      let err = "";
      try {
        await syncWith(b, a, { timeoutMs: 30_000 });
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      }
      expect(err, "the dialer must fail, with the same outcome as before the change").toMatch(/^The other device refused the connection\./);
      expect(err, "no internal jargon reaches the window").not.toMatch(JARGON);
      const state = (await b.rpc("list_paired_devices")) as { devices: Array<{ device_id: string; refused_us: boolean }> };
      expect(state.devices.find((d) => d.device_id === a.deviceId)?.refused_us, "peer is marked as having refused us").toBe(true);
      expect(a.stderr.join("\n")).toMatch(/sync refused: DENY_REVOKED/);
    } finally {
      await a.stop();
      await b.stop();
    }
  });
});
