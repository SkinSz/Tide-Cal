// Review r2 X1 + m1. REAL devices over real Noise TCP (built backend, real SQLite).
// X1: every series id is derived from its appointment id, so two devices that each end up with "a series on this
//     appointment" write the SAME series entity and the rule-conflict machinery decides it (never two silent series).
// m1: baseline for "cancel of an origin date" vs an edit of the separated appointment, and make_series vs that cancel.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q, syncOnce, nowOf } from "./helpers/stepb_real.ts";
import { openDb } from "./helpers/stepb_real.ts";
import { instancePrefix } from "../src/network/discovery.ts";
import { HOUR, START, RULE_X, RULE_Y, RID_1, makeTrio, settleLine, rows, openKeys, conflictFor, keepMine, keepVersionOf, listConflicts, noOpenConflicts, RULE_BIWEEKLY, ORDERS, runSteps, type Step, expectSameState, sepIdOf, editEvent, type Trio } from "./helpers/a1_real.ts";
import { makeSeriesId } from "../src/persistence/bridges/event_core.ts";

guardProcess();
setTz(TZ_REAL);
const TAG = "sid";
let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 240_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of live.splice(0)) { try { process.kill(d.proc.pid!, "SIGCONT"); } catch { /* gone */ } try { await d.stop(); } catch { /* best effort */ } } });
const T = 900_000;

/** A creates 1500 repeating appointments; B pulls and is SIGKILLed mid-transfer until an event sits on B without its series. */
async function splitCase(tag: string): Promise<{ a: RealSidecar; b: RealSidecar; ev: string }> {
  const { a, b } = await makeTrio(bundle, live, tag);
  const desc = "d".repeat(3000);
  for (let i = 0; i < 1500; i++) {
    await a.rpc("create_event", { input: { title: `S${i}`, description: desc, startMs: START + i * HOUR, endMs: START + (i + 1) * HOUR, allDay: false, recurrenceRule: RULE_X } });
  }
  const aSeries = new Map(q<any>(a, "SELECT series_id, base_event_id FROM series").map((r) => [r.base_event_id, r.series_id]));
  let split: string[] = [];
  for (let attempt = 0; attempt < 12 && split.length === 0; attempt++) {
    await b.rpc("mdns_event", { kind: "added", instance_name: `${instancePrefix(a.deviceId)}-abcd`, hosts: ["127.0.0.1"], port: a.port, interface: "", observed_at: nowOf(b), ttl_ms: 120_000 });
    const bdb = openDb(b);
    const n0 = (bdb.prepare("SELECT COUNT(*) n FROM events").get() as any).n;
    void b.rpc("sync_now", { device_id: a.deviceId }, 60_000).catch(() => {});
    const target = n0 + 20 + attempt * 7;
    for (let i = 0; i < 200000; i++) {
      if ((bdb.prepare("SELECT COUNT(*) n FROM events").get() as any).n >= target) break;
      await new Promise((r) => setImmediate(r));
    }
    bdb.close();
    b.proc.kill("SIGKILL"); await b.exited;
    await b.restart({});
    const bBases = new Set(q<any>(b, "SELECT base_event_id FROM series").map((r) => r.base_event_id));
    split = q<any>(b, "SELECT event_id FROM events").map((r) => r.event_id).filter((id) => aSeries.has(id) && !bBases.has(id));
  }
  expect(split.length, "an event arrived on B without its series").toBeGreaterThan(0);
  return { a, b, ev: split[0]! };
}
const seriesOf = (d: RealSidecar, ev: string) => q<any>(d, "SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?", ev);
const both = async (a: RealSidecar, b: RealSidecar) => { for (let i = 0; i < 3; i++) { await syncOnce(b, a); await syncOnce(a, b); } };

