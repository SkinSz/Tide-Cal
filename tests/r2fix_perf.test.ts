// Review round 2, M4: the session-start retry of set-aside dependent edits must grow about linearly (DC-04 4.3 f2: re-run at
// the first session start; the base build and the review measured 1.2 / 4.3 / 16.5 s for 1,000 / 2,000 / 4,000 dependents,
// i.e. quadratic and synchronous before anything else runs). Both sizes run in ONE process, interleaved, minimum of three runs
// each, and only the RATIO is asserted (linear 2.0, quadratic 4.0, bound 3.0); no absolute time except a floor that makes the
// ratio meaningless. Guard: a set-aside row WITHOUT a usable origin still counts as the proof that a prerequisite was rejected.
// In-process (real SQLite, real engine); independent test author.
import { describe, expect, test } from "vitest";
import { guardProcess, makeDevice } from "./probes/sync_probe_helpers.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import { createSyncEngine, revalidateQuarantine } from "../src/sync/sync_engine.ts";
import { prerequisiteState } from "../src/persistence/database.ts";
import { runScripted } from "./session_helpers.ts";
import { testDeviceId } from "./helpers/batchb_ids.ts";
guardProcess();

const P = testDeviceId("r2fix-perf-producer");
const rec = (s: number) => ({ change_id: `${P}:${s}`, device_id: P, local_seq: s, entity_id: "evt-x", entity_type: "event", field_path: "title", operation: "set", payload: { value: s === 1 ? "t".repeat(501) : `x${s}` }, hlc_timestamp: s, causality_clock: { [P]: s }, schema_version: 1 });

/** One invalid record (number 1, title over 500) followed by n-1 edits of the same appointment: all set aside as dependents. */
async function measure(n: number): Promise<{ ms: number; rows: number }> {
  const V = makeDevice("V");
  const inbox: any[] = [{ v: 1, type: "HELLO", device_clock: { [P]: n }, servable_upto: { [P]: n } }];
  for (let s = 1; s <= n; s += 250) inbox.push({ v: 1, type: "CHANGES_BATCH", request_id: 1, changes: Array.from({ length: Math.min(250, n - s + 1) }, (_, i) => rec(s + i)) });
  await runScripted(createSyncEngine({ db: V.db as any, selfDeviceId: V.identity.deviceId, mutateEntity: makeEntityMutator() }), { async send() {}, receive: async () => inbox.shift() ?? null } as any);
  const rows = (V.db.prepare("SELECT count(*) c FROM quarantine").get() as any).c as number;
  const t1 = performance.now();
  revalidateQuarantine(V.db as any, makeEntityMutator());
  return { ms: performance.now() - t1, rows };
}

describe("M4 the session-start retry grows about linearly", () => {
  test("2,000 and 4,000 dependent edits: the retry of 4,000 costs less than 3 times the retry of 2,000", async () => {
    const best: Record<number, number> = { 2000: Infinity, 4000: Infinity };
    const rows: Record<number, number> = {};
    for (let round = 0; round < 3; round++) for (const n of [2000, 4000]) { const r = await measure(n); best[n] = Math.min(best[n]!, r.ms); rows[n] = r.rows; }
    console.log(`R2FIX M4 retry ms (min of 3): 2000 -> ${best[2000]!.toFixed(0)}, 4000 -> ${best[4000]!.toFixed(0)}, ratio ${(best[4000]! / best[2000]!).toFixed(2)}, rows ${JSON.stringify(rows)}`);
    expect(rows[2000], "setup: one set-aside row per number").toBeGreaterThanOrEqual(2000);
    expect(rows[4000]).toBeGreaterThanOrEqual(4000);
    // below 150 ms for 4,000 the ratio is noise; that is already far faster than the 16 s of the review, so it passes
    const ratio = best[4000]! / best[2000]!;
    expect(best[4000]! < 150 || ratio < 3, `ratio ${ratio.toFixed(2)} (2,000: ${best[2000]!.toFixed(0)} ms, 4,000: ${best[4000]!.toFixed(0)} ms): about 4 means quadratic`).toBe(true);
  }, 600_000);
});

