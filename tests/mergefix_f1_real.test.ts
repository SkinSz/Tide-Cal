// Merge-fix test 1 (finding 1, DC-12 R1 "no borrowing" with the lead ruling of 2026-12-07): the user makes an appointment repeat
// and moves one date with its own title on one device while another device changes the time; after the sync the moved date is its
// own appointment with its title and its own time, carrying the base's note, on every device, in every sync direction and device-id
// order, after a restart and on a device that joins later. REAL devices over real Noise TCP.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild } from "./real_sidecar.ts";
import {
  HOUR, NOTE, RID_1, RID_2, RULE_WEEKLY6, START, T, TUE_15, allEvents, ev, expectSameRows, expectSameVisible, mesh, pairDevices, q, restart, sepEvents, syncWith,
  sepIdOf, sepRow, start, visible, type RealSidecar,
} from "./helpers/mergefix_real.ts";

let bundle = "";
const live: RealSidecar[] = [];
// MFX_BUNDLE: run the same tests against another build (the author checks them against adaa1ea this way)
beforeAll(() => { bundle = process.env.MFX_BUNDLE ?? buildSidecar("mfxf1"); }, 300_000);
afterAll(() => removeBuild("mfxf1"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });

const date = (title: string, wall: string, endWall: string) => ({ title, start_wall: wall, end_wall: endWall });
/** Two paired devices; [lo, hi] by device id. */
async function pair(): Promise<[RealSidecar, RealSidecar]> {
  const a = await start("p1", bundle, live), b = await start("p2", bundle, live);
  await pairDevices(a, b);
  return a.deviceId < b.deviceId ? [a, b] : [b, a];
}
const checkSep = (d: RealSidecar, sid: string, rid: string, want: { title: string; note: string; startMs: number; day?: string }, label: string): void => {
  const id = sepIdOf(sid, rid);
  expect(sepEvents(d), `${label}: ${d.name} lists the moved date as its own appointment`).toContain(id);
  const r = sepRow(d, id);
  expect([r.title, r.description], `${label}: ${d.name} title and note`).toEqual([want.title, want.note]);
  if (want.day === undefined) expect(r.utc_start_ms, `${label}: ${d.name} time`).toBe(want.startMs);
  else expect(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date(r.utc_start_ms)), `${label}: ${d.name} day`).toBe(want.day);
};

interface Variant { name: string; base?: Record<string, unknown>; timeChange: (c: any) => Record<string, unknown>; day?: string }
const VARIANTS: Variant[] = [
  { name: "time moved one hour", timeChange: (c) => ({ startMs: c.startMs + HOUR, endMs: c.endMs + HOUR }) },
  { name: "timed appointment becomes a whole-day one", timeChange: (c) => ({ startMs: new Date(2027, 0, 18).getTime(), endMs: new Date(2027, 0, 19).getTime(), allDay: true }), day: "2027-01-26" },
  { name: "whole-day appointment becomes a timed one", base: { startMs: new Date(2027, 0, 18).getTime(), endMs: new Date(2027, 0, 19).getTime(), allDay: true }, timeChange: () => ({ startMs: START + HOUR, endMs: START + 2 * HOUR, allDay: false }), day: "2027-01-26" },
];

