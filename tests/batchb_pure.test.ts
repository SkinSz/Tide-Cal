// Batch B (design B section 5), PURE and in-process parts. Written first by the independent test author; RED until built.
// Sync, relay, limits on real transport and connection behaviour are NOT here: see batchb_*_real.test.ts.
//   B25 (part)  recordBytes of the built module agrees with the reference written from DC-01 3.5 d
//   B14/B29/B15 (pure part) limits and id format as pure functions; stub recognition; boundaries
//   B19 (supporting, DOM-free) the two Sync errors sentences
//   B49 (part)  the release bundle: no limit variables, no seam symbols; the shipped bundle too
//   B50 (part)  the Noise prologue tag is "tide-sync/4"
import { describe, expect, test } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, buildSidecar, removeBuild } from "./real_sidecar.ts";
import { MAX_RECORD_BYTES, checkRecordLimits, isDeviceId, recordBytes } from "./helpers/batchb_limits_api.ts";
import { refRecordBytes } from "./helpers/batchb_ref.ts";
import { testDeviceId } from "./helpers/batchb_ids.ts";
import { ChangeRecordError, validateChangeRecord } from "../src/sync/change_record.ts";
import { shapeQuarantineRows } from "../frontend/sync_errors.ts";
import { NOISE_PROLOGUE } from "../src/network/noise_transport.ts";

const A = testDeviceId("a");
const rec = (over: Record<string, unknown> = {}, seq = 1): any => ({
  change_id: `${A}:${seq}`, device_id: A, local_seq: seq, entity_id: "evt-1", entity_type: "event", field_path: "event", operation: "set",
  payload: { value: { title: "T", description: "", startMs: 1, endMs: 2, allDay: false } },
  hlc_timestamp: 1_800_000_000_000, causality_clock: { [A]: seq }, schema_version: 1, ...over,
});
const withValue = (v: Record<string, unknown>): any => rec({ payload: { value: { title: "T", description: "", startMs: 1, endMs: 2, allDay: false, ...v } } });
const code = (r: unknown): string | null => {
  try { validateChangeRecord(r); return null; } catch (e) { return e instanceof ChangeRecordError ? (e.code as string) : `other:${String(e)}`; }
};

describe("B25 (part): recordBytes agrees with the reference of DC-01 3.5 d", () => {
  const strings = [
    "plain", "", "quote \" backslash \\ slash /", "tab\tnl\ncr\rbs\bff\f", "ctl \u0000\u0001\u001f del \u007f", "umlaut äöü € 日本語   ",
    "pair 😀 and lone \ud800 and lone low \udc00 end", "\ud83d", "x".repeat(5000), "\u0001".repeat(300),
  ];
  test("B25 strings (escapes, controls, lone surrogates, no escaping of other characters)", () => {
    for (const s of strings) expect(recordBytes({ s }), JSON.stringify(s).slice(0, 60)).toBe(refRecordBytes({ s }));
  });
  test("B25 numbers as JavaScript prints them, nested values, booleans, null", () => {
    const v = { n: [0, -0, 1, -1, 1.5, 1e21, 1e-7, 123456789012345680000, 2 ** 53], b: [true, false, null], o: { z: 1, a: { k: [] } } };
    expect(recordBytes(v)).toBe(refRecordBytes(v));
  });
  test("B25 independent of member order", () => {
    const a = { x: 1, y: "two", z: { b: 1, a: 2 } };
    const b = { z: { a: 2, b: 1 }, y: "two", x: 1 };
    expect(recordBytes(a)).toBe(recordBytes(b));
    expect(recordBytes(a)).toBe(refRecordBytes(a));
  });
  test("B25 a realistic record with a 10 key clock", () => {
    const clock: Record<string, number> = {};
    for (let i = 0; i < 10; i++) clock[testDeviceId(`k${i}`)] = 1000 + i;
    const r = rec({ causality_clock: clock });
    expect(recordBytes(r)).toBe(refRecordBytes(r));
    expect(recordBytes(r)).toBeGreaterThan(10 * 86);
  });
});

