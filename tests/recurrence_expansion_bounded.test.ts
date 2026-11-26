// M1 (blind review minor): expandOccurrences walked a DAILY series to its end or to the 10,000-day cap whatever window
// was asked for (about 10 ms per call, and the apply-time note check calls it twice per change). Once past the window
// end it must stop. Deterministic: no wall-clock budget; the work is counted through the optional stats out-parameter
// (SEAMS.md S-8): `expandOccurrences(series, winStart, winEnd, stats?)` adds ONE to `stats.generated` for every
// candidate date a loop examines (kept, skipped or outside the window).
//   * the ids assertions are guards: green on the current code and after the fix (results unchanged, COUNT counted
//     from the base even when the window starts mid-series);
//   * the bound assertions are red until the fix (and until the seam exists: generated stays 0).
import { describe, expect, test } from "vitest";
import { expandOccurrences, type SeriesState } from "../src/domain/recurrence_conflicts.ts";

type Stats = { generated: number };
const ser = (base: string, rule: string): SeriesState => ({ series_id: "s1", base_start_wall: base, tz_id: "local", recurrence_rule: rule });
function run(base: string, rule: string, lo: string, hi: string): { ids: string[]; generated: number } {
  const stats: Stats = { generated: 0 };
  const ids = (expandOccurrences as (s: SeriesState, a: string, b: string, st?: Stats) => string[])(ser(base, rule), lo, hi, stats);
  return { ids, generated: stats.generated };
}
// A small, fixed allowance above the number of candidates the window itself needs.
const SLACK = 12;

describe("M1 the seam counts (control: an unbounded request really walks the series)", () => {
  test("COUNT=10000 daily over the whole range: ids and generated are both 10000", () => {
    const r = run("2027-01-01T09:00", "FREQ=DAILY;COUNT=10000", "20270101T000000", "20991231T235959");
    expect(r.ids).toHaveLength(10000);
    expect(r.generated, "the counter counts every candidate (red until the seam exists)").toBeGreaterThanOrEqual(10000);
  });
});

describe("M1 a 3-day window early in a ~27-year DAILY series generates only about window-end-offset candidates", () => {
  // window 6-8 Jan 2027 = series days 5..7 (0-based): ids and a bound of (8 + SLACK)
  const expectIds = ["20270106T090000", "20270107T090000", "20270108T090000"];
  for (const [label, rule] of [
    ["no end", "FREQ=DAILY"],
    ["UNTIL 27 years ahead", "FREQ=DAILY;UNTIL=20540101"],
    ["COUNT=10000 (about 27 years)", "FREQ=DAILY;COUNT=10000"],
  ] as const) {
    test(`M1 daily, ${label}`, () => {
      const r = run("2027-01-01T09:00", rule, "20270106T000000", "20270108T235959");
      expect(r.ids, "result unchanged").toEqual(expectIds);
      expect(r.generated, "red until the fix: stops once past the window end").toBeGreaterThan(0);
      expect(r.generated, `bounded (was ~10000): ${r.generated}`).toBeLessThanOrEqual(8 + SLACK);
    });
  }
  test("M1 daily INTERVAL=3 UNTIL far ahead: window 1-day, ids exact and bounded", () => {
    const r = run("2027-01-01T09:00", "FREQ=DAILY;INTERVAL=3;UNTIL=20540101", "20270110T000000", "20270110T235959");
    expect(r.ids).toEqual(["20270110T090000"]);
    expect(r.generated).toBeGreaterThan(0);
    expect(r.generated).toBeLessThanOrEqual(4 + SLACK);
  });
});

describe("M1 COUNT is honoured exactly and counted from the base when the window starts mid-series", () => {
  test("daily COUNT=7, window 5-20 Jan: only occurrences 5, 6, 7 exist", () => {
    const r = run("2027-01-01T09:00", "FREQ=DAILY;COUNT=7", "20270105T000000", "20270120T235959");
    expect(r.ids).toEqual(["20270105T090000", "20270106T090000", "20270107T090000"]);
    expect(r.generated).toBeGreaterThan(0);
    expect(r.generated).toBeLessThanOrEqual(7 + SLACK);
  });
  test("daily COUNT=7, window entirely after the last occurrence: no ids", () => {
    expect(run("2027-01-01T09:00", "FREQ=DAILY;COUNT=7", "20270110T000000", "20270120T235959").ids).toEqual([]);
  });
  test("weekly BYDAY=MO,WE,FR COUNT=5 from Monday 4 Jan: occurrences are 4, 6, 8, 11, 13; window from the 11th gives 11, 13", () => {
    const r = run("2027-01-04T09:00", "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5", "20270111T000000", "20270131T235959");
    expect(r.ids).toEqual(["20270111T090000", "20270113T090000"]);
  });
  test("monthly COUNT=3 on the 31st (short months skipped: 31 Jan, 31 Mar, 31 May); window Mar-Jun gives the 2nd and 3rd", () => {
    const r = run("2027-01-31T10:00", "FREQ=MONTHLY;COUNT=3", "20270301T000000", "20270630T235959");
    expect(r.ids).toEqual(["20270331T100000", "20270531T100000"]);
  });
  test("yearly COUNT=3 from 2027: window 2029-2040 gives only the 3rd", () => {
    const r = run("2027-01-26T09:00", "FREQ=YEARLY;COUNT=3", "20290101T000000", "20401231T235959");
    expect(r.ids).toEqual(["20290126T090000"]);
  });
});

describe("M1 weekly / monthly / yearly: short window early in a long series is bounded and exact", () => {
  test("weekly BYDAY=MO,WE,FR no end, window 11-17 Jan (the second week)", () => {
    const r = run("2027-01-04T09:00", "FREQ=WEEKLY;BYDAY=MO,WE,FR", "20270111T000000", "20270117T235959");
    expect(r.ids).toEqual(["20270111T090000", "20270113T090000", "20270115T090000"]);
    expect(r.generated).toBeGreaterThan(0);
    expect(r.generated, "6 candidates up to the window end").toBeLessThanOrEqual(6 + SLACK);
  });
  test("monthly on the 31st no end, window March 2027 (Feb skipped)", () => {
    const r = run("2027-01-31T10:00", "FREQ=MONTHLY", "20270301T000000", "20270331T235959");
    expect(r.ids).toEqual(["20270331T100000"]);
    expect(r.generated).toBeGreaterThan(0);
    expect(r.generated).toBeLessThanOrEqual(3 + SLACK);
  });
  test("yearly no end, window 2029", () => {
    const r = run("2027-01-26T09:00", "FREQ=YEARLY", "20290101T000000", "20291231T235959");
    expect(r.ids).toEqual(["20290126T090000"]);
    expect(r.generated).toBeGreaterThan(0);
    expect(r.generated).toBeLessThanOrEqual(3 + SLACK);
  });
});
