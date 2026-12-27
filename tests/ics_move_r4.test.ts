// Calendar move, round 4 (DC-23 A.3.5, A.5 a to e, A.7.5 b, A.8, A.9.2, A.9.4, A.9.5, M13, M14; DC-18 A.6).
// Changed dates are seeded and compared in the form the WINDOW writes ("YYYY-MM-DDTHH:MM"), and judged by what the calendar
// SHOWS (expandSeriesEvents, as render() calls it) and by when a reminder rings (the real reminder runtime), never only by
// the stored string. Hand-written expected dates; ids computed with python3 (sha256 of "tide-ics-v1|<text>", version 8).
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { guardProcess, setTz, harness, useClock, cleanupDevices, L } from "./helpers/stepb_helpers.ts";
import {
  BERLIN, X4_NOW, alarm, cal, changeCount, cleanupCores, eventCount, eventRow, exportText, fullDump, idOf, importText, lossOf, lossTitles,
  meaning, newCore, overridesOf, range, remindersOf, serIdOf, seriesRows, shown, vevent, daysOf,
} from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(BERLIN);
afterAll(() => { cleanupCores(); cleanupDevices(); });
afterEach(() => setTz(BERLIN));

const base = (uid: string, title: string, extra: string[] = [], rule = "FREQ=WEEKLY;BYDAY=TU;COUNT=10") => [
  `UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000",
  `RRULE:${rule}`, `SUMMARY:${title}`, ...extra,
];
/** A changed date of a Berlin series: `rid` is the original start "YYYYMMDDTHHMMSS", `s`/`e` the new "YYYYMMDDTHHMMSS". */
const ovr = (uid: string, rid: string, s: string, e: string, title: string, extra: string[] = []) => [
  `UID:${uid}`, `RECURRENCE-ID;TZID=Europe/Berlin:${rid}`, `DTSTART;TZID=Europe/Berlin:${s}`, `DTEND;TZID=Europe/Berlin:${e}`, `SUMMARY:${title}`, ...extra,
];
const chip = (title: string, start: string, end: string, allDay = false) => ({ title, start, end, allDay });
const W = (start: string, end: string) => chip("Weekly", start, end);
const summer = range(2027, 6, 14, 2027, 8, 25);

// =============================================================================================
describe("M7 / M14 round trip of dates changed the way the window does it (A.5 a, DC-18 A.6)", () => {
  const sid = (core: ReturnType<typeof newCore>) => core.listSeries()[0]!.seriesId;
  // the series: Tuesday 09:00-09:30 from 2027-06-15, 10 dates (15 Jun .. 17 Aug)
  const expected = [
    W("2027-06-15T09:00", "2027-06-15T09:30"), W("2027-06-22T09:00", "2027-06-22T09:30"),
    chip("Same day", "2027-06-29T10:00", "2027-06-29T10:30"),
    chip("Another day", "2027-07-08T14:00", "2027-07-08T14:30"),
    chip("Past midnight", "2027-07-13T23:30", "2027-07-14T00:30"),
    chip("Title only", "2027-07-20T09:00", "2027-07-20T09:30"),
    W("2027-07-27T09:00", "2027-07-27T09:30"), W("2027-08-03T09:00", "2027-08-03T09:30"),
    W("2027-08-10T09:00", "2027-08-10T09:30"), W("2027-08-17T09:00", "2027-08-17T09:30"),
  ];
  /** The source Tide: dates changed exactly as the window writes them (full wall clocks). */
  function seedWindow() {
    const core = newCore("src");
    core.createEvent({ title: "Weekly", description: "", startMs: L(2027, 6, 15, 9, 0), endMs: L(2027, 6, 15, 9, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=10" });
    const s = sid(core);
    core.updateOccurrence(s, "20270629T090000", { title: "Same day", start_wall: "2027-06-29T10:00", end_wall: "2027-06-29T10:30" });
    core.updateOccurrence(s, "20270706T090000", { title: "Another day", start_wall: "2027-07-08T14:00", end_wall: "2027-07-08T14:30" });
    core.updateOccurrence(s, "20270713T090000", { title: "Past midnight", start_wall: "2027-07-13T23:30", end_wall: "2027-07-14T00:30" });
    core.updateOccurrence(s, "20270720T090000", { title: "Title only" });
    return core;
  }
  function seedFile() {
    const core = newCore("filesrc");
    importText(core, cal(
      vevent(...base("rt@x", "Weekly")),
      vevent(...ovr("rt@x", "20270629T090000", "20270629T100000", "20270629T103000", "Same day")),
      vevent(...ovr("rt@x", "20270706T090000", "20270708T140000", "20270708T143000", "Another day")),
      vevent(...ovr("rt@x", "20270713T090000", "20270713T233000", "20270714T003000", "Past midnight")),
      vevent(...ovr("rt@x", "20270720T090000", "20270720T090000", "20270720T093000", "Title only")),
    ));
    return core;
  }
  for (const [name, seed] of [["a Tide that holds the window's own form", seedWindow], ["a foreign file imported", seedFile]] as const) {
    test(`M14 / A.5 a: ${name}: the calendar shows the hand-written dates`, () => {
      const core = seed();
      expect(shown(core, ...summer)).toEqual(expected);
    });
    test(`M7 / M14 / DC-18 A.6: ${name}: export into an empty Tide shows the same dates; export into the source writes 0 change records`, () => {
      const src = seed();
      const file = exportText(src, X4_NOW);
      const dst = newCore("dst");
      const r = importText(dst, file);
      expect(r.failed).toEqual([]);
      expect(shown(dst, ...summer), "the calendar of the new Tide").toEqual(expected);
      expect(meaning(dst), "stored meaning equal").toEqual(meaning(src));
      const n = changeCount(src), dump = fullDump(src);
      const back = importText(src, file);
      expect(back.failed).toEqual([]);
      expect(changeCount(src), "export into the source writes 0 change records").toBe(n);
      expect(fullDump(src)).toBe(dump);
      // and the second import into the new Tide as well
      const m = changeCount(dst);
      importText(dst, file);
      expect(changeCount(dst)).toBe(m);
    });
  }
  test("M7 / M14: a whole-day series: title only, another day; the new Tide shows the same dates; 0 change records into the source", () => {
    const src = newCore("daysrc");
    src.createEvent({ title: "Day series", description: "", startMs: new Date(2027, 5, 20).getTime(), endMs: new Date(2027, 5, 20, 23, 59, 59, 999).getTime(), allDay: true, recurrenceRule: "FREQ=WEEKLY;COUNT=6" });
    const s = src.listSeries()[0]!.seriesId;
    src.updateOccurrence(s, "20270627T000000", { title: "Day title" });
    src.updateOccurrence(s, "20270704T000000", { title: "Day moved", start_wall: "2027-07-05T00:00" });
    const win = range(2027, 6, 14, 2027, 8, 1);
    const chips = shown(src, ...win);
    expect(chips.map((c) => [c.title, c.start.slice(0, 10), c.allDay])).toEqual([
      ["Day series", "2027-06-20", true], ["Day title", "2027-06-27", true], ["Day moved", "2027-07-05", true],
      ["Day series", "2027-07-11", true], ["Day series", "2027-07-18", true], ["Day series", "2027-07-25", true]]);
    const file = exportText(src, X4_NOW);
    const dst = newCore("daydst");
    expect(importText(dst, file).failed).toEqual([]);
    expect(shown(dst, ...win), "the calendar of the new Tide").toEqual(chips);
    const n = changeCount(src);
    importText(src, file);
    expect(changeCount(src)).toBe(n);
  });
});

// =============================================================================================
describe("M14 a reminder of a changed date rings at its new time (A.5 a, reminder tick harness)", () => {
  test("A.5 a: same day 22 Jun 14:00 and another day 30 Jun 16:00: each rings 15 minutes before its NEW start, never at the old time", async () => {
    setTz(BERLIN);
    const T0 = L(2027, 6, 14, 8, 0);
    const h = harness("r4rem", T0);
    const rt = await h.start();
    rt.tick();
    useClock(h);
    importText(h.dev.core, cal(
      vevent(...base("rr@x", "Ring", alarm("TRIGGER:-PT15M"), "FREQ=WEEKLY;BYDAY=TU;COUNT=4")),
      vevent(...ovr("rr@x", "20270622T090000", "20270622T140000", "20270622T143000", "Ring late")),
      vevent(...ovr("rr@x", "20270629T090000", "20270630T160000", "20270630T163000", "Ring next day")),
    ));
    expect(shown(h.dev.core, ...range(2027, 6, 14, 2027, 7, 14)).map((c) => c.start)).toEqual(["2027-06-15T09:00", "2027-06-22T14:00", "2027-06-30T16:00", "2027-07-06T09:00"]);
    for (const at of [L(2027, 6, 15, 8, 45), L(2027, 6, 22, 8, 45), L(2027, 6, 22, 13, 45), L(2027, 6, 29, 8, 45), L(2027, 6, 30, 15, 45), L(2027, 7, 6, 8, 45)]) h.around(rt, at);
    expect(h.delivered.map((f) => f.fire_at_ms), "exactly these four, none at an old time").toEqual([
      L(2027, 6, 15, 8, 45), L(2027, 6, 22, 13, 45), L(2027, 6, 30, 15, 45), L(2027, 7, 6, 8, 45)]);
    expect(h.delivered.every((f) => f.missed === false)).toBe(true);
  }, 300_000);
});

// =============================================================================================
describe("A.5 b a newer file: a changed date moves again, returns to normal, title back to normal", () => {
  const UID = "nb@x";
  const file = (ov: string[][]) => cal(vevent(...base(UID, "Weekly")), ...ov.map((o) => vevent(...o)));
  const at29 = (s: string, e: string, title: string) => ovr(UID, "20270629T090000", `20270629T${s}`, `20270629T${e}`, title);
  const jun29 = (core: ReturnType<typeof newCore>) => shown(core, ...range(2027, 6, 29, 2027, 6, 30));
  test("A.5 b: 10:00 -> moves again to 11:00 -> normal time with changed title -> normal title and time", () => {
    const core = newCore();
    importText(core, file([at29("100000", "103000", "Title X")]));
    expect(jun29(core)).toEqual([chip("Title X", "2027-06-29T10:00", "2027-06-29T10:30")]);
    importText(core, file([at29("110000", "113000", "Title Y")]));
    expect(jun29(core)).toEqual([chip("Title Y", "2027-06-29T11:00", "2027-06-29T11:30")]);
    importText(core, file([at29("110000", "113000", "Weekly")]));
    expect(jun29(core), "title back to normal").toEqual([chip("Weekly", "2027-06-29T11:00", "2027-06-29T11:30")]);
    importText(core, file([at29("090000", "093000", "Weekly")]));
    expect(jun29(core), "back to its normal time and title").toEqual([chip("Weekly", "2027-06-29T09:00", "2027-06-29T09:30")]);
    const n = changeCount(core);
    importText(core, file([at29("090000", "093000", "Weekly")]));
    expect(changeCount(core), "a second import writes 0 change records").toBe(n);
  });
  test("A.5 b: another day, then back to the same day", () => {
    const core = newCore();
    importText(core, file([ovr(UID, "20270629T090000", "20270701T150000", "20270701T153000", "Away")]));
    expect(shown(core, ...range(2027, 6, 28, 2027, 7, 3)).map((c) => [c.title, c.start])).toEqual([["Away", "2027-07-01T15:00"]]);
    importText(core, file([at29("100000", "103000", "Weekly")]));
    expect(shown(core, ...range(2027, 6, 28, 2027, 7, 3))).toEqual([chip("Weekly", "2027-06-29T10:00", "2027-06-29T10:30")]);
  });
  test("A.5 b: a date removed in Tide and changed in the file stays removed, and is reported", () => {
    const core = newCore();
    importText(core, file([]));
    expect(eventRow(core, idOf(UID)), "the appointment exists under its derived id").toBeDefined();
    core.updateOccurrence(serIdOf(idOf(UID)), "20270629T090000", { cancelled: true });
    const r = importText(core, file([at29("100000", "103000", "Title X")]));
    expect(jun29(core), "no chip").toEqual([]);
    expect(overridesOf(core).find((o) => o.recurrence_id === "20270629T090000")?.cancelled).toBe(1);
    expect([...lossTitles(r, "removed-date"), ...lossTitles(r, "changed-date")], "reported").not.toEqual([]);
  });
});

// =============================================================================================
describe("A.5 c what a changed date cannot hold is reported as 'changed-date' with its title; the rest is imported", () => {
  const day = (uid: string, extra: string[] = []) => [`UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART;VALUE=DATE:20270620", "DTEND;VALUE=DATE:20270621", "RRULE:FREQ=WEEKLY;COUNT=6", "SUMMARY:Day series", ...extra];
  const timedCases: Array<{ name: string; extra: string[] }> = [
    { name: "own notes different from the series", extra: ["DESCRIPTION:Own notes of this date"] },
    { name: "own place different from the series", extra: ["LOCATION:Room 7"] },
  ];
  for (const c of timedCases) {
    test(`A.5 c: ${c.name}`, () => {
      const core = newCore();
      const r = importText(core, cal(vevent(...base("cc@x", "Series")), vevent(...ovr("cc@x", "20270629T090000", "20270629T100000", "20270629T103000", "CC changed", c.extra))));
      expect(r.failed).toEqual([]);
      expect(lossOf(r, "changed-date")?.titles.length, "one entry under changed-date").toBe(1);
      expect(["CC changed", "Series"]).toContain(lossTitles(r, "changed-date")[0]);
      expect(shown(core, ...range(2027, 6, 29, 2027, 6, 30)), "the rest of the date is imported").toEqual([chip("CC changed", "2027-06-29T10:00", "2027-06-29T10:30")]);
    });
  }
  // CHANGED (DC-23 A.5 a and c): a whole-day date keeps its OWN length (start and end are written together); it is no longer
  // reported under "changed-date". Replaces "another length of a whole-day date is reported".
  test("A.5 a: a whole-day date with its own length keeps it, on exactly its days, and is not reported", () => {
    const core = newCore();
    const r = importText(core, cal(vevent(...day("cd@x")), vevent("UID:cd@x", "RECURRENCE-ID;VALUE=DATE:20270627", "DTSTART;VALUE=DATE:20270627", "DTEND;VALUE=DATE:20270630", "SUMMARY:CC long")));
    expect(r.failed).toEqual([]);
    expect(lossOf(r, "changed-date"), "not reported").toBeUndefined();
    expect(daysOf(core, ...range(2027, 6, 26, 2027, 7, 3)).filter((x) => x.startsWith("CC long"))).toEqual(["CC long|2027-06-27", "CC long|2027-06-28", "CC long|2027-06-29"]);
    const o = overridesOf(core).find((x) => x.recurrence_id.startsWith("20270627"))!;
    expect([o.start_wall !== null, o.end_wall !== null], "start and end are written together").toEqual([true, true]);
  });
  test("A.5 c: a switch from timed to whole-day leaves the date as the series has it", () => {
    const core = newCore();
    const r = importText(core, cal(vevent(...base("cs@x", "Series")), vevent("UID:cs@x", "RECURRENCE-ID;TZID=Europe/Berlin:20270629T090000", "DTSTART;VALUE=DATE:20270629", "DTEND;VALUE=DATE:20270630", "SUMMARY:CC switch")));
    expect(r.failed).toEqual([]);
    expect(lossOf(r, "changed-date")?.titles.length).toBe(1);
    const c = shown(core, ...range(2027, 6, 29, 2027, 6, 30));
    expect(c.map((x) => [x.start, x.end, x.allDay])).toEqual([["2027-06-29T09:00", "2027-06-29T09:30", false]]);
  });
  test("A.5 c: a switch from whole-day to timed leaves the date as the series has it", () => {
    const core = newCore();
    const r = importText(core, cal(vevent(...day("cw@x")), vevent("UID:cw@x", "RECURRENCE-ID;VALUE=DATE:20270627", "DTSTART;TZID=Europe/Berlin:20270627T100000", "DTEND;TZID=Europe/Berlin:20270627T110000", "SUMMARY:CC timed")));
    expect(r.failed).toEqual([]);
    expect(lossOf(r, "changed-date")?.titles.length).toBe(1);
    const c = shown(core, ...range(2027, 6, 27, 2027, 6, 28));
    expect(c.map((x) => [x.start, x.allDay])).toEqual([["2027-06-27T00:00", true]]);
  });
});

