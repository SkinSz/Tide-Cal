// Batch B, TD-069 and storage bounds (design B section 5, tests 14-23, 26-31, 51, 52). REAL instances (debug-seams bundle,
// real Noise TCP, real SQLite). Records no real instance can produce are PLANTED by SQL into a STOPPED origin's database
// (the makeClaim pattern), so that a real instance serves them; where a stream must be crafted on the wire a SCRIPTED
// trusted peer is used and the test says so. Independent test author; RED until built.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { cpSync } from "node:fs";
import { RealSidecar, buildOldSidecar, pairDevices, syncWith } from "./real_sidecar.ts";
import {
  KiB, MiB, Scripted, buildDebugBundle, count, countOrigin, dial, evRec, expectCountersExact, fakeId, hasTable, logText, markOf, maxSeq, memLog, mkDev,
  plantChanges, plantStream, q, readyAll, refusals, removeDebugBundle, restartWith, rounds, rssBytes, runScripted, sampleRss, serveStreams, sleep,
  startAgain, stopKeep, storedBytes, trustScripted, waitUntil, openDb, lastSyncOf, memLines, type Rec,
} from "./helpers/batchb_real.ts";
import { refRecordBytes } from "./helpers/batchb_ref.ts";
import { shapeQuarantineRows } from "../frontend/sync_errors.ts";
import { makeTrio, seedPlain, settleLine, editEvent, listConflicts, openKeys } from "./helpers/a1_real.ts";

const TAG = "batchblim";
let bundle = "";
const all: RealSidecar[] = [];
const cleanup: Array<() => void> = [];
beforeAll(() => { bundle = buildDebugBundle(TAG); }, 240_000);
afterAll(() => { removeDebugBundle(TAG); });
afterEach(async () => {
  for (const c of cleanup.splice(0)) { try { c(); } catch { /* best effort */ } }
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});
const dev = (n: string, limits = {}, env: NodeJS.ProcessEnv = {}): RealSidecar => mkDev(n, bundle, all, limits, env);
const T = 600_000;
const T0 = Date.UTC(2028, 4, 1, 9);
const ev = (title: string, description = "", extra: Record<string, unknown> = {}) => ({ title, description, startMs: T0, endMs: T0 + 3_600_000, allDay: false, ...extra });
const snap = (d: RealSidecar) => JSON.stringify({
  changes: q(d, "SELECT change_id FROM changes ORDER BY change_id").length,
  clock: q(d, "SELECT * FROM device_clock ORDER BY peer_device_id"),
  applied: q(d, "SELECT * FROM applied_upto ORDER BY producer_device_id"),
  events: q(d, "SELECT COUNT(*) n FROM events"),
});
const rejects = async (p: Promise<unknown>): Promise<string> => { try { await p; return ""; } catch (e) { return e instanceof Error ? e.message : String(e); } };
/** A (real) with `n` own events, stopped; planted records follow its own numbers. */
async function originWith(name: string, n: number): Promise<{ a: RealSidecar; next: number }> {
  const a = dev(name);
  await a.ready();
  for (let i = 0; i < n; i++) await a.rpc("create_event", { input: ev(`o${i}`) });
  const next = maxSeq(a, a.deviceId) + 1;
  await stopKeep(a);
  return { a, next };
}

