// Batch B, the runaway ("haywire") quarantine (design B 2.2.8, section 5, tests 55-63). REAL instances over real Noise TCP.
// A stopped origin's database is PLANTED with a stream no honest instance would make; real devices pull it; where the
// ARRIVAL ORDER must be forced (buffering through pending_changes) or a record replaced by a stub, a SCRIPTED trusted peer
// delivers the same stream from memory (each test says so). SCALE: the harness override TIDE_LIMIT_HAYWIRE_COUNT = 1,000
// (instead of 100,000) with the real 24 hour window; counts and hlc spreads keep the ratios of the design. The full
// 100,000-count variants of 55 and 56 (d) run when BATCHB_FULL=1 (about 120,000 planted rows; slow).
// Independent oracle: oracleTrip() in helpers/batchb_real.ts is the rule written from DC-08 Appendix F.6, not the builder's.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { RealSidecar, pairDevices, syncWith } from "./real_sidecar.ts";
import {
  Scripted, buildDebugBundle, count, countOrigin, dial, evRec, fakeId, hlcMap, loadRecs, logText, markOf, maxSeq, mkDev, openDb, oracleTrip, plantChanges,
  plantStream, q, readyAll, refusals, removeDebugBundle, restartWith, rounds, runScripted, serveRecs, shortOf, startAgain, stopKeep, storedBytes,
  trustScripted, waitUntil, lastSyncOf, type Rec,
} from "./helpers/batchb_real.ts";

