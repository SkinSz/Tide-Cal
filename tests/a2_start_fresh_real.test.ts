// A2 (design r3, test plan 6, 7, 8b, 17, 18, 19, 23b): "Start fresh" on REAL instances.
// The supervisor's part (restart after the dedicated exit code) is played by the test: it waits for the process to
// exit and starts it again on the same folder, exactly what the shell does. Real Noise TCP, real SQLite, real
// processes. Nothing is stood in.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import {
  mk, writeEvents, ownMax, changeIds, allRows, rowsOf, hasMarker, status, tryBoth, tryDial, backupFolder, restoreFolder, dropFolders,
  makeClaim, waitFor, stopKeep, startAgain, savedFolders, q, sleep,
} from "./helpers/a2_real.ts";
import { notifications } from "./helpers/stepb_real.ts";

const TAG = "a2fresh";
let bundle = "";
const all: RealSidecar[] = [];
const kept: string[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders(kept);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 600_000;
const sha = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");

/** Click "Start fresh" (the request), then play the supervisor: wait for the exit and start again. */
async function startFresh(a: RealSidecar): Promise<{ oldId: string; exitCode: number | null; reply: any }> {
  const oldId = a.deviceId;
  const reply = await a.rpc("start_fresh", { confirmed: true }, 120_000);
  const { code } = await a.exited;
  await startAgain(a);
  expect(a.deviceId, "a new identity").not.toBe(oldId);
  return { oldId, exitCode: code, reply };
}
/** Sync until the two hold the same set of changes (bounded). */
async function converge(x: RealSidecar, y: RealSidecar): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await tryBoth(x, y);
    if (JSON.stringify(changeIds(x)) === JSON.stringify(changeIds(y))) return;
  }
}

describe("6: restore, warning, Start fresh, full re-sync of a large calendar", () => {
  test("6: after Start fresh and re-pairing, the device holds exactly its peer's set; the old identity's rows stay under the old id; the saved folder is intact", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    for (const d of [a, b, c]) await d.ready();
    await pairDevices(a, b);
    await pairDevices(a, c);
    await pairDevices(b, c);
    const PER = 2000; // 6,000 changes across the three devices
    for (const d of [a, b, c]) await writeEvents(d, PER, d.name);
    await converge(a, b); await converge(b, c); await converge(a, c); await converge(a, b);
    expect(changeIds(a).length, "setup: 6,000 changes everywhere").toBeGreaterThanOrEqual(3 * PER);
    const bak = await backupFolder(a, kept);
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, b);
    await restoreFolder(a, bak);
    await tryDial(a, b);
    await waitFor(() => hasMarker(a), 30_000, "the restore warning on A");

    const oldId = a.deviceId;
    const oldKey = readFileSync(join(a.dir, "device_identity.key"));
    const oldRows = ownMax(a);
    const t0 = Date.now();
    await startFresh(a);
    console.log(`[a2] Start fresh + restart took ${Date.now() - t0} ms (synchronous=FULL, 6,000 changes)`);
    const saved = savedFolders(a);
    expect(saved, "exactly one saved folder named previous-<date>-<time>").toHaveLength(1);
    const savedDir = join(a.dir, saved[0]!);
    expect(readFileSync(join(savedDir, "device_identity.key")).equals(oldKey), "the old key is kept in the saved folder").toBe(true);
    const sdb = new Database(join(savedDir, "tide.db"), { readonly: true });
    expect((sdb.prepare("SELECT COALESCE(MAX(local_seq),0) AS m FROM changes WHERE device_id = ?").get(oldId) as { m: number }).m, "old calendar intact in the saved copy").toBe(oldRows);
    sdb.close();
    expect(hasMarker(a), "the warning is gone with the old data").toBe(false);
    expect(q(a, "SELECT COUNT(*) AS n FROM changes")[0].n, "the new calendar starts empty").toBe(0);

    await pairDevices(a, b);
    await converge(a, b);
    expect(changeIds(a), "A holds exactly B's set").toEqual(changeIds(b));
    expect(allRows(a), "row for row equal").toBe(allRows(b));
    expect(ownMax(a, a.deviceId), "nothing under the new id").toBe(0);
    expect(ownMax(a, oldId), "the old identity's rows are attributed to the old id").toBeGreaterThanOrEqual(PER);
    expect(sha(join(savedDir, "device_identity.key")), "saved key unchanged by the re-sync").toBe(createHash("sha256").update(oldKey).digest("hex"));
  }, T);
});

