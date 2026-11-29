// A2 (design r3, test plan 5, 15, 16): identity binding, the high-water number file, power-cut safety.
// Real backend processes and real SQLite files. The key and database copies are real folder operations.
//
// Guards by design (pass on the old code too; they keep a documented limit or an existing rule pinned):
//   5d-variant (cloned key and database give no warning), 15b-garbled (a damaged high-water file never locks out),
//   15-allocator (the next number is above everything stored), 16-kill (a kill after a commit keeps the row).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSidecar, removeBuild, pairDevices, RealSidecar } from "./real_sidecar.ts";
import {
  mk, writeEvents, ownMax, changeIds, hasMarker, readMarker, status, tryBoth, tryDial, backupFolder, restoreDbOnly, dropFolders,
  waitFor, stopKeep, startAgain, q, openDb, EDIT_OFF_TEXT, T0, eventCount,
} from "./helpers/a2_real.ts";
import { openDatabase } from "../src/persistence/database.ts";
import { EventCore } from "../src/persistence/bridges/event_core.ts";

const TAG = "a2ident";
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
const T = 300_000;
const ev = (t: string) => ({ title: t, description: "", startMs: T0, endMs: T0 + 1_800_000, allDay: false });
const editMsg = async (d: RealSidecar): Promise<string> => {
  try { await d.rpc("create_event", { input: ev("probe-edit") }); return ""; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
const identityRow = (d: RealSidecar): { device_id: string } | undefined => q<{ device_id: string }>(d, "SELECT device_id FROM identity")[0];

/** A new, not yet started device whose folder is filled by the caller (a copy on "another machine"). */
function bare(name: string): RealSidecar {
  const s = new RealSidecar(name, bundle, 0, {});
  all.push(s);
  return s;
}
function copyDb(from: RealSidecar, to: RealSidecar, withKey: boolean): void {
  mkdirSync(to.dir, { recursive: true });
  for (const f of ["tide.db", "tide.db-wal", "tide.db-shm"]) if (existsSync(join(from.dir, f))) cpSync(join(from.dir, f), join(to.dir, f));
  if (withKey) cpSync(join(from.dir, "device_identity.key"), join(to.dir, "device_identity.key"));
}

describe("5: the database belongs to one identity", () => {
  test("5a: a database copied to another machine without its key is refused loudly: no sync, read-only, Start fresh works, history returns after pairing", async () => {
    const x = dev("Alpha"), b = dev("Bravo");
    for (const d of [x, b]) await d.ready();
    await pairDevices(x, b);
    await writeEvents(x, 6);
    await tryBoth(x, b);
    await stopKeep(x);
    const y = bare("Yclone");
    copyDb(x, y, false);
    await startAgain(x);
    y.start();
    await y.ready();
    expect(y.deviceId, "the copy got a new key of its own").not.toBe(x.deviceId);
    const s = await status(y);
    expect(s.identity_mismatch, "status says the data belongs to a different identity").not.toBeNull();
    expect((await tryDial(y, b)).ok, "no sync is started").toBe(false);
    expect(await editMsg(y), "the calendar is read-only").toContain(EDIT_OFF_TEXT);
    expect(eventCount(y), "nothing was changed").toBe(eventCount(x));
    const oldRows = ownMax(y, x.deviceId);
    expect(oldRows, "the old rows are still there").toBeGreaterThan(0);

    await y.rpc("start_fresh", { confirmed: true }, 120_000);
    await y.exited;
    await startAgain(y);
    expect(q(y, "SELECT COUNT(*) AS n FROM changes")[0].n, "the fresh copy starts empty").toBe(0);
    await pairDevices(y, b);
    for (let i = 0; i < 6 && changeIds(y).length < changeIds(b).length; i++) await tryBoth(y, b);
    expect(changeIds(y), "the history arrives from B").toEqual(changeIds(b));
  }, T);

  test("5b: single device, key file gone, nobody paired: a new key is made, the calendar is kept, editing stays on", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 4);
    const oldId = a.deviceId;
    const events = eventCount(a);
    await stopKeep(a);
    rmSync(join(a.dir, "device_identity.key"));
    await startAgain(a);
    expect(a.deviceId, "a new identity").not.toBe(oldId);
    expect(identityRow(a)?.device_id, "the identity record now names the new identity").toBe(a.deviceId);
    expect(eventCount(a), "the calendar was kept").toBe(events);
    expect(await editMsg(a), "editing stays on").toBe("");
    expect((await status(a)).identity_mismatch, "no lock-out").toBeNull();
    expect(a.proc.exitCode, "still running").toBeNull();
  }, T);

  test("5c: key file gone while a device is paired: sync refused, read-only, mismatch shown, Start fresh offered", async () => {
    const a = dev("Alpha"), b = dev("Bravo");
    for (const d of [a, b]) await d.ready();
    await pairDevices(a, b);
    await writeEvents(a, 3);
    await tryBoth(a, b);
    const oldId = a.deviceId;
    await stopKeep(a);
    rmSync(join(a.dir, "device_identity.key"));
    await startAgain(a);
    expect(a.deviceId).not.toBe(oldId);
    expect((await status(a)).identity_mismatch, "mismatch shown").not.toBeNull();
    expect(await editMsg(a), "read-only").toContain(EDIT_OFF_TEXT);
    expect(identityRow(a)?.device_id, "the identity record is NOT silently re-bound").toBe(oldId);
    await a.rpc("start_fresh", { confirmed: true }, 120_000);
    const { code } = await a.exited;
    expect(code, "Start fresh is accepted in this state").not.toBe(0);
  }, T);

  test("5d (guard, documented limit): the key AND the database cloned to a second machine, both running: nothing is noticed", async () => {
    const x = dev("Alpha"), b = dev("Bravo");
    for (const d of [x, b]) await d.ready();
    await pairDevices(x, b);
    await writeEvents(x, 3);
    await tryBoth(x, b);
    await stopKeep(x);
    const z = bare("Zclone");
    copyDb(x, z, true);
    await startAgain(x);
    z.start();
    await z.ready();
    expect(z.deviceId).toBe(x.deviceId);
    await tryBoth(x, b);
    await tryBoth(z, b);
    expect(hasMarker(x) || hasMarker(z), "no warning on either copy").toBe(false);
    expect((await status(z)).identity_mismatch, "no mismatch either").toBeNull();
  }, T);
});

