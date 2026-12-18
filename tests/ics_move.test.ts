// Calendar move tests (DC-23 Appendix A, DC-18 Appendix A). Written from the contracts only.
// Observable results: database rows, the import report, the exported text. Clause numbers are in the test names.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import type { IcsEvent, IcsOverride } from "../src/interop/ics_export.ts";
import { exportToIcs } from "../src/interop/ics_export.ts";
import * as imp from "../src/interop/ics_import.ts";
import { guardProcess, setTz, harness, useClock, cleanupDevices, L, MIN } from "./helpers/stepb_helpers.ts";
import {
  BERLIN, X4_IDS, X4_NOW, alarm, cal, changeCount, changesFor, cleanupCores, dayLines, eventCount, eventRow, expectEachOnce,
  exportText, needLoss, fullDump, idOf, importText, lossOf, lossTitles, meaning, newCore, overridesOf, remIdOf, remindersOf, seedNoReminders,
  serIdOf, seriesRows, timedLines, utcZ, vevent, dispatch, shown, range,
} from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(BERLIN);
afterAll(() => { cleanupCores(); cleanupDevices(); });
afterEach(() => setTz(BERLIN));

const weeklyBase = (uid: string, title: string, extra: string[] = [], rule = "FREQ=WEEKLY;BYDAY=TU;COUNT=10") => [
  `UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000",
  `RRULE:${rule}`, `SUMMARY:${title}`, ...extra,
];
const moved = (uid: string, rid: string, title: string, extra: string[] = []) => [
  `UID:${uid}`, `RECURRENCE-ID;TZID=Europe/Berlin:${rid}`, `DTSTART;TZID=Europe/Berlin:${rid.slice(0, 9)}100000`,
  `DTEND;TZID=Europe/Berlin:${rid.slice(0, 9)}103000`, `SUMMARY:${title}`, ...extra,
];

// ---------------------------------------------------------------------------------------------
describe("A.2.1 derived id", () => {
  const f = (uid: string): string => {
    const fn = (imp as any).importEventId;
    expect(typeof fn, "importEventId is exported (interface)").toBe("function");
    return fn(uid);
  };
  test("A.2.1 fixed values computed with python3 (sha256 of tide-ics-v1|UID, version 8, variant bits)", () => {
    expect(f("abc123@example.com")).toBe("evt-7b241fd7-234b-82f3-91b8-dbfb70e1f2dc");
    expect(f("uid-1@google.com")).toBe("evt-01ea264c-f99c-824a-8614-617c5f84b48b");
    expect(f("Ünï-ü@exämple.org")).toBe("evt-fdce6349-26ec-8835-af48-632b93bf9fe0");
  });
  test("A.2.1 UID is trimmed and case is kept", () => {
    expect(f("  abc123@example.com \t")).toBe("evt-7b241fd7-234b-82f3-91b8-dbfb70e1f2dc");
    expect(f("ABC123@example.com")).toBe("evt-36d87d6f-850d-855c-832b-73dd24e547a6");
  });
  test("A.2.1 a canonical Tide id is returned unchanged (interface)", () => {
    const c = "evt-0b6f3c1e-5d2a-4c8e-9a47-1f2e3d4c5b6a";
    expect(f(c)).toBe(c);
  });
  test("A.2.1 the test helper agrees with the python3 values (guards the other tests' expected ids)", () => {
    expect(idOf("abc123@example.com")).toBe("evt-7b241fd7-234b-82f3-91b8-dbfb70e1f2dc");
    expect(remIdOf("evt-cace3108-1e08-8440-9606-a1a7ff5112e5")).toBe("rem-ics-e11305e747fa0728c7b72d9ebbe295ad");
    expect(serIdOf("evt-cace3108-1e08-8440-9606-a1a7ff5112e5")).toBe("ser-mk-e088dd043c002fa2dea3b585689a0c46");
  });
  test("A.2.3 / A.4.8 / DC-12 2.1: appointment, series, changed/removed dates and reminder all use the derived ids", () => {
    const core = newCore();
    const uid = "weekly-1@example.com";
    const r = importText(core, cal(
      vevent(...weeklyBase(uid, "W", ["EXDATE;TZID=Europe/Berlin:20270622T090000", ...alarm("TRIGGER:-PT15M")])),
      vevent(...moved(uid, "20270629T090000", "W moved")),
    ));
    expect(r.failed).toEqual([]);
    const id = "evt-cace3108-1e08-8440-9606-a1a7ff5112e5"; // python3
    expect(core.listEvents().map((e) => e.id)).toEqual([id]);
    expect(seriesRows(core).map((s) => [s.series_id, s.base_event_id])).toEqual([["ser-mk-e088dd043c002fa2dea3b585689a0c46", id]]);
    expect(overridesOf(core).map((o) => o.series_id)).toEqual(Array(2).fill("ser-mk-e088dd043c002fa2dea3b585689a0c46"));
    expect(remindersOf(core).map((x) => [x.member_id, x.entity_id])).toEqual([["rem-ics-e11305e747fa0728c7b72d9ebbe295ad", id]]);
  });
  test("A.2.1 a UID with surrounding blanks in the file resolves to the trimmed id", () => {
    const core = newCore();
    importText(core, cal(vevent(...timedLines("  abc123@example.com  ", "Blank"))));
    expect(core.listEvents().map((e) => e.id)).toEqual(["evt-7b241fd7-234b-82f3-91b8-dbfb70e1f2dc"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M1 the same foreign file twice (A.2, A.3.3)", () => {
  const file = () => cal(
    vevent(...timedLines("m1-single@x", "Single", ["DESCRIPTION:notes", "LOCATION:Room 4", ...alarm("TRIGGER:-PT15M")])),
    vevent(...dayLines("m1-day@x", "Day", [...alarm("TRIGGER:-PT4H")])),
    vevent(...weeklyBase("m1-weekly@x", "Series", ["EXDATE;TZID=Europe/Berlin:20270622T090000", ...alarm("TRIGGER:-PT30M")])),
    vevent(...moved("m1-weekly@x", "20270629T090000", "Moved")),
  );
  const uids = ["m1-single@x", "m1-day@x", "m1-weekly@x"];
  test("M1 / A.2.1: first run creates each appointment once, with the derived ids", () => {
    const core = newCore();
    const r = importText(core, file());
    expect(r.failed).toEqual([]);
    expect([...r.created].sort()).toEqual([...uids].sort());
    expectEachOnce(r, uids);
    expect(core.listEvents().map((e) => e.id).sort()).toEqual(uids.map(idOf).sort());
    expect(r.reminders).toBe(3);
  });
  test("M1 / A.3.3: second run writes 0 change records, changes no row, counts every appointment as unchanged", () => {
    const core = newCore();
    importText(core, file());
    const n = changeCount(core);
    const dump = fullDump(core);
    const r = importText(core, file());
    expect(changeCount(core), "change records written by the second run").toBe(n);
    expect(fullDump(core), "no row changed, not even a clock").toBe(dump);
    expect([...r.unchanged].sort()).toEqual([...uids].sort());
    expect(r.created).toEqual([]);
    expect(r.updated).toEqual([]);
    expect(r.reminders, "reminders written by the second run").toBe(0);
    expect(eventCount(core)).toBe(3);
    expectEachOnce(r, uids);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M2 a newer file (A.3.1, A.3.2, A.3.4)", () => {
  const A = "m2-a@x", B = "m2-b@x", C = "m2-c@x", D = "m2-d@x", S = "m2-s@x";
  const a1 = () => vevent(...timedLines(A, "Dentist", [...alarm("TRIGGER:-PT30M")]));
  const b = () => vevent(...timedLines(B, "Lunch"));
  const c = () => vevent(...timedLines(C, "Old one"));
  const s1 = () => vevent(...weeklyBase(S, "Standup"));
  test("M2 / A.3: changed, unchanged, added and missing appointments", () => {
    const core = newCore();
    importText(core, cal(a1(), b(), c(), s1()));
    core.updateOccurrence(core.listSeries()[0]!.seriesId, "20270629T090000", { cancelled: true }); // removed in Tide, the file never mentions it
    const nb = changesFor(core, idOf(B));
    const r = importText(core, cal(
      vevent(...[
        `UID:${A}`, "DTSTART;TZID=Europe/Berlin:20270615T110000", "DTEND;TZID=Europe/Berlin:20270615T120000", "SUMMARY:Dentist (moved)",
      ]),
      b(), // identical, no VALARM in the newer file for A either
      vevent(...timedLines(D, "New one")),
      vevent(...weeklyBase(S, "Standup", [], "FREQ=WEEKLY;BYDAY=TU,TH;COUNT=10")),
    ));
    expect(r.failed).toEqual([]);
    expect([...r.updated].sort()).toEqual([A, S].sort());
    expect(r.unchanged).toEqual([B]);
    expect(r.created).toEqual([D]);
    expectEachOnce(r, [A, B, D, S]);
    expect(changesFor(core, idOf(B)), "unchanged appointment writes nothing").toBe(nb);
    // A.3.2: C is missing in the file and stays; it is in no list
    expect(eventRow(core, idOf(C))?.title).toBe("Old one");
    expect([...r.created, ...r.updated, ...r.unchanged]).not.toContain(C);
    // A.3.1: the file wins for title, time and rule
    expect(eventRow(core, idOf(A)).title).toBe("Dentist (moved)");
    expect(eventRow(core, idOf(A)).utc_start_ms).toBe(Date.UTC(2027, 5, 15, 9, 0));
    expect(seriesRows(core)[0]!.recurrence_rule).toBe("FREQ=WEEKLY;BYDAY=TU,TH;COUNT=10");
    // A.3.2: no reminder in the file keeps Tide's; a date removed in Tide stays removed
    expect(remindersOf(core, idOf(A)).map((x) => x.minutes_before)).toEqual([30]);
    expect(overridesOf(core).filter((o) => o.cancelled).map((o) => o.recurrence_id)).toEqual(["20270629T090000"]);
  });
  test("M2 / A.3.1, A.4.8: a changed reminder in the file updates the existing one, never adds a second", () => {
    const core = newCore();
    importText(core, cal(a1()));
    const before = remindersOf(core, idOf(A));
    const r = importText(core, cal(vevent(...timedLines(A, "Dentist", [...alarm("TRIGGER:-PT10M")]))));
    const after = remindersOf(core, idOf(A));
    expect(after).toHaveLength(1);
    expect(after[0]!.member_id).toBe(before[0]!.member_id);
    expect(after[0]!.minutes_before).toBe(10);
    expect(r.updated).toEqual([A]);
    expect(r.reminders).toBe(1);
  });
  test("M2 / A.3.1: a changed removed date and a changed date arrive as an update of the appointment", () => {
    const core = newCore();
    importText(core, cal(s1()));
    const r = importText(core, cal(
      vevent(...weeklyBase(S, "Standup", ["EXDATE;TZID=Europe/Berlin:20270622T090000"])),
      vevent(...moved(S, "20270629T090000", "Moved")),
    ));
    expect(r.updated).toEqual([S]);
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled, o.title])).toEqual([
      ["20270622T090000", 1, null], ["20270629T090000", 0, "Moved"],
    ]);
  });
  test("M2 / A.3.2: a date removed in an earlier file and missing in the newer file stays removed", () => {
    const core = newCore();
    importText(core, cal(vevent(...weeklyBase(S, "Standup", ["EXDATE;TZID=Europe/Berlin:20270622T090000"]))));
    importText(core, cal(s1()));
    expect(overridesOf(core).filter((o) => o.cancelled).map((o) => o.recurrence_id)).toEqual(["20270622T090000"]);
  });
  test("A.3.4: a single appointment whose file copy repeats is made to repeat, not skipped", () => {
    const core = newCore();
    importText(core, cal(vevent(...timedLines("m2-single@x", "Once"))));
    const id = idOf("m2-single@x");
    const r = importText(core, cal(vevent(...timedLines("m2-single@x", "Once", ["RRULE:FREQ=DAILY;COUNT=5"]))));
    expect(r.failed).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.updated).toEqual(["m2-single@x"]);
    expect(eventCount(core)).toBe(1);
    expect(seriesRows(core)).toEqual([{ series_id: serIdOf(id), base_event_id: id, recurrence_rule: "FREQ=DAILY;COUNT=5" }]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M3 deleted in Tide, imported again (A.2.3 case D, A.3.2)", () => {
  test("M3: a deleted appointment stays deleted, its reminder is not brought back, and it is reported as left out", () => {
    const core = newCore();
    const text = cal(vevent(...timedLines("m3-a@x", "Gone", [...alarm("TRIGGER:-PT15M")])), vevent(...timedLines("m3-b@x", "Stays")));
    importText(core, text);
    core.deleteEvent(idOf("m3-a@x"));
    const n = changeCount(core);
    const r = importText(core, text);
    expect(eventRow(core, idOf("m3-a@x"))).toBeUndefined();
    expect(remindersOf(core, idOf("m3-a@x"))).toEqual([]);
    expect(r.skipped.map((s) => s.uid)).toEqual(["m3-a@x"]);
    expect(r.skipped[0]!.reason.length).toBeGreaterThan(0);
    expect(r.unchanged).toEqual(["m3-b@x"]);
    expect(r.created).toEqual([]);
    expect(r.reminders).toBe(0);
    expect(changeCount(core), "nothing written").toBe(n);
  });
  test("M3: a deleted series does not come back with its changed and removed dates", () => {
    const core = newCore();
    const text = cal(vevent(...weeklyBase("m3-s@x", "S", ["EXDATE;TZID=Europe/Berlin:20270622T090000"])), vevent(...moved("m3-s@x", "20270629T090000", "M")));
    importText(core, text);
    core.deleteEvent(idOf("m3-s@x"));
    const r = importText(core, text);
    expect(seriesRows(core)).toEqual([]);
    expect(overridesOf(core)).toEqual([]);
    expect(eventCount(core)).toBe(0);
    expect(r.skipped.map((s) => s.uid)).toEqual(["m3-s@x"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M6 reminder forms (A.4)", () => {
  const rows = (core: ReturnType<typeof newCore>, uid: string) => remindersOf(core, idOf(uid));
  type C = { id: string; alarms: string[][]; minutes?: number; any?: number[]; reject?: boolean };
  const timed: C[] = [
    { id: "15m", alarms: [alarm("TRIGGER:-PT15M")], minutes: 15 },
    { id: "1h30", alarms: [alarm("TRIGGER:-PT1H30M")], minutes: 90 },
    { id: "1d", alarms: [alarm("TRIGGER:-P1D")], minutes: 1440 },
    { id: "0", alarms: [alarm("TRIGGER:PT0S")], minutes: 0 },
    { id: "366d", alarms: [alarm("TRIGGER:-P366D")], minutes: 527040 },
    { id: "1w", alarms: [alarm("TRIGGER:-P1W")], minutes: 10080 },
    { id: "start", alarms: [alarm("TRIGGER;RELATED=START:-PT5M")], minutes: 5 },
    { id: "end", alarms: [alarm("TRIGGER;RELATED=END:-PT90M")], minutes: 30 },
    { id: "end0", alarms: [alarm("TRIGGER;RELATED=END:-PT60M")], minutes: 0 },
    { id: "abs", alarms: [alarm("TRIGGER;VALUE=DATE-TIME:20270615T073000Z")], minutes: 30 },
    { id: "audio", alarms: [alarm("TRIGGER:-PT20M", "AUDIO")], minutes: 20 },
    { id: "90s", alarms: [alarm("TRIGGER:-PT90S")], minutes: 2 },
    { id: "61s", alarms: [alarm("TRIGGER:-PT61S")], minutes: 2 },
    { id: "60s", alarms: [alarm("TRIGGER:-PT60S")], minutes: 1 },
    { id: "30s", alarms: [alarm("TRIGGER:-PT30S")], minutes: 1 },
    { id: "367d", alarms: [alarm("TRIGGER:-P367D")], reject: true },
    { id: "after", alarms: [alarm("TRIGGER:PT10M")], reject: true },
    { id: "absafter", alarms: [alarm("TRIGGER;VALUE=DATE-TIME:20270615T080500Z")], reject: true },
    { id: "endafter", alarms: [alarm("TRIGGER;RELATED=END:-PT30M")], reject: true },
    { id: "email", alarms: [alarm("TRIGGER:-PT15M", "EMAIL", ["SUMMARY:x", "ATTENDEE:mailto:a@b.c"])], reject: true },
    { id: "procedure", alarms: [alarm("TRIGGER:-PT15M", "PROCEDURE")], reject: true },
  ];
  test("M6 / A.4.1, A.4.2, A.4.4: every timed form is read, every unusable one is reported and not imported", () => {
    const core = newCore();
    const r = importText(core, cal(...timed.map((c) => vevent(...timedLines(`m6-t-${c.id}@x`, `Timed ${c.id}`, c.alarms.flat())))));
    expect(r.failed).toEqual([]);
    for (const c of timed) {
      const got = rows(core, `m6-t-${c.id}@x`);
      if (c.reject) {
        expect(got, `${c.id}: not imported`).toEqual([]);
        expect(lossTitles(r, "reminder"), `${c.id}: reported`).toContain(`Timed ${c.id}`);
      } else {
        expect(got, `${c.id}: one reminder`).toHaveLength(1);
        expect(got[0]!.enabled).toBe(1);
        if (c.minutes !== undefined) expect(got[0]!.minutes_before, c.id).toBe(c.minutes);
        if (c.any) expect(c.any, `${c.id} (seconds round to a full minute)`).toContain(got[0]!.minutes_before);
        expect(lossTitles(r, "reminder"), `${c.id}: nothing to report`).not.toContain(`Timed ${c.id}`);
      }
    }
    expect(r.reminders).toBe(timed.filter((c) => !c.reject).length);
    expect(remindersOf(core)).toHaveLength(timed.filter((c) => !c.reject).length);
  });
  test("M6 / A.4.1: ACTION:NONE is ignored without a report line", () => {
    const core = newCore();
    const r = importText(core, cal(vevent(...timedLines("m6-none@x", "Quiet", alarm("TRIGGER:-PT15M", "NONE")))));
    expect(rows(core, "m6-none@x")).toEqual([]);
    expect(lossOf(r, "reminder")).toBeUndefined();
  });
  test("M6 / A.4.3: whole-day reminders on the day before become a time", () => {
    const core = newCore();
    const cases: Array<[string, string, string | null]> = [
      ["4h", "-PT4H", "20:00"], ["1h", "-PT1H", "23:00"], ["15h", "-PT15H", "09:00"], ["1d", "-P1D", "00:00"],
      ["1m", "-PT1M", "23:59"], ["3h45", "-PT3H45M", "20:15"],
      ["same", "PT0S", null], ["25h", "-P1DT1H", null], ["2d", "-P2D", null], ["after", "PT1H", null],
    ];
    const r = importText(core, cal(...cases.map(([id, t]) => vevent(...dayLines(`m6-d-${id}@x`, `Day ${id}`, alarm(`TRIGGER:${t}`))))));
    for (const [id, , at] of cases) {
      const got = rows(core, `m6-d-${id}@x`);
      if (at === null) {
        expect(got, id).toEqual([]);
        expect(lossTitles(r, "reminder")).toContain(`Day ${id}`);
      } else {
        expect(got, id).toHaveLength(1);
        expect(got[0]!.at_time, id).toBe(at);
        expect(got[0]!.enabled).toBe(1);
      }
    }
  });
  test("M6 / A.4.5: several usable reminders: the closest to the start is kept, the others are named", () => {
    const core = newCore();
    const r = importText(core, cal(
      vevent(...timedLines("m6-many@x", "Many", [...alarm("TRIGGER:-PT30M"), ...alarm("TRIGGER:-PT5M", "AUDIO"), ...alarm("TRIGGER:-PT1H"), ...alarm("TRIGGER:-PT1M", "EMAIL")])),
      vevent(...dayLines("m6-manyd@x", "Many day", [...alarm("TRIGGER:-PT4H"), ...alarm("TRIGGER:-PT1H")])),
    ));
    expect(rows(core, "m6-many@x").map((x) => x.minutes_before)).toEqual([5]);
    expect(rows(core, "m6-manyd@x").map((x) => x.at_time)).toEqual(["23:00"]);
    expect(lossTitles(r, "reminder")).toEqual(expect.arrayContaining(["Many", "Many day"]));
    expect(r.reminders).toBe(2);
  });
  test("M6 / A.4.2, A.4.6: a series takes only start-relative triggers; a changed date with another reminder is reported", () => {
    const core = newCore();
    const r = importText(core, cal(
      vevent(...weeklyBase("m6-s1@x", "Series ok", alarm("TRIGGER:-PT15M"))),
      vevent(...weeklyBase("m6-s2@x", "Series end", alarm("TRIGGER;RELATED=END:-PT15M"))),
      vevent(...weeklyBase("m6-s3@x", "Series abs", alarm("TRIGGER;VALUE=DATE-TIME:20270615T064500Z"))),
      vevent(...weeklyBase("m6-s4@x", "Series differs", alarm("TRIGGER:-PT15M"))),
      vevent(...moved("m6-s4@x", "20270622T090000", "Differs moved", alarm("TRIGGER:-PT5M"))),
    ));
    expect(rows(core, "m6-s1@x").map((x) => x.minutes_before)).toEqual([15]);
    expect(rows(core, "m6-s2@x")).toEqual([]);
    expect(rows(core, "m6-s3@x")).toEqual([]);
    expect(lossTitles(r, "reminder")).toEqual(expect.arrayContaining(["Series end", "Series abs"]));
    expect(rows(core, "m6-s4@x").map((x) => x.minutes_before), "the series reminder stays").toEqual([15]);
    expect(needLoss(r, "reminder").count).toBeGreaterThanOrEqual(3);
    expect(seriesRows(core)).toHaveLength(4);
  });
  test("M6 / A.4.6: a changed date with the same reminder as its series is not reported", () => {
    const core = newCore();
    const r = importText(core, cal(
      vevent(...weeklyBase("m6-same@x", "Same", alarm("TRIGGER:-PT15M"))),
      vevent(...moved("m6-same@x", "20270622T090000", "Same moved", alarm("TRIGGER:-PT15M"))),
    ));
    expect(lossOf(r, "reminder")).toBeUndefined();
    expect(rows(core, "m6-same@x")).toHaveLength(1);
  });
  test("M6 / A.4.3: a whole-day series gets the time on the day before", () => {
    const core = newCore();
    importText(core, cal(vevent(...dayLines("m6-ds@x", "Daily day", ["RRULE:FREQ=DAILY;COUNT=5", ...alarm("TRIGGER:-PT4H")]))));
    expect(rows(core, "m6-ds@x").map((x) => x.at_time)).toEqual(["20:00"]);
  });
  test("M6 / A.4.7: X-TIDE-REMINDER-OFF restores a switched-off reminder, only when there is no usable VALARM", () => {
    const core = newCore();
    importText(core, cal(
      vevent(...timedLines("m6-o1@x", "Off timed", ["X-TIDE-REMINDER-OFF:30"])),
      vevent(...dayLines("m6-o2@x", "Off day", ["X-TIDE-REMINDER-OFF:20:00"])),
      vevent(...timedLines("m6-o3@x", "Alarm wins", ["X-TIDE-REMINDER-OFF:30", ...alarm("TRIGGER:-PT10M")])),
    ));
    const o1 = rows(core, "m6-o1@x"); expect(o1).toHaveLength(1);
    expect([o1[0]!.minutes_before, o1[0]!.enabled]).toEqual([30, 0]);
    const o2 = rows(core, "m6-o2@x"); expect(o2).toHaveLength(1);
    expect([o2[0]!.at_time, o2[0]!.enabled]).toEqual(["20:00", 0]);
    const o3 = rows(core, "m6-o3@x"); expect(o3).toHaveLength(1);
    expect([o3[0]!.minutes_before, o3[0]!.enabled]).toEqual([10, 1]);
  });
  test("M6 / A.4.8: the member id of a new reminder is derived from the event id (python3 value); a second import changes nothing", () => {
    const core = newCore();
    const text = cal(vevent(...timedLines("mx-1@move.test", "Derived", alarm("TRIGGER:-PT15M"))));
    importText(core, text);
    expect(remindersOf(core).map((x) => x.member_id)).toEqual(["rem-ics-5243355326fe9612cf9b8cb30608e38b"]);
    expect(eventRow(core, "evt-4f546937-abda-82f3-be30-c388aaa2ed4d")).toBeDefined();
    const n = changeCount(core);
    importText(core, text);
    expect(changeCount(core)).toBe(n);
  });
  test("M6 / A.4.8: an appointment that already has a reminder (random member id) keeps that member, no second one", () => {
    const core = newCore();
    const ev = core.createEvent({ title: "Mine", description: "", startMs: Date.UTC(2027, 5, 15, 8, 0), endMs: Date.UTC(2027, 5, 15, 9, 0), allDay: false });
    core.setReminder(ev.id, { minutesBefore: 60, enabled: true });
    const member = remindersOf(core, ev.id)[0]!.member_id;
    importText(core, cal(vevent(...[`UID:${ev.id}`, "DTSTART:20270615T080000Z", "DTEND:20270615T090000Z", "SUMMARY:Mine", ...alarm("TRIGGER:-PT15M")])));
    const got = remindersOf(core, ev.id);
    expect(got.map((x) => [x.member_id, x.minutes_before])).toEqual([[member, 15]]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M7 / X5 Tide -> file -> empty Tide (A.5, A.4, DC-18 A)", () => {
  function seed() {
    const a = newCore("src");
    const t = a.createEvent({ title: "Dentist", description: "notes here", startMs: Date.UTC(2027, 5, 15, 8, 0), endMs: Date.UTC(2027, 5, 15, 9, 0), allDay: false });
    a.setReminder(t.id, { minutesBefore: 30, enabled: true });
    const d = a.createEvent({ title: "Trip", description: "", startMs: new Date(2027, 5, 20).getTime(), endMs: new Date(2027, 5, 22, 23, 59, 59, 999).getTime(), allDay: true });
    a.setReminder(d.id, { minutesBefore: 0, enabled: true, atTime: "21:30" });
    const off = a.createEvent({ title: "Quiet", description: "", startMs: Date.UTC(2027, 6, 1, 8, 0), endMs: Date.UTC(2027, 6, 1, 9, 0), allDay: false });
    a.setReminder(off.id, { minutesBefore: 45, enabled: false });
    const offDay = a.createEvent({ title: "Quiet day", description: "", startMs: new Date(2027, 6, 2).getTime(), endMs: new Date(2027, 6, 2, 23, 59, 59, 999).getTime(), allDay: true });
    a.setReminder(offDay.id, { minutesBefore: 0, enabled: false, atTime: "18:00" });
    const w = a.createEvent({ title: "Weekly", description: "", startMs: Date.UTC(2027, 5, 15, 7, 0), endMs: Date.UTC(2027, 5, 15, 7, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=8" });
    a.setReminder(w.id, { minutesBefore: 15, enabled: true });
    const sid = a.listSeries().find((s) => s.baseEventId === w.id)!.seriesId;
    a.updateOccurrence(sid, "20270622T090000", { cancelled: true });
    a.updateOccurrence(sid, "20270629T090000", { title: "Weekly moved", start_wall: "2027-06-29T10:00", end_wall: "2027-06-29T10:30" });
    const wd = a.createEvent({ title: "Day series", description: "", startMs: new Date(2027, 7, 1).getTime(), endMs: new Date(2027, 7, 1, 23, 59, 59, 999).getTime(), allDay: true, recurrenceRule: "FREQ=DAILY;COUNT=6" });
    a.setReminder(wd.id, { minutesBefore: 0, enabled: true, atTime: "20:00" });
    const wds = a.listSeries().find((s) => s.baseEventId === wd.id)!.seriesId;
    a.updateOccurrence(wds, "20270803T000000", { cancelled: true });
    return a;
  }
  test("M7: appointments, series, changed and removed dates and reminders are equal, also whole-day", () => {
    const a = seed();
    const file = exportText(a, Date.parse("2027-01-10T12:00:00Z"));
    const b = newCore("dst");
    const r = importText(b, file);
    expect(r.failed).toEqual([]);
    expect(meaning(b)).toEqual(meaning(a));
    expect(remindersOf(b).length).toBe(6);
  });
  test("M7 / A.3.3: importing the same file back into its source changes nothing", () => {
    const a = seed();
    const file = exportText(a, Date.parse("2027-01-10T12:00:00Z"));
    const n = changeCount(a);
    const r = importText(a, file);
    expect(r.created).toEqual([]);
    expect(r.updated).toEqual([]);
    expect(r.unchanged.length).toBe(6);
    expect(changeCount(a)).toBe(n);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M8 import of past appointments with reminders causes no notification (A.4.9, DC-22 C.6, C.13)", () => {
  const T0 = L(2027, 6, 15, 12, 0);
  const build = (futureTitles: string[] = []): string => {
    const parts: string[][] = [];
    for (let i = 0; i < 500; i++) {
      let s: number, e: number, trig: string;
      if (i < 250) { s = T0 - 2 * 86_400_000 + i * MIN; e = s + 3_600_000; trig = "-PT15M"; } // ended
      else if (i < 375) { s = T0 + 20 * MIN; e = s + 3_600_000; trig = "-PT60M"; } // starts soon, moment passed 40 minutes ago
      else { s = T0 - 10 * MIN; e = s + 3_600_000; trig = "-PT30M"; } // running, moment passed
      parts.push(vevent(`UID:m8-${i}@x`, `DTSTART:${utcZ(s)}`, `DTEND:${utcZ(e)}`, `SUMMARY:Past ${i}`, ...alarm(`TRIGGER:${trig}`)));
    }
    futureTitles.forEach((t, i) => {
      const s = T0 + 90 * MIN + i * 5 * MIN;
      parts.push(vevent(`UID:m8-f${i}@x`, `DTSTART:${utcZ(s)}`, `DTEND:${utcZ(s + 3_600_000)}`, `SUMMARY:${t}`, ...alarm("TRIGGER:-PT60M")));
    });
    return cal(...parts);
  };
  test("M8: 500 appointments whose reminder moment has passed: 0 notifications, also after a restart", async () => {
    setTz(BERLIN);
    const h = harness("m8a", T0);
    const rt = await h.start();
    rt.tick();
    useClock(h);
    const r = importText(h.dev.core, build());
    expect(r.failed).toEqual([]);
    expect(r.created).toHaveLength(500);
    expect(remindersOf(h.dev.core)).toHaveLength(500);
    h.run(rt, T0 + 2 * 3_600_000);
    expect(h.delivered.map((f) => f.key), "notifications").toEqual([]);
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, T0 + 3 * 3_600_000);
    expect(h.delivered, "after restart").toEqual([]);
  }, 120_000);
  test("M8 control: the same setup with reminders due in the future does fire, once each, on time", async () => {
    setTz(BERLIN);
    const h = harness("m8b", T0);
    const rt = await h.start();
    rt.tick();
    useClock(h);
    importText(h.dev.core, build(["Future 0", "Future 1", "Future 2"]));
    h.run(rt, T0 + 3 * 3_600_000);
    expect(h.delivered).toHaveLength(3);
    expect(h.delivered.every((f) => f.missed === false)).toBe(true);
    const titles = h.delivered.map((f) => (f as any).title ?? JSON.stringify(f));
    for (const t of ["Future 0", "Future 1", "Future 2"]) expect(titles.some((x: string) => x.includes(t)), t).toBe(true);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
describe("M9 removed dates and changed-date keys (A.5, DC-12 2.3)", () => {
  const daily = (uid: string, extra: string[]) => vevent(
    `UID:${uid}`, "DTSTART;TZID=Europe/Berlin:20270601T090000", "DTEND;TZID=Europe/Berlin:20270601T093000",
    "RRULE:FREQ=DAILY;COUNT=30", `SUMMARY:Daily ${uid}`, ...extra,
  );
  test("M9: UTC, zone, DATE, lists, repeated lines are keys of the series; no match is reported and writes nothing", () => {
    const core = newCore();
    const r = importText(core, cal(daily("m9-a@x", [
      "EXDATE;TZID=Europe/Berlin:20270603T090000", "EXDATE:20270604T070000Z", "EXDATE;TZID=America/New_York:20270605T030000",
      "EXDATE;VALUE=DATE:20270606", "EXDATE:20270607T070000Z,20270608T070000Z",
      "EXDATE;TZID=Europe/Berlin:20270609T090000", "EXDATE;TZID=Europe/Berlin:20270610T090000",
      "EXDATE;TZID=Europe/Berlin:20270612T093000", "EXDATE;VALUE=DATE:20270720",
    ])));
    expect(r.failed).toEqual([]);
    expect(overridesOf(core).filter((o) => o.cancelled).map((o) => o.recurrence_id)).toEqual(
      ["03", "04", "05", "06", "07", "08", "09", "10"].map((d) => `202706${d}T090000`));
    expect(overridesOf(core)).toHaveLength(8);
    expect(lossTitles(r, "removed-date")).toContain("Daily m9-a@x");
  });
  test("M9: conversion uses the zone's offset on that date (winter, summer, across the clock change)", () => {
    const core = newCore();
    importText(core, cal(
      vevent("UID:m9-w@x", "DTSTART;TZID=Europe/Berlin:20271215T090000", "DTEND;TZID=Europe/Berlin:20271215T093000", "RRULE:FREQ=DAILY;COUNT=10", "SUMMARY:Winter", "EXDATE:20271217T080000Z"),
      vevent("UID:m9-d@x", "DTSTART;TZID=Europe/Berlin:20271028T090000", "DTEND;TZID=Europe/Berlin:20271028T093000", "RRULE:FREQ=DAILY;COUNT=10", "SUMMARY:Change",
        "EXDATE:20271030T070000Z", "EXDATE;TZID=America/New_York:20271031T040000", "EXDATE:20271101T080000Z"),
    ));
    expect(overridesOf(core).map((o) => o.recurrence_id).sort()).toEqual(
      ["20271030T090000", "20271031T090000", "20271101T090000", "20271217T090000"]);
  });
  test("M9: a whole-day series takes DATE values as the all-day key", () => {
    const core = newCore();
    importText(core, cal(vevent("UID:m9-ad@x", "DTSTART;VALUE=DATE:20270701", "DTEND;VALUE=DATE:20270702", "RRULE:FREQ=DAILY;COUNT=10", "SUMMARY:Days", "EXDATE;VALUE=DATE:20270703")));
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20270703T000000", 1]]);
  });
  test("M9 / A.5: RECURRENCE-ID in UTC, DATE and another zone find the same key; no match is reported", () => {
    const core = newCore();
    const base = daily("m9-r@x", []);
    // each changed date keeps its own day (a date moved to ANOTHER day is a different case, A.5): same day, later time
    const ov = (rid: string, title: string, day: string, extra: string[] = []) => vevent("UID:m9-r@x", rid, `DTSTART:202706${day}T100000Z`, `DTEND:202706${day}T103000Z`, `SUMMARY:${title}`, ...extra);
    const r = importText(core, cal(base,
      ov("RECURRENCE-ID:20270615T070000Z", "UTC rid", "15"),
      ov("RECURRENCE-ID;VALUE=DATE:20270616", "DATE rid", "16"),
      ov("RECURRENCE-ID;TZID=America/New_York:20270617T030000", "NY rid", "17"),
      ov("RECURRENCE-ID;TZID=Europe/Berlin:20270618T090000", "Cancelled rid", "18", ["STATUS:CANCELLED"]),
      ov("RECURRENCE-ID:20270615T123000Z", "Nowhere", "15"),
    ));
    expect(r.failed).toEqual([]);
    const ovs = overridesOf(core);
    expect(ovs.map((o) => [o.recurrence_id, o.cancelled])).toEqual([
      ["20270615T090000", 0], ["20270616T090000", 0], ["20270617T090000", 0], ["20270618T090000", 1]]);
    // a changed date keeps its title; a cancelled date may carry none (null) or the file's title
    expect(ovs.slice(0, 3).map((o) => o.title)).toEqual(["UTC rid", "DATE rid", "NY rid"]);
    expect(lossTitles(r, "removed-date").length + lossTitles(r, "other").length + r.skipped.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M11 times (A.7)", () => {
  const one = (core: ReturnType<typeof newCore>, uid: string) => {
    const row = eventRow(core, idOf(uid));
    expect(row, `appointment ${uid} exists under its derived id`).toBeDefined();
    return row;
  };
  test("M11 / A.7.1: Windows zone names are translated (CLDR table); the moment is right in summer and winter", () => {
    const core = newCore();
    const z: Array<[string, string, number, string?]> = [
      ["W. Europe Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 8, 0), "Europe/Berlin"],
      ["W. Europe Standard Time", "20270115T100000", Date.UTC(2027, 0, 15, 9, 0), "Europe/Berlin"],
      ["Eastern Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 14, 0), "America/New_York"],
      ["Pacific Standard Time", "20270115T100000", Date.UTC(2027, 0, 15, 18, 0)],
      ["Tokyo Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 1, 0), "Asia/Tokyo"],
      ["GMT Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 9, 0)],
      ["Romance Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 8, 0)],
      ["China Standard Time", "20270615T100000", Date.UTC(2027, 5, 15, 2, 0)],
    ];
    const r = importText(core, cal(...z.map(([n, t], i) => vevent(`UID:m11-w${i}@x`, `DTSTART;TZID=${n}:${t}`, `DTEND;TZID=${n}:${t.slice(0, 9)}110000`, `SUMMARY:W${i}`))));
    z.forEach(([n, , ms, tz], i) => {
      const row = one(core, `m11-w${i}@x`);
      expect(row.utc_start_ms, n).toBe(ms);
      void tz; // EventCore stores a timed appointment in the device's zone; only the UTC moment is a contract (A.7.1)
    });
    expect(lossOf(r, "timezone")).toBeUndefined();
  });
  test("M11 / A.7.1: a zone that is still unknown falls back to UTC and is reported", () => {
    const core = newCore();
    const r = importText(core, cal(vevent("UID:m11-u@x", "DTSTART;TZID=Nowhere Standard Time:20270615T100000", "DTEND;TZID=Nowhere Standard Time:20270615T110000", "SUMMARY:Lost zone")));
    expect(one(core, "m11-u@x").utc_start_ms).toBe(Date.UTC(2027, 5, 15, 10, 0));
    expect(lossTitles(r, "timezone")).toEqual(["Lost zone"]);
  });
  test("M11 / A.7.2: a time without zone and without Z is a local time of this device, not UTC", () => {
    for (const [tz, ms] of [["Europe/Berlin", Date.UTC(2027, 5, 15, 8, 0)], ["America/New_York", Date.UTC(2027, 5, 15, 14, 0)]] as const) {
      setTz(tz);
      const core = newCore();
      importText(core, cal(vevent("UID:m11-f@x", "DTSTART:20270615T100000", "DTEND:20270615T110000", "SUMMARY:Floating")));
      const row = one(core, "m11-f@x");
      expect(row.utc_start_ms, tz).toBe(ms);
      expect(row.utc_end_ms, tz).toBe(ms + 3_600_000);
    }
    setTz(BERLIN);
    const core = newCore();
    importText(core, cal(vevent("UID:m11-fw@x", "DTSTART:20270115T100000", "DTEND:20270115T110000", "SUMMARY:Winter")));
    expect(one(core, "m11-fw@x").utc_start_ms).toBe(Date.UTC(2027, 0, 15, 9, 0));
  });
  test("M11 / A.7.3: DURATION is used when DTEND is absent (timed and whole-day)", () => {
    const core = newCore();
    importText(core, cal(
      vevent("UID:m11-d1@x", "DTSTART:20270615T080000Z", "DURATION:PT1H30M", "SUMMARY:D1"),
      vevent("UID:m11-d2@x", "DTSTART;VALUE=DATE:20270620", "DURATION:P3D", "SUMMARY:D2"),
      vevent("UID:m11-d3@x", "DTSTART;VALUE=DATE:20270620", "DURATION:P1W", "SUMMARY:D3"),
      vevent("UID:m11-d4@x", "DTSTART:20270615T080000Z", "DURATION:P1DT2H", "SUMMARY:D4"),
    ));
    expect(one(core, "m11-d1@x").utc_end_ms - one(core, "m11-d1@x").utc_start_ms).toBe(90 * 60_000);
    expect(one(core, "m11-d2@x").end_date).toBe("2027-06-22");
    expect(one(core, "m11-d3@x").end_date).toBe("2027-06-26");
    expect(one(core, "m11-d4@x").utc_end_ms - one(core, "m11-d4@x").utc_start_ms).toBe(26 * 3_600_000);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M12 every parser skip is in the report (A.9.1, A.9.3)", () => {
  const clean = (extra: string[] = [], tz = "TZID=Europe/Berlin") => vevent(
    "UID:m12@x", `DTSTART;${tz}:20270615T100000`, `DTEND;${tz}:20270615T110000`, "SUMMARY:Clean", ...extra);
  const visible = (r: any) => JSON.stringify({ l: r.losses, n: r.notices, s: r.skipped, f: r.failed });
  const baseline = () => visible(importText(newCore(), cal(clean())));
  type I = { name: string; text: () => string; kind?: string; title?: string };
  const items: I[] = [
    { name: "ATTENDEE", text: () => cal(clean(["ATTENDEE;CN=Bob:mailto:bob@example.com"])), kind: "attendees" },
    { name: "ORGANIZER", text: () => cal(clean(["ORGANIZER:mailto:a@example.com"])), kind: "attendees" },
    { name: "ATTACH", text: () => cal(clean(["ATTACH:https://example.com/f.pdf"])), kind: "attachments" },
    { name: "URL", text: () => cal(clean(["URL:https://example.com/x"])), kind: "links" },
    { name: "CATEGORIES", text: () => cal(clean(["CATEGORIES:Work"])) },
        // CHANGED (DC-23 A.9.1, A.9.7): an additional single date (RDATE) is reported as "extra-date", no longer as "repeat"
    { name: "RDATE", text: () => cal(clean(["RDATE:20270701T080000Z"])), kind: "extra-date" },
    { name: "unknown property", text: () => cal(clean(["FOO-BAR:baz"])), kind: "other" },
    { name: "malformed line", text: () => cal(clean(["this line has no colon"])) },
    { name: "unknown TZID", text: () => cal(clean([], "TZID=Mars/Olympus")), kind: "timezone" },
    { name: "EXDATE that matches nothing", text: () => cal(clean(["EXDATE:20270101T000000Z"])), kind: "removed-date" },
    { name: "EMAIL alarm", text: () => cal(clean(alarm("TRIGGER:-PT15M", "EMAIL"))), kind: "reminder" },
    { name: "alarm after the start", text: () => cal(clean(alarm("TRIGGER:PT15M"))), kind: "reminder" },
    { name: "unsupported repeat rule", text: () => cal(clean(["RRULE:FREQ=MONTHLY;BYDAY=1TU"])), kind: "repeat" },
    { name: "VTODO", text: () => cal(clean(), ["BEGIN:VTODO", "UID:t1", "SUMMARY:Task", "END:VTODO"]) },
    { name: "VJOURNAL", text: () => cal(clean(), ["BEGIN:VJOURNAL", "UID:j1", "SUMMARY:Diary", "END:VJOURNAL"]) },
    { name: "VEVENT without UID", text: () => cal(clean(), vevent("DTSTART:20270615T100000Z", "SUMMARY:No uid")) },
    { name: "VEVENT without DTSTART", text: () => cal(clean(), vevent("UID:nostart@x", "SUMMARY:No start")) },
    { name: "duplicate UID", text: () => cal(clean(), vevent("UID:m12@x", "DTSTART:20270616T100000Z", "DTEND:20270616T110000Z", "SUMMARY:Again")) },
  ];
  test("M12 / A.9.1: a clean file has a stable report (the baseline for the next tests)", () => {
    expect(baseline()).toBe(baseline());
  });
  for (const it of items) {
    test(`M12 / A.9.1: ${it.name} reaches the report`, () => {
      const r = importText(newCore(), it.text());
      expect(visible(r), "the report differs from a clean import").not.toBe(baseline());
      if (it.kind) {
        const l = lossOf(r, it.kind);
        expect(l, `losses has kind ${it.kind}`).toBeDefined();
        expect(l!.count).toBeGreaterThanOrEqual(1);
        expect(l!.titles).toContain("Clean");
      }
    });
  }
  for (const h of ["CREATED:20270101T000000Z", "LAST-MODIFIED:20270102T000000Z", "TRANSP:OPAQUE", "CLASS:PUBLIC", "PRIORITY:5", "STATUS:TENTATIVE", "STATUS:CONFIRMED", "X-WR-THING:1", "X-MICROSOFT-CDO-BUSYSTATUS:BUSY"]) {
    test(`M12 / A.9.1: housekeeping ${h.split(":")[0]} is in notices only, not a loss`, () => {
      const base = importText(newCore(), cal(clean()));
      const r = importText(newCore(), cal(clean([h])));
      expect(Array.isArray(r.losses), "report.losses is a list (interface)").toBe(true);
      expect(r.notices, "visible in notices").not.toEqual(base.notices);
      expect(r.losses ?? [], "not in the window's losses").toEqual(base.losses ?? []);
      expect(r.losses ?? []).toEqual([]);
    });
  }
  test("M12 / A.9.1: housekeeping properties of many appointments do not make a loss line", () => {
    const r = importText(newCore(), cal(...Array.from({ length: 6 }, (_, i) => vevent(...timedLines(`m12-h${i}@x`, `H${i}`, ["CREATED:20270101T000000Z", "X-FOO:1", "TRANSP:OPAQUE"])))));
    expect(Array.isArray(r.losses), "report.losses is a list (interface)").toBe(true);
    expect(r.losses).toEqual([]);
  });
  test("M12 / A.9.3: attendees of two appointments are ONE grouped entry with a count", () => {
    const r = importText(newCore(), cal(
      vevent(...timedLines("m12-a@x", "First", ["ATTENDEE:mailto:a@b.c", "ORGANIZER:mailto:o@b.c"])),
      vevent(...timedLines("m12-b@x", "Second", ["ATTENDEE:mailto:a@b.c"]))));
    expect((needLoss(r, "attendees") && r.losses.filter((l) => l.kind === "attendees"))).toHaveLength(1);
    expect(needLoss(r, "attendees").count).toBeGreaterThanOrEqual(2);
    expect(lossTitles(r, "attendees").sort()).toEqual(["First", "Second"]);
  });
  test("M12 / A.4.1: ACTION:NONE leaves the report as for a clean import", () => {
    expect(visible(importText(newCore(), cal(clean(alarm("TRIGGER:-PT15M", "NONE")))))).toBe(baseline());
  });
  test("M12 / A.4.4: a report titles list is capped at 20, count is the true number", () => {
    const r = importText(newCore(), cal(...Array.from({ length: 30 }, (_, i) => vevent(...timedLines(`m12-c${i}@x`, `Cap ${i}`, ["ATTENDEE:mailto:a@b.c"])))));
    expect(needLoss(r, "attendees").titles.length).toBe(20);
    expect(needLoss(r, "attendees").count).toBeGreaterThanOrEqual(30);
  });
  test("A.9.2: the report names titles and no UID in the losses titles (also for an appointment without title)", () => {
    const r = importText(newCore(), cal(
      vevent(...timedLines("SECRETUID-1@host.example", "Titled", ["ATTENDEE:mailto:a@b.c", ...alarm("TRIGGER:PT5M")])),
      vevent("UID:SECRETUID-2@host.example", "DTSTART;TZID=Europe/Berlin:20270615T100000", "DTEND;TZID=Europe/Berlin:20270615T110000", "ATTENDEE:mailto:a@b.c", "ATTACH:https://e.x/f"),
      vevent(...timedLines("SECRETUID-3@host.example", "Rule", ["RRULE:FREQ=MONTHLY;BYDAY=1TU"]))));
    expect(Array.isArray(r.losses), "report.losses is a list").toBe(true);
    const s = JSON.stringify(r.losses);
    expect(s).not.toContain("SECRETUID");
    expect(s).not.toContain("evt-");
    expect(lossTitles(r, "attendees")).toContain("Titled");
    expect(lossTitles(r, "repeat")).toEqual(["Rule"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("M13 hostile input (A.10): bounded time, no crash", () => {
  const MAX = 20_000;
  const timeIt = (fn: () => any): number => { const t = Date.now(); fn(); return Date.now() - t; };
  test("M13: oversized and malformed triggers and durations are reported or ignored, the appointment is still created", () => {
    const core = newCore();
    const bad = ["-P99999999999D", "-PT" + "9".repeat(5000) + "M", "-PTXM", "P", "PT", "-P1Y2M", "--PT5M", "PT5M5M", "-P0.5D", "", "garbage", "-PT-5M"];
    let r: any;
    const ms = timeIt(() => { r = importText(core, cal(...bad.map((t, i) => vevent(...timedLines(`m13-${i}@x`, `Bad ${i}`, alarm(`TRIGGER:${t}`)))))); });
    expect(ms).toBeLessThan(MAX);
    expect(r.failed).toEqual([]);
    expect(r.created).toHaveLength(bad.length);
    expect(remindersOf(core)).toEqual([]);
  });
  test("M13: 10,000 alarms in one VEVENT: the closest is kept, the report is bounded", () => {
    const core = newCore();
    const alarms = Array.from({ length: 10_000 }, (_, i) => alarm(`TRIGGER:-PT${i + 1}M`)).flat();
    let r: any;
    const ms = timeIt(() => { r = importText(core, cal(vevent(...timedLines("m13-alarms@x", "Many alarms", alarms)))); });
    expect(ms).toBeLessThan(MAX);
    expect(remindersOf(core).map((x) => x.minutes_before)).toEqual([1]);
    expect(needLoss(r, "reminder").titles.length).toBeLessThanOrEqual(20);
  });
  test("M13: 10,000 EXDATE lines and 10,000 values in one VEVENT: bounded, no crash", () => {
    const core = newCore();
    const lines = Array.from({ length: 10_000 }, (_, i) => `EXDATE;VALUE=DATE:${utcZ(Date.UTC(2020, 0, 1) + i * 86_400_000).slice(0, 8)}`);
    const list = "EXDATE;VALUE=DATE:" + Array.from({ length: 10_000 }, (_, i) => utcZ(Date.UTC(2000, 0, 1) + i * 86_400_000).slice(0, 8)).join(",");
    let r: any;
    const ms = timeIt(() => { r = importText(core, cal(vevent(...weeklyBase("m13-ex@x", "Many dates", [...lines, list])))); });
    expect(ms).toBeLessThan(MAX);
    expect(r.failed).toEqual([]);
    expect(r.created).toEqual(["m13-ex@x"]);
    expect(overridesOf(core)).toEqual([]);
    expect(needLoss(r, "removed-date").titles.length).toBeLessThanOrEqual(20);
    expect(needLoss(r, "removed-date").count).toBeGreaterThanOrEqual(1);
  });
  test("M13: malformed DURATION and EXDATE values do not stop the import", () => {
    const core = newCore();
    const r = importText(core, cal(
      vevent("UID:m13-d@x", "DTSTART:20270615T080000Z", "DURATION:PXH", "SUMMARY:Bad duration"),
      vevent(...weeklyBase("m13-e@x", "Bad exdate", ["EXDATE:notadate", "EXDATE;VALUE=DATE:2027", "EXDATE;TZID=Nope/Nope:20270622T090000"]))));
    expect(r.failed).toEqual([]);
    expect([...r.created].sort()).toEqual(["m13-d@x", "m13-e@x"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.8 place in the description", () => {
  const desc = (core: ReturnType<typeof newCore>, uid: string): string => {
    const row = eventRow(core, idOf(uid));
    expect(row, `appointment ${uid} exists under its derived id`).toBeDefined();
    return row.description;
  };
  test("A.8: LOCATION becomes the first line, the original notes follow", () => {
    const core = newCore();
    importText(core, cal(vevent(...timedLines("p-1@x", "P", ["LOCATION:Room 4\\, Floor 2", "DESCRIPTION:My notes"]))));
    const d = desc(core, "p-1@x");
    expect(d.split("\n")[0]).toBe("Location: Room 4, Floor 2");
    expect(d.endsWith("My notes")).toBe(true);
    expect(d.split("My notes").length - 1).toBe(1);
  });
  test("A.8: a place without notes", () => {
    const core = newCore();
    importText(core, cal(vevent(...timedLines("p-2@x", "P", ["LOCATION:Hall"]))));
    expect(desc(core, "p-2@x").split("\n")[0]).toBe("Location: Hall");
  });
  test("A.8 / A.3.3: a second import does not add the place twice and writes nothing", () => {
    const core = newCore();
    const text = cal(vevent(...timedLines("p-3@x", "P", ["LOCATION:Room 4", "DESCRIPTION:My notes"])));
    importText(core, text);
    const first = desc(core, "p-3@x");
    const n = changeCount(core);
    const r = importText(core, text);
    expect(desc(core, "p-3@x")).toBe(first);
    expect(first.split("Location:").length - 1).toBe(1);
    expect(changeCount(core)).toBe(n);
    expect(r.unchanged).toEqual(["p-3@x"]);
  });
  test("A.8 / A.3.1: a newer file with another place replaces the place line, notes are not doubled", () => {
    const core = newCore();
    importText(core, cal(vevent(...timedLines("p-4@x", "P", ["LOCATION:Room 4", "DESCRIPTION:My notes"]))));
    importText(core, cal(vevent(...timedLines("p-4@x", "P", ["LOCATION:Hall", "DESCRIPTION:My notes"]))));
    const d = desc(core, "p-4@x");
    expect(d.split("\n")[0]).toBe("Location: Hall");
    expect(d).not.toContain("Room 4");
    expect(d.split("My notes").length - 1).toBe(1);
  });
  test("A.8: when the notes would pass the limit of 5,000 characters the place is left out and reported, the notes are not cut", () => {
    const core = newCore();
    const notes = "n".repeat(4995);
    const r = importText(core, cal(vevent(...timedLines("p-5@x", "Long notes", ["LOCATION:Room 4", `DESCRIPTION:${notes}`]))));
    expect(r.failed).toEqual([]);
    expect(r.created).toEqual(["p-5@x"]);
    expect(desc(core, "p-5@x")).toBe(notes);
    expect(lossTitles(r, "place")).toEqual(["Long notes"]);
  });
  test("A.8: notes of exactly 5,000 characters keep all of them", () => {
    const core = newCore();
    const notes = "n".repeat(5000);
    const r = importText(core, cal(vevent(...timedLines("p-6@x", "Max notes", ["LOCATION:R", `DESCRIPTION:${notes}`]))));
    expect(desc(core, "p-6@x")).toBe(notes);
    expect(lossTitles(r, "place")).toEqual(["Max notes"]);
  });
  test("A.8: a place that fits is not reported", () => {
    const r = importText(newCore(), cal(vevent(...timedLines("p-7@x", "Fits", ["LOCATION:Room 4", `DESCRIPTION:${"n".repeat(4000)}`]))));
    expect(lossOf(r, "place")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe("DC-18 A export of reminders (X1 to X4)", () => {
  const unfold = (t: string) => t.replace(/\r\n[ \t]/g, "").split("\r\n").filter(Boolean);
  interface Block { props: string[]; alarms: string[][] }
  function blocks(text: string): Block[] {
    const out: Block[] = [];
    let cur: Block | null = null, al: string[] | null = null;
    for (const l of unfold(text)) {
      if (l === "BEGIN:VEVENT") cur = { props: [], alarms: [] };
      else if (l === "END:VEVENT") { out.push(cur!); cur = null; }
      else if (l === "BEGIN:VALARM") al = [];
      else if (l === "END:VALARM") { cur!.alarms.push(al!); al = null; }
      else if (al) al.push(l);
      else if (cur) cur.props.push(l);
    }
    return out;
  }
  /** Independent ISO 8601 duration reader: minutes (negative = before). */
  function minutesOf(trigger: string): number {
    const m = /^TRIGGER[^:]*:(-?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(trigger);
    if (!m) throw new Error(`unreadable trigger ${trigger}`);
    const v = ((+(m[2] ?? 0)) * 7 * 1440 + (+(m[3] ?? 0)) * 1440 + (+(m[4] ?? 0)) * 60 + (+(m[5] ?? 0)) + (+(m[6] ?? 0)) / 60);
    return m[1] === "-" ? -v : v;
  }
  const byTitle = (bs: Block[], title: string): Block => {
    const b = bs.find((x) => x.props.some((p) => p === `SUMMARY:${title}`));
    expect(b, `exported VEVENT "${title}"`).toBeDefined();
    return b!;
  };
  function seedRem() {
    const c = newCore();
    const t = (title: string, hour: number, min: number) => c.createEvent({ title, description: "", startMs: Date.UTC(2027, 5, 15, hour, 0), endMs: Date.UTC(2027, 5, 15, hour + 1, 0), allDay: false }).id;
    for (const [title, h, m] of [["T0", 6, 0], ["T15", 7, 15], ["T90", 8, 90], ["T1440", 9, 1440]] as const) c.setReminder(t(title, h, 0), { minutesBefore: m, enabled: true });
    const d = (title: string, day: number, at: string | null) => {
      const id = c.createEvent({ title, description: "", startMs: new Date(2027, 5, day).getTime(), endMs: new Date(2027, 5, day, 23, 59, 59, 999).getTime(), allDay: true }).id;
      c.setReminder(id, { minutesBefore: 0, enabled: true, atTime: at });
    };
    d("D2000", 20, "20:00"); d("D0000", 21, "00:00"); d("D2130", 22, "21:30"); d("D0915", 23, "09:15"); d("Ddefault", 24, null);
    return c;
  }
  test("X1 / DC-18 A.1, A.2: each timed form is a DISPLAY VALARM with the escaped title and a trigger that reads back to the same moment", () => {
    const c = newCore();
    const mk = (title: string, m: number) => { const id = c.createEvent({ title, description: "", startMs: Date.UTC(2027, 5, 15, 10, 0), endMs: Date.UTC(2027, 5, 15, 11, 0), allDay: false }).id; c.setReminder(id, { minutesBefore: m, enabled: true }); };
    mk("A, b; c", 15); mk("Zero", 0); mk("Ninety", 90); mk("Day", 1440);
    const bs = blocks(exportText(c, X4_NOW));
    const want: Array<[string, string, number]> = [["A\\, b\\; c", "TRIGGER:-PT15M", 15], ["Zero", "TRIGGER:PT0S", 0], ["Ninety", "TRIGGER:-PT90M", 90], ["Day", "TRIGGER:-PT1440M", 1440]];
    for (const [title, trig, m] of want) {
      const b = byTitle(bs, title);
      expect(b.alarms, title).toHaveLength(1);
      expect(b.alarms[0]).toContain("ACTION:DISPLAY");
      expect(b.alarms[0]).toContain(`DESCRIPTION:${title}`);
      expect(b.alarms[0]).toContain(trig);
      const tr = b.alarms[0]!.find((l) => l.startsWith("TRIGGER"))!;
      expect(-minutesOf(tr) + 0, "minutes before the start").toBe(m);
    }
  });
  test("X1 / DC-18 A.2: whole-day reminders: the time from the day before until 00:00 of the first day (20:00 is -PT4H, 00:00 is -P1D)", () => {
    const bs = blocks(exportText(seedRem(), X4_NOW));
    const trig = (t: string) => {
      expect(byTitle(bs, t).alarms, `${t}: one VALARM`).toHaveLength(1);
      return byTitle(bs, t).alarms[0]!.find((l) => l.startsWith("TRIGGER"))!;
    };
    expect(trig("D2000")).toBe("TRIGGER:-PT4H");
    expect(trig("D0000")).toBe("TRIGGER:-P1D");
    expect(trig("Ddefault")).toBe("TRIGGER:-PT4H");
    expect(-minutesOf(trig("D2130")) + 0).toBe(150);
    expect(-minutesOf(trig("D0915")) + 0).toBe(14 * 60 + 45);
    for (const t of ["D2000", "D0000", "D2130", "D0915", "Ddefault"]) expect(byTitle(bs, t).alarms, t).toHaveLength(1);
  });
  test("X1 / DC-18 A.1: a series carries one VALARM, in the VEVENT with the RRULE", () => {
    const c = newCore();
    const e = c.createEvent({ title: "Ser", description: "", startMs: Date.UTC(2027, 5, 15, 7, 0), endMs: Date.UTC(2027, 5, 15, 7, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=4" });
    c.setReminder(e.id, { minutesBefore: 10, enabled: true });
    const bs = blocks(exportText(c, X4_NOW));
    expect(bs).toHaveLength(1);
    expect(bs[0]!.props.some((p) => p.startsWith("RRULE:"))).toBe(true);
    expect(bs[0]!.alarms).toHaveLength(1);
  });
  test("X2 / DC-18 A.3: a switched-off reminder is not a VALARM but X-TIDE-REMINDER-OFF (minutes, or the time for a whole-day appointment)", () => {
    const c = newCore();
    const t = c.createEvent({ title: "OffT", description: "", startMs: Date.UTC(2027, 5, 15, 10, 0), endMs: Date.UTC(2027, 5, 15, 11, 0), allDay: false });
    c.setReminder(t.id, { minutesBefore: 30, enabled: false });
    const d = c.createEvent({ title: "OffD", description: "", startMs: new Date(2027, 5, 20).getTime(), endMs: new Date(2027, 5, 20, 23, 59, 59, 999).getTime(), allDay: true });
    c.setReminder(d.id, { minutesBefore: 0, enabled: false, atTime: "20:00" });
    const text = exportText(c, X4_NOW);
    const bs = blocks(text);
    expect(byTitle(bs, "OffT").alarms).toEqual([]);
    expect(byTitle(bs, "OffT").props).toContain("X-TIDE-REMINDER-OFF:30");
    expect(byTitle(bs, "OffD").alarms).toEqual([]);
    expect(byTitle(bs, "OffD").props).toContain("X-TIDE-REMINDER-OFF:20:00");
    expect(text).not.toContain("VALARM");
  });
  test("X3 / DC-18 A.4: a changed date carries the same VALARM as its series, a cancelled date carries none", () => {
    const c = newCore();
    const e = c.createEvent({ title: "Ser", description: "", startMs: Date.UTC(2027, 5, 15, 7, 0), endMs: Date.UTC(2027, 5, 15, 7, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=6" });
    c.setReminder(e.id, { minutesBefore: 10, enabled: true });
    const sid = c.listSeries()[0]!.seriesId;
    c.updateOccurrence(sid, "20270622T090000", { cancelled: true });
    c.updateOccurrence(sid, "20270629T090000", { title: "Changed" });
    const bs = blocks(exportText(c, X4_NOW));
    const series = bs.find((b) => b.props.some((p) => p.startsWith("RRULE:")))!;
    const changed = byTitle(bs, "Changed");
    const cancelled = bs.find((b) => b.props.includes("STATUS:CANCELLED"))!;
    expect(changed.alarms).toHaveLength(1);
    // DC-18 A.4: same ACTION and TRIGGER; DESCRIPTION is the title of that date
    expect(changed.alarms[0]!.filter((l) => !l.startsWith("DESCRIPTION"))).toEqual(series.alarms[0]!.filter((l) => !l.startsWith("DESCRIPTION")));
    expect(changed.alarms[0]).toContain("DESCRIPTION:Changed");
    expect(series.alarms[0]).toContain("DESCRIPTION:Ser");
    expect(cancelled.alarms).toEqual([]);
  });
  test("X4 / DC-18 A.6: appointments without a reminder export byte-identical to the export before the amendment", () => {
    const c = newCore();
    seedNoReminders(c);
    const golden = readFileSync(join(import.meta.dirname, "fixtures", "ics_move_x4_golden.ics"), "utf8");
    expect(exportText(c, X4_NOW)).toBe(golden);
  });
  test("X4 / DC-18 A.1: a reminder on one appointment changes only that appointment's block", () => {
    const c = newCore();
    seedNoReminders(c);
    const before = exportText(c, X4_NOW);
    c.setReminder(X4_IDS.plain, { minutesBefore: 15, enabled: true });
    const after = exportText(c, X4_NOW);
    const b = unfold(before), a = unfold(after);
    const added = a.filter((l) => !b.includes(l));
    expect(added.every((l) => ["BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "END:VALARM"].includes(l) || l.startsWith("DESCRIPTION:Plain"))).toBe(true);
    expect(b.filter((l) => !a.includes(l))).toEqual([]);
    const bo = blocks(before), ao = blocks(after);
    for (const i of [0, 1, 2, 4]) expect(ao[i]).toEqual(bo[i]);
  });

  // ---- X6 / DC-18 A.6: RECURRENCE-ID has the form of the series' DTSTART; a whole-day date ends date + length
  const ev6 = (p: Partial<IcsEvent> & { event_id: string }): IcsEvent => ({
    calendar_id: "local", title: "Event", description: "", all_day: false, start_date: null, end_date: null,
    start_wall: null, end_wall: null, tz_id: null, utc_start_ms: null, utc_end_ms: null, ...p,
  });
  const exp6 = (events: IcsEvent[], rule: string, overrides: IcsOverride[]): string => exportToIcs({
    calendars: [{ calendar_id: "local", title: "My Calendar" }], events,
    series: [{ series_id: "ser-x6", base_event_id: events[0]!.event_id, recurrence_rule: rule }],
    overrides: overrides.map((o) => ({ ...o, series_id: "ser-x6" })), nowMs: X4_NOW,
  });
  const ov6 = (rid: string, o: Partial<IcsOverride> = {}): IcsOverride => ({ series_id: "x", recurrence_id: rid, cancelled: false, title: null, start_wall: null, end_wall: null, tz_id: null, ...o });
  const prop = (b: Block, name: string): string => {
    const p = b.props.find((x) => x.startsWith(name + ":") || x.startsWith(name + ";"));
    expect(p, `${name} present`).toBeDefined();
    return p!;
  };
  /** Independent reader: the instant (ms) of DTSTART/RECURRENCE-ID, a DATE as UTC midnight. */
  function instantOf(line: string): number {
    const m = /^[A-Z-]+((?:;[^:]+)*):(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(line)!;
    const [, params, y, mo, d, h, mi, se, z] = m;
    const naive = Date.UTC(+y!, +mo! - 1, +d!, +(h ?? 0), +(mi ?? 0), +(se ?? 0));
    const tz = /TZID=([^;]+)/.exec(params!)?.[1];
    if (z || !tz) return naive;
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    const off = (t: number): number => { const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, +x.value])); return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - t; };
    let t = naive - off(naive); t = naive - off(t); return t;
  }
  test("X6 / DC-18 A.6: a zoned series writes RECURRENCE-ID with the series' TZID, and it reads back to the occurrence's instant (also across the clock change)", () => {
    const base = ev6({ event_id: "evt-x6-zoned", title: "Zoned", tz_id: "Europe/Berlin", start_wall: "09:00:00", end_wall: "10:00:00", utc_start_ms: Date.UTC(2027, 9, 19, 7, 0), utc_end_ms: Date.UTC(2027, 9, 19, 8, 0) });
    const bs = blocks(exp6([base], "FREQ=WEEKLY;BYDAY=TU;COUNT=8", [ov6("20271026T090000", { cancelled: true }), ov6("20271102T090000", { title: "Changed", start_wall: "2027-11-02T10:00", end_wall: "2027-11-02T11:00" })]));
    const series = bs.find((b) => b.props.some((p) => p.startsWith("RRULE:")))!;
    expect(prop(series, "DTSTART")).toBe("DTSTART;TZID=Europe/Berlin:20271019T090000");
    const cancelled = bs.find((b) => b.props.includes("STATUS:CANCELLED"))!;
    const changed = byTitle(bs, "Changed");
    expect(prop(cancelled, "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Berlin:20271026T090000");
    expect(prop(changed, "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Berlin:20271102T090000");
    expect(instantOf(prop(cancelled, "RECURRENCE-ID"))).toBe(Date.UTC(2027, 9, 26, 7, 0)); // CEST
    expect(instantOf(prop(changed, "RECURRENCE-ID"))).toBe(Date.UTC(2027, 10, 2, 8, 0)); // CET
  });
  test("X6 / DC-18 A.6: a UTC series writes RECURRENCE-ID in UTC (Z)", () => {
    const base = ev6({ event_id: "evt-x6-utc", title: "Utc", utc_start_ms: Date.UTC(2027, 5, 15, 7, 0), utc_end_ms: Date.UTC(2027, 5, 15, 8, 0) });
    const bs = blocks(exp6([base], "FREQ=WEEKLY;BYDAY=TU;COUNT=8", [ov6("20270622T070000", { cancelled: true })]));
    const series = bs.find((b) => b.props.some((p) => p.startsWith("RRULE:")))!;
    expect(prop(series, "DTSTART")).toBe("DTSTART:20270615T070000Z");
    const cancelled = bs.find((b) => b.props.includes("STATUS:CANCELLED"))!;
    expect(prop(cancelled, "RECURRENCE-ID")).toBe("RECURRENCE-ID:20270622T070000Z");
    expect(instantOf(prop(cancelled, "RECURRENCE-ID"))).toBe(Date.UTC(2027, 5, 22, 7, 0));
  });
  for (const [label, last] of [["one day", "2027-06-20"], ["three days", "2027-06-22"]] as const) {
    test(`X6 / DC-18 A.6: a whole-day series (${label}) writes RECURRENCE-ID;VALUE=DATE and every changed or cancelled date ends date + the series' length`, () => {
      const len = (Date.parse(last) - Date.parse("2027-06-20")) / 86_400_000 + 1;
      const base = ev6({ event_id: "evt-x6-day", title: "Day", all_day: true, start_date: "2027-06-20", end_date: last });
      const bs = blocks(exp6([base], "FREQ=WEEKLY;COUNT=8", [ov6("20270627T000000", { cancelled: true }), ov6("20270704T000000", { title: "Changed day" })]));
      const series = bs.find((b) => b.props.some((p) => p.startsWith("RRULE:")))!;
      expect(prop(series, "DTSTART")).toBe("DTSTART;VALUE=DATE:20270620");
      const cancelled = bs.find((b) => b.props.includes("STATUS:CANCELLED"))!;
      const changed = byTitle(bs, "Changed day");
      expect(prop(cancelled, "RECURRENCE-ID")).toBe("RECURRENCE-ID;VALUE=DATE:20270627");
      expect(prop(changed, "RECURRENCE-ID")).toBe("RECURRENCE-ID;VALUE=DATE:20270704");
      const endOf = (b: Block): number => instantOf(prop(b, "DTEND"));
      const startOf = (b: Block): number => instantOf(prop(b, "DTSTART"));
      expect(startOf(cancelled)).toBe(Date.UTC(2027, 5, 27));
      expect(endOf(cancelled) - startOf(cancelled), "cancelled date: end = date + length").toBe(len * 86_400_000);
      expect(startOf(changed)).toBe(Date.UTC(2027, 6, 4));
      expect(endOf(changed) - startOf(changed), "changed date: end = date + length").toBe(len * 86_400_000);
      expect(prop(cancelled, "DTEND")).toMatch(/^DTEND;VALUE=DATE:/);
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.5 a value without a zone takes the zone of its series' DTSTART", () => {
  const series = (dtstart: string, extra: string[]) => vevent("UID:z-s@x", dtstart, "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=10", "SUMMARY:Zone series", ...extra);
  test("A.5: zoned series (Berlin) read on a New York device: floating EXDATE and RECURRENCE-ID are Berlin wall clocks", () => {
    setTz("America/New_York");
    const core = newCore();
    const r = importText(core, cal(
      series("DTSTART;TZID=Europe/Berlin:20270615T090000", ["DTEND;TZID=Europe/Berlin:20270615T093000", "EXDATE:20270622T090000"]),
      vevent("UID:z-s@x", "RECURRENCE-ID:20270629T090000", "DTSTART;TZID=Europe/Berlin:20270629T100000", "DTEND;TZID=Europe/Berlin:20270629T103000", "SUMMARY:Changed"),
    ));
    expect(r.failed).toEqual([]);
    // A.7.5: Tide stores the series in the device's zone (New York). 09:00 Berlin summer time = 07:00Z = 03:00 EDT (UTC-4):
    // the keys are the New York wall clocks of the SAME dates, and the changed start 10:00 Berlin = 08:00Z = 04:00 EDT.
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled, o.title])).toEqual([["20270622T030000", 1, null], ["20270629T030000", 0, "Changed"]]);
    // A.5 a: the full wall clock the window writes (and the calendar reads), not a time alone
    expect(overridesOf(core)[1]!.start_wall).toBe("2027-06-29T04:00");
    expect(overridesOf(core)[1]!.end_wall).toBe("2027-06-29T04:30");
    expect(lossOf(r, "removed-date")).toBeUndefined();
  });
  test("A.5 / A.7.5: a Tide export made on a Berlin device and imported on a New York device keeps the removed and the changed date (keys of the New York series), and reports the hour-off weeks", () => {
    setTz(BERLIN);
    const a = newCore("berlin");
    const e = a.createEvent({ title: "Weekly", description: "", startMs: Date.UTC(2027, 9, 19, 7, 0), endMs: Date.UTC(2027, 9, 19, 7, 30), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=8" });
    const sid = a.listSeries().find((x) => x.baseEventId === e.id)!.seriesId;
    // 2027-10-26 is a Tuesday before the European clock change (31 Oct), 2027-11-02 after it
    a.updateOccurrence(sid, "20271026T090000", { cancelled: true });
    a.updateOccurrence(sid, "20271102T090000", { title: "Weekly moved", start_wall: "2027-11-02T10:00", end_wall: "2027-11-02T10:30" });
    const file = exportText(a, X4_NOW);
    setTz("America/New_York");
    const b = newCore("ny");
    const r = importText(b, file);
    expect(r.failed).toEqual([]);
    // hand calculation (no product code): the first date is 07:00Z = 03:00 EDT; New York changes its clocks on 7 Nov,
    // so on 26 Oct and 2 Nov the New York series still runs at 03:00 EDT. The removed date is 26 Oct (07:00Z), the
    // changed date is 2 Nov: its own start 10:00 CET = 09:00Z = 05:00 EDT (python3 zoneinfo). The file's date 2 Nov 09:00 CET (08:00Z) is an
    // hour off the New York series date (07:00Z): A.7.5 c declares it, so only the changed start is compared as an instant.
    const ovs = overridesOf(b);
    expect(ovs.map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20271026T030000", 1], ["20271102T030000", 0]]);
    expect(ovs[1]!.title).toBe("Weekly moved");
    expect(ovs[1]!.start_wall).toBe("2027-11-02T05:00");
    expect(ovs[1]!.end_wall).toBe("2027-11-02T05:30");
    expect(eventRow(b, e.id).utc_start_ms, "the series starts at the same instant").toBe(Date.UTC(2027, 9, 19, 7, 0));
    expect(needLoss(r, "hour-off").titles).toContain("Weekly");
  });
  test("A.5: UTC series (DTSTART ends in Z): a value without zone is UTC", () => {
    const core = newCore();
    importText(core, cal(series("DTSTART:20270615T070000Z", ["DTEND:20270615T073000Z", "EXDATE:20270622T070000"])));
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20270622T090000", 1]]); // 07:00Z = 09:00 Berlin wall
  });
  test("A.5: floating series (no zone either): a value without zone is local time, a UTC value is converted", () => {
    setTz("America/New_York");
    const core = newCore();
    importText(core, cal(series("DTSTART:20270615T090000", ["DTEND:20270615T093000", "EXDATE:20270622T090000", "EXDATE:20270629T130000Z"])));
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled])).toEqual([["20270622T090000", 1], ["20270629T090000", 1]]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.5 a changed date that moves to another day (one changed date on the new day)", () => {
  const UID = "move-s@x";
  const fileMoved = (title = "Moved day") => cal(
    vevent(...weeklyBase(UID, "Weekly")),
    vevent(`UID:${UID}`, "RECURRENCE-ID;TZID=Europe/Berlin:20270629T090000", "DTSTART;TZID=Europe/Berlin:20270630T150000",
      "DTEND;TZID=Europe/Berlin:20270630T153000", `SUMMARY:${title}`),
  );
  const jun = range(2027, 6, 14, 2027, 7, 14);
  test("A.5 a: it is ONE changed date of the series (no cancelled date, no separate appointment), and the calendar shows it on the new day", () => {
    const core = newCore();
    const r = importText(core, fileMoved());
    expect(r.failed).toEqual([]);
    expect(r.losses ?? [], "nothing is lost").toEqual([]);
    expect(eventCount(core), "no separate appointment: only the series' own appointment").toBe(1);
    expect(seriesRows(core).map((x) => x.base_event_id)).toEqual([idOf(UID)]);
    expect(overridesOf(core).map((o) => [o.recurrence_id, o.cancelled, o.title, o.start_wall, o.end_wall])).toEqual([
      ["20270629T090000", 0, "Moved day", "2027-06-30T15:00", "2027-06-30T15:30"]]);
    expect(shown(core, ...jun)).toEqual([
      { title: "Weekly", start: "2027-06-15T09:00", end: "2027-06-15T09:30", allDay: false },
      { title: "Weekly", start: "2027-06-22T09:00", end: "2027-06-22T09:30", allDay: false },
      { title: "Moved day", start: "2027-06-30T15:00", end: "2027-06-30T15:30", allDay: false },
      { title: "Weekly", start: "2027-07-06T09:00", end: "2027-07-06T09:30", allDay: false },
      { title: "Weekly", start: "2027-07-13T09:00", end: "2027-07-13T09:30", allDay: false },
    ]);
  });
  test("A.5 a: importing again writes 0 change records", () => {
    const core = newCore();
    importText(core, fileMoved());
    const n = changeCount(core), dump = fullDump(core);
    const r = importText(core, fileMoved());
    expect(changeCount(core)).toBe(n);
    expect(fullDump(core)).toBe(dump);
    expect(r.created).toEqual([]); expect(r.updated).toEqual([]); expect(r.failed).toEqual([]);
  });
  test("A.5 b: a newer file with another title updates the changed date, no second copy", () => {
    const core = newCore();
    importText(core, fileMoved());
    importText(core, fileMoved("Moved again"));
    expect(eventCount(core)).toBe(1);
    expect(shown(core, ...jun).map((c) => [c.title, c.start])).toContainEqual(["Moved again", "2027-06-30T15:00"]);
    expect(shown(core, ...jun).some((c) => c.title === "Moved day")).toBe(false);
  });
  test("A.5 b: the date removed in Tide stays removed when the file still carries it", () => {
    const core = newCore();
    importText(core, cal(vevent(...weeklyBase(UID, "Weekly"))));
    expect(eventRow(core, idOf(UID)), "the appointment exists under its derived id").toBeDefined();
    core.updateOccurrence(serIdOf(idOf(UID)), "20270629T090000", { cancelled: true });
    const r = importText(core, fileMoved());
    expect(shown(core, ...jun).some((c) => c.start.startsWith("2027-06-29") || c.start.startsWith("2027-06-30")), "removed in Tide: no chip on either day").toBe(false);
    expect([...lossTitles(r, "removed-date"), ...lossTitles(r, "changed-date")], "reported").not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("5,000 appointments (A.3.3, A.10 M1 at size)", () => {
  test("a 5,000 appointment file imports, and a second import writes 0 change records", () => {
    const core = newCore();
    const parts: string[][] = [];
    for (let i = 0; i < 5000; i++) {
      const s = Date.UTC(2027, 0, 1, 8, 0) + i * 3_600_000;
      parts.push(vevent(`UID:big-${i}@x`, `DTSTART:${utcZ(s)}`, `DTEND:${utcZ(s + 1_800_000)}`, `SUMMARY:Big ${i}`, ...alarm("TRIGGER:-PT15M")));
    }
    const text = cal(...parts);
    const t0 = Date.now();
    const r = importText(core, text);
    const first = Date.now() - t0;
    expect(r.failed).toEqual([]);
    expect(r.created).toHaveLength(5000);
    expect(r.reminders).toBe(5000);
    expect(eventCount(core)).toBe(5000);
    expect(remindersOf(core)).toHaveLength(5000);
    const n = changeCount(core);
    const t1 = Date.now();
    const r2 = importText(core, text);
    const second = Date.now() - t1;
    expect(changeCount(core), "second run writes 0 change records").toBe(n);
    expect(r2.unchanged).toHaveLength(5000);
    expect(r2.created).toEqual([]); expect(r2.updated).toEqual([]);
    // generous bounds: only a runaway (quadratic work) fails
    expect(first, `first import ${first} ms`).toBeLessThan(150_000);
    expect(second, `second import ${second} ms`).toBeLessThan(150_000);
  }, 400_000);
});