// =============================================================================================
describe("A.5 d a changed date without a series, or of a series Tide does not support", () => {
  test("A.5 d: an invitation to ONE date (TZID RECURRENCE-ID, no series anywhere) is one single appointment, derived from <UID>|<UTC instant>", () => {
    const core = newCore();
    const text = cal(vevent("UID:inv@x", "RECURRENCE-ID;TZID=Europe/Berlin:20270706T090000", "DTSTART;TZID=Europe/Berlin:20270706T110000", "DTEND;TZID=Europe/Berlin:20270706T113000", "SUMMARY:Invitation", ...alarm("TRIGGER:-PT10M")));
    const r = importText(core, text);
    expect(r.failed).toEqual([]);
    const id = "evt-596df7b4-4f7e-8812-8424-229f67699cc9"; // python3: sha256("tide-ics-v1|inv@x|20270706T070000Z")
    expect(idOf("inv@x|20270706T070000Z")).toBe(id);
    const row = eventRow(core, id);
    expect(row, "one appointment under the derived id").toBeDefined();
    expect([row?.title, row?.utc_start_ms, row?.utc_end_ms]).toEqual(["Invitation", Date.UTC(2027, 6, 6, 9, 0), Date.UTC(2027, 6, 6, 9, 30)]);
    expect(eventCount(core)).toBe(1);
    expect(seriesRows(core)).toEqual([]);
    expect(remindersOf(core, id).map((x) => x.minutes_before)).toEqual([10]);
    const n = changeCount(core);
    importText(core, text);
    expect(changeCount(core), "importing twice writes 0 change records").toBe(n);
  });
  test("A.5 d: an invitation with a DATE RECURRENCE-ID is derived from <UID>|<DATE>", () => {
    const core = newCore();
    importText(core, cal(vevent("UID:inv2@x", "RECURRENCE-ID;VALUE=DATE:20270706", "DTSTART;VALUE=DATE:20270706", "DTEND;VALUE=DATE:20270707", "SUMMARY:Day invitation")));
    const id = "evt-b31eeb46-cf21-81bd-9345-f827693fceb7"; // python3: sha256("tide-ics-v1|inv2@x|20270706")
    expect(idOf("inv2@x|20270706")).toBe(id);
    expect(eventRow(core, id)?.all_day).toBe(1);
  });
  test("A.5 d: a removed date without a series writes nothing", () => {
    const core = newCore();
    const n = changeCount(core);
    importText(core, cal(vevent("UID:gone@x", "RECURRENCE-ID;TZID=Europe/Berlin:20270706T090000", "DTSTART;TZID=Europe/Berlin:20270706T090000", "DTEND;TZID=Europe/Berlin:20270706T093000", "STATUS:CANCELLED", "SUMMARY:Gone")));
    expect(eventCount(core)).toBe(0);
    expect(changeCount(core)).toBe(n);
  });
  test("A.5 d: changed dates of a 'first Monday' rule: the first date's values go to the one appointment, the other date is its own appointment; twice writes 0", () => {
    const core = newCore();
    const text = cal(
      vevent("UID:fm@x", "DTSTART;TZID=Europe/Berlin:20270607T090000", "DTEND;TZID=Europe/Berlin:20270607T093000", "RRULE:FREQ=MONTHLY;BYDAY=1MO;COUNT=6", "SUMMARY:First Monday"),
      vevent("UID:fm@x", "RECURRENCE-ID;TZID=Europe/Berlin:20270607T090000", "DTSTART;TZID=Europe/Berlin:20270607T100000", "DTEND;TZID=Europe/Berlin:20270607T103000", "SUMMARY:First changed"),
      vevent("UID:fm@x", "RECURRENCE-ID;TZID=Europe/Berlin:20270705T090000", "DTSTART;TZID=Europe/Berlin:20270705T110000", "DTEND;TZID=Europe/Berlin:20270705T113000", "SUMMARY:July changed"),
    );
    const r = importText(core, text);
    expect(r.failed).toEqual([]);
    expect(seriesRows(core)).toEqual([]);
    expect(eventCount(core)).toBe(2);
    const first = eventRow(core, idOf("fm@x"));
    expect([first?.title, first?.utc_start_ms], "the first date's values").toEqual(["First changed", Date.UTC(2027, 5, 7, 8, 0)]);
    const july = "evt-a249ae35-0793-8ba8-8488-8868f5ac0596"; // python3: sha256("tide-ics-v1|fm@x|20270705T070000Z")
    expect(idOf("fm@x|20270705T070000Z")).toBe(july);
    expect([eventRow(core, july)?.title, eventRow(core, july)?.utc_start_ms]).toEqual(["July changed", Date.UTC(2027, 6, 5, 9, 0)]);
    expect(lossOf(r, "repeat"), "the repeat is reported").toBeDefined();
    const n = changeCount(core);
    importText(core, text);
    expect(changeCount(core), "importing twice writes 0 change records").toBe(n);
  });
});

