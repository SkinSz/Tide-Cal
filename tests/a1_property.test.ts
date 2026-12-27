// Batch A1 test 29 (supporting): randomised schedules over three devices (A - B - C, B relays) with deletes,
// restores (resolutions toward an edit), separations, rule changes, reminder edits and date edits, in random
// session orders. After the devices have exchanged everything, EVERY device must hold
//   * the same calendar rows and the same open conflict records (convergence, R5), and
//   * exactly what a PURE FUNCTION of its own stored changes says (written here from the design, section 3 and
//     section 8, independent of the product code): the open set, existence of the appointment and the repeat,
//     the value of every entity that is not open, and the set of separated dates.
// The first schedules run in-process (>= 200 per DC-12 TR-7); a smaller sample is replayed over REAL devices.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { makeDispatcher, handleLine } from "../src/persistence/bridges/sidecar_server.ts";
import { makeDevice, pairDevices as pairInProcess, sessionOnce, guardProcess, type Device } from "./probes/sync_probe_helpers.ts";
import { buildSidecar, removeBuild, pairDevices as pairReal, type RealSidecar } from "./real_sidecar.ts";
import { setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, mkDevice, q, syncOnce } from "./helpers/stepb_real.ts";
import { RULE0, RULE_X, RULE_BIWEEKLY, RID_1, RID_2, START, HOUR } from "./helpers/a1_real.ts";

guardProcess();
setTz(TZ_REAL);

interface Rig {
  rpc(i: number, op: string, args?: Record<string, unknown>): Promise<any>;
  sql(i: number, sql: string, ...args: unknown[]): any[];
  sync(x: number, y: number): Promise<void>;
  deviceId(i: number): string;
}

// ---------------------------------------------------------------------------------------------
// pure oracle over a device's stored changes
type Ch = { change_id: string; device_id: string; local_seq: number; entity_id: string; entity_type: string; field_path: string; operation: string; payload: any; clock: Record<string, number> };
const loadChanges = (rig: Rig, i: number): Ch[] =>
  rig.sql(i, "SELECT change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload, causality_clock FROM changes").map((r) => ({
    ...r, payload: JSON.parse(r.payload), clock: JSON.parse(r.causality_clock),
  }));
/** y is a later change that has seen x. */
const covers = (y: Ch, x: Ch): boolean => y !== x && (y.clock[x.device_id] ?? 0) >= x.local_seq;
const concurrentWith = (a: Ch, b: Ch): boolean => a !== b && !covers(a, b) && !covers(b, a);

function valueOf(c: Ch, f: string): string {
  if (c.field_path === "*") return "DELETED";
  if (c.field_path === "event") {
    const v = c.payload.value;
    if (f === "title") return JSON.stringify(v.title);
    if (f === "description") return JSON.stringify(v.description);
    return JSON.stringify({ startMs: v.startMs, endMs: v.endMs, allDay: v.allDay });
  }
  if (c.operation === "member_remove") return "REMOVED";
  if (c.entity_type === "reminder") {
    const v = c.payload.value ?? {};
    return JSON.stringify({ m: v.minutes_before, e: v.enabled === 0 || v.enabled === false ? false : true, t: v.at_time ?? null });
  }
  return JSON.stringify(c.payload.value);
}