describe("B14-B16: limits on THIS device (local refusal)", () => {
  test("B14 each field: the exact sentence, no change row, device_clock and applied_upto unchanged, the number is not consumed", async () => {
    const d = dev("loc");
    await d.ready();
    await d.rpc("create_event", { input: ev("first") });
    const before = snap(d);
    const seq0 = maxSeq(d, d.deviceId);
    const cases: Array<[string, () => Promise<unknown>, RegExp]> = [
      ["title 501", () => d.rpc("create_event", { input: ev("t".repeat(501)) }), /The title is too long: 501 characters, the most is 500\./],
      ["notes 5,001", () => d.rpc("create_event", { input: ev("n", "x".repeat(5001)) }),
        /The notes are too long: 5,001 characters, the most Tide can keep and share is 5,000\. Shorten them and save again\. Nothing was saved\./],
      ["calendar name 201", () => d.rpc("debug_set_calendar", { title: "c".repeat(201) }), /The calendar name is too long: 201 characters, the most is 200\./],
      ["rule 1,001", () => d.rpc("create_event", { input: ev("r", "", { recurrenceRule: "FREQ=WEEKLY;COUNT=5;BYDAY=" + "MO,".repeat(330) + "MO" }) }), /The repeat pattern is too long to keep and share\./],
    ];
    for (const [name, call, re] of cases) {
      const msg = await rejects(call());
      expect(msg, name).toMatch(re);
      expect(snap(d), `${name}: nothing written`).toBe(before);
    }
    expect(maxSeq(d, d.deviceId), "the numbers were not consumed").toBe(seq0);
    await d.rpc("create_event", { input: ev("after") });
    expect(maxSeq(d, d.deviceId), "the next save takes the next number").toBeGreaterThan(seq0);
    expect(logText(d)).not.toMatch(/rpc.*undefined/);
  }, T);

  test("B14 a whole-event change over the (harness) record limit: 'This change is too big to keep and share. Shorten the text and save again.'", async () => {
    const d = dev("big", { RECORD_BYTES: 2000 });
    await d.ready();
    const before = snap(d);
    const msg = await rejects(d.rpc("create_event", { input: ev("small limit", "y".repeat(3000)) }));
    expect(msg).toMatch(/This change is too big to keep and share\. Shorten the text and save again\./);
    expect(snap(d)).toBe(before);
  }, T);

  test("B14 a change the user did not type (resolving a conflict) that would write stored over-limit text: the second sentence, nothing written", async () => {
    // A and B edit the same title while apart; A's stored edit was written before the limits (planted: title of 600 units).
    const a = dev("rs-a"), b = dev("rs-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    const e = (await a.rpc("create_event", { input: ev("Original") })).id as string;
    await rounds([[a, b]], 2);
    const upd = (d: RealSidecar, t: string) => d.rpc("update_event", { id: e, input: ev(t) });
    await upd(a, "A edit");
    await upd(b, "B edit");
    await stopKeep(a);
    const db = openDb(a, false);
    const row = db.prepare("SELECT change_id, payload FROM changes WHERE device_id = ? ORDER BY local_seq DESC LIMIT 1").get(a.deviceId) as { change_id: string; payload: string };
    const p = JSON.parse(row.payload);
    if (typeof p.value === "string") p.value = "L".repeat(600); else p.value.title = "L".repeat(600);
    db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(JSON.stringify(p), row.change_id);
    db.close();
    await startAgain(a);
    await rounds([[a, b]], 2);
    const cs = await listConflicts(a);
    expect(cs.length, "setup: an open conflict on A").toBeGreaterThan(0);
    const before = snap(a);
    const msg = await rejects(a.rpc("resolve_conflict", { conflict_id: cs[0]!.conflict_id, option: { kind: "keep_mine" } }));
    expect(msg).toMatch(/Tide could not finish this: the title of ".*" is longer than the limit \(600 characters, the most is 500\)\. Shorten the .* first, then try again\./);
    expect(snap(a), "nothing written").toBe(before);
  }, T);

  test("B15 exact limits are accepted: title 500 and notes 5,000 of control characters with 100 clock keys: about 44 KB, saves, round-trips to a second device", async () => {
    const a = dev("ex-a"), b = dev("ex-b");
    await readyAll([a, b]);
    await pairDevices(a, b);
    await stopKeep(a);
    const dbh = openDb(a, false);
    const ins = dbh.prepare("INSERT OR IGNORE INTO device_clock (peer_device_id, max_seq) VALUES (?, 7)");
    dbh.transaction(() => { for (let i = 0; i < 99; i++) ins.run(fakeId(`k${i}`)); })();
    dbh.close();
    await startAgain(a);
    const worst = ev("\u0001".repeat(500), "\u0001".repeat(5000));
    const created = await a.rpc("create_event", { input: worst });
    const row = q<any>(a, "SELECT * FROM changes WHERE entity_id = ? AND field_path = 'event'", created.id)[0];
    const rec = { ...row, payload: JSON.parse(row.payload), causality_clock: JSON.parse(row.causality_clock) };
    const bytes = refRecordBytes(rec);
    console.log(`[B15] worst-case own record with ${Object.keys(rec.causality_clock).length} clock keys: ${bytes} bytes`);
    expect(Object.keys(rec.causality_clock).length).toBeGreaterThanOrEqual(100);
    expect(bytes).toBeGreaterThan(40_000);
    expect(bytes).toBeLessThan(131_072);
    const r = await syncWith(b, a);
    expect(r.outcome.state).toBe("complete");
    expect(q<any>(b, "SELECT length(description) n, length(title) t FROM events WHERE event_id = ?", created.id)[0]).toEqual({ n: 5000, t: 500 });
    expect(count(b, "quarantine")).toBe(0);
  }, T);

  test("B16 import: three events, one with a 6,000-character description: two created, one failed with the sentence", async () => {
    const d = dev("imp");
    await d.ready();
    const vevent = (uid: string, desc: string) => ["BEGIN:VEVENT", `UID:${uid}@x`, "DTSTAMP:20280101T000000Z", "DTSTART:20280301T090000Z", "DTEND:20280301T100000Z", `SUMMARY:${uid}`, `DESCRIPTION:${desc}`, "END:VEVENT"];
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//T//EN", ...vevent("ok1", "short"), ...vevent("long", "d".repeat(6000)), ...vevent("ok2", "short"), "END:VCALENDAR", ""].join("\r\n");
    const r = await d.rpc("import_ics", { ics_text: ics });
    expect(r.report.created.length).toBe(2);
    expect(r.report.failed.length).toBe(1);
    expect(r.report.failed[0].reason).toMatch(/The notes are too long: 6,000 characters, the most Tide can keep and share is 5,000\./);
  }, T);
});

describe("B17-B20: limits on what ARRIVES", () => {
  test("B17 a planted 200 KB record as number 5 of A, numbers 6-10 normal: B stores a STUB with origin columns, applies the rest, completes, one invalid on the ladder, growth under 4 KB", async () => {
    const { a, next } = await originWith("st-a", 4);
    plantChanges(a, [
      evRec(a.deviceId, next, 1_900_000_000_000, { description: "z".repeat(200_000) }),
      ...Array.from({ length: 5 }, (_, i) => evRec(a.deviceId, next + 1 + i, 1_900_000_000_001 + i)),
    ]);
    await startAgain(a);
    const b = dev("st-b");
    await b.ready();
    await pairDevices(a, b);
    const r = await syncWith(b, a);
    expect(r.outcome.state, JSON.stringify(r.outcome)).toBe("complete");
    expect(countOrigin(b, a.deviceId), "numbers before and after the bad one are applied").toBe(next - 1 + 5);
    const qrows = q<any>(b, "SELECT * FROM quarantine WHERE origin_device_id = ? AND origin_seq = ?", a.deviceId, next);
    expect(qrows.length, "one stub row with origin columns").toBe(1);
    const stub = JSON.parse(qrows[0].raw_record);
    expect(stub.tide_stub).toBe("too_large");
    expect(stub.size).toBeGreaterThan(200_000);
    expect(qrows[0].raw_record.length, "the stub is small").toBeLessThan(1000);
    expect(String(qrows[0].quarantine_reason)).toMatch(/record_too_large/);
    const v = await lastSyncOf(b, a.deviceId);
    expect(v.window_invalid, "one invalid record on the ladder").toBe(1);
    expect(storedBytes(b).get(a.deviceId) ?? 0, "growth stays small: the stub only").toBeGreaterThan(0);
    expect(q<any>(b, "SELECT SUM(length(raw_record)) n FROM quarantine")[0].n).toBeLessThan(4 * KiB);
  }, T);

  test("B18 a planted 7.5 MB record (fragmented): receiver peak RSS growth below 64 MiB after a warm-up sync, no accumulation over nineteen more sessions with the same oversized record; only a stub is stored", async () => {
    const { a, next } = await originWith("mb-a", 2);
    await startAgain(a);
    const b = dev("mb-b");
    await b.ready();
    await pairDevices(a, b);
    await syncWith(b, a, { timeoutMs: 120_000 }); // warm-up sync (ruling 4): the baseline is taken after it
    const pid = b.proc.pid!;
    const base = rssBytes(pid);
    const big = (n: number) => [evRec(a.deviceId, n, 1_900_000_000_000 + n, { description: "q".repeat(7_500_000) }), evRec(a.deviceId, n + 1, 1_900_000_000_001 + n)];
    const peaks: number[] = [];
    let first = 0, after = 0;
    for (let k = 0; k < 20; k++) {
      await stopKeep(a);
      plantChanges(a, big(next + 2 * k));
      await startAgain(a);
      const s = sampleRss(pid, 50);
      const r = await syncWith(b, a, { timeoutMs: 120_000 });
      await sleep(1500);
      peaks.push(s.stop());
      after = rssBytes(pid);
      expect(r.outcome.state).toBe("complete");
      if (k === 0) { first = peaks[0]!; memLog("B18 8 MiB record", base, first, after); }
      else console.log(`[B18] session ${k + 1}: peak ${(peaks[k]! / MiB).toFixed(0)} MiB (first peak ${(first / MiB).toFixed(0)} MiB)`);
    }
    expect(first - base, "peak growth of the first oversized record").toBeLessThan(64 * MiB);
    // No accumulation (ruling 4, revised r8). MEASURED over 3 x 24 sessions (batchb-author-r8-probe-*.log): the JS heap after a forced GC is flat at 11.5 MiB
    // (no retained record) while RSS peak and settled RSS wander between 119 and 158 MiB with no trend (allocator arena reuse and trimming); the 6-session
    // plateau comparison therefore flaked (r8: 146/151/156/161/172/172). A short window cannot separate a 7.5 MiB-per-session leak from +-20 MiB of wander
    // (a simulated 7.5 MiB leak over 10 sessions gave a difference of only 12-20 MiB), so: 20 sessions, and the lowest of the late three (18-20) must not
    // sit above the highest of the early three (2-4) by more than 32 MiB. No-leak difference: -17..+6 MiB on the 3 probe traces, -20..+20 MiB on 5 runs of this test; a simulated leak of 5 / 7.5 MiB per
    // session gives >= 54 / 89 MiB; a REAL temporary leak in the product (whole reassembled record kept per session; 3 MiB per session) made this test fail
    // with a difference of 104 and 55 MiB (r8 report). Not caught: a leak under about 4 MiB per session, well under one oversized record.
    const early = Math.max(peaks[1]!, peaks[2]!, peaks[3]!), late = Math.min(peaks[17]!, peaks[18]!, peaks[19]!);
    console.log(`[B18] early plateau (max of sessions 2-4) ${(early / MiB).toFixed(0)} MiB; late (min of sessions 18-20) ${(late / MiB).toFixed(0)} MiB; peaks ${peaks.map((x) => (x / MiB).toFixed(0)).join("/")}`);
    expect(late, "no accumulation: late sessions do not sit above the early plateau").toBeLessThanOrEqual(early + 32 * MiB);
    const rows = q<any>(b, "SELECT length(raw_record) n FROM quarantine WHERE origin_device_id = ?", a.deviceId);
    expect(rows.length).toBe(20);
    for (const r of rows) expect(r.n, "stub only").toBeLessThan(1000);
  }, T);

  test("B19 a field over its limit inside the byte limit (6,000-character notes, planted): the ORIGINAL is stored in quarantine, nothing applied, later changes apply", async () => {
    const { a, next } = await originWith("fl-a", 3);
    plantChanges(a, [evRec(a.deviceId, next, 1_900_000_000_000, { description: "n".repeat(6000) }), evRec(a.deviceId, next + 1, 1_900_000_000_001), evRec(a.deviceId, next + 2, 1_900_000_000_002)]);
    await startAgain(a);
    const b = dev("fl-b");
    await b.ready();
    await pairDevices(a, b);
    const r = await syncWith(b, a);
    expect(r.outcome.state).toBe("complete");
    const rows = q<any>(b, "SELECT * FROM quarantine WHERE origin_device_id = ? AND origin_seq = ?", a.deviceId, next);
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0].raw_record).payload.value.description.length, "the original, not a stub").toBe(6000);
    expect(rows[0].quarantine_reason).toMatch(/field_too_long/);
    expect(count(b, "changes", "device_id = ? AND local_seq = ?", a.deviceId, next)).toBe(0);
    expect(count(b, "changes", "device_id = ? AND local_seq > ?", a.deviceId, next)).toBe(2);
    const list = (await b.rpc("list_quarantine")).rows;
    const view = shapeQuarantineRows(list).find((v) => v.seq === next);
    expect(view?.reason_human).toMatch(/Nothing from it was applied/);
  }, T);

  test("B20 (scripted trusted peer) records without a usable id: charged to the peer's bucket, which stops at 1 MiB; the peer's real origin budget is untouched and its real changes apply", async () => {
    const t = dev("un-t");
    await t.ready();
    const p = new Scripted();
    await trustScripted(t, [p]);
    const X = fakeId("junkorigin");
    const junk: any[] = [{ change_id: "x", entity_id: "e", pad: "j".repeat(200_000) }]; // over-limit, without device_id
    for (let i = 0; i < 10_000; i++) junk.push({ change_id: `junk${i}`, device_id: `d-bad${i}`, local_seq: i + 1, entity_id: "e", pad: "j".repeat(250) });
    const own = (s: number): Rec => evRec(p.id, s, 1_900_000_000_000 + s);
    const r = await runScripted(t, p, {
      announce: { [X]: junk.length, [p.id]: 5 },
      serve: (ranges) => ranges.map((range) => ({ range, records: range.device_id === X ? junk.slice(range.lo - 1, range.hi) : Array.from({ length: range.hi - range.lo + 1 }, (_, i) => own(range.lo + i)) })),
      perBatch: 200, maxMs: 90_000,
    });
    expect(r.error).toBeUndefined();
    const bucket = storedBytes(t).get(`unattributed:${p.id}`);
    expect(bucket, "the peer's bucket exists").toBeGreaterThan(0);
    expect(bucket!, "stops at 1 MiB (plus at most one record per session)").toBeLessThanOrEqual(1 * MiB + 300 * KiB);
    expect(count(t, "quarantine", "charged_to = ?", `unattributed:${p.id}`), "later junk was dropped, not stored").toBeLessThan(5000);
    expect(countOrigin(t, p.id), "the peer's real origin applies").toBe(5);
    expect(storedBytes(t).get(p.id) ?? 0, "its origin budget holds only its five records").toBeLessThan(5 * 2000);
    expect(markOf(t, p.id), "no mark for the real origin").toBeUndefined();
    expect(expectCountersExact(t)).toEqual([]);
  }, T);
});

