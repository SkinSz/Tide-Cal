// DC-23 A.7.5 (a repeating appointment from another zone), A.5, A.9.2.
// Tide stores a timed appointment in the zone of the DEVICE; the importer translates the series. The expected instants come
// from an independent reference written for this test: the brute-force rule walk of tests/helpers/ics_rule_reference.ts
// (dates of the rule in the zone of the FILE) plus a wall-clock to instant conversion built on Intl only. Hand values for
// the weeks in which only one zone has changed its clocks were cross-checked with python3 zoneinfo.
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { expandOccurrences } from "../src/domain/recurrence_conflicts.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { reference } from "./helpers/ics_rule_reference.ts";
import { BERLIN, cal, changeCount, cleanupCores, eventRow, idOf, importText, lossOf, lossTitles, newCore, overridesOf, seriesRows, vevent } from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(BERLIN);
afterEach(() => setTz(BERLIN));
afterAll(cleanupCores);

const NY = "America/New_York", TOKYO = "Asia/Tokyo", HOUR = 3_600_000;
const p2 = (n: number): string => String(n).padStart(2, "0");

// ------------------------------------------------------------------ zone arithmetic (Intl only, no product code)
function wallOf(zone: string, ms: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const q = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, +x.value])) as Record<string, number>;
  return { y: q.year!, m: q.month!, d: q.day!, h: q.hour!, mi: q.minute!, s: q.second! };
}
function instantOfWall(zone: string, y: number, m: number, d: number, h: number, mi: number, s = 0): number {
  const naive = Date.UTC(y, m - 1, d, h, mi, s);
  const off = (t: number): number => { const w = wallOf(zone, t); return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - t; };
  let t = naive - off(naive);
  t = naive - off(t);
  return t;
}
const keyInstant = (zone: string, key: string): number => instantOfWall(zone, +key.slice(0, 4), +key.slice(4, 6), +key.slice(6, 8), +key.slice(9, 11), +key.slice(11, 13), +key.slice(13, 15));
const ymd = (s: string): [number, number, number] => [+s.slice(0, 4), +s.slice(4, 6), +s.slice(6, 8)];

/** Instants of the dates of the ORIGINAL rule, walked in the zone of the FILE; COUNT and UNTIL (an instant) applied on instants. */
function fileInstants(zone: string, rule: string, y: number, m: number, d: number, h: number, mi: number): number[] {
  const parts = rule.split(";");
  const count = parts.find((x) => x.startsWith("COUNT="))?.slice(6);
  const until = parts.find((x) => x.startsWith("UNTIL="))?.slice(6);
  const bare = parts.filter((x) => !x.startsWith("COUNT=") && !x.startsWith("UNTIL=")).join(";");
  let out = reference(bare, y, m, d, 11).map((s) => { const [a, b, c] = ymd(s); return instantOfWall(zone, a, b, c, h, mi); });
  if (until) out = out.filter((t) => t <= Date.UTC(+until.slice(0, 4), +until.slice(4, 6) - 1, +until.slice(6, 8), +until.slice(9, 11), +until.slice(11, 13), +until.slice(13, 15)));
  if (count) out = out.slice(0, +count);
  return out;
}

