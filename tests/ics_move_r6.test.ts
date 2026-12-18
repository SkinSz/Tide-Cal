// Calendar move, round 6 (DC-23 A.2.6, A.3.6, A.3.7, A.4.6, A.5 a, A.7.5 a, A.8, A.9.1, A.9.6, A.9.7; DC-18 A.6).
// Judged by what the calendar shows: expandSeriesEvents and, for appointments that span days, the day filter that the
// month and week view use (daysOf in the helpers). Hand-written expectations; zone arithmetic with Intl only.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { guardProcess, setTz, L } from "./helpers/stepb_helpers.ts";
import {
  BERLIN, X4_NOW, alarm, cal, changeCount, cleanupCores, daysOf, eventCount, eventRow, exportText, fullDump, idOf, importText, lossOf, lossTitles, needLoss,
  newCore, overridesOf, range, remindersOf, serIdOf, seriesRows, shown, vevent,
} from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(BERLIN);
afterAll(cleanupCores);
afterEach(() => setTz(BERLIN));

const NY = "America/New_York", TOKYO = "Asia/Tokyo", SYDNEY = "Australia/Sydney";
const p2 = (n: number): string => String(n).padStart(2, "0");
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
const stampOf = (zone: string, ms: number): string => { const w = wallOf(zone, ms); return `${w.y}-${p2(w.m)}-${p2(w.d)}T${p2(w.h)}:${p2(w.mi)}`; };
const dayOfMs = (zone: string, ms: number): string => stampOf(zone, ms).slice(0, 10);
const utc = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
const chip = (title: string, start: string, end: string, allDay = false) => ({ title, start, end, allDay });

// =============================================================================================
describe("A.7.5 a UNTIL in the file's own zone keeps the last date, on four device zones and three UNTIL forms", () => {
  // Tuesday 09:00 from 2027-06-01 (the file's zone), the last date Tuesday 2027-08-31: 14 dates.
  const forms: Array<[string, (z: string) => string]> = [
    ["Google form (end of the local last day as UTC)", (z) => utc(instantOfWall(z, 2027, 8, 31, 23, 59, 59))],
    ["Outlook form (the start of the last date as UTC)", (z) => utc(instantOfWall(z, 2027, 8, 31, 9, 0))],
    ["date form", () => "20270831"],
  ];
  for (const dev of [NY, TOKYO, SYDNEY, BERLIN]) {
    for (const fz of new Set([dev, BERLIN])) {
      for (const [fname, until] of forms) {
        test(`A.7.5 a: device ${dev}, file zone ${fz}, ${fname}: the last date is 31 Aug, nothing after it; export round trip equal`, () => {
          setTz(dev);
          const core = newCore();
          const rule = `FREQ=WEEKLY;BYDAY=TU;UNTIL=${until(fz)}`;
          const text = cal(vevent("UID:until@x", `DTSTART;TZID=${fz}:20270601T090000`, `DTEND;TZID=${fz}:20270601T093000`, `RRULE:${rule}`, "SUMMARY:Until series"));
          const r = importText(core, text);
          expect(r.failed).toEqual([]);
          // independent expectation: the 14 Tuesdays 09:00 of the file zone, shown in the device zone
          const want: string[] = [];
          for (let k = 0; k < 14; k++) {
            const t = instantOfWall(fz, 2027, 6, 1 + 7 * k, 9, 0);
            want.push(stampOf(dev, t));
          }
          expect(want[13]!.slice(0, 10), "hand check: the last date").toBe(dayOfMs(dev, instantOfWall(fz, 2027, 8, 31, 9, 0)));
          const got = shown(core, ...range(2027, 5, 25, 2027, 10, 15)).map((c) => c.start);
          expect(got, "dates shown, last date exact").toEqual(want);
          // round trip through Tide's own export
          const file = exportText(core, X4_NOW);
          const dst = newCore();
          expect(importText(dst, file).failed).toEqual([]);
          expect(shown(dst, ...range(2027, 5, 25, 2027, 10, 15)).map((c) => c.start), "after the export round trip").toEqual(want);
          const n = changeCount(core);
          importText(core, file);
          expect(changeCount(core), "export into the source writes 0 change records").toBe(n);
          const m = changeCount(core);
          importText(core, text);
          expect(changeCount(core), "importing the file again writes 0 change records").toBe(m);
        });
      }
    }
  }
});

