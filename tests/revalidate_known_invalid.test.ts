// Batch B (design B test 25 / arbiter ruling 6): rows that stay invalid are not re-run every session; rows set aside only
// because a prerequisite was set aside are (they hold a valid record and can become applicable).
import { expect, test } from "vitest";
import { DEPENDS_ON_QUARANTINED_REASON, openDatabase } from "../src/persistence/database.ts";
import { markStillInvalidQuarantine, revalidateQuarantine } from "../src/sync/sync_engine.ts";
import { evRec, fakeId } from "./helpers/batchb_real.ts";

test("still-invalid rows are skipped after the start-up pass; dependent rows are examined every pass", () => {
  const db = openDatabase({ path: ":memory:" }) as any;
  const o = fakeId("rv");
  const ins = db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to) VALUES (?,?,?,?,?,?,?)");
  for (let i = 1; i <= 3; i++) ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify(evRec(o, i, i, { title: "t".repeat(501) })), o, i, o);
  ins.run(DEPENDS_ON_QUARANTINED_REASON, 1, "", JSON.stringify(evRec(o, 4, 4)), o, 4, o);
  expect(markStillInvalidQuarantine(db)).toBe(3);
  const first = revalidateQuarantine(db);
  expect(first.stillInvalid).toBe(3);
  expect(first.examined, "only the dependent row is run").toBe(1);
  expect(revalidateQuarantine(db).examined, "the dependent row is run again in the next session").toBe(1);
});

// Second half of the rule: a row set aside only because a prerequisite was set aside is applied at the first session
// start after a creating record of its appointment is stored.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRemoteChangeDetailed, reconcileQuarantineResolutions, listQuarantine, loadKnowledgeFromDb, markSeqSkipped, quarantineRecord } from "../src/persistence/database.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import type { ChangeRecord } from "../src/sync/change_record.ts";

const P = fakeId("rvp"), T = fakeId("rvt"), S = fakeId("rvs");
const rec = (device: string, seq: number, over: Partial<ChangeRecord>): ChangeRecord =>
  ({ change_id: `${device}:${seq}`, device_id: device, local_seq: seq, entity_id: "evt-x", entity_type: "event", field_path: "title", operation: "set", payload: { value: `v${seq}` }, hlc_timestamp: 1000 + seq, causality_clock: { [device]: seq }, schema_version: 1, ...over }) as ChangeRecord;
const create = (device: string, seq: number): ChangeRecord =>
  rec(device, seq, { field_path: "event", payload: { value: { id: "evt-x", title: "created", description: "", startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, allDay: false } } });

test("a dependent row stays set aside while its target is missing, and is applied at the next session start once a creating record is stored", () => {
  const dir = mkdtempSync(join(tmpdir(), "tide-rv-"));
  try {
    const db = openDatabase({ path: join(dir, "t.db") }) as any;
    db.prepare("INSERT INTO calendars (calendar_id,title,color,created_hlc,updated_hlc) VALUES ('local','My Calendar',NULL,1,1)").run();
    // the creating record T:1 stays invalid for good (unknown operation); the edit P:1 cites it and is set aside as dependent
    quarantineRecord(db, { reason: "invalid_change_record:synthetic", senderDeviceId: T, rawRecord: { ...create(T, 1), operation: "bogus" } });
    markSeqSkipped(db, T, 1);
    const edit = rec(P, 1, { causality_clock: { [P]: 1, [T]: 1 } });
    expect(applyRemoteChangeDetailed(db, edit, loadKnowledgeFromDb(db), makeEntityMutator())).toBe("quarantined");
    expect(listQuarantine(db).some((r: any) => r.quarantine_reason === DEPENDS_ON_QUARANTINED_REASON)).toBe(true);

    markStillInvalidQuarantine(db);
    revalidateQuarantine(db, makeEntityMutator()); // session 1: target still missing
    expect(db.prepare("SELECT 1 FROM changes WHERE change_id = ?").get(`${P}:1`), "still set aside").toBeUndefined();

    // another device's creating record of the same appointment is stored
    expect(applyRemoteChangeDetailed(db, create(S, 1), loadKnowledgeFromDb(db), makeEntityMutator())).toBe("applied");
    revalidateQuarantine(db, makeEntityMutator()); // next session start (the engine then reconciles the resolved rows)
    reconcileQuarantineResolutions(db);
    expect(db.prepare("SELECT 1 FROM changes WHERE change_id = ?").get(`${P}:1`), "dependent row applied").toBeDefined();
    expect(listQuarantine(db).filter((r: any) => r.quarantine_reason === DEPENDS_ON_QUARANTINED_REASON && r.resolved_at_hlc === null), "no active dependent row left").toHaveLength(0);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
