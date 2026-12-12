// Regression test for the ensureListener() occupied-port crash
// (root cause demonstrated 2026-08-27: serveSync rejection was fire-and-forget
// without a catch → unhandledRejection → sidecar exited code 1 → every RPC
// surface failed with "sidecar exited: exit status: 1").
//
// Design notes (why this shape):
// - We spawn a CHILD node process running the sidecar, because the failure
//   mode IS process death: an in-process test cannot observe the sidecar
//   exiting under vitest (it would kill the test runner itself pre-fix).
// - IMPORTANT: strip the VITEST env var from the child — the sidecar's
//   auto-run guard (sidecar_server.ts, main() gate) skips main() when VITEST
//   is set, so an inherited value makes the child exit 0 with no output.
// - We occupy the port first (dummy listener), then drive the sidecar over
//   stdio: device_info (triggers ensureListener), then a follow-up RPC.
// - PASS = child stays ALIVE through both RPCs. FAIL = the pre-fix crash
//   signature (child exits code 1 after the unhandled rejection).
// - Second test asserts normal binding still works on a free port (TIDE_SYNC_PORT=0).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSidecar, removeBuild } from "./real_sidecar.ts";

const REPO = path.resolve(__dirname, "..");
// The occupied port is an ephemeral one (never the production default 47471,
// which may belong to a real running Tide); the child is told to use it via
// TIDE_SYNC_PORT, so the failure mode (EADDRINUSE on the configured port) is
// the same one that caused the crash.
const TAG = "eport";
let bundle = "";
beforeAll(() => {
  bundle = buildSidecar(TAG);
}, 180_000);

const madeDirs: string[] = [];
afterAll(() => {
  removeBuild(TAG);
  for (const d of madeDirs) fs.rmSync(d, { recursive: true, force: true });
});

function freeDir(): string {
  const dir = path.join(
    os.tmpdir(),
    "tide-port-test-" + Math.random().toString(36).slice(2, 8),
  );
  fs.mkdirSync(dir, { recursive: true });
  madeDirs.push(dir);
  return dir;
}

function childEnv(dir: string, port: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.VITEST; // sidecar main() gate: must NOT inherit the test marker
  env.TIDE_DB_PATH = path.join(dir, "t.db");
  env.TIDE_DATA_DIR = dir;
  env.TIDE_SYNC_PORT = String(port);
  return env;
}

function rpc(child: ChildProcess, obj: unknown): void {
  child.stdin!.write(JSON.stringify(obj) + "\n");
}

describe("ensureListener occupied-port regression (sidecar crash)", () => {
  it("survives occupied sync port and keeps answering RPCs (pre-fix: exit 1)", async () => {
    const dummy = net.createServer();
    await new Promise<void>((res) => dummy.listen(0, () => res()));
    const port = (dummy.address() as net.AddressInfo).port;

    const dir = freeDir();
    const child = spawn("node", [bundle], {
      cwd: REPO,
      env: childEnv(dir, port),
    });

    const responses: string[] = [];
    child.stdout!.on("data", (d: Buffer) => {
      responses.push(...d.toString().split("\n").filter(Boolean));
    });
    const stderr: string[] = [];
    child.stderr!.on("data", (d: Buffer) =>
      stderr.push(...d.toString().split("\n").filter(Boolean)),
    );

    child.on("exit", (code) => {
      // Pre-fix signature: unhandledRejection → exit code 1.
      expect(code).toBeNull();
    });

    // RPC 1: device_info → triggers ensureListener() against the BUSY port.
    rpc(child, { id: 1, op: "device_info" });
    await new Promise((r) => setTimeout(r, 1500));

    // Pre-fix: the unhandled rejection killed the process here (exit code 1).
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();

    // RPC 2: the sidecar must still answer after the failed bind.
    rpc(child, { id: 2, op: "list_quarantine" });
    await new Promise((r) => setTimeout(r, 1000));
    expect(child.exitCode).toBeNull();

    // The EADDRINUSE failure must be visible in stderr (logged, not silent).
    expect(stderr.join("\n")).toContain("EADDRINUSE");

    // Both RPCs answered.
    expect(responses.length).toBeGreaterThanOrEqual(2);

    child.kill();
    dummy.close();
  }, 15000);

  it("binds normally on a free port (listener answers with a real port)", async () => {
    const dir = freeDir();
    const child = spawn("node", [bundle], {
      cwd: REPO,
      env: childEnv(dir, 0), // 0 = any free port
    });
    const responses: string[] = [];
    child.stdout!.on("data", (d: Buffer) => {
      responses.push(...d.toString().split("\n").filter(Boolean));
    });

    rpc(child, { id: 1, op: "device_info" });
    await new Promise((r) => setTimeout(r, 1200));
    // The first answer echoes the REQUESTED port (binding is async; with 0 that
    // is 0); a later one reports the port the OS actually gave.
    rpc(child, { id: 2, op: "device_info" });
    await new Promise((r) => setTimeout(r, 500));

    expect(responses.length).toBeGreaterThanOrEqual(2);
    const parsed = JSON.parse(responses[1]!) as {
      ok: boolean;
      result: { listening_port: number };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.result.listening_port).toBeGreaterThan(0);

    child.kill();
  }, 15000);
});