describe("M4 guard: a set-aside row without a usable origin is still a proof of rejection", () => {
  const rawRow = (V: ReturnType<typeof makeDevice>, raw: object, origin: [string, number] | null) => {
    V.db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to) VALUES (?,?,?,?,?,?,?)")
      .run("invalid_change_record:field_too_long", 1, "", JSON.stringify(raw), origin?.[0] ?? null, origin?.[1] ?? null, origin?.[0] ?? "unattributed:legacy");
  };
  const dependent = (s: number) => ({ ...rec(s), local_seq: s, change_id: `${P}:${s}`, causality_clock: { [P]: s } }) as any;
  test("control: no set-aside row, no rejection", () => {
    const V = makeDevice("V");
    V.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 2)").run(P);
    expect(prerequisiteState(V.db as any, dependent(3)).rejectedPrerequisite).toBe(false);
  });
  test("a row with a WELL-FORMED device id but no usable number (a fraction) proves NO refused number of that device (lead decision r3)", () => {
    const V = makeDevice("V");
    V.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 2)").run(P);
    rawRow(V, { device_id: P, local_seq: 1.5, entity_id: "evt-x", entity_type: "event", field_path: "title" }, null);
    expect(prerequisiteState(V.db as any, dependent(3)).rejectedPrerequisite).toBe(false);
  });
  test("a row whose device id is NOT well-formed keeps today's check: it still proves a rejection for that id", () => {
    const V = makeDevice("V");
    const W = "legacy-device-7";
    V.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 2)").run(W);
    rawRow(V, { device_id: W, local_seq: 1.5, entity_id: "evt-x", entity_type: "event", field_path: "title" }, null);
    expect(prerequisiteState(V.db as any, { ...dependent(3), device_id: W, change_id: `${W}:3`, causality_clock: { [W]: 3 } }).rejectedPrerequisite).toBe(true);
  });
  test("a row with usable origin columns counts the same way", () => {
    const V = makeDevice("V");
    V.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 2)").run(P);
    rawRow(V, { ...rec(1) }, [P, 1]);
    expect(prerequisiteState(V.db as any, dependent(3)).rejectedPrerequisite).toBe(true);
  });
  test("a row of ANOTHER origin does not count", () => {
    const V = makeDevice("V");
    V.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 2)").run(P);
    const Q = testDeviceId("r2fix-other");
    rawRow(V, { ...rec(1), device_id: Q, change_id: `${Q}:1`, causality_clock: { [Q]: 1 } }, [Q, 1]);
    expect(prerequisiteState(V.db as any, dependent(3)).rejectedPrerequisite).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// r3 finding 2: hostile planted rows. A paired device fills the 1 MiB unattributed bucket with set-aside rows that name an INNOCENT
// well-formed device X, carry the number 0.5 (no usable number) and the change id of a change X really has. Such a row proves no
// refused number of X (DC-01 3.5 a: the id is well-formed, the number is not usable) and must not make the session-start retry of
// somebody else's dependents slow. Measured as a ratio of the same run WITHOUT planted rows (same process, interleaved, minimum of
// two), bound 3 (fixed code: about 1; the review measured 15.6 s against 1.2 s, about 13).
describe("M4 hostile variant: rows naming an innocent device with number 0.5", () => {
  const X = testDeviceId("r2fix-perf-innocent");
  const base = { entity_type: "event", operation: "set", schema_version: 1 };
  const xrec = { ...base, change_id: `${X}:1`, device_id: X, local_seq: 1, entity_id: "evt-ok", field_path: "event", payload: { value: { title: "ok", description: "", startMs: 1e12, endMs: 1e12 + 1, allDay: false } }, hlc_timestamp: 1, causality_clock: { [X]: 1 } };
  const drec = (s: number) => ({ ...base, change_id: `${P}:${s}`, device_id: P, local_seq: s, entity_id: "evt-x", field_path: "title", payload: { value: s === 1 ? "t".repeat(501) : `x${s}` }, hlc_timestamp: s, causality_clock: { [X]: 1, [P]: s } });
  async function measureHost(n: number, pad: number): Promise<{ ms: number; padRows: number }> {
    const V = makeDevice("V");
    const eng = () => createSyncEngine({ db: V.db as any, selfDeviceId: V.identity.deviceId, mutateEntity: makeEntityMutator(), peerDeviceId: P } as any);
    const run = async (recs: any[], clock: any) => {
      const ib: any[] = [{ v: 1, type: "HELLO", device_clock: clock, servable_upto: clock }];
      for (let i = 0; i < recs.length; i += 250) ib.push({ v: 1, type: "CHANGES_BATCH", request_id: 1, changes: recs.slice(i, i + 250) });
      await runScripted(eng(), { async send() {}, receive: async () => ib.shift() ?? null } as any).catch(() => undefined);
    };
    await run([xrec], { [X]: 1 });
    const ins = V.db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, charged_to) VALUES (?,?,?,?,?)");
    V.db.transaction(() => { for (let i = 0; i < pad; i++) ins.run("invalid_change_record:invalid local_seq", 1, P, JSON.stringify({ device_id: X, local_seq: 0.5, change_id: `${X}:1`, i }), `unattributed:${P}`); })();
    await run(Array.from({ length: n }, (_, i) => drec(i + 1)), { [X]: 1, [P]: n });
    const dep = (V.db.prepare("SELECT count(*) c FROM quarantine WHERE quarantine_reason LIKE 'depends%'").get() as any).c as number;
    expect(dep, "setup: the dependents were set aside").toBeGreaterThanOrEqual(n - 1);
    const t = performance.now();
    revalidateQuarantine(V.db as any, makeEntityMutator());
    return { ms: performance.now() - t, padRows: pad };
  }
  test("2,000 and 4,000 dependents with 4,100 planted rows cost less than 3 times the same run without them", async () => {
    const best = new Map<string, number>();
    const put = (k: string, v: number) => best.set(k, Math.min(best.get(k) ?? Infinity, v));
    for (let round = 0; round < 2; round++) for (const n of [2000, 4000]) for (const pad of [0, 4100]) put(`${n}/${pad}`, (await measureHost(n, pad)).ms);
    const r2 = best.get("2000/4100")! / best.get("2000/0")!, r4 = best.get("4000/4100")! / best.get("4000/0")!;
    console.log(`R2FIX M4 hostile ms: ${JSON.stringify(Object.fromEntries(best))} ratios 2000 ${r2.toFixed(2)} 4000 ${r4.toFixed(2)}`);
    const ok = (k: number) => best.get(`${k}/4100`)! < 150 || best.get(`${k}/4100`)! / best.get(`${k}/0`)! < 3;
    expect(ok(2000) && ok(4000), `hostile/plain ratio: 2,000 -> ${r2.toFixed(2)}, 4,000 -> ${r4.toFixed(2)} (about 13 is the review's finding)`).toBe(true);
  }, 900_000);
});