describe("B14/B15/B29 pure: id format", () => {
  test("B29 isDeviceId accepts exactly d- plus 64 lowercase hex", () => {
    expect(isDeviceId(A)).toBe(true);
    for (const bad of ["d-A", "d-p", "d-self", "P", "", `D-${"a".repeat(64)}`, `d-${"A".repeat(64)}`, `d-${"a".repeat(63)}`, `d-${"a".repeat(65)}`, `x-${"a".repeat(64)}`, `d-${"g".repeat(64)}`, ` ${A}`, `${A}\n`])
      expect(isDeviceId(bad), JSON.stringify(bad)).toBe(false);
    expect(isDeviceId(undefined)).toBe(false);
    expect(isDeviceId(7)).toBe(false);
  });
  test("B29 a record with a short or malformed device_id or clock key is invalid with code bad_id", () => {
    expect(code(rec())).toBeNull();
    expect(code(rec({ device_id: "d-A", change_id: "d-A:1", causality_clock: { "d-A": 1 } }))).toBe("bad_id");
    expect(code(rec({ causality_clock: { [A]: 1, "d-B": 3 } }))).toBe("bad_id");
    expect(code(rec({ causality_clock: { [A]: 1, [`d-${"A".repeat(64)}`]: 3 } }))).toBe("bad_id");
    expect(checkRecordLimits(rec({ causality_clock: { [A]: 1, "d-B": 3 } }))?.kind).toBe("bad_id");
  });
  test("B29 (b) a record under the limit with 8 clock keys of 12 KB is bad_id, not too large", () => {
    const clock: Record<string, number> = { [A]: 1 };
    for (let i = 0; i < 8; i++) clock[`d-${String(i).repeat(12_000)}`] = i + 1;
    const r = rec({ causality_clock: clock });
    const bytes = refRecordBytes(r);
    expect(bytes).toBeGreaterThan(90_000);
    expect(bytes).toBeLessThan(MAX_RECORD_BYTES);
    expect(code(r)).toBe("bad_id");
  });
});

describe("B14 pure: field limits (UTF-16 code units) and boundaries", () => {
  const cases: Array<[string, () => any, () => any, number, RegExp]> = [
    ["event title 500", () => withValue({ title: "t".repeat(500) }), () => withValue({ title: "t".repeat(501) }), 500, /title/],
    ["event notes 5,000", () => withValue({ description: "n".repeat(5000) }), () => withValue({ description: "n".repeat(5001) }), 5000, /desc|note/],
    ["calendar title 200", () => rec({ entity_type: "calendar", entity_id: "local", field_path: "title", payload: { value: "c".repeat(200) } }),
      () => rec({ entity_type: "calendar", entity_id: "local", field_path: "title", payload: { value: "c".repeat(201) } }), 200, /title/],
    ["colour 64", () => rec({ entity_type: "calendar", entity_id: "local", field_path: "color", payload: { value: "c".repeat(64) } }),
      () => rec({ entity_type: "calendar", entity_id: "local", field_path: "color", payload: { value: "c".repeat(65) } }), 64, /colo/],
    ["recurrence rule 1,000", () => rec({ entity_type: "series", entity_id: "ser-1", field_path: "recurrence_rule", payload: { value: "R".repeat(1000), base_event_id: "evt-1" } }),
      () => rec({ entity_type: "series", entity_id: "ser-1", field_path: "recurrence_rule", payload: { value: "R".repeat(1001), base_event_id: "evt-1" } }), 1000, /rule|recurrence/],
    ["occurrence title 500", () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.title", payload: { value: "o".repeat(500) } }),
      () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.title", payload: { value: "o".repeat(501) } }), 500, /title/],
    ["tz_id 64", () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.tz_id", payload: { value: "z".repeat(64) } }),
      () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.tz_id", payload: { value: "z".repeat(65) } }), 64, /tz/],
    ["wall string 32", () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.start_wall", payload: { value: "w".repeat(32) } }),
      () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: "overrides.20270125T090000.start_wall", payload: { value: "w".repeat(33) } }), 32, /wall/],
    ["entity_id 128", () => rec({ entity_id: "e".repeat(128) }), () => rec({ entity_id: "e".repeat(129) }), 128, /entity/],
    ["field_path 256", () => rec({ field_path: "f".repeat(256) }), () => rec({ field_path: "f".repeat(257) }), 256, /field_path|path/],
    ["recurrence_id 128", () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: `overrides.${"r".repeat(128)}.title`, payload: { value: "x" } }),
      () => rec({ entity_type: "occurrence_override", entity_id: "ser-1", field_path: `overrides.${"r".repeat(129)}.title`, payload: { value: "x" } }), 128, /recurrence|rid|path/],
    ["member_id 128", () => rec({ entity_type: "reminder", field_path: `reminders.${"m".repeat(128)}`, operation: "member_add", payload: { value: { minutes_before: 5, enabled: 1 } } }),
      () => rec({ entity_type: "reminder", field_path: `reminders.${"m".repeat(129)}`, operation: "member_add", payload: { value: { minutes_before: 5, enabled: 1 } } }), 128, /member|path/],
  ];
  for (const [name, ok, bad, limit, field] of cases) {
    test(`B14 ${name}: the limit passes, one more is field_too_long with limit and actual`, () => {
      expect(checkRecordLimits(ok()), `${name} at the limit`).toBeNull();
      expect(code(ok())).toBeNull();
      const v = checkRecordLimits(bad());
      expect(v?.kind, name).toBe("field_too_long");
      expect(v?.limit).toBe(limit);
      expect(v?.actual).toBe(limit + 1);
      expect(String(v?.field)).toMatch(field);
      expect(code(bad())).toBe("field_too_long");
    });
  }
  test("B14 counted in UTF-16 code units: 300 emoji are 600 units and break the 500 title limit", () => {
    const v = checkRecordLimits(withValue({ title: "😀".repeat(300) }));
    expect(v?.kind).toBe("field_too_long");
    expect(v?.actual).toBe(600);
    expect(checkRecordLimits(withValue({ title: "😀".repeat(250) }))).toBeNull();
  });
  test("B14 nesting of payload values: shallow passes, 12 levels is field_too_long", () => {
    const nest = (d: number): unknown => { let v: unknown = "x"; for (let i = 0; i < d; i++) v = { a: v }; return v; };
    // clearly inside (5 levels under payload.value) and clearly outside (12 levels); the exact boundary count of the
    // top levels is the builder's reading of "payload nesting depth at most 8" and is pinned by test B14 only roughly
    const okRec = rec({ payload: { value: nest(5) } }), badRec = rec({ payload: { value: nest(12) } });
    expect(checkRecordLimits(okRec)).toBeNull();
    expect(checkRecordLimits(badRec)?.kind).toBe("field_too_long");
  });
});

