// DC-19 A.4 / A.2 at runtime: the REAL app binary, started on a private data folder, a private
// session bus and the real X display (XWayland is fine). It proves what the pure tests cannot:
//   * a second start on the same data folder ends and leaves exactly one backend,
//   * closing the main window with no tray on the bus minimizes it (still managed) and never hides it.
// Skipped, with a message, when there is no display, no X tools, no dbus-daemon or no built binary
// (build one with `cd src-tauri && cargo build`, or point TIDE_APP_BIN at a release binary).
import { describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, openSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..");
const BIN = process.env.TIDE_APP_BIN ?? join(ROOT, "src-tauri/target/debug/app");
const SIDECAR = join(ROOT, "dist/sidecar.mjs");
const have = (cmd: string): boolean => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;

function skipReason(): string | null {
  if (!process.env.DISPLAY) return "no DISPLAY";
  for (const c of ["xprop", "wmctrl", "dbus-daemon"]) if (!have(c)) return `${c} not installed`;
  if (!existsSync(BIN)) return `no app binary at ${BIN} (cargo build in src-tauri)`;
  if (!existsSync(SIDECAR)) return "dist/sidecar.mjs missing (npm run sidecar:build)";
  if (spawnSync("wmctrl", ["-m"], { env: process.env }).status !== 0) return "no window manager answers on DISPLAY";
  return null;
}
const step = (m: string): void => {
  if (process.env.TIDE_KEEP) console.warn(`[tray_app_runtime] ${new Date().toISOString()} ${m}`);
};
const SKIP = skipReason();
if (SKIP) console.warn(`[tray_app_runtime] SKIPPED: ${SKIP}`);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | undefined | false, ms = 60000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Sidecar processes that belong to this test run (marker in their environment). */
function backends(mark: string): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const env = readFileSync(`/proc/${d}/environ`, "latin1");
      const cmd = readFileSync(`/proc/${d}/cmdline`, "latin1");
      if (env.includes(`TIDE_TEST_MARK=${mark}\0`) && cmd.includes("sidecar.mjs")) out.push(Number(d));
    } catch {
      /* process gone or not ours */
    }
  }
  return out;
}

function windowOf(pid: number): string | undefined {
  const r = spawnSync("wmctrl", ["-lp"], { encoding: "utf8" });
  for (const line of r.stdout.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 5 && Number(f[2]) === pid) return f[0];
  }
  return undefined;
}

/** Is the window still one the window manager manages (minimized counts, withdrawn/hidden does not)? */
function managed(id: string): boolean {
  return spawnSync("wmctrl", ["-l"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.startsWith(id));
}

// A window manager that sets ICCCM WM_STATE would show Iconic for a minimized window and Withdrawn
// for a hidden one. KWin under XWayland (the only display here) sets no WM_STATE and reports
// _NET_WM_STATE_HIDDEN for every window, so the test uses what still differs there: a minimized
// window stays in the manager's client list, a hidden (unmapped) one is removed from it.

describe.skipIf(SKIP !== null)("the real app on a private data folder (A.4, A.2)", () => {
  it("a second start ends with one backend; close without a tray minimizes, never hides", async () => {
    const dir = mkdtempSync(join(process.env.TIDE_RUNTIME_DIR ?? tmpdir(), "tide-runtime-"));
    if (process.env.TIDE_KEEP) console.warn("[tray_app_runtime] data in", dir);
    const mark = `m${process.pid}-${Date.now()}`;
    const procs: ChildProcess[] = [];
    const busDir = mkdtempSync("/tmp/tide-bus-");
    try {
      // A bare bus: no service directories, so no portal or other service gets started on it, and
      // no StatusNotifierWatcher exists (the tray is absent).
      // The socket path is limited to about 100 characters, so the socket lives in a short folder.
      const conf = join(dir, "bus.conf");
      writeFileSync(
        conf,
        `<busconfig><type>session</type><listen>unix:tmpdir=${busDir}</listen><auth>EXTERNAL</auth>` +
          `<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`,
      );
      const bus = spawn("dbus-daemon", [`--config-file=${conf}`, "--print-address", "--nofork"], { stdio: ["ignore", "pipe", "ignore"] });
      procs.push(bus);
      const address = await Promise.race([
        new Promise<string>((res) => bus.stdout!.once("data", (d) => res(String(d).trim()))),
        sleep(10000).then(() => Promise.reject(new Error("the private bus did not start"))),
      ]);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_DATA_HOME: join(dir, "data"),
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_CACHE_HOME: join(dir, "cache"),
        DBUS_SESSION_BUS_ADDRESS: address,
        TIDE_SYNC_PORT: "0",
        GDK_BACKEND: "x11",
        TIDE_SIDECAR_PATH: SIDECAR,
        TIDE_TEST_MARK: mark,
      };
      delete env.WAYLAND_DISPLAY;
      // The test runner's own markers change how the backend behaves; the app must see a plain environment.
      for (const k of Object.keys(env)) if (k === "NODE_ENV" || k.startsWith("VITEST")) delete env[k];
      const start = (...args: string[]): ChildProcess => {
        const c = spawn(BIN, args, { env, stdio: ["ignore", openSync(join(dir, `app-${procs.length}.log`), "w"), openSync(join(dir, `app-${procs.length}.err`), "w")] });
        procs.push(c);
        return c;
      };

      // First start: window appears, one backend.
      step("bus up");
      const first = start();
      const win = await until("the first window", () => windowOf(first.pid!));
      step("window seen");
      await until("the backend", () => backends(mark).length >= 1);
      expect(managed(win)).toBe(true);

      // Second start on the same data folder: ends, still exactly one backend.
      step("first ready");
      const second = start();
      const code = await Promise.race([
        new Promise<number | null>((res) => second.once("exit", (c) => res(c))),
        sleep(60000).then(() => "the second start did not end"),
      ]);
      expect(code).toBe(0);
      step("second ended");
      await sleep(1500); // a wrongly surviving second start would have launched its backend by now
      expect(backends(mark).length).toBe(1);
      expect(first.exitCode).toBeNull();

      // No tray on the private bus: the close button minimizes (the window stays managed); it must
      // not hide it (a hidden window leaves the client list and could not be found again).
      step("one backend confirmed");
      expect(spawnSync("wmctrl", ["-i", "-c", win]).status).toBe(0);
      await sleep(3000);
      expect(managed(win), "the window is gone from the window manager: it was hidden").toBe(true);
      step("closed, checked");
      expect(first.exitCode).toBeNull(); // still running
      expect(backends(mark).length).toBe(1);
    } finally {
      for (const p of procs.reverse()) if (p.pid && p.exitCode === null) p.kill("SIGTERM");
      await sleep(1000);
      for (const pid of backends(mark)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* gone */
        }
      }
      rmSync(busDir, { recursive: true, force: true });
      if (!process.env.TIDE_KEEP) rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
