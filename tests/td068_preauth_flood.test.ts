// TD-068: an UNAUTHENTICATED host must not be able to make the sync listener
// hold memory without bound. Real built sidecar, real TCP, own temp data dir
// and port (never 47471).
//
// OBSERVED on current code (see the report): complete junk frames sent before
// the handshake are already harmless (the handshake consumes one as message 3,
// fails, and the socket is destroyed), but the framing layer buffers every
// partial frame in memory for up to MAX_FRAME (4 MiB) PER CONNECTION, with no
// pre-authentication limit and no limit on connection count/timeouts: an
// unpaired host that announces a ~4 MiB frame and sends all but the last bytes
// makes the process hold that memory indefinitely; 100 such connections took
// the sidecar from about 80 MiB to about 710 MiB resident and were never closed.
//
// FIXED-LIMIT CONTRACT asserted here (the fix picks the number; a Noise_XX
// handshake message is far below 1 KiB, so any limit up to PRE_AUTH_LIMIT_MAX
// is acceptable):
//   1. a frame whose announced length exceeds the pre-authentication limit is
//      refused: the listener closes the connection after at most
//      PRE_AUTH_LIMIT_MAX bytes have been sent, instead of buffering it;
//   2. consequently N unauthenticated connections cannot grow the process:
//      resident growth stays below MAX_RSS_GROWTH.
// Observables (no production hook needed): the client socket's 'close' event,
// bytes the client managed to send, /proc/<pid>/status VmRSS of the sidecar.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { connect, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { RealSidecar, buildSidecar, freePort, removeBuild } from "./real_sidecar.ts";

const MiB = 1024 * 1024;
const PRE_AUTH_LIMIT_MAX = 64 * 1024; // the server must cut an unauthenticated peer off within this many bytes
const MAX_RSS_GROWTH = 96 * MiB;
const ANNOUNCED = 4 * MiB - 1; // just under the 4 MiB single-frame cap that exists today
const CONNECTIONS = 100;

const TAG = "td068-flood";
let sc: RealSidecar;
beforeAll(async () => {
  sc = new RealSidecar("td068", buildSidecar(TAG), await freePort());
  sc.start();
  await sc.ready();
}, 120_000);
afterAll(async () => {
  await sc?.stop();
  removeBuild(TAG);
});

const rssBytes = (pid: number): number =>
  Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024;

const open = (port: number): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port }, () => resolve(s));
    s.once("error", reject);
  });

/** Announce a frame of ANNOUNCED bytes, then send body bytes (never the last 1). */
async function announceAndSend(sock: Socket, bodyBytes: number): Promise<{ sent: number; closed: () => boolean }> {
  let closed = false;
  sock.on("close", () => (closed = true));
  sock.on("error", () => {});
  sock.on("data", () => {});
  const head = Buffer.alloc(4);
  head.writeUInt32BE(ANNOUNCED, 0);
  let sent = 4;
  sock.write(head);
  while (!closed && !sock.destroyed && sent - 4 < bodyBytes) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, bodyBytes - (sent - 4)), 0x41);
    if (!sock.write(chunk)) await new Promise<void>((r) => sock.once("drain", () => r()).once("close", () => r()));
    sent += chunk.length;
  }
  return { sent, closed: () => closed };
}

describe("TD-068: pre-authentication intake is bounded", () => {
  test("garbage complete frames before the handshake are dropped (already true; regression guard)", { timeout: 60_000 }, async () => {
    const sock = await open(sc.port);
    let closed = false;
    sock.on("close", () => (closed = true));
    sock.on("error", () => {});
    sock.on("data", () => {}); // an unread socket never reports the server's close
    const f = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]); // well-formed message 1
    sock.write(f);
    await new Promise((res) => setTimeout(res, 300)); // let the responder reach "waiting for message 3"
    sock.write(Buffer.concat([Buffer.from([0, 0, 0, 64]), Buffer.alloc(64, 9)])); // junk as message 3
    await new Promise((res) => setTimeout(res, 1500));
    expect(closed).toBe(true);
    sock.destroy();
  });

  test("a connection announcing a huge frame before any handshake is closed at a fixed limit", { timeout: 60_000 }, async () => {
    const sock = await open(sc.port);
    // Send only up to the limit, then wait: bytes handed to a loopback socket
    // before the server's close arrives are kernel buffering, not server intake.
    const r = await announceAndSend(sock, PRE_AUTH_LIMIT_MAX);
    await new Promise((res) => setTimeout(res, 1000));
    console.log(`[td068] single connection: sent ${(r.sent / 1024).toFixed(0)} KiB, closed by server: ${r.closed()}`);
    expect.soft(r.closed(), "server kept buffering an unauthenticated 4 MiB frame and never closed").toBe(true);
    expect.soft(r.sent, "server must cut the peer off within the pre-authentication limit").toBeLessThanOrEqual(PRE_AUTH_LIMIT_MAX + 64 * 1024);
    sock.destroy();
  });

  test(`${CONNECTIONS} unauthenticated connections cannot grow the process`, { timeout: 120_000 }, async () => {
    const pid = sc.proc.pid!;
    const start = rssBytes(pid);
    const socks: Socket[] = [];
    let open_ = 0;
    for (let i = 0; i < CONNECTIONS; i++) {
      const s = await open(sc.port);
      socks.push(s);
      void announceAndSend(s, ANNOUNCED - 1);
    }
    await new Promise((res) => setTimeout(res, 4000));
    const peak = rssBytes(pid);
    open_ = socks.filter((s) => !s.destroyed).length;
    console.log(
      `[td068] ${CONNECTIONS} connections: rss ${(start / MiB).toFixed(0)} -> ${(peak / MiB).toFixed(0)} MiB, still open: ${open_}`,
    );
    socks.forEach((s) => s.destroy());
    expect.soft(peak - start, "resident memory grew with unauthenticated input").toBeLessThan(MAX_RSS_GROWTH);
    expect.soft(open_, "server left unauthenticated over-limit connections open").toBe(0);
  });

  test("the listener still answers afterwards", async () => {
    expect((await sc.rpc("device_info")).listening_port).toBe(sc.port);
  });
});
