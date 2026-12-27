// Shared rig for the A2 (restore warning + Start fresh) tests. Not a test file.
// Every device is a REAL backend process over real Noise TCP and real SQLite (tests/real_sidecar.ts).
//
// Assumed file names (design A2 r3, sections 2.3, 2.4, 2.7), all inside TIDE_DATA_DIR (= the device folder):
//   restore_warning.json   the local warning marker
//   fresh_start.intent     the identity-switch journal
//   sent_mark              the high-water number file
//   device_identity.key    the key
//   previous-<date>-<time> the saved folder made by Start fresh
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealSidecar, seed } from "../real_sidecar.ts";
import { mkDevice, openDb, q, sleep, startAgain, stopKeep, waitFor } from "./stepb_real.ts";

export { openDb, q, sleep, startAgain, stopKeep, waitFor };

export const T0 = Date.UTC(2027, 2, 1, 9);
export const EDIT_OFF_TEXT = "Editing is off until you Start fresh.";

export function mk(name: string, bundle: string, all: RealSidecar[], env: NodeJS.ProcessEnv = {}): RealSidecar {
  const d = mkDevice(name, bundle, all);
  Object.assign(d.extraEnv, env);
  return d;
}

/**
 * ready() and then give the device its saved own name BEFORE any pairing (what the shell does at every start: the
 * backend holds the name in memory only, config.toml owns it, DC-28 P9). Pairing sends this saved name (DC-28 P3),
 * never an argument of pairing_offer/accept, so a device without it is announced as "Device <short id>".
 */
export async function readyNamed(d: RealSidecar, name: string = d.name): Promise<void> {
  await d.ready();
  await d.rpc("set_device_name", { name });
}
/** readyNamed for several devices (each takes its own RealSidecar name). */
export async function readyAllNamed(ds: RealSidecar[]): Promise<void> {
  for (const d of ds) await readyNamed(d);
}

let evCounter = 0;
/** n events through the real create_event RPC, each distinct. Returns the ids. */
export async function writeEvents(d: RealSidecar, n: number, title = "Ev"): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = evCounter++;
    const r = await d.rpc("create_event", {
      input: { title: `${title}${k}`, description: "", startMs: T0 + k * 3_600_000, endMs: T0 + k * 3_600_000 + 1_800_000, allDay: false },
    });
    ids.push(r.id as string);
  }
  return ids;
}

export const ownMax = (d: RealSidecar, id: string = d.deviceId): number =>
  q<{ m: number }>(d, "SELECT COALESCE(MAX(local_seq),0) AS m FROM changes WHERE device_id = ?", id)[0]!.m;
export const changeIds = (d: RealSidecar): string[] =>
  q<{ change_id: string }>(d, "SELECT change_id FROM changes ORDER BY change_id").map((r) => r.change_id);
/** Whole change rows of one producer, as one string (detects any content difference). */
export const rowsOf = (d: RealSidecar, producer: string, from = 1, to = 1e12): string =>
  JSON.stringify(q(d, "SELECT * FROM changes WHERE device_id = ? AND local_seq BETWEEN ? AND ? ORDER BY local_seq", producer, from, to));
export const allRows = (d: RealSidecar): string => JSON.stringify(q(d, "SELECT * FROM changes ORDER BY change_id"));
export const eventCount = (d: RealSidecar): number => q<{ n: number }>(d, "SELECT COUNT(*) AS n FROM events")[0]!.n;

export const markerPath = (d: RealSidecar): string => join(d.dir, "restore_warning.json");
export const hasMarker = (d: RealSidecar): boolean => existsSync(markerPath(d));
export const readMarker = (d: RealSidecar): any => JSON.parse(readFileSync(markerPath(d), "utf8"));
export const savedFolders = (d: RealSidecar): string[] => readdirSync(d.dir).filter((n) => /^previous-/.test(n));

/** device_info carries the status the window shows (assumed carrier of `restore_warning` / `identity_mismatch`). */
export async function status(d: RealSidecar): Promise<{ restore_warning: any; identity_mismatch: any; [k: string]: any }> {
  const info = await d.rpc("device_info");
  return { ...info, restore_warning: info.restore_warning ?? null, identity_mismatch: info.identity_mismatch ?? null };
}

