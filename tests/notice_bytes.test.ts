// Batch B review r1, MINOR 1: a "waiting on a change" notice row is counted (DC-07 G.4) exactly as the v15 recount counts it.
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { openDatabase, recordWaitingNotice } from "../src/persistence/database.ts";
import { RECOUNT_PRODUCER_BYTES_SQL } from "../src/persistence/schema.ts";
import type { ChangeRecord } from "../src/sync/change_record.ts";

const ORIGIN = "d-9e5d74fae10d84e111dba9bd0930c1a07b9aba428de02f91d0d2709704582989";
const MISSING = "d-5e783d6a00f1dac01f7459004153e24c5179d6185325d1d2b0457b11164aa588";
let dir: string, db: Database;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tide-notice-")); db = openDatabase({ path: join(dir, "tide.db") }); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const totals = (): Record<string, number> =>
  Object.fromEntries((db.prepare("SELECT origin, bytes FROM producer_bytes ORDER BY origin").all() as Array<{ origin: string; bytes: number }>).map((r) => [r.origin, r.bytes]));

test("notice rows are counted to their origin and a recount gives the same totals", () => {
  const record = {
    change_id: `${ORIGIN}:7`, device_id: ORIGIN, local_seq: 7, entity_id: "e", entity_type: "event", field_path: "title",
    operation: "set", payload: { value: "x".repeat(500) }, hlc_timestamp: 1, causality_clock: { [ORIGIN]: 7, [MISSING]: 3 }, schema_version: 1,
  } as unknown as ChangeRecord;
  recordWaitingNotice(db, record, MISSING);
  const live = totals();
  expect(live[ORIGIN] ?? 0).toBeGreaterThan(500);
  db.exec(RECOUNT_PRODUCER_BYTES_SQL);
  expect(totals()).toEqual(live);
});
