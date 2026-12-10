// Shared rig for the r5.3 repair tests (design B r5.3, tests 52a-52q). Not a test file. Independent test author.
// Every device is a REAL backend (built bundle, real Noise TCP, real SQLite). The "before the update" state is made by a
// REAL build of the base commit (f281c2e, accepts a 6,000-character note) whose data folder is then started with the build
// under test (the B52 way), or by direct insertion of stored rows into a STOPPED database.
// Expected values come from the contracts (DC-01 3.5 f, DC-04 4.3 f, DC-12 R1/TR-9..11, DC-08 D.7, DC-07 H) and the design
// text, never from the product code. Observation: user-visible RPC answers and read-only SQL on the device's own database.
import { cpSync, existsSync } from "node:fs";
import { expect } from "vitest";
import { RealSidecar, buildOldSidecar, pairDevices, syncWith } from "../real_sidecar.ts";
import { buildDebugBundle, removeDebugBundle, limitEnv, type Limits } from "./batchb_real.ts";
import { q, stopKeep, startAgain, openDb } from "./stepb_real.ts";
import { START, HOUR, RULE0, RULE_BIWEEKLY, RID_1, sepIdOf, stateOf, sepEvents, openKeys } from "./a1_real.ts";

export { q, stopKeep, startAgain, openDb, START, HOUR, RULE0, RULE_BIWEEKLY, RID_1, sepIdOf, stateOf, sepEvents, openKeys, pairDevices, syncWith };
export const BASE_COMMIT = "f281c2e";
export const TZ = "Europe/Berlin";
export const LONG = "L".repeat(6000);
export const SHORT = "short note";
export const T = 900_000;

export const ev = (title: string, description = "", extra: Record<string, unknown> = {}) =>
  ({ title, description, startMs: START, endMs: START + HOUR, allDay: false, ...extra });

export interface Rig {
  newBundle: string;
  oldBundle: string;
  live: RealSidecar[];
  masters: RealSidecar[];
  /** A started, ready device on the BASE build. */
  old(name: string): Promise<RealSidecar>;
  /** A started, ready device on the build under test (debug seams, optional limit overrides). */
  neu(name: string, limits?: Limits): Promise<RealSidecar>;
  /** Stop `d` (data kept) and start the same folder with the build under test. */
  upgrade(d: RealSidecar, limits?: Limits): Promise<void>;
  /** A running copy of a STOPPED master's folder (same identity), on the build under test. */
  clone(master: RealSidecar, name: string, limits?: Limits): Promise<RealSidecar>;
  /** Stop and remove everything started by the test (not the masters). */
  teardown(): Promise<void>;
  dispose(): Promise<void>;
}