// =============================================================================================
describe("A.5 e the file moves the series from 10:00 to 11:00; dates changed or removed only in Tide keep their change on the same day", () => {
  test("A.5 e / A.3.2: 12 Oct removed and 19 Oct renamed in Tide", () => {
    const core = newCore();
    const f = (h: string) => cal(vevent("UID:e-s@x", "DTSTART;TZID=Europe/Berlin:20271005T" + h + "0000", `DTEND;TZID=Europe/Berlin:20271005T${h}3000`, "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6", "SUMMARY:E series"));
    importText(core, f("10"));
    expect(eventRow(core, idOf("e-s@x")), "the appointment exists under its derived id").toBeDefined();
    const s = serIdOf(idOf("e-s@x"));
    core.updateOccurrence(s, "20271012T100000", { cancelled: true });
    core.updateOccurrence(s, "20271019T100000", { title: "Renamed" });
    const r = importText(core, f("11"));
    expect(r.failed).toEqual([]);
    expect(shown(core, ...range(2027, 10, 4, 2027, 11, 16))).toEqual([
      chip("E series", "2027-10-05T11:00", "2027-10-05T11:30"),
      chip("Renamed", "2027-10-19T11:00", "2027-10-19T11:30"),
      chip("E series", "2027-10-26T11:00", "2027-10-26T11:30"),
      chip("E series", "2027-11-02T11:00", "2027-11-02T11:30"),
      chip("E series", "2027-11-09T11:00", "2027-11-09T11:30"),
    ]);
    const n = changeCount(core);
    importText(core, f("11"));
    expect(changeCount(core), "a second import writes 0 change records").toBe(n);
  });
});

