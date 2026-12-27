// Batch B review r1, MAJOR 1: a deeply nested record must not depend on the device's stack and must not kill the session.
// Depth is decided by the non-recursive depth check BEFORE any size measurement (DC-01 3.5 b); an unmeasurable record
// counts as over the size limit (stub, charged, fed to the DC-16 ladder).
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { openDatabase } from "../src/persistence/database.ts";
import { PeerMisbehaviorTracker, DEFAULT_MISBEHAVIOR_CONFIG } from "../src/sync/misbehavior.ts";
import { createSyncEngine, type SyncMessage, type SyncTransport } from "../src/sync/sync_engine.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import { checkRecordLimits } from "../src/sync/record_limits.ts";
import type { ChangeRecord, VectorClock } from "../src/sync/change_record.ts";
import { runScripted } from "./session_helpers.ts";
import { seedEvent } from "./sync_seed_helpers.ts";

const T0 = Date.UTC(2026, 8, 1, 9, 0, 0);
const BAD = "d-9e5d74fae10d84e111dba9bd0930c1a07b9aba428de02f91d0d2709704582989";
const SELF = "d-5e783d6a00f1dac01f7459004153e24c5179d6185325d1d2b0457b11164aa588";
const DEPTH = 20_000;

const nestArr = (d: number): unknown => { let v: unknown = "x"; for (let i = 0; i < d; i++) v = [v]; return v; };
const nestObj = (d: number): unknown => { let v: unknown = "x"; for (let i = 0; i < d; i++) v = { a: v }; return v; };
const rec = (seq: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  change_id: `${BAD}:${seq}`, device_id: BAD, local_seq: seq, entity_id: "evt-deep", entity_type: "event", field_path: "title",
  operation: "set", payload: { value: `v${seq}` }, hlc_timestamp: T0 + seq, causality_clock: { [BAD]: seq }, schema_version: 1, ...over,
});

describe("checkRecordLimits: depth is decided without recursion, anywhere in the record", () => {
  test("deep payload, deep clock, deep unknown member, record that is a nested array: all refused, none throws", () => {
    for (const r of [rec(1, { payload: { value: nestArr(DEPTH) } }), rec(1, { causality_clock: nestObj(DEPTH) }),
      rec(1, { extra: nestArr(DEPTH) }), nestArr(DEPTH)]) {
      const v = checkRecordLimits(r);
      expect(v?.kind).toBe("field_too_long");
    }
  });
  test("payload depth up to LIMITS.nesting (8) stays accepted; 9 is refused", () => {
    expect(checkRecordLimits(rec(1, { payload: { value: nestObj(7) } }))).toBeNull(); // payload depth 8
    expect(checkRecordLimits(rec(1, { payload: { value: nestObj(8) } }))?.field).toBe("payload");
  });
});

describe("engine: a 20,000-deep record in a batch", () => {
  let dir: string, db: Database;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tide-deep-")); db = openDatabase({ path: join(dir, "tide.db") }); });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  for (const [name, deep] of [
    ["in payload", { payload: { value: nestArr(DEPTH) } }],
    ["in an unknown top-level member", { extra: nestArr(DEPTH) }],
  ] as const) {
    test(`${name}: session completes, good records applied, stub row stored, ladder fed`, async () => {
      seedEvent(db, "evt-deep");
      const tracker = new PeerMisbehaviorTracker(DEFAULT_MISBEHAVIOR_CONFIG);
      const inbox: SyncMessage[] = [
        { v: 1, type: "HELLO", device_clock: { [BAD]: 3 } as VectorClock, servable_upto: { [BAD]: 3 } as VectorClock },
        { v: 1, type: "CHANGES_BATCH", request_id: 1, changes: [rec(1), rec(2, deep), rec(3)] as unknown as ChangeRecord[] },
      ];
      const transport: SyncTransport = { async send() {}, receive: async () => inbox.shift() ?? null };
      const engine = createSyncEngine({ db, selfDeviceId: SELF, mutateEntity: makeEntityMutator(), misbehavior: tracker });
      const stats = await runScripted(engine, transport);
      expect(stats.receivedApplied).toBe(2);
      const rows = db.prepare("SELECT quarantine_reason, raw_record FROM quarantine").all() as Array<{ quarantine_reason: string; raw_record: string }>;
      expect(rows.length).toBe(1);
      expect(rows[0]!.quarantine_reason).toMatch(/record_too_large/);
      expect(JSON.parse(rows[0]!.raw_record).tide_stub).toBe("too_large");
      expect(rows[0]!.raw_record.length).toBeLessThan(1000);
      expect(tracker.getState(BAD).window_invalid).toBe(1);
    });
  }
});