describe("[X1] series ids derive from the appointment id", () => {
  test("create-time series id = makeSeriesId(event id)", async () => {
    const t = await makeTrio(bundle, live, "sid0");
    const ev = await t.a.rpc("create_event", { input: { title: "X", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE_X } });
    expect((await t.a.rpc("list_series"))[0].seriesId).toBe(makeSeriesId(ev.id));
  }, T);

  test("(a) event arrives without its series (session cut), receiver ticks Repeat with a DIFFERENT rule: one series, one identical question, same state after answering", async () => {
    const { a, b, ev } = await splitCase("sida");
    await b.rpc("make_series", { event_id: ev, rule: RULE_Y });
    await both(a, b);
    const sid = makeSeriesId(ev);
    expect(seriesOf(a, ev).map((r: any) => r.series_id), "A").toEqual([sid]);
    expect(seriesOf(b, ev).map((r: any) => r.series_id), "B").toEqual([sid]);
    const mine = (d: RealSidecar) => openKeys(d).filter((k) => k.startsWith(sid + "|"));
    expect(mine(a)).toHaveLength(1);
    expect(mine(b)).toEqual(mine(a));
    await keepMine(a, (await conflictFor(a, sid, "recurrence_rule")).conflict_id);
    await both(a, b);
    expect(seriesOf(b, ev)).toEqual(seriesOf(a, ev));
    expect(mine(a)).toEqual([]);
    expect(mine(b)).toEqual([]);
  }, T);

  test("(b) same, with the SAME rule: no question, identical state", async () => {
    const { a, b, ev } = await splitCase("sidb");
    await b.rpc("make_series", { event_id: ev, rule: RULE_X });
    await both(a, b);
    const sid = makeSeriesId(ev);
    expect(seriesOf(a, ev)).toEqual([{ series_id: sid, recurrence_rule: RULE_X }]);
    expect(seriesOf(b, ev)).toEqual(seriesOf(a, ev));
    expect(openKeys(a).filter((k) => k.startsWith(sid + "|"))).toEqual([]);
    expect(openKeys(b).filter((k) => k.startsWith(sid + "|"))).toEqual([]);
  }, T);

  test("(c) two devices importing the same .ics file with a repeating appointment get the same series id and converge", async () => {
    const t = await makeTrio(bundle, live, "sidc");
    const uid = "evt-0b6f3c1e-5d2a-4c8e-9a47-1f2e3d4c5b6a";
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", "DTSTART:20270118T080000Z", "DTEND:20270118T090000Z", "SUMMARY:Imported weekly", "RRULE:FREQ=WEEKLY;COUNT=6", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
    for (const d of [t.a, t.b]) {
      const r = await d.rpc("import_ics", { ics_text: ics });
      expect(r.report.created ?? r.report.imported ?? r.report, d.name).toBeDefined();
    }
    expect(seriesOf(t.a, uid).map((r: any) => r.series_id)).toEqual([makeSeriesId(uid)]);
    expect(seriesOf(t.b, uid).map((r: any) => r.series_id)).toEqual([makeSeriesId(uid)]);
    await settleLine(t);
    expectSameState(t, "ics import twice");
    expect(rows(t.a).series).toHaveLength(1);
  }, T);
});