// =============================================================================================
describe("A.8 place and own notes", () => {
  const put = (core: ReturnType<typeof newCore>, uid: string, notes: string) =>
    core.createEventWithId(idOf(uid), { title: "Place", description: notes, startMs: Date.UTC(2027, 5, 15, 8, 0), endMs: Date.UTC(2027, 5, 15, 9, 0), allDay: false });
  const file = (uid: string, loc: string) => cal(vevent(`UID:${uid}`, "DTSTART;TZID=Europe/Berlin:20270615T100000", "DTEND;TZID=Europe/Berlin:20270615T110000", "SUMMARY:Place", `LOCATION:${loc}`));
  test("A.8: own notes survive a file that has only a place; a newer file with a new place replaces only the first line", () => {
    const core = newCore();
    put(core, "pl@x", "Own notes");
    importText(core, file("pl@x", "Room 1"));
    expect(eventRow(core, idOf("pl@x")).description).toBe("Location: Room 1\nOwn notes");
    importText(core, file("pl@x", "Room 2"));
    expect(eventRow(core, idOf("pl@x")).description, "replaced, not added twice, notes kept").toBe("Location: Room 2\nOwn notes");
    const n = changeCount(core);
    importText(core, file("pl@x", "Room 2"));
    expect(changeCount(core)).toBe(n);
  });
  test("A.8: an appointment without notes just gets the place line", () => {
    const core = newCore();
    put(core, "pl2@x", "");
    importText(core, file("pl2@x", "Room 1"));
    expect(eventRow(core, idOf("pl2@x")).description).toBe("Location: Room 1");
  });
});

