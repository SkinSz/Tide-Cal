// TD-126: FREQ=YEARLY expanded through the MONTHLY loop (a yearly appointment from 2027-01-26 produced every month
// of 2027 plus a duplicate). Fix: src/domain/recurrence_conflicts.ts expandOccurrences.
//   * YEARLY tests: red on the base (2b8fb4b), green with the fix.
//   * "unchanged" guards for DAILY / WEEKLY / MONTHLY: exact id lists; they must pass on the base AND on the fix
//     (they prove the fix changed nothing else).
//   * Calendar path: frontend/calendar.ts expandSeriesEvents (the function the month/week views call) is pure and
//     needs no DOM, so it is tested directly with real SeriesRow/CalendarEvent values, not by re-calling expandOccurrences.
import { describe, expect, test } from "vitest";
import { expandOccurrences, type SeriesState } from "../src/domain/recurrence_conflicts.ts";
import { expandSeriesEvents } from "../frontend/calendar.ts";
import type { CalendarEvent, SeriesRow } from "../frontend/store.ts";

const ser = (base: string, rule: string): SeriesState => ({ series_id: "s1", base_start_wall: base, tz_id: "local", recurrence_rule: rule });
const ids = (base: string, rule: string, lo: string, hi: string): string[] => expandOccurrences(ser(base, rule), lo, hi);
const WIDE: [string, string] = ["20270101T000000", "20401231T235959"];

describe("TD-126 YEARLY expands once per year, no duplicates", () => {
  test("yearly without COUNT: one id per year in the window, exactly", () => {
    expect(ids("2027-01-26T09:00", "FREQ=YEARLY", "20270101T000000", "20301231T235959")).toEqual([
      "20270126T090000", "20280126T090000", "20290126T090000", "20300126T090000",
    ]);
  });
  test("yearly with COUNT=3 stops after three years", () => {
    expect(ids("2027-01-26T09:00", "FREQ=YEARLY;COUNT=3", ...WIDE)).toEqual(["20270126T090000", "20280126T090000", "20290126T090000"]);
  });
  test("yearly with INTERVAL=2 steps two years; with UNTIL it stops on the inclusive date", () => {
    expect(ids("2027-01-26T09:00", "FREQ=YEARLY;INTERVAL=2;COUNT=3", ...WIDE)).toEqual(["20270126T090000", "20290126T090000", "20310126T090000"]);
    expect(ids("2027-01-26T09:00", "FREQ=YEARLY;UNTIL=20290126", ...WIDE)).toEqual(["20270126T090000", "20280126T090000", "20290126T090000"]);
  });
  test("no duplicates and never a month other than the base month (the TD-126 symptom)", () => {
    const out = ids("2027-01-26T09:00", "FREQ=YEARLY", "20270101T000000", "20291231T235959");
    expect(new Set(out).size, "no duplicate ids").toBe(out.length);
    expect(out.every((i) => i.slice(4, 8) === "0126")).toBe(true);
  });
  test("29 Feb base: non-leap years are SKIPPED (RFC 5545, as the code comment says), never moved to 28 Feb / 1 Mar", () => {
    expect(ids("2028-02-29T10:00", "FREQ=YEARLY", "20280101T000000", "20401231T235959")).toEqual([
      "20280229T100000", "20320229T100000", "20360229T100000", "20400229T100000",
    ]);
  });
  test("29 Feb base with COUNT=3: skipped years do not count toward COUNT", () => {
    expect(ids("2028-02-29T10:00", "FREQ=YEARLY;COUNT=3", ...WIDE)).toEqual(["20280229T100000", "20320229T100000", "20360229T100000"]);
  });
  test("a window in the middle of the series returns only that window's years", () => {
    expect(ids("2027-01-26T09:00", "FREQ=YEARLY", "20290101T000000", "20301231T235959")).toEqual(["20290126T090000", "20300126T090000"]);
  });
});

