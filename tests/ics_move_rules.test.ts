// M10 (DC-23 A.6, A.10): every simplification of a repeat rule selects the same dates as the ORIGINAL rule, judged by an
// independent brute-force RFC 5545 reference that walks day by day over at least 10 years and tests every day against the
// original rule. Rules that must NOT be simplified stay single appointments and are reported by title.
// The reference below is written for this test from RFC 5545 3.3.10 / 3.8.5.3 only; it shares no code with Tide.
import { afterAll, describe, expect, test } from "vitest";
import { expandOccurrences } from "../src/domain/recurrence_conflicts.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { BERLIN, cal, cleanupCores, eventCount, eventRow, idOf, importText, lossTitles, newCore, seriesRows, vevent } from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(BERLIN);
afterAll(cleanupCores);

import { reference } from "./helpers/ics_rule_reference.ts";
// ------------------------------------------------------------------ the reference itself must be right
describe("M10 the reference (self-check against dates known by hand)", () => {
  test("monthly on the 31st skips short months; yearly on 29 February is leap years only; WKST matters for INTERVAL=2", () => {
    expect(reference("FREQ=MONTHLY;BYMONTHDAY=31;COUNT=7", 2027, 1, 31)).toEqual(
      ["20270131", "20270331", "20270531", "20270731", "20270831", "20271031", "20271231"]);
    expect(reference("FREQ=YEARLY;COUNT=3", 2028, 2, 29)).toEqual(["20280229", "20320229", "20360229"]);
    // Sunday start, BYDAY=SU,MO, every 2nd week: WKST=SU pairs Sun+Mon of the same week, WKST=MO does not
    expect(reference("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU;COUNT=4", 2027, 6, 13)).toEqual(["20270613", "20270614", "20270627", "20270628"]);
    expect(reference("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=MO;COUNT=4", 2027, 6, 13)).toEqual(["20270613", "20270621", "20270627", "20270705"]);
    expect(reference("FREQ=MONTHLY;BYDAY=1TU;COUNT=3", 2027, 6, 1)).toEqual(["20270601", "20270706", "20270803"]);
  });
});