// =============================================================================================
describe("A.3.5 an appointment cancelled as a whole", () => {
  const f = (cancelled: boolean) => cal(vevent("UID:cx@x", "DTSTART;TZID=Europe/Berlin:20270615T100000", "DTEND;TZID=Europe/Berlin:20270615T110000", "SUMMARY:Cancelled thing", ...(cancelled ? ["STATUS:CANCELLED"] : [])));
  test("A.3.5: not imported, and reported", () => {
    const core = newCore();
    const r = importText(core, f(true));
    expect(eventCount(core)).toBe(0);
    expect(r.created).toEqual([]);
    expect(JSON.stringify(r), "reported as cancelled").toMatch(/cancel/i);
  });
  test("A.3.5: already in Tide: it stays, unchanged, and the file's cancellation is reported", () => {
    const core = newCore();
    importText(core, f(false));
    const n = changeCount(core);
    const r = importText(core, f(true));
    expect(eventRow(core, idOf("cx@x"))?.title).toBe("Cancelled thing");
    expect(changeCount(core)).toBe(n);
    expect(JSON.stringify(r)).toMatch(/cancel/i);
  });
});

// =============================================================================================
describe("A.7.5 b dates 14 years after the start of a series from another zone", () => {
  test("A.7.5 b: EXDATE 2041-10-29 (hour-off week) and a changed date 2041-11-12 of a New York series on a Berlin device", () => {
    setTz(BERLIN);
    const core = newCore();
    // python3 zoneinfo: Tue 2041-10-29 09:00 EDT = 13:00Z = 14:00 CET (stored series time is 15:00: an hour off, declared);
    // Tue 2041-11-12 09:00 EST = 14:00Z = 15:00 CET; its new start 10:00 EST = 16:00 CET.
    const r = importText(core, cal(
      vevent("UID:far@x", "DTSTART;TZID=America/New_York:20271019T090000", "DTEND;TZID=America/New_York:20271019T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU", "SUMMARY:Far series", "EXDATE;TZID=America/New_York:20411029T090000"),
      vevent("UID:far@x", "RECURRENCE-ID;TZID=America/New_York:20411112T090000", "DTSTART;TZID=America/New_York:20411112T100000", "DTEND;TZID=America/New_York:20411112T103000", "SUMMARY:Far changed"),
    ));
    expect(r.failed).toEqual([]);
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled, o.title])).toEqual([["20411029T150000", 1, null], ["20411112T150000", 0, "Far changed"]]);
    expect(lossTitles(r, "removed-date"), "every removed date matched").toEqual([]);
    const c = shown(core, ...range(2041, 10, 28, 2041, 11, 14));
    expect(c.map((x) => [x.title, x.start, x.end])).toEqual([
      ["Far series", "2041-11-05T15:00", "2041-11-05T15:30"],
      ["Far changed", "2041-11-12T16:00", "2041-11-12T16:30"],
    ]);
  });
});