// ------------------------------------------------------------------ what Tide produced
interface Run { core: ReturnType<typeof newCore>; r: ReturnType<typeof importText>; id: string; uid: string }
let seq = 0;
function importSeries(zone: string, rule: string, y: number, m: number, d: number, h: number, mi: number, title: string, extra: string[] = [], more: string[][] = []): Run {
  const core = newCore();
  const uid = `a75-${++seq}@x`;
  const st = `${y}${p2(m)}${p2(d)}T${p2(h)}${p2(mi)}00`, en = `${y}${p2(m)}${p2(d)}T${p2(h)}${p2(mi + 30)}00`;
  const r = importText(core, cal(vevent(`UID:${uid}`, `DTSTART;TZID=${zone}:${st}`, `DTEND;TZID=${zone}:${en}`, `RRULE:${rule}`, `SUMMARY:${title}`, ...extra), ...more.map((l) => vevent(`UID:${uid}`, ...l))));
  expect(r.failed).toEqual([]);
  return { core, r, id: idOf(uid), uid };
}
/** Instants of the dates Tide would show for the stored series (device zone `dev`), or null when no series is stored. */
function tideInstants(run: Run, dev: string): number[] | null {
  const s = seriesRows(run.core);
  if (s.length === 0) return null;
  expect(s).toHaveLength(1);
  const row = eventRow(run.core, run.id);
  expect(row, "the appointment exists under its derived id").toBeDefined();
  const w = wallOf(dev, row.utc_start_ms);
  const startWall = `${w.y}-${p2(w.m)}-${p2(w.d)}T${p2(w.h)}:${p2(w.mi)}:${p2(w.s)}`;
  const keys = expandOccurrences({ series_id: s[0]!.series_id, base_start_wall: startWall, tz_id: dev, recurrence_rule: s[0]!.recurrence_rule }, `${w.y}0101T000000`, `${w.y + 12}1231T235959`);
  return keys.map((k) => keyInstant(dev, k));
}
/** A.7.5 a: same number of dates, each date the same instant or declared an hour off (c), never a day off; first date exact. */
function expectSameDates(want: number[], got: number[] | null): void {
  expect(got, "the appointment still repeats").not.toBeNull();
  expect(want.length, "the reference found dates (guards a vacuous case)").toBeGreaterThan(5);
  expect(got!.length, "the same number of dates").toBe(want.length);
  expect(got![0], "the first date is the same instant").toBe(want[0]);
  got!.forEach((t, i) => expect(Math.abs(t - want[i]!), `date ${i + 1}: same instant or an hour off, never a day`).toBeLessThanOrEqual(HOUR));
  expect(Math.abs(got![got!.length - 1]! - want[want.length - 1]!), "the same last date").toBeLessThanOrEqual(HOUR);
}
const byday = (run: Run): string[] => (/BYDAY=([^;]+)/.exec(seriesRows(run.core)[0]!.recurrence_rule)?.[1] ?? "").split(",").sort();

// ------------------------------------------------------------------ the reference itself (values from python3 zoneinfo)
describe("A.7.5 the reference helpers agree with python3 zoneinfo", () => {
  test("instants of wall clocks, and the dates of the file rules", () => {
    expect(instantOfWall(NY, 2027, 6, 14, 22, 0)).toBe(Date.UTC(2027, 5, 15, 2, 0));
    expect(instantOfWall(TOKYO, 2027, 6, 14, 2, 0)).toBe(Date.UTC(2027, 5, 13, 17, 0));
    expect(instantOfWall(NY, 2027, 11, 2, 9, 0)).toBe(Date.UTC(2027, 10, 2, 13, 0));
    expect(instantOfWall(NY, 2027, 11, 9, 9, 0)).toBe(Date.UTC(2027, 10, 9, 14, 0));
    expect(instantOfWall(BERLIN, 2027, 11, 2, 16, 0)).toBe(Date.UTC(2027, 10, 2, 15, 0));
    expect(instantOfWall(NY, 2028, 3, 14, 9, 0)).toBe(Date.UTC(2028, 2, 14, 13, 0));
    const f = fileInstants(NY, "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270831T020000Z", 2027, 6, 14, 22, 0);
    expect(f[0]).toBe(Date.UTC(2027, 5, 15, 2, 0));
    expect(f[f.length - 1]).toBe(Date.UTC(2027, 7, 31, 2, 0));
    const t = fileInstants(TOKYO, "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270829T170000Z", 2027, 6, 14, 2, 0);
    expect(t[t.length - 1]).toBe(Date.UTC(2027, 7, 29, 17, 0));
    expect(fileInstants(NY, "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=30", 2027, 6, 14, 22, 0)).toHaveLength(30);
  });
});

