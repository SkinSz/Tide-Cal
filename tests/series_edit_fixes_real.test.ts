// Series edit fixes, item 1: an existing single appointment starts repeating (op make_series).
// REAL devices over real Noise TCP (built backend, real SQLite). The dialog side is in series_edit_fixes.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q } from "./helpers/stepb_real.ts";
import { HOUR, ORDERS, hasEvent, keepVersionOf, type Step, type Trio, RULE_X, RULE_Y, START, changesOf, conflictFor, expectSameState, keepMine, makeTrio, noOpenConflicts, openKeys, reminderMinutes, rows, runSteps, settleLine } from "./helpers/a1_real.ts";
import { makeSeriesId } from "../src/persistence/bridges/event_core.ts";
import { expandSeriesEvents } from "../frontend/calendar.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "sef";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const T = 600_000;
const RULE = "FREQ=WEEKLY;BYDAY=MO;COUNT=4";
const seriesChanges = (d: RealSidecar) => q<{ entity_id: string; field_path: string; operation: string; payload: string }>(d, "SELECT entity_id, field_path, operation, payload FROM changes WHERE entity_type = 'series'");

describe("[item 1] Repeat ticked on an existing single appointment", () => {
  test("it becomes a series with the chosen rule, keeps id/title/time/reminder, and the dates are drawn", async () => {
    const t = await makeTrio(bundle, live, "sef1");
    const ev = await t.a.rpc("create_event", { input: { title: "Dentist", description: "", startMs: START, endMs: START + HOUR, allDay: false } });
    await t.a.rpc("set_reminder", { event_id: ev.id, minutes_before: 10, enabled: true });
    expect(await t.a.rpc("list_series")).toEqual([]);
    const res = await t.a.rpc("make_series", { event_id: ev.id, rule: RULE });
    expect(res.recurrenceRule).toBe(RULE);
    const series = await t.a.rpc("list_series");
    expect(series).toHaveLength(1);
    expect([series[0].baseEventId, series[0].recurrenceRule]).toEqual([ev.id, RULE]);
    const events = await t.a.rpc("list_events", {});
    const base = events.find((e: any) => e.id === ev.id);
    expect([base.title, base.startMs, base.endMs]).toEqual(["Dentist", START, START + HOUR]);
    expect(reminderMinutes(t.a, ev.id)).toEqual([10]);
    const chips = expandSeriesEvents(events, series, new Date(START - 86_400_000), new Date(START + 40 * 86_400_000));
    expect(chips.filter((c) => c.id === ev.id || c.title === "Dentist")).toHaveLength(4);
  }, T);

  test("the series change record has the same shape as a create-time series, and reaches the other devices over real Noise TCP", async () => {
    const t = await makeTrio(bundle, live, "sef2");
    const ev = await t.a.rpc("create_event", { input: { title: "Gym", description: "", startMs: START, endMs: START + HOUR, allDay: false } });
    const made = await t.a.rpc("make_series", { event_id: ev.id, rule: RULE });
    const viaCreate = await t.a.rpc("create_event", { input: { title: "Yoga", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE } });
    const recs = seriesChanges(t.a).map((r) => ({ ...r, p: JSON.parse(r.payload) }));
    expect(recs).toHaveLength(2);
    const [mine, theirs] = [recs.find((r) => r.entity_id === made.seriesId)!, recs.find((r) => r.entity_id !== made.seriesId)!];
    expect([mine.field_path, mine.operation, Object.keys(mine.p).sort()]).toEqual([theirs.field_path, theirs.operation, Object.keys(theirs.p).sort()]);
    expect(mine.p).toEqual({ value: RULE, base_event_id: ev.id });
    expect(changesOf(t.a, ev.id).filter((c) => c.entity_type === "event")).toHaveLength(1); // the event itself is not rewritten
    await settleLine(t);
    for (const d of [t.b, t.c]) {
      const s = (await d.rpc("list_series")).map((r: any) => [r.baseEventId, r.recurrenceRule]).sort();
      expect(s, d.name).toEqual([[ev.id, RULE], [viaCreate.id, RULE]].sort());
      const events = await d.rpc("list_events", {});
      expect(events.find((e: any) => e.id === ev.id)?.title, d.name).toBe("Gym");
    }
  }, T);

  test("bad requests are refused and nothing is written", async () => {
    const t = await makeTrio(bundle, live, "sef3");
    const ev = await t.a.rpc("create_event", { input: { title: "One", description: "", startMs: START, endMs: START + HOUR, allDay: false } });
    const n = q<any>(t.a, "SELECT COUNT(*) n FROM changes")[0].n;
    await expect(t.a.rpc("make_series", { event_id: ev.id, rule: "FREQ=SOMETIMES" })).rejects.toThrow();
    await expect(t.a.rpc("make_series", { event_id: "evt-nope", rule: RULE })).rejects.toThrow(/not found/);
    await expect(t.a.rpc("make_series", { rule: RULE })).rejects.toThrow(/event_id/);
    await t.a.rpc("make_series", { event_id: ev.id, rule: RULE });
    await expect(t.a.rpc("make_series", { event_id: ev.id, rule: RULE })).rejects.toThrow(/already repeats/);
    expect(q<any>(t.a, "SELECT COUNT(*) n FROM changes")[0].n).toBe(n + 1);
    expect(await t.a.rpc("list_series")).toHaveLength(1);
  }, T);
});