describe("B21-B23, B28: storage allowance, global ceiling, marks", () => {
  async function xyTarget(allowance: number) {
    const t = dev("al-t", { ORIGIN_BYTES: allowance }), x = dev("al-x"), y = dev("al-y");
    await readyAll([t, x, y]);
    await pairDevices(t, x); await pairDevices(t, y);
    for (let i = 0; i < 1200; i++) await x.rpc("create_event", { input: ev(`x${i}`, "d".repeat(40)) });
    for (let i = 0; i < 30; i++) await y.rpc("create_event", { input: ev(`y${i}`) });
    return { t, x, y };
  }
  test("B21 per-origin allowance (harness 200 KB): X stored up to it then nothing more; sticky budget mark; Y still applies; INCOMPLETE storage_limit naming Start fresh; later sessions send zero requests for X", async () => {
    const { t, x, y } = await xyTarget(200_000);
    const pid = t.proc.pid!;
    const base = rssBytes(pid);
    const s = sampleRss(pid, 100);
    const rx = await dial(t, x);
    const ry = await dial(t, y);
    expect(ry.result.outcome.state, "Y is complete").toBe("complete");
    expect(countOrigin(t, y.deviceId)).toBeGreaterThanOrEqual(30);
    const stored = storedBytes(t).get(x.deviceId)!;
    expect(stored, "X's counted bytes stop at the allowance (+ one record)").toBeLessThanOrEqual(200_000 + 3000);
    expect(stored).toBeGreaterThan(150_000);
    expect(rx.result.outcome, JSON.stringify(rx.result.outcome)).toMatchObject({ state: "incomplete", reason: "storage_limit" });
    expect(String(rx.result.outcome.message)).toMatch(/Start fresh/);
    expect(String(rx.result.outcome.message)).not.toMatch(/Waiting on a change/);
    expect(markOf(t, x.deviceId)?.kind).toBe("budget");
    expect(count(t, "pending_changes", "device_id = ?", x.deviceId), "no pending rows for X").toBe(0);
    expect(count(t, "skipped_seqs", "producer_device_id = ?", x.deviceId), "no skip rows for X").toBe(0);
    expect(count(t, "quarantine", "origin_device_id = ?", x.deviceId), "no set-aside rows for X").toBe(0);
    const again = await dial(t, x);
    expect(again.result.session.requestsSent, "X is not requested again").toBe(0);
    await x.rpc("create_event", { input: ev("late") });
    const late = await dial(t, x);
    expect(late.result.session.requestsSent).toBe(0);
    expect(count(t, "pending_changes", "device_id = ?", x.deviceId), "a later small record of X is not stored as a pending row").toBe(0);
    memLog("B21 allowance", base, s.stop(), rssBytes(pid));
    expect(expectCountersExact(t)).toEqual([]);
  }, T);

  test("B22/B23 a budget mark clears at the next session start once the counter is at most 90 percent (after a sweep-like removal); requests resume; counters stay exact", async () => {
    const { t, x } = await xyTarget(200_000);
    await dial(t, x);
    expect(markOf(t, x.deviceId)?.kind).toBe("budget");
    await stopKeep(t);
    const db = openDb(t, false);
    db.prepare("DELETE FROM changes WHERE device_id = ? AND local_seq > 100", ).run(x.deviceId); // what a sweep does: removed rows lower the count by trigger
    // start-up is an automatic session (DC-13 section 3.1) and would clear the mark before it is read below:
    // t restarts knowing no peer address, so the dial below is the first session after the restart.
    db.prepare("UPDATE peers SET last_endpoint_host = NULL, last_endpoint_port = NULL, last_endpoint_seen = NULL").run();
    db.close();
    await startAgain(t);
    expect(expectCountersExact(t)).toEqual([]);
    expect(storedBytes(t).get(x.deviceId)!).toBeLessThanOrEqual(0.9 * 200_000);
    const before = markOf(t, x.deviceId)!;
    const storedBefore = storedBytes(t).get(x.deviceId)!;
    const r = await dial(t, x);
    // X still holds far more than the allowance, so after the mark cleared at session start the same session may
    // legitimately trip it again (design 2.2.5: the mark is per allowance, not per session). Proof of clearing =
    // requests resumed and more was stored, and any mark now present is a NEW trip (later since_ms).
    const after = markOf(t, x.deviceId);
    if (after) expect(after.since_ms, "a mark present now is a fresh trip, not the old one").toBeGreaterThan(before.since_ms);
    expect(r.result.session.requestsSent, "requests for X resume").toBeGreaterThan(0);
    expect(storedBytes(t).get(x.deviceId)!, "more of X was stored after the clear").toBeGreaterThan(storedBefore);
    expect(storedBytes(t).get(x.deviceId)!, "still bounded by the allowance (+ one record)").toBeLessThanOrEqual(200_000 + 3000);
  }, T);

  test("B28 global ceiling (harness global 2 MB, per origin 1 MB): ten invented origins of ~400 KB each (scripted relay): the total stops at the ceiling, the *global mark is set, EVERY foreign origin leaves the pull target, own origin unaffected, the overall line shows", async () => {
    const t = dev("gl-t", { GLOBAL_BYTES: 2 * MiB, ORIGIN_BYTES: 1 * MiB }), real = dev("gl-r");
    await readyAll([t, real]);
    await pairDevices(t, real);
    for (let i = 0; i < 60; i++) await real.rpc("create_event", { input: ev(`r${i}`) });
    const p = new Scripted();
    await trustScripted(t, [p]);
    const origins = Array.from({ length: 10 }, (_, i) => fakeId(`ceil${i}`));
    const per = 800; // ~520 counted bytes each: about 400 KB per origin
    const r = await runScripted(t, p, {
      announce: Object.fromEntries(origins.map((o) => [o, per])),
      serve: serveStreams((o, s) => (s <= per ? evRec(o, s, 1_900_000_000_000 + s) : undefined)), perBatch: 100, maxMs: 90_000,
    });
    expect(r.error).toBeUndefined();
    const total = storedBytes(t).get("*all")! - (storedBytes(t).get(t.deviceId) ?? 0);
    expect(total, "foreign total stops at the ceiling (+ one record per session)").toBeLessThanOrEqual(2 * MiB + 3000);
    expect(refusals(t).find((x) => x.origin === "*global"), "the *global mark").toBeDefined();
    const res = await dial(t, real);
    expect(res.result.outcome, JSON.stringify(res.result.outcome)).toMatchObject({ state: "incomplete", reason: "storage_limit" });
    expect(String(res.result.outcome.message)).toMatch(/This device holds the most data it accepts from other devices/);
    expect(res.result.session.requestsSent, "zero requests for any foreign origin").toBe(0);
    expect(countOrigin(t, real.deviceId), "nothing of the real origin was stored").toBe(0);
    await t.rpc("create_event", { input: ev("mine") });
    expect(countOrigin(t, t.deviceId), "own origin unaffected").toBeGreaterThan(1);
    expect(expectCountersExact(t)).toEqual([]);
  }, T);
});

