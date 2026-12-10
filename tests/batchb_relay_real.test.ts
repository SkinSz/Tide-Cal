// Batch B, TD-118 relay of stored originals and the TD-090 / TD-072 evidence (design B section 5, tests 32-48, 46, 47).
// REAL instances over real Noise TCP. Records no instance can produce are PLANTED into a STOPPED database; scripted trusted
// peers are used only to READ what a real device announces or serves, or to deliver a stream (each says so). Tests 40-45
// and 47 are expected to PASS on the unchanged base (the evidence rule of design 2.4); 32-34, 36, 44 and the new-build
// behaviour of 38 are expected RED on the base (that is TD-118). Independent test author.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { cpSync } from "node:fs";
import { RealSidecar, buildOldSidecar, pairDevices, syncWith } from "./real_sidecar.ts";
import {
  Scripted, buildDebugBundle, count, countOrigin, dial, evRec, expectCountersExact, fakeId, hasTable, logText, maxSeq, mkDev, openDb, openSession,
  plantChanges, plantQuarantine, plantStream, q, readyAll, removeDebugBundle, restartWith, rounds, runScripted, serveStreams, sleep, startAgain,
  stopKeep, storedBytes, trustScripted, waitUntil, lastSyncOf, type Rec,
} from "./helpers/batchb_real.ts";
import { hasMarker, makeClaim, pairedView, status } from "./helpers/a2_real.ts";
import { editEvent, listConflicts, openKeys } from "./helpers/a1_real.ts";
import { JARGON } from "./completion_rule_helpers.ts";
import { syncLine } from "../frontend/sync_lines.ts";

const TAG = "batchbrel";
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
const ev = (title: string, description = "") => ({ title, description, startMs: T0, endMs: T0 + 3_600_000, allDay: false });
const LONG30 = "T".repeat(30);
const aSeqs = (d: RealSidecar, origin: string): number[] => q<{ s: number }>(d, "SELECT local_seq s FROM changes WHERE device_id = ? ORDER BY local_seq", origin).map((r) => r.s);
const setAside = (d: RealSidecar, origin: string, seq: number) =>
  q<any>(d, "SELECT * FROM quarantine WHERE json_valid(raw_record) AND json_extract(raw_record,'$.device_id') = ? AND json_extract(raw_record,'$.local_seq') = ?", origin, seq);

/** Line A - B - C. B (the relay) may have stricter limits. */
async function line(limitsB = {}, tag = "rl") {
  const a = dev(`${tag}-a`), b = dev(`${tag}-b`, limitsB), c = dev(`${tag}-c`);
  await readyAll([a, b, c]);
  await pairDevices(a, b); await pairDevices(b, c);
  return { a, b, c };
}
/** A writes 9 numbers (calendar + 8 events); number 4 has a 30-character title. */
async function writeNine(a: RealSidecar): Promise<void> {
  await a.rpc("create_event", { input: ev("e1") });
  await a.rpc("create_event", { input: ev("e2") });
  await a.rpc("create_event", { input: ev(LONG30) });
  for (let i = 5; i <= 9; i++) await a.rpc("create_event", { input: ev(`e${i}`) });
  expect(maxSeq(a, a.deviceId), "setup: A holds numbers 1-9").toBe(9);
}