// ------------------------------------------------------------------ a) weekday moves
describe("A.7.5 a: BYDAY moves with the start's date", () => {
  const cases: Array<{ name: string; file: string; dev: string; rule: string; y: number; m: number; d: number; h: number; mi: number; days: string[]; hourOff: boolean }> = [
    { name: "forward: New York Monday 22:00 is Tuesday 04:00 on a Berlin device (several days)", file: NY, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=30", y: 2027, m: 6, d: 14, h: 22, mi: 0, days: ["SA", "TH", "TU"], hourOff: false },
    { name: "forward, every 2 weeks on Tuesday with WKST=SU", file: NY, dev: BERLIN, rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU;COUNT=20", y: 2027, m: 6, d: 15, h: 22, mi: 0, days: ["WE"], hourOff: true },
    { name: "backward: Tokyo Monday 02:00 is Sunday 19:00 on a Berlin device (several days)", file: TOKYO, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=24", y: 2027, m: 6, d: 14, h: 2, mi: 0, days: ["SU", "TU"], hourOff: false },
    { name: "backward, INTERVAL=3, one day", file: TOKYO, dev: BERLIN, rule: "FREQ=WEEKLY;INTERVAL=3;BYDAY=MO;COUNT=15", y: 2027, m: 6, d: 14, h: 2, mi: 0, days: ["SU"], hourOff: true },
    { name: "a day that does not move (New York Monday 09:00 is Monday 15:00 in Berlin)", file: NY, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO,TH;COUNT=20", y: 2027, m: 6, d: 14, h: 9, mi: 0, days: ["MO", "TH"], hourOff: false },
    { name: "COUNT keeps the number of dates (forward)", file: NY, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO,TU;COUNT=7", y: 2027, m: 6, d: 14, h: 22, mi: 0, days: ["TU", "WE"], hourOff: false },
    // 2027-06-14 22:00 EDT = 02:00Z on the 15th: the last file date is 2027-08-30 22:00 EDT = 2027-08-31T02:00Z. UNTIL is that instant.
    { name: "UNTIL keeps the same last date (forward)", file: NY, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270831T020000Z", y: 2027, m: 6, d: 14, h: 22, mi: 0, days: ["TU"], hourOff: false },
    { name: "UNTIL keeps the same last date (backward)", file: TOKYO, dev: BERLIN, rule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270829T170000Z", y: 2027, m: 6, d: 14, h: 2, mi: 0, days: ["SU"], hourOff: false },
  ];
  test("A.6 before A.7.5: every 2 weeks on Sunday and Monday with WKST=SU is a rule Tide does not support: one appointment, reported as repeat", () => {
    const run = importSeries(NY, "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU;COUNT=20", 2027, 6, 13, 22, 0, "Pair");
    expect(seriesRows(run.core)).toEqual([]);
    expect(eventRow(run.core, run.id).utc_start_ms).toBe(instantOfWall(NY, 2027, 6, 13, 22, 0));
    expect(lossTitles(run.r, "repeat")).toEqual(["Pair"]);
  });
  for (const c of cases) {
    test(`A.7.5 a: ${c.name}`, () => {
      setTz(c.dev);
      const run = importSeries(c.file, c.rule, c.y, c.m, c.d, c.h, c.mi, "Moved weekday");
      const got = tideInstants(run, c.dev);
      expect(got, "a rule that moves cleanly still repeats").not.toBeNull();
      expect(byday(run), "BYDAY moved by the number of days the start moved").toEqual(c.days);
      expectSameDates(fileInstants(c.file, c.rule, c.y, c.m, c.d, c.h, c.mi), got);
      // c: reported once, with the title, exactly when the independent reference finds a date that is an hour off
      const want = fileInstants(c.file, c.rule, c.y, c.m, c.d, c.h, c.mi);
      const off = want.some((t, i) => t !== got![i]);
      expect(off, "this case has dates after a clock change").toBe(c.hourOff);
      expect(lossTitles(run.r, "hour-off"), "A.7.5 c").toEqual(off ? ["Moved weekday"] : []);
      expect(lossTitles(run.r, "repeat")).toEqual([]);
      const n = changeCount(run.core);
      const r2 = importText(run.core, cal(vevent(`UID:${run.uid}`, `DTSTART;TZID=${c.file}:${c.y}${p2(c.m)}${p2(c.d)}T${p2(c.h)}${p2(c.mi)}00`, `DTEND;TZID=${c.file}:${c.y}${p2(c.m)}${p2(c.d)}T${p2(c.h)}${p2(c.mi + 30)}00`, `RRULE:${c.rule}`, "SUMMARY:Moved weekday")));
      expect(r2.failed).toEqual([]);
      expect(changeCount(run.core), "a second import writes 0 change records").toBe(n);
      expect(r2.unchanged, "counted as unchanged (the report names the file's UID)").toEqual([run.uid]);
    });
  }
  test("A.7.5 a: a shift across the week boundary: Saturday and Sunday of one week (WKST=MO, INTERVAL=2) move to Sunday and Monday, which are in different weeks", () => {
    // File New York, start Saturday 2027-06-12 22:00 EDT = Sunday 04:00 Berlin. BYDAY=SA,SU WKST=MO INTERVAL=2: the pair belongs to one week.
    // Moved by one day it would be SU,MO, and with WKST=MO those two days are in DIFFERENT weeks: the moved rule would select other dates.
    // Contract: either the moved rule selects the same dates, or the appointment is a single one reported as "repeat".
    setTz(BERLIN);
    const rule = "FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU;WKST=MO;COUNT=20";
    const run = importSeries(NY, rule, 2027, 6, 12, 22, 0, "Week boundary");
    const got = tideInstants(run, BERLIN);
    if (got === null) {
      expect(lossTitles(run.r, "repeat"), "single appointments are reported").toEqual(["Week boundary"]);
    } else {
      expectSameDates(fileInstants(NY, rule, 2027, 6, 12, 22, 0), got);
      expect(lossTitles(run.r, "repeat")).toEqual([]);
    }
  });
  test("A.7.5 a (why): the week-boundary rule above really selects different dates when only BYDAY is moved (guards the test above)", () => {
    const orig = reference("FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU;WKST=MO;COUNT=8", 2027, 6, 12).map((s) => s);
    const moved = reference("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=MO;COUNT=8", 2027, 6, 13);
    const shifted = orig.map((s) => { const [y, m, d] = ymd(s); return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10).replace(/-/g, ""); });
    expect(moved).not.toEqual(shifted);
  });
  // rules that cannot be moved
  const stays: Array<{ name: string; rule: string; y: number; m: number; d: number }> = [
    { name: "the first Monday of the month (1MO) moving to Tuesday", rule: "FREQ=MONTHLY;BYDAY=1MO;COUNT=12", y: 2027, m: 6, d: 7 },
    { name: "the last Friday of the month (-1FR) moving to Saturday", rule: "FREQ=MONTHLY;BYDAY=-1FR;COUNT=12", y: 2027, m: 6, d: 25 },
    { name: "monthly on the 31st moving to the 1st", rule: "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=12", y: 2027, m: 1, d: 31 },
  ];
  for (const c of stays) {
    test(`A.7.5 a: ${c.name}: a single appointment, reported as repeat`, () => {
      setTz(BERLIN);
      const run = importSeries(NY, c.rule, c.y, c.m, c.d, 22, 0, "Cannot move");
      expect(eventRow(run.core, run.id), "the appointment itself is imported").toBeDefined();
      expect(seriesRows(run.core), "no repeat rule is stored").toEqual([]);
      expect(lossTitles(run.r, "repeat")).toEqual(["Cannot move"]);
      // the single appointment keeps the instant of the file: 22:00 New York is the next day 04:00 in Berlin
      expect(eventRow(run.core, run.id)?.utc_start_ms).toBe(instantOfWall(NY, c.y, c.m, c.d, 22, 0));
      const n = changeCount(run.core);
      importText(run.core, cal(vevent(`UID:${run.uid}`, `DTSTART;TZID=${NY}:${c.y}${p2(c.m)}${p2(c.d)}T220000`, `DTEND;TZID=${NY}:${c.y}${p2(c.m)}${p2(c.d)}T223000`, `RRULE:${c.rule}`, "SUMMARY:Cannot move")));
      expect(changeCount(run.core), "a second import writes 0 change records").toBe(n);
    });
  }
  test("A.7.5 a: a monthly rule on the 10th that moves cleanly (to the 11th) still repeats", () => {
    setTz(BERLIN);
    const rule = "FREQ=MONTHLY;BYMONTHDAY=10;COUNT=30";
    const run = importSeries(NY, rule, 2027, 6, 10, 22, 0, "Monthly tenth");
    expect(seriesRows(run.core), "stored as a series").toHaveLength(1);
    expectSameDates(fileInstants(NY, rule, 2027, 6, 10, 22, 0), tideInstants(run, BERLIN));
    expect(lossTitles(run.r, "repeat")).toEqual([]);
  });
});

// ------------------------------------------------------------------ b) removed and changed dates in weeks with different clocks
describe("A.7.5 b: EXDATE and RECURRENCE-ID are matched in the zone of the file and written to the key of the SAME date", () => {
  // File New York, Tuesday 09:00, from 2027-10-19 (EDT). Berlin device: 15:00 CEST. Europe changes on 31 Oct, the US on 7 Nov.
  // python3 zoneinfo: 26 Oct 13:00Z = Berlin 15:00; 2 Nov 13:00Z = Berlin 14:00 (the stored 15:00 is an hour off); 9 Nov 14:00Z = 15:00.
  const base = "FREQ=WEEKLY;BYDAY=TU;COUNT=12";
  const fall = (extra: string[], more: string[][] = []) => importSeries(NY, base, 2027, 10, 19, 9, 0, "Fall series", extra, more);
  test("A.7.5 b: EXDATE on a date before, in and after the weeks with different clocks cancels the same date of the series", () => {
    setTz(BERLIN);
    const run = fall(["EXDATE;TZID=America/New_York:20271026T090000,20271102T090000", "EXDATE;TZID=America/New_York:20271109T090000"]);
    expect(overridesOf(run.core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20271026T150000", 1], ["20271102T150000", 1], ["20271109T150000", 1]]);
    expect(lossTitles(run.r, "removed-date"), "every removed date matched").toEqual([]);
    const n = changeCount(run.core);
    importText(run.core, cal(vevent(`UID:${run.uid}`, "DTSTART;TZID=America/New_York:20271019T090000", "DTEND;TZID=America/New_York:20271019T093000", `RRULE:${base}`, "SUMMARY:Fall series",
      "EXDATE;TZID=America/New_York:20271026T090000,20271102T090000", "EXDATE;TZID=America/New_York:20271109T090000")));
    expect(changeCount(run.core), "a second import writes 0 change records").toBe(n);
  });
  test("A.7.5 b: a changed date that only changes its time: the start follows from its real instant (2 Nov 11:00 EDT = 15:00Z = 16:00 CET; 9 Nov 10:00 EST = 15:00Z = 16:00 CET)", () => {
    setTz(BERLIN);
    const run = fall([], [
      ["RECURRENCE-ID;TZID=America/New_York:20271102T090000", "DTSTART;TZID=America/New_York:20271102T110000", "DTEND;TZID=America/New_York:20271102T113000", "SUMMARY:Changed in the odd week"],
      ["RECURRENCE-ID;TZID=America/New_York:20271109T090000", "DTSTART;TZID=America/New_York:20271109T100000", "DTEND;TZID=America/New_York:20271109T103000", "SUMMARY:Changed after"],
    ]);
    const o = overridesOf(run.core);
    expect(o.map((x) => [x.recurrence_id, x.cancelled, x.title])).toEqual([["20271102T150000", 0, "Changed in the odd week"], ["20271109T150000", 0, "Changed after"]]);
    expect(o.map((x) => [x.start_wall, x.end_wall])).toEqual([["2027-11-02T16:00", "2027-11-02T16:30"], ["2027-11-09T16:00", "2027-11-09T16:30"]]);
    // independent check of the hand values
    expect(instantOfWall(BERLIN, 2027, 11, 2, 16, 0)).toBe(instantOfWall(NY, 2027, 11, 2, 11, 0));
    expect(instantOfWall(BERLIN, 2027, 11, 9, 16, 0)).toBe(instantOfWall(NY, 2027, 11, 9, 10, 0));
    expect(lossTitles(run.r, "hour-off"), "c: reported once").toEqual(["Fall series"]);
  });
  test("A.7.5 b: spring weeks (US changes 12 Mar 2028, Europe 26 Mar): EXDATE and a changed date on 14 Mar (hour off) and 28 Mar", () => {
    setTz(BERLIN);
    // python3: 7 Mar 09:00 EST = 14:00Z = Berlin 15:00; 14 Mar 09:00 EDT = 13:00Z = Berlin 14:00 (stored 15:00 is an hour off); 28 Mar = 13:00Z = 15:00 CEST
    const rule = "FREQ=WEEKLY;BYDAY=TU;COUNT=8";
    const run = importSeries(NY, rule, 2028, 3, 7, 9, 0, "Spring series", ["EXDATE;TZID=America/New_York:20280314T090000"], [
      ["RECURRENCE-ID;TZID=America/New_York:20280328T090000", "DTSTART;TZID=America/New_York:20280328T110000", "DTEND;TZID=America/New_York:20280328T113000", "SUMMARY:Changed spring"],
    ]);
    const o = overridesOf(run.core);
    expect(o.map((x) => [x.recurrence_id, x.cancelled])).toEqual([["20280314T150000", 1], ["20280328T150000", 0]]);
    expect([o[1]!.start_wall, o[1]!.end_wall]).toEqual(["2028-03-28T17:00", "2028-03-28T17:30"]); // 11:00 EDT = 15:00Z = 17:00 CEST
    expect(instantOfWall(BERLIN, 2028, 3, 28, 17, 0)).toBe(instantOfWall(NY, 2028, 3, 28, 11, 0));
    expect(lossTitles(run.r, "hour-off")).toEqual(["Spring series"]);
  });
});

// ------------------------------------------------------------------ c, d) the report
describe("A.7.5 c and d: the report", () => {
  test("A.7.5 c: with different clock change days the series is reported once under 'timezone' with its title; it is still imported", () => {
    setTz(BERLIN);
    const run = importSeries(NY, "FREQ=WEEKLY;BYDAY=TU;COUNT=12", 2027, 10, 19, 9, 0, "Reported once");
    expect(lossOf(run.r, "hour-off")?.titles).toEqual(["Reported once"]);
    expect(lossOf(run.r, "hour-off")?.count).toBe(1);
    expect(seriesRows(run.core), "still imported as a series").toHaveLength(1);
  });
  const quiet: Array<{ name: string; dev: string; zone: string; utc?: boolean }> = [
    { name: "the same zone (Europe/Berlin file on a Berlin device)", dev: BERLIN, zone: BERLIN },
    { name: "Europe/Paris on a Berlin device (the two never differ)", dev: BERLIN, zone: "Europe/Paris" },
    { name: "'W. Europe Standard Time' on a Berlin device", dev: BERLIN, zone: "W. Europe Standard Time" },
    { name: "a UTC series on a UTC device", dev: "UTC", zone: "UTC", utc: true },
  ];
  for (const c of quiet) {
    test(`A.7.5 d: ${c.name}: nothing changes, nothing is reported`, () => {
      setTz(c.dev);
      const core = newCore();
      const uid = `a75d-${++seq}@x`;
      const text = cal(vevent(`UID:${uid}`,
        c.utc ? "DTSTART:20271019T090000Z" : `DTSTART;TZID=${c.zone}:20271019T090000`, c.utc ? "DTEND:20271019T093000Z" : `DTEND;TZID=${c.zone}:20271019T093000`,
        "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=12", "SUMMARY:Quiet", "EXDATE" + (c.utc ? ":20271102T090000Z" : `;TZID=${c.zone}:20271102T090000`)));
      const r = importText(core, text);
      expect(r.failed).toEqual([]);
      expect(Array.isArray(r.losses), "report.losses is a list (interface)").toBe(true);
      expect(r.losses, "nothing is reported").toEqual([]);
      const s = seriesRows(core);
      expect(s).toHaveLength(1);
      expect(/BYDAY=TU/.test(s[0]!.recurrence_rule), "the weekday is unchanged").toBe(true);
      expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([[c.utc ? "20271102T090000" : "20271102T090000", 1]]);
      const row = eventRow(core, idOf(uid));
      expect(row?.utc_start_ms).toBe(c.utc ? Date.UTC(2027, 9, 19, 9, 0) : instantOfWall(BERLIN, 2027, 10, 19, 9, 0));
      const n = changeCount(core);
      importText(core, text);
      expect(changeCount(core), "a second import writes 0 change records").toBe(n);
    });
  }
});