describe("1 moved date + concurrent time change, real devices", () => {
  for (const v of VARIANTS) for (const makerIsLow of [true, false]) for (const makerPullsFirst of [true, false]) {
    test(`1a ${v.name}; repeat maker has the ${makerIsLow ? "lower" : "higher"} device id; ${makerPullsFirst ? "maker" : "time changer"} dials first`, async () => {
      const [lo, hi] = await pair();
      const [maker, timer] = makerIsLow ? [lo, hi] : [hi, lo];
      const e = await maker.rpc("create_event", { input: ev("base", NOTE, v.base ?? {}) });
      await mesh([maker, timer], 1);
      expect(q(timer, "SELECT 1 FROM events WHERE event_id = ?", e.id), "the time changer has the appointment").toHaveLength(1);
      const { seriesId } = await maker.rpc("make_series", { event_id: e.id, rule: RULE_WEEKLY6 });
      await maker.rpc("update_occurrence", { series_id: seriesId, recurrence_id: RID_1, patch: date("DENTIST", "2027-01-26T15:00", "2027-01-26T16:00") });
      const cur = (await allEvents(timer)).find((x) => x.id === e.id);
      await timer.rpc("update_event", { id: e.id, input: { title: "base", description: NOTE, startMs: cur.startMs, endMs: cur.endMs, allDay: cur.allDay, ...v.timeChange(cur) } });
      const [first, second] = makerPullsFirst ? [maker, timer] : [timer, maker];
      for (let i = 0; i < 3; i++) { await syncWith(first, second); await syncWith(second, first); }
      const want = { title: "DENTIST", note: NOTE, startMs: TUE_15, day: v.day };
      for (const d of [maker, timer]) checkSep(d, seriesId, RID_1, want, "after the sync");
      expectSameRows([maker, timer], "after the sync");
      expectSameVisible([maker, timer], "after the sync");
      expect(visible(maker).filter((x) => x.startsWith("DENTIST")), "exactly one DENTIST on the calendar").toHaveLength(1);
      for (const d of [maker, timer]) await restart(d);
      for (const d of [maker, timer]) checkSep(d, seriesId, RID_1, want, "after a restart");
      expectSameRows([maker, timer], "after a restart");
      const c = await start("p3", bundle, live);
      await pairDevices(c, maker); await pairDevices(c, timer);
      await mesh([c, maker, timer], 2);
      checkSep(c, seriesId, RID_1, want, "third device");
      expectSameRows([maker, timer, c], "third device joined");
      expectSameVisible([maker, timer, c], "third device joined");
      expect((await c.rpc("list_conflicts", {})).total_unresolved, "no question is shown").toBe(0);
    }, T);
  }

  test("1b several moved dates: each becomes its own appointment with its own title and time", async () => {
    const [lo, hi] = await pair();
    const e = await lo.rpc("create_event", { input: ev("base", NOTE) });
    await mesh([lo, hi], 1);
    const { seriesId } = await lo.rpc("make_series", { event_id: e.id, rule: RULE_WEEKLY6 });
    await lo.rpc("update_occurrence", { series_id: seriesId, recurrence_id: RID_1, patch: date("DENTIST", "2027-01-26T15:00", "2027-01-26T16:00") });
    await lo.rpc("update_occurrence", { series_id: seriesId, recurrence_id: RID_2, patch: date("DOCTOR", "2027-02-04T11:00", "2027-02-04T12:00") });
    await hi.rpc("update_event", { id: e.id, input: ev("base", NOTE, { startMs: START + HOUR, endMs: START + 2 * HOUR }) });
    await mesh([lo, hi], 3);
    for (const d of [lo, hi]) {
      checkSep(d, seriesId, RID_1, { title: "DENTIST", note: NOTE, startMs: TUE_15 }, "after the sync");
      checkSep(d, seriesId, RID_2, { title: "DOCTOR", note: NOTE, startMs: Date.UTC(2027, 1, 4, 10, 0) }, "after the sync");
    }
    expectSameRows([lo, hi], "after the sync");
    for (const d of [lo, hi]) await restart(d);
    for (const d of [lo, hi]) expect(sepEvents(d), d.name).toHaveLength(2);
    expectSameRows([lo, hi], "after a restart");
  }, T);

  test("1c the base is itself a separate appointment: a date moved in ITS repeat survives a concurrent time change of it (notes: DC-12 inherited values, a separate appointment has no whole-appointment record, so the plain default)", async () => {
    const [lo, hi] = await pair();
    const e = await lo.rpc("create_event", { input: ev("base", NOTE, { recurrenceRule: "FREQ=WEEKLY;BYDAY=MO;COUNT=12" }) });
    const sid0 = (await lo.rpc("list_series"))[0].seriesId as string;
    await lo.rpc("update_occurrence", { series_id: sid0, recurrence_id: RID_1, patch: { title: "Own" } });
    await lo.rpc("update_series_rule", { series_id: sid0, rule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12" });
    await mesh([lo, hi], 2);
    const sep = sepIdOf(sid0, RID_1);
    for (const d of [lo, hi]) expect(sepEvents(d), `setup: ${d.name} has the first separate appointment`).toEqual([sep]);
    const sepNow = (await allEvents(hi)).find((x) => x.id === sep);
    const child = await lo.rpc("make_series", { event_id: sep, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" }); // repeat on the separate appointment
    await lo.rpc("update_occurrence", { series_id: child.seriesId, recurrence_id: RID_2, patch: date("DENTIST2", "2027-02-02T15:00", "2027-02-02T16:00") });
    await hi.rpc("update_event", { id: sep, input: { title: sepNow.title, description: sepNow.description, startMs: sepNow.startMs + HOUR, endMs: sepNow.endMs + HOUR, allDay: false } });
    await mesh([lo, hi], 3);
    for (const d of [lo, hi]) checkSep(d, child.seriesId, RID_2, { title: "DENTIST2", note: "", startMs: Date.UTC(2027, 1, 2, 14, 0) }, "second level");
    expectSameRows([lo, hi], "second level");
    expect(visible(lo).filter((x) => x.startsWith("DENTIST2")), "once on the calendar").toHaveLength(1);
    for (const d of [lo, hi]) await restart(d);
    for (const d of [lo, hi]) checkSep(d, child.seriesId, RID_2, { title: "DENTIST2", note: "", startMs: Date.UTC(2027, 1, 2, 14, 0) }, "second level after a restart");
    void e;
  }, T);
});
