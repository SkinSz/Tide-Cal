// M4 and M5 (DC-23 A.10, A.2.4): REAL devices (built backend processes) over real Noise TCP and real SQLite.
// Two devices import the same file before their first sync; one device deletes while the other imports.
// Compared on both devices: appointments, series, changed and removed dates, reminders (one per appointment),
// conflicts, and the set of change ids.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, pairDevices, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { expandSeriesEvents } from "../frontend/calendar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, mkDevice, q, settle } from "./helpers/stepb_real.ts";
import { expectSameStateWithoutEntities, keepMine, keepVersionOf, listConflicts, openKeys, rows, stateOf } from "./helpers/a1_real.ts";
import { alarm, cal, dayLines, idOf, serIdOf, timedLines, vevent } from "./helpers/ics_move_helpers.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "icsmove";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const T = 300_000;

const SINGLE = "real-single@x", DAY = "real-day@x", SER = "real-series@x";
const file = (singleTitle = "Single") => cal(
  vevent(...timedLines(SINGLE, singleTitle, ["DESCRIPTION:notes", ...alarm("TRIGGER:-PT15M")])),
  vevent(...dayLines(DAY, "Day", alarm("TRIGGER:-PT4H"))),
  vevent(
    `UID:${SER}`, "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000",
    "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=10", "SUMMARY:Series", "EXDATE;TZID=Europe/Berlin:20270622T090000", ...alarm("TRIGGER:-PT30M")),
  vevent(`UID:${SER}`, "RECURRENCE-ID;TZID=Europe/Berlin:20270629T090000", "DTSTART;TZID=Europe/Berlin:20270629T100000",
    "DTEND;TZID=Europe/Berlin:20270629T103000", "SUMMARY:Series moved"),
);

async function pair(tag: string): Promise<[RealSidecar, RealSidecar]> {
  const a = mkDevice(`${tag}a`, bundle, live), b = mkDevice(`${tag}b`, bundle, live);
  await a.ready(); await b.ready();
  await pairDevices(a, b);
  return [a, b];
}
const imp = async (d: RealSidecar, text: string) => (await d.rpc("import_ics", { ics_text: text })).report;
const changeIds = (d: RealSidecar): string[] => q<{ change_id: string }>(d, "SELECT change_id FROM changes ORDER BY change_id").map((r) => r.change_id);
const reminderCounts = (d: RealSidecar): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of rows(d).reminders as any[]) out[r.entity_id] = (out[r.entity_id] ?? 0) + 1;
  return out;
};
const ids = [SINGLE, DAY, SER].map(idOf);
/** A.2: every appointment on a device is one of the three derived ids, never a random copy. */
const onlyDerived = (d: RealSidecar): void => {
  for (const e of rows(d).events as any[]) expect(ids, `${d.name}: ${e.event_id} is a derived id`).toContain(e.event_id);
};

describe("M4 two devices import the same file before their first sync (A.2.4)", () => {
  test("M4: one set of appointments, series, dates and reminders; no conflict; same change ids on both", async () => {
    const [a, b] = await pair("m4a");
    const ra = await imp(a, file()), rb = await imp(b, file());
    expect(ra.failed).toEqual([]); expect(rb.failed).toEqual([]);
    expect([...ra.created].sort()).toEqual([DAY, SER, SINGLE].sort());
    expect([...rb.created].sort()).toEqual([DAY, SER, SINGLE].sort());
    await settle(a, b);
    for (const d of [a, b]) {
      const r = rows(d);
      expect(r.events.map((e: any) => e.event_id).sort(), `${d.name}: appointments`).toEqual([...ids].sort());
      expect(r.series.map((s: any) => s.series_id), `${d.name}: series`).toEqual([serIdOf(idOf(SER))]);
      expect(r.overrides.map((o: any) => [o.recurrence_id, o.cancelled]), `${d.name}: changed and removed dates`).toEqual([["20270622T090000", 1], ["20270629T090000", 0]]);
      expect(reminderCounts(d), `${d.name}: exactly one reminder per appointment`).toEqual(Object.fromEntries(ids.map((i) => [i, 1])));
      expect(openKeys(d), `${d.name}: no conflict`).toEqual([]);
      expect((await d.rpc("list_conflicts", {})).total_unresolved, `${d.name}: list_conflicts`).toBe(0);
    }
    expect(stateOf(b)).toEqual(stateOf(a));
    expect(changeIds(b), "the set of change ids").toEqual(changeIds(a));
  }, T);

  test("M4: with one edited copy there is one ordinary conflict, the same on both devices", async () => {
    const [a, b] = await pair("m4b");
    await imp(a, file());
    await imp(b, file("Single (edited copy)"));
    await settle(a, b);
    const keys = openKeys(a);
    expect(keys, "exactly one open conflict on A").toHaveLength(1);
    expect(openKeys(b), "the same conflict on B").toEqual(keys);
    expect((await a.rpc("list_conflicts", {})).total_unresolved).toBe(1);
    expect((await b.rpc("list_conflicts", {})).total_unresolved).toBe(1);
    expect(keys[0]).toContain(idOf(SINGLE));
    // everything outside the open appointment is equal; reminders and series are not duplicated
    expectSameStateWithoutEntities([a, b], [idOf(SINGLE)], "M4 edited copy");
    expect(reminderCounts(a)).toEqual(Object.fromEntries(ids.map((i) => [i, 1])));
    expect(reminderCounts(b)).toEqual(Object.fromEntries(ids.map((i) => [i, 1])));
    expect(rows(a).series).toHaveLength(1);
    expect(rows(b).series).toHaveLength(1);
    expect(changeIds(b)).toEqual(changeIds(a));
  }, T);
});