describe("7: the identity switch survives trouble", () => {
  test("7a: the request is answered only once the switch is journalled; nothing is moved before the restart", async () => {
    const a = dev("Alpha"), b = dev("Bravo");
    for (const d of [a, b]) await d.ready();
    await pairDevices(a, b);
    await writeEvents(a, 3);
    await tryBoth(a, b);
    const dbBefore = existsSync(join(a.dir, "tide.db"));
    const reply = await a.rpc("start_fresh", { confirmed: true }, 120_000);
    expect(reply).toMatchObject({ ok: true, restarting: true });
    expect(existsSync(join(a.dir, "fresh_start.intent")), "the journal is on disk when the reply arrives").toBe(true);
    expect(dbBefore).toBe(true);
    const { code } = await a.exited;
    expect(code, "the process leaves with a dedicated, non-zero exit code").not.toBe(0);
    expect(code).not.toBeNull();
    await startAgain(a);
    expect(existsSync(join(a.dir, "fresh_start.intent")), "the journal is removed last").toBe(false);
    expect(savedFolders(a)).toHaveLength(1);
  }, T);

  test("7b: a damaged journal stops the start loudly with a plain message, nothing is moved, the exit is non-zero", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 2);
    await stopKeep(a);
    const keyBefore = sha(join(a.dir, "device_identity.key"));
    const dbBefore = sha(join(a.dir, "tide.db"));
    writeFileSync(join(a.dir, "fresh_start.intent"), "{ this is not a journal");
    a.start();
    const code = await Promise.race([a.exited.then((x) => x.code), sleep(20_000).then(() => "still running" as const)]);
    expect(code, "the start is refused: the process ends instead of running on").not.toBe("still running");
    expect(code, "non-zero exit").not.toBe(0);
    expect(a.stderr.join("\n"), "the plain message").toContain("identity switch journal does not match this installation");
    expect(sha(join(a.dir, "device_identity.key")), "key not moved").toBe(keyBefore);
    expect(sha(join(a.dir, "tide.db")), "database not moved").toBe(dbBefore);
    expect(savedFolders(a), "no saved folder was made").toHaveLength(0);
  }, T);

  test("7c: a leftover temporary journal file is cleaned up at start and changes nothing else", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 2);
    const id = a.deviceId;
    await stopKeep(a);
    writeFileSync(join(a.dir, "fresh_start.intent.tmp"), "half written");
    await startAgain(a);
    expect(existsSync(join(a.dir, "fresh_start.intent.tmp")), "orphan removed").toBe(false);
    expect(a.deviceId, "same identity").toBe(id);
    expect(savedFolders(a)).toHaveLength(0);
  }, T);
});

describe("8b, 23b: Start fresh after a lying peer; a later restore is noticed again", () => {
  test("8b: B lied, A unpaired B and started fresh: everything returns from C; the old data is in the saved folder", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    for (const d of [a, b, c]) await d.ready();
    await pairDevices(a, b);
    await pairDevices(a, c);
    await writeEvents(a, 6);
    await writeEvents(c, 4, "FromC");
    await tryBoth(a, b); await tryBoth(a, c);
    await makeClaim(b, a.deviceId, 999);
    await tryDial(a, b);
    await waitFor(() => hasMarker(a), 20_000, "A paused by B's claim");
    await a.rpc("unpair_device", { device_id: b.deviceId, confirm: true });
    expect(hasMarker(a), "unpairing did not clear it").toBe(true);
    const oldId = a.deviceId;
    await startFresh(a);
    expect(savedFolders(a)).toHaveLength(1);
    await pairDevices(a, c);
    await converge(a, c);
    expect(changeIds(a), "A holds C's whole set again").toEqual(changeIds(c));
    expect(ownMax(a, oldId), "A's old changes came back from C").toBeGreaterThanOrEqual(6);
  }, T);

  test("23b: after Start fresh a new restore is detected again", async () => {
    const a = dev("Alpha"), c = dev("Charlie");
    for (const d of [a, c]) await d.ready();
    await pairDevices(a, c);
    await writeEvents(a, 4);
    await tryBoth(a, c);
    await startFresh(a);
    await pairDevices(a, c);
    await converge(a, c);
    await writeEvents(a, 5, "Second");
    await converge(a, c);
    const bak = await backupFolder(a, kept);
    await writeEvents(a, 5, "Lost");
    await converge(a, c);
    await restoreFolder(a, bak);
    await tryDial(a, c);
    await waitFor(() => hasMarker(a), 30_000, "a second restore warning");
    expect((await status(a)).restore_warning).not.toBeNull();
  }, T);
});

