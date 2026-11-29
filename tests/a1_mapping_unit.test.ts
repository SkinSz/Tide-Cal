// Batch A1 design 8.4 (supporting unit tests, in-process): a late edit of a changed DATE is a candidate of the
// separate appointment's own field, so a concurrent user edit of the same field is an ordinary conflict.
// One test per mapping: title <-> title, start_wall/end_wall/tz_id <-> schedule (after normalising to start and end).
// The sync behaviour itself is proven on real devices in a1_separate_real.test.ts (35); these pin the mapping.
// STOPPED (see report): the cancelled <-> remove mapping, because the design does not say what a date that is
// cancelled AND has other content turns into.
import { describe, expect, test } from "vitest";
import { makeDevice, pairDevices, sessionOnce, guardProcess, type Device } from "./probes/sync_probe_helpers.ts";
import { setTz, L } from "./helpers/stepb_helpers.ts";
import { TZ_REAL } from "./helpers/stepb_real.ts";
import { RID_1, RULE0, RULE_BIWEEKLY, START, HOUR, sepIdOf } from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);

async function pairWithSeparatedDate(tag: string): Promise<{ a: Device; b: Device; sid: string; sep: string }> {
  const a = makeDevice(`${tag}a`), b = makeDevice(`${tag}b`);
  await pairDevices(a, b);
  const ev = a.core.createEvent({ title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 });
  await sessionOnce(a, b);
  const sid = a.core.listSeries()[0]!.seriesId;
  a.core.updateSeriesRule(sid, RULE_BIWEEKLY);
  b.core.updateOccurrence(sid, RID_1, { title: "Dentist" });
  await sessionOnce(a, b);
  await sessionOnce(b, a);
  const sep = sepIdOf(sid, RID_1);
  expect(a.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(sep), "precondition: A holds the separate appointment").toBeTruthy();
  expect(b.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(sep), "precondition: B holds the separate appointment").toBeTruthy();
  void ev;
  return { a, b, sid, sep };
}
const openFor = (d: Device, entity: string): string[] =>
  (d.db.prepare("SELECT field_path FROM conflicts WHERE status = 'unresolved' AND entity_id = ? ORDER BY field_path").all(entity) as any[]).map((r) => r.field_path);
const participants = (d: Device, entity: string, field: string): number =>
  (d.db.prepare("SELECT COUNT(*) n FROM conflict_participants WHERE conflict_id = (SELECT conflict_id FROM conflicts WHERE status = 'unresolved' AND entity_id = ? AND field_path = ?)").get(entity, field) as any).n;
const cur = (d: Device, id: string) => (d.core.listEvents() as any[]).find((e) => e.id === id)!;

describe("[A1-35 / 8.4] a late date edit and a user edit of the new appointment", () => {
  test("title: the date's new title against a user's new title of the appointment is one conflict about the appointment's title", async () => {
    const { a, b, sid, sep } = await pairWithSeparatedDate("m1");
    const e = cur(a, sep);
    a.core.updateEvent(sep, { title: "UserT", description: e.description, startMs: e.startMs, endMs: e.endMs, allDay: e.allDay });
    b.core.updateOccurrence(sid, RID_1, { title: "LateT" });
    await sessionOnce(a, b);
    await sessionOnce(b, a);
    for (const d of [a, b]) {
      expect(openFor(d, sep), d.tag).toEqual(["title"]);
      expect(participants(d, sep, "title"), d.tag).toBe(2);
    }
  });

  test("time: the date's new start against a user's new time of the appointment is one conflict about the appointment's schedule", async () => {
    const { a, b, sid, sep } = await pairWithSeparatedDate("m2");
    const e = cur(a, sep);
    a.core.updateEvent(sep, { title: e.title, description: e.description, startMs: L(2027, 1, 25, 12, 0), endMs: L(2027, 1, 25, 13, 0), allDay: false });
    b.core.updateOccurrence(sid, RID_1, { start_wall: "2027-01-25T15:00" });
    await sessionOnce(a, b);
    await sessionOnce(b, a);
    for (const d of [a, b]) {
      expect(openFor(d, sep), d.tag).toEqual(["schedule"]);
      expect(participants(d, sep, "schedule"), d.tag).toBe(2);
    }
  });

  test("time: a date edit that comes to the same start and end as the user's own edit is no conflict (equal after normalising)", async () => {
    const { a, b, sid, sep } = await pairWithSeparatedDate("m3");
    const e = cur(a, sep);
    a.core.updateEvent(sep, { title: e.title, description: e.description, startMs: L(2027, 1, 25, 12, 0), endMs: L(2027, 1, 25, 13, 0), allDay: false });
    b.core.updateOccurrence(sid, RID_1, { start_wall: "2027-01-25T12:00", end_wall: "2027-01-25T13:00" });
    await sessionOnce(a, b);
    await sessionOnce(b, a);
    for (const d of [a, b]) expect(openFor(d, sep), d.tag).toEqual([]);
  });

  test.todo("[8.4] cancelled <-> remove candidate: STOPPED, the design does not define a date that is cancelled and also has other content");
});