// ------------------------------------------------------------------ cases
interface Case { name: string; rule: string; y: number; m: number; d: number; removed: string[]; years?: number }
const simplified: Case[] = [
  { name: "WKST=MO is the default (weekly, interval 2, several days)", rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=MO", y: 2027, m: 6, d: 14, removed: ["WKST=MO"] },
  { name: "WKST=SU with INTERVAL absent", rule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;WKST=SU", y: 2027, m: 6, d: 14, removed: ["WKST=SU"] },
  { name: "WKST=SU, every 2 weeks on Tuesday (the usual form of a calendar set to Sunday)", rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU", y: 2027, m: 6, d: 15, removed: ["WKST=SU"] },
  { name: "WKST=SU, every 2 weeks, several days without Sunday, start in mid-week", rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;WKST=SU", y: 2027, m: 6, d: 16, removed: ["WKST=SU"] },
  { name: "WKST=SU, every 2 weeks, only Sunday", rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU", y: 2027, m: 6, d: 13, removed: ["WKST=SU"] },
  { name: "WKST=SU, every 2 weeks, no BYDAY", rule: "FREQ=WEEKLY;INTERVAL=2;WKST=SU", y: 2027, m: 6, d: 13, removed: ["WKST=SU"] },
  { name: "WKST=SU with INTERVAL=1", rule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO;WKST=SU", y: 2027, m: 6, d: 13, removed: ["WKST=SU"] },
  { name: "WKST=SA on a daily rule (FREQ not WEEKLY)", rule: "FREQ=DAILY;INTERVAL=3;WKST=SA", y: 2027, m: 6, d: 14, removed: ["WKST=SA"] },
  { name: "WKST=TU on a monthly rule", rule: "FREQ=MONTHLY;WKST=TU;COUNT=40", y: 2027, m: 6, d: 14, removed: ["WKST=TU"] },
  { name: "WKST=SU on a yearly rule", rule: "FREQ=YEARLY;WKST=SU;COUNT=12", y: 2027, m: 6, d: 14, removed: ["WKST=SU"] },
  { name: "monthly, start on day 29, BYMONTHDAY=29", rule: "FREQ=MONTHLY;BYMONTHDAY=29", y: 2027, m: 1, d: 29, removed: ["BYMONTHDAY=29"] },
  { name: "monthly, start on day 30, BYMONTHDAY=30", rule: "FREQ=MONTHLY;BYMONTHDAY=30", y: 2027, m: 1, d: 30, removed: ["BYMONTHDAY=30"] },
  { name: "monthly, start on day 31, BYMONTHDAY=31", rule: "FREQ=MONTHLY;BYMONTHDAY=31", y: 2027, m: 1, d: 31, removed: ["BYMONTHDAY=31"] },
  { name: "monthly every 2nd month, day 31 (September has no 31st)", rule: "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=31", y: 2027, m: 1, d: 31, removed: ["BYMONTHDAY=31"] },
  { name: "monthly, day 31, COUNT", rule: "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=20", y: 2027, m: 1, d: 31, removed: ["BYMONTHDAY=31"] },
  { name: "monthly, day 30, UNTIL", rule: "FREQ=MONTHLY;BYMONTHDAY=30;UNTIL=20331231T235959Z", y: 2027, m: 1, d: 30, removed: ["BYMONTHDAY=30"] },
  { name: "monthly, day 29 starting in a leap year (February 2028 has a 29th)", rule: "FREQ=MONTHLY;BYMONTHDAY=29", y: 2027, m: 12, d: 29, removed: ["BYMONTHDAY=29"] },
  { name: "monthly, day 15 with WKST=SU (both parts go)", rule: "FREQ=MONTHLY;BYMONTHDAY=15;WKST=SU", y: 2027, m: 6, d: 15, removed: ["BYMONTHDAY=15", "WKST=SU"] },
  { name: "yearly on 29 February, BYMONTH=2 and BYMONTHDAY=29", rule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", y: 2028, m: 2, d: 29, removed: ["BYMONTH=2", "BYMONTHDAY=29"] , years: 41 },
  { name: "yearly on 29 February, BYMONTH=2 only", rule: "FREQ=YEARLY;BYMONTH=2", y: 2028, m: 2, d: 29, removed: ["BYMONTH=2"] , years: 41 },
  { name: "yearly on 31 March", rule: "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=31", y: 2027, m: 3, d: 31, removed: ["BYMONTH=3", "BYMONTHDAY=31"] },
  { name: "yearly on 30 January, interval 2", rule: "FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=30", y: 2027, m: 1, d: 30, removed: ["BYMONTH=1", "BYMONTHDAY=30"] },
  { name: "yearly BYMONTH equals the start month, with COUNT", rule: "FREQ=YEARLY;BYMONTH=8;COUNT=11", y: 2027, m: 8, d: 31, removed: ["BYMONTH=8"] },
];
const single: Array<{ name: string; rule: string; y: number; m: number; d: number; differsFrom?: string }> = [
  { name: "BYMONTHDAY different from the start day (monthly)", rule: "FREQ=MONTHLY;BYMONTHDAY=20", y: 2027, m: 6, d: 15 },
  { name: "BYMONTHDAY list", rule: "FREQ=MONTHLY;BYMONTHDAY=15,31", y: 2027, m: 1, d: 31 },
  { name: "BYMONTHDAY equal to the start day but BYDAY present", rule: "FREQ=MONTHLY;BYMONTHDAY=15;BYDAY=TU", y: 2027, m: 6, d: 15 },
  { name: "BYMONTHDAY on a weekly rule", rule: "FREQ=WEEKLY;BYMONTHDAY=14", y: 2027, m: 6, d: 14 },
  { name: "yearly BYMONTHDAY without BYMONTH (selects every month)", rule: "FREQ=YEARLY;BYMONTHDAY=14", y: 2027, m: 6, d: 14, differsFrom: "FREQ=YEARLY" },
  { name: "yearly BYMONTH different from the start month", rule: "FREQ=YEARLY;BYMONTH=7", y: 2027, m: 6, d: 14 },
  { name: "yearly BYMONTH equal but BYMONTHDAY different", rule: "FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=20", y: 2027, m: 6, d: 14 },
  { name: "yearly BYMONTH equal but BYDAY present", rule: "FREQ=YEARLY;BYMONTH=6;BYDAY=MO", y: 2027, m: 6, d: 14 },
  { name: "WKST=SU, INTERVAL=2, several days (start on a Sunday)", rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO,WE;WKST=SU", y: 2027, m: 6, d: 13, differsFrom: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO,WE" },
  { name: "WKST=SU, INTERVAL=3, several days", rule: "FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,SU;WKST=SU", y: 2027, m: 6, d: 14 },
  { name: "first Tuesday of the month", rule: "FREQ=MONTHLY;BYDAY=1TU", y: 2027, m: 6, d: 1, differsFrom: "FREQ=MONTHLY" },
  { name: "last Friday of the month", rule: "FREQ=MONTHLY;BYDAY=-1FR", y: 2027, m: 6, d: 25 },
  { name: "another unsupported part next to WKST=MO", rule: "FREQ=MONTHLY;BYSETPOS=1;BYDAY=MO,TU;WKST=MO", y: 2027, m: 6, d: 1 },
  { name: "hourly", rule: "FREQ=HOURLY;INTERVAL=2", y: 2027, m: 6, d: 14 },
];

const partsOf = (rule: string): string[] => rule.split(";").sort();
function importOne(rule: string, y: number, m: number, d: number, title: string) {
  const core = newCore();
  const p = (n: number) => String(n).padStart(2, "0");
  const uid = `m10-${Math.random().toString(36).slice(2)}@x`;
  const r = importText(core, cal(vevent(
    `UID:${uid}`, `DTSTART;TZID=Europe/Berlin:${y}${p(m)}${p(d)}T090000`, `DTEND;TZID=Europe/Berlin:${y}${p(m)}${p(d)}T093000`,
    `RRULE:${rule}`, `SUMMARY:${title}`)));
  return { core, r, id: idOf(uid) };
}

describe("M10 simplifications select the same dates as the original rule (A.6)", () => {
  for (const c of simplified) {
    test(`M10 / A.6: ${c.name}`, () => {
      const { core, r, id } = importOne(c.rule, c.y, c.m, c.d, "Rule case");
      expect(r.failed).toEqual([]);
      expect(eventCount(core), "one appointment").toBe(1);
      const s = seriesRows(core);
      expect(s, "the appointment repeats").toHaveLength(1);
      expect(s[0]!.base_event_id).toBe(id);
      // only the parts that select the same dates are gone, nothing else changed
      expect(partsOf(s[0]!.recurrence_rule)).toEqual(partsOf(c.rule.replace("UNTIL=20331231T235959Z", "UNTIL=20331231")).filter((x) => !c.removed.includes(x))); // A.7.5 a: the LOCAL last date
      // the dates Tide produces for the rule it stored equal the original rule's dates over 10+ years
      const row = eventRow(core, id);
      const wall = String(row.start_wall);
      expect(wall, "the start wall clock is kept").toContain("09:00");
      const startWall = `${c.y}-${String(c.m).padStart(2, "0")}-${String(c.d).padStart(2, "0")}T09:00:00`;
      const ours = expandOccurrences(
        { series_id: s[0]!.series_id, base_start_wall: startWall, tz_id: "Europe/Berlin", recurrence_rule: s[0]!.recurrence_rule },
        `${c.y}0101T000000`, `${c.y + (c.years ?? 11)}1231T235959`,
      ).map((x) => x.slice(0, 8));
      const want = reference(c.rule, c.y, c.m, c.d, c.years ?? 11);
      expect(want.length, "the reference found dates (guards a vacuous case)").toBeGreaterThan(5);
      expect(ours).toEqual(want);
      expect(lossTitles(r, "repeat"), "a rule that still repeats is not reported as lost").toEqual([]);
    });
  }
});

describe("M10 rules that must NOT be simplified stay single and are reported (A.6)", () => {
  for (const c of single) {
    test(`M10 / A.6: ${c.name}`, () => {
      const { core, r, id } = importOne(c.rule, c.y, c.m, c.d, "Stays single");
      expect(r.failed).toEqual([]);
      expect(r.created.length, "the appointment itself is imported").toBe(1);
      expect(eventRow(core, id), "one appointment on its start").toBeDefined();
      expect(eventCount(core)).toBe(1);
      expect(seriesRows(core), "no repeat rule is stored").toEqual([]);
      expect(lossTitles(r, "repeat"), "named by title in the report").toEqual(["Stays single"]);
    });
    if (c.differsFrom) {
      test(`M10 / A.6 (why): ${c.name}: stripping the part would select other dates`, () => {
        expect(reference(c.rule, c.y, c.m, c.d)).not.toEqual(reference(c.differsFrom!, c.y, c.m, c.d));
      });
    }
  }
});