describe("B24 and B26: relay chain under a flood, counter exactness", () => {
  test("B24 chain A-B-C: A floods B past B's allowance; C receives A only up to B's frozen frontier; independent allowances; honest lines; 20 sessions without a loop", async () => {
    const a = dev("ch-a"), b = dev("ch-b", { ORIGIN_BYTES: 200_000 }), c = dev("ch-c", { ORIGIN_BYTES: 5 * MiB });
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(b, c);
    for (let i = 0; i < 1200; i++) await a.rpc("create_event", { input: ev(`a${i}`, "d".repeat(40)) });
    const out: any[] = [];
    for (let i = 0; i < 20; i++) { out.push(await dial(b, a)); out.push(await dial(c, b)); }
    const storedB = countOrigin(b, a.deviceId), storedC = countOrigin(c, a.deviceId);
    console.log(`[B24] A made ${maxSeq(a, a.deviceId)}; B holds ${storedB}; C holds ${storedC}`);
    expect(storedB).toBeLessThan(maxSeq(a, a.deviceId));
    expect(storedC, "C receives A only up to B's frozen frontier").toBeLessThanOrEqual(storedB);
    expect(storedC).toBeGreaterThan(100);
    const lastBA = out[out.length - 2].result;
    expect(lastBA.session.requestsSent, "no loop: B sends no request for A once refused").toBe(0);
    expect(lastBA.outcome).toMatchObject({ state: "incomplete", reason: "storage_limit" });
    expect(markOf(c, a.deviceId), "C has no mark for A: its allowance is independent").toBeUndefined();
    expect(out[out.length - 1].result.outcome.state, "C's line with B is honest and complete").toBe("complete");
  }, T);

  test("B26 counter exactness: after a mix (apply, buffer and drain, quarantine, set-aside, retry, delete, restart, unpair) every producer_bytes row and *all equal a recount", async () => {
    const t = dev("cx-t"), a = dev("cx-a");
    await readyAll([t, a]);
    await pairDevices(t, a);
    for (let i = 0; i < 40; i++) await a.rpc("create_event", { input: ev(`a${i}`, "w".repeat(i)) });
    await dial(t, a);
    expect(expectCountersExact(t), "after apply").toEqual([]);
    const p = new Scripted();
    await trustScripted(t, [p]);
    const X = fakeId("mix");
    await runScripted(t, p, { announce: { [X]: 300 }, serve: serveStreams((o, s) => (s <= 300 ? evRec(o, s, 1_900_000_000_000 + s) : undefined)), perBatch: 7, shuffleBatches: true });
    expect(countOrigin(t, X), "buffered and drained through pending_changes").toBe(300);
    expect(expectCountersExact(t), "after buffer and drain").toEqual([]);
    const Y = fakeId("mixbad");
    const bad = (s: number) => ({ ...evRec(Y, s, 1_900_000_000_000 + s), entity_type: "bogus" });
    await runScripted(t, p, { announce: { [Y]: 20 }, serve: serveStreams((o, s) => (s <= 20 ? bad(s) : undefined)) });
    expect(count(t, "quarantine", "charged_to = ?", Y), "set aside").toBe(20);
    expect(expectCountersExact(t), "after quarantine").toEqual([]);
    const rows = (await t.rpc("list_quarantine")).rows as any[];
    await t.rpc("retry_quarantine", { quarantine_id: rows[0].quarantine_id }).catch(() => undefined);
    await t.rpc("delete_quarantine", { quarantine_id: rows[1].quarantine_id }).catch(() => undefined);
    expect(expectCountersExact(t), "after retry and delete").toEqual([]);
    await restartWith(t, {});
    expect(expectCountersExact(t), "after restart").toEqual([]);
    await t.rpc("unpair_device", { device_id: a.deviceId, confirm: true }).catch(() => undefined);
    expect(expectCountersExact(t), "after unpair").toEqual([]);
  }, T);
});

