// A2 (design r3, test plan 9, 11, seams): what a paused device does and what its peers and its owner see.
// REAL instances over real Noise TCP. Probe P2 of review r2 (paused close) lives on as test 9.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSidecar, removeBuild, pairDevices, announce, REPO_ROOT, type RealSidecar } from "./real_sidecar.ts";
import {
  mk, writeEvents, ownMax, rowsOf, allRows, hasMarker, status, tryBoth, tryDial, makeClaim, waitFor, startAgain, stopKeep,
  countingRelay, pairedView, q, sleep, EDIT_OFF_TEXT, T0,
} from "./helpers/a2_real.ts";
import { syncLine } from "../frontend/sync_lines.ts";

const TAG = "a2pause";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;

/** A paired with B (honest) and C; C lies about A, so A ends up paused. Returns everything. */
async function pausedA() {
  const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
  for (const d of [a, b, c]) await d.ready();
  await pairDevices(a, b);
  await pairDevices(a, c);
  await writeEvents(a, 3);
  await tryBoth(a, b);
  await tryBoth(a, c);
  await makeClaim(c, a.deviceId, 999);
  await tryDial(a, c);
  await waitFor(() => hasMarker(a), 20_000, "A paused by C's claim");
  return { a, b, c };
}

describe("9: a paused device as its peers see it", () => {
  test("9: an honest peer dialing a paused device 3 times sees an interrupted session, never a refusal; A dials nobody; Sync now says paused", async () => {
    const { a, b } = await pausedA();
    const bBefore = allRows(b);
    const relay = await countingRelay(() => b.port); // every connection A would make to B passes here
    try {
      await announce(a, b, relay.port);
      for (let i = 0; i < 3; i++) await tryDial(b, a);
      const v = await pairedView(b, a.deviceId);
      const line = syncLine(v.last_sync);
      expect(v.refused_us, "B is never refused").toBe(false);
      expect(v.doesnt_accept, "B is never told 'doesn't accept the connection'").toBe(false);
      expect(v.last_sync?.pull?.state, "no failure").not.toBe("failed");
      expect(
        /^Last sync .*(may not have received everything)?/.test(line) || /ended before all changes arrived/.test(line),
        `B's line is one of the two accepted lines: "${line}"`,
      ).toBe(true);
      expect(line).not.toMatch(/doesn't accept|pair again|unpair/);
      expect(allRows(b), "B pulled 0 rows from the paused device").toBe(bBefore);

      const before = relay.count();
      let refused = false;
      let msg = "";
      try { await a.rpc("sync_now", { device_id: b.deviceId }, 30_000); } catch (e) { refused = true; msg = String(e); }
      await sleep(1500); // the scheduler gets a chance too
      expect(refused, `Sync now returns the paused reason (got: ${msg})`).toBe(true);
      expect(relay.count() - before, "A made no outgoing connection to B").toBe(0);
    } finally { relay.close(); }
  }, T);
});

describe("11: editing is off while paused", () => {
  test("11: every write path is refused with the plain sentence, no change row appears, reading still works, the pause survives a restart", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    for (const d of [a, b, c]) await d.ready();
    await pairDevices(a, b);
    await pairDevices(a, c);

    // Material for the control run (all of this is allowed before the pause).
    const START = new Date(2027, 0, 18, 9, 0).getTime();
    const [e1, e2, e3, e4] = await writeEvents(a, 4, "Seed");
    await (a.rpc("create_event", { input: { title: "Weekly", description: "", startMs: START, endMs: START + 3_600_000, allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=MO" } }));
    const seriesId = (await a.rpc("list_series"))[0].seriesId as string;
    // two real conflicts: the same title edited on A and on B, offline from each other
    const [k1, k2] = await writeEvents(a, 2, "Clash");
    await tryBoth(a, b);
    await tryBoth(a, c);
    for (const k of [k1!, k2!]) {
      const input = (t: string) => ({ title: t, description: "", startMs: T0, endMs: T0 + 1_800_000, allDay: false });
      await a.rpc("update_event", { id: k, input: input(`A-edit-${k}`) });
      await b.rpc("update_event", { id: k, input: input(`B-edit-${k}`) });
    }
    await tryBoth(a, b);
    const conflicts = (await a.rpc("list_conflicts")).conflicts as Array<{ conflict_id: string }>;
    expect(conflicts.length, "setup: two open conflicts on A").toBeGreaterThanOrEqual(2);

    const count = (): number => q<{ n: number }>(a, "SELECT COUNT(*) AS n FROM changes")[0]!.n;
    const ics = (uid: string) =>
      ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//T//EN", "BEGIN:VEVENT", `UID:${uid}@x`, "DTSTAMP:20270101T000000Z",
        "DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", `SUMMARY:${uid}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
    const ev = (t: string) => ({ title: t, description: "", startMs: T0, endMs: T0 + 1_800_000, allDay: false });
    const ops: Array<{ name: string; call: (n: number) => Promise<unknown> }> = [
      { name: "create event", call: (n) => a.rpc("create_event", { input: ev(`new${n}`) }) },
      { name: "change event", call: (n) => a.rpc("update_event", { id: e1!, input: ev(`chg${n}`) }) },
      { name: "delete event", call: (n) => a.rpc("delete_event", { id: [e2!, e3!][n]! }) },
      { name: "set reminder", call: (n) => a.rpc("set_reminder", { event_id: e4!, minutes_before: 5 + n, enabled: true }) },
      { name: "clear reminder", call: () => a.rpc("clear_reminder", { event_id: e4! }) },
      { name: "change series rule", call: (n) => a.rpc("update_series_rule", { series_id: seriesId, rule: `FREQ=WEEKLY;INTERVAL=${n + 2};BYDAY=MO` }) },
      { name: "change one occurrence", call: (n) => a.rpc("update_occurrence", { series_id: seriesId, recurrence_id: n === 0 ? "20270125T090000" : "20270201T090000", patch: { cancelled: true } }) },
      { name: "import calendar file", call: (n) => a.rpc("import_ics", { ics_text: ics(`imp${n}`) }) },
      { name: "resolve a conflict", call: (n) => a.rpc("resolve_conflict", { conflict_id: conflicts[n]!.conflict_id, option: { kind: "keep_mine" } }) },
    ];

    // CONTROL (run 0): every path works and changes the stored rows before the pause.
    for (const op of ops) {
      const n0 = count();
      await op.call(0).catch((e: unknown) => { throw new Error(`setup: "${op.name}" must work before the pause: ${String(e)}`); });
      expect(count(), `setup: "${op.name}" writes a change before the pause`).toBeGreaterThan(n0);
    }

    await makeClaim(c, a.deviceId, 999);
    await tryDial(a, c);
    await waitFor(() => hasMarker(a), 20_000, "A paused");

    // PAUSED (run 1): refused with the plain sentence, nothing stored.
    for (const op of ops) {
      const n0 = count();
      let msg = "";
      try { await op.call(1); } catch (e) { msg = e instanceof Error ? e.message : String(e); }
      expect(msg, `"${op.name}" is refused with the plain sentence`).toContain(EDIT_OFF_TEXT);
      expect(count(), `"${op.name}" stores no change row`).toBe(n0);
    }
    expect(Array.isArray(await a.rpc("list_events", { from_ms: 0, to_ms: 4_102_444_800_000 })), "the calendar is still readable").toBe(true);

    await stopKeep(a);
    await startAgain(a);
    let after = "";
    try { await a.rpc("create_event", { input: ev("after-restart") }); } catch (e) { after = String(e); }
    expect(after, "after a restart editing is still off").toContain(EDIT_OFF_TEXT);
  }, T);
});

describe("the three seams of the new request (project rule: dispatcher, shell allow-list, frontend call)", () => {
  test("start_fresh is known to the backend dispatcher (no 'unknown op')", async () => {
    const a = dev("Alpha");
    await a.ready();
    let msg = "";
    try { await a.rpc("start_fresh", { confirmed: false }); } catch (e) { msg = String(e); }
    expect(msg, "the backend knows the op").not.toMatch(/unknown op/);
  }, T);

  test("start_fresh is on the shell's allow-list", () => {
    const lib = readFileSync(join(REPO_ROOT, "src-tauri/src/lib.rs"), "utf8");
    const allowed = /const ALLOWED: \[&str; \d+\] = \[([\s\S]*?)\];/.exec(lib)?.[1] ?? "";
    expect(allowed, "lib.rs sync_op ALLOWED").toContain('"start_fresh"');
  });
});
