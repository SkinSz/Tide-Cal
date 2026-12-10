// Batch C, design C r2 section 6 + review n3: schema 15 -> 16 migration of the owner's own data (R7).
// Real built sidecars open copies of frozen schema-15 databases (tests/fixtures/batchc_v15, batchc_v8: each holds a data folder with
// device_identity.key and tide.db; self = the identity in the folder). The migration is judged from the outside: peer rows,
// revoked_at, the dropped tables, the Removed devices list, and what the migrated device then does over real TCP.
//
// Fixture peers (self = d-f67c1d0c...):
//   M  trusted, a mate
//   W1 revoked, valid record signed by SELF (finite)           -> stays revoked, revoked_at = 1700000100000
//   W2 revoked, valid record signed by SELF (MAX_SAFE, retired)-> stays revoked, revoked_at = 1700000200000
//   W3 revoked, valid record signed by M only (gossip flip)    -> becomes trusted, revoked_at NULL
//   W4 revoked, no record                                      -> stays revoked, revoked_at = 0
//   W5 trusted, valid record signed by M naming it             -> stays trusted
//   W6 trusted, valid record signed by SELF naming it          -> becomes revoked, revoked_at = 1700000600000
//   W7 revoked, valid records by M (earlier) and SELF (later)  -> stays revoked, revoked_at = the SELF one 1700000700000
//   W8 revoked, INVALID self record + valid M record           -> only valid records count: becomes trusted
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { RealSidecar, REPO_ROOT, buildSidecar, removeBuild, pairDevices } from "./real_sidecar.ts";
import { q, openDb, stopKeep, startAgain } from "./helpers/stepb_real.ts";
import { tryBoth } from "./helpers/a2_real.ts";
import { SCHEMA_VERSION } from "../src/persistence/schema.ts";

const TAG = "batchcmig";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const T = 240_000;

const id = (c: string) => "d-" + c.repeat(64);
const M = id("a"), W = (n: number) => id(String(n));
const version = (d: RealSidecar): number => q<{ version: number }>(d, "SELECT version FROM schema_version")[0]!.version;
const peer = (d: RealSidecar, dev: string) => q<{ status: string; revoked_at: number | null }>(d, "SELECT status, revoked_at FROM peers WHERE device_id = ?", dev)[0];
const names = (d: RealSidecar): string[] => q<{ name: string }>(d, "SELECT name FROM sqlite_master WHERE name LIKE 'revocation%'").map((r) => r.name);

/** Start a real sidecar on a copy of a fixture folder (optionally edited while stopped). */
async function open(fixture: string, edit?: (db: Database.Database) => void): Promise<RealSidecar> {
  const d = new RealSidecar("mig", bundle, 0, { TZ: "Europe/Berlin" });
  all.push(d);
  cpSync(join(REPO_ROOT, "tests", "fixtures", fixture), d.dir, { recursive: true });
  if (edit) { const db = new Database(join(d.dir, "tide.db")); try { edit(db); } finally { db.close(); } }
  d.start();
  await d.ready();
  return d;
}

