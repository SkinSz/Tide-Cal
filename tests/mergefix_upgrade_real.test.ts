// Merge-fix test 2 (finding 1, upgrade): a database written by commit adaa1ea holds a separate appointment (made by a concurrent
// time change and a moved date) with its OWN note, reminder and weekly repeat. After the update and two further starts every
// appointment, series, reminder and date row is unchanged (DC-12 TR-11: the stale-removal step touches only what the valid set no
// longer lists, and nothing here depends on an invalid record). REAL devices; the old build is made from adaa1ea like f281c2e is.
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { RealSidecar, buildOldSidecar, buildSidecar, removeBuild } from "./real_sidecar.ts";
import {
  NOTE, RID_1, RID_2, RULE_WEEKLY6, T, TZ, allEvents, ev, mesh, pairDevices, q, sepEvents, sepIdOf, stopKeep, startAgain, HOUR, START,
} from "./helpers/mergefix_real.ts";

let newBundle = "", oldBundle = "", cleanOld: () => void = () => undefined;
const live: RealSidecar[] = [];
beforeAll(() => { newBundle = buildSidecar("mfxup"); const o = buildOldSidecar("adaa1ea"); oldBundle = o.bundle; cleanOld = o.cleanup; }, 400_000);
afterAll(() => { removeBuild("mfxup"); cleanOld(); });
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });

const mk = async (name: string): Promise<RealSidecar> => { const d = new RealSidecar(name, oldBundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300" }); live.push(d); d.start(); await d.ready(); return d; };
/** Every calendar row, without clocks and local bookkeeping columns. */
const snap = (d: RealSidecar) => {
  const strip = (r: any) => Object.fromEntries(Object.entries(r).filter(([k]) => !/hlc|created|updated|^seq|local_/i.test(k)));
  return {
    events: q<any>(d, "SELECT * FROM events ORDER BY event_id").map(strip),
    series: q<any>(d, "SELECT * FROM series ORDER BY series_id").map(strip),
    reminders: q<any>(d, "SELECT * FROM reminders ORDER BY member_id").map(strip),
    overrides: q<any>(d, "SELECT * FROM occurrence_overrides ORDER BY series_id, recurrence_id").map(strip),
  };
};

for (const concurrent of [true, false]) test(`2${concurrent ? "a" : "b control (time change made after seeing the repeat)"} adaa1ea database with a separate appointment (own note, reminder, weekly repeat): nothing changes at the update or at two more starts`, async () => {
  const A = await mk("A"), B = await mk("B");
  await pairDevices(A, B);
  const [lo, hi] = A.deviceId < B.deviceId ? [A, B] : [B, A];
  const e = await lo.rpc("create_event", { input: ev("base", NOTE) });
  await mesh([lo, hi], 1);
  const { seriesId } = await lo.rpc("make_series", { event_id: e.id, rule: RULE_WEEKLY6 });
  await lo.rpc("update_occurrence", { series_id: seriesId, recurrence_id: RID_1, patch: { title: "DENTIST", start_wall: "2027-01-26T15:00", end_wall: "2027-01-26T16:00" } });
  if (!concurrent) await mesh([lo, hi], 2); // the time change below then sees the repeat and the moved date
  await hi.rpc("update_event", { id: e.id, input: ev("base", NOTE, { startMs: START + HOUR, endMs: START + 2 * HOUR }) });
  await mesh([lo, hi], 3);
  const sep = sepIdOf(seriesId, RID_1);
  for (const d of [A, B]) expect(sepEvents(d), `setup on adaa1ea: ${d.name} has the separate appointment`).toEqual([sep]);
  // its own note, reminder and weekly repeat (written on the separate appointment's own id)
  const cur = (await allEvents(lo)).find((x) => x.id === sep);
  await lo.rpc("update_event", { id: sep, input: { title: cur.title, description: "own note", startMs: cur.startMs, endMs: cur.endMs, allDay: false } });
  await lo.rpc("set_reminder", { event_id: sep, minutes_before: 15, enabled: true });
  const child = await lo.rpc("make_series", { event_id: sep, rule: "FREQ=WEEKLY;BYDAY=TU;COUNT=4" });
  await lo.rpc("update_occurrence", { series_id: child.seriesId, recurrence_id: "20270202T150000", patch: { title: "own repeat, moved date" } });
  await mesh([lo, hi], 3);
  for (const d of [A, B]) await stopKeep(d);
  const before = new Map<RealSidecar, ReturnType<typeof snap>>([[A, snap(A)], [B, snap(B)]]);
  const b0 = before.get(A)!;
  expect(b0.events.find((x: any) => x.event_id === sep)?.description, "setup: own note stored").toBe("own note");
  expect(b0.reminders.filter((r: any) => r.entity_id === sep), "setup: own reminder stored").toHaveLength(1);
  expect(b0.series.filter((s: any) => s.base_event_id === sep), "setup: own repeat stored").toHaveLength(1);
  expect(b0.overrides.length, "setup: date rows stored").toBeGreaterThanOrEqual(2);
  expect(snap(B), "setup: both devices hold the same rows").toEqual(b0);
  // the update: the SAME data folders started with the build under test
  for (const d of [A, B]) { (d as unknown as { bundle: string }).bundle = newBundle; d.stderr.length = 0; await startAgain(d); }
  for (const d of [A, B]) expect(snap(d), `${d.name}: first start after the update changes no row`).toEqual(before.get(d));
  for (let i = 1; i <= 2; i++) {
    for (const d of [A, B]) await stopKeep(d);
    for (const d of [A, B]) await startAgain(d);
    for (const d of [A, B]) expect(snap(d), `${d.name}: start ${i + 1} after the update changes no row`).toEqual(before.get(d));
  }
  // what the user sees
  for (const d of [A, B]) {
    const evs = await allEvents(d);
    expect(evs.find((x) => x.id === sep)?.description, `${d.name}: own note`).toBe("own note");
    expect(((await d.rpc("list_series")) as any[]).some((s) => s.baseEventId === sep), `${d.name}: own repeat`).toBe(true);
    expect((await d.rpc("get_reminder", { event_id: sep }))?.minutesBefore ?? (await d.rpc("get_reminder", { event_id: sep }))?.minutes_before, `${d.name}: own reminder`).toBe(15);
  }
  await mesh([A, B], 2);
  for (const d of [A, B]) expect(snap(d), `${d.name}: a sync after the update changes no row`).toEqual(before.get(d));
  void RID_2;
}, T);