const plain = (t: any, title = "X") => t.a.rpc("create_event", { input: { title, description: "", startMs: START, endMs: START + HOUR, allDay: false } });
const seriesRows = (d: RealSidecar) => rows(d).series;

describe("[B1] two devices tick Repeat on the same appointment at the same time", () => {
  test("the series id depends on the event id only, so both devices write the same series", async () => {
    const t = await makeTrio(bundle, live, "sefb0");
    const ev = await plain(t);
    await settleLine(t);
    const [sa, sc] = [await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X }), await t.c.rpc("make_series", { event_id: ev.id, rule: RULE_Y })];
    expect(sa.seriesId).toBe(makeSeriesId(ev.id));
    expect(sc.seriesId).toBe(sa.seriesId);
  }, T);

  test("same rule: one series on every device, no question, later edits reach everyone", async () => {
    const t = await makeTrio(bundle, live, "sefb1");
    const ev = await plain(t);
    await settleLine(t);
    const sid = (await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X })).seriesId;
    await t.c.rpc("make_series", { event_id: ev.id, rule: RULE_X });
    await settleLine(t);
    await noOpenConflicts(t, "same rule");
    for (const d of t.all) expect(seriesRows(d), d.name).toEqual([{ series_id: sid, base_event_id: ev.id, recurrence_rule: RULE_X }]);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=3" });
    await settleLine(t);
    for (const d of t.all) expect(seriesRows(d)[0]!.recurrence_rule, d.name).toBe("FREQ=WEEKLY;BYDAY=MO;COUNT=3");
    expectSameState(t, "same rule");
  }, T);

  for (const order of ORDERS) {
    test(`different rules (${order.name}): the same question on every device, the same state after it is answered`, async () => {
      const t = await makeTrio(bundle, live, "sefb2");
      const ev = await plain(t);
      await settleLine(t);
      const sid = (await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X })).seriesId;
      await t.c.rpc("make_series", { event_id: ev.id, rule: RULE_Y });
      await runSteps(t, order.steps);
      await settleLine(t);
      for (const d of t.all) expect(seriesRows(d).map((r: any) => r.series_id), d.name).toEqual([sid]); // one series, never two
      const keys = openKeys(t.a);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toContain(`${sid}|recurrence_rule`);
      for (const d of t.all) expect(openKeys(d), `${d.name} shows the same question`).toEqual(keys);
      await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
      await settleLine(t);
      await noOpenConflicts(t, "after answer");
      for (const d of t.all) expect(seriesRows(d)[0]!.recurrence_rule, d.name).toBe(RULE_X);
      expectSameState(t, "after answer");
      // a later edit and an edit of one date still reach every device
      await t.c.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=3" });
      await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: "20270125T090000", patch: { title: "Moved" } });
      await settleLine(t);
      expectSameState(t, "follow-ups");
    }, T);
  }
});

describe("[B1] ending a series and ticking Repeat again", () => {
  test("end (until), then Repeat again: the same series is changed, make_series refuses, every device agrees", async () => {
    const t = await makeTrio(bundle, live, "sefb3");
    const ev = await plain(t);
    const sid = (await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X })).seriesId;
    await settleLine(t);
    await t.c.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118" }); // End series here
    await settleLine(t);
    await expect(t.a.rpc("make_series", { event_id: ev.id, rule: RULE_Y })).rejects.toThrow(/already repeats/);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_Y }); // Repeat ticked again = a rule change of that series
    await settleLine(t);
    await noOpenConflicts(t, "end then repeat");
    for (const d of t.all) expect(seriesRows(d), d.name).toEqual([{ series_id: sid, base_event_id: ev.id, recurrence_rule: RULE_Y }]);
    expectSameState(t, "end then repeat");
  }, T);

  test("one device ends the series while another changes its rule: one series, one question, same state", async () => {
    const t = await makeTrio(bundle, live, "sefb4");
    const ev = await plain(t);
    await settleLine(t);
    const sid = (await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X })).seriesId;
    await settleLine(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118" });
    await t.c.rpc("update_series_rule", { series_id: sid, rule: RULE_Y });
    await settleLine(t);
    for (const d of t.all) expect(seriesRows(d).map((r: any) => r.series_id), d.name).toEqual([sid]);
    await keepMine(t.c, (await conflictFor(t.c, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "end vs repeat");
    expectSameState(t, "end vs repeat");
  }, T);
});

