// TD-129: the calendar must show each occurrence of a repeating appointment in whatever view contains it, not only in
// the view holding the first date. The stored row of a series is its FIRST occurrence; list_events (range) used to
// return only rows whose own first date overlapped the range.
//   * Section A: the load step (EventCore.listEvents + sidecar list_events) on a real SQLite database.
//   * Section B: the whole calendar path on the same real database: load for the view range -> list_series ->
//     expandSeriesEvents (the function render() calls) -> chips.
//   * Section C: MUST-NOT guards (pass on the base AND after the fix): ended series, plain events, cancelled/edited
//     occurrences. They stop an over-correction (e.g. the base-chip fallback showing an ended series).
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { makeDispatcher } from "../src/persistence/bridges/sidecar_server.ts";
import { expandSeriesEvents } from "../frontend/calendar.ts";
import type { CalendarEvent } from "../frontend/store.ts";

let dir: string;
let core: EventCore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tide-td129-"));
  core = new EventCore(join(dir, "tide.db"), "test-device");
});
afterEach(() => {
  core.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const L = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();
type Range = { from: Date; to: Date };
const month = (y: number, mo: number): Range => ({ from: new Date(y, mo - 1, 1), to: new Date(y, mo, 1) });

function makeSeries(title: string, y: number, mo: number, d: number, rule: string, h = 9): CalendarEvent {
  return core.createEvent({ title, description: "", startMs: L(y, mo, d, h), endMs: L(y, mo, d, h + 1), allDay: false, recurrenceRule: rule });
}
const listed = (r: Range): string[] => core.listEvents({ fromMs: r.from.getTime(), toMs: r.to.getTime() }).map((e) => e.id);
/** The calendar's own path: load for the view range, then expand exactly as render() does. */
function chips(r: Range): CalendarEvent[] {
  const evs = core.listEvents({ fromMs: r.from.getTime(), toMs: r.to.getTime() });
  return expandSeriesEvents(evs, core.listSeries(), r.from, r.to);
}
const starts = (cs: CalendarEvent[]): number[] => cs.map((c) => c.startMs).sort((a, b) => a - b);

describe("TD-129 A: the range load returns a series that began before the range and has occurrences in it", () => {
  test("yearly (the owner's birthday, 2026-11-26 09:00, UNTIL=20301126): returned for the Nov 2027 view", () => {
    const ev = makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20301126");
    expect(listed(month(2027, 11))).toContain(ev.id);
  });
  test("daily without an end, started in January: returned for the March view", () => {
    const ev = makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY");
    expect(listed(month(2027, 3))).toContain(ev.id);
  });
  test("daily with UNTIL inside the view (ends 20 March): returned for the March view", () => {
    const ev = makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY;UNTIL=20270320");
    expect(listed(month(2027, 3))).toContain(ev.id);
  });
  test("daily with UNTIL after the view: returned", () => {
    const ev = makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY;UNTIL=20271231");
    expect(listed(month(2027, 3))).toContain(ev.id);
  });
  test("daily with COUNT reaching into the view (100 days from 10 Jan): returned for March", () => {
    const ev = makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY;COUNT=100");
    expect(listed(month(2027, 3))).toContain(ev.id);
  });
  test("weekly BYDAY=MO,WE from January: returned for the August view", () => {
    const ev = makeSeries("Weekly", 2027, 1, 11, "FREQ=WEEKLY;BYDAY=MO,WE");
    expect(listed(month(2027, 8))).toContain(ev.id);
  });
  test("monthly from 15 January: returned for the June view", () => {
    const ev = makeSeries("Monthly", 2027, 1, 15, "FREQ=MONTHLY");
    expect(listed(month(2027, 6))).toContain(ev.id);
  });
  test("a series that started before the range is also returned through the sidecar op list_events", () => {
    const ev = makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY");
    const r = month(2027, 11);
    const out = makeDispatcher(core)("list_events", { from_ms: r.from.getTime(), to_ms: r.to.getTime() }) as CalendarEvent[];
    expect(out.map((e) => e.id)).toContain(ev.id);
  });
  test("the returned row is still the series' stored first occurrence (the load does not rewrite dates)", () => {
    const ev = makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY");
    const row = core.listEvents({ fromMs: month(2027, 11).from.getTime(), toMs: month(2027, 11).to.getTime() }).find((e) => e.id === ev.id);
    expect(row?.startMs).toBe(L(2026, 11, 26, 9));
  });
});

describe("TD-129 B: end to end, load -> expandSeriesEvents -> chips in the later view", () => {
  test("owner's birthday series: the Nov 2027 view shows exactly one chip, on 2027-11-26 09:00", () => {
    makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20301126");
    const cs = chips(month(2027, 11));
    expect(starts(cs)).toEqual([L(2027, 11, 26, 9)]);
    expect(cs[0]!.endMs - cs[0]!.startMs).toBe(3_600_000);
    expect(cs[0]!.title).toBe("Birthday");
  });
  test("the same birthday series: the Nov 2030 view (UNTIL day, inclusive) shows one chip; the Nov 2031 view shows none", () => {
    makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20301126");
    expect(starts(chips(month(2030, 11)))).toEqual([L(2030, 11, 26, 9)]);
    expect(chips(month(2031, 11))).toEqual([]);
  });
  test("the first view (Nov 2026) still shows exactly one chip, and a month without a date (Dec 2027) none", () => {
    makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20301126");
    expect(starts(chips(month(2026, 11)))).toEqual([L(2026, 11, 26, 9)]);
    expect(chips(month(2027, 12))).toEqual([]);
  });
  test("daily series from 10 Jan: the March view has one chip per day (31)", () => {
    makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY");
    const cs = chips(month(2027, 3));
    expect(cs).toHaveLength(31);
    expect(cs[0]!.startMs).toBe(L(2027, 3, 1, 9));
    expect(cs[30]!.startMs).toBe(L(2027, 3, 31, 9));
  });
  test("weekly Mon/Wed series from January: the August 2027 view shows every Monday and Wednesday of August", () => {
    makeSeries("Weekly", 2027, 1, 11, "FREQ=WEEKLY;BYDAY=MO,WE");
    const want: number[] = [];
    for (let d = 1; d <= 31; d++) { const wd = new Date(2027, 7, d).getDay(); if (wd === 1 || wd === 3) want.push(L(2027, 8, d, 9)); }
    expect(want).toHaveLength(9);
    expect(starts(chips(month(2027, 8)))).toEqual(want);
  });
  test("monthly series from 15 Jan: the June view shows one chip on 15 June", () => {
    makeSeries("Monthly", 2027, 1, 15, "FREQ=MONTHLY");
    expect(starts(chips(month(2027, 6)))).toEqual([L(2027, 6, 15, 9)]);
  });
  test("COUNT reaching into the view: daily COUNT=100 from 10 Jan ends on 19 Apr, so the April view has 19 chips and May none", () => {
    makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY;COUNT=100");
    expect(chips(month(2027, 4))).toHaveLength(19);
    expect(chips(month(2027, 5))).toEqual([]);
  });
  test("a week view later in the year works the same way (weekly Monday series, week of 2027-09-06)", () => {
    makeSeries("Mondays", 2027, 1, 4, "FREQ=WEEKLY;BYDAY=MO");
    expect(starts(chips({ from: new Date(2027, 8, 6), to: new Date(2027, 8, 13) }))).toEqual([L(2027, 9, 6, 9)]);
  });
  test("an edited occurrence in a later view shows its edited title and time", () => {
    makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY");
    const sid = core.listSeries()[0]!.seriesId;
    core.updateOccurrence(sid, "20270315T090000", { title: "Moved standup", start_wall: "20270315T140000", end_wall: "20270315T150000" });
    const cs = chips(month(2027, 3));
    expect(cs).toHaveLength(31);
    const edited = cs.find((c) => c.title === "Moved standup");
    expect(edited?.startMs).toBe(L(2027, 3, 15, 14));
    expect(edited?.endMs).toBe(L(2027, 3, 15, 15));
    expect(cs.filter((c) => c.title === "Daily")).toHaveLength(30);
  });
});

describe("TD-129 C: MUST-NOT guards (pass on the base and after the fix; they catch over-correction)", () => {
  test("a series that ENDED by UNTIL before the view shows no chip (no leftover base chip)", () => {
    makeSeries("Ended", 2027, 1, 10, "FREQ=DAILY;UNTIL=20270120");
    expect(chips(month(2027, 3))).toEqual([]);
    expect(chips(month(2027, 1))).toHaveLength(11);
  });
  test("a series that ENDED by COUNT (5 days from 10 Jan) shows no chip in March", () => {
    makeSeries("Ended", 2027, 1, 10, "FREQ=DAILY;COUNT=5");
    expect(chips(month(2027, 3))).toEqual([]);
  });
  test("a yearly series with UNTIL in 2028 shows no chip in the Nov 2029 view", () => {
    makeSeries("Ended", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20281126");
    expect(chips(month(2029, 11))).toEqual([]);
  });
  test("a weekly series that ended in January shows no chip in a later week view", () => {
    makeSeries("Ended", 2027, 1, 4, "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125");
    expect(chips({ from: new Date(2027, 8, 6), to: new Date(2027, 8, 13) })).toEqual([]);
  });
  test("a plain (non-repeating) appointment outside the range is not returned and not shown", () => {
    const ev = core.createEvent({ title: "Once", description: "", startMs: L(2027, 1, 10, 9), endMs: L(2027, 1, 10, 10), allDay: false });
    expect(listed(month(2027, 3))).not.toContain(ev.id);
    expect(chips(month(2027, 3))).toEqual([]);
    expect(listed(month(2027, 1))).toContain(ev.id);
  });
  test("a plain appointment after the range is not returned either", () => {
    const ev = core.createEvent({ title: "Later", description: "", startMs: L(2027, 6, 10, 9), endMs: L(2027, 6, 10, 10), allDay: false });
    expect(listed(month(2027, 3))).not.toContain(ev.id);
  });
  test("a series that has not started yet (first date after the view) is not shown", () => {
    makeSeries("Future", 2027, 6, 1, "FREQ=DAILY");
    expect(chips(month(2027, 3))).toEqual([]);
  });
  test("a cancelled occurrence in the view shows no chip", () => {
    makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY");
    const sid = core.listSeries()[0]!.seriesId;
    core.updateOccurrence(sid, "20270315T090000", { cancelled: true });
    const cs = chips(month(2027, 3));
    expect(cs.map((c) => c.startMs)).not.toContain(L(2027, 3, 15, 9));
  });
  test("[red on base, kept in C for locality] cancelled occurrence in a later view: the other 30 days of March still show", () => {
    makeSeries("Daily", 2027, 1, 10, "FREQ=DAILY");
    core.updateOccurrence(core.listSeries()[0]!.seriesId, "20270315T090000", { cancelled: true });
    expect(chips(month(2027, 3))).toHaveLength(30);
  });
  test("a cancelled yearly occurrence: the Nov 2027 view of the birthday series is empty", () => {
    makeSeries("Birthday", 2026, 11, 26, "FREQ=YEARLY;UNTIL=20301126");
    const sid = core.listSeries()[0]!.seriesId;
    core.updateOccurrence(sid, "20271126T090000", { cancelled: true });
    expect(chips(month(2027, 11))).toEqual([]);
  });
});
