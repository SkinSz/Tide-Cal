// Builder's own checks of the pure helpers of DC-23 / DC-18 Appendix A (the acceptance tests are written elsewhere).
import { describe, it, expect } from "vitest";
import { importEventId, importReminderMemberId, simplifyRule, rulesEqual, groupLosses, parseDuration, zoneFromTzid, parseIcs, planImport } from "../src/interop/ics_import.ts";
import { reminderTrigger } from "../src/interop/ics_export.ts";
import { reminderMinutesLabel } from "../src/application/reminder_engine.ts";
import { WINDOWS_ZONES } from "../src/interop/windows_zones.ts";
import { isIANAZoneGuard } from "../src/interop/ics_shared.ts";
import { expandOccurrences } from "../src/domain/recurrence_conflicts.ts";

describe("A.2 derived id", () => {
  it("is canonical, stable, and keeps a Tide id", () => {
    const id = importEventId("abc@example.com");
    expect(id).toMatch(/^evt-[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(importEventId(" abc@example.com ")).toBe(id);
    expect(importEventId("ABC@example.com")).not.toBe(id);
    const t = "evt-12345678-1234-1234-1234-123456789abc";
    expect(importEventId(t)).toBe(t);
    expect(importReminderMemberId(id)).toMatch(/^rem-ics-[0-9a-f]{32}$/);
  });
});

describe("A.6 simplifyRule", () => {
  it("removes only equal parts", () => {
    expect(simplifyRule("FREQ=WEEKLY;WKST=MO;BYDAY=MO", "2026-01-05")).toBe("FREQ=WEEKLY;BYDAY=MO");
    expect(simplifyRule("FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=MO", "2026-01-05")).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO");
    expect(simplifyRule("FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=MO,SU", "2026-01-05")).toContain("WKST=SU");
    expect(simplifyRule("FREQ=DAILY;WKST=SU", "2026-01-05")).toBe("FREQ=DAILY");
    expect(simplifyRule("FREQ=MONTHLY;BYMONTHDAY=31", "2026-01-31")).toBe("FREQ=MONTHLY");
    expect(simplifyRule("FREQ=MONTHLY;BYMONTHDAY=30", "2026-01-31")).toContain("BYMONTHDAY");
    expect(simplifyRule("FREQ=MONTHLY;BYDAY=TU;BYMONTHDAY=5", "2026-01-05")).toContain("BYMONTHDAY");
    expect(simplifyRule("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "2024-02-29")).toBe("FREQ=YEARLY");
    expect(simplifyRule("FREQ=YEARLY;BYMONTH=3", "2024-02-29")).toContain("BYMONTH");
    expect(simplifyRule("FREQ=YEARLY;BYMONTHDAY=29", "2024-02-29")).toContain("BYMONTHDAY");
  });
  it("UNTIL date and instant are equal", () => {
    expect(rulesEqual("FREQ=DAILY;UNTIL=20260930", "FREQ=DAILY;UNTIL=20260930T070000Z", "America/Los_Angeles")).toBe(true);
    expect(rulesEqual("FREQ=DAILY;UNTIL=20260930", "FREQ=DAILY;UNTIL=20261001T070000Z", "UTC")).toBe(false);
  });
});

describe("helpers", () => {
  it("durations", () => {
    expect(parseDuration("-PT15M")).toBe(-900);
    expect(parseDuration("P1DT2H")).toBe(93600);
    expect(parseDuration("PT0S")).toBe(0);
    for (const bad of ["P", "PT", "-PT", "15M", "PT99999999999M", "garbage"]) expect(parseDuration(bad)).toBeNull();
  });
  it("export triggers", () => {
    expect(reminderTrigger(false, 15, null)).toBe("-PT15M");
    expect(reminderTrigger(false, 0, null)).toBe("PT0S");
    expect(reminderTrigger(true, 0, "20:00")).toBe("-PT4H");
    expect(reminderTrigger(true, 0, null)).toBe("-PT4H");
    expect(reminderTrigger(true, 0, "00:00")).toBe("-P1D");
    expect(reminderTrigger(true, 0, "20:30")).toBe("-PT3H30M");
  });
  it("labels", () => {
    expect(reminderMinutesLabel(120)).toBe("2 hours before");
    expect(reminderMinutesLabel(0)).toBe("At the start");
    expect(reminderMinutesLabel(2880)).toBe("2 days before");
    expect(reminderMinutesLabel(45)).toBe("45 minutes before");
  });
  it("every Windows zone is a zone the runtime knows", () => {
    for (const [w, z] of Object.entries(WINDOWS_ZONES)) expect(isIANAZoneGuard(z), `${w} -> ${z}`).toBe(true);
    expect(zoneFromTzid("W. Europe Standard Time")).toBe("Europe/Berlin");
    expect(zoneFromTzid("Nowhere Standard Time")).toBeNull();
  });
  it("loss groups count appointments once and cap titles", () => {
    const l = Array.from({ length: 30 }, (_, i) => ({ kind: "reminder" as const, uid: `u${i}`, title: `t${i}` }));
    l.push({ kind: "reminder", uid: "u0", title: "t0" });
    const g = groupLosses(l);
    expect(g).toEqual([{ kind: "reminder", count: 30, titles: l.slice(0, 20).map((x) => x.title) }]);
  });
});

describe("parser", () => {
  const ics = (body: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20260105T100000Z\r\nDTEND:20260105T110000Z\r\nSUMMARY:S\r\n${body}END:VEVENT\r\nEND:VCALENDAR\r\n`;
  it("keeps alarm properties out of the appointment", () => {
    const p = parseIcs(ics("BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:ALARM\r\nSUMMARY:X\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\n"));
    expect(p.events[0]!.description).toBe("");
    expect(p.events[0]!.summary).toBe("S");
    expect(p.events[0]!.alarms).toEqual([{ action: "DISPLAY", related: "START", offsetSec: -3600, absoluteMs: null }]);
  });
  it("bounds alarms and EXDATE values", () => {
    const al = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT1M\r\nEND:VALARM\r\n".repeat(10_000);
    const ex = "EXDATE:" + Array.from({ length: 10_000 }, (_, i) => `2026${String(1 + (i % 12)).padStart(2, "0")}15T100000Z`).join(",") + "\r\n";
    const p = parseIcs(ics(al + ex));
    expect(p.events[0]!.alarms!.length).toBe(20);
    expect(p.events[0]!.exdates!.length).toBe(2000);
    expect(p.skipped.some((s) => s.lossKind === "reminder")).toBe(true);
  });
  it("parser skips reach the plan as notices and losses", () => {
    const p = parseIcs(ics("ATTENDEE:mailto:x@y\r\nLOCATION:Room 1\r\n"));
    const { plan, notices } = planImport(p, { liveIds: new Set(), tombstonedIds: new Set(), seriesByBase: new Map(), tzByBase: new Map() });
    expect(notices.some((n) => n.includes("ATTENDEE"))).toBe(true);
    expect(plan.losses!.some((l) => l.kind === "attendees" && l.title === "S")).toBe(true);
    const a = plan.actions[0] as { description: string };
    expect(a.description).toBe("Location: Room 1");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { applyImportPlan, buildExistingIndex } from "../src/interop/ics_import.ts";
import { exportToIcs, buildExportInput } from "../src/interop/ics_export.ts";
import { createHash as sha } from "node:crypto";
/** A real device id; changes of any other form are invalid (DC-01 3.5 f). */
const devId = (name: string): string => "d-" + sha("sha256").update(name).digest("hex");

const dir = mkdtempSync(join(tmpdir(), "tide-move-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (core: EventCore, text: string) => {
  const { plan } = planImport(parseIcs(text), buildExistingIndex(core));
  return applyImportPlan(core, plan);
};
const rows = (core: EventCore) => (core.db.prepare("SELECT COUNT(*) AS n FROM changes").get() as { n: number }).n;

describe("whole import", () => {
  const file = [
    "BEGIN:VCALENDAR", "VERSION:2.0",
    "BEGIN:VEVENT", "UID:w1", "DTSTART;TZID=W. Europe Standard Time:20260105T100000", "DTEND;TZID=W. Europe Standard Time:20260105T110000",
    "SUMMARY:Weekly", "LOCATION:Room 1", "RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6", "EXDATE;TZID=W. Europe Standard Time:20260112T100000",
    "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT2H", "END:VALARM", "END:VEVENT",
    "BEGIN:VEVENT", "UID:d1", "DTSTART;VALUE=DATE:20260301", "DTEND;VALUE=DATE:20260302", "SUMMARY:Day", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT4H", "END:VALARM", "END:VEVENT",
    "END:VCALENDAR", "",
  ].join("\r\n");
  it("second run of an unchanged file adds 0 change records; export round-trips", () => {
    const core = new EventCore(join(dir, "a.db"), devId("dev-a"));
    const r1 = run(core, file);
    expect(r1.failed).toEqual([]);
    expect(r1.created.sort()).toEqual(["d1", "w1"]);
    expect(r1.reminders).toBe(2);
    expect(core.listSeries().length).toBe(1);
    expect(core.listSeries()[0]!.overrides.filter((o) => o.cancelled).length).toBe(1);
    const evs = core.listEvents();
    expect(evs.find((e) => e.title === "Weekly")!.description).toBe("Location: Room 1");
    const before = rows(core);
    const r2 = run(core, file);
    expect(rows(core)).toBe(before);
    expect(r2.unchanged.sort()).toEqual(["d1", "w1"]);
    expect(r2.created.length + r2.updated.length + r2.reminders).toBe(0);
    // Tide -> file -> same Tide: nothing changes either.
    const out = exportToIcs(buildExportInput(core, 1));
    expect(out).toContain("TRIGGER:-PT120M");
    expect(out).toContain("TRIGGER:-PT4H");
    const b2 = rows(core);
    const r3 = run(core, out);
    expect(r3.failed).toEqual([]);
    expect(rows(core)).toBe(b2);
    // ... and into an empty Tide: same reminders.
    const core2 = new EventCore(join(dir, "b.db"), devId("dev-b"));
    const r4 = run(core2, out);
    expect(r4.failed).toEqual([]);
    expect(core2.listEvents().length).toBe(2);
    expect(r4.reminders).toBe(2);
  });
});

describe("round 2", () => {
  const withZone = async (fn: () => void) => {
    const prev = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  };
  const cal = (...ev: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...ev, "END:VCALENDAR", ""].join("\r\n");
  const ve = (...l: string[]) => ["BEGIN:VEVENT", ...l, "END:VEVENT"].join("\r\n");
  it("A.5: a time without zone is read in the zone of the series' DTSTART, even when DTSTART comes after it", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r2a.db"), devId("dev-r2a"));
      const r = run(core, cal(ve("UID:z1", "EXDATE:20270603T090000", "RRULE:FREQ=DAILY;COUNT=10", "DTSTART;TZID=Asia/Tokyo:20270601T090000", "DTEND;TZID=Asia/Tokyo:20270601T100000", "SUMMARY:Tokyo")));
      expect(r.failed).toEqual([]);
      // 09:00 Tokyo = 00:00Z = 02:00 in Berlin (summer): the key is in the stored zone.
      expect(core.listSeries()[0]!.overrides.map((o) => o.recurrenceId)).toEqual(["20270603T020000"]);
    });
  });
  it("A.5 a, c: a date moved to another day is an ordinary changed date with full wall clocks; what it cannot hold is reported", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r2b.db"), devId("dev-r2b"));
      const f = cal(
        ve("UID:m1", "DTSTART;TZID=Europe/Berlin:20270601T090000", "DTEND;TZID=Europe/Berlin:20270601T100000", "RRULE:FREQ=DAILY;COUNT=10", "SUMMARY:Daily"),
        ve("UID:m1", "RECURRENCE-ID;TZID=Europe/Berlin:20270603T090000", "DTSTART;TZID=Europe/Berlin:20270605T140000", "DTEND;TZID=Europe/Berlin:20270606T010000", "SUMMARY:Moved", "LOCATION:Annex"),
      );
      const r = run(core, f);
      expect(r.failed).toEqual([]);
      expect(r.created).toEqual(["m1"]);
      expect(core.listSeries()[0]!.overrides.map((o) => [o.recurrenceId, o.cancelled, o.title, o.startWall, o.endWall]))
        .toEqual([["20270603T090000", false, "Moved", "2027-06-05T14:00", "2027-06-06T01:00"]]);
      expect(r.losses.find((l) => l.kind === "changed-date")?.titles).toEqual(["Moved"]);
      const n = rows(core);
      const r2 = run(core, f);
      expect(rows(core)).toBe(n);
      expect(r2.unchanged).toEqual(["m1"]);
    });
  });
  it("A.5 b: a newer file moves the date again and back to normal; a further import writes nothing", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r4b.db"), devId("dev-r4b"));
      const f = (s: string, e: string) => cal(
        ve("UID:b1", "DTSTART;TZID=Europe/Berlin:20271004T100000", "DTEND;TZID=Europe/Berlin:20271004T110000", "RRULE:FREQ=WEEKLY;BYDAY=MO", "SUMMARY:Team"),
        ve("UID:b1", "RECURRENCE-ID;TZID=Europe/Berlin:20271011T100000", `DTSTART;TZID=Europe/Berlin:${s}`, `DTEND;TZID=Europe/Berlin:${e}`, "SUMMARY:Team"),
      );
      run(core, f("20271012T150000", "20271012T160000"));
      run(core, f("20271011T150000", "20271011T160000"));
      expect(core.listSeries()[0]!.overrides[0]!.startWall).toBe("2027-10-11T15:00");
      run(core, f("20271011T100000", "20271011T110000"));
      const o = core.listSeries()[0]!.overrides[0]!;
      expect([o.startWall, o.endWall]).toEqual(["2027-10-11T10:00", "2027-10-11T11:00"]);
      const n = rows(core);
      expect(run(core, f("20271011T100000", "20271011T110000")).unchanged).toEqual(["b1"]);
      expect(rows(core)).toBe(n);
    });
  });
  it("A.5 b: a date removed in Tide stays removed and is reported", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r4c.db"), devId("dev-r4c"));
      const base = ve("UID:c1", "DTSTART;TZID=Europe/Berlin:20271004T100000", "DTEND;TZID=Europe/Berlin:20271004T110000", "RRULE:FREQ=WEEKLY;BYDAY=MO", "SUMMARY:Team");
      run(core, cal(base));
      core.updateOccurrence(core.listSeries()[0]!.seriesId, "20271011T100000", { cancelled: true });
      const r = run(core, cal(base, ve("UID:c1", "RECURRENCE-ID;TZID=Europe/Berlin:20271011T100000", "DTSTART;TZID=Europe/Berlin:20271011T150000", "DTEND;TZID=Europe/Berlin:20271011T160000", "SUMMARY:Team")));
      expect(core.listSeries()[0]!.overrides.map((o) => [o.cancelled, o.startWall])).toEqual([[true, null]]);
      expect(r.losses.find((l) => l.kind === "removed-date")?.titles).toEqual(["Team"]);
    });
  });
  it("A.5 d: a changed date without a series is a single appointment with an id from UID and key; a removed one writes nothing", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r4d.db"), devId("dev-r4d"));
      const r = run(core, cal(
        ve("UID:o1", "RECURRENCE-ID:20271011T080000Z", "DTSTART:20271011T090000Z", "DTEND:20271011T100000Z", "SUMMARY:Invite"),
        ve("UID:o2", "RECURRENCE-ID:20271011T080000Z", "STATUS:CANCELLED", "DTSTART:20271011T090000Z", "SUMMARY:Gone"),
      ));
      expect(r.created).toEqual(["o1|20271011T080000Z"]);
      expect(core.listEvents().map((e) => e.id)).toEqual([importEventId("o1|20271011T080000Z")]);
    });
  });
  it("A.5 d: the first date of an unsupported series sends its values to that series' one appointment", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r4e.db"), devId("dev-r4e"));
      const r = run(core, cal(
        ve("UID:u1", "DTSTART:20271004T100000Z", "DTEND:20271004T110000Z", "RRULE:FREQ=MONTHLY;BYDAY=1MO", "SUMMARY:Monthly"),
        ve("UID:u1", "RECURRENCE-ID:20271004T100000Z", "DTSTART:20271004T120000Z", "DTEND:20271004T130000Z", "SUMMARY:First moved"),
      ));
      expect(r.created).toEqual(["u1"]);
      const e = core.listEvents()[0]!;
      expect([e.title, e.startMs]).toEqual(["First moved", Date.UTC(2027, 9, 4, 12)]);
    });
  });
  it("A.3.5: an appointment cancelled as a whole is not imported and is reported", () => {
    const core = new EventCore(join(dir, "r4f.db"), devId("dev-r4f"));
    const r = run(core, cal(ve("UID:x1", "DTSTART:20271004T100000Z", "DTEND:20271004T110000Z", "STATUS:CANCELLED", "SUMMARY:Gone")));
    expect(core.listEvents()).toEqual([]);
    expect(r.skipped).toEqual([{ uid: "x1", reason: "cancelled in the file", title: "Gone" }]);
  });
  it("A.8: a file with a place and no notes keeps the notes Tide holds", () => {
    const core = new EventCore(join(dir, "r4g.db"), devId("dev-r4g"));
    const f = (loc: string) => cal(ve("UID:p1", "DTSTART:20271004T100000Z", "DTEND:20271004T110000Z", "SUMMARY:P", `LOCATION:${loc}`));
    run(core, f("Room 1"));
    const e = core.listEvents()[0]!;
    core.updateEvent(e.id, { title: e.title, description: "Location: Room 1\nmy notes", startMs: e.startMs, endMs: e.endMs, allDay: false });
    expect(run(core, f("Room 1")).unchanged).toEqual(["p1"]);
    run(core, f("Room 2"));
    expect(core.listEvents()[0]!.description).toBe("Location: Room 2\nmy notes");
  });
  it("A.5 e: when the file moves the time of the series, dates changed or removed only in Tide stay on their day", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r4h.db"), devId("dev-r4h"));
      const f = (h: string) => cal(ve("UID:t1", `DTSTART;TZID=Europe/Berlin:20271004T${h}0000`, `DTEND;TZID=Europe/Berlin:20271004T${h}3000`, "RRULE:FREQ=WEEKLY;BYDAY=MO", "SUMMARY:t"));
      run(core, f("10"));
      const sid = core.listSeries()[0]!.seriesId;
      core.updateOccurrence(sid, "20271011T100000", { cancelled: true });
      core.updateOccurrence(sid, "20271018T100000", { title: "Own" });
      run(core, f("11"));
      const ov = core.listSeries()[0]!.overrides.map((o) => [o.recurrenceId, o.cancelled, o.title]);
      expect(ov).toContainEqual(["20271011T110000", true, null]);
      expect(ov).toContainEqual(["20271018T110000", false, "Own"]);
    });
  });
  it("A.5 e: the old key of a moved changed date is cancelled before the base changes, the new key carries the change; moving again and re-importing write no extra rows", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "r5a.db"), devId("dev-r5a"));
      const f = (h: string) => cal(ve("UID:t5", `DTSTART;TZID=Europe/Berlin:20271004T${h}0000`, `DTEND;TZID=Europe/Berlin:20271004T${String(+h + 1).padStart(2, "0")}0000`, "RRULE:FREQ=WEEKLY;BYDAY=MO", "SUMMARY:t"));
      run(core, f("10"));
      const sid = core.listSeries()[0]!.seriesId;
      core.updateOccurrence(sid, "20271011T100000", { cancelled: true });
      core.updateOccurrence(sid, "20271018T100000", { title: "Own", start_wall: "2027-10-18T22:00", end_wall: "2027-10-19T01:00" });
      const { plan } = planImport(parseIcs(f("11")), buildExistingIndex(core));
      const kinds = plan.actions.map((x) => (x.kind === "override" ? `${x.recurrenceId}:${x.cancelled ? "c" : "s"}` : x.kind));
      expect(kinds.indexOf("20271018T100000:c")).toBeLessThan(kinds.indexOf("update_series_base"));
      expect(kinds.indexOf("20271018T110000:s")).toBeGreaterThan(kinds.indexOf("update_series_base"));
      applyImportPlan(core, plan);
      const ov = () => core.listSeries()[0]!.overrides.map((o) => [o.recurrenceId, o.cancelled, o.title, o.startWall, o.endWall]);
      expect(ov().map((o) => o.slice(0, 2)), "a cancelled key keeps no values that are shown (DC-12 R1)").toContainEqual(["20271018T100000", true]);
      expect(ov()).toContainEqual(["20271018T110000", false, "Own", "2027-10-18T22:00", "2027-10-19T01:00"]);
      expect(ov()).toContainEqual(["20271011T110000", true, null, null, null]);
      const n = rows(core);
      expect(run(core, f("11")).unchanged).toEqual(["t5"]);
      expect(rows(core)).toBe(n);
      run(core, f("12"));
      expect(ov().map((o) => o.slice(0, 2)), "a cancelled key keeps no values that are shown (DC-12 R1)").toContainEqual(["20271018T110000", true]);
      expect(ov()).toContainEqual(["20271018T120000", false, "Own", "2027-10-18T22:00", "2027-10-19T01:00"]);
      expect(ov()).toContainEqual(["20271011T120000", true, null, null, null]);
      const n2 = rows(core);
      run(core, f("12"));
      expect(rows(core)).toBe(n2);
    });
  });
  it("A.9.4, A.9.5, A.7.1: damaged file, whole-day end equal to start, zone name with a prefix", () => {
    const p = parseIcs(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:z", "DTSTART:20271004T100000Z", "SUMMARY:cut"].join("\r\n"));
    expect(p.skipped.some((s) => s.lossKind === "damaged")).toBe(true);
    const d = parseIcs(cal(ve("UID:e", "DTSTART;VALUE=DATE:20271004", "DTEND;VALUE=DATE:20271004", "SUMMARY:d")));
    expect([d.events[0]!.startDate, d.events[0]!.endDate]).toEqual(["2027-10-04", "2027-10-04"]);
    expect(zoneFromTzid("/mozilla.org/20050126_1/Europe/Berlin")).toBe("Europe/Berlin");
    expect(zoneFromTzid("/mozilla.org/20050126_1/America/Argentina/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
    expect(zoneFromTzid("constructor")).toBeNull();
  });
  it("A.9.3: CATEGORIES is its own loss kind", () => {
    const p = parseIcs(cal(ve("UID:k", "DTSTART:20271004T100000Z", "SUMMARY:k", "CATEGORIES:a,b")));
    expect(p.skipped.find((s) => s.detail.startsWith("CATEGORIES"))?.lossKind).toBe("categories");
  });
  it("A.9.1: housekeeping and X- are notices only; others are losses", () => {
    const p = parseIcs(cal(ve("UID:h", "DTSTART:20270601T090000Z", "SUMMARY:H", "CREATED:20270101T000000Z", "X-FOO:1", "COMMENT:c", "RDATE:20270602T090000Z")));
    const kinds = p.skipped.filter((s) => s.lossKind).map((s) => s.lossKind).sort();
    expect(kinds).toEqual(["extra-date", "other"]);
    expect(p.skipped.length).toBe(4);
  });
});

describe("A.7.5 a repeating appointment from another zone", () => {
  const onZone = (tz: string, fn: () => void) => {
    const prev = process.env.TZ;
    process.env.TZ = tz;
    try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  };
  const cal = (...ev: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...ev, "END:VCALENDAR", ""].join("\r\n");
  const ve = (...l: string[]) => ["BEGIN:VEVENT", ...l, "END:VEVENT"].join("\r\n");
  it("New York Monday 22:00 on a Berlin device: the weekday moves with the date", () => {
    onZone("Europe/Berlin", () => {
      const core = new EventCore(join(dir, "z1.db"), devId("dev-z1"));
      const r = run(core, cal(ve("UID:ny1", "DTSTART;TZID=America/New_York:20270301T220000", "DTEND;TZID=America/New_York:20270301T230000", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270419T020000Z", "SUMMARY:NY")));
      expect(r.failed).toEqual([]);
      const s = core.listSeries()[0]!;
      // Monday 22:00 New York is Tuesday 04:00 in Berlin. UNTIL 19 April 02:00Z is Sunday 18 April 22:00 in New York,
      // so the last date is Monday 12 April (Tuesday 13 April in Berlin); the stored UNTIL is the moved date and selects the same.
      expect(s.recurrenceRule).toBe("FREQ=WEEKLY;BYDAY=TU;UNTIL=20270419");
    });
  });
  it("Berlin Tuesdays on a New York device: a changed date in the week the zones are 1 h further apart still matches", () => {
    onZone("America/New_York", () => {
      const core = new EventCore(join(dir, "z2.db"), devId("dev-z2"));
      const r = run(core, cal(
        ve("UID:be1", "DTSTART;TZID=Europe/Berlin:20271005T090000", "DTEND;TZID=Europe/Berlin:20271005T100000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=10", "SUMMARY:Berlin"),
        ve("UID:be1", "RECURRENCE-ID;TZID=Europe/Berlin:20271102T090000", "DTSTART;TZID=Europe/Berlin:20271102T100000", "DTEND;TZID=Europe/Berlin:20271102T110000", "SUMMARY:Later"),
        ve("UID:be1", "RECURRENCE-ID;TZID=Europe/Berlin:20271109T090000", "STATUS:CANCELLED", "DTSTART;TZID=Europe/Berlin:20271109T090000", "SUMMARY:Gone"),
      ));
      expect(r.failed).toEqual([]);
      const s = core.listSeries()[0]!;
      // Series start 09:00 Berlin (CEST) = 03:00 New York; Tide keeps every date at 03:00.
      expect(s.overrides.map((o) => [o.recurrenceId, o.cancelled, o.title]).sort()).toEqual([
        ["20271102T030000", false, "Later"], ["20271109T030000", true, null]]);
      expect(r.losses.some((l) => l.kind === "hour-off" && l.titles.includes("Berlin"))).toBe(true);
    });
  });
  it("a rule whose moved dates would differ becomes a single appointment, reported as repeat", () => {
    onZone("Europe/Berlin", () => {
      const core = new EventCore(join(dir, "z3.db"), devId("dev-z3"));
      const r = run(core, cal(ve("UID:ny3", "DTSTART;TZID=America/New_York:20270131T220000", "DTEND;TZID=America/New_York:20270131T230000", "RRULE:FREQ=MONTHLY;BYMONTHDAY=31", "SUMMARY:Month end")));
      expect(core.listSeries()).toEqual([]);
      expect(r.losses.some((l) => l.kind === "repeat")).toBe(true);
    });
  });
  it("the same zone changes and reports nothing", () => {
    onZone("Europe/Berlin", () => {
      const core = new EventCore(join(dir, "z4.db"), devId("dev-z4"));
      const r = run(core, cal(ve("UID:s4", "DTSTART;TZID=Europe/Berlin:20270301T090000", "DTEND;TZID=Europe/Berlin:20270301T100000", "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5", "SUMMARY:Same")));
      expect(core.listSeries()[0]!.recurrenceRule).toBe("FREQ=WEEKLY;BYDAY=MO;COUNT=5");
      expect(r.losses).toEqual([]);
    });
  });
});

describe("expandOccurrences ends for rules that overflow the date range", () => {
  it("YEARLY, MONTHLY, DAILY and WEEKLY with a huge INTERVAL end at once and give the first date only when it is in the window", () => {
    for (const r of ["YEARLY;INTERVAL=100000", "MONTHLY;INTERVAL=99999999", "DAILY;INTERVAL=99999999", "WEEKLY;INTERVAL=99999999;BYDAY=MO"]) {
      const s = { series_id: "", base_start_wall: "2026-01-05T10:00:00", tz_id: "", recurrence_rule: `FREQ=${r}` };
      expect(expandOccurrences(s, "2026-12-01", "2026-12-31"), r).toEqual([]);
      expect(expandOccurrences(s, "2026-01-01", "2026-01-31"), r).toEqual(["20260105T100000"]);
    }
  });
});

describe("round 6", () => {
  const cal = (...ev: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...ev, "END:VCALENDAR", ""].join("\r\n");
  const ve = (...l: string[]) => ["BEGIN:VEVENT", ...l, "END:VEVENT"].join("\r\n");
  const withZone = async (tz: string, fn: () => void) => {
    const old = process.env.TZ;
    process.env.TZ = tz;
    try { fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  };
  const lossKinds = (r: ReturnType<typeof run>) => r.losses.map((l) => l.kind);
  it("A.7.5 a: an UNTIL instant keeps the local last date in the same zone", async () => {
    await withZone("America/New_York", () => {
      const core = new EventCore(join(dir, "s6a.db"), devId("dev-s6a"));
      run(core, cal(ve("UID:u6", "DTSTART;TZID=America/New_York:20261201T200000", "DTEND;TZID=America/New_York:20261201T210000", "RRULE:FREQ=DAILY;UNTIL=20261206T045959Z", "SUMMARY:u")));
      expect(core.listSeries()[0]!.recurrenceRule).toBe("FREQ=DAILY;UNTIL=20261205");
    });
  });
  it("A.9.1: RDATE is reported as extra-date", () => {
    const core = new EventCore(join(dir, "s6b.db"), devId("dev-s6b"));
    const r = run(core, cal(ve("UID:rd6", "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "RDATE:20270602T090000Z", "SUMMARY:rd")));
    expect(lossKinds(r)).toContain("extra-date");
    expect(lossKinds(r)).not.toContain("repeat");
  });
  it("A.8: a place of several lines stays one line and does not grow on a second import", () => {
    const core = new EventCore(join(dir, "s6c.db"), devId("dev-s6c"));
    const f = cal(ve("UID:pl6", "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "LOCATION:Cafe\\nStreet 4\\n10117 Berlin", "SUMMARY:pl"));
    run(core, f);
    const d1 = core.listEvents().find((e) => e.title === "pl")!.description;
    expect(d1).toBe("Location: Cafe, Street 4, 10117 Berlin");
    run(core, f);
    expect(core.listEvents().find((e) => e.title === "pl")!.description).toBe(d1);
  });
  it("A.3.6: a newer file without a repeat leaves the repeat and says so", () => {
    const core = new EventCore(join(dir, "s6d.db"), devId("dev-s6d"));
    run(core, cal(ve("UID:rk6", "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:rk")));
    const r = run(core, cal(ve("UID:rk6", "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "SUMMARY:rk renamed", "SEQUENCE:3")));
    expect(core.listSeries()).toHaveLength(1);
    expect(lossKinds(r)).toContain("repeat-kept");
  });
  it("A.2.6: a UID that is the id of a deleted separate date names that appointment", () => {
    const core = new EventCore(join(dir, "s6e.db"), devId("dev-s6e"));
    run(core, cal(ve("UID:ks6", "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "SUMMARY:one")));
    const id = importEventId("ks6");
    core.deleteEvent(id);
    const idx = buildExistingIndex(core);
    expect(idx.tombstonedIds.has(id)).toBe(true);
    const r = run(core, cal(ve(`UID:${id}`, "DTSTART:20270601T090000Z", "DTEND:20270601T100000Z", "SUMMARY:one")));
    expect(r.created).toEqual([]);
  });
  it("A.9.7: a first date outside its own rule is reported as first-date", () => {
    const core = new EventCore(join(dir, "s6f.db"), devId("dev-s6f"));
    const r = run(core, cal(ve("UID:fd6", "DTSTART:20261201T100000Z", "DTEND:20261201T103000Z", "RRULE:FREQ=WEEKLY;BYDAY=TH", "SUMMARY:fd")));
    expect(lossKinds(r)).toContain("first-date");
  });
});

describe("export of a series whose changed date became its own appointment", () => {
  const withZone = async (fn: () => void) => {
    const prev = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  };
  it("DC-18 3.4 / DC-12 R1: the cancelled key left behind is not written, so Tide's own file imports again without a false removed date", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "sepx.db"), devId("dev-sepx"));
      core.createEvent({ title: "S", description: "", startMs: new Date(2026, 11, 1, 9).getTime(), endMs: new Date(2026, 11, 1, 10).getTime(), allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=TU;COUNT=4" });
      const sid = core.listSeries()[0]!.seriesId;
      core.updateOccurrence(sid, "20261208T090000", { title: "Own" });
      expect(core.updateSeriesRule(sid, "FREQ=WEEKLY;BYDAY=TU;INTERVAL=2;COUNT=4").separated).toBe(1);
      core.updateOccurrence(sid, "20261215T090000", { cancelled: true }); // a removed date of the rule stays in the file
      const out = exportToIcs(buildExportInput(core, 1));
      expect(out).not.toContain("RECURRENCE-ID;TZID=Europe/Berlin:20261208T090000");
      expect(out).toContain("RECURRENCE-ID;TZID=Europe/Berlin:20261215T090000");
      const n = rows(core);
      const r = run(core, out);
      expect(r.losses).toEqual([]);
      expect(r.created).toEqual([]);
      expect(rows(core)).toBe(n);
    });
  });
});

describe("A.3.7 twin cancel, whole-day and only for written file entries", () => {
  const cal = (...ev: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...ev, "END:VCALENDAR", ""].join("\r\n");
  const ve = (...l: string[]) => ["BEGIN:VEVENT", ...l, "END:VEVENT"].join("\r\n");
  const lossKinds = (r: ReturnType<typeof run>) => r.losses.map((l) => l.kind);
  const withZone = async (fn: () => void) => {
    const prev = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try { fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  };
  const titlesOn = (core: EventCore, day: string) => core.listSeries().flatMap((s) => s.overrides.filter((o) => !o.cancelled && (o.startWall ?? "").startsWith(day)).map((o) => o.title))
    .concat(core.listEvents().filter((e) => !core.listSeries().some((s) => s.baseEventId === e.id) && new Date(e.startMs).toISOString().slice(0, 10) <= day && new Date(e.endMs).toISOString().slice(0, 10) >= day).map((e) => e.title));
  it("a whole-day series split by 'this and following' shows a date moved by an earlier file once", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "tw1.db"), devId("dev-tw1"));
      const B = (uid: string, d: string, r: string) => ve(`UID:${uid}`, `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${d.slice(0, 6)}${String(+d.slice(6) + 1).padStart(2, "0")}`, `RRULE:${r}`, "SUMMARY:bin");
      const O = (uid: string) => ve(`UID:${uid}`, "RECURRENCE-ID;VALUE=DATE:20261222", "DTSTART;VALUE=DATE:20261223", "DTEND;VALUE=DATE:20261224", "SUMMARY:moved");
      run(core, cal(B("w", "20261201", "FREQ=WEEKLY"), O("w")));
      const r = run(core, cal(B("w", "20261201", "FREQ=WEEKLY;UNTIL=20261214"), B("w2", "20261215", "FREQ=WEEKLY"), O("w2")));
      expect(r.failed).toEqual([]);
      expect(titlesOn(core, "2026-12-23").filter((t) => t === "moved")).toHaveLength(1);
      expect(lossKinds(r)).not.toContain("kept-date");
    });
  });
  it("a file entry that is not written (deleted in Tide) is no twin: the changed date stays and is reported", async () => {
    await withZone(() => {
      const core = new EventCore(join(dir, "tw2.db"), devId("dev-tw2"));
      const z = "TZID=Europe/Berlin";
      const E = (uid: string, d: string, h: string, x: string[]) => ve(`UID:${uid}`, `DTSTART;${z}:${d}T${h}0000`, `DTEND;${z}:${d}T${h}3000`, ...x, "SUMMARY:team");
      run(core, cal(E("s", "20261201", "10", ["RRULE:FREQ=WEEKLY"]), ve("UID:s", `RECURRENCE-ID;${z}:20261222T100000`, `DTSTART;${z}:20261222T140000`, `DTEND;${z}:20261222T143000`, "SUMMARY:team"), E("single", "20261222", "14", [])));
      const single = core.listEvents().find((e) => !core.listSeries().some((s) => s.baseEventId === e.id))!;
      core.deleteEvent(single.id);
      const r = run(core, cal(E("s", "20261201", "10", ["RRULE:FREQ=WEEKLY;UNTIL=20261215T230000Z"]), E("single", "20261222", "14", [])));
      expect(lossKinds(r)).toContain("kept-date");
      expect(titlesOn(core, "2026-12-22"), "kept as its own appointment (DC-12 R1), shown once").toEqual(["team"]);
    });
  });
});
