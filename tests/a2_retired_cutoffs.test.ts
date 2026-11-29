// A2 (design r3, test plan 14, combining rule of DC-05 Appendix A.2 as amended, DC-27 4.17 c).
// Level: the real SQLite revocation table read by the real `revokedCutoffs`. This only proves the RULE
// ("MAX_SAFE only if ALL valid records for the id are MAX_SAFE, else the highest finite one").
// The same rule on real instances over Noise TCP (the thief's 51..60 refused on every device) needs the
// request that answers the "same laptop?" question, which the design does not name: see the report (stopped).
import { afterAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { revokedCutoffs } from "../src/security/revocation_store.ts";

const dir = mkdtempSync(join(tmpdir(), "tide-a2cut-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MAX = Number.MAX_SAFE_INTEGER;
let n = 0;

type Rec = { by: string; after: number | null; state?: "valid" | "pending" | "invalid" };
/** Fresh database holding the given records for one revoked id, inserted in the given order. */
function cutoffFor(records: Rec[]): number | undefined {
  const core = new EventCore(join(dir, `c${n++}.db`), "a2-cut-test");
  try {
    const ins = core.db.prepare(
      `INSERT INTO revocation_records (revoked_device_id, revoked_by_device_id, revoked_at_hlc, reason, record_bytes, signature,
         verification_state, received_at_hlc, revoked_after_seq) VALUES ('dead', ?, ?, NULL, x'00', x'00', ?, ?, ?)`,
    );
    records.forEach((r, i) => ins.run(r.by, 1000 + i, r.state ?? "valid", 2000 + i, r.after));
    return revokedCutoffs(core.db as never).get("dead");
  } finally { core.db.close(); }
}

describe("14: combining rule for revocation cutoffs", () => {
  test("only retired-identity records (MAX_SAFE): nothing is clamped", () => {
    expect(cutoffFor([{ by: "p", after: MAX }])).toBe(MAX);
    expect(cutoffFor([{ by: "p", after: MAX }, { by: "q", after: MAX }])).toBe(MAX);
  });
  test("a finite 50 and a retired record: the 50 stays, whatever order the records arrived in", () => {
    expect(cutoffFor([{ by: "p", after: 50 }, { by: "q", after: MAX }])).toBe(50);
    expect(cutoffFor([{ by: "q", after: MAX }, { by: "p", after: 50 }])).toBe(50);
    expect(cutoffFor([{ by: "q", after: MAX }, { by: "p", after: 50 }, { by: "r", after: MAX }])).toBe(50);
  });
  test("two finite cutoffs: the higher one (as today)", () => {
    expect(cutoffFor([{ by: "p", after: 50 }, { by: "q", after: 60 }])).toBe(60);
    expect(cutoffFor([{ by: "q", after: 60 }, { by: "p", after: 50 }])).toBe(60);
  });
  test("a record without the field counts 0 and a retired record cannot lift it", () => {
    expect(cutoffFor([{ by: "p", after: null }, { by: "q", after: MAX }])).toBe(0);
    expect(cutoffFor([{ by: "p", after: null }, { by: "q", after: 7 }])).toBe(7);
  });
  test("records that are not valid are ignored", () => {
    expect(cutoffFor([{ by: "p", after: 50, state: "invalid" }, { by: "q", after: MAX }])).toBe(MAX);
    expect(cutoffFor([{ by: "p", after: 50 }, { by: "q", after: MAX, state: "pending" }])).toBe(50);
  });
});