interface Oracle {
  open: string[];
  members: Map<string, { ids: string[]; values: string[] }>;
  eventExists: boolean;
  seriesExists: boolean;
  separated: string[];
  deleteInPlay: boolean;
}
function oracle(all: Ch[], evId: string, sid: string, me: string): Oracle {
  const kindOf = (id: string): "event" | "series" => (id === sid ? "series" : "event");
  const star = (id: string) => all.filter((c) => c.entity_id === id && c.field_path === "*" && c.operation === "remove");
  const sets = (id: string) => all.filter((c) => c.entity_id === id && c.field_path === "event" && c.operation === "set");
  const pairs = new Set<string>();
  for (const c of all) if (c.field_path !== "*" && c.field_path !== "event") pairs.add(`${c.entity_id}\u0000${c.field_path}`);
  if (sets(evId).length > 0) for (const f of ["title", "description", "schedule"]) pairs.add(`${evId}\u0000${f}`);
  const members = new Map<string, { ids: string[]; values: string[] }>();
  const open: string[] = [];
  for (const p of pairs) {
    const [id, f] = p.split("\u0000") as [string, string];
    const cand: Ch[] = all.filter((c) => c.entity_id === id && c.field_path === f);
    if (!(kindOf(id) === "series" && f.startsWith("overrides."))) cand.push(...star(id));
    if (kindOf(id) === "event" && ["title", "description", "schedule"].includes(f)) cand.push(...sets(id));
    const max = cand.filter((x) => !cand.some((y) => covers(y, x))).sort((a, b) => (a.change_id < b.change_id ? -1 : 1));
    const vals = max.map((c) => valueOf(c, f));
    const ids = max.map((c) => c.change_id).sort();
    members.set(p, { ids, values: vals });
    if (max.length >= 2 && new Set(vals).size >= 2) open.push(`${id}|${f}|${ids.join(",")}`);
  }
  const heldBy = (u: Ch): boolean => open.some((k) => k.split("|")[2]!.split(",").includes(u.change_id));
  const eventRemoves = star(evId).filter((r) => !sets(evId).some((s) => covers(s, r)) && !star(evId).some((x) => covers(x, r))); // a remove covered by a later remove is dominated
  const ruleChanges = all.filter((c) => c.entity_id === sid && c.field_path === "recurrence_rule");
  // design 3 / 7.3: a delete is HELD BACK on a device only when it ARRIVES there (row write for incoming changes);
  // the device that made the delete shows the appointment gone while the record is open.
  const eventExists = eventRemoves.every((u) => u.device_id !== me && (heldBy(u) || ruleChanges.some((g) => concurrentWith(g, u))));
  const seriesRemoves = star(sid).filter((r) => !ruleChanges.some((s) => s.operation === "set" && covers(s, r)) && !star(sid).some((x) => covers(x, r)));
  // 7.3: a device that holds the event delete back keeps event AND series (never a half-deleted series)
  const seriesExists = seriesRemoves.every((u) => u.device_id !== me && heldBy(u)) || (eventRemoves.length > 0 && eventExists);
  // a delete nobody has answered yet: devices may legitimately differ in existence (held back / the deleter shows it gone)
  const answered = (r: Ch, id: string): boolean => all.some((x) => x !== r && x.entity_id === id && x.field_path !== "*" && covers(x, r)) || sets(id).some((x) => covers(x, r));
  const deleteInPlay = star(evId).some((r) => !answered(r, evId)) || star(sid).some((r) => !answered(r, sid));
  // separated dates (design section 8.1): BIWEEKLY is the only rule that excludes RID_1; no rule excludes RID_2
  const excludes = (r: Ch, rid: string): boolean => rid === RID_1 && r.payload.value === RULE_BIWEEKLY;
  const separated: string[] = [];
  const sepOf = (rid: string): string => `evt-sep-${createHash("sha256").update(`tide-sep-v1|${sid}|${rid}`).digest("hex").slice(0, 32)}`;
  for (const rid of [RID_1, RID_2]) {
    const ov = all.filter((c) => c.entity_id === sid && c.field_path.startsWith(`overrides.${rid}.`));
    const content = ov.filter((c) => !c.field_path.endsWith(".cancelled"));
    const rs = ruleChanges.filter((r) => excludes(r, rid));
    const sepPair = ov.some((o) => rs.some((r) => !covers(o, r)));
    if (!sepPair || content.length === 0) continue;
    const anchor = [...rs].sort((a, b) => (a.change_id < b.change_id ? -1 : 1))[0]!;
    const removed = star(sid).some((d) => covers(d, anchor) && ov.every((o) => covers(d, o)));
    if (removed) continue;
    // design 8.4 / DC-12 R1: the date's title changes are candidates of the appointment's title, and `cancelled = true` is a
    // `*` remove candidate of the appointment (a field entity (sepId, title) is then in play). A cancel is superseded by a
    // later `cancelled = false` that saw it, or by any later candidate that saw it (section 3 dominance).
    const cancelField = ov.filter((c) => c.field_path.endsWith(".cancelled"));
    const cancels = cancelField.filter((c) => c.payload.value === true && !cancelField.some((y) => y.payload.value === false && covers(y, c)));
    const titles = ov.filter((c) => c.field_path.endsWith(".title"));
    const cand = [...titles, ...cancels];
    const mx = cand.filter((x) => !cand.some((y) => covers(y, x))).sort((a, b) => (a.change_id < b.change_id ? -1 : 1));
    const cancelMax = mx.filter((c) => cancels.includes(c));
    const sepId = sepOf(rid);
    if (cancelMax.length > 0 && cancelMax.length === mx.length) continue; // only cancels left: deleted everywhere
    const vals = mx.map((c) => (cancels.includes(c) ? "DELETED" : JSON.stringify(c.payload.value)));
    // two concurrent DATE titles are the series' own record (sid, overrides.<rid>.title); the appointment's (id, title) record
    // exists when a cancel (remove candidate) or a user edit of the appointment is among the maximal candidates (8.4)
    if (cancelMax.length > 0 && mx.length >= 2 && new Set(vals).size >= 2) {
      open.push(`${sepId}|title|${mx.map((c) => c.change_id).sort().join(",")}`);
      // spec 7.3 / section 3: the device that WROTE the unanswered cancel shows the appointment gone
      if (cancelMax.some((c) => c.device_id === me)) continue;
    }
    separated.push(sepId);
  }
  return { open, members, eventExists, seriesExists, separated: separated.sort(), deleteInPlay };
}