describe("R7: schema 15 -> 16", () => {
  test("a fixture is what it claims: schema 15, both tables, the identity is the self of the records", () => {
    const db = new Database(join(REPO_ROOT, "tests", "fixtures", "batchc_v15", "tide.db"), { readonly: true });
    try {
      expect((db.prepare("SELECT version FROM schema_version").get() as { version: number }).version).toBe(15);
      expect(db.prepare("SELECT COUNT(*) n FROM revocation_records").get()).toEqual({ n: 9 });
      expect(db.prepare("SELECT COUNT(*) n FROM peers").get()).toEqual({ n: 9 });
    } finally { db.close(); }
  });

  test("the version step is 16", () => { expect(SCHEMA_VERSION).toBe(16); });

  test("signer conversion, revoked_at backfill, tables dropped, Removed devices list", async () => {
    const d = await open("batchc_v15");
    expect(version(d)).toBe(16);
    expect(names(d), "both tables are gone").toEqual([]);
    expect(peer(d, W(1))).toEqual({ status: "revoked", revoked_at: 1700000100000 });
    expect(peer(d, W(2))).toEqual({ status: "revoked", revoked_at: 1700000200000 });
    expect(peer(d, W(3)), "gossip-flipped: the user never unpaired it here").toEqual({ status: "trusted", revoked_at: null });
    expect(peer(d, W(4)), "revoked with no record").toEqual({ status: "revoked", revoked_at: 0 });
    expect(peer(d, W(5)), "named only by another device's record").toEqual({ status: "trusted", revoked_at: null });
    expect(peer(d, W(6)), "named by a self-signed record").toEqual({ status: "revoked", revoked_at: 1700000600000 });
    expect(peer(d, W(7)), "self and other records: revoked, date of the self-signed one").toEqual({ status: "revoked", revoked_at: 1700000700000 });
    expect(peer(d, W(8)), "an invalid self record does not count").toEqual({ status: "trusted", revoked_at: null });
    expect(peer(d, M)).toEqual({ status: "trusted", revoked_at: null });

    const removed = (await d.rpc("list_removed_devices")).removed as Array<{ device_id: string; label: string; removed_at: number; told?: unknown }>;
    expect(removed.map((r) => r.device_id).sort()).toEqual([W(1), W(2), W(4), W(6), W(7)].sort());
    for (const r of removed) expect("told" in r, "no told list any more").toBe(false);
    expect(removed.find((r) => r.device_id === W(1))!.removed_at).toBe(1700000100000);
    const paired = (await d.rpc("list_paired_devices")).devices.map((x: any) => x.device_id);
    expect(paired).toEqual(expect.arrayContaining([M, W(3), W(5), W(8)]));
    for (const w of [W(1), W(2), W(4), W(6), W(7)]) expect(paired).not.toContain(w);
  }, T);

  test("opening again changes nothing (idempotent) and survives a restart", async () => {
    const d = await open("batchc_v15");
    const rows = () => JSON.stringify(q(d, "SELECT device_id, status, revoked_at FROM peers ORDER BY device_id"));
    const first = rows();
    await stopKeep(d); await startAgain(d);
    expect(rows()).toBe(first);
    expect(version(d)).toBe(16);
    expect(names(d)).toEqual([]);
  }, T);

  test("a pre-v9 database (stamp 8, no ACK table, no cutoff column) passes through the v16 step without recreating the tables", async () => {
    const d = await open("batchc_v8");
    expect(version(d)).toBe(16);
    expect(names(d), "the tables are not recreated by an old step").toEqual([]);
    expect(peer(d, W(1))).toEqual({ status: "revoked", revoked_at: 1700000100000 });
    expect(peer(d, M)).toEqual({ status: "trusted", revoked_at: null });
  }, T);

  test("a database with neither table at all and a pre-v9 stamp also opens (no step may need the tables)", async () => {
    const d = await open("batchc_v8", (db) => { db.exec("DROP TABLE revocation_records; UPDATE schema_version SET version = 8"); });
    expect(version(d)).toBe(16);
    expect(names(d)).toEqual([]);
    expect(peer(d, W(1)), "no record at all: stays revoked, date 0").toEqual({ status: "revoked", revoked_at: 0 });
  }, T);

  test("the version-16 repair branch: a database stamped 16 without the column and without the tables gets revoked_at (0 for revoked rows, NULL for trusted)", async () => {
    const d = await open("batchc_v15", (db) => {
      db.exec("DROP TABLE revocation_records; DROP TABLE revocation_acks; UPDATE schema_version SET version = 16");
    });
    expect(version(d)).toBe(16);
    expect(q(d, "SELECT 1 FROM pragma_table_info('peers') WHERE name = 'revoked_at'")).toHaveLength(1);
    // no records survive to convert by: the stored statuses stand, revoked rows get 0
    expect(peer(d, W(1))).toEqual({ status: "revoked", revoked_at: 0 });
    expect(peer(d, W(3))).toEqual({ status: "revoked", revoked_at: 0 });
    expect(peer(d, M)).toEqual({ status: "trusted", revoked_at: null });
  }, T);

  test("a fresh database is born at 16 with revoked_at and without the two tables", async () => {
    const d = new RealSidecar("fresh", bundle, 0, {});
    all.push(d); d.start(); await d.ready();
    expect(version(d)).toBe(16);
    expect(q(d, "SELECT 1 FROM pragma_table_info('peers') WHERE name = 'revoked_at'")).toHaveLength(1);
    expect(names(d)).toEqual([]);
    expect(existsSync(join(d.dir, "tide.db"))).toBe(true);
    expect(readdirSync(d.dir).length).toBeGreaterThan(0);
  }, T);
});