describe("M5 deleted on one device, imported on the other before they sync", () => {
  test("M5: the other device had the appointment already: its import writes nothing, the delete wins everywhere, both end equal", async () => {
    const [a, b] = await pair("m5a");
    await imp(a, file());
    await settle(a, b);
    expect(rows(b).events).toHaveLength(3);
    await a.rpc("delete_event", { id: idOf(SER) });
    const n = changeIds(b).length;
    const rb = await imp(b, file());
    expect(changeIds(b).length, "B's import wrote nothing").toBe(n);
    expect([...rb.unchanged].sort()).toEqual([DAY, SER, SINGLE].sort());
    await settle(a, b);
    for (const d of [a, b]) {
      expect(rows(d).events.map((e: any) => e.event_id).sort(), d.name).toEqual([idOf(DAY), idOf(SINGLE)].sort());
      expect(rows(d).series, d.name).toEqual([]);
      expect(rows(d).overrides, d.name).toEqual([]);
      expect((rows(d).reminders as any[]).some((r) => r.entity_id === idOf(SER)), `${d.name}: the deleted appointment's reminder`).toBe(false);
      expect(openKeys(d), d.name).toEqual([]);
    }
    expect(stateOf(b)).toEqual(stateOf(a));
    expect(changeIds(b)).toEqual(changeIds(a));
  }, T);

});

// A.2.4: a delete on one device and an import on the other that did not know of it is an ordinary open conflict:
// one open question, the same on both; while it is open each device may show its own side; after it is answered both are equal.
describe("M5 delete on one device, import on the other that did not know of it (A.2.4)", () => {
  type Who = "A deletes" | "B deletes";
  const run = (who: Who, answer: "delete" | "appointment") => async () => {
    const [a, b] = await pair(`m5${who[0]!.toLowerCase()}${answer[0]}`);
    const [deleter, importer] = who === "A deletes" ? [a, b] : [b, a];
    const target = idOf(SINGLE);
    await imp(deleter, file());
    await deleter.rpc("delete_event", { id: target });
    await imp(importer, file());
    await settle(a, b);
    onlyDerived(a); onlyDerived(b);
    // while open: the same open question on both, the same change ids, everything outside that appointment equal
    const keys = openKeys(a);
    expect(keys.length, "open records on A").toBeGreaterThan(0);
    expect(openKeys(b), "the same open question on both").toEqual(keys);
    expect(keys.every((k) => k.startsWith(`${target}|`)), `all about the one appointment: ${keys.join(" ; ")}`).toBe(true);
    expect(changeIds(b), "the set of change ids").toEqual(changeIds(a));
    expectSameStateWithoutEntities([a, b], [target], "M5 open conflict");
    // A.2.4: the same open entries on both devices (one per field), all about that one appointment
    const entries = async (d: RealSidecar) => (await listConflicts(d)).map((c) => `${c.entity_id}|${c.field_path}`).sort();
    const ea = await entries(a), eb = await entries(b);
    console.log(`[M5 ${who}, answer ${answer}] open entries: ${JSON.stringify(ea)}; total_unresolved A ${(await a.rpc("list_conflicts", {})).total_unresolved}, B ${(await b.rpc("list_conflicts", {})).total_unresolved}`);
    expect(ea.length, "at least one open entry").toBeGreaterThan(0);
    expect(eb, "the same entries on both devices").toEqual(ea);
    expect(ea.every((e) => e.startsWith(`${target}|`)), "all about that appointment").toBe(true);
    // ONE answer, on the importer's device, settles all of them (A.2.4)
    const recs = (await listConflicts(importer)).filter((c) => c.entity_id === target);
    const first = recs[0]!;
    if (answer === "delete") await keepVersionOf(importer, first.conflict_id, deleter);
    else await keepMine(importer, first.conflict_id);
    await settle(a, b);
    for (const d of [a, b]) {
      expect(openKeys(d), `${d.name}: nothing open`).toEqual([]);
      expect((await d.rpc("list_conflicts", {})).total_unresolved, `${d.name}: no question`).toBe(0);
      expect(rows(d).events.some((e: any) => e.event_id === target), `${d.name}: appointment present`).toBe(answer === "appointment");
      expect((rows(d).reminders as any[]).some((r) => r.entity_id === target), `${d.name}: its reminder present`).toBe(answer === "appointment");
    }
    expect(stateOf(b), "both devices completely equal").toEqual(stateOf(a));
    expect(changeIds(b)).toEqual(changeIds(a));
    for (const n of Object.values(reminderCounts(a))) expect(n, "never two reminders for one appointment").toBe(1);
  };
  for (const who of ["A deletes", "B deletes"] as const) {
    for (const answer of ["delete", "appointment"] as const) {
      test(`M5: ${who}, the other imports, answer: keep the ${answer}`, run(who, answer), T);
    }
  }
});

