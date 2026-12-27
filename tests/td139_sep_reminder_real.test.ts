// TD-139: a reminder copied onto a separate appointment must be the same on every device that holds the same changes.
// REAL devices over real Noise TCP (4 peers, full mesh). Shape: a date with its own title; one device adds a base reminder and
// then changes the repeat (that change has the reminder in its past); another device changes the repeat at the same time (its
// past lacks the reminder). The change with the lowest id decides what the separate appointment inherits. Two devices see the
// first change before the second arrives, the other two never see it alone. The ids are random, so the scene is repeated with
// fresh devices until the change that lacks the reminder has the lower id (the case under test).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q, mkDevice, syncOnce, stopKeep, startAgain, openDb } from "./helpers/stepb_real.ts";
import { RID_1, RULE0, RULE_BIWEEKLY, START, HOUR, sepIdOf, sepEvents } from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "td139";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });

const both = async (x: RealSidecar, y: RealSidecar): Promise<void> => { await syncOnce(x, y); await syncOnce(y, x); };
const rem = (d: RealSidecar, id: string) =>
  q<any>(d, "SELECT member_id, minutes_before, enabled FROM reminders WHERE entity_id = ? ORDER BY member_id", id).map((r) => `${r.member_id}:${r.minutes_before}:${r.enabled}`);
const ruleIds = (d: RealSidecar, sid: string): Array<{ id: string; dev: string }> =>
  q<any>(d, "SELECT change_id, device_id FROM changes WHERE entity_id = ? AND field_path = 'recurrence_rule' AND operation = 'set'", sid).map((r) => ({ id: r.change_id, dev: r.device_id }));

describe("TD-139", () => {
  test("every device shows the same reminders on a separate appointment, also after the repeat change with the lower id arrives late", async () => {
    let tried = 0;
    for (; tried < 10; tried++) {
      for (const d of live.splice(0)) await d.stop();
      const [a, b, c, d] = ["a", "b", "c", "d"].map((n) => mkDevice(`${TAG}${tried}${n}`, bundle, live)) as RealSidecar[];
      const all = [a!, b!, c!, d!];
      for (const x of all) await x.ready();
      for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) await pairDevices(all[i]!, all[j]!);
      const ev = await a!.rpc("create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 } });
      const sid = (await a!.rpc("list_series"))[0].seriesId as string;
      await a!.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
      for (let k = 0; k < 2; k++) for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) await both(all[i]!, all[j]!);
      // concurrent: C changes the repeat (no reminder in its past); A adds a reminder, then changes the repeat (reminder in its past)
      await c!.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
      await a!.rpc("set_reminder", { event_id: ev.id, minutes_before: 10, enabled: true });
      await a!.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=11" });
      const rc = ruleIds(c!, sid).find((r) => r.dev === c!.deviceId)!.id;
      const ra = ruleIds(a!, sid).find((r) => r.dev === a!.deviceId)!.id;
      if (!(rc < ra)) continue; // the change that lacks the reminder must have the lower id
      await both(a!, b!); // A and B hold the reminder-carrying change alone first
      expect(rem(b!, sepIdOf(sid, RID_1)).length, "the scene happened: B copied the reminder first").toBe(1);
      await both(c!, d!); // C and D hold the other one
      for (let k = 0; k < 3; k++) for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) await both(all[i]!, all[j]!);
      const sep = sepIdOf(sid, RID_1);
      for (const x of all) expect(sepEvents(x), x.name).toEqual([sep]);
      const rows = all.map((x) => rem(x, sep));
      const ids = all.map((x) => q<any>(x, "SELECT COUNT(*) n FROM changes")[0].n);
      expect(new Set(ids).size, `all four hold the same number of changes: ${ids}`).toBe(1);
      for (let i = 1; i < 4; i++) expect(rows[i], `${all[i]!.name} vs ${all[0]!.name}: reminders of ${sep}`).toEqual(rows[0]);
      // the lowest-id repeat change (C's) has no reminder in its past, so nobody keeps a copied reminder
      for (const r of rows) expect(r).toEqual([]);
      return;
    }
    throw new Error(`the scene never reached the case under test in ${tried} tries`);
  }, 900_000);

  test("the start-up back-fill removes a stale copied reminder and leaves every other reminder alone", async () => {
    const [a, b] = ["a", "b"].map((n) => mkDevice(`${TAG}r${n}`, bundle, live)) as RealSidecar[];
    for (const x of [a!, b!]) await x.ready();
    await pairDevices(a!, b!);
    const ev = await a!.rpc("create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 } });
    const sid = (await a!.rpc("list_series"))[0].seriesId as string;
    await a!.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await a!.rpc("set_reminder", { event_id: ev.id, minutes_before: 10, enabled: true }); // user-added rem-<uuid> on the base
    await a!.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY }); // the date no longer fits: separate, copies the reminder
    await both(a!, b!); await both(a!, b!);
    const sep = sepIdOf(sid, RID_1);
    expect(sepEvents(b!)).toEqual([sep]);
    const all = (x: RealSidecar) => q<any>(x, "SELECT member_id, entity_id, minutes_before, enabled FROM reminders ORDER BY member_id");
    const before = all(b!);
    expect(before.some((r) => r.entity_id === ev.id && r.member_id.startsWith("rem-") && !r.member_id.startsWith("rem-sep-")), "user reminder present").toBe(true);
    expect(before.some((r) => r.entity_id === sep), "separate date holds its copied reminder").toBe(true);
    await stopKeep(b!);
    const db = openDb(b!, false);
    try { db.prepare("INSERT INTO reminders (member_id, entity_id, collection_path, minutes_before, updated_hlc, enabled) VALUES ('rem-sep-stale0000000000000000000000000', ?, 'reminders', 77, 1, 1)").run(sep); } finally { db.close(); }
    expect(all(b!).length).toBe(before.length + 1);
    await startAgain(b!);
    await b!.rpc("list_series"); // start-up (with the back-fill) completed
    expect(all(b!)).toEqual(before);
  }, 300_000);
});
