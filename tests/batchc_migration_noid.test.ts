// Batch C review r1 MINOR-1: the v16 migration must not guess who "self" is. Without a device id on a schema-15 database
// that holds revocation records, opening throws and the upgrade transaction rolls back (still schema 15, nothing dropped).
import { afterEach, describe, expect, test } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "../src/persistence/database.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "batchc_v15");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const snapshot = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return {
      version: (db.prepare("SELECT version FROM schema_version").get() as { version: number }).version,
      tables: db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'revocation%' ORDER BY name").all(),
      records: db.prepare("SELECT * FROM revocation_records ORDER BY 1,2,3").all(),
      peers: db.prepare("SELECT device_id, status FROM peers ORDER BY device_id").all(),
    };
  } finally { db.close(); }
};

describe("v16 migration without a device id", () => {
  test("refuses, stays at schema 15, record tables and peer statuses unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "batchc-noid-"));
    dirs.push(dir);
    cpSync(FIXTURE, dir, { recursive: true });
    const path = join(dir, "tide.db");
    const before = snapshot(path);
    expect(before.version).toBe(15);
    expect(before.records.length).toBeGreaterThan(0);

    expect(() => openDatabase({ path })).toThrow(/device id/i);

    expect(snapshot(path)).toEqual(before);
  });
});