describe("A.5 a changed date moved to another day, two devices import before the first sync", () => {
  const fileMoved = () => cal(
    vevent(`UID:${SER}`, "DTSTART;TZID=Europe/Berlin:20270615T090000", "DTEND;TZID=Europe/Berlin:20270615T093000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=10", "SUMMARY:Series", ...alarm("TRIGGER:-PT30M")),
    vevent(`UID:${SER}`, "RECURRENCE-ID;TZID=Europe/Berlin:20270629T090000", "DTSTART;TZID=Europe/Berlin:20270630T150000", "DTEND;TZID=Europe/Berlin:20270630T153000", "SUMMARY:Moved day"),
  );
  test("A.5 a: both devices end with one series and one changed date on the new day, no conflict, equal", async () => {
    const [a, b] = await pair("m5mv");
    await imp(a, fileMoved()); await imp(b, fileMoved());
    await settle(a, b);
    for (const d of [a, b]) {
      expect(rows(d).events.map((e: any) => e.event_id), `${d.name}: one appointment`).toEqual([idOf(SER)]);
      expect(rows(d).series.map((x: any) => x.series_id), d.name).toEqual([serIdOf(idOf(SER))]);
      expect(rows(d).overrides.map((o: any) => [o.recurrence_id, o.cancelled, o.start_wall]), d.name).toEqual([["20270629T090000", 0, "2027-06-30T15:00"]]);
      expect(reminderCounts(d), d.name).toEqual({ [idOf(SER)]: 1 });
      expect(openKeys(d), d.name).toEqual([]);
    }
    expect(stateOf(b)).toEqual(stateOf(a));
    expect(changeIds(b)).toEqual(changeIds(a));
  }, T);
});

// A.5 e on two synced devices: what the calendar shows, not the stored rows. Found 2026-12-17: the renamed date showed twice.
describe("A.5 e a newer file moves the series from 10:00 to 11:00, two synced devices", () => {
  const UID = "mv@x";
  const weekly = (h: number, more: string[] = []) => cal(
    vevent(`UID:${UID}`, `DTSTART;TZID=Europe/Berlin:20261005T${h}0000`, `DTEND;TZID=Europe/Berlin:20261005T${h}3000`,
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4", "SUMMARY:Team"),
    ...(more.length > 0 ? [vevent(...more)] : []),
  );
  const shown = async (d: RealSidecar): Promise<string[]> =>
    expandSeriesEvents(await d.rpc("list_events", {}), await d.rpc("list_series", {}), new Date(2026, 9, 1), new Date(2026, 10, 30))
      .map((e) => `${new Date(e.startMs).getDate()}.${new Date(e.startMs).getMonth() + 1}. ${new Date(e.startMs).getHours()}:00 ${e.title}`).sort();
  test("A.5 e: a date removed and a date renamed only in Tide keep that, each shown once, on both", async () => {
    const [a, b] = await pair("a5e");
    await imp(a, weekly(10));
    const sid = serIdOf(idOf(UID));
    await a.rpc("update_occurrence", { series_id: sid, recurrence_id: "20261012T100000", patch: { cancelled: true } });
    await a.rpc("update_occurrence", { series_id: sid, recurrence_id: "20261019T100000", patch: { title: "Own" } });
    await settle(a, b);
    await imp(a, weekly(11));
    await settle(a, b);
    for (const d of [a, b]) {
      expect(await shown(d), d.name).toEqual(["19.10. 11:00 Own", "26.10. 11:00 Team", "5.10. 11:00 Team"]);
      const n = changeIds(d).length;
      await imp(d, weekly(11));
      expect(changeIds(d).length, `${d.name}: the same file again writes nothing`).toBe(n);
    }
    expect(openKeys(a)).toEqual([]);
    expect(stateOf(b)).toEqual(stateOf(a));
  }, T);
  test("A.5 b: a changed date of the file under its new key is shown once, on both", async () => {
    const [a, b] = await pair("a5f");
    const change = (h: number) => [`UID:${UID}`, `RECURRENCE-ID;TZID=Europe/Berlin:20261019T${h}0000`,
      "DTSTART;TZID=Europe/Berlin:20261019T150000", "DTEND;TZID=Europe/Berlin:20261019T153000", "SUMMARY:Special"];
    await imp(a, weekly(10, change(10)));
    await settle(a, b);
    await imp(a, weekly(11, change(11)));
    await settle(a, b);
    for (const d of [a, b]) expect(await shown(d), d.name).toEqual(["12.10. 11:00 Team", "19.10. 15:00 Special", "26.10. 11:00 Team", "5.10. 11:00 Team"]);
    expect(openKeys(a)).toEqual([]);
    expect(stateOf(b)).toEqual(stateOf(a));
  }, T);
});