// =============================================================================================
describe("A.9.2, A.9.4, A.9.5, A.7.1 report and times", () => {
  const rText = (r: object): string => JSON.stringify(r);
  test("A.9.2: an appointment that fails counts once, with one reason in plain words and no UID", () => {
    const core = newCore();
    const r = importText(core, cal(
      vevent("UID:okf@x", "DTSTART:20270615T080000Z", "DTEND:20270615T090000Z", "SUMMARY:Fine"),
      vevent("UID:badf@x", "DTSTART:20270616T080000Z", "DTEND:20270616T090000Z", "SUMMARY:Too long", `DESCRIPTION:${"d".repeat(6000)}`),
    ));
    expect(r.failed).toHaveLength(1);
    expect(Array.isArray(r.unchanged), "report.unchanged is a list (interface)").toBe(true);
    const all = [...r.created, ...r.updated, ...r.unchanged];
    expect(all, "the failed one is not also counted as new").toHaveLength(1);
    expect(r.skipped.map((s) => s.uid)).not.toContain("badf@x");
    expect(r.failed[0]!.reason).toMatch(/notes are too long/i);
    expect(r.failed[0]!.reason).not.toMatch(/evt-|Error:|undefined|SQLITE|constraint/i);
    expect(new Set(r.failed.map((f) => f.uid)).size, "listed once").toBe(1);
  });
  test("A.9.2: an appointment left out (deleted in Tide) is named with its title and a reason", () => {
    const core = newCore();
    const f = cal(vevent("UID:lo@x", "DTSTART:20270615T080000Z", "DTEND:20270615T090000Z", "SUMMARY:Left out title"));
    importText(core, f);
    core.deleteEvent(idOf("lo@x"));
    const r = importText(core, f);
    expect(r.skipped).toHaveLength(1);
    expect(rText(r.skipped[0]!), "named with its title").toContain("Left out title");
    expect(r.skipped[0]!.reason.length).toBeGreaterThan(3);
  });
  test("A.9.4: a file that ends inside an appointment is reported as damaged", () => {
    const core = newCore();
    const text = ["BEGIN:VCALENDAR", "VERSION:2.0", ...vevent("UID:t1@x", "DTSTART:20270615T080000Z", "DTEND:20270615T090000Z", "SUMMARY:Complete"),
      "BEGIN:VEVENT", "UID:t2@x", "DTSTART:20270616T080000Z", "SUMMARY:Cut off"].join("\r\n");
    const r = importText(core, text);
    expect(rText(r)).toMatch(/damag/i);
  });
  test("A.9.4: an unclosed time zone block is reported as damaged", () => {
    const core = newCore();
    const text = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTIMEZONE", "TZID:Europe/Berlin", ...vevent("UID:t3@x", "DTSTART:20270615T080000Z", "DTEND:20270615T090000Z", "SUMMARY:After zone"), "END:VCALENDAR", ""].join("\r\n");
    expect(rText(importText(core, text))).toMatch(/damag/i);
  });
  test("A.9.5: a whole-day appointment whose DTEND equals its DTSTART is one day long", () => {
    const core = newCore();
    importText(core, cal(vevent("UID:eq@x", "DTSTART;VALUE=DATE:20270620", "DTEND;VALUE=DATE:20270620", "SUMMARY:Equal end")));
    const row = eventRow(core, idOf("eq@x"));
    expect([row?.start_date, row?.end_date]).toEqual(["2027-06-20", "2027-06-20"]);
    const c = shown(core, ...range(2027, 6, 19, 2027, 6, 23));
    expect(c.map((x) => [x.title, x.start.slice(0, 10), x.end.slice(0, 10)])).toEqual([["Equal end", "2027-06-20", "2027-06-20"]]);
  });
  test("A.7.1: a zone name with the prefix /mozilla.org/20050126_1/Europe/Berlin is Berlin time, not reported as unknown", () => {
    setTz("America/New_York");
    const core = newCore();
    const r = importText(core, cal(vevent("UID:moz@x", "DTSTART;TZID=/mozilla.org/20050126_1/Europe/Berlin:20270615T100000", "DTEND;TZID=/mozilla.org/20050126_1/Europe/Berlin:20270615T110000", "SUMMARY:Mozilla zone")));
    expect(eventRow(core, idOf("moz@x"))?.utc_start_ms).toBe(Date.UTC(2027, 5, 15, 8, 0));
    expect(lossOf(r, "timezone"), "not an unknown zone").toBeUndefined();
  });
});