describe("R7e: after the migration a converted device really syncs again, and the formerly cut tail arrives (real instances)", () => {
  test("L's database in the old shape: W revoked only by a record signed by M. After the upgrade L trusts W, syncs with it directly, and W's tail arrives", async () => {
    const L = new RealSidecar("L", bundle, 0, { TZ: "Europe/Berlin" }), Mm = new RealSidecar("M", bundle, 0, { TZ: "Europe/Berlin" }), Wd = new RealSidecar("W", bundle, 0, { TZ: "Europe/Berlin" });
    all.push(L, Mm, Wd);
    for (const d of [L, Mm, Wd]) d.start();
    for (const d of [L, Mm, Wd]) await d.ready();
    await pairDevices(L, Mm); await pairDevices(Mm, Wd); await pairDevices(L, Wd);
    const mk = (d: RealSidecar, t: string, i: number) => d.rpc("create_event", { input: { title: t, description: "", startMs: Date.UTC(2027, 5, 1, 9 + i), endMs: Date.UTC(2027, 5, 1, 9 + i, 30), allDay: false } });
    await mk(Wd, "w-1", 0);
    await tryBoth(L, Wd); await tryBoth(L, Mm); await tryBoth(Mm, Wd);
    await mk(Wd, "w-tail-1", 1); await mk(Wd, "w-tail-2", 2);
    await tryBoth(Mm, Wd); // M has the tail; L does not
    const cut = q<{ n: number }>(L, "SELECT MAX(local_seq) n FROM changes WHERE device_id = ?", Wd.deviceId)[0]!.n;
    // Put L's database into the schema-15 shape: the record tables exist, W is revoked by a record signed by M (the old gossip flip).
    await stopKeep(L);
    const db = openDb(L, false);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS revocation_records (revoked_device_id TEXT NOT NULL, revoked_by_device_id TEXT NOT NULL, revoked_at_hlc INTEGER NOT NULL, reason TEXT, record_bytes BLOB NOT NULL, signature BLOB NOT NULL, verification_state TEXT NOT NULL, received_at_hlc INTEGER NOT NULL, revoked_after_seq INTEGER, PRIMARY KEY (revoked_device_id, revoked_by_device_id, revoked_at_hlc));
        CREATE TABLE IF NOT EXISTS revocation_acks (peer_device_id TEXT NOT NULL, revoked_device_id TEXT NOT NULL, revoked_by_device_id TEXT NOT NULL, revoked_at_hlc INTEGER NOT NULL, acked_at INTEGER NOT NULL, PRIMARY KEY (peer_device_id, revoked_device_id, revoked_by_device_id, revoked_at_hlc));
      `);
      db.prepare("INSERT INTO revocation_records VALUES (?,?,?,NULL,x'7b7d',x'00','valid',?,?)").run(Wd.deviceId, Mm.deviceId, 1700000000000, 1700000000001, cut);
      db.prepare("UPDATE peers SET status = 'revoked' WHERE device_id = ?").run(Wd.deviceId);
      if (q(L, "SELECT 1 FROM pragma_table_info('peers') WHERE name = 'revoked_at'").length > 0) db.exec("ALTER TABLE peers DROP COLUMN revoked_at");
      db.prepare("UPDATE schema_version SET version = 15").run();
    } finally { db.close(); }
    await startAgain(L);
    expect(version(L)).toBe(16);
    expect(peer(L, Wd.deviceId)).toEqual({ status: "trusted", revoked_at: null });
    await tryBoth(L, Wd); await tryBoth(L, Mm);
    const t = ((await L.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title);
    expect(t, "the tail that the old record cut off arrives").toEqual(expect.arrayContaining(["w-tail-1", "w-tail-2"]));
    expect(L.stderr.some((l) => /sync refused: DENY_REVOKED/.test(l)), "L never refuses W after the upgrade").toBe(false);
  }, T * 2);
});