/** One dial in the direction dialer -> peer; a refusal or failure is returned, never thrown. */
export async function tryDial(dialer: RealSidecar, peer: RealSidecar): Promise<{ ok: boolean; error?: string; result?: any }> {
  try {
    await seed(dialer, peer);
    const result = await dialer.rpc("sync_now", { device_id: peer.deviceId }, 60_000);
    return { ok: true, result };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
/** Both directions, twice, failures ignored. */
export async function tryBoth(a: RealSidecar, b: RealSidecar): Promise<void> {
  await tryDial(a, b);
  await tryDial(b, a);
  await tryDial(a, b);
  await tryDial(b, a);
}

/** Folder copies live under os.tmpdir() (the suite's temp guard removes them); callers also remove them. */
export async function backupFolder(d: RealSidecar, kept: string[]): Promise<string> {
  await stopKeep(d);
  const bak = mkdtempSync(join(tmpdir(), `tide-a2bak-${d.name}-`));
  kept.push(bak);
  cpSync(d.dir, bak, { recursive: true });
  forgetPeerAddresses(d); // after the copy: the backup keeps the addresses, as a real backup would
  await startAgain(d);
  return bak;
}
/** Replace the device's whole data folder with an earlier copy, then start it again (a restore). */
export async function restoreFolder(d: RealSidecar, bak: string): Promise<void> {
  await stopKeep(d);
  for (const n of readdirSync(d.dir)) rmSync(join(d.dir, n), { recursive: true, force: true });
  cpSync(bak, d.dir, { recursive: true });
  forgetPeerAddresses(d);
  await startAgain(d);
}
/**
 * Make the next start a device that knows no peer address, so its start-up pass (DC-13 section 3.1, automatic, runs
 * before any settings arrive and is not debounced) dials nobody and the test's own Sync now is the first session.
 * Without this a slow run lets the start-up session carry changes written meanwhile to peers the test wants untouched.
 */
function forgetPeerAddresses(d: RealSidecar): void {
  const db = openDb(d, false);
  db.prepare("UPDATE peers SET last_endpoint_host = NULL, last_endpoint_port = NULL, last_endpoint_seen = NULL").run();
  db.close();
}
/** Replace only the database (and its WAL) with an earlier copy; key and the rest stay. */
export async function restoreDbOnly(d: RealSidecar, bak: string): Promise<void> {
  await stopKeep(d);
  for (const f of ["tide.db", "tide.db-wal", "tide.db-shm"]) rmSync(join(d.dir, f), { force: true });
  for (const f of ["tide.db", "tide.db-wal", "tide.db-shm"]) if (existsSync(join(bak, f))) cpSync(join(bak, f), join(d.dir, f));
  await startAgain(d);
}
export function dropFolders(kept: string[]): void {
  for (const k of kept.splice(0)) rmSync(k, { recursive: true, force: true });
}

/** Make a paired device lie: its stored knowledge of `about` says `claim` (a real instance, edited while stopped). */
export async function makeClaim(liar: RealSidecar, about: string, claim: number): Promise<void> {
  await stopKeep(liar);
  const db = openDb(liar, false);
  db.prepare("INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?) ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = excluded.max_seq").run(about, claim);
  const got = (db.prepare("SELECT max_seq AS m FROM device_clock WHERE peer_device_id = ?").get(about) as { m: number }).m;
  db.close();
  if (got !== claim) throw new Error(`setup: could not store the claim (${got} != ${claim})`);
  await startAgain(liar);
}

/** A counting TCP relay in front of `target`: how many connections were made through it. */
export async function countingRelay(target: () => number): Promise<{ port: number; count(): number; close(): void }> {
  let n = 0;
  const socks = new Set<Socket>();
  const srv: Server = createServer((down) => {
    n++;
    socks.add(down);
    const up = connect({ host: "127.0.0.1", port: target() });
    socks.add(up);
    down.pipe(up);
    up.pipe(down);
    const end = (): void => { down.destroy(); up.destroy(); };
    down.on("error", end); up.on("error", end); down.on("close", end); up.on("close", end);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as { port: number }).port,
    count: () => n,
    close: () => { for (const s of socks) s.destroy(); srv.close(); },
  };
}

/** Write a file into a device folder (used for the high-water file stand-ins). */
export const putFile = (d: RealSidecar, name: string, text: string): void => writeFileSync(join(d.dir, name), text);

/** Everything the user could see of a paired device on this device. */
export async function pairedView(d: RealSidecar, id: string): Promise<any> {
  const r = await d.rpc("list_paired_devices");
  return r.devices.find((x: any) => x.device_id === id);
}

/** Pair (all pairs) with real DC-05 pairing. */
export { pairDevices } from "../real_sidecar.ts";
export { sleep as pause };