/** R5 / F1 = 1a: the OPEN records are identical on every device; the rows of an OPEN entity may differ (each device
 *  keeps its own value, the deleting device shows the appointment gone, design 3 and 7.3), so the rows of the appointment
 *  (event, its reminders) and of the series (series row, its dates) that has an open record are left out of the
 *  cross-device comparison; each device's own values there are checked against the oracle instead. Everything else
 *  (other appointments, separated dates, calendars) must be equal.*/
function snapshot(rig: Rig, i: number, evId: string, sid: string, deleteInPlay: boolean) {
  const open = openKeysOf(rig, i);
  const openEnts = new Set(open.map((k) => k.split("|")[0]!));
  const evOpen = deleteInPlay || open.some((k) => k.startsWith(`${evId}|`));
  const serOpen = evOpen || open.some((k) => k.startsWith(`${sid}|`)); // the series row follows its appointment's delete (7.3)
  return {
    events: rig.sql(i, "SELECT event_id, title, description, all_day, start_date, end_date, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms FROM events ORDER BY event_id").filter((r) => !(evOpen && r.event_id === evId) && !openEnts.has(r.event_id)),
    series: rig.sql(i, "SELECT series_id, base_event_id, recurrence_rule FROM series ORDER BY series_id").filter((r) => !(serOpen && r.series_id === sid)),
    overrides: rig.sql(i, "SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id FROM occurrence_overrides ORDER BY series_id, recurrence_id").filter((r) => !(serOpen && r.series_id === sid)),
    reminders: rig.sql(i, "SELECT member_id, entity_id, minutes_before, COALESCE(enabled,1) enabled, at_time FROM reminders ORDER BY member_id").filter((r) => !(evOpen && r.entity_id === evId) && !openEnts.has(r.entity_id)),
    open,
  };
}
function openKeysOf(rig: Rig, i: number): string[] {
  return rig
    .sql(i, "SELECT conflict_id, entity_id, field_path FROM conflicts WHERE status = 'unresolved'")
    .map((r) => `${r.entity_id}|${r.field_path}|${rig.sql(i, "SELECT change_id FROM conflict_participants WHERE conflict_id = ?", r.conflict_id).map((p) => p.change_id).sort().join(",")}`)
    .sort();
}