describe("B14/B15 pure: the record size limit and the stub", () => {
  test("B14 MAX_RECORD_BYTES is 131,072 and a record of exactly that size passes, one byte more is record_too_large", () => {
    expect(MAX_RECORD_BYTES).toBe(131_072);
    // pad a free field (a clock cannot, a payload value of an unlimited field can): use a payload member the limits do not cover
    const base = rec({ payload: { value: { title: "T", description: "", startMs: 1, endMs: 2, allDay: false }, pad: "" } });
    const room = MAX_RECORD_BYTES - refRecordBytes(base);
    const exact = rec({ payload: { value: { title: "T", description: "", startMs: 1, endMs: 2, allDay: false }, pad: "p".repeat(room) } });
    expect(refRecordBytes(exact)).toBe(MAX_RECORD_BYTES);
    expect(checkRecordLimits(exact)).toBeNull();
    const over = rec({ payload: { value: { title: "T", description: "", startMs: 1, endMs: 2, allDay: false }, pad: "p".repeat(room + 1) } });
    const v = checkRecordLimits(over);
    expect(v?.kind).toBe("record_too_large");
    expect(v?.limit).toBe(MAX_RECORD_BYTES);
    expect(v?.actual).toBe(MAX_RECORD_BYTES + 1);
  });
  test("B15 the worst own record (title 500 and notes 5,000 of control characters, 100 clock keys) is about 44 KB, under the limit, and passes", () => {
    const clock: Record<string, number> = { [A]: 1 };
    for (let i = 0; i < 99; i++) clock[testDeviceId(`w${i}`)] = i + 1;
    const r = rec({ causality_clock: clock, payload: { value: { title: "\u0001".repeat(500), description: "\u0001".repeat(5000), startMs: 1, endMs: 2, allDay: false } } });
    const bytes = refRecordBytes(r);
    expect(bytes).toBeGreaterThan(40_000);
    expect(bytes).toBeLessThan(48_000);
    expect(recordBytes(r)).toBe(bytes);
    expect(checkRecordLimits(r)).toBeNull();
  });
  test("B29 (a) a stub is recognised first and is record_too_large; its identity fields must be well formed", () => {
    expect(code({ tide_stub: "too_large", size: 480_000, change_id: `${A}:4`, device_id: A, local_seq: 4 })).toBe("record_too_large");
    expect(code({ tide_stub: "too_large", size: 480_000 })).toBe("record_too_large");
    expect(code({ tide_stub: "too_large", size: -1 })).not.toBe("record_too_large");
    expect(code({ tide_stub: "too_large", size: 1.5 })).not.toBe("record_too_large");
    expect(code({ tide_stub: "too_large" })).not.toBe("record_too_large");
    expect(code({ tide_stub: "too_large", size: 500_000, device_id: "d-A", local_seq: 4, change_id: "d-A:4" })).not.toBe("record_too_large");
  });
  test("B29 a record that merely contains the word tide_stub inside a normal record is judged as a normal record", () => {
    expect(code(rec({ payload: { value: { title: "tide_stub", description: "", startMs: 1, endMs: 2, allDay: false } } }))).toBeNull();
  });
});