export function makeRig(tag: string): Rig {
  let cleanOld: () => void = () => undefined;
  const rig: Rig = {
    newBundle: "", oldBundle: "", live: [], masters: [],
    async old(name) {
      const d = new RealSidecar(name, rig.oldBundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300" });
      rig.live.push(d); d.start(); await d.ready(); return d;
    },
    async neu(name, limits = {}) {
      const d = new RealSidecar(name, rig.newBundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300", ...limitEnv(limits) });
      rig.live.push(d); d.start(); await d.ready(); return d;
    },
    async upgrade(d, limits = {}) {
      await stopKeep(d);
      (d as unknown as { bundle: string }).bundle = rig.newBundle;
      Object.assign(d.extraEnv, limitEnv(limits));
      d.stderr.length = 0;
      await startAgain(d);
    },
    async clone(master, name, limits = {}) {
      const d = new RealSidecar(name, rig.newBundle, 0, { TZ, TIDE_REMINDER_TICK_MS: "300", ...limitEnv(limits) });
      rig.live.push(d);
      cpSync(master.dir, d.dir, { recursive: true });
      d.start(); await d.ready(); return d;
    },
    async teardown() { for (const d of rig.live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } },
    async dispose() {
      await rig.teardown();
      for (const d of rig.masters.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
      removeDebugBundle(tag); cleanOld();
    },
  };
  // the caller runs this in beforeAll
  (rig as unknown as { init: () => void }).init = () => {
    rig.newBundle = buildDebugBundle(tag);
    const o = buildOldSidecar(BASE_COMMIT);
    rig.oldBundle = o.bundle; cleanOld = o.cleanup;
  };
  return rig;
}
export const initRig = (rig: Rig): void => (rig as unknown as { init: () => void }).init();

// ---------------------------------------------------------------------------------------------
// reading a device (read-only SQL and RPC)

export interface StoredChange {
  change_id: string; device_id: string; local_seq: number; entity_id: string; entity_type: string; field_path: string;
  operation: string; payload: any; clock: Record<string, number>; hlc: number;
}
export function changesOfEntity(d: RealSidecar, entityId: string): StoredChange[] {
  return q<any>(d, "SELECT * FROM changes WHERE entity_id = ? ORDER BY device_id, local_seq", entityId).map((r) => ({
    change_id: r.change_id, device_id: r.device_id, local_seq: r.local_seq, entity_id: r.entity_id, entity_type: r.entity_type,
    field_path: r.field_path, operation: r.operation, payload: JSON.parse(r.payload), clock: JSON.parse(r.causality_clock), hlc: r.hlc_timestamp,
  }));
}
export const maxOwnSeq = (d: RealSidecar): number =>
  q<{ m: number }>(d, "SELECT COALESCE(MAX(local_seq),0) m FROM changes WHERE device_id = ?", d.deviceId)[0]!.m;
/** The device's OWN changes after number `after`, in order. */
export function ownSince(d: RealSidecar, after: number): StoredChange[] {
  return q<any>(d, "SELECT * FROM changes WHERE device_id = ? AND local_seq > ? ORDER BY local_seq", d.deviceId, after).map((r) => ({
    change_id: r.change_id, device_id: r.device_id, local_seq: r.local_seq, entity_id: r.entity_id, entity_type: r.entity_type,
    field_path: r.field_path, operation: r.operation, payload: JSON.parse(r.payload), clock: JSON.parse(r.causality_clock), hlc: r.hlc_timestamp,
  }));
}
export const whole = (cs: StoredChange[]): StoredChange[] => cs.filter((c) => c.entity_type === "event" && c.field_path === "event" && c.operation === "set");
export const EVENT_KEYS = ["allDay", "description", "endMs", "startMs", "title"];

export interface QRow { quarantine_id: number; reason: string; resolved: boolean; resolved_reason: string | null; raw: any; origin: string | null; seq: number | null }
export function quarantineRows(d: RealSidecar): QRow[] {
  return q<any>(d, "SELECT * FROM quarantine ORDER BY quarantine_id").map((r) => {
    let raw: any = null;
    try { raw = JSON.parse(r.raw_record); } catch { /* unreadable */ }
    return { quarantine_id: r.quarantine_id, reason: r.quarantine_reason, resolved: r.resolved_at_hlc !== null, resolved_reason: r.resolved_reason, raw, origin: r.origin_device_id ?? raw?.device_id ?? null, seq: r.origin_seq ?? raw?.local_seq ?? null };
  });
}
export const activeQuarantine = (d: RealSidecar): QRow[] => quarantineRows(d).filter((r) => !r.resolved);
export const describeQ = (d: RealSidecar): string =>
  quarantineRows(d).map((r) => `${r.quarantine_id}:${r.reason}:${r.raw?.entity_id ?? "?"}/${r.raw?.field_path ?? "?"}#${r.seq}${r.resolved ? `=>${r.resolved_reason}` : " ACTIVE"}`).join(" | ");

export async function eventOf(d: RealSidecar, id: string): Promise<any | undefined> {
  return ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).find((e) => (e.id ?? e.event_id) === id);
}
/** update_event with the stored values plus a patch (like the dialog). */
export async function save(d: RealSidecar, id: string, patch: Partial<{ title: string; description: string; startMs: number; endMs: number; allDay: boolean }>): Promise<any> {
  const cur = await eventOf(d, id);
  if (!cur) throw new Error(`${d.name}: no event ${id}`);
  return d.rpc("update_event", { id, input: { title: cur.title, description: cur.description, startMs: cur.startMs, endMs: cur.endMs, allDay: cur.allDay, ...patch } });
}
export const rejects = async (p: Promise<unknown>): Promise<string> => { try { await p; return ""; } catch (e) { return e instanceof Error ? e.message : String(e); } };

// ---------------------------------------------------------------------------------------------
// sync

/** One session each way, outcome must be complete. */
export async function link(x: RealSidecar, y: RealSidecar): Promise<void> {
  for (const [a, b] of [[x, y], [y, x]] as const) {
    const r = await syncWith(a, b);
    expect(r.outcome.state, `${a.name} <- ${b.name}`).toBe("complete");
  }
}
export const LINK_ORDERS: Array<[number, number, number]> = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const sig = (ds: RealSidecar[]): string => JSON.stringify(ds.map((d) => [q(d, "SELECT COUNT(*) n FROM changes"), q(d, "SELECT COUNT(*) n FROM quarantine WHERE resolved_at_hlc IS NULL"), q(d, "SELECT COUNT(*) n FROM quarantine WHERE resolved_at_hlc IS NOT NULL"), openKeys(d)]));
/** Rounds over every pair until two consecutive rounds change nothing (at least `min`, at most `max` rounds). */
export async function settle(ds: RealSidecar[], min = 2, max = 6): Promise<number> {
  let last = sig(ds);
  for (let r = 1; r <= max; r++) {
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) await link(ds[i]!, ds[j]!);
    const now = sig(ds);
    if (r >= min && now === last) return r;
    last = now;
  }
  throw new Error(`no quiescence after ${max} rounds`);
}

// ---------------------------------------------------------------------------------------------
// scenarios

export interface Planted {
  A: RealSidecar; A2: RealSidecar; B: RealSidecar;
  x: string;       // the appointment id
  sid?: string;    // series id when repeating
  cId: string;     // change id of the long creating record
}
export interface PlantOpts { sepEdit?: boolean; longDateTitle?: boolean; longRule?: string; shortNotes?: boolean; repeat?: boolean; moved?: boolean; ruleEdit?: boolean; reminder?: boolean; unpairedB?: boolean; shortenedBeforeUpdate?: boolean }

/**
 * Two HOLDERS (A, A2: base build, paired, synced, both store the 6,000-character note C) and a fresh REFUSER B (new build,
 * paired with both, one session with A done: B refused C). All three are left STOPPED as masters (clones are started per test).
 * History per design 52i: C (create, long note), R0 (series create), O (25 Jan moved: title+time), R1 (rule edited, excludes 25 Jan).
 */
export async function plantHolders(rig: Rig, o: PlantOpts = {}): Promise<Planted> {
  const A = await rig.old("A");
  const A2 = await rig.old("A2");
  await pairDevices(A, A2);
  const ins = ev("Long note", o.shortNotes ? "n" : LONG, o.repeat ? { recurrenceRule: o.longRule ?? RULE0 } : {});
  const x = (await A.rpc("create_event", { input: ins })).id as string;
  let sid: string | undefined;
  if (o.reminder) await A.rpc("set_reminder", { event_id: x, minutes_before: 10, enabled: true });
  if (o.repeat) sid = (await A.rpc("list_series"))[0].seriesId as string;
  if (o.shortenedBeforeUpdate) await save(A, x, { description: "N".repeat(80) });
  if (o.repeat && o.moved) await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: o.longDateTitle ? "D".repeat(600) : "Moved", start_wall: "2027-01-25T10:30" } });
  if (o.repeat && o.ruleEdit) await A.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
  if (o.sepEdit) {
    const sep = sepIdOf(sid!, RID_1);
    await save(A, sep, { title: "Own edit" });
    await A.rpc("set_reminder", { event_id: sep, minutes_before: 15, enabled: true });
  }
  expect((await syncWith(A2, A)).outcome.state).toBe("complete");
  expect((await syncWith(A, A2)).outcome.state).toBe("complete");
  await rig.upgrade(A);
  await rig.upgrade(A2);
  const B = await rig.neu("B");
  if (!o.unpairedB) {
    await pairDevices(B, A);
    await pairDevices(B, A2);
    expect((await syncWith(B, A)).outcome.state).toBe("complete");
  }
  const cId = q<any>(A, "SELECT change_id FROM changes WHERE entity_id = ? AND entity_type = 'event' AND field_path = 'event' ORDER BY local_seq", x)[0]!.change_id as string;
  for (const d of [A, A2, B]) { await stopKeep(d); rig.masters.push(d); }
  const i = rig.live.findIndex((d) => d === A); void i;
  rig.live.splice(0); // the masters are owned by rig.masters now
  return { A, A2, B, x, sid, cId };
}

export const hasEv = (d: RealSidecar, id: string): boolean => q(d, "SELECT 1 FROM events WHERE event_id = ?", id).length === 1;
export const exists = (p: string): boolean => existsSync(p);

/** Everything a device holds that must be identical on every device after convergence (rows and open records). */
export const view = (d: RealSidecar) => stateOf(d);
export function expectSameView(ds: RealSidecar[], label: string): void {
  const first = view(ds[0]!);
  for (const d of ds.slice(1)) expect(view(d), `${label}: ${d.name} holds what ${ds[0]!.name} holds`).toEqual(first);
}
/** Compact, meaningful dump for failure messages. */
export const dump = (d: RealSidecar): string => JSON.stringify({ ev: view(d).events.map((e: any) => `${e.event_id.slice(0, 12)}:${e.title}:${(e.description ?? "").length}`), open: view(d).open, q: describeQ(d) });
