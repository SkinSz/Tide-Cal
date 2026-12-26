// Shared setup for tests that run the REAL built sidecar as a child process
// (real stdio NDJSON, real TCP + Noise_XX, real SQLite). Not a test file.
//
// Build rule (TD-082): these tests never trust a pre-existing dist/sidecar.mjs.
// Each caller builds its own bundle from the CURRENT source with the project's
// own `sidecar:build` script, into a private directory under dist/ (so
// better-sqlite3 still resolves from the repo's node_modules). dist/sidecar.mjs
// is left untouched, so this cannot make the TD-082 ordering problem worse.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { connect, type Server, type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instancePrefix } from "../src/network/discovery.ts";

export const REPO_ROOT = join(import.meta.dirname, "..");

/** Build the sidecar from current source into dist/<tag>/sidecar.mjs; fails loudly. */
export function buildSidecar(tag: string, extraEnv: NodeJS.ProcessEnv = {}): string {
  const outDir = join(REPO_ROOT, "dist", tag);
  rmSync(outDir, { recursive: true, force: true });
  const outfile = join(outDir, "sidecar.mjs");
  const r = spawnSync("npm", ["run", "--silent", "sidecar:build", "--", `--outfile=${outfile}`], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
  });
  if (r.status !== 0 || !existsSync(outfile)) {
    throw new Error(
      `sidecar build FAILED (exit ${r.status}); this test needs a freshly built sidecar.\n` +
        `stdout: ${r.stdout}\nstderr: ${r.stderr}`,
    );
  }
  return outfile;
}

/**
 * Build a REAL OLD sidecar from a past commit (git archive into a temp dir,
 * node_modules symlinked), for mismatched-build tests. Returns the bundle path
 * and a cleanup function. Fails loudly if the commit is not in this checkout.
 */
