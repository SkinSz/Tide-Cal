// Batch B (arbiter ruling 3b): the lookups of the apply path are index-backed, so per-record cost does not grow with the
// size of `changes`; the idempotent repair at the current schema version recreates a missing index.
import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/persistence/database.ts";

const plan = (db: any, sql: string): string => db.prepare("EXPLAIN QUERY PLAN " + sql).all().map((r: any) => r.detail).join(" | ");
const SERIES = "SELECT entity_id FROM changes WHERE entity_type = 'series' AND field_path = 'recurrence_rule' AND json_extract(payload, '$.base_event_id') = 'x' LIMIT 1";
const SEP = "SELECT DISTINCT entity_id, field_path FROM changes WHERE entity_type = 'occurrence_override'";

test("series-of-base and separate-appointment lookups use indexes; a dropped index is recreated at the next open", () => {
  const dir = mkdtempSync(join(tmpdir(), "tide-idx-"));
  try {
    const path = join(dir, "t.db");
    let db: any = openDatabase({ path });
    expect(plan(db, SERIES)).toMatch(/USING INDEX idx_changes_series_base/);
    expect(plan(db, SEP)).toMatch(/USING COVERING INDEX idx_changes_type_entity/);
    expect(plan(db, SERIES) + plan(db, SEP)).not.toMatch(/SCAN/);
    db.exec("DROP INDEX idx_changes_series_base; DROP INDEX idx_changes_type_entity");
    db.close();
    db = openDatabase({ path });
    expect(plan(db, SERIES)).toMatch(/idx_changes_series_base/);
    expect(plan(db, SEP)).toMatch(/idx_changes_type_entity/);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