describe("B27, B29-B31: the forged-name limitation, key format, clock room, honest growth", () => {
  test("B27 CHARACTERISATION (documented limitation, not a defence): a scripted paired peer relays records of 600 invented ids; they are stored, device_clock grows to ~600 keys, the start-up warning appears after a restart, local saves still succeed", async () => {
    const t = dev("fg-t");
    await t.ready();
    const p = new Scripted();
    await trustScripted(t, [p]);
    const ids = Array.from({ length: 600 }, (_, i) => fakeId(`forged${i}`));
    const pid = t.proc.pid!;
    const base = rssBytes(pid);
    const r = await runScripted(t, p, { announce: Object.fromEntries(ids.map((i) => [i, 1])), serve: serveStreams((o, s) => (s === 1 ? evRec(o, 1, 1_900_000_000_000) : undefined)), perBatch: 50, maxMs: 90_000 });
    expect(r.error).toBeUndefined();
    expect(count(t, "device_clock")).toBeGreaterThanOrEqual(600);
    memLog("B27 forged names", base, rssBytes(pid), rssBytes(pid));
    expect((await t.rpc("create_event", { input: ev("still works") })).id, "local saves still succeed").toBeTruthy();
    await restartWith(t, {});
    expect(logText(t), "the start-up warning").toMatch(/\[tide\] WARNING: this device's list of other devices holds \d{3,} entries/);
    const info = await t.rpc("device_info");
    expect(info.device_clock_keys, "the same count in the status the shell reads").toBeGreaterThan(500);
  }, T);

  test("B29 (a) a scripted peer sends a record with 40 clock keys of 12 KB: it becomes a STUB (one row, small, no clock merge)", async () => {
    const t = dev("kf-t");
    await t.ready();
    const p = new Scripted();
    await trustScripted(t, [p]);
    const X = fakeId("keys");
    const clockBefore = count(t, "device_clock");
    const rec = evRec(X, 1, 1_900_000_000_000);
    for (let i = 0; i < 40; i++) rec.causality_clock[`d-${String(i).padStart(2, "0")}${"a".repeat(11_990)}`] = i + 1;
    expect(refRecordBytes(rec)).toBeGreaterThan(400_000);
    const r = await runScripted(t, p, { announce: { [X]: 1 }, serve: serveStreams((o, s) => (s === 1 ? rec : undefined)) });
    expect(r.error).toBeUndefined();
    const rows = q<any>(t, "SELECT * FROM quarantine");
    expect(rows.length, "one stub row").toBe(1);
    expect(JSON.parse(rows[0].raw_record).tide_stub).toBe("too_large");
    expect(rows[0].raw_record.length).toBeLessThan(1000);
    expect(count(t, "device_clock"), "no clock merge").toBe(clockBefore);
  }, T);

  test("B29 (b) a record UNDER the limit with 8 clock keys of 12 KB (~96 KB): invalid (bad_id), stored as the original, no clock merge", async () => {
    const t = dev("kb-t");
    await t.ready();
    const p = new Scripted();
    await trustScripted(t, [p]);
    const X = fakeId("keysb");
    const clockBefore = count(t, "device_clock");
    const rec = evRec(X, 1, 1_900_000_000_000);
    for (let i = 0; i < 8; i++) rec.causality_clock[`d-${String(i).padStart(2, "0")}${"b".repeat(11_990)}`] = i + 1;
    const bytes = refRecordBytes(rec);
    expect(bytes).toBeGreaterThan(90_000);
    expect(bytes).toBeLessThan(131_072);
    await runScripted(t, p, { announce: { [X]: 1 }, serve: serveStreams((o, s) => (s === 1 ? rec : undefined)) });
    const rows = q<any>(t, "SELECT * FROM quarantine");
    expect(rows.length).toBe(1);
    expect(rows[0].quarantine_reason).toMatch(/bad_id/);
    expect(rows[0].raw_record.length, "the original, not a stub").toBeGreaterThan(90_000);
    expect(count(t, "device_clock"), "no clock merge").toBe(clockBefore);
  }, T);

  test("B29 (c) clock lockout: with invented keys beyond the computed boundary a LOCAL save of a worst-case record fails with the clock sentence and the calendar stays readable; ordinary text still saves; the boundary is derived from DC-01 3.5 recordBytes (128 KiB, real 66-character ids)", async () => {
    const d = dev("lk");
    await d.ready();
    // Boundary from the NORMATIVE definition (DC-01 3.5 d), not the design's 86-byte estimate: one clock entry is
    // `"d-<64 hex>":<digit>,` = 71 bytes. The worst own record without the clock is at least this reference record
    // (real records carry a few more members, so the real boundary is at or a little below the computed one).
    const own = fakeId("own");
    const fixedBytes = refRecordBytes(evRec(own, 1, 1, { title: "\u0001".repeat(500), description: "\u0001".repeat(5000) }));
    const entryBytes = refRecordBytes({ [fakeId(1)]: 3, [fakeId(2)]: 3 }) - refRecordBytes({ [fakeId(1)]: 3 });
    expect(entryBytes, "a real clock entry costs 71 bytes").toBe(71);
    const K = Math.floor((131_072 - fixedBytes) / entryBytes);
    const final = K + 150;
    const plantKeys = async (n: number): Promise<void> => {
      await stopKeep(d);
      const db = openDb(d, false);
      const have = (db.prepare("SELECT COUNT(*) n FROM device_clock").get() as { n: number }).n;
      const ins = db.prepare("INSERT OR IGNORE INTO device_clock (peer_device_id, max_seq) VALUES (?, 3)");
      db.transaction(() => { for (let i = 0; i < n - have; i++) ins.run(fakeId(`lock${have + i}`)); })();
      db.close();
      await startAgain(d);
    };
    const worst = ev("\u0001".repeat(500), "\u0001".repeat(5000));
    const tryWorst = async (): Promise<string> => rejects(d.rpc("create_event", { input: worst }));
    await d.rpc("create_event", { input: ev("visible") });
    const passed: number[] = [];
    let firstFail = 0;
    let failMsg = "";
    for (const k of [1000, K - 100, K - 40, K + 10, K + 60, final]) {
      await plantKeys(k);
      const m = await tryWorst();
      if (m === "") passed.push(k);
      else if (firstFail === 0) { firstFail = k; failMsg = m; }
    }
    console.log(`[B29c] computed boundary ${K} keys (fixed part ${fixedBytes} B, ${entryBytes} B per key); worst-case record fits at ${passed.join(", ")} clock keys; first refusal at ${firstFail || "none"}`);
    expect(passed, "1,000 keys: a worst-case save still fits").toContain(1000);
    expect(passed, "well below the boundary a worst-case save still fits").toContain(K - 100);
    expect(firstFail, "the lockout begins at the boundary computed from recordBytes").toBeGreaterThan(0);
    expect(firstFail).toBeGreaterThan(K - 100);
    expect(firstFail).toBeLessThanOrEqual(K + 60);
    const before = count(d, "changes");
    const msg = await tryWorst(); // now at `final` keys
    const n = final.toLocaleString("en-US").replace(/[,]/g, "\\,");
    expect(msg).toMatch(new RegExp(`Tide cannot save changes right now: this device's list of other devices has grown to an unusual size \\(${n} entries; a normal group has fewer than 20\\)\\. This points to a damaged or hostile paired device\\. Nothing was saved\\. Your calendar stays readable\\.`));
    expect(failMsg).toMatch(/Your calendar stays readable\./);
    expect(count(d, "changes"), "nothing written").toBe(before);
    expect((await d.rpc("list_events", { from_ms: null, to_ms: null })).length, "the calendar is still readable").toBeGreaterThan(0);
    expect((await d.rpc("create_event", { input: ev(`ordinary text at ${final} keys`) })).id, "ordinary text still fits (room for about 1,800 keys)").toBeTruthy();
  }, T);

  test("B30 honest growth: ten Start fresh cycles on a three-device group: every local save succeeds, the key count equals the identities seen, no refusal, no start-up warning", async () => {
    const a = dev("hg-a"), b = dev("hg-b"), c = dev("hg-c");
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(b, c);
    await rounds([[a, b], [b, c]], 2);
    for (let i = 0; i < 10; i++) {
      await b.rpc("create_event", { input: ev(`cycle${i}`) });
      const old = a.deviceId;
      await sleep(1200); // the saved folder is stamped to the second
      await a.rpc("start_fresh", { confirmed: true }, 120_000);
      await a.exited;
      await startAgain(a);
      expect(a.deviceId).not.toBe(old);
      await pairDevices(a, b);
      await rounds([[a, b], [b, c]], 2);
      expect((await a.rpc("create_event", { input: ev(`after${i}`) })).id, `cycle ${i}: a local save on the fresh device`).toBeTruthy();
      expect((await c.rpc("create_event", { input: ev(`c${i}`) })).id).toBeTruthy();
    }
    await rounds([[a, b], [b, c]], 3);
    const identities = new Set<string>();
    for (const r of q<any>(b, "SELECT DISTINCT device_id d FROM changes")) identities.add(r.d);
    for (const r of q<any>(b, "SELECT causality_clock c FROM changes")) for (const k of Object.keys(JSON.parse(r.c))) identities.add(k);
    identities.add(b.deviceId);
    expect(count(b, "device_clock"), "the key count equals the identities seen").toBe(identities.size);
    expect(identities.size).toBeLessThan(20);
    for (const d of [a, b, c]) expect(logText(d), d.name).not.toMatch(/WARNING: this device's list of other devices/);
  }, 1_800_000);

  test("B31 the A1 conflict rules with a populated device_clock (200 keys): a concurrent edit gives exactly one conflict, a causal edit gives none", async () => {
    const t = await makeTrio(bundle, all, "b31");
    for (const d of t.all) {
      await stopKeep(d);
      const db = openDb(d, false);
      const ins = db.prepare("INSERT OR IGNORE INTO device_clock (peer_device_id, max_seq) VALUES (?, 5)");
      db.transaction(() => { for (let i = 0; i < 200; i++) ins.run(fakeId(`pop${i}`)); })();
      db.close();
      await startAgain(d);
    }
    const id = await seedPlain(t, "Base");
    await editEvent(t.a, id, { title: "A first" });
    await settleLine(t);
    expect(openKeys(t.c), "a causally later edit makes no conflict").toEqual([]);
    await editEvent(t.a, id, { title: "A second" });
    await editEvent(t.c, id, { title: "C second" });
    await settleLine(t);
    for (const d of t.all) expect((await listConflicts(d)).filter((x) => x.entity_id === id).length, `${d.name}: exactly one conflict`).toBe(1);
  }, T);
});

describe("B52: after the update", () => {
  test("B52 a database from the base build holding a 6,000-character note: it still displays; a fresh third device refuses it with the Sync errors sentence and gets all later changes; the audit counts it; shortening and saving syncs everywhere", async () => {
    const old = buildOldSidecar("f281c2e");
    try {
      const od = new RealSidecar("up-old", old.bundle);
      all.push(od); od.start(); await od.ready();
      const long = (await od.rpc("create_event", { input: ev("Long note", "L".repeat(6000)) })).id as string;
      await od.rpc("create_event", { input: ev("Normal") });
      await stopKeep(od);
      const d = new RealSidecar("up-new", bundle, 0, { TZ: "Europe/Berlin" });
      all.push(d);
      cpSync(od.dir, d.dir, { recursive: true });
      d.start(); await d.ready();
      const f = dev("up-fresh");
      await f.ready();
      await pairDevices(d, f);
      const shown = (await d.rpc("list_events", { from_ms: null, to_ms: null })).find((e: any) => e.id === long);
      expect(shown.description.length, "the old note still displays on its own device").toBe(6000);
      expect(logText(d), "the start-up audit counts it").toMatch(/audit[^\n]*\b1\b[^\n]*over a limit/i);
      const r = await syncWith(f, d);
      expect(r.outcome.state).toBe("complete");
      const sets = (await f.rpc("list_quarantine")).rows as any[];
      const view = shapeQuarantineRows(sets).find((v) => v.reason.includes("field_too_long"));
      expect(view, "the fresh device set the long note aside").toBeDefined();
      expect(view!.reason_human).toMatch(/longer than|too long/);
      await d.rpc("create_event", { input: ev("Later") });
      expect((await syncWith(f, d)).outcome.state, "later changes still arrive").toBe("complete");
      expect((await f.rpc("list_events", { from_ms: null, to_ms: null })).some((e: any) => e.title === "Later")).toBe(true);
      await d.rpc("update_event", { id: long, input: ev("Long note", "S".repeat(100)) });
      await rounds([[f, d]], 2);
      expect((await f.rpc("list_events", { from_ms: null, to_ms: null })).find((e: any) => e.id === long)?.description, "the shortened note syncs everywhere").toBe("S".repeat(100));
    } finally { old.cleanup(); }
  }, 900_000);
});

describe("B51: memory table", () => {
  test("B51 peak RSS growth of the flood tests in this file stays inside the bounds (the table is printed above)", () => {
    console.log(memLines.join("\n"));
    expect(memLines.length, "the memory lines of tests B18, B21, B27 were recorded").toBeGreaterThanOrEqual(3);
    for (const l of memLines) { const g = Number(/growth (-?\d+) MiB/.exec(l)![1]); expect(g, l).toBeLessThan(64); }
  });
});