export function buildOldSidecar(commit: string): { bundle: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "tide-oldbuild-"));
  const sh = (cmd: string): void => {
    const r = spawnSync("bash", ["-c", cmd], { cwd: REPO_ROOT, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`old build step failed: ${cmd}\n${r.stdout}\n${r.stderr}`);
  };
  sh(`git archive ${commit} | tar -x -C '${dir}'`);
  sh(`ln -s '${join(REPO_ROOT, "node_modules")}' '${dir}/node_modules'`);
  const r = spawnSync("npm", ["run", "--silent", "sidecar:build"], { cwd: dir, encoding: "utf8" });
  const bundle = join(dir, "dist", "sidecar.mjs");
  if (r.status !== 0 || !existsSync(bundle)) {
    throw new Error(`old sidecar build FAILED (exit ${r.status})\n${r.stdout}\n${r.stderr}`);
  }
  return { bundle, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function removeBuild(tag: string): void {
  rmSync(join(REPO_ROOT, "dist", tag), { recursive: true, force: true });
}

/**
 * A loopback port that nothing listens on, for tests that need a REFUSED dial.
 * Port 1 (tcpmux) is below the unprivileged range and never allocated by the OS
 * to a bind(0) or ephemeral connect, so no concurrent test process can ever
 * take it (the old freePort() drew a random port, closed it and handed it out,
 * which two parallel test processes could draw at once; TD-125). Tests that
 * need a port something LISTENS on must listen on port 0 and read it back
 * (RealSidecar does this; see `port`), never pick a number first.
 */
export const REFUSED_PORT = 1;

/** Listen on an OS-assigned loopback port and return the port actually bound. */
export async function listenAny(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

const LISTENER_FAILED = /sync listener failed to start/;

export class RealSidecar {
  readonly dir: string;
  proc!: ChildProcess;
  stderr: string[] = [];
  /** Names of the id-less notices the service wrote (`{"notice":...}`), in order. */
  notices: string[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  exited!: Promise<{ code: number | null }>;
  deviceId = "";
  /** The port the sidecar actually listens on: 0 until ready() has read it back from device_info. */
  port = 0;
  /** What the next start() asks the OS for: 0 = any free port (the default, race-free). */
  private requestedPort: number;
  private listenerFailure: string | null = null;

  /**
   * `requestedPort` 0 (default) lets the OS choose; ready() then publishes the real port as `port`.
   * Ask for a specific port only when a test must re-use a port a previous owner has just released.
   */
  constructor(
    readonly name: string,
    readonly bundle: string,
    requestedPort: number = 0,
    readonly extraEnv: NodeJS.ProcessEnv = {},
  ) {
    this.requestedPort = requestedPort;
    this.dir = mkdtempSync(join(tmpdir(), `tide-${name}-`));
  }

  start(): void {
    mkdirSync(this.dir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TIDE_NOTIFY_FILE: join(this.dir, "desktop-notifications.txt"), // tests never reach the real desktop
      TIDE_DB_PATH: join(this.dir, "tide.db"),
      TIDE_DATA_DIR: this.dir,
      TIDE_SYNC_CONNECT_TIMEOUT_MS: "3000",
      ...this.extraEnv,
      TIDE_SYNC_PORT: String(this.requestedPort),
    };
    this.port = 0;
    this.listenerFailure = null;
    delete env.VITEST; // the bundle's auto-run guard checks this
    this.proc = spawn(process.execPath, [this.bundle], { cwd: this.dir, env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout!.setEncoding("utf8");
    let buf = "";
    this.proc.stdout!.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; notice?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.notice === "string") this.notices.push(msg.notice);
        const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id!);
        if (msg.ok === false) p.reject(new Error(msg.error ?? "error"));
        else p.resolve(msg.result);
      }
    });
    this.proc.stderr!.setEncoding("utf8");
    this.proc.stderr!.on("data", (c: string) => {
      const lines = c.split("\n").filter((l) => l.trim());
      this.stderr.push(...lines);
      const bad = lines.find((l) => LISTENER_FAILED.test(l));
      if (bad && !this.listenerFailure) this.listenerFailure = bad;
    });
    this.exited = new Promise((res) => this.proc.once("exit", (code) => res({ code })));
  }

  rpc<T = any>(op: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: ${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v as T)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      this.proc.stdin!.write(JSON.stringify({ id, op, args }) + "\n");
    });
  }

  /** A sidecar whose listener did not start would be silently talking to the wrong peer: fail the test. */
  private assertListenerStarted(): void {
    if (this.listenerFailure) {
      throw new Error(
        `${this.name}: the sidecar's sync listener failed to start (requested port ${this.requestedPort}): ${this.listenerFailure}`,
      );
    }
  }

  /**
   * device_info starts the sync listener; wait until it reports its real port
   * (listening_port is 0 until the bind completed) and really accepts TCP.
   */
  async ready(): Promise<void> {
    const deadline = Date.now() + 10_000;
    let port = 0;
    while (Date.now() < deadline) {
      this.assertListenerStarted();
      const info = await this.rpc("device_info", {}, 10_000);
      this.deviceId = info.device_id;
      port = Number(info.listening_port);
      if (port > 0) {
        this.assertListenerStarted();
        if (this.requestedPort !== 0 && port !== this.requestedPort) {
          throw new Error(`${this.name}: asked for port ${this.requestedPort} but listens on ${port}`);
        }
        const ok = await new Promise<boolean>((resolve) => {
          const s = connect({ host: "127.0.0.1", port }, () => (s.destroy(), resolve(true)));
          s.once("error", () => resolve(false));
        });
        if (ok) {
          this.port = port;
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    this.assertListenerStarted();
    throw new Error(`${this.name}: listener never accepted (reported port ${port})`);
  }

  /**
   * Stop the process but keep the data dir, then start again with extra env.
   * The new process gets an OS-assigned port (read it back from `port`) unless
   * extraEnv.TIDE_SYNC_PORT names one explicitly, which is for tests that
   * deliberately re-use a port the previous owner just released.
   */
  async restart(extraEnv: NodeJS.ProcessEnv): Promise<void> {
    await this.halt();
    const { TIDE_SYNC_PORT, ...rest } = extraEnv;
    Object.assign(this.extraEnv, rest);
    this.requestedPort = TIDE_SYNC_PORT === undefined ? 0 : Number(TIDE_SYNC_PORT);
    this.stderr = [];
    this.start();
    await this.ready();
  }

  private async halt(): Promise<void> {
    if (this.proc && this.proc.exitCode === null) {
      this.proc.stdin!.end();
      const r = await Promise.race([this.exited, new Promise((res) => setTimeout(() => res("timeout"), 3000))]);
      if (r === "timeout") {
        this.proc.kill("SIGKILL");
        await this.exited;
      }
    }
  }

  async stop(): Promise<void> {
    await this.halt();
    rmSync(this.dir, { recursive: true, force: true });
    this.assertListenerStarted();
  }
}

/** Real DC-05 pairing between two running sidecars (as three_device_harness does). */
export async function pairDevices(a: RealSidecar, b: RealSidecar): Promise<void> {
  const offer = await a.rpc("pairing_offer", { name: a.name });
  await b.rpc("pairing_accept", { qr_text: offer.qr_text, name: b.name });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const ia = await a.rpc("device_info");
    const ib = await b.rpc("device_info");
    if (
      ia.paired_peers.some((p: { device_id: string }) => p.device_id === b.deviceId) &&
      ib.paired_peers.some((p: { device_id: string }) => p.device_id === a.deviceId)
    )
      return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("pairing trust not visible on both sides");
}

/**
 * TD-111 dial helpers: a manual sync_now is addressed by device id, so the
 * dialer first learns where the peer is the way the shell tells it (an mDNS
 * "added" answer). `port` defaults to the peer's own listener; tests that put
 * a relay or a fake server in between pass the relay's port.
 */
export async function announce(dialer: RealSidecar, peer: RealSidecar, port: number = peer.port): Promise<void> {
  await dialer.rpc("mdns_event", {
    kind: "added",
    instance_name: `${instancePrefix(peer.deviceId)}-abcd`,
    hosts: ["127.0.0.1"],
    port,
    interface: "",
    observed_at: Date.now(),
    ttl_ms: 120_000,
  });
}

/**
 * Give the dialer the peer's address WITHOUT the discovery trigger. It models "the address is known from the last
 * session / an earlier answer, and no discovery event arrives now". It is sent as the mdns_snapshot op, which the
 * sidecar accepts, but NOTE: the production Rust shell never sends mdns_snapshot (it only pushes mdns_event);
 * seed() is a test device, not a production message. Used by the manual-sync helpers, so a test's own Sync now is the
 * only session it starts. (announce() is the live "peer appeared" event and starts an automatic session, DC-13 3.1.)
 */
export async function seed(dialer: RealSidecar, peer: RealSidecar, port: number = peer.port): Promise<void> {
  await dialer.rpc("mdns_snapshot", {
    entries: [{
      instance_name: `${instancePrefix(peer.deviceId)}-abcd`,
      hosts: ["127.0.0.1"],
      port,
      interface: "",
      observed_at: Date.now(),
      ttl_ms: 120_000,
    }],
  });
}

/** seed + sync_now {device_id}; resolves with the sidecar's sync_now result. */
export async function syncWith<T = any>(
  dialer: RealSidecar,
  peer: RealSidecar,
  opts: { port?: number; timeoutMs?: number } = {},
): Promise<T> {
  await seed(dialer, peer, opts.port ?? peer.port);
  return dialer.rpc<T>("sync_now", { device_id: peer.deviceId }, opts.timeoutMs ?? 60_000);
}