describe("[m1] cancel of an origin date, made WITHOUT seeing the separation, vs an edit of the separated appointment", () => {
  // Reachable order: A separates the date (title edit), C still draws that date and cancels it, THEN A changes the
  // rule (the date drops out, the separate appointment appears). C never saw the separation.
  async function pre(tag: string) {
    const t = await makeTrio(bundle, live, tag);
    await t.a.rpc("create_event", { input: { title: "Base", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE_X } });
    const sid = (await t.a.rpc("list_series"))[0].seriesId;
    await settleLine(t);
    await t.a.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Special" } });
    await settleLine(t);
    await t.c.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    return { t, sid, sep: sepIdOf(sid, RID_1) };
  }
  const hasEv = (d: RealSidecar, id: string) => q<any>(d, "SELECT 1 FROM events WHERE event_id = ?", id).length > 0;
  const sepSeries = (d: RealSidecar, sep: string) => q<any>(d, "SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?", sep);

  type Kind = "title" | "make";
  async function setup(tag: string, kind: Kind, steps?: Step[]) {
    const r = await pre(tag);
    expect(hasEv(r.t.a, r.sep), "A holds the separate appointment").toBe(true);
    if (kind === "title") await editEvent(r.t.a, r.sep, { title: "Renamed" });
    else await r.t.a.rpc("make_series", { event_id: r.sep, rule: RULE_Y });
    if (steps) await runSteps(r.t, steps);
    await settleLine(r.t);
    return r;
  }
  async function oneQuestion(t: Trio, sep: string) {
    const keys = openKeys(t.a);
    expect(keys, "A holds exactly one question").toHaveLength(1);
    for (const d of t.all) {
      expect(openKeys(d), `${d.name} shows the same question`).toEqual(keys);
      expect((await d.rpc("list_conflicts", {})).total_unresolved, d.name).toBe(1);
    }
    expect(keys[0]!.includes(sep) || keys[0]!.includes(makeSeriesId(sep)), "question is about the separate appointment").toBe(true);
  }
  const theOne = async (d: RealSidecar) => {
    const l = await listConflicts(d);
    expect(l, d.name).toHaveLength(1);
    return l[0]!.conflict_id;
  };
  const kept = (t: Trio, sep: string, kind: Kind, label: string) => {
    for (const d of t.all) {
      expect(hasEv(d, sep), `${label}: ${d.name} has the appointment`).toBe(true);
      expect(sepSeries(d, sep), `${label}: ${d.name} series`).toEqual(kind === "make" ? [{ series_id: makeSeriesId(sep), recurrence_rule: RULE_Y }] : []);
    }
  };
  const gone = (t: Trio, sep: string, label: string) => {
    for (const d of t.all) {
      expect([hasEv(d, sep), sepSeries(d, sep).length], `${label}: ${d.name}`).toEqual([false, 0]);
    }
  };

  // F1 = 1a: while the question is open the maker and the bystander keep what they have; only the canceller hides it.
  const visibleWhileOpen = (t: Trio, sep: string, kind: Kind) => {
    for (const d of [t.a, t.b]) {
      expect(hasEv(d, sep), `${d.name} still shows the appointment`).toBe(true);
      expect(sepSeries(d, sep).length, `${d.name} series`).toBe(kind === "make" ? 1 : 0);
    }
    expect([hasEv(t.c, sep), sepSeries(t.c, sep).length], "C (the canceller) shows neither").toEqual([false, 0]);
  };

  for (const kind of ["title", "make"] as const) {
    test(`(${kind}) while the question is open the maker and the bystander keep the appointment, the canceller hides it`, async () => {
      const { t, sep } = await setup("sidv" + kind[0], kind);
      await oneQuestion(t, sep);
      visibleWhileOpen(t, sep, kind);
    }, T);
    for (const order of ORDERS) {
      test(`(${kind}) same, in sync order ${order.name}`, async () => {
        const { t, sep } = await setup("sido" + kind[0], kind, order.steps);
        await oneQuestion(t, sep);
        visibleWhileOpen(t, sep, kind);
      }, T);
    }
    test(`(${kind}) one identical question on all three devices`, async () => {
      const { t, sep } = await setup("sidq" + kind[0], kind);
      await oneQuestion(t, sep);
    }, T);
    test(`(${kind}) Keep, answered by the maker: appointment (and series) on all three`, async () => {
      const { t, sep } = await setup("sidk" + kind[0], kind);
      await oneQuestion(t, sep);
      await keepMine(t.a, await theOne(t.a));
      await settleLine(t);
      await noOpenConflicts(t, "keep");
      kept(t, sep, kind, "keep");
      expectSameState(t, "keep");
    }, T);
    test(`(${kind}) Keep, answered by the canceller: same result`, async () => {
      const { t, sep } = await setup("sidc" + kind[0], kind);
      await keepVersionOf(t.c, await theOne(t.c), t.a);
      await settleLine(t);
      await noOpenConflicts(t, "keep (canceller)");
      kept(t, sep, kind, "keep (canceller)");
      expectSameState(t, "keep (canceller)");
    }, T);
    test(`(${kind}) Delete, answered by the maker: both gone on all three`, async () => {
      const { t, sep } = await setup("sidd" + kind[0], kind);
      await keepVersionOf(t.a, await theOne(t.a), t.c);
      await settleLine(t);
      await noOpenConflicts(t, "delete");
      gone(t, sep, "delete");
      expectSameState(t, "delete");
    }, T);
    test(`(${kind}) Delete, answered by the canceller: same result`, async () => {
      const { t, sep } = await setup("sidx" + kind[0], kind);
      await keepMine(t.c, await theOne(t.c));
      await settleLine(t);
      await noOpenConflicts(t, "delete (canceller)");
      gone(t, sep, "delete (canceller)");
      expectSameState(t, "delete (canceller)");
    }, T);
  }
});
