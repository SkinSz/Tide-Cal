// MAJOR-1 of the batch-3 review: "incompatible version" may be reported ONLY on
// positive evidence of a version mismatch (DC-08 Appendix C.8):
//   (a) a new responder's explicit refusal frame, or
//   (b) a complete, well-formed handshake message 2 that fails authentication.
// Every other handshake failure is a GENERIC failure in plain wording that never
// suggests updating. Real built sidecar as the dialer; its peers are real TCP
// servers that misbehave in each way, including a real process that is killed.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { createServer, connect, type Server, type Socket } from "node:net";
import { JARGON } from "./completion_rule_helpers.ts";
import { RealSidecar, announce, buildSidecar, listenAny, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";

const TAG = "handshake-labels";
let dialer: RealSidecar;
// TD-111: a sync is addressed by a trusted device id. The dialer is paired with
// a real anchor device whose ADDRESS is then pointed at each misbehaving server.
let anchor: RealSidecar;
const servers: Server[] = [];
beforeAll(async () => {
  dialer = new RealSidecar("labels-dialer", buildSidecar(TAG));
  dialer.start();
  await dialer.ready();
  anchor = new RealSidecar("labels-anchor", dialer.bundle);
  anchor.start();
  await anchor.ready();
  await pairDevices(dialer, anchor);
}, 120_000);
afterAll(async () => {
  for (const s of servers) s.close();
  await anchor?.stop();
  await dialer?.stop();
  removeBuild(TAG);
});

// TD-111: the reason is carried inside the per-address attempt list ("no address synced: ...").
const GENERIC = /^Could not connect to /;
const NEVER = /incompatible|update tide|different version/i;

async function fake(onConn: (s: Socket) => void): Promise<number> {
  // The dialer may reset a fake peer's socket (ECONNRESET): expected here, must not surface as an unhandled error.
  const srv = createServer((s) => { s.on("error", () => undefined); onConn(s); });
  servers.push(srv);
  return listenAny(srv);
}
async function pullError(port: number): Promise<string> {
  try {
    await announce(dialer, anchor, port);
    await dialer.rpc("sync_now", { device_id: anchor.deviceId }, 20_000);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("sync_now unexpectedly succeeded");
}
const frame = (b: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);

describe("generic outcome (no evidence of a version mismatch)", () => {
  const cases: Array<[string, (s: Socket) => void]> = [
    ["peer closes immediately", (s) => s.end()],
    ["peer resets after message 1", (s) => s.once("data", () => s.resetAndDestroy())],
    ["an HTTP server", (s) => s.once("data", () => s.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"))],
    ["an SSH banner", (s) => void s.write("SSH-2.0-OpenSSH_9.6\r\n")],
    ["peer closes (FIN) after message 1", (s) => s.once("data", () => s.end())],
    ["garbage frame of the wrong length", (s) => s.once("data", () => s.write(frame(Buffer.alloc(100, 7))))],
    ["a frame shorter than message 2", (s) => s.once("data", () => s.write(frame(Buffer.alloc(40, 7))))],
  ];
  for (const [name, handler] of cases) {
    test(name, { timeout: 30_000 }, async () => {
      const before = dialer.stderr.length;
      const msg = await pullError(await fake(handler));
      expect(msg).toMatch(GENERIC);
      expect(msg, "no internal jargon reaches the window").not.toMatch(JARGON);
      expect(msg).not.toMatch(NEVER);
      // The transport's own generic label is pinned in the LOG (the window only gets the plain sentence).
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !dialer.stderr.slice(before).some((l) => /Could not connect to the other device \(/.test(l))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(dialer.stderr.slice(before).join("\n"), "the generic handshake label is logged").toMatch(/Could not connect to the other device \(/);
      expect(dialer.stderr.slice(before).join("\n")).not.toMatch(NEVER);
    });
  }

  test("a peer process that is killed during the handshake", { timeout: 30_000 }, async () => {
    // The child listens on an OS-assigned port and reports it on stdout once bound.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const s=require("net").createServer((c)=>{c.once("data",()=>process.kill(process.pid,"SIGKILL"))});s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      const port = await new Promise<number>((res, rej) => {
        child.stdout!.setEncoding("utf8");
        child.stdout!.once("data", (d: string) => res(Number(d.trim())));
        child.once("error", rej);
        child.once("exit", (code) => rej(new Error(`killed-peer child exited early (${code}) before reporting its port`)));
      });
      // Nothing has connected yet, so the server is still alive.
      const msg = await pullError(port);
      expect(msg).toMatch(GENERIC);
      expect(msg).not.toMatch(NEVER);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("positive evidence", () => {
  test("a refusal frame from the other side is reported as an incompatible version", { timeout: 30_000 }, async () => {
    const msg = await pullError(
      await fake((s) => s.once("data", () => s.end(frame(Buffer.from("TIDE-REFUSED-VERSION tide-sync/9"))))),
    );
    expect(msg).toMatch(/incompatible version/i);
  });

  test("a well-formed 96-byte message 2 that fails authentication is reported as an incompatible version", { timeout: 30_000 }, async () => {
    const msg = await pullError(await fake((s) => s.once("data", () => s.write(frame(Buffer.alloc(96, 7))))));
    expect(msg).toMatch(/incompatible version/i);
  });
});

describe("the new listener logs 'incompatible' only for a real version mismatch", () => {
  test("garbage and HTTP requests do not produce an incompatible-version log line", { timeout: 30_000 }, async () => {
    const l = new RealSidecar("labels-listener", dialer.bundle);
    l.start();
    await l.ready();
    try {
      for (const payload of [Buffer.from("GET / HTTP/1.1\r\n\r\n"), frame(Buffer.alloc(100, 1)), frame(Buffer.alloc(5, 2))]) {
        const c = connect({ host: "127.0.0.1", port: l.port });
        c.on("error", () => {});
        c.on("data", () => {});
        await new Promise((r) => c.once("connect", r));
        c.write(payload);
        await new Promise((r) => setTimeout(r, 400));
        c.destroy();
      }
      expect(l.stderr.join("\n")).not.toMatch(/incompatible/i);
    } finally {
      await l.stop();
    }
  });

  test("two new builds still pair and sync (no regression from the version signal)", { timeout: 60_000 }, async () => {
    const a = new RealSidecar("labels-a", dialer.bundle);
    const b = new RealSidecar("labels-b", dialer.bundle);
    a.start();
    b.start();
    await a.ready();
    await b.ready();
    try {
      await pairDevices(a, b);
      await a.rpc("create_event", {
        input: { title: "x", description: "", startMs: Date.UTC(2026, 8, 12, 9), endMs: Date.UTC(2026, 8, 12, 10), allDay: false },
      });
      await syncWith(b, a, { timeoutMs: 30_000 });
      expect(((await b.rpc("list_events", { from_ms: null, to_ms: null })) as unknown[]).length).toBe(1);
    } finally {
      await a.stop();
      await b.stop();
    }
  });
});