describe("TD-126 calendar view path: expandSeriesEvents (frontend/calendar.ts) shows a yearly appointment once a year", () => {
  const L = (y: number, mo: number, d: number, h = 0): number => new Date(y, mo - 1, d, h).getTime();
  const base: CalendarEvent = { id: "evt-y", title: "Yearly", description: "", startMs: L(2027, 1, 26, 9), endMs: L(2027, 1, 26, 10), allDay: false };
  const row = (rule: string): SeriesRow => ({ seriesId: "s1", baseEventId: "evt-y", recurrenceRule: rule, overrides: [] });
  test("a three-year visible range holds exactly one chip per year (not twelve per year)", () => {
    const chips = expandSeriesEvents([base], [row("FREQ=YEARLY")], new Date(2027, 0, 1), new Date(2030, 0, 1));
    expect(chips.map((c) => c.startMs)).toEqual([L(2027, 1, 26, 9), L(2028, 1, 26, 9), L(2029, 1, 26, 9)]);
    expect(chips.map((c) => c.endMs - c.startMs)).toEqual([3_600_000, 3_600_000, 3_600_000]);
  });
  test("one visible month: the chip appears only in the month of the appointment", () => {
    expect(expandSeriesEvents([base], [row("FREQ=YEARLY")], new Date(2028, 0, 1), new Date(2028, 1, 1)).map((c) => c.startMs)).toEqual([L(2028, 1, 26, 9)]);
    expect(expandSeriesEvents([base], [row("FREQ=YEARLY;COUNT=3")], new Date(2027, 0, 1), new Date(2040, 0, 1)), "COUNT=3 also holds in the view").toHaveLength(3);
  });
});

describe("TD-126 guards (pass on base AND build): DAILY / WEEKLY / MONTHLY unchanged", () => {
  const W = (lo: string, hi: string): [string, string] => [lo, hi];
  test("DAILY COUNT=4", () => {
    expect(ids("2027-03-30T08:00", "FREQ=DAILY;COUNT=4", ...WIDE)).toEqual(["20270330T080000", "20270331T080000", "20270401T080000", "20270402T080000"]);
  });
  test("DAILY INTERVAL=2 COUNT=3", () => {
    expect(ids("2027-03-30T08:00", "FREQ=DAILY;INTERVAL=2;COUNT=3", ...WIDE)).toEqual(["20270330T080000", "20270401T080000", "20270403T080000"]);
  });
  test("DAILY INTERVAL=2 UNTIL (inclusive)", () => {
    expect(ids("2027-03-30T08:00", "FREQ=DAILY;INTERVAL=2;UNTIL=20270403", ...WIDE)).toEqual(["20270330T080000", "20270401T080000", "20270403T080000"]);
  });
  test("DAILY COUNT counts from the base, not from the window", () => {
    expect(ids("2027-03-30T08:00", "FREQ=DAILY;COUNT=4", ...W("20270331T000000", "20270401T235959"))).toEqual(["20270331T080000", "20270401T080000"]);
  });
  test("WEEKLY (weekday of the base) COUNT=3", () => {
    expect(ids("2027-01-26T09:00", "FREQ=WEEKLY;COUNT=3", ...WIDE)).toEqual(["20270126T090000", "20270202T090000", "20270209T090000"]);
  });
  test("WEEKLY BYDAY=MO,WE,FR from a Wednesday base COUNT=5 (days before the base do not count)", () => {
    expect(ids("2027-01-27T09:00", "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5", ...WIDE)).toEqual([
      "20270127T090000", "20270129T090000", "20270201T090000", "20270203T090000", "20270205T090000",
    ]);
  });
  test("WEEKLY INTERVAL=2 BYDAY=TU COUNT=3", () => {
    expect(ids("2027-01-26T09:00", "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;COUNT=3", ...WIDE)).toEqual(["20270126T090000", "20270209T090000", "20270223T090000"]);
  });
  test("WEEKLY BYDAY=TU UNTIL (inclusive)", () => {
    expect(ids("2027-01-26T09:00", "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270209", ...WIDE)).toEqual(["20270126T090000", "20270202T090000", "20270209T090000"]);
  });
  test("MONTHLY on the 31st skips short months (RFC 5545), COUNT=4", () => {
    expect(ids("2027-01-31T10:00", "FREQ=MONTHLY;COUNT=4", ...WIDE)).toEqual(["20270131T100000", "20270331T100000", "20270531T100000", "20270731T100000"]);
  });
  test("MONTHLY INTERVAL=2 COUNT=3", () => {
    expect(ids("2027-01-15T10:00", "FREQ=MONTHLY;INTERVAL=2;COUNT=3", ...WIDE)).toEqual(["20270115T100000", "20270315T100000", "20270515T100000"]);
  });
  test("MONTHLY UNTIL (inclusive)", () => {
    expect(ids("2027-01-15T10:00", "FREQ=MONTHLY;UNTIL=20270415", ...WIDE)).toEqual(["20270115T100000", "20270215T100000", "20270315T100000", "20270415T100000"]);
  });
});