describe("[m2] make_series on a date that was separated from a series", () => {
  test("the separate appointment can start repeating; every device converges", async () => {
    const t = await makeTrio(bundle, live, "sefm2");
    const base = await t.a.rpc("create_event", { input: { title: "Base", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE_X } });
    const sid = (await t.a.rpc("list_series"))[0].seriesId;
    await settleLine(t);
    // changing the series rule so date 2 no longer fits separates it into its own appointment
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: "20270125T090000", patch: { title: "Special" } });
    await t.a.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12" });
    await settleLine(t);
    const sep = rows(t.a).events.map((e: any) => e.event_id).find((id: string) => id.startsWith("evt-sep-"));
    expect(sep, "a separate appointment exists").toBeTruthy();
    const made = await t.c.rpc("make_series", { event_id: sep, rule: RULE_Y });
    expect(made.seriesId).toBe(makeSeriesId(sep));
    await t.a.rpc("make_series", { event_id: sep, rule: RULE_Y });
    await settleLine(t);
    await noOpenConflicts(t, "separate repeats");
    for (const d of t.all) expect(seriesRows(d).filter((r: any) => r.base_event_id === sep), d.name).toEqual([{ series_id: makeSeriesId(sep), base_event_id: sep, recurrence_rule: RULE_Y }]);
    expectSameState(t, "separate repeats");
    expect(base.id).toBeTruthy();
  }, T);
});

describe("[B2] make_series on one device while another deletes the appointment", () => {
  async function setup(tag: string, steps?: Step[]) {
    const t = await makeTrio(bundle, live, tag);
    const ev = await plain(t);
    await settleLine(t);
    const sid = (await t.a.rpc("make_series", { event_id: ev.id, rule: RULE_X })).seriesId;
    await t.c.rpc("delete_event", { id: ev.id });
    if (steps) await runSteps(t, steps);
    await settleLine(t);
    return { t, ev, sid };
  }
  async function questionEverywhere(t: Trio, sid: string) {
    const keys = openKeys(t.a);
    expect(keys, "A holds exactly one question, about the repeat").toHaveLength(1);
    expect(keys[0]).toContain(`${sid}|recurrence_rule`);
    for (const d of t.all) {
      expect(openKeys(d), `${d.name} shows the same question`).toEqual(keys);
      expect((await d.rpc("list_conflicts", {})).total_unresolved, d.name).toBe(1);
    }
  }
  const gone = (t: Trio, ev: any, sid: string, label: string) => {
    for (const d of t.all) {
      expect([hasEvent(d, ev.id), q(d, "SELECT 1 FROM series WHERE series_id = ?", sid).length], `${label}: ${d.name}`).toEqual([false, 0]);
    }
  };
  const kept = (t: Trio, ev: any, sid: string, label: string) => {
    for (const d of t.all) expect(seriesRows(d), `${label}: ${d.name}`).toEqual([{ series_id: sid, base_event_id: ev.id, recurrence_rule: RULE_X }]);
    for (const d of t.all) expect(hasEvent(d, ev.id), `${label}: ${d.name} has the appointment`).toBe(true);
  };

  test("the same question on every device", async () => {
    const { t, sid } = await setup("sefd0");
    await questionEverywhere(t, sid);
  }, T);
  for (const order of ORDERS) {
    test(`the same question on every device (${order.name})`, async () => {
      const { t, sid } = await setup("sefd1", order.steps);
      await questionEverywhere(t, sid);
    }, T);
  }
  test("Keep, answered by the device that made the repeat: appointment and repeat on every device", async () => {
    const { t, ev, sid } = await setup("sefd2");
    await keepMine(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "keep");
    kept(t, ev, sid, "keep");
    expectSameState(t, "keep");
  }, T);
  test("Keep, answered by the device that deleted: same result", async () => {
    const { t, ev, sid } = await setup("sefd3");
    await keepVersionOf(t.c, (await conflictFor(t.c, sid, "recurrence_rule")).conflict_id, t.a);
    await settleLine(t);
    await noOpenConflicts(t, "keep (deleter)");
    kept(t, ev, sid, "keep (deleter)");
    expectSameState(t, "keep (deleter)");
  }, T);
  test("Delete, answered by the device that made the repeat: neither appointment nor repeat anywhere", async () => {
    const { t, ev, sid } = await setup("sefd4");
    await keepVersionOf(t.a, (await conflictFor(t.a, sid, "recurrence_rule")).conflict_id, t.c);
    await settleLine(t);
    await noOpenConflicts(t, "delete");
    gone(t, ev, sid, "delete");
    expectSameState(t, "delete");
  }, T);
  test("Delete, answered by the device that deleted: same result", async () => {
    const { t, ev, sid } = await setup("sefd5");
    await keepMine(t.c, (await conflictFor(t.c, sid, "recurrence_rule")).conflict_id);
    await settleLine(t);
    await noOpenConflicts(t, "delete (deleter)");
    gone(t, ev, sid, "delete (deleter)");
    expectSameState(t, "delete (deleter)");
  }, T);
});