describe("17, 18: what is reset and what comes back", () => {
  test("17: local bookkeeping starts empty after Start fresh; a reminder whose moment has passed stays silent when the history returns", async () => {
    const a = dev("Alpha"), b = dev("Bravo");
    for (const d of [a, b]) await d.ready();
    await pairDevices(a, b);
    await b.rpc("set_peer_nickname", { device_id: a.deviceId, nickname: "My laptop" });
    const past = Date.now() - 3 * 3_600_000;
    const ev = await b.rpc("create_event", { input: { title: "Past", description: "", startMs: past, endMs: past + 1_800_000, allDay: false } });
    await b.rpc("set_reminder", { event_id: ev.id, minutes_before: 10, enabled: true });
    await tryBoth(a, b);
    expect(q(a, "SELECT COUNT(*) AS n FROM peer_last_sync")[0].n, "control: a sync record exists before").toBeGreaterThan(0);
    await a.rpc("set_peer_nickname", { device_id: b.deviceId, nickname: "Phone" });
    await startFresh(a);
    for (const t of ["peers", "peer_last_sync", "delivered_reminders", "reminder_first_seen", "quarantine", "hard_blocks", "conflicts", "changes", "events"]) {
      expect(q(a, `SELECT COUNT(*) AS n FROM ${t}`)[0].n, `${t} is empty after Start fresh`).toBe(0);
    }
    await pairDevices(a, b);
    await converge(a, b);
    expect(q(a, "SELECT COUNT(*) AS n FROM events WHERE title = 'Past'")[0].n, "the appointment came back").toBe(1);
    await sleep(2500);
    expect(notifications(a), "no reminder fires for a moment that has passed").toHaveLength(0);
  }, T);

  test("18: open conflicts are found again on the fresh device from the history that comes back", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    for (const d of [a, b, c]) await d.ready();
    await pairDevices(a, b);
    await pairDevices(a, c);
    await pairDevices(b, c);
    const [k] = await writeEvents(b, 1, "Clash");
    await converge(b, c); await converge(a, b); await converge(a, c);
    const edit = (t: string) => ({ title: t, description: "", startMs: Date.UTC(2027, 3, 1, 9), endMs: Date.UTC(2027, 3, 1, 10), allDay: false });
    await b.rpc("update_event", { id: k, input: edit("B-version") });
    await c.rpc("update_event", { id: k, input: edit("C-version") });
    await converge(b, c);
    const onB = await b.rpc("list_conflicts");
    expect(onB.total_unresolved, "control: B has an open conflict").toBeGreaterThanOrEqual(1);
    await converge(a, b); await converge(a, c);
    await startFresh(a);
    await pairDevices(a, b);
    await converge(a, b);
    await converge(a, c).catch(() => undefined);
    const onA = await a.rpc("list_conflicts");
    const shape = (r: any): string[] => (r.conflicts as Array<{ entity_id: string; status?: string }>).map((x) => `${x.entity_id}|${x.status ?? ""}`).sort();
    expect(onA.total_unresolved).toBe(onB.total_unresolved);
    expect(shape(onA), "same conflicts, same status as on B").toEqual(shape(onB));
  }, T);
});

describe("19: Start fresh needs another device (healthy state)", () => {
  test("19: with no paired device the request is refused and nothing changes", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 2);
    const id = a.deviceId;
    let msg = "";
    try { await a.rpc("start_fresh", { confirmed: true }); } catch (e) { msg = e instanceof Error ? e.message : String(e); }
    expect(msg, "refused with a plain message").not.toBe("");
    expect(msg, "the backend knows the op and refuses it on purpose").not.toMatch(/unknown op/);
    expect(a.proc.exitCode, "the process keeps running").toBeNull();
    expect((await a.rpc("device_info")).device_id, "same identity").toBe(id);
    expect(existsSync(join(a.dir, "fresh_start.intent")), "no journal written").toBe(false);
    expect(readdirSync(a.dir).filter((n) => n.startsWith("previous-"))).toHaveLength(0);
  }, T);
});
