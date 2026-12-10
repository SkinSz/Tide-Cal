// Merge-fix test 4: property test over ALL arrival orders (3 branches, 6 orders) of small generated sets made of make_series, time
// changes (shift, whole-day switch), rule changes, date changes, a cancelled date and an over-limit base record (the long note,
// repaired by one plain Save). REAL devices over real Noise TCP: three producers write concurrently, a refusing consumer is cloned
// per arrival order. Checks (DC-12 R1 / TR-9 / TR-10 plus the lead rulings of 2026-12-07):
//   (a) monotone: the list of separate appointments after each arrival is a subset of the list after every later arrival;
//   (b) equal: every order ends with the same rows and open questions, equal to the producers after they exchange everything;
//   (c) CORRECT: every date with user content is visible somewhere (as a date of its series or as an own appointment) unless a cancel
//       covers it. (a) and (b) can hold while all devices lose the same date (the review's finding 1); (c) catches that.
// Negative controls: the checker is run on made-up states (it must flag a lost date and pass a kept one), and seed "finding-1" is the
// review's exact case, which is red on the code before the fix.
import { cpSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { RealSidecar } from "./real_sidecar.ts";
import {
  HOUR, LONG, RULE0, SHORT, START, T, TZ, buildDebugBundle, expectSameView, limitEnv, mesh, pairDevices, q, removeDebugBundle, restart, save, sepEvents, start,
  startAgain, stopKeep, syncWith, visible, ev,
} from "./helpers/mergefix_real.ts";

// ------------------------------------------------------------------------------------------------ pure parts (checker, generator)
export interface StoredChange { entity_type: string; field_path: string; payload: string }
/** Titles of dates with user content (a title written on a date) that are drawn nowhere, skipping dates a cancel covers. */
export function lostDates(drawn: string[], changes: StoredChange[]): string[] {
  const cancelled = new Set<string>();
  const titles: Array<{ rid: string; title: string }> = [];
  for (const c of changes) {
    if (c.entity_type !== "occurrence_override") continue;
    const m = /^overrides\.([^.]+)\.(.+)$/.exec(c.field_path);
    if (!m) continue;
    const v = (JSON.parse(c.payload) as { value?: unknown }).value;
    if (m[2] === "cancelled" && v === true) cancelled.add(m[1]!);
    if (m[2] === "title" && typeof v === "string" && v !== "") titles.push({ rid: m[1]!, title: v });
  }
  return titles.filter((t) => !cancelled.has(t.rid) && !drawn.some((d) => d.startsWith(`${t.title}|`))).map((t) => t.title);
}
const subset = (a: string[], b: string[]): boolean => a.every((x) => b.includes(x));

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const RULES = ["FREQ=WEEKLY;BYDAY=MO;INTERVAL=2;COUNT=12", "FREQ=WEEKLY;BYDAY=MO;INTERVAL=3;COUNT=8", "FREQ=WEEKLY;BYDAY=TU;COUNT=10", "FREQ=WEEKLY;BYDAY=MO;COUNT=6"];
const MAKE = ["FREQ=WEEKLY;BYDAY=MO;COUNT=12", "FREQ=WEEKLY;BYDAY=MO;COUNT=6"];
const RIDS1 = ["20270125T090000", "20270201T090000"], RIDS3 = ["20270215T090000", "20270222T090000"];
const wallOf = (rid: string, h: number): string => `${rid.slice(0, 4)}-${rid.slice(4, 6)}-${rid.slice(6, 8)}T${String(h).padStart(2, "0")}:00`;

interface Plan { name: string; long: boolean; withRule: boolean; p1: string[]; p2: string[]; p3: string[] }
/** Each field has one writer, so no open question is created by the generator itself. */
function generate(seed: number): Plan {
  const r = rng(seed); const pick = <X,>(x: X[]): X => x[Math.floor(r() * x.length)]!;
  const withRule = r() < 0.4;
  const p1: string[] = [], p2: string[] = [], p3: string[] = [];
  if (!withRule) p1.push(`make ${pick(MAKE)}`);
  const nd = Math.floor(r() * 3); for (let i = 0; i < nd; i++) p1.push(`date ${RIDS1[i]!} ${r() < 0.6 ? "moved" : "title"}`);
  if (r() < 0.6) p1.push(`rule ${pick(RULES)}`);
  if (r() < 0.8) p2.push(pick(["time +1", "time +2", "time allday"]));
  if (withRule) { if (r() < 0.7) p3.push(`date ${RIDS3[0]!} ${r() < 0.5 ? "moved" : "title"}`); if (r() < 0.3) p3.push(`cancel ${RIDS3[1]!}`); }
  const long = r() < 0.5;
  return { name: `seed ${seed}`, long, withRule, p1, p2, p3 };
}
const FINDING1: Plan = { name: "finding-1 (the review's case: repeat made + date moved on one device, time changed on another)", long: false, withRule: false, p1: ["make FREQ=WEEKLY;BYDAY=MO;COUNT=6", "date 20270125T090000 moved"], p2: ["time +1"], p3: [] };
const FINDING1_LONG: Plan = { ...FINDING1, name: "finding-1 with an over-limit base record", long: true };

// ------------------------------------------------------------------------------------------------ rig
let bundle = "";
const live: RealSidecar[] = [];
// MFX_BUNDLE: run the same tests against another build; the author checks the checker and the generator against adaa1ea (no over-limit cases there)
beforeAll(() => { bundle = process.env.MFX_BUNDLE ?? buildDebugBundle("mfxprop"); }, 300_000);
afterAll(() => removeDebugBundle("mfxprop"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });
const DEFAULT = { NOTES: 5000 };
let counter = 0;

async function clone(master: RealSidecar): Promise<RealSidecar> {
  const d = new RealSidecar(`C${++counter}`, bundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300", ...limitEnv(DEFAULT) });
  live.push(d); cpSync(master.dir, d.dir, { recursive: true }); d.start(); await d.ready(); return d;
}
const lists = (d: RealSidecar): string[] => sepEvents(d);
const changesOf = (d: RealSidecar): StoredChange[] => q<StoredChange>(d, "SELECT entity_type, field_path, payload FROM changes");

async function run(plan: Plan): Promise<void> {
  if (process.env.MFX_BUNDLE && plan.long) return; // the other build has no note limit seam
  const P = [await start("P1", bundle, live, { NOTES: 100_000 }), await start("P2", bundle, live, { NOTES: 100_000 }), await start("P3", bundle, live, { NOTES: 100_000 })];
  const [P1, P2, P3] = P as [RealSidecar, RealSidecar, RealSidecar];
  const M = await start("M", bundle, live, DEFAULT); // the refusing consumer (master copy)
  for (const x of [P1, P2, P3]) await pairDevices(M, x);
  await pairDevices(P1, P2); await pairDevices(P1, P3); await pairDevices(P2, P3);
  const e = await P1.rpc("create_event", { input: ev("base", plan.long ? LONG : "note", plan.withRule ? { recurrenceRule: RULE0 } : {}) });
  await syncWith(P2, P1); await syncWith(P3, P1);
  const writes = new Map<RealSidecar, string[]>([[P1, plan.p1], [P2, plan.p2], [P3, plan.p3]]);
  let n = 0;
  for (const [d, ops] of writes) for (const op of ops) {
    const [kind, a, b] = op.split(" ") as [string, string, string];
    const sid = (): Promise<string> => d.rpc("list_series").then((s: any[]) => s.find((x) => x.baseEventId === e.id).seriesId as string);
    if (kind === "make") await d.rpc("make_series", { event_id: e.id, rule: a });
    else if (kind === "rule") await d.rpc("update_series_rule", { series_id: await sid(), rule: a });
    else if (kind === "date") await d.rpc("update_occurrence", { series_id: await sid(), recurrence_id: a, patch: b === "moved" ? { title: `own${++n}-${d.name}`, start_wall: wallOf(a, 15), end_wall: wallOf(a, 16) } : { title: `own${++n}-${d.name}` } });
    else if (kind === "cancel") await d.rpc("update_occurrence", { series_id: await sid(), recurrence_id: a, patch: { cancelled: true } });
    else if (kind === "time") await save(d, e.id, a === "allday" ? { startMs: new Date(2027, 0, 18).getTime(), endMs: new Date(2027, 0, 19).getTime(), allDay: true } : { startMs: START + Number(a.slice(1)) * HOUR, endMs: START + (Number(a.slice(1)) + 1) * HOUR });
  }
  await restart(P1, DEFAULT); await restart(P2, DEFAULT); await restart(P3, DEFAULT); // the update: a long note is no longer valid anywhere
  if (plan.long) await save(P1, e.id, { description: SHORT }); // the user shortens the note: ONE plain Save repairs (DC-01 3.5 f)
  await stopKeep(M); // master copy, paired with all three
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const finals: Array<{ name: string; dev: RealSidecar }> = [];
  for (const ord of orders) {
    const c = await clone(M);
    const seen: string[][] = [lists(c)];
    for (const i of ord) { await syncWith(c, P[i]!); seen.push(lists(c)); }
    for (let k = 1; k < seen.length; k++) expect(subset(seen[k - 1]!, seen[k]!), `${plan.name}, order ${ord.join("")}: the separated list only grows (after arrival ${k}: ${JSON.stringify(seen[k - 1])} then ${JSON.stringify(seen[k])})`).toBe(true);
    await mesh([c, ...P], 1);
    finals.push({ name: `order ${ord.join("")}`, dev: c });
  }
  await mesh(P, 3);
  // the repair's schedule record and a concurrent time change are an honest question (DC-03): the user answers once, on P1, and it spreads
  for (let i = 0; i < 6; i++) { const open = (await P1.rpc("list_conflicts", {})).conflicts as any[]; if (open.length === 0) break; await P1.rpc("resolve_conflict", { conflict_id: open[0].conflict_id, option: { kind: "keep_mine" } }); }
  await mesh(P, 3);
  const ref = P1;
  for (const f of finals) { await mesh([f.dev, P1, P2, P3], 2); }
  for (const f of finals) {
    expectSameView([ref, f.dev], `${plan.name}: producer vs ${f.name}`);
    expect(lists(f.dev), `${plan.name}: ${f.name} lists what a device that never stored the long note lists`).toEqual(lists(ref));
  }
  expectSameView([P1, P2, P3], `${plan.name}: producers`);
  for (const d of [ref, finals[0]!.dev, finals[5]!.dev]) {
    const lost = lostDates(visible(d), changesOf(d));
    expect(lost, `${plan.name}: ${d.name} draws every date that has user content (lost: ${JSON.stringify(lost)}; drawn: ${JSON.stringify(visible(d))})`).toEqual([]);
  }
  for (const d of [ref, finals[0]!.dev]) await restart(d, DEFAULT);
  expect(lostDates(visible(ref), changesOf(ref)), `${plan.name}: after a restart`).toEqual([]);
  expectSameView([ref, finals[0]!.dev], `${plan.name}: after a restart`);
  void startAgain;
}

describe("4 checker negative control (made-up states, no devices)", () => {
  const ch = (rid: string, f: string, v: unknown): StoredChange => ({ entity_type: "occurrence_override", field_path: `overrides.${rid}.${f}`, payload: JSON.stringify({ value: v }) });
  test("a date with a title that is drawn nowhere is flagged", () => {
    expect(lostDates(["base|2027-01-18T09:00"], [ch("20270125T090000", "title", "DENTIST")])).toEqual(["DENTIST"]);
  });
  test("a date drawn as a date of its series or as its own appointment is not flagged", () => {
    expect(lostDates(["DENTIST|2027-01-26T15:00"], [ch("20270125T090000", "title", "DENTIST")])).toEqual([]);
  });
  test("a date a cancel covers is not flagged, a title-less date is not flagged", () => {
    expect(lostDates([], [ch("20270125T090000", "title", "DENTIST"), ch("20270125T090000", "cancelled", true), ch("20270201T090000", "start_wall", "2027-02-02T10:00")])).toEqual([]);
  });
});

describe("4 all arrival orders, real devices", () => {
  test(`4 ${FINDING1.name}`, async () => { await run(FINDING1); }, T);
  test(`4 ${FINDING1_LONG.name}`, async () => { await run(FINDING1_LONG); }, T);
  const SEEDS = (process.env.MFX_SEEDS ?? Array.from({ length: 24 }, (_, i) => i + 1).join(",")).split(",").map(Number);
  for (const s of SEEDS) { const p = generate(s); test(`4 ${p.name}: ${p.long ? "long note, " : ""}${p.withRule ? "repeat at creation" : "make_series"}; P1 ${JSON.stringify(p.p1)} P2 ${JSON.stringify(p.p2)} P3 ${JSON.stringify(p.p3)}`, async () => { await run(p); }, T); }
});
