// Step A, L1 (DC-07 amendment C.1-C.3, TD-117, TD-080): schema version 12, local-only tables.
// Real database layer (openDatabase on a real SQLite file) and, for the user-visible requirement L1
// itself, two REAL backend processes (dist/<tag>/sidecar.mjs run by node) over real Noise TCP.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/persistence/database.ts";
import { SCHEMA_VERSION } from "../src/persistence/schema.ts";
import { buildSnapshot, applySnapshot } from "../src/sync/full_state.ts";
import { emptyKnowledge } from "../src/sync/knowledge_state.ts";
import { RealSidecar, buildSidecar, removeBuild, pairDevices, syncWith } from "./real_sidecar.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tide-relA-l1-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const tables = (db: Database.Database): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
const version = (db: Database.Database): number =>
  (db.prepare("SELECT version FROM schema_version").get() as { version: number }).version;
const cols = (db: Database.Database, t: string): string[] =>
  (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);

describe("L1 (schema): local-only tables, schema version 12", () => {
  test("L1: a fresh database is version 12 with delivered_reminders and peer_last_sync (columns per C.2/C.3)", () => {
    const db = openDatabase({ path: join(dir, "fresh.db") });
    expect(SCHEMA_VERSION).toBe(16); // batch C: direct-link unpair step
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(tables(db)).toContain("delivered_reminders");
    expect(tables(db)).toContain("peer_last_sync");
    expect(cols(db, "delivered_reminders").sort()).toEqual(["delivered_at_ms", "ends_at_ms", "event_id", "schedule_key"]);
    expect(cols(db, "peer_last_sync").sort()).toEqual(
      ["at_ms", "device_id", "message", "needed", "peer_state", "pull_state", "reason", "received"],
    );
    // CHECK constraints from C.3
    const ins = db.prepare("INSERT INTO peer_last_sync (device_id, at_ms, pull_state, peer_state) VALUES (?,?,?,?)");
    expect(() => ins.run("d-ok", 1, "complete", "complete")).not.toThrow();
    expect(() => ins.run("d-bad1", 1, "weird", "complete")).toThrow();
    expect(() => ins.run("d-bad2", 1, "failed", "weird")).toThrow();
    db.close();
  });

  test("L1: a version 11 database migrates to 12 and keeps its data", () => {
    const p = join(dir, "v11.db");
    let db = openDatabase({ path: p });
    db.prepare("INSERT INTO calendars (calendar_id,title,created_hlc,updated_hlc) VALUES ('c-1','Home',1,1)").run();
    db.exec("DROP TABLE IF EXISTS delivered_reminders; DROP TABLE IF EXISTS peer_last_sync;");
    db.prepare("UPDATE schema_version SET version = 11").run();
    db.close();

    db = openDatabase({ path: p });
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(tables(db)).toContain("delivered_reminders");
    expect(tables(db)).toContain("peer_last_sync");
    expect((db.prepare("SELECT title FROM calendars WHERE calendar_id='c-1'").get() as any).title).toBe("Home");
    db.close();
  });

  test("L1: the idempotent repair at the current-version branch recreates a missing local table", () => {
    const p = join(dir, "repair.db");
    let db = openDatabase({ path: p });
    db.exec("DROP TABLE delivered_reminders; DROP TABLE peer_last_sync;");
    db.close();
    db = openDatabase({ path: p }); // already at version 12
    expect(tables(db)).toContain("delivered_reminders");
    expect(tables(db)).toContain("peer_last_sync");
    db.close();
    db = openDatabase({ path: p }); // and a second open changes nothing
    expect(version(db)).toBe(SCHEMA_VERSION);
    db.close();
  });

  test("L1: local-only means never in a full-state copy and never in a change record", () => {
    const sender = openDatabase({ path: join(dir, "s.db") });
    sender.prepare("INSERT INTO delivered_reminders VALUES ('MKR-KEY|MKR-EVT|1','MKR-EVT',2,3)").run();
    sender.prepare("INSERT INTO peer_last_sync (device_id, at_ms, pull_state, peer_state) VALUES ('d-MKR',1,'complete','complete')").run();
    const snaps: any[] = [];
    buildSnapshot(sender, (s) => snaps.push(s));
    const wire = JSON.stringify(snaps);
    expect(wire).not.toContain("MKR-KEY");
    expect(wire).not.toContain("d-MKR");
    const receiver = openDatabase({ path: join(dir, "r.db") });
    for (const s of snaps) applySnapshot(receiver, s, emptyKnowledge());
    expect((receiver.prepare("SELECT COUNT(*) n FROM delivered_reminders").get() as any).n).toBe(0);
    expect((receiver.prepare("SELECT COUNT(*) n FROM peer_last_sync").get() as any).n).toBe(0);
    expect((sender.prepare("SELECT COUNT(*) n FROM changes WHERE payload LIKE '%MKR-KEY%' OR entity_id LIKE '%MKR%'").get() as any).n).toBe(0);
    sender.close();
    receiver.close();
  });
});

describe("L1 (user-visible, real processes): the last sync outcome survives an app restart", () => {
  const TAG = "reliability-a-l1";
  let scratchBundle: string;
  let a: RealSidecar;
  let b: RealSidecar;
  beforeAll(async () => {
    scratchBundle = buildSidecar(TAG);
    a = new RealSidecar("l1a", scratchBundle);
    b = new RealSidecar("l1b", scratchBundle);
    a.start(); b.start();
    await a.ready(); await b.ready();
  }, 180_000);
  afterAll(async () => {
    await a?.stop(); await b?.stop();
    removeBuild(TAG);
  });

  const line = async (s: RealSidecar, peerId: string): Promise<any> =>
    (await s.rpc("list_paired_devices", {})).devices.find((d: any) => d.device_id === peerId)?.last_sync;

  test("L1: after a restart the device line shows the last outcome with its original time; unpairing removes it", async () => {
    await pairDevices(a, b);
    await a.rpc("create_event", { input: { title: "x", description: "", startMs: Date.UTC(2031, 5, 1, 9), endMs: Date.UTC(2031, 5, 1, 10), allDay: false } });
    await syncWith(a, b);
    const before = await line(a, b.deviceId);
    expect(before, "precondition: a last outcome exists before the restart").toBeTruthy();
    expect(before.pull.state).toBe("complete");

    await a.restart({});
    const after = await line(a, b.deviceId);
    expect(after, "the outcome is still there after the restart").toBeTruthy();
    expect(after.at_ms, "with its original time").toBe(before.at_ms);
    expect(after.pull.state).toBe(before.pull.state);
    expect(after.pull.needed).toBe(before.pull.needed);
    expect(after.pull.received).toBe(before.pull.received);
    expect(after.peer).toBe(before.peer);

    // removed when the device is unpaired (DC-27)
    await a.rpc("unpair_device", { device_id: b.deviceId, confirm: true });
    const db = new Database(join(a.dir, "tide.db"), { readonly: true });
    const n = (db.prepare("SELECT COUNT(*) n FROM peer_last_sync WHERE device_id = ?").get(b.deviceId) as any).n;
    db.close();
    expect(n).toBe(0);
  }, 120_000);
});
