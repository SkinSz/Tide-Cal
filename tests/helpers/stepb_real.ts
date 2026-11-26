// Real-process rig for the Step B sync tests. Not a test file.
// Every device is a REAL backend process (dist/stepb/sidecar.mjs run by node) speaking real Noise TCP.
// Test seams the backend must offer (SEAMS.md): TIDE_NOTIFY_FILE (exists), TIDE_REMINDER_TICK_MS (exists),
// TIDE_TEST_CLOCK_OFFSET_MS (S-4, new): shifts the backend's own Date.now().
import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { instancePrefix } from "../../src/network/discovery.ts";
import { RealSidecar } from "../real_sidecar.ts";

export const TZ_REAL = "Europe/Berlin";
const clockOff = new Map<RealSidecar, number>();

export function mkDevice(name: string, bundle: string, all: RealSidecar[]): RealSidecar {
  const s = new RealSidecar(name, bundle, 0, { TZ: TZ_REAL, TIDE_REMINDER_TICK_MS: "300" });
  s.extraEnv.TIDE_NOTIFY_FILE = join(s.dir, "notify.txt");
  all.push(s);
  s.start();
  return s;
}

/** Move this device's own clock so that its "now" equals targetMs (a restart; data is kept). */
export async function setClock(d: RealSidecar, targetMs: number): Promise<void> {
  const off = targetMs - Date.now();
  clockOff.set(d, off);
  await d.restart({ TIDE_TEST_CLOCK_OFFSET_MS: String(off) });
}
/**
 * Restart so that the device's own clock stands LEAD_MS before `momentMs` when the process starts. The offset is
 * computed before the restart, so the real start is later by the restart time D: the moment is still ahead of the
 * service start (hence ON TIME, Step A: MISSED only when fire time < max(service start, now - 30 s)) as long as
 * D < LEAD_MS, and the check timer (300 ms) is far inside the 30 s tolerance. A generous lead makes that
 * independent of machine load; the price is the wait of about LEAD_MS.
 */
export const LEAD_MS = 60_000;
export async function setClockBefore(d: RealSidecar, momentMs: number, leadMs = LEAD_MS): Promise<void> {
  await setClock(d, momentMs - leadMs);
}
export const nowOf = (d: RealSidecar): number => Date.now() + (clockOff.get(d) ?? 0);

/** Stop the process but keep its data folder (to edit the database offline, like a damaged/foreign history). */
export async function stopKeep(d: RealSidecar): Promise<void> {
  d.proc.stdin!.end();
  await Promise.race([d.exited, new Promise((r) => setTimeout(r, 5000))]);
  if (d.proc.exitCode === null) { d.proc.kill("SIGKILL"); await d.exited; }
}
export async function startAgain(d: RealSidecar): Promise<void> { d.start(); await d.ready(); }

export function openDb(d: RealSidecar, readonly = true): Database.Database {
  return new Database(join(d.dir, "tide.db"), { readonly });
}
export function q<T = any>(d: RealSidecar, sql: string, ...args: unknown[]): T[] {
  const db = openDb(d);
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
}

export function notifications(d: RealSidecar): Array<{ summary: string; body: string }> {
  const p = join(d.dir, "notify.txt");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => {
    const [summary, body] = l.split("\t");
    return { summary: summary ?? "", body: body ?? "" };
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(150); }
  if (!fn()) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
}

/** The dialer learns where the peer is (mDNS answer, stamped with the DIALER's own clock) and syncs. */
export async function syncOnce(dialer: RealSidecar, peer: RealSidecar): Promise<any> {
  await dialer.rpc("mdns_event", {
    kind: "added",
    instance_name: `${instancePrefix(peer.deviceId)}-abcd`,
    hosts: ["127.0.0.1"], port: peer.port, interface: "",
    observed_at: nowOf(dialer), ttl_ms: 120_000,
  });
  return dialer.rpc("sync_now", { device_id: peer.deviceId }, 60_000);
}
/** Both directions, twice: after this the two devices have exchanged everything. */
export async function settle(a: RealSidecar, b: RealSidecar): Promise<void> {
  await syncOnce(a, b); await syncOnce(b, a); await syncOnce(a, b); await syncOnce(b, a);
}

export const wholeDayInput = (title: string, y: number, mo: number, d: number) => ({
  title, description: "",
  startMs: new Date(y, mo - 1, d).getTime(), endMs: new Date(y, mo - 1, d + 1).getTime(), allDay: true,
});