describe("15: the high-water number file and the identity record", () => {
  test("15a: an existing installation with an empty identity record is bound at first start, without a warning", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 3);
    await stopKeep(a);
    const db = openDb(a, false);
    db.prepare("DELETE FROM identity").run();
    db.close();
    rmSync(join(a.dir, "sent_mark"), { force: true });
    await startAgain(a);
    expect(identityRow(a)?.device_id, "bound to the key that is loaded").toBe(a.deviceId);
    expect(hasMarker(a), "no warning").toBe(false);
    expect(await editMsg(a), "editing on").toBe("");
  }, T);

  for (const [label, content] of [["empty", ""], ["garbage", "not a number"], ["cut off", "12"], ["negative", "-5"]] as const) {
    test(`15b (guard): a ${label} high-water file counts as absent: the device starts, no warning, editing on`, async () => {
      const a = dev("Alpha");
      await a.ready();
      await writeEvents(a, 20);
      await stopKeep(a);
      writeFileSync(join(a.dir, "sent_mark"), content);
      await startAgain(a);
      expect(hasMarker(a), "no warning").toBe(false);
      expect((await status(a)).restore_warning).toBeNull();
      expect(await editMsg(a), "editing on").toBe("");
    }, T);
  }

  test("15b: after a local change the high-water file holds the highest own number", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 3);
    const mark = join(a.dir, "sent_mark");
    await waitFor(() => existsSync(mark), 10_000, "the high-water file");
    expect(readFileSync(mark, "utf8").trim(), "plain decimal text of the highest own number").toBe(String(ownMax(a)));
  }, T);

  test("15c: a database-only restore (key and high-water file kept) warns at start with no peer needed, without a device name; only Start fresh clears it", async () => {
    const a = dev("Alpha"), b = dev("Bravo");
    for (const d of [a, b]) await d.ready();
    await pairDevices(a, b);
    await writeEvents(a, 10);
    await tryBoth(a, b);
    const bak = await backupFolder(a, kept);
    await writeEvents(a, 5, "Lost");
    await restoreDbOnly(a, bak);
    await waitFor(() => hasMarker(a), 20_000, "the start-up warning");
    const m = readMarker(a);
    expect(m.peerId, "no reporting device").toBeNull();
    expect(m.source).toBe("startup");
    const w = (await status(a)).restore_warning;
    expect(w, "the window shows the warning").not.toBeNull();
    expect(JSON.stringify(w), "and it names no device").not.toContain(b.name);
    expect(await editMsg(a), "editing is off").toContain(EDIT_OFF_TEXT);
    expect((await tryDial(a, b)).ok, "sync is paused").toBe(false);
    await stopKeep(a);
    await startAgain(a);
    expect(hasMarker(a), "the warning survives a restart").toBe(true);
    await a.rpc("start_fresh", { confirmed: true }, 120_000);
    await a.exited;
    await startAgain(a);
    expect(hasMarker(a), "only Start fresh cleared it").toBe(false);
  }, T);

  test("15-allocator (guard): after the device's stored knowledge of itself ran ahead, the next own number is above it", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 3);
    await stopKeep(a);
    const db = openDb(a, false);
    db.prepare("UPDATE device_clock SET max_seq = 500 WHERE peer_device_id = ?").run(a.deviceId);
    db.close();
    await startAgain(a);
    await writeEvents(a, 1);
    expect(ownMax(a), "never reuses a number the device already advertised").toBe(501);
  }, T);
});

describe("16: power cut safety", () => {
  test("16: every connection opened through the database layer runs with full synchronous writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-a2sync-"));
    try {
      const db = openDatabase({ path: join(dir, "x.db") });
      expect(db.pragma("synchronous", { simple: true }), "FULL = 2").toBe(2);
      expect(db.pragma("journal_mode", { simple: true }), "still WAL").toBe("wal");
      db.close();
      const core = new EventCore(join(dir, "y.db"), "dev-a2");
      expect(core.db.pragma("synchronous", { simple: true }), "the calendar's own connection too").toBe(2);
      core.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("16-kill (guard): a change committed before a kill -9 is still there at the next start", async () => {
    const a = dev("Alpha");
    await a.ready();
    await writeEvents(a, 3);
    const n = ownMax(a);
    a.proc.kill("SIGKILL");
    await a.exited;
    await startAgain(a);
    expect(ownMax(a), "nothing committed was lost").toBe(n);
  }, T);
});