// =============================================================================================
// M13: extreme INTERVAL and bulk series run in a CHILD process killed after a timeout: a hang FAILS the test.
describe("M13 hostile input in a child process with a kill timeout", () => {
  const dir = mkdtempSync(join(tmpdir(), "tide-m13-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const VITE_NODE = join(process.cwd(), "node_modules", ".bin", "vite-node");
  const CHILD = join(process.cwd(), "tests", "helpers", "ics_hang_child.ts");
  let seq = 0;
  async function child(job: Record<string, unknown>, ics: string | null, tz: string, killMs: number): Promise<Record<string, any>> {
    const jobPath = join(dir, `job${++seq}.json`);
    if (ics !== null) { const p = join(dir, `f${seq}.ics`); writeFileSync(p, ics); job.icsPath = p; }
    writeFileSync(jobPath, JSON.stringify(job));
    // Asynchronous: a blocking wait would stop this worker from answering the test runner.
    const r = await new Promise<{ killed: boolean; status: number | string; stdout: string; stderr: string }>((done) => {
      execFile(VITE_NODE, [CHILD, jobPath], { env: { ...process.env, TZ: tz }, encoding: "utf8", timeout: killMs, killSignal: "SIGKILL" },
        (err, stdout, stderr) => done({ killed: err?.killed ?? false, status: err === null ? 0 : (err.code ?? "killed"), stdout, stderr }));
    });
    expect(r.killed, `did not finish within ${killMs} ms (hang)`).toBe(false);
    expect(r.status, `child exit: ${r.stderr.slice(-400)}`).toBe(0);
    return JSON.parse(r.stdout.trim().split("\n").pop()!);
  }
  const FREQS = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const;
  const INTERVALS = [100000, 2147483647];
  for (const freq of FREQS) {
    for (const iv of INTERVALS) {
      const rule = `FREQ=${freq};INTERVAL=${iv}`;
      test(`M13: ${rule} alone`, async () => {
        const o = await child({ kind: "import" }, cal(vevent(...base(`iv-${freq}@x`, "Big interval", [], rule))), BERLIN, 25_000);
        expect(o.failed, JSON.stringify(o.failedReasons)).toBe(0);
        expect(o.events).toBe(1);
      }, 40_000);
      test(`M13: ${rule} with EXDATE`, async () => {
        const o = await child({ kind: "import" }, cal(vevent(...base(`ivx-${freq}@x`, "Big interval", ["EXDATE;TZID=Europe/Berlin:20270622T090000", "EXDATE;TZID=Europe/Berlin:20270615T090000"], rule))), BERLIN, 25_000);
        expect(o.failed, JSON.stringify(o.failedReasons)).toBe(0);
        expect(o.events).toBe(1);
      }, 40_000);
      test(`M13: ${rule} from another zone (New York file on a Berlin device)`, async () => {
        const lines = [`UID:ivz-${freq}@x`, "DTSTART;TZID=America/New_York:20270614T220000", "DTEND;TZID=America/New_York:20270614T223000", `RRULE:${rule}`, "SUMMARY:Big zone", "EXDATE;TZID=America/New_York:20270614T220000"];
        const o = await child({ kind: "import" }, cal(vevent(...lines)), BERLIN, 25_000);
        expect(o.failed, JSON.stringify(o.failedReasons)).toBe(0);
        expect(o.events).toBe(1);
      }, 40_000);
      test(`M13: ${rule} in the calendar expansion itself (stored by Tide, expanded over ten years)`, async () => {
        const o = await child({ kind: "expand", rule, startMs: Date.UTC(2027, 5, 15, 7, 0) }, null, BERLIN, 25_000);
        expect(typeof o.chips).toBe("number");
        expect(o.direct).toBeGreaterThanOrEqual(0);
      }, 40_000);
    }
  }
  const bulk = (n: number): string => cal(...Array.from({ length: n }, (_, i) => vevent(
    `UID:bulk-${i}@x`, `DTSTART;TZID=Europe/Berlin:20270615T090000`, `DTEND;TZID=Europe/Berlin:20270615T093000`,
    "RRULE:FREQ=DAILY;COUNT=400", `SUMMARY:Bulk ${i}`, "EXDATE;TZID=Europe/Berlin:20270701T090000")));
  test("M13: 4,000 daily series with one EXDATE each: bounded work, and the cost grows with the file size", async () => {
    const small = await child({ kind: "import", noChips: true }, bulk(1000), BERLIN, 120_000);
    const big = await child({ kind: "import", noChips: true }, bulk(4000), BERLIN, 240_000);
    expect(small.created).toBe(1000);
    expect(big.created).toBe(4000);
    expect(big.failed).toBe(0);
    expect(big.series).toBe(4000);
    console.log(`[M13 bulk] 1000 series ${small.ms} ms, 4000 series ${big.ms} ms`);
    expect(big.ms, "bounded").toBeLessThan(200_000);
    expect(big.ms, "grows with the file size, not with its square (4x the file, well under 16x the time)").toBeLessThan(small.ms * 10 + 5_000);
  }, 400_000);
});