// ---------------------------------------------------------------------------------------------
function mulberry32(seed: number) {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function runSchedule(rig: Rig, seed: number): Promise<void> {
  const rand = mulberry32(seed);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const ev = await rig.rpc(0, "create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + HOUR, allDay: false, recurrenceRule: RULE0 } });
  const evId = ev.id as string;
  await rig.rpc(0, "set_reminder", { event_id: evId, minutes_before: 10, enabled: true });
  const settle = async (): Promise<void> => { for (let r = 0; r < 3; r++) for (const [x, y] of [[0, 1], [1, 2], [2, 1], [1, 0]] as Array<[number, number]>) await rig.sync(x, y); };
  await settle();
  const sid = (await rig.rpc(2, "list_series"))[0].seriesId as string;
  const log: string[] = [];
  const hasEv = (i: number): boolean => rig.sql(i, "SELECT 1 FROM events WHERE event_id = ?", evId).length > 0;
  const hasSer = (i: number): boolean => rig.sql(i, "SELECT 1 FROM series WHERE series_id = ?", sid).length > 0;
  const n = 6 + Math.floor(rand() * 9);
  for (let k = 0; k < n; k++) {
    const i = Math.floor(rand() * 3);
    const kind = pick(["title", "title", "rem", "rule", "rule", "occ", "occ", "del", "resolve", "resolve", "sync", "sync", "sync"]);
    log.push(`${k}:${kind}@${i}`);
    try {
      if (kind === "title" && hasEv(i)) {
        const cur = ((await rig.rpc(i, "list_events", { from_ms: null, to_ms: null })) as any[]).find((e) => (e.id ?? e.event_id) === evId);
        if (cur) await rig.rpc(i, "update_event", { id: evId, input: { title: pick(["T1", "T2", "T3"]), description: pick(["", "d1"]), startMs: cur.startMs, endMs: cur.endMs, allDay: cur.allDay } });
      } else if (kind === "rem" && hasEv(i)) {
        await rig.rpc(i, "set_reminder", { event_id: evId, minutes_before: pick([10, 15, 30]), enabled: true });
      } else if (kind === "rule" && hasSer(i)) {
        await rig.rpc(i, "update_series_rule", { series_id: sid, rule: pick([RULE0, RULE_X, RULE_BIWEEKLY]) });
      } else if (kind === "occ" && hasSer(i)) {
        const patch = pick([{ title: "O1" }, { title: "O2" }, { cancelled: true }, { cancelled: false }]);
        await rig.rpc(i, "update_occurrence", { series_id: sid, recurrence_id: pick([RID_1, RID_2]), patch });
      } else if (kind === "del" && hasEv(i)) {
        await rig.rpc(i, "delete_event", { id: evId });
      } else if (kind === "resolve") {
        const list = (await rig.rpc(i, "list_conflicts", {})).conflicts as any[];
        if (list.length > 0) {
          const c = pick(list);
          const det = await rig.rpc(i, "conflict_detail", { conflict_id: c.conflict_id });
          const others = (det.candidates as any[]).filter((x) => x.change_id !== det.local_change_id);
          const option = det.local_change_id && (others.length === 0 || rand() < 0.7) ? { kind: "keep_mine" } : others.length > 0 ? { kind: "keep_theirs", change_id: pick(others).change_id } : null;
          if (option !== null) await rig.rpc(i, "resolve_conflict", { conflict_id: c.conflict_id, option });
        }
      } else if (kind === "sync") {
        const [x, y] = pick([[0, 1], [1, 0], [1, 2], [2, 1]] as Array<[number, number]>);
        await rig.sync(x, y);
      }
    } catch (e) {
      // a refused restore ("Decide the other differences first") and a missing row are legitimate outcomes
      if (!/Decide the other differences first|not found|no_local_participant|already|unknown conflict/i.test(String((e as Error).message))) {
        throw new Error(`seed ${seed} op ${k}:${kind}@${i} failed unexpectedly: ${(e as Error).message}\nschedule ${log.join(" ")}`);
      }
    }
  }
  await settle();
  await settle();
  const ctx = `seed ${seed}; schedule ${log.join(" ")}`;
  const inPlay = oracle(loadChanges(rig, 0), evId, sid, rig.deviceId(0)).deleteInPlay;
  const s0 = snapshot(rig, 0, evId, sid, inPlay);
  expect(snapshot(rig, 1, evId, sid, inPlay), `B equals A (records identical; rows of open entities excluded). ${ctx}`).toEqual(s0);
  expect(snapshot(rig, 2, evId, sid, inPlay), `C equals A (records identical; rows of open entities excluded). ${ctx}`).toEqual(s0);
  for (const i of [0, 1, 2]) {
    const all = loadChanges(rig, i);
    const me = rig.deviceId(i);
    const o = oracle(all, evId, sid, me);
    const name = ["A", "B", "C"][i]!;
    expect(openKeysOf(rig, i), `${name}: open records equal the pure function of its changes. ${ctx}`).toEqual([...o.open].sort());
    expect(hasEv(i), `${name}: the appointment exists exactly when the stored changes say so. ${ctx}`).toBe(o.eventExists);
    expect(hasSer(i), `${name}: the repeat exists exactly when the stored changes say so. ${ctx}`).toBe(o.seriesExists);
    const sep = rig.sql(i, "SELECT event_id FROM events WHERE event_id LIKE 'evt-sep-%' ORDER BY event_id").map((r) => r.event_id);
    expect(sep, `${name}: separated dates equal the pure function. ${ctx}`).toEqual(o.separated);
    // values of entities that are not open
    const isOpen = (key: string): boolean => o.open.some((k) => k.startsWith(`${key.replace("\u0000", "|")}|`));
    // non-open: the value of the maximal change(s); OPEN (F1 = 1a): this device's OWN participant's value, if it has one
    // (a device with no participant of its own, e.g. the relay, keeps whatever it held: not asserted)
    const one = (key: string): string | null => {
      const m = o.members.get(key);
      if (!m || m.ids.length === 0 || m.values.includes("DELETED")) return null;
      if (!isOpen(key)) return m.values[0]!;
      const own = m.ids.map((id, k) => ({ id, v: m.values[k]! })).filter((x) => all.find((c) => c.change_id === x.id)!.device_id === me);
      return own.length === 1 ? own[0]!.v : null;
    };
    if (o.eventExists) {
      const t = one(`${evId}\u0000title`);
      if (t !== null) expect(JSON.stringify(rig.sql(i, "SELECT title FROM events WHERE event_id = ?", evId)[0]?.title), `${name}: title. ${ctx}`).toBe(t);
      const d = one(`${evId}\u0000description`);
      if (d !== null) expect(JSON.stringify(rig.sql(i, "SELECT description FROM events WHERE event_id = ?", evId)[0]?.description), `${name}: description. ${ctx}`).toBe(d);
      for (const [key] of o.members) {
        const f = key.split("\u0000")[1]!;
        if (key.split("\u0000")[0] !== evId || !f.startsWith("reminders.")) continue;
        const v = one(key);
        if (v === null) continue;
        const row = rig.sql(i, "SELECT minutes_before FROM reminders WHERE member_id = ?", f.slice("reminders.".length))[0];
        if (v === "REMOVED") expect(row, `${name}: removed reminder is gone. ${ctx}`).toBeUndefined();
        else expect(row?.minutes_before, `${name}: reminder. ${ctx}`).toBe(JSON.parse(v).m);
      }
    }
    if (o.seriesExists) {
      const r = one(`${sid}\u0000recurrence_rule`);
      if (r !== null) expect(JSON.stringify(rig.sql(i, "SELECT recurrence_rule r FROM series WHERE series_id = ?", sid)[0]?.r), `${name}: repeat rule. ${ctx}`).toBe(r);
    }
  }
}

// ---------------------------------------------------------------------------------------------
describe("[A1-29] property: random schedules over three devices converge to the pure function of the stored changes", () => {
  const devs: Device[] = [];
  afterEach(() => {
    for (const d of devs.splice(0)) {
      try { d.db.close(); } catch { /* closed */ }
      try { rmSync(d.dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
  async function inProcessRig(tag: string): Promise<Rig> {
    const ds = [makeDevice(`${tag}a`), makeDevice(`${tag}b`), makeDevice(`${tag}c`)];
    devs.push(...ds);
    await pairInProcess(ds[0]!, ds[1]!);
    await pairInProcess(ds[1]!, ds[2]!);
    const disp = ds.map((d) => makeDispatcher(d.core));
    return {
      async rpc(i, op, args = {}) {
        const r = JSON.parse(await handleLine(disp[i]!, JSON.stringify({ id: 1, op, args }))) as { ok: boolean; result?: unknown; error?: string };
        if (!r.ok) throw new Error(r.error ?? "error");
        return r.result;
      },
      sql: (i, sql, ...args) => ds[i]!.db.prepare(sql).all(...args) as any[],
      sync: async (x, y) => { await sessionOnce(ds[x]!, ds[y]!); },
      deviceId: (i) => ds[i]!.identity.deviceId,
    };
  }

  test("[A1-29] 220 random schedules in-process (deletes, restores, separations, rule changes, reminder and date edits)", async () => {
    for (let seed = 1; seed <= 220; seed++) {
      await runSchedule(await inProcessRig(`p${seed}`), seed);
      for (const d of devs.splice(0)) {
        try { d.db.close(); } catch { /* closed */ }
        try { rmSync(d.dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  }, 1_800_000);

  describe("replayed over REAL devices (real Noise TCP)", () => {
    let bundle = "";
    const live: RealSidecar[] = [];
    beforeAll(() => { bundle = buildSidecar("a1p"); }, 240_000);
    afterAll(() => { removeBuild("a1p"); });
    afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
    test.each([3, 7, 11, 19, 23, 31])("[A1-29] schedule %i on three real devices converges to the pure function", async (seed) => {
      const ds = ["a", "b", "c"].map((n) => mkDevice(`prop${n}`, bundle, live));
      for (const d of ds) await d.ready();
      await pairReal(ds[0]!, ds[1]!);
      await pairReal(ds[1]!, ds[2]!);
      const rig: Rig = {
        rpc: (i, op, args = {}) => ds[i]!.rpc(op, args),
        sql: (i, sql, ...args) => q(ds[i]!, sql, ...args),
        sync: async (x, y) => { await syncOnce(ds[x]!, ds[y]!); },
        deviceId: (i) => ds[i]!.deviceId,
      };
      await runSchedule(rig, seed);
    }, 900_000);
  });
});