describe("TD-118: relay of stored originals", () => {
  test("B32 A-B-C, B has a stricter title limit (20): B sets A:4 aside, C still gets A:1-9 in ONE request and COMPLETE (base: C stops at A:3)", async () => {
    const { a, b, c } = await line({ TITLE: 20 });
    await writeNine(a);
    await dial(b, a);
    expect(setAside(b, a.deviceId, 4).length, "B set A:4 aside").toBe(1);
    expect(countOrigin(b, a.deviceId), "B stored the other eight").toBe(8);
    expect(count(b, "changes", "device_id = ? AND local_seq = 4", a.deviceId)).toBe(0);
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(aSeqs(c, a.deviceId), "C holds A:1-9, C applied A:4 itself").toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(r.result.outcome, JSON.stringify(r.result.outcome)).toMatchObject({ state: "complete" });
    expect(r.result.session.requestsSent, "one request").toBe(1);
    expect(r.result.outcome.needed, "needed = A's 9 + B's own numbers").toBe(9 + maxSeq(b, b.deviceId));
    expect(q<any>(c, "SELECT title FROM events WHERE title = ?", LONG30).length).toBe(1);
  }, T);

  test("B33 base-defect case without any harness limit: a planted invalid record (change_id mismatch) as A:4: C gets A:5-9 through B and quarantines A:4 itself", async () => {
    const { a, b, c } = await line();
    await a.rpc("create_event", { input: ev("e1") });
    await a.rpc("create_event", { input: ev("e2") });
    await stopKeep(a);
    const n = maxSeq(a, a.deviceId);
    expect(n).toBe(3);
    plantChanges(a, [{ ...evRec(a.deviceId, 4, 1_900_000_000_000), change_id: "bogus-change-id-4" }, ...Array.from({ length: 5 }, (_, i) => evRec(a.deviceId, 5 + i, 1_900_000_000_001 + i))]);
    await startAgain(a);
    await dial(b, a);
    expect(aSeqs(b, a.deviceId), "B applied everything but the bad one").toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(aSeqs(c, a.deviceId), "C gets A:5-9 as well").toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
    expect(setAside(c, a.deviceId, 4).length, "C quarantined the bad original itself").toBe(1);
    expect(r.result.outcome.state).toBe("complete");
  }, T);

  test("B34 prefix case: A:1-3 set aside at B, A:4-9 stored: the new build is COMPLETE in one request (base: INCOMPLETE not_servable with 3)", async () => {
    const { a, b, c } = await line();
    for (let i = 0; i < 8; i++) await a.rpc("create_event", { input: ev(`e${i}`) });
    await stopKeep(a);
    const db = openDb(a, false);
    db.prepare("UPDATE changes SET change_id = 'bogus-' || local_seq WHERE device_id = ? AND local_seq <= 3").run(a.deviceId);
    db.close();
    await startAgain(a);
    await dial(b, a);
    expect(aSeqs(b, a.deviceId), "B stored A:4-9").toEqual([4, 5, 6, 7, 8, 9]);
    expect([1, 2, 3].every((s) => setAside(b, a.deviceId, s).length === 1), "B set A:1-3 aside").toBe(true);
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(r.result.outcome, JSON.stringify(r.result.outcome)).toMatchObject({ state: "complete" });
    expect(r.result.session.requestsSent).toBe(1);
    expect(aSeqs(c, a.deviceId)).toEqual([4, 5, 6, 7, 8, 9]);
    expect([1, 2, 3].every((s) => setAside(c, a.deviceId, s).length === 1), "C set them aside itself").toBe(true);
  }, T);

  test("B35 a user skip at B: C still receives and applies the original; B's change stays skipped", async () => {
    const { a, b, c } = await line({ TITLE: 20 });
    await writeNine(a);
    await dial(b, a);
    const row = setAside(b, a.deviceId, 4)[0];
    expect(row, "setup: A:4 is set aside at B").toBeDefined();
    await b.rpc("delete_quarantine", { quarantine_id: row.quarantine_id, confirm: true });
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(aSeqs(c, a.deviceId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(count(b, "changes", "device_id = ? AND local_seq = 4", a.deviceId), "B's change stays skipped").toBe(0);
    expect(setAside(b, a.deviceId, 4)[0]?.resolved_reason).toBe("user_deleted");
  }, T);

  test("B36 A1 across the relay: concurrent title edits, one set aside at B and applied at C: C holds the A1 record; B after Retry holds the identical record", async () => {
    const { a, b, c } = await line({ TITLE: 20 }, "a1");
    const e = (await a.rpc("create_event", { input: ev("Base") })).id as string;
    await rounds([[b, a], [c, b]], 2);
    await editEvent(a, e, { title: LONG30 });
    await editEvent(c, e, { title: "C edit" });
    await rounds([[b, a], [c, b], [b, c], [a, b]], 2);
    expect(setAside(b, a.deviceId, maxSeq(a, a.deviceId)).length, "A's edit is set aside at B").toBe(1);
    expect((await listConflicts(c)).filter((x) => x.entity_id === e).length, "C holds the open record").toBe(1);
    await restartWith(b, { TITLE: 500 });
    const row = setAside(b, a.deviceId, maxSeq(a, a.deviceId))[0];
    await b.rpc("retry_quarantine", { quarantine_id: row.quarantine_id });
    expect(openKeys(b), "B holds the identical record after Retry").toEqual(openKeys(c));
    expect(openKeys(c).length).toBeGreaterThan(0);
  }, T);

  test("B37 the self origin is never relayed: a scripted peer plants a bogus record claiming origin B; B sets it aside; B announces and serves only its own real changes; no restore warning", async () => {
    const b = dev("sf-b"), c = dev("sf-c");
    await readyAll([b, c]);
    await pairDevices(b, c);
    for (let i = 0; i < 4; i++) await b.rpc("create_event", { input: ev(`b${i}`) });
    const own = maxSeq(b, b.deviceId);
    const p = new Scripted();
    await trustScripted(b, [p]);
    const X = fakeId("selfrelay");
    const bogus = { ...evRec(b.deviceId, 50, 1_900_000_000_000), entity_type: "bogus" };
    await runScripted(b, p, { announce: { [X]: 1 }, serve: (rs) => rs.map((range) => ({ range, records: range.device_id === X ? [bogus] : [] })) });
    expect(q<any>(b, "SELECT 1 FROM quarantine WHERE raw_record LIKE '%\"local_seq\":50%'").length, "B set the bogus record aside").toBe(1);
    // read what B announces and serves, as a scripted peer
    const s = await openSession(b.port, p.seed);
    cleanup.push(() => s.destroy());
    await s.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
    let hello: any;
    for (;;) { const m = await s.transport.receive(); if (m === null) throw new Error("closed"); if (m.type === "HELLO") { hello = m; break; } }
    expect(hello.servable_upto[b.deviceId], "B announces its own real maximum only").toBe(own);
    await s.transport.send({ v: 1, type: "CHANGES_REQUEST", request_id: 1, ranges: [{ device_id: b.deviceId, lo: 1, hi: 60 }] });
    let sent = 0;
    for (;;) {
      const m: any = await s.transport.receive();
      if (m === null) throw new Error("closed before END");
      if (m.type === "CHANGES_BATCH") sent += m.changes.length;
      if (m.type === "CHANGES_END") { expect(m.ranges[0].served_upto, "served_upto").toBe(own); expect(m.ranges[0].count).toBe(own); break; }
    }
    expect(sent).toBe(own);
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(hasMarker(c), "no restore warning on C").toBe(false);
    expect(hasMarker(b)).toBe(false);
  }, T);

  test("B38/B43 a HELD change (not set aside): B holds A:4 behind X:3 (a prerequisite that has not arrived); C syncing with B is not offered A:4; after B gets X:1-3 it flows; after three sessions the 'Waiting on a change' notice appears", async () => {
    const a = dev("hd-a"), b = dev("hd-b"), c = dev("hd-c"), h = dev("hd-h");
    await readyAll([a, b, c, h]);
    await pairDevices(a, b); await pairDevices(b, c); await pairDevices(b, h);
    const X = fakeId("prerequisite");
    await a.rpc("create_event", { input: ev("a1") });
    await a.rpc("create_event", { input: ev("a2") });
    await stopKeep(a);
    expect(maxSeq(a, a.deviceId)).toBe(3);
    const xRecs = [1, 2, 3].map((i) => evRec(X, i, 1_900_000_000_100 + i));
    // ruling 1: A:4 is an EDIT of the entity created by X:1 (a create is never held; only a missing target plus missing prerequisites holds)
    const edit: Rec = { ...evRec(a.deviceId, 4, 1_900_000_000_000), entity_id: xRecs[0]!.entity_id, entity_type: "event", field_path: "title", operation: "set", payload: { value: "edited" }, causality_clock: { [X]: 3, [a.deviceId]: 4 } };
    plantChanges(a, [edit, evRec(a.deviceId, 5, 1_900_000_000_001)]);
    await startAgain(a);
    await stopKeep(h);
    plantChanges(h, xRecs);
    await startAgain(h);
    for (let i = 0; i < 3; i++) await dial(b, a);
    expect(aSeqs(b, a.deviceId), "B holds A:4 and A:5 back").toEqual([1, 2, 3]);
    const last = (await lastSyncOf(b, a.deviceId)).last_sync.pull;
    expect(last.reason, JSON.stringify(last)).toBe("held");
    expect(String(last.message)).toMatch(/Waiting on a change from/);
    const r = await dial(c, b);
    expect(r.ok, r.error).toBe(true);
    expect(aSeqs(c, a.deviceId), "C is not offered A:4 and A:5").toEqual([1, 2, 3]);
    expect(r.result.outcome.state, "C's session with B is complete: nothing announced that B cannot serve").toBe("complete");
    await dial(b, h);
    await rounds([[b, a], [c, b]], 2);
    expect(aSeqs(b, a.deviceId), "after X:1-3 reached B, A:4 and A:5 apply").toEqual([1, 2, 3, 4, 5]);
    expect(aSeqs(c, a.deviceId), "and flow to C").toEqual([1, 2, 3, 4, 5]);
  }, T);

  test("B39 cutoff: X unpaired at C; X's numbers above the cutoff arriving through B are dropped before any gate: no row, no counter change", async () => {
    const x = dev("co-x"), b = dev("co-b"), c = dev("co-c");
    await readyAll([x, b, c]);
    await pairDevices(x, b); await pairDevices(b, c); await pairDevices(x, c);
    for (let i = 0; i < 5; i++) await x.rpc("create_event", { input: ev(`x${i}`) });
    await rounds([[b, x], [c, x], [c, b]], 2);
    const cut = countOrigin(c, x.deviceId);
    for (let i = 0; i < 5; i++) await x.rpc("create_event", { input: ev(`later${i}`) });
    await dial(b, x); // B holds the later numbers; C has not been in contact with anyone since
    expect(countOrigin(b, x.deviceId), "setup: B holds the later numbers").toBeGreaterThan(cut);
    await c.rpc("unpair_device", { device_id: x.deviceId, confirm: true });
    const bytesBefore = hasTable(c, "producer_bytes") ? storedBytes(c).get(x.deviceId) : undefined;
    await rounds([[c, b]], 2);
    expect(countOrigin(c, x.deviceId), "nothing above the cutoff is stored at C").toBe(cut);
    expect(count(c, "pending_changes", "device_id = ?", x.deviceId)).toBe(0);
    expect(count(c, "quarantine", "raw_record LIKE ?", `%${x.deviceId}%`)).toBe(0);
    expect(hasTable(c, "producer_bytes"), "schema v15 counters exist").toBe(true);
    expect(storedBytes(c).get(x.deviceId), "no counter change").toBe(bytesBefore);
  }, T);
});

describe("TD-090 / TD-072 evidence (expected to pass on the unchanged base, design 2.4)", () => {
  test("B40 cited but not held: B's device_clock[A] is 5 while it holds A:1-3; D (paired with B only) syncs: complete, no request for A:4-5, no not_servable", async () => {
    const a = dev("cn-a"), b = dev("cn-b"), d = dev("cn-d");
    await readyAll([a, b, d]);
    await pairDevices(a, b); await pairDevices(b, d);
    await a.rpc("create_event", { input: ev("a1") });
    await a.rpc("create_event", { input: ev("a2") });
    await dial(b, a);
    expect(maxSeq(b, a.deviceId)).toBe(3);
    await a.rpc("create_event", { input: ev("a3") });
    await a.rpc("create_event", { input: ev("a4") });
    await makeClaim(b, a.deviceId, maxSeq(a, a.deviceId));
    expect(q<any>(b, "SELECT max_seq m FROM device_clock WHERE peer_device_id = ?", a.deviceId)[0].m, "B's knowledge cites A beyond what B holds").toBeGreaterThanOrEqual(5);
    const r = await dial(d, b);
    expect(r.ok, r.error).toBe(true);
    expect(r.result.outcome, JSON.stringify(r.result.outcome)).toMatchObject({ state: "complete" });
    expect(r.result.outcome.reason).toBeUndefined();
    expect(JSON.stringify(q(d, "SELECT change_id FROM changes ORDER BY change_id").filter((x: any) => !String(x.change_id).startsWith(d.deviceId)))
      , "D holds exactly the oracle's set (what B holds)").toBe(JSON.stringify(q(b, "SELECT change_id FROM changes ORDER BY change_id").filter((x: any) => !String(x.change_id).startsWith(d.deviceId))));
    expect(r.result.session.requestsSent, "no request for A:4-5").toBe(1);
  }, T);

  test("B41/B42 A and D never paired: after 3 rounds in any order every device holds the oracle's union, all last-sync lines complete; then ten sessions per link send zero requests, no offer, no not_servable", async () => {
    const ds = ["li-a", "li-b", "li-c", "li-d"].map((n) => dev(n));
    await readyAll(ds);
    const [a, b, c, d] = ds as [RealSidecar, RealSidecar, RealSidecar, RealSidecar];
    await pairDevices(a, b); await pairDevices(b, c); await pairDevices(c, d);
    for (const x of ds) for (let i = 0; i < 15; i++) await x.rpc("create_event", { input: ev(`${x.name}${i}`) });
    const orders: Array<Array<[RealSidecar, RealSidecar]>> = [[[a, b], [b, c], [c, d]], [[c, d], [b, c], [a, b]], [[b, c], [a, b], [c, d]]];
    for (const o of orders) await rounds(o, 1);
    const union = new Set<string>();
    for (const x of ds) for (const r of q<any>(x, "SELECT change_id FROM changes")) union.add(r.change_id);
    for (const x of ds) expect(count(x, "changes"), `${x.name} holds the union`).toBe(union.size);
    for (const [x, y] of [[a, b], [b, a], [b, c], [c, b], [c, d], [d, c]] as Array<[RealSidecar, RealSidecar]>) {
      const v = await lastSyncOf(x, y.deviceId);
      expect(v.last_sync.pull.state, `${x.name} with ${y.name}`).toBe("complete");
    }
    for (let i = 0; i < 10; i++) {
      for (const [x, y] of [[a, b], [b, a], [b, c], [c, b], [c, d], [d, c]] as Array<[RealSidecar, RealSidecar]>) {
        const r = await dial(x, y);
        expect(r.result.session.requestsSent, `session ${i} ${x.name}->${y.name}`).toBe(0);
        expect(r.result.outcome.state).toBe("complete");
      }
    }
    for (const x of ds) expect(logText(x), x.name).not.toMatch(/not.servable|FULL_STATE_OFFER|full.state offer/i);
  }, 900_000);

  test("B45 no false restore warning with device_clock entries citing numbers no one holds (any order)", async () => {
    const a = dev("rw-a"), b = dev("rw-b"), c = dev("rw-c");
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(b, c);
    for (const x of [a, b, c]) await x.rpc("create_event", { input: ev(x.name) });
    await makeClaim(b, fakeId("ghost1"), 77);
    await makeClaim(a, fakeId("ghost2"), 12);
    for (const o of [[[a, b], [b, c]], [[c, b], [b, a]], [[b, a], [b, c], [a, b]]] as Array<Array<[RealSidecar, RealSidecar]>>) await rounds(o, 1);
    for (const x of [a, b, c]) {
      expect(hasMarker(x), x.name).toBe(false);
      expect((await status(x)).restore_warning, x.name).toBeNull();
    }
    expect(logText(a) + logText(b) + logText(c)).not.toMatch(/not.servable/i);
  }, T);

  test("B47 (scripted) a peer announcing numbers it cannot serve: INCOMPLETE not_servable once, no loop (TD-064 T5 regression)", async () => {
    const t = dev("ns-t");
    await t.ready();
    const p = new Scripted();
    await trustScripted(t, [p]);
    const X = fakeId("cannotserve");
    const r = await runScripted(t, p, { announce: { [X]: 10 }, serve: (rs) => rs.map((range) => ({ range, records: [] })) });
    expect(r.error).toBeUndefined();
    expect(r.requests.length, "one request, no loop").toBe(1);
    await waitUntil(async () => (await lastSyncOf(t, p.id))?.last_sync != null, 10_000, "the session outcome is recorded");
    const pull = (await lastSyncOf(t, p.id)).last_sync.pull;
    expect(pull, JSON.stringify(pull)).toMatchObject({ state: "incomplete", reason: "not_servable" });
    expect(String(pull.message)).not.toMatch(JARGON);
  }, T);
});

describe("B44: peer-origin set-aside at a high number (hostile paired relay), B46: wording", () => {
  const P = fakeId("hostileorigin");
  async function hostile(name: string, plant: (h: RealSidecar) => void): Promise<{ h: RealSidecar; r: RealSidecar }> {
    const h = dev(`${name}-h`), r = dev(`${name}-r`);
    await readyAll([h, r]);
    await pairDevices(h, r);
    await stopKeep(h);
    plant(h);
    await startAgain(h);
    return { h, r };
  }
  const invalid51 = (): Rec => ({ ...evRec(P, 51, 1_900_000_000_050), entity_type: "bogus" } as Rec);

  test("B44 (a) only a planted set-aside P:50: the HELLO carries no entry for P; no restore warning, no not_servable at the receiver", async () => {
    const { h, r } = await hostile("hs1", (x) => plantQuarantine(x, { ...evRec(P, 50, 1_900_000_000_049), entity_type: "bogus" }));
    const peer = new Scripted();
    await trustScripted(h, [peer]);
    const res = await runScripted(h, peer, {});
    const hello = res.received.find((m) => m.type === "HELLO") as any;
    expect(hello, "H's HELLO was read").toBeDefined();
    expect(hello.servable_upto[P], "no servable entry for P").toBeUndefined();
    const d = await dial(r, h);
    expect(d.ok, d.error).toBe(true);
    expect(d.result.outcome.reason).toBeUndefined();
    expect(hasMarker(r)).toBe(false);
    expect(countOrigin(r, P)).toBe(0);
  }, T);

  test("B44 (b) a planted real run P:1-50: the entry 50 is announced and the receiver gets all 50", async () => {
    const { h, r } = await hostile("hs2", (x) => plantStream(x, P, 50, (i) => 1_900_000_000_000 + i, { startSeq: 1 }));
    const d = await dial(r, h);
    expect(d.result.outcome.state).toBe("complete");
    expect(countOrigin(r, P)).toBe(50);
  }, T);

  test("B44 (c) ADJACENT: the run plus a forged set-aside P:51: the entry becomes 51 (documented exposure); the receiver requests 51, validates the forged original and sets it aside", async () => {
    const { h, r } = await hostile("hs3", (x) => { plantStream(x, P, 50, (i) => 1_900_000_000_000 + i, { startSeq: 1 }); plantQuarantine(x, invalid51()); });
    const peer = new Scripted();
    await trustScripted(h, [peer]);
    const res = await runScripted(h, peer, {});
    expect((res.received.find((m) => m.type === "HELLO") as any).servable_upto[P], "documented: the entry extends to 51").toBe(51);
    const d = await dial(r, h);
    expect(d.result.outcome.state).toBe("complete");
    expect(countOrigin(r, P)).toBe(50);
    expect(setAside(r, P, 51).length, "the receiver quarantined the forged original itself").toBe(1);
  }, T);

  test("B46 wording: sync lines contain no internal words and no unservable count (held, not servable, runaway, storage limit)", () => {
    const rows = [
      { reason: "held", message: "Waiting on a change from device 5556f172" },
      { reason: "not_servable", message: "The other device could not send everything it announced; it will be asked again next time." },
      { reason: "runaway", message: "Device 5556f172 produced far more changes than a person could (over 100,000 within a day by its own clock), so this device stopped accepting changes from it. What it already sent is kept. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device." },
      { reason: "storage_limit", message: "Device 5556f172 has sent more data than this device accepts from one device (288 MB). New changes from it are not stored; what is already stored stays. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device." },
      { reason: "storage_limit", message: "This device holds the most data it accepts from other devices (2.25 GB). New changes from other devices are not stored." },
    ];
    for (const r of rows) {
      const line = syncLine({ at_ms: Date.now(), peer: "complete", pull: { state: "incomplete", needed: 10, received: 4, ...r } });
      expect(line, r.reason).toContain(r.message);
      expect(line).not.toMatch(JARGON);
      expect(line, "no unservable count").not.toMatch(/\bunservable\b|\b\d+ (numbers|changes) (could not|cannot)/i);
    }
  });
});

describe("B48: upgrade from schema v14 (the base build) to v15", () => {
  test("B48 quarantine rows of every identity kind: columns, index, backfill, charged_to, recount, triggers, idempotence, repair; the valid old set-aside original is served through a relay", async () => {
    const old = buildOldSidecar("f281c2e");
    try {
      const p = new RealSidecar("up-p", old.bundle), ob = new RealSidecar("up-b", old.bundle);
      all.push(p, ob); p.start(); ob.start();
      await readyAll([p, ob]);
      await pairDevices(p, ob);
      for (let i = 0; i < 5; i++) await p.rpc("create_event", { input: ev(`p${i}`) });
      await dial(ob, p);
      expect(maxSeq(ob, p.deviceId), "setup: B holds P:1-6").toBe(6);
      await stopKeep(ob);
      await stopKeep(p);
      // P:4 becomes a set-aside original at B (planted by SQL into the OLD schema), plus the other identity kinds
      const dbo = openDb(ob, false);
      const row4: any = dbo.prepare("SELECT * FROM changes WHERE device_id = ? AND local_seq = 4").get(p.deviceId);
      const rec4 = { change_id: row4.change_id, device_id: row4.device_id, local_seq: 4, entity_id: row4.entity_id, entity_type: row4.entity_type, field_path: row4.field_path, operation: row4.operation, payload: JSON.parse(row4.payload), hlc_timestamp: row4.hlc_timestamp, causality_clock: JSON.parse(row4.causality_clock), schema_version: 1 };
      dbo.prepare("DELETE FROM changes WHERE change_id = ?").run(row4.change_id);
      const ins = dbo.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record) VALUES (?,?,?,?)");
      const reason = "invalid_change_record:invalid entity_type old";
      ins.run(reason, 1, p.deviceId, JSON.stringify(rec4));
      ins.run(reason, 1, p.deviceId, JSON.stringify({ ...rec4, local_seq: "4" }));
      ins.run(reason, 1, p.deviceId, JSON.stringify({ ...rec4, device_id: undefined }));
      ins.run(reason, 1, p.deviceId, JSON.stringify({ ...rec4, device_id: "" }));
      ins.run(reason, 1, p.deviceId, JSON.stringify({ ...rec4, device_id: "d-short" }));
      ins.run(reason, 1, p.deviceId, "this is not json {");
      dbo.close();
      const n = new RealSidecar("up-n", bundle, 0, { TZ: "Europe/Berlin" });
      all.push(n);
      cpSync(ob.dir, n.dir, { recursive: true });
      n.start(); await n.ready();
      const cols = q<any>(n, "SELECT name FROM pragma_table_info('quarantine')").map((r) => r.name);
      expect(cols).toEqual(expect.arrayContaining(["origin_device_id", "origin_seq", "charged_to"]));
      expect(q(n, "SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'quarantine' AND sql LIKE '%origin_device_id%origin_seq%'").length, "the index on (origin_device_id, origin_seq)").toBe(1);
      const qs = q<any>(n, "SELECT * FROM quarantine ORDER BY quarantine_id");
      expect(qs[0]).toMatchObject({ origin_device_id: p.deviceId, origin_seq: 4, charged_to: p.deviceId });
      for (const bad of qs.slice(1)) {
        expect(bad.origin_device_id, `${bad.raw_record.slice(0, 40)} has no origin`).toBeNull();
        expect(bad.charged_to).toBe("unattributed:legacy");
      }
      expect(expectCountersExact(n), "producer_bytes and *all equal a recount").toEqual([]);
      expect(q(n, "SELECT 1 FROM sqlite_master WHERE type = 'trigger'").length, "triggers exist").toBeGreaterThanOrEqual(6);
      const snap = () => JSON.stringify([q(n, "SELECT * FROM producer_bytes ORDER BY origin"), q(n, "SELECT quarantine_id, origin_device_id, origin_seq, charged_to FROM quarantine ORDER BY quarantine_id")]);
      const s1 = snap();
      await stopKeep(n); await startAgain(n);
      expect(snap(), "a second start changes nothing").toBe(s1);
      await stopKeep(n);
      const dbn = openDb(n, false);
      dbn.exec("DROP TABLE producer_bytes");
      dbn.close();
      await startAgain(n);
      expect(expectCountersExact(n), "the repair recreates and recounts").toEqual([]);
      const c = dev("up-c");
      await c.ready();
      await pairDevices(n, c);
      const r = await dial(c, n);
      expect(r.ok, r.error).toBe(true);
      expect(aSeqs(c, p.deviceId), "the valid old set-aside original reaches C through the relay").toEqual([1, 2, 3, 4, 5, 6]);
    } finally { old.cleanup(); }
  }, 900_000);
});