const TAG = "batchbhw";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle(TAG); }, 240_000);
afterAll(() => { removeDebugBundle(TAG); });
afterEach(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const C = 1000;
const W = 86_400_000;
const FULL = process.env.BATCHB_FULL === "1";
const dev = (n: string, limits: Record<string, number> = { HAYWIRE_COUNT: C }): RealSidecar => mkDev(n, bundle, all, limits);
const T = 900_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const YEAR = 365 * DAY;
const NOW = Date.now();

/** A real device that holds a planted stream of a (fake) origin X: it serves it like a relay. */
async function holder(name: string, X: string, n: number, hlcOf: (i: number) => number): Promise<RealSidecar> {
  const h = dev(`${name}-h`);
  await h.ready();
  await stopKeep(h);
  const recs: Rec[] = [];
  for (let i = 1; i <= n; i++) recs.push(evRec(X, i, hlcOf(i)));
  plantChanges(h, recs);
  await startAgain(h);
  return h;
}
const lines = (d: RealSidecar, re: RegExp): string[] => d.stderr.filter((l) => re.test(l));
const aboveTrip = (d: RealSidecar, X: string, trip: number): number =>
  count(d, "changes", "device_id = ? AND local_seq > ?", X, trip) + count(d, "pending_changes", "device_id = ? AND local_seq > ?", X, trip) +
  count(d, "quarantine", "origin_device_id = ? AND origin_seq > ?", X, trip);

describe("B55: the trip point", () => {
  test("B55 (scaled 1,000) an origin with 1,200 changes in one hour: B stores numbers 1..s (s = the oracle's number), the haywire mark has trip_seq = s, s+1 is the first refused, nothing more for A, the line shows with Start fresh, reason runaway never held; C through B and D in a shuffled batch pattern end with the same trip_seq", async () => {
    const a = dev("hw-a");
    await a.ready();
    await stopKeep(a);
    const base = Math.max(...q<any>(a, "SELECT hlc_timestamp h FROM changes").map((r) => r.h)) + 1000;
    plantStream(a, a.deviceId, 1200 - maxSeq(a, a.deviceId), (i) => base + i * 3000);
    await startAgain(a);
    const recs = loadRecs(a, a.deviceId);
    expect(recs.length).toBe(1200);
    const hl = hlcMap(recs);
    const s = oracleTrip((n) => hl.get(n), 1200, C, W)!;
    expect(s, "oracle: the trip number is C + 1").toBe(C + 1);

    const b = dev("hw-b"), c = dev("hw-c"), d = dev("hw-d");
    await readyAll([b, c, d]);
    await pairDevices(a, b); await pairDevices(b, c);
    const r = await dial(b, a);
    expect(r.ok, r.error).toBe(true);
    expect(countOrigin(b, a.deviceId), "B stores numbers 1..s including s").toBe(s);
    const mark = markOf(b, a.deviceId);
    expect(mark, "the haywire mark").toMatchObject({ kind: "haywire", trip_seq: s });
    expect(aboveTrip(b, a.deviceId, s), "nothing above the trip is stored, buffered or set aside").toBe(0);
    expect(r.result.outcome, JSON.stringify(r.result.outcome)).toMatchObject({ state: "incomplete", reason: "runaway" });
    expect(String(r.result.outcome.message)).toMatch(/far more changes than a person could/);
    expect(String(r.result.outcome.message)).toMatch(/Start fresh/);
    expect(r.result.outcome.reason, "never held").not.toBe("held");
    const again = await dial(b, a);
    expect(again.result.session.requestsSent, "A is not requested again").toBe(0);

    await dial(c, b);
    expect(markOf(c, a.deviceId)?.trip_seq, "C through B trips at the same number").toBe(s);

    // D gets the same stream from a scripted trusted relay in SHUFFLED batches (forces buffering through pending_changes)
    const p = new Scripted();
    await trustScripted(d, [p]);
    const rs = await runScripted(d, p, { announce: { [a.deviceId]: 1200 }, serve: serveRecs({ [a.deviceId]: recs }), perBatch: 40, shuffleBatches: true, maxMs: 300_000 });
    expect(rs.error).toBeUndefined();
    expect(markOf(d, a.deviceId)?.trip_seq, "out-of-order arrival gives the same trip number").toBe(s);
    expect(countOrigin(d, a.deviceId)).toBe(s);
    expect(aboveTrip(d, a.deviceId, s)).toBe(0);
  }, T);

  test.skipIf(!FULL)("B55 FULL SCALE (BATCHB_FULL=1): 120,000 changes over one hour, default limits: the trip number is 100,001", async () => {
    const X = fakeId("full55");
    const h = dev("hwf-h", {});
    await h.ready();
    await stopKeep(h);
    const base = NOW - DAY;
    const batch = 20_000;
    for (let o = 0; o < 120_000; o += batch) plantChanges(h, Array.from({ length: batch }, (_, k) => evRec(X, o + k + 1, base + (o + k) * 30)));
    await startAgain(h);
    const b = dev("hwf-b", {});
    await b.ready();
    await pairDevices(h, b);
    await dial(b, h);
    expect(markOf(b, X)).toMatchObject({ kind: "haywire", trip_seq: 100_001 });
    expect(countOrigin(b, X)).toBe(100_001);
  }, 3_600_000);
});

describe("B56: legitimate bursts do not trip", () => {
  test("B56 (a) a real 3,001-event import with series (about 6,000 changes in seconds), synced to B and relayed to C: no mark anywhere (default limits)", async () => {
    const a = mkDev("bu-a", bundle, all, {}), b = mkDev("bu-b", bundle, all, {}), c = mkDev("bu-c", bundle, all, {});
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(b, c);
    await a.rpc("import_ics", { ics_text: icsOf(3001, "A") }, 600_000);
    await rounds([[b, a], [c, b]], 2);
    expect(countOrigin(c, a.deviceId)).toBe(maxSeq(a, a.deviceId));
    for (const x of [a, b, c]) expect(refusals(x), x.name).toEqual([]);
  }, T);

  test("B56 (b) import, delete everything, re-import the same file on one day (about 18,000 changes) with the limit scaled so that this is 48 percent of it: no mark on any device; the day's count and its percentage are reported", async () => {
    const limit = 37_500;
    const a = mkDev("bu2-a", bundle, all, {}), b = mkDev("bu2-b", bundle, all, { HAYWIRE_COUNT: limit }), c = mkDev("bu2-c", bundle, all, { HAYWIRE_COUNT: limit });
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(b, c);
    const ics = icsOf(3001, "R");
    await a.rpc("import_ics", { ics_text: ics }, 600_000);
    const ids = (await a.rpc("list_events", { from_ms: null, to_ms: null })).map((e: any) => e.id as string);
    for (const id of ids) await a.rpc("delete_event", { id });
    // CHANGED (DC-23 A.2.3): a calendar file whose appointments were deleted in Tide is no longer imported again (the same
    // UIDs are skipped as "deleted earlier"). The second import therefore uses fresh UIDs ("R2"), so it still writes the
    // ~18,000-change burst this test is about.
    await a.rpc("import_ics", { ics_text: icsOf(3001, "R2") }, 600_000);
    const day = maxSeq(a, a.deviceId);
    console.log(`[B56b] changes of the day: ${day} = ${((100 * day) / limit).toFixed(0)} percent of the scaled limit ${limit} (design: about 48,016 of 100,000 with 5 alarms; this build's import writes no alarm changes, so the real figure is lower)`);
    await rounds([[b, a], [c, b]], 3);
    expect(countOrigin(c, a.deviceId), "everything arrived").toBe(day);
    for (const x of [a, b, c]) expect(refusals(x), x.name).toEqual([]);
  }, 1_800_000);

  test("B56 (c) the boundary (scaled): C-1 and C changes in one hour: no mark; C+1: mark at C+1", async () => {
    const x1 = fakeId("edge1"), x2 = fakeId("edge2"), x3 = fakeId("edge3");
    const h1 = await holder("e1", x1, C - 1, (i) => NOW - DAY + i * 3000);
    const h2 = await holder("e2", x2, C, (i) => NOW - DAY + i * 3000);
    const h3 = await holder("e3", x3, C + 1, (i) => NOW - DAY + i * 3000);
    const r = dev("edge-r");
    await r.ready();
    for (const h of [h1, h2, h3]) { await pairDevices(h, r); await dial(r, h); }
    expect(markOf(r, x1), "C-1 changes").toBeUndefined();
    expect(markOf(r, x2), "C changes: not more than C").toBeUndefined();
    expect(markOf(r, x3)).toMatchObject({ kind: "haywire", trip_seq: C + 1 });
    expect(countOrigin(r, x1)).toBe(C - 1);
    expect(countOrigin(r, x2)).toBe(C);
  }, T);

  test("B56 (d) 1,300 changes spread over ten years of hlc, pulled by a fresh device in one first full sync: no mark, everything stored", async () => {
    const X = fakeId("decade");
    const step = Math.floor((10 * YEAR) / 1300);
    const h = await holder("dec", X, 1300, (i) => NOW - 10 * YEAR + i * step);
    const r = dev("dec-r");
    await r.ready();
    await pairDevices(h, r);
    const res = await dial(r, h);
    expect(res.result.outcome.state).toBe("complete");
    expect(markOf(r, X), "a first full sync of a long history is not a runaway").toBeUndefined();
    expect(countOrigin(r, X)).toBe(1300);
  }, T);

  test.skipIf(!FULL)("B56 (d) FULL SCALE (BATCHB_FULL=1): 130,000 changes over ten years, default limits, one first sync: no mark (the allowance is the only bound; reported)", async () => {
    const X = fakeId("decadefull");
    const h = dev("decf-h", {});
    await h.ready();
    await stopKeep(h);
    const step = Math.floor((10 * YEAR) / 130_000);
    const batch = 20_000;
    for (let o = 0; o < 130_000; o += batch) plantChanges(h, Array.from({ length: Math.min(batch, 130_000 - o) }, (_, k) => evRec(X, o + k + 1, NOW - 10 * YEAR + (o + k) * step)));
    await startAgain(h);
    const r = dev("decf-r", {});
    await r.ready();
    await pairDevices(h, r);
    await dial(r, h);
    const mk = markOf(r, X);
    console.log(`[B56d full] mark after a 130,000-change first sync: ${JSON.stringify(mk)}; stored ${countOrigin(r, X)}; counted ${storedBytes(r).get(X)}`);
    expect(mk?.kind, "no haywire mark (a budget mark would be reported against the allowance rule)").not.toBe("haywire");
  }, 3_600_000);
});

function icsOf(n: number, uid: string): string {
  const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Batch B burst//EN"];
  for (let i = 0; i < n; i++) {
    const m = String(1 + (i % 12)).padStart(2, "0"), dd = String(1 + (i % 28)).padStart(2, "0"), h = String(8 + (i % 10)).padStart(2, "0"), h2 = String(9 + (i % 10)).padStart(2, "0");
    out.push("BEGIN:VEVENT", `UID:${uid}${i}@burst`, "DTSTAMP:20271101T000000Z", `DTSTART:2028${m}${dd}T${h}0000Z`, `DTEND:2028${m}${dd}T${h2}0000Z`, `SUMMARY:Burst ${i}`, "RRULE:FREQ=WEEKLY;COUNT=10", "END:VEVENT");
  }
  out.push("END:VCALENDAR", "");
  return out.join("\r\n");
}

/** A (planted, runaway) paired with B only, C paired with B only; B has tripped on A. */
async function tripped(tag: string) {
  const a = dev(`${tag}-a`);
  await a.ready();
  await stopKeep(a);
  const base = Math.max(...q<any>(a, "SELECT hlc_timestamp h FROM changes").map((r) => r.h)) + 1000;
  plantStream(a, a.deviceId, 1200 - maxSeq(a, a.deviceId), (i) => base + i * 3000);
  await startAgain(a);
  const b = dev(`${tag}-b`), c = dev(`${tag}-c`);
  await readyAll([b, c]);
  await pairDevices(a, b); await pairDevices(b, c);
  await dial(b, a);
  await dial(c, b);
  expect(markOf(b, a.deviceId)?.kind, "setup: B tripped").toBe("haywire");
  return { a, b, c, s: C + 1 };
}

describe("B57-B59: sticky, relay never penalised, recovery", () => {
  test("B57 sticky: after the trip B restarts, rows are removed (a sweep), A is unpaired, Start fresh, paired again as a new identity: the mark on the OLD identity stays, nothing new is stored for it", async () => {
    const { a, b, s } = await tripped("st");
    await restartWith(b, { HAYWIRE_COUNT: C });
    expect(markOf(b, a.deviceId), "survives a restart").toMatchObject({ kind: "haywire", trip_seq: s });
    await stopKeep(b);
    const db = openDb(b, false);
    db.prepare("DELETE FROM changes WHERE device_id = ? AND local_seq > 100").run(a.deviceId); // what a sweep does
    db.close();
    await startAgain(b);
    expect(markOf(b, a.deviceId), "a sweep does not clear a haywire mark").toMatchObject({ kind: "haywire" });
    const old = a.deviceId;
    await b.rpc("unpair_device", { device_id: old, confirm: true });
    // DC-27 4.13 / P10: the same identity is refused on re-pair ("This device was unpaired earlier. To pair it again, start it fresh first."); the recovery is Start fresh of A (owner Q3), as in B59.
    await a.rpc("start_fresh", { confirmed: true }, 120_000);
    await a.exited;
    await startAgain(a);
    expect(a.deviceId).not.toBe(old);
    await pairDevices(a, b);
    const before = countOrigin(b, old);
    const r = await dial(b, a);
    expect(markOf(b, old), "unpair, Start fresh and re-pair do not clear the mark on the OLD identity").toMatchObject({ kind: "haywire", trip_seq: s });
    expect(countOrigin(b, old), "nothing new is stored for the old identity").toBe(before);
    expect(markOf(b, a.deviceId), "the new identity carries no mark").toBeUndefined();
    expect(r.result.outcome.state, "the new identity syncs normally").toBe("complete");
  }, T);

  test("B58 a relay is never penalised: B and C mark A at the same trip number (C at B's frozen frontier at the lowest); B and C are NOT marked as origins; B's own changes keep flowing; C's line with B is complete", async () => {
    const { a, b, c, s } = await tripped("rl");
    expect(markOf(c, a.deviceId)?.trip_seq, "C trips at the same number (or at B's frozen frontier)").toBeLessThanOrEqual(s);
    for (const x of [b, c]) {
      expect(refusals(x).filter((r) => r.origin === b.deviceId || r.origin === c.deviceId), `${x.name} is not marked as an origin`).toEqual([]);
    }
    await b.rpc("create_event", { input: { title: "B keeps writing", description: "", startMs: NOW, endMs: NOW + HOUR, allDay: false } });
    const r = await dial(c, b);
    expect(r.result.outcome, "B's line to C is complete, not runaway").toMatchObject({ state: "complete" });
    expect(countOrigin(c, b.deviceId)).toBe(maxSeq(b, b.deviceId));
  }, T);

  test("B59 recovery (reset option 1): A does Start fresh (new identity), is paired again with B: A' syncs normally and gets everything back; B and C keep the mark on the OLD identity; nothing deleted; A''s allowance starts at zero", async () => {
    const { a, b, c, s } = await tripped("rc");
    const old = a.deviceId;
    const heldB = countOrigin(b, old), heldC = countOrigin(c, old);
    await a.rpc("start_fresh", { confirmed: true }, 120_000);
    await a.exited;
    await startAgain(a);
    expect(a.deviceId).not.toBe(old);
    await b.rpc("unpair_device", { device_id: old, confirm: true }).catch(() => undefined);
    await pairDevices(a, b);
    expect(storedBytes(b).get(a.deviceId) ?? 0, "A''s allowance starts at zero").toBe(0);
    await b.rpc("create_event", { input: { title: "for the fresh device", description: "", startMs: NOW, endMs: NOW + HOUR, allDay: false } });
    const r = await dial(a, b);
    expect(r.ok, r.error).toBe(true);
    expect(r.result.outcome.state, "A' syncs normally").toBe("complete");
    expect(countOrigin(a, b.deviceId), "A' got B's changes back").toBe(maxSeq(b, b.deviceId));
    await a.rpc("create_event", { input: { title: "new identity writes", description: "", startMs: NOW, endMs: NOW + HOUR, allDay: false } });
    await rounds([[b, a], [c, b]], 2);
    expect(countOrigin(b, a.deviceId), "the new identity's change reaches B").toBe(maxSeq(a, a.deviceId));
    expect(countOrigin(b, old), "nothing of the old identity was deleted on B").toBe(heldB);
    expect(countOrigin(c, old), "nor on C").toBe(heldC);
    expect(markOf(b, old)).toMatchObject({ kind: "haywire", trip_seq: s });
    expect(markOf(c, old)?.kind).toBe("haywire");
    expect(markOf(b, a.deviceId), "no mark on the new identity").toBeUndefined();
  }, T);
});

describe("B60-B63: determinism, backward clock, audit, forged identity", () => {
  test("B60 determinism: D1 (synced earlier to number 700, then the rest) and D2 (fresh) hold the same set and the same trip_seq; with a stub at the lookup position the trip differs by at most 16 (reported)", async () => {
    const X = fakeId("det");
    const hl = (i: number): number => NOW - DAY + i * 3000;
    const h = dev("det-h");
    await h.ready();
    await stopKeep(h);
    plantChanges(h, Array.from({ length: 700 }, (_, k) => evRec(X, k + 1, hl(k + 1))));
    await startAgain(h);
    const d1 = dev("det-d1"), d2 = dev("det-d2"), e = dev("det-e");
    await readyAll([d1, d2, e]);
    await pairDevices(h, d1); await pairDevices(h, d2);
    await dial(d1, h);
    expect(countOrigin(d1, X), "setup: D1 holds 700").toBe(700);
    await stopKeep(h);
    plantChanges(h, Array.from({ length: 500 }, (_, k) => evRec(X, 701 + k, hl(701 + k))));
    await startAgain(h);
    await dial(d1, h);
    await dial(d2, h);
    const recs = loadRecs(h, X);
    const s = oracleTrip((n) => hlcMap(recs).get(n), recs.length, C, W)!;
    expect(s).toBe(C + 1);
    expect(markOf(d1, X)?.trip_seq).toBe(s);
    expect(markOf(d2, X)?.trip_seq).toBe(s);
    expect(countOrigin(d1, X)).toBe(countOrigin(d2, X));
    expect(JSON.stringify(q(d1, "SELECT change_id FROM changes WHERE device_id = ? ORDER BY local_seq", X))).toBe(JSON.stringify(q(d2, "SELECT change_id FROM changes WHERE device_id = ? ORDER BY local_seq", X)));
    // (b) a stub at the lookup position (number 1): delivered by a scripted trusted relay
    const p = new Scripted();
    await trustScripted(e, [p]);
    const stub = { tide_stub: "too_large", size: 200_000, change_id: `${X}:1`, device_id: X, local_seq: 1 };
    const rs = await runScripted(e, p, { announce: { [X]: recs.length }, serve: serveRecs({ [X]: recs }, (r) => (r.local_seq === 1 ? stub : r)), perBatch: 50, maxMs: 300_000 });
    expect(rs.error).toBeUndefined();
    const t = markOf(e, X)?.trip_seq;
    console.log(`[B60] trip number with every lookup record present: ${s}; with a stub at number 1: ${t}; difference ${t == null ? "no trip" : t - s}`);
    expect(t, "a missing lookup record shifts the trip, never removes it").toBeDefined();
    expect(t! - s).toBeGreaterThanOrEqual(0);
    expect(t! - s, "by at most 16").toBeLessThanOrEqual(16);
  }, T);

  const backwardCases: Array<{ name: string; n: number; hlc: (i: number) => number; trip: number | null }> = (() => {
    const T1 = NOW - 30 * DAY;
    return [
      { name: "a 40-year backward jump in the middle, then a return 30 days later", n: 1300, trip: null,
        hlc: (i) => (i <= 600 ? T1 + i * 6000 : i <= 1200 ? T1 - 40 * YEAR + i * 6000 : NOW + i * 6000) },
      { name: "the same stream without the jump, compressed into one hour", n: 1300, trip: C + 1, hlc: (i) => T1 + i * 2700 },
      { name: "the jump falls exactly between number s-C and s: negative spans are skipped, later positive ones judged", n: 1300, trip: 1101,
        hlc: (i) => (i <= 1000 ? T1 + i * 3000 : i <= 1100 ? T1 - 40 * YEAR + i * 3000 : T1 + i * 3000) },
    ];
  })();
  for (const [k, cs] of backwardCases.entries()) {
    test(`B62.${k + 1} backward clock jump: ${cs.name}`, async () => {
      const X = fakeId(`back${k}`);
      const h = await holder(`bk${k}`, X, cs.n, cs.hlc);
      const recs = loadRecs(h, X);
      const oracle = oracleTrip((n) => hlcMap(recs).get(n), cs.n, C, W);
      expect(oracle, "oracle").toBe(cs.trip);
      const r = dev(`bk${k}-r`);
      await r.ready();
      await pairDevices(h, r);
      const res = await dial(r, h);
      expect(res.ok, res.error).toBe(true);
      if (cs.trip === null) {
        expect(markOf(r, X), "NO mark: a backward clock jump is never a runaway").toBeUndefined();
        expect(countOrigin(r, X), "all numbers are stored").toBe(cs.n);
        expect(res.result.outcome.state).toBe("complete");
      } else {
        expect(markOf(r, X)).toMatchObject({ kind: "haywire", trip_seq: cs.trip });
      }
      if (k !== 1) expect(lines(r, /runaway check skipped: clock went backwards/).length, "the skip is logged").toBeGreaterThan(0);
    }, T);
  }

  test("B63 start-up audit of the runaway rule: 'would not trip' for a clean ten-year history, 'would trip at number N' for a one-hour burst, the number of backward spans; marks nothing, changes no row, short ids only", async () => {
    const clean = fakeId("auclean"), burst = fakeId("auburst"), back = fakeId("auback");
    const T1 = NOW - 30 * DAY;
    const t = dev("au");
    await t.ready();
    await stopKeep(t);
    plantChanges(t, Array.from({ length: 1825 }, (_, k) => evRec(clean, k + 1, NOW - 10 * YEAR + k * Math.floor((10 * YEAR) / 1825))));
    plantChanges(t, Array.from({ length: 1200 }, (_, k) => evRec(burst, k + 1, NOW - DAY + k * 3000)));
    plantChanges(t, Array.from({ length: 1300 }, (_, k) => evRec(back, k + 1, ((i) => (i <= 600 ? T1 + i * 6000 : i <= 1200 ? T1 - 40 * YEAR + i * 6000 : NOW + i * 6000))(k + 1))));
    const rowsBefore = q<any>(t, "SELECT COUNT(*) n FROM changes")[0].n;
    t.stderr.length = 0;
    await startAgain(t);
    await waitUntil(() => lines(t, /audit/).length >= 3, 30_000, "the audit lines");
    const audit = lines(t, /audit/).join("\n");
    expect(audit).toMatch(new RegExp(`audit: runaway would not trip \\(origin ${shortOf(clean)}\\)`));
    expect(audit).toMatch(new RegExp(`audit: runaway would trip at number ${C + 1} \\(origin ${shortOf(burst)}\\)`));
    expect(audit).toMatch(new RegExp(`audit: backward clock spans [1-9]\\d* \\(origin ${shortOf(back)}\\)`));
    expect(audit, "short ids only").not.toMatch(/d-[0-9a-f]{64}/);
    expect(refusals(t), "marks nothing").toEqual([]);
    expect(q<any>(t, "SELECT COUNT(*) n FROM changes")[0].n, "changes no row").toBe(rowsBefore);
  }, T);

  test("B61 forged name in an honest device's name (limitation characterisation): a scripted paired peer relays 1,001 forged records 'from' real device R within one hour: the receiver marks R haywire; R still syncs with a device that did not receive the forgery", async () => {
    const r = dev("fg-r"), rcv = dev("fg-rcv"), z = dev("fg-z");
    await readyAll([r, rcv, z]);
    await pairDevices(r, rcv); await pairDevices(r, z);
    for (let i = 0; i < 2; i++) await r.rpc("create_event", { input: { title: `r${i}`, description: "", startMs: NOW, endMs: NOW + HOUR, allDay: false } });
    await dial(rcv, r);
    const m = maxSeq(r, r.deviceId);
    expect(countOrigin(rcv, r.deviceId), "setup: the receiver holds R's real numbers").toBe(m);
    const top = Math.max(...q<any>(r, "SELECT hlc_timestamp h FROM changes WHERE device_id = ?", r.deviceId).map((x) => x.h));
    const forged = Array.from({ length: C + 1 }, (_, i) => evRec(r.deviceId, m + 1 + i, top + 1000 + i * 3000, { tag: "forged" }));
    const p = new Scripted();
    await trustScripted(rcv, [p]);
    const res = await runScripted(rcv, p, { announce: { [r.deviceId]: m + C + 1 }, serve: serveRecs({ [r.deviceId]: forged }), perBatch: 100, maxMs: 300_000 });
    expect(res.error).toBeUndefined();
    expect(markOf(rcv, r.deviceId), "documented consequence: R is marked on the receiver").toMatchObject({ kind: "haywire" });
    const rz = await dial(z, r);
    expect(rz.result.outcome.state, "R still syncs with a device that did not receive the forgery").toBe("complete");
    expect(markOf(z, r.deviceId)).toBeUndefined();
    expect(countOrigin(z, r.deviceId)).toBe(m);
  }, T);
});