// =============================================================================================
describe("A.5 a whole-day dates: dragged in Tide, moved by a newer file, returned to normal; own length; round trip", () => {
  const day = (extra: string[] = []) => ["UID:wd@x", "DTSTAMP:20270101T000000Z", "DTSTART;VALUE=DATE:20270620", "DTEND;VALUE=DATE:20270621", "RRULE:FREQ=WEEKLY;COUNT=6", "SUMMARY:Day series", ...extra];
  const ovr = (s: string, e: string, title = "Day series") => ["UID:wd@x", "RECURRENCE-ID;VALUE=DATE:20270627", `DTSTART;VALUE=DATE:${s}`, `DTEND;VALUE=DATE:${e}`, `SUMMARY:${title}`];
  const on = (core: ReturnType<typeof newCore>, t: string): string[] => daysOf(core, ...range(2027, 6, 19, 2027, 7, 12)).filter((x) => x.startsWith(t)).map((x) => x.split("|")[1]!);
  test("A.5 a / A.5 b: dragged in Tide to 29 Jun; a newer file moves it to 1 Jul; then it returns to 27 Jun: visible on exactly the right days", () => {
    const core = newCore();
    importText(core, cal(vevent(...day())));
    expect(eventRow(core, idOf("wd@x")), "the appointment exists under its derived id").toBeDefined();
    const s = serIdOf(idOf("wd@x"));
    // what the window writes when a whole-day date is dragged: full wall clocks, end 23:59 of the last day
    core.updateOccurrence(s, "20270627T000000", { title: "Dragged", start_wall: "2027-06-29T00:00", end_wall: "2027-06-29T23:59" });
    expect(on(core, "Dragged"), "dragged in Tide").toEqual(["2027-06-29"]);
    importText(core, cal(vevent(...day()), vevent(...ovr("20270701", "20270702", "Moved by file"))));
    expect(on(core, "Moved by file")).toEqual(["2027-07-01"]);
    expect(on(core, "Dragged")).toEqual([]);
    expect(daysOf(core, ...range(2027, 6, 26, 2027, 6, 30)), "nothing on 27 to 29 June").toEqual([]);
    importText(core, cal(vevent(...day()), vevent(...ovr("20270627", "20270628"))));
    expect(on(core, "Day series")).toEqual(["2027-06-20", "2027-06-27", "2027-07-04", "2027-07-11"]);
    expect(on(core, "Moved by file")).toEqual([]);
    const n = changeCount(core);
    importText(core, cal(vevent(...day()), vevent(...ovr("20270627", "20270628"))));
    expect(changeCount(core)).toBe(n);
  });
  test("A.5 a: a whole-day date with its own length (3 days): import, export, round trip show the same three days", () => {
    const core = newCore();
    importText(core, cal(vevent(...day()), vevent(...ovr("20270627", "20270630", "Long date"))));
    const days = ["Long date|2027-06-27", "Long date|2027-06-28", "Long date|2027-06-29"];
    expect(daysOf(core, ...range(2027, 6, 19, 2027, 7, 12)).filter((x) => x.startsWith("Long date"))).toEqual(days);
    const file = exportText(core, X4_NOW);
    expect(file, "the exported changed date ends after its own 3 days").toMatch(/RECURRENCE-ID;VALUE=DATE:20270627\r\nDTSTART;VALUE=DATE:20270627\r\nDTEND;VALUE=DATE:20270630|DTEND;VALUE=DATE:20270630/);
    const dst = newCore();
    importText(dst, file);
    expect(daysOf(dst, ...range(2027, 6, 19, 2027, 7, 12)), "the new Tide draws the same days").toEqual(daysOf(core, ...range(2027, 6, 19, 2027, 7, 12)));
    const n = changeCount(core);
    importText(core, file);
    expect(changeCount(core), "export into the source writes 0 change records").toBe(n);
  });
});