describe("B19 supporting: the Sync errors sentences for a refused change", () => {
  const row = (reason: string, raw: unknown) => ({ quarantine_id: 1, quarantine_reason: reason, received_at_hlc: 1, sender_device_id: A, raw_record: JSON.stringify(raw) });
  test("B19 a stub is shown as too big with its size, the limit and the plain consequence", () => {
    const [v] = shapeQuarantineRows([row("invalid_change_record:record_too_large", { tide_stub: "too_large", size: 210 * 1024, device_id: A, local_seq: 4, change_id: `${A}:4` })]);
    expect(v!.reason_human).toMatch(/too big/);
    expect(v!.reason_human).toMatch(/210 KB/);
    expect(v!.reason_human).toMatch(/128 KB/);
    expect(v!.reason_human).toMatch(/set aside/);
    expect(v!.reason_human).toMatch(/Nothing from it was applied/);
  });
  test("B19 a field over its limit is shown with the limit sentence", () => {
    const [v] = shapeQuarantineRows([row("invalid_change_record:field_too_long", rec({ payload: { value: { title: "T", description: "x".repeat(6000), startMs: 1, endMs: 2, allDay: false } } }))]);
    expect(v!.reason_human).toMatch(/longer than|too long/);
    expect(v!.reason_human).toMatch(/set aside/);
    expect(v!.reason_human).toMatch(/Nothing from it was applied/);
  });
  test("B19/B46 no internal words in either sentence", () => {
    const rows = shapeQuarantineRows([
      row("invalid_change_record:record_too_large", { tide_stub: "too_large", size: 210_000 }),
      row("invalid_change_record:field_too_long", rec()),
      row("invalid_change_record:bad_id", rec()),
    ]);
    for (const v of rows) expect(v.reason_human, v.reason).not.toMatch(/stub|quarantine|sidecar|DC-|contract|bad_id|field_too_long|record_too_large/i);
  });
});

describe("B50 (part): the Noise prologue tag", () => {
  test("B50 the prologue is tide-sync/4", () => {
    expect(new TextDecoder().decode(NOISE_PROLOGUE)).toBe("tide-sync/4");
  });
});

describe("B49: the release bundle holds no limit variables and no seam symbols", () => {
  const NAMES = ["TIDE_LIMIT_", "TIDE_TEST_FAIL_ENGINE_CREATE", "debug_seams"];
  const hits = (file: string): string[] => { const t = readFileSync(file, "utf8"); return NAMES.filter((n) => t.includes(n)); };
  test("B49 a release bundle built from the current source holds none of the names", () => {
    const b = buildSidecar("batchbrel");
    try { expect(hits(b)).toEqual([]); } finally { removeBuild("batchbrel"); }
  }, 180_000);
  test("B49 the shipped bundle src-tauri/resources/sidecar.mjs holds none of the names", () => {
    const p = join(REPO_ROOT, "src-tauri", "resources", "sidecar.mjs");
    if (existsSync(p)) expect(hits(p)).toEqual([]);
  });
  test("B49 a release bundle ignores the limit variables: constants stay at the numbers of the contracts", () => {
    const b = buildSidecar("batchbrel2");
    try {
      const t = readFileSync(b, "utf8");
      expect(t).toContain("131072");
      expect(t).toContain("tide-sync/4");
    } finally { removeBuild("batchbrel2"); }
  }, 180_000);
});