// =============================================================================================
describe("A.2.6 a date that became its own appointment (DC-12 R1) is known by its id", () => {
  test("A.2.6: rule changed in Tide so that the changed date becomes its own appointment; export; import into the same Tide changes nothing", () => {
    const core = newCore();
    core.createEvent({ title: "Weekly", description: "", startMs: L(2027, 6, 15, 9, 0), endMs: L(2027, 6, 15, 9, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=10" });
    const sid = core.listSeries()[0]!.seriesId;
    // 22 Jun is the second date; every 2 weeks (15 Jun, 29 Jun, ...) no longer includes it: it becomes its own appointment
    core.updateOccurrence(sid, "20270622T090000", { title: "Own date", start_wall: "2027-06-22T10:00", end_wall: "2027-06-22T10:30" });
    const res = core.updateSeriesRule(sid, "FREQ=WEEKLY;BYDAY=TU;INTERVAL=2;COUNT=10");
    expect(res.separated, "precondition: the date became its own appointment").toBeGreaterThan(0);
    const count = eventCount(core);
    const before = daysOf(core, ...range(2027, 6, 14, 2027, 8, 20));
    expect(before.filter((x) => x.startsWith("Own date")), "precondition: it is still shown once").toEqual(["Own date|2027-06-22"]);
    const file = exportText(core, X4_NOW);
    const n = changeCount(core), dump = fullDump(core);
    const r = importText(core, file);
    expect(r.failed).toEqual([]);
    expect(r.created, "nothing new").toEqual([]);
    expect(eventCount(core)).toBe(count);
    expect(changeCount(core), "0 change records").toBe(n);
    expect(fullDump(core)).toBe(dump);
    expect(daysOf(core, ...range(2027, 6, 14, 2027, 8, 20))).toEqual(before);
  });
});

// =============================================================================================
describe("A.3.7 a newer file moves the days of a series or ends it early; dates that no longer fit", () => {
  const tue = (uid: string, extra: string[] = [], rule = "FREQ=WEEKLY;BYDAY=TU;COUNT=6") => [`UID:${uid}`, "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", `RRULE:${rule}`, "SUMMARY:Series", ...extra];
  const wed = (uid: string, extra: string[] = []) => [`UID:${uid}`, "DTSTART;TZID=Europe/Berlin:20270616T090000", "DTEND;TZID=Europe/Berlin:20270616T093000", "RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=6", "SUMMARY:Series", ...extra];
  const ch = (uid: string, rid: string, s: string, e: string, title: string) => [`UID:${uid}`, `RECURRENCE-ID;TZID=Europe/Berlin:${rid}`, `DTSTART;TZID=Europe/Berlin:${s}`, `DTEND;TZID=Europe/Berlin:${e}`, `SUMMARY:${title}`];
  const win = range(2027, 6, 14, 2027, 8, 1);
  test("A.3.7: Tuesday to Wednesday, a changed date in BOTH files with the same start, end and title: shown once", () => {
    const core = newCore();
    importText(core, cal(vevent(...tue("m7@x")), vevent(...ch("m7@x", "20270629T090000", "20270629T100000", "20270629T103000", "Changed X"))));
    const r = importText(core, cal(vevent(...wed("m7@x")), vevent(...ch("m7@x", "20270630T090000", "20270629T100000", "20270629T103000", "Changed X"))));
    expect(r.failed).toEqual([]);
    const c = shown(core, ...win);
    expect(c.filter((x) => x.title === "Changed X"), "shown once").toEqual([chip("Changed X", "2027-06-29T10:00", "2027-06-29T10:30")]);
    expect(c.filter((x) => x.title === "Series").map((x) => x.start.slice(0, 10)), "the series now runs on Wednesdays").toEqual(["2027-06-16", "2027-06-23", "2027-07-07", "2027-07-14", "2027-07-21"]);
    const n = changeCount(core);
    importText(core, cal(vevent(...wed("m7@x")), vevent(...ch("m7@x", "20270630T090000", "20270629T100000", "20270629T103000", "Changed X"))));
    expect(changeCount(core)).toBe(n);
  });
  test("A.3.7: the old changed date differs from the one in the new file: it becomes its own appointment, is reported as 'kept-date', and both are shown once", () => {
    const core = newCore();
    importText(core, cal(vevent(...tue("m7b@x")), vevent(...ch("m7b@x", "20270629T090000", "20270629T100000", "20270629T103000", "Old change"))));
    const r = importText(core, cal(vevent(...wed("m7b@x")), vevent(...ch("m7b@x", "20270630T090000", "20270630T110000", "20270630T113000", "New change"))));
    const c = shown(core, ...win);
    expect(c.filter((x) => x.title === "Old change"), "kept once").toEqual([chip("Old change", "2027-06-29T10:00", "2027-06-29T10:30")]);
    expect(c.filter((x) => x.title === "New change")).toEqual([chip("New change", "2027-06-30T11:00", "2027-06-30T11:30")]);
    expect(lossTitles(r, "kept-date")).toContain("Old change");
  });
  test("A.3.7: a date changed only in Tide is kept when the file moves the days, and reported as 'kept-date'", () => {
    const core = newCore();
    importText(core, cal(vevent(...tue("m7c@x"))));
    expect(eventRow(core, idOf("m7c@x")), "the appointment exists under its derived id").toBeDefined();
    core.updateOccurrence(serIdOf(idOf("m7c@x")), "20270629T090000", { title: "Mine", start_wall: "2027-06-29T10:00", end_wall: "2027-06-29T10:30" });
    const r = importText(core, cal(vevent(...wed("m7c@x"))));
    const c = shown(core, ...win);
    expect(c.filter((x) => x.title === "Mine"), "kept, shown once").toEqual([chip("Mine", "2027-06-29T10:00", "2027-06-29T10:30")]);
    expect(lossTitles(r, "kept-date")).toContain("Mine");
  });
  test("A.3.7: 'this and following' split: the file ends the old series early and the NEW series carries the changed date: shown once", () => {
    const core = newCore();
    importText(core, cal(vevent(...tue("sp@x")), vevent(...ch("sp@x", "20270629T090000", "20270629T100000", "20270629T103000", "Changed X"))));
    const r = importText(core, cal(
      vevent(...tue("sp@x", [], "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270622")),
      vevent("UID:sp2@x", "DTSTART;TZID=Europe/Berlin:20270629T090000", "DTEND;TZID=Europe/Berlin:20270629T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4", "SUMMARY:Series"),
      vevent(...ch("sp2@x", "20270629T090000", "20270629T100000", "20270629T103000", "Changed X")),
    ));
    expect(r.failed).toEqual([]);
    const c = shown(core, ...win);
    expect(c.filter((x) => x.title === "Changed X"), "shown once").toEqual([chip("Changed X", "2027-06-29T10:00", "2027-06-29T10:30")]);
    expect(c.filter((x) => x.title === "Series").map((x) => x.start.slice(0, 10))).toEqual(["2027-06-15", "2027-06-22", "2027-07-06", "2027-07-13", "2027-07-20"]);
  });
});

// =============================================================================================
describe("A.3.6 Tide has a series and the newer file has no (usable) repeat rule: the repeat stays, reported as 'repeat-kept'", () => {
  const tue = ["UID:rk@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6", "SUMMARY:Series"];
  const cases: Array<[string, string[]]> = [
    ["the file has no repeat rule", ["UID:rk@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "SUMMARY:Renamed single"]],
    ["the file has a rule Tide does not support (first Tuesday)", ["UID:rk@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "RRULE:FREQ=MONTHLY;BYDAY=1TU", "SUMMARY:Renamed single"]],
  ];
  for (const [name, lines] of cases) {
    test(`A.3.6: ${name}: the repeat stays, the title is taken over, reported as repeat-kept`, () => {
      const core = newCore();
      importText(core, cal(vevent(...tue)));
      const before = shown(core, ...range(2027, 6, 14, 2027, 8, 1)).map((c) => c.start);
      const r = importText(core, cal(vevent(...lines)));
      expect(r.failed).toEqual([]);
      expect(seriesRows(core), "the repeat stays").toHaveLength(1);
      expect(shown(core, ...range(2027, 6, 14, 2027, 8, 1)).map((c) => c.start), "the same dates").toEqual(before);
      expect(eventRow(core, idOf("rk@x"))?.title, "the other fields are taken over").toBe("Renamed single");
      expect(lossTitles(r, "repeat-kept")).toEqual(["Renamed single"]);
      expect(lossOf(r, "repeat"), "it is NOT reported as 'no longer repeats'").toBeUndefined();
    });
  }
});

// =============================================================================================
describe("A.8 a place with two lines and no notes, imported four times", () => {
  test("A.8: 'Room 1' and 'Building 2' become ONE line; the second to fourth import write 0 change records", () => {
    const core = newCore();
    const text = cal(vevent("UID:two@x", "DTSTART;TZID=Europe/Berlin:20270615T100000", "DTEND;TZID=Europe/Berlin:20270615T110000", "SUMMARY:Two lines", "LOCATION:Room 1\\nBuilding 2"));
    importText(core, text);
    expect(eventRow(core, idOf("two@x"))?.description).toBe("Location: Room 1, Building 2");
    const n = changeCount(core);
    for (let i = 0; i < 3; i++) {
      const r = importText(core, text);
      expect(r.unchanged, `import ${i + 2}`).toEqual(["two@x"]);
      expect(changeCount(core), `import ${i + 2} writes 0 change records`).toBe(n);
    }
    expect(eventRow(core, idOf("two@x"))?.description).toBe("Location: Room 1, Building 2");
  });
});

// =============================================================================================
describe("DC-18 A.6 a weekly series that spans days: Friday 10:00 to Sunday 12:00", () => {
  test("A.6: one date renamed only: after the round trip every date is still 50 hours long", () => {
    const core = newCore();
    core.createEvent({ title: "Weekend", description: "", startMs: L(2027, 6, 18, 10, 0), endMs: L(2027, 6, 20, 12, 0), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=FR;COUNT=4" });
    core.updateOccurrence(core.listSeries()[0]!.seriesId, "20270625T100000", { title: "Renamed only" });
    const file = exportText(core, X4_NOW);
    expect(file, "the renamed date ends on Sunday 27 June 12:00").toContain("DTEND;TZID=Europe/Berlin:20270627T120000");
    const dst = newCore();
    expect(importText(dst, file).failed).toEqual([]);
    const chips = shown(dst, ...range(2027, 6, 14, 2027, 7, 20));
    expect(chips.map((c) => c.title)).toEqual(["Weekend", "Renamed only", "Weekend", "Weekend"]);
    for (const c of chips) expect((Date.parse(c.end + ":00Z") - Date.parse(c.start + ":00Z")) / 3_600_000, `${c.title} ${c.start}`).toBe(50);
    expect(shown(core, ...range(2027, 6, 14, 2027, 7, 20))).toEqual(chips);
  });
});

// =============================================================================================
describe("keyOf day shift: a New York Monday 22:00 series on a Berlin device with a removed and a changed date", () => {
  test("A.7.5 a, b: the removed and the changed date are shown on the right days", () => {
    setTz(BERLIN);
    const core = newCore();
    const r = importText(core, cal(
      vevent("UID:ky@x", "DTSTART;TZID=America/New_York:20270614T220000", "DTEND;TZID=America/New_York:20270614T223000", "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=8", "SUMMARY:NY series", "EXDATE;TZID=America/New_York:20270621T220000"),
      vevent("UID:ky@x", "RECURRENCE-ID;TZID=America/New_York:20270628T220000", "DTSTART;TZID=America/New_York:20270628T230000", "DTEND;TZID=America/New_York:20270628T233000", "SUMMARY:NY changed"),
    ));
    expect(r.failed).toEqual([]);
    // python3 zoneinfo: Mon 14 Jun 22:00 EDT = Tue 15 Jun 04:00 CEST; the removed date Mon 21 Jun = Tue 22 Jun 04:00;
    // the changed date Mon 28 Jun 23:00 EDT = Tue 29 Jun 05:00 CEST.
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20270622T040000", 1], ["20270629T040000", 0]]);
    expect(shown(core, ...range(2027, 6, 14, 2027, 8, 10))).toEqual([
      chip("NY series", "2027-06-15T04:00", "2027-06-15T04:30"),
      chip("NY changed", "2027-06-29T05:00", "2027-06-29T05:30"),
      chip("NY series", "2027-07-06T04:00", "2027-07-06T04:30"),
      chip("NY series", "2027-07-13T04:00", "2027-07-13T04:30"),
      chip("NY series", "2027-07-20T04:00", "2027-07-20T04:30"),
      chip("NY series", "2027-07-27T04:00", "2027-07-27T04:30"),
      chip("NY series", "2027-08-03T04:00", "2027-08-03T04:30"),
    ]);
  });
});

// =============================================================================================
describe("A.4.6 a changed date without an alarm, A.9.1, A.9.7", () => {
  const tue = (alarmLines: string[]) => ["UID:al@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6", "SUMMARY:Alarm series", ...alarmLines];
  const ch = (rid: string, title: string, alarmLines: string[]) => ["UID:al@x", `RECURRENCE-ID;TZID=Europe/Berlin:${rid}`, `DTSTART;TZID=Europe/Berlin:${rid.slice(0, 9)}100000`, `DTEND;TZID=Europe/Berlin:${rid.slice(0, 9)}103000`, `SUMMARY:${title}`, ...alarmLines];
  test("A.4.6: a changed date without an alarm, and no other changed date has one: not reported", () => {
    const r = importText(newCore(), cal(vevent(...tue(alarm("TRIGGER:-PT15M"))), vevent(...ch("20270622T090000", "No alarm", []))));
    expect(lossOf(r, "reminder"), "not reported").toBeUndefined();
  });
  test("A.4.6: all changed dates carry the series' alarm: not reported", () => {
    const r = importText(newCore(), cal(vevent(...tue(alarm("TRIGGER:-PT15M"))), vevent(...ch("20270622T090000", "Same", alarm("TRIGGER:-PT15M")))));
    expect(lossOf(r, "reminder")).toBeUndefined();
  });
  test("A.4.6 exception: another changed date in the file does carry a different alarm: the difference is reported", () => {
    const r = importText(newCore(), cal(vevent(...tue(alarm("TRIGGER:-PT15M"))), vevent(...ch("20270622T090000", "No alarm", [])), vevent(...ch("20270629T090000", "Own alarm", alarm("TRIGGER:-PT60M")))));
    expect(needLoss(r, "reminder").titles.length, "reported").toBeGreaterThan(0);
  });
  test("A.9.1 / A.9.7: an additional single date (RDATE) is reported as 'extra-date'; an unknown property as 'other'", () => {
    const core = newCore();
    const r = importText(core, cal(vevent("UID:rd@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6", "RDATE;TZID=Europe/Berlin:20270701T090000", "SUMMARY:Extra date"),
      vevent("UID:un@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "SUMMARY:Unknown prop", "FOO-BAR:1")));
    expect(lossTitles(r, "extra-date")).toEqual(["Extra date"]);
    expect(lossTitles(r, "other")).toEqual(["Unknown prop"]);
    expect(lossOf(r, "repeat")).toBeUndefined();
  });
  test("A.9.7: a first date that does not fit its own rule is reported as 'first-date'", () => {
    const core = newCore();
    // Monday 2027-06-14 with a rule that selects Tuesdays only
    const r = importText(core, cal(vevent("UID:fd@x", "DTSTART;TZID=Europe/Berlin:20270614T090000", "DTEND;TZID=Europe/Berlin:20270614T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4", "SUMMARY:Odd first")));
    expect(lossTitles(r, "first-date")).toEqual(["Odd first"]);
  });
  test("A.9.6: a 1 MB title: the import ends, counted once (the window cuts the title, see ics_move_dialog)", () => {
    const core = newCore();
    const r = importText(core, cal(vevent("UID:big@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", `SUMMARY:${"T".repeat(1_000_000)}`)));
    expect(r.failed.length + r.created.length, "counted once").toBe(1);
  });
});

// =============================================================================================
describe("A.10 M13 40,000 different unknown properties in one VEVENT (child process, kill timeout)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tide-r6-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  test("M13: bounded time, no crash, the appointment is imported", async () => {
    const props = Array.from({ length: 40_000 }, (_, i) => `ZZPROP${i}:value ${i}`);
    const icsPath = join(dir, "many.ics");
    writeFileSync(icsPath, cal(vevent("UID:props@x", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "SUMMARY:Many properties", ...props)));
    const jobPath = join(dir, "job.json");
    writeFileSync(jobPath, JSON.stringify({ kind: "import", icsPath, noChips: true }));
    const vite = join(process.cwd(), "node_modules", ".bin", "vite-node");
    const out = await new Promise<{ error: Error | null; stdout: string; stderr: string }>((res) => {
      execFile(vite, [join(process.cwd(), "tests", "helpers", "ics_hang_child.ts"), jobPath], { env: { ...process.env, TZ: BERLIN }, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => res({ error, stdout, stderr }));
    });
    expect(out.error, `child failed or was killed after 60 s (hang): ${out.stderr.slice(-300)}`).toBeNull();
    const o = JSON.parse(out.stdout.trim().split("\n").pop()!);
    expect(o.failed).toBe(0);
    expect(o.events).toBe(1);
    expect(o.ms, "bounded").toBeLessThan(50_000);
  }, 90_000);
});
