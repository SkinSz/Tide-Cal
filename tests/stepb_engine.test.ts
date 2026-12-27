// Step B engine tests (TD-081, DC-22 amendment (B) C.1-C.9; owner decision 2a for B17-guard).
// B1 B2 B3 B4 B5 B6 B10 B11 B12 B16: simulated clock + the REAL reminder runtime + the REAL database
// layer. (Sync-dependent tests B4b B7 B8 B9 B13 B17 are in stepb_sync_real.test.ts: real processes.)
// Seams used: SEAMS.md S-1 (setReminder atTime), S-2 (reminders.at_time), S-3 (reminder_first_seen).
import { SCHEMA_VERSION } from "../src/persistence/schema.ts";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import {
  L, U, TICK, MIN, setTz, harness, wholeDay, setRem, useClock, dumpSynced, cleanupDevices, guardProcess, loadRuntimeFactory, type Harness,
} from "./helpers/stepb_helpers.ts";
import { renderNotification } from "../src/application/reminder_engine.ts";
import { openDatabase } from "../src/persistence/database.ts";
import type { ScheduledFire } from "../src/application/reminder_engine.ts";

guardProcess();
afterAll(() => { cleanupDevices(); });
const TZ0 = process.env.TZ;
afterEach(() => { if (TZ0 === undefined) delete process.env.TZ; else process.env.TZ = TZ0; });

// ---------------------------------------------------------------------------------------------
describe("B1 whole-day reminder fires once, the day before, at at_time, in the device's own zone", () => {
  test("B1: Europe/Berlin, at_time 20:00 -> exactly once at 2027-01-25 20:00, ON TIME, label is the date only", async () => {
    setTz("Europe/Berlin");
    const h = harness("B1a", L(2027, 1, 25, 19, 0));
    const e = wholeDay(h, "Birthday", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 0));
    expect(h.delivered, "exactly one notification").toHaveLength(1);
    expect(h.delivered[0]!.fire_at_ms).toBe(U(2027, 1, 25, 19, 0));
    expect(h.delivered[0]!.missed, "ON TIME").toBe(false);
    expect(renderNotification(h.delivered[0]!).body).toBe("Starts 2027-01-26");
    h.run(rt, L(2027, 1, 26, 12, 0));
    expect(h.delivered, "still once").toHaveLength(1);
  });

  test("B1: a custom time (21:30) is honoured", async () => {
    setTz("Europe/Berlin");
    const h = harness("B1b", L(2027, 1, 25, 20, 0));
    const e = wholeDay(h, "Birthday", 2027, 1, 26);
    setRem(h, e.id, "21:30");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 23, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 20, 30)]);
  });

  test("B1: floating whole-day event: the same appointment fires at 20:00 of EACH device's own zone (Tokyo)", async () => {
    setTz("Asia/Tokyo");
    const h = harness("B1c", L(2027, 1, 25, 19, 0));
    const e = wholeDay(h, "Birthday", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 11, 0)]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B2 (decision 2d) a reminder without a time counts as 20:00 at fire time; nothing is written", () => {
  test("B2: at_time NULL fires at 20:00 the day before; rows and change log are byte-identical; explicit 20:00 later does not ring again", async () => {
    setTz("Europe/Berlin");
    const h = harness("B2", L(2027, 1, 25, 19, 0));
    const e = wholeDay(h, "Birthday", 2027, 1, 26);
    setRem(h, e.id, undefined); // no time chosen
    const row = h.dev.db.prepare("SELECT at_time FROM reminders WHERE entity_id = ?").get(e.id) as { at_time: string | null };
    expect(row.at_time, "no time stored").toBeNull();
    const before = dumpSynced(h.dev);
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 0));
    expect(h.delivered, "rings once").toHaveLength(1);
    expect(h.delivered[0]!.fire_at_ms).toBe(U(2027, 1, 25, 19, 0));
    expect(h.delivered[0]!.missed).toBe(false);
    expect(dumpSynced(h.dev), "no row, no change record written by the engine (no backfill)").toBe(before);
    const key = h.delivered[0]!.key;

    setRem(h, e.id, "20:00"); // explicit 20:00 afterwards: same schedule key
    h.clock.now = L(2027, 1, 25, 21, 5);
    h.run(rt, L(2027, 1, 25, 22, 0));
    expect(h.delivered, "no second ring after an explicit 20:00").toHaveLength(1);
    const rt2 = await h.start(); // and not after a restart either
    rt2.tick();
    h.run(rt2, L(2027, 1, 25, 22, 30));
    expect(h.delivered).toHaveLength(1);
    expect(h.localRows().map((r) => r.schedule_key)).toEqual([key]);
  });

  test("B2: the schedule key of the null-time reminder equals the key of an explicit 20:00 (two identical devices' keys)", async () => {
    setTz("Europe/Berlin");
    const a = harness("B2n", L(2027, 1, 25, 19, 0));
    const b = harness("B2x", L(2027, 1, 25, 19, 0));
    const ea = wholeDay(a, "X", 2027, 1, 26); setRem(a, ea.id, undefined);
    const eb = wholeDay(b, "X", 2027, 1, 26); setRem(b, eb.id, "20:00");
    for (const h of [a, b]) { const rt = await h.start(); rt.tick(); h.run(rt, L(2027, 1, 25, 20, 30)); }
    expect(a.delivered).toHaveLength(1);
    expect(b.delivered).toHaveLength(1);
    expect(a.delivered[0]!.fire_at_ms).toBe(b.delivered[0]!.fire_at_ms);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B3 (4a*, case i) first seen after its moment -> never delivered, never 'missed'", () => {
  test("B3: created today after 20:00 -> silent, also after a restart; the first-seen note is persisted", async () => {
    setTz("Europe/Berlin");
    const h = harness("B3a", L(2027, 1, 25, 21, 0));
    const e = wholeDay(h, "Late", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 30));
    expect(h.delivered, "silent").toHaveLength(0);
    const fs = h.firstSeen();
    expect(fs, "this device noted when it first saw the key").toHaveLength(1);
    expect(fs[0]!.first_seen_ms).toBe(L(2027, 1, 25, 21, 0));
    h.clock.now = L(2027, 1, 25, 21, 40);
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, L(2027, 1, 26, 12, 0));
    expect(h.delivered, "silent after the restart too").toHaveLength(0);
    expect(h.firstSeen().find((r) => r.schedule_key === fs[0]!.schedule_key)?.first_seen_ms ?? fs[0]!.first_seen_ms,
      "note survived the restart unchanged").toBe(L(2027, 1, 25, 21, 0));
  });

  test("B3: time edited to a past moment -> new key, silent", async () => {
    setTz("Europe/Berlin");
    const h = harness("B3b", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Edit", 2027, 1, 26);
    setRem(h, e.id, "22:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 20, 30));
    setRem(h, e.id, "19:00"); // already past
    h.run(rt, L(2027, 1, 25, 21, 30));
    expect(h.delivered, "neither the old 22:00 key nor the past 19:00 key rings").toHaveLength(0);
    setRem(h, e.id, "22:30"); // positive control: a moment still ahead does ring (so silence above is not a dead engine)
    h.run(rt, L(2027, 1, 25, 23, 30));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 21, 30)]);
  });

  test("B3: event moved so that the moment is already past -> silent", async () => {
    setTz("Europe/Berlin");
    const h = harness("B3c", L(2027, 1, 25, 21, 0));
    const e = wholeDay(h, "Moved", 2027, 2, 10);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 5));
    h.dev.core.updateEvent(e.id, {
      title: "Moved", description: "", allDay: true,
      startMs: L(2027, 1, 26), endMs: L(2027, 1, 27),
    });
    const other = wholeDay(h, "Control", 2027, 1, 27); // positive control: known before its moment, rings
    setRem(h, other.id, "20:00");
    h.run(rt, L(2027, 1, 26, 21, 0));
    expect(h.delivered.map((f) => f.fire_at_ms), "only the control rings; the moved event stays silent").toEqual([U(2027, 1, 26, 19, 0)]);
  });

  test("B3 control: first seen 10 s after the moment (inside the 30 s margin) -> still delivered", async () => {
    setTz("Europe/Berlin");
    const h = harness("B3d", L(2027, 1, 25, 20, 0, 10));
    const e = wholeDay(h, "Margin", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 20, 5));
    expect(h.delivered, "delivered once (label follows Step A B.3: fire time is before the service start)").toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B4 (4a*, case ii) known before the moment, device off -> Step A missed rule", () => {
  test("B4: known a week before, service off over the moment, restarted at 22:00 -> once, MISSED, original time", async () => {
    setTz("Europe/Berlin");
    const h = harness("B4a", L(2027, 1, 20, 10, 0));
    const e = wholeDay(h, "Known", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt1 = await h.start();
    rt1.tick();
    expect(h.firstSeen(), "known before its moment: NO note (C.6 'When a note is written')").toHaveLength(0);
    h.clock.now = L(2027, 1, 25, 22, 0); // the device was off over 20:00
    const rt2 = await h.start();
    rt2.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.missed).toBe(true);
    expect(h.delivered[0]!.fire_at_ms, "original time").toBe(U(2027, 1, 25, 19, 0));
    expect(renderNotification(h.delivered[0]!).body).toBe("Was due 2027-01-26");
    h.run(rt2, L(2027, 1, 25, 23, 0));
    expect(h.delivered, "once").toHaveLength(1);
    expect(h.firstSeen(), "restart and tick wrote no note").toHaveLength(0);
  });

  test("B4: checks paused 19:58 -> 20:05 over a 20:00 moment -> delivered once, MISSED", async () => {
    setTz("Europe/Berlin");
    const h = harness("B4b", L(2027, 1, 25, 19, 0));
    const e = wholeDay(h, "Sleep", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 19, 58));
    expect(h.delivered).toHaveLength(0);
    h.clock.now = L(2027, 1, 25, 20, 5);
    rt.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.missed).toBe(true);
    expect(h.delivered[0]!.fire_at_ms).toBe(U(2027, 1, 25, 19, 0));
    h.run(rt, L(2027, 1, 25, 20, 30));
    expect(h.delivered).toHaveLength(1);
  });

  test("B4: after the whole-day event has ended -> discarded, and its first-seen note is removed", async () => {
    setTz("Europe/Berlin");
    const h = harness("B4c", L(2027, 1, 25, 21, 0)); // created after its moment: a LATE key, so it has a note
    const e = wholeDay(h, "Over", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt1 = await h.start();
    rt1.tick();
    expect(h.firstSeen(), "late key: one note").toHaveLength(1);
    h.clock.now = L(2027, 1, 27, 9, 0);
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, L(2027, 1, 27, 10, 0));
    expect(h.delivered).toHaveLength(0);
    expect(h.firstSeen(), "records removed once the occurrence ended").toHaveLength(0);
  });

  test("B4: fire time 10 s after service start (first check at 30 s) -> ON TIME", async () => {
    setTz("Europe/Berlin");
    const h = harness("B4d", L(2027, 1, 25, 19, 59, 50));
    const e = wholeDay(h, "Ten", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    expect(h.delivered).toHaveLength(0);
    h.clock.now += TICK;
    rt.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.missed).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B5 editing the time after it fired (C.7)", () => {
  async function fired(tag: string) {
    setTz("Europe/Berlin");
    const h = harness(tag, L(2027, 1, 25, 19, 0));
    const e = wholeDay(h, "Edit", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 20, 30));
    expect(h.delivered, "rang at 20:00").toHaveLength(1);
    return { h, e, rt };
  }
  test("B5: a later time rings again once at the new time", async () => {
    const { h, e, rt } = await fired("B5a");
    setRem(h, e.id, "22:00");
    h.run(rt, L(2027, 1, 25, 23, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 19, 0), U(2027, 1, 25, 21, 0)]);
    expect(h.delivered[1]!.missed).toBe(false);
  });
  test("B5: an earlier (already past) time stays silent", async () => {
    const { h, e, rt } = await fired("B5b");
    setRem(h, e.id, "19:00");
    h.run(rt, L(2027, 1, 26, 10, 0));
    expect(h.delivered).toHaveLength(1);
  });
  test("B5: setting it back to the time that already rang adds no second notification", async () => {
    const { h, e, rt } = await fired("B5c");
    setRem(h, e.id, "22:00");
    h.clock.now = L(2027, 1, 25, 20, 40);
    setRem(h, e.id, "20:00");
    h.run(rt, L(2027, 1, 25, 23, 0));
    expect(h.delivered).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B6 timed <-> whole-day flip (C.8)", () => {
  test("B6: timed -> whole-day: no at_time, counts as 20:00 on the day before; the old timed moment does not ring", async () => {
    setTz("Europe/Berlin");
    const h = harness("B6a", L(2027, 1, 25, 18, 0));
    const e = h.dev.core.createEvent({ title: "Flip", description: "", startMs: L(2027, 1, 26, 10), endMs: L(2027, 1, 26, 11), allDay: false });
    setRem(h, e.id, undefined, 0); // at start
    const rt = await h.start();
    rt.tick();
    h.dev.core.updateEvent(e.id, { title: "Flip", description: "", allDay: true, startMs: L(2027, 1, 26), endMs: L(2027, 1, 27) });
    h.run(rt, L(2027, 1, 26, 12, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 19, 0)]);
  });

  test("B6: whole-day -> timed: a stale at_time stays in the row but never rings; saving with Remind me clears it", async () => {
    setTz("Europe/Berlin");
    const h = harness("B6b", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Flip", 2027, 1, 26);
    setRem(h, e.id, "21:30");
    const rt = await h.start();
    rt.tick();
    h.dev.core.updateEvent(e.id, { title: "Flip", description: "", allDay: false, startMs: L(2027, 1, 26, 10), endMs: L(2027, 1, 26, 11) });
    const row = h.dev.db.prepare("SELECT at_time FROM reminders WHERE entity_id = ?").get(e.id) as { at_time: string | null };
    expect(row.at_time, "stays in the row, ignored").toBe("21:30");
    h.run(rt, L(2027, 1, 26, 9, 0));
    expect(h.delivered, "nothing at the stale 21:30 of the day before").toHaveLength(0);
    h.run(rt, L(2027, 1, 26, 10, 30));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([L(2027, 1, 26, 10)]);
    setRem(h, e.id, undefined, 0); // dialog save without at_time
    const row2 = h.dev.db.prepare("SELECT at_time FROM reminders WHERE entity_id = ?").get(e.id) as { at_time: string | null };
    expect(row2.at_time, "member_update without at_time clears it").toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe("B10 calendar-date arithmetic for 'day before' (DST); fails on the old 'start minus 24 h' formula", () => {
  test("B10 sanity: the old formula really lands on the wrong date after a spring-forward (documents the trap)", () => {
    setTz("America/New_York");
    const start = L(2027, 3, 15); // midnight, the day after the 2027-03-14 spring-forward
    const old = new Date(start - 86_400_000);
    expect(`${old.getFullYear()}-${old.getMonth() + 1}-${old.getDate()}`).toBe("2027-3-13");
  });

  const cases: Array<[string, string, [number, number, number], number]> = [
    ["America/New_York", "day after spring-forward", [2027, 3, 15], U(2027, 3, 15, 0, 0)],      // 03-14 20:00 EDT
    ["America/New_York", "spring-forward day itself", [2027, 3, 14], U(2027, 3, 14, 1, 0)],    // 03-13 20:00 EST
    ["America/New_York", "day after fall-back", [2027, 11, 8], U(2027, 11, 8, 1, 0)],          // 11-07 20:00 EST
    ["America/New_York", "fall-back day itself", [2027, 11, 7], U(2027, 11, 7, 0, 0)],         // 11-06 20:00 EDT
    ["Europe/Berlin", "day after spring-forward", [2027, 3, 29], U(2027, 3, 28, 18, 0)],       // 03-28 20:00 CEST
    ["Europe/Berlin", "spring-forward day itself", [2027, 3, 28], U(2027, 3, 27, 19, 0)],      // 03-27 20:00 CET
    ["Europe/Berlin", "day after fall-back", [2027, 11, 1], U(2027, 10, 31, 19, 0)],           // 10-31 20:00 CET
    ["Europe/Berlin", "fall-back day itself", [2027, 10, 31], U(2027, 10, 30, 18, 0)],         // 10-30 20:00 CEST
  ];
  for (const [tz, label, [y, mo, d], expected] of cases) {
    test(`B10: ${tz}, event on the ${label} -> fires once at 20:00 of the previous calendar date`, async () => {
      setTz(tz);
      const h = harness("B10", expected - 3 * 3_600_000);
      const e = wholeDay(h, "Dst", y, mo, d);
      setRem(h, e.id, "20:00");
      const rt = await h.start();
      rt.tick();
      h.run(rt, expected + 2 * 3_600_000);
      expect(h.delivered, "exactly one notification").toHaveLength(1);
      expect(h.delivered[0]!.fire_at_ms).toBe(expected);
      expect(h.delivered[0]!.missed).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("B11 gap / ambiguous wall times (C.4) and a zone change mid-run", () => {
  test("B11: 02:30 on the Berlin spring-forward day does not exist -> moves forward by the gap (03:30 CEST)", async () => {
    setTz("Europe/Berlin");
    const exp = U(2027, 3, 28, 1, 30);
    const h = harness("B11a", exp - 3 * 3_600_000);
    const e = wholeDay(h, "Gap", 2027, 3, 29);
    setRem(h, e.id, "02:30");
    const rt = await h.start();
    rt.tick();
    h.run(rt, exp + 2 * 3_600_000);
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([exp]);
  });
  test("B11: 02:30 on the Berlin fall-back day occurs twice -> the first occurrence (CEST) is used", async () => {
    setTz("Europe/Berlin");
    const exp = U(2027, 10, 31, 0, 30);
    const h = harness("B11b", exp - 3 * 3_600_000);
    const e = wholeDay(h, "Twice", 2027, 11, 1);
    setRem(h, e.id, "02:30");
    const rt = await h.start();
    rt.tick();
    h.run(rt, exp + 3 * 3_600_000);
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([exp]);
  });
  test("B11: zone change while the service runs -> the schedule is rebuilt in the new zone", async () => {
    setTz("Europe/Berlin");
    const h = harness("B11c", U(2027, 1, 25, 10, 0));
    const e = wholeDay(h, "Travel", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    h.run(rt, U(2027, 1, 25, 10, 30));
    setTz("Asia/Tokyo"); // device moved: 20:00 Tokyo is 11:00 UTC
    h.run(rt, U(2027, 1, 25, 12, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 11, 0)]);
    h.run(rt, U(2027, 1, 25, 20, 0)); // the old Berlin instant (19:00 UTC) must not ring
    expect(h.delivered).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B12 recurring whole-day series (C.9)", () => {
  const seriesOf = (h: Harness): string => h.dev.core.listSeries()[0]!.seriesId;

  test("B12: daily x3: each occurrence once at its own day-before 20:00; restarts change nothing; keys name the occurrence", async () => {
    setTz("Europe/Berlin");
    const m1 = U(2027, 1, 25, 19, 0), m2 = U(2027, 1, 26, 19, 0), m3 = U(2027, 1, 27, 19, 0);
    const h = harness("B12a", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Daily", 2027, 1, 26, "FREQ=DAILY;COUNT=3");
    setRem(h, e.id, "20:00");
    const rt1 = await h.start();
    rt1.tick();
    h.around(rt1, m1);
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([m1]);
    h.clock.now = m1 + 3_600_000;
    const rt2 = await h.start(); // restart between occurrences
    rt2.tick();
    h.run(rt2, m1 + 2 * 3_600_000);
    expect(h.delivered, "occurrence 1 does not ring again").toHaveLength(1);
    h.around(rt2, m2);
    expect(h.delivered.map((f) => f.fire_at_ms), "occurrence 1 delivered does not suppress occurrence 2").toEqual([m1, m2]);
    const rt3 = await h.start();
    rt3.tick();
    h.around(rt3, m3);
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([m1, m2, m3]);
    expect(new Set(h.delivered.map((f) => f.key)).size).toBe(3);
    for (const f of h.delivered) expect(f.key, "key identifies one occurrence").toContain("#");
    h.run(rt3, m3 + 2 * 86_400_000);
    expect(h.delivered).toHaveLength(3);
  });

  test("B12: weekly: each occurrence once at its own day-before", async () => {
    setTz("Europe/Berlin");
    const h = harness("B12b", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Weekly", 2027, 1, 26, "FREQ=WEEKLY;BYDAY=TU;COUNT=3");
    setRem(h, e.id, "20:00");
    const rt = await h.start();
    rt.tick();
    for (const day of [25, 32, 39]) h.around(rt, U(2027, 1, day, 19, 0)); // Jan 25, Feb 1, Feb 8
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 19, 0), U(2027, 2, 1, 19, 0), U(2027, 2, 8, 19, 0)]);
  });

  test("B12: a cancelled occurrence is silent, the others ring", async () => {
    setTz("Europe/Berlin");
    const h = harness("B12c", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Daily", 2027, 1, 26, "FREQ=DAILY;COUNT=3");
    setRem(h, e.id, "20:00");
    h.dev.core.updateOccurrence(seriesOf(h), "20270127T000000", { cancelled: true });
    const rt = await h.start();
    rt.tick();
    for (const day of [25, 26, 27]) h.around(rt, U(2027, 1, day, 19, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 19, 0), U(2027, 1, 27, 19, 0)]);
  });

  test("B12: a moved occurrence uses its new date", async () => {
    setTz("Europe/Berlin");
    const h = harness("B12d", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "Daily", 2027, 1, 26, "FREQ=DAILY;COUNT=3");
    setRem(h, e.id, "20:00");
    // daily COUNT=3 from 26 Jan = 26, 27, 28 Jan; the occurrence of 27 Jan is moved to 30 Jan.
    // Day-before moments: 25 Jan (occ 26), 27 Jan (occ 28), 29 Jan (moved occ 30); nothing on 26 Jan.
    h.dev.core.updateOccurrence(seriesOf(h), "20270127T000000", { start_wall: "2027-01-30T00:00" });
    const rt = await h.start();
    rt.tick();
    for (const day of [25, 26, 27, 28, 29]) h.around(rt, U(2027, 1, day, 19, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 19, 0), U(2027, 1, 27, 19, 0), U(2027, 1, 29, 19, 0)]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B16 (5a*) yearly whole-day appointment rings in years 1, 2 and 3 across clock changes", () => {
  // [zone, month, day, expected UTC instants of the three day-before 20:00 moments]
  const cases: Array<[string, number, number, number[]]> = [
    ["Europe/Berlin", 3, 27, [U(2027, 3, 26, 19, 0), U(2028, 3, 26, 18, 0), U(2029, 3, 26, 18, 0)]],     // CET, CEST, CEST
    ["Europe/Berlin", 10, 30, [U(2027, 10, 29, 18, 0), U(2028, 10, 29, 19, 0), U(2029, 10, 29, 19, 0)]], // CEST, CET (fall-back day), CET
    ["America/New_York", 3, 12, [U(2027, 3, 12, 1, 0), U(2028, 3, 12, 1, 0), U(2029, 3, 12, 0, 0)]],     // EST, EST, EDT (spring-forward day 2029)
    ["America/New_York", 11, 5, [U(2027, 11, 5, 0, 0), U(2028, 11, 5, 0, 0), U(2029, 11, 5, 1, 0)]],     // EDT, EDT, EST (fall-back day 2029)
  ];
  for (const [tz, mo, d, exp] of cases) {
    test(`B16: ${tz} yearly ${mo}/${d}: one notification per year at its own local 20:00, restart between years`, async () => {
      setTz(tz);
      const h = harness("B16", L(2027, 1, 10, 9, 0));
      const e = wholeDay(h, "Yearly", 2027, mo, d, "FREQ=YEARLY");
      setRem(h, e.id, "20:00");
      let rt = await h.start();
      rt.tick();
      const seenKeys: string[] = [];
      for (let i = 0; i < 3; i++) {
        const year = 2027 + i;
        h.clock.now = exp[i]! - 2 * 86_400_000;
        rt = await h.start(); // service restart before each year
        rt.tick();
        if (i > 0) {
          const rows = h.localRows().map((r) => r.schedule_key);
          expect(rows, `year ${year - 1} record removed after it ended`).not.toContain(seenKeys[i - 1]);
          expect(h.firstSeen().map((r) => r.schedule_key), `year ${year - 1} first-seen note removed`).not.toContain(seenKeys[i - 1]);
        }
        h.around(rt, exp[i]!);
        expect(h.delivered, `year ${year}: one new notification`).toHaveLength(i + 1);
        const f = h.delivered[i]!;
        expect(f.fire_at_ms).toBe(exp[i]);
        expect(f.missed).toBe(false);
        expect(renderNotification(f).body).toBe(`Starts ${year}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
        seenKeys.push(f.key);
        const rtAgain = await h.start(); // restart right after: no repeat
        rtAgain.tick();
        h.run(rtAgain, exp[i]! + 3_600_000);
        expect(h.delivered, `year ${year}: no repeat after a restart`).toHaveLength(i + 1);
      }
      expect(new Set(seenKeys).size).toBe(3);
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("B17-guard (regression guard, passes today and must keep passing): a LOCALLY created late timed reminder stays silent", () => {
  test("B17-guard: reminder created after its fire moment on this device -> never delivered (smoke-test rule of 2026-09-03)", async () => {
    setTz("Europe/Berlin");
    const now = Date.now(); // real clock: this device's own HLC is also 'now'
    const h = harness("B17g", now);
    const e = h.dev.core.createEvent({ title: "Late", description: "", startMs: now - 10 * MIN, endMs: now + 50 * MIN, allDay: false });
    setRem(h, e.id, undefined, 15); // fire moment = now - 25 min, already past when configured
    const rt = await h.start();
    rt.tick();
    h.run(rt, now + 3 * MIN);
    expect(h.delivered).toHaveLength(0);
  });
});

// =============================================================================================
// Added after the owner's approval of 2026-11-24 (C.3 whole-day ignores minutes_before; C.6 note written
// when the change is APPLIED, never by a rebuild/tick/restart; no note = seen long ago; series notes).
// The engine harness freezes Date.now() to the simulated clock (helpers: useClock), because the apply-time
// note is read from Date.now() (SEAMS S-3 / S-4).
// =============================================================================================
const noteOf = (h: Harness): Record<string, number> => Object.fromEntries(h.firstSeen().map((r) => [r.schedule_key, r.first_seen_ms]));

describe("B18 (C.3) minutes_before is IGNORED for whole-day reminders: the moment is the time the dialog shows", () => {
  test("B18: a timed reminder with 15 minutes flipped to whole-day still fires at exactly 20:00 the day before (not 19:45)", async () => {
    setTz("Europe/Berlin");
    const h = harness("B18a", L(2027, 1, 25, 18, 0));
    const e = h.dev.core.createEvent({ title: "Flip15", description: "", startMs: L(2027, 1, 26, 10), endMs: L(2027, 1, 26, 11), allDay: false });
    setRem(h, e.id, undefined, 15);
    const rt = await h.start();
    rt.tick();
    h.dev.core.updateEvent(e.id, { title: "Flip15", description: "", allDay: true, startMs: L(2027, 1, 26), endMs: L(2027, 1, 27) });
    const row = h.dev.db.prepare("SELECT minutes_before FROM reminders WHERE entity_id = ?").get(e.id) as { minutes_before: number };
    expect(row.minutes_before, "precondition: the 15 minutes are kept in the row").toBe(15);
    h.run(rt, L(2027, 1, 26, 12, 0));
    expect(h.delivered.map((f) => f.fire_at_ms), "exactly one, at 20:00 Berlin (19:00 UTC)").toEqual([U(2027, 1, 25, 19, 0)]);
    expect(h.delivered[0]!.missed).toBe(false);
  });
  test("B18: a whole-day reminder written with minutes_before 15 and at_time 21:30 fires at exactly 21:30, not 21:15", async () => {
    setTz("Europe/Berlin");
    const h = harness("B18b", L(2027, 1, 25, 20, 0));
    const e = wholeDay(h, "Direct15", 2027, 1, 26);
    setRem(h, e.id, "21:30", 15);
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 23, 0));
    expect(h.delivered.map((f) => f.fire_at_ms)).toEqual([U(2027, 1, 25, 20, 30)]);
    expect(h.delivered[0]!.missed).toBe(false);
  });
});

describe("B19 (C.6) a restart between arrival and the moment: ON TIME if the restart ends before it, MISSED if after; the note never changes", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    const setup = async (tag: string) => {
      setTz("Europe/Berlin");
      const h = harness(tag, L(2027, 1, 25, 18, 0)); // the change is applied now (clock 18:00)
      const e = kind === "whole-day"
        ? wholeDay(h, "Rst", 2027, 1, 26)
        : h.dev.core.createEvent({ title: "Rst", description: "", startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0), allDay: false });
      if (kind === "whole-day") setRem(h, e.id, "20:00"); else setRem(h, e.id, undefined, 15); // moment 20:00 Berlin both
      const noteBefore = noteOf(h);
      expect(Object.keys(noteBefore), "moment still ahead at apply: NO note").toHaveLength(0);
      const rt1 = await h.start();
      rt1.tick();
      return { h, noteBefore };
    };
    test(`B19: ${kind}: restart ends at 19:30 (before the moment 20:00) -> fires ON TIME; note unchanged`, async () => {
      const { h, noteBefore } = await setup(`B19a${kind}`);
      h.clock.now = L(2027, 1, 25, 19, 30);
      const rt2 = await h.start();
      rt2.tick();
      h.run(rt2, L(2027, 1, 25, 20, 30));
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[U(2027, 1, 25, 19, 0), false]]);
      expect(noteOf(h), "first_seen unchanged by the restart").toEqual(noteBefore);
    });
    test(`B19: ${kind}: device down over the moment, restart ends at 20:30 -> shown as MISSED once (not silent); note unchanged`, async () => {
      const { h, noteBefore } = await setup(`B19b${kind}`);
      h.clock.now = L(2027, 1, 25, 20, 30);
      const rt2 = await h.start();
      rt2.tick();
      h.run(rt2, L(2027, 1, 25, 20, 40));
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[U(2027, 1, 25, 19, 0), true]]);
      expect(noteOf(h), "first_seen unchanged by the restart").toEqual(noteBefore);
    });
  }
});

describe("B20 (C.6) a key with NO note counts as seen long ago; the runtime never writes a note", () => {
  test("B20: note row removed -> after the moment passed while down: MISSED (not silent); tick/restart write no note", async () => {
    setTz("Europe/Berlin");
    const h = harness("B20", L(2027, 1, 25, 18, 0));
    const e = wholeDay(h, "NoNote", 2027, 1, 26);
    setRem(h, e.id, "20:00");
    h.dev.db.prepare("DELETE FROM reminder_first_seen").run(); // as if the reminder pre-dates the note table
    h.clock.now = L(2027, 1, 25, 22, 0);
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 22, 10));
    expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[U(2027, 1, 25, 19, 0), true]]);
    expect(h.firstSeen(), "neither rebuild nor tick wrote a note").toHaveLength(0);
  });
  test("B20: no note and the moment is still ahead -> rings ON TIME after a restart", async () => {
    setTz("Europe/Berlin");
    const h = harness("B20b", L(2027, 1, 25, 18, 0));
    const e = h.dev.core.createEvent({ title: "NoNoteT", description: "", startMs: L(2027, 1, 25, 21, 0), endMs: L(2027, 1, 25, 22, 0), allDay: false });
    setRem(h, e.id, undefined, 60);
    h.dev.db.prepare("DELETE FROM reminder_first_seen").run();
    h.clock.now = L(2027, 1, 25, 19, 0);
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 25, 21, 10));
    expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[L(2027, 1, 25, 20, 0), false]]);
    expect(h.firstSeen()).toHaveLength(0);
  });
});

describe("B21 (C.6/C.13) a note is written IN THE APPLY TRANSACTION, only for a reminder time that appears LATE; no runtime involved", () => {
  test("B21: future moments write no note; a late whole-day and a late running timed edit write one each at the edit's clock; re-saving does not overwrite", () => {
    setTz("Europe/Berlin");
    const h = harness("B21", L(2027, 1, 25, 18, 0));
    const w = wholeDay(h, "W", 2027, 1, 26);
    setRem(h, w.id, "20:00"); // moment 20:00 still ahead
    const t = h.dev.core.createEvent({ title: "T", description: "", startMs: L(2027, 1, 26, 10), endMs: L(2027, 1, 26, 11), allDay: false });
    setRem(h, t.id, undefined, 15); // moment 09:45 tomorrow, ahead
    expect(h.firstSeen(), "nothing late yet: no note").toHaveLength(0);
    h.clock.now = L(2027, 1, 25, 21, 0);
    const w2 = wholeDay(h, "W2", 2027, 1, 26);
    setRem(h, w2.id, "20:00"); // created after its moment: late
    h.clock.now = L(2027, 1, 26, 10, 30);
    const t2 = h.dev.core.createEvent({ title: "T2", description: "", startMs: L(2027, 1, 26, 10, 15), endMs: L(2027, 1, 26, 11), allDay: false });
    setRem(h, t2.id, undefined, 15); // moment 10:00 passed, appointment running
    const n1 = h.firstSeen();
    expect(n1.map((r) => [r.event_id, r.first_seen_ms]).sort()).toEqual(
      [[w2.id, L(2027, 1, 25, 21, 0)], [t2.id, L(2027, 1, 26, 10, 30)]].sort());
    h.clock.now = L(2027, 1, 26, 10, 40);
    setRem(h, t2.id, undefined, 15); // same key again
    expect(noteOf(h), "never overwritten, none added").toEqual(Object.fromEntries(n1.map((r) => [r.schedule_key, r.first_seen_ms])));
  });
});

describe("B22 (D.4/C.6) upgrade 12 -> 13: no note rows are created; future reminders fire on time, one that passed while the app was down is MISSED", () => {
  test("B22: schema-12 database with whole-day (no time / with minutes_before) and timed reminders", async () => {
    setTz("Europe/Berlin");
    const h = harness("B22", L(2027, 1, 20, 10, 0));
    const w1 = wholeDay(h, "W1-future", 2027, 1, 26); setRem(h, w1.id, undefined);          // moment 25 Jan 20:00
    const w2 = wholeDay(h, "W2-minutes", 2027, 1, 26); setRem(h, w2.id, undefined, 15);     // 15 ignored: 25 Jan 20:00
    const t1 = h.dev.core.createEvent({ title: "T1-future", description: "", startMs: L(2027, 1, 25, 14), endMs: L(2027, 1, 25, 15), allDay: false });
    setRem(h, t1.id, undefined, 15);                                                         // 13:45
    const p1 = h.dev.core.createEvent({ title: "P1-whole-passed", description: "", startMs: L(2027, 1, 24), endMs: L(2027, 1, 27), allDay: true });
    setRem(h, p1.id, undefined);                                                             // moment 23 Jan 20:00, event runs till 27 Jan
    const p2 = h.dev.core.createEvent({ title: "P2-timed-passed", description: "", startMs: L(2027, 1, 25, 9), endMs: L(2027, 1, 25, 12), allDay: false });
    setRem(h, p2.id, undefined, 15);                                                         // 08:45, still running at 10:00
    h.dev.db.close();
    const path = h.dev.dir + "/tide.db";
    const raw = new Database(path);
    raw.exec("DROP TABLE IF EXISTS reminder_first_seen");
    if ((raw.prepare("PRAGMA table_info(reminders)").all() as Array<{ name: string }>).some((c) => c.name === "at_time")) raw.exec("ALTER TABLE reminders DROP COLUMN at_time");
    raw.prepare("UPDATE schema_version SET version = 12").run();
    raw.close();

    const db = openDatabase({ path }); // the migration under test
    try {
      expect((db.prepare("SELECT version FROM schema_version").get() as { version: number }).version).toBe(SCHEMA_VERSION);
      expect((db.prepare("SELECT COUNT(*) n FROM reminder_first_seen").get() as { n: number }).n, "the migration inserts no notes").toBe(0);
      const delivered: ScheduledFire[] = [];
      const clock = { now: L(2027, 1, 25, 10, 0) };
      h.clock.now = clock.now; useClock(h);
      const create = await loadRuntimeFactory();
      const rt = create({ db, now: () => { return h.clock.now; }, deliver: (f: ScheduledFire, cb: (ok: boolean) => void) => { delivered.push(f); cb(true); }, log: () => {} });
      rt.tick();
      expect(delivered.map((f) => [f.fire_at_ms, f.missed]).sort(), "the two passed reminders are MISSED at once").toEqual(
        [[U(2027, 1, 23, 19, 0), true], [U(2027, 1, 25, 7, 45), true]].sort());
      while (h.clock.now < L(2027, 1, 25, 21, 0)) { h.clock.now += TICK; rt.tick(); }
      const onTime = delivered.filter((f) => !f.missed).map((f) => f.fire_at_ms).sort();
      expect(onTime, "future ones on time (T1 13:45; both whole-day at 20:00)").toEqual(
        [U(2027, 1, 25, 12, 45), U(2027, 1, 25, 19, 0), U(2027, 1, 25, 19, 0)].sort());
      expect(delivered, "nothing silenced, nothing doubled").toHaveLength(5);
      expect((db.prepare("SELECT COUNT(*) n FROM reminder_first_seen").get() as { n: number }).n, "the runtime wrote no note").toBe(0);
    } finally { db.close(); }
  });
});

describe("B27 (C.6 Recurring series) a late series change: ONLY the occurrence whose reminder time passed and that has not ended gets a note", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    test(`B27: ${kind} daily series applied after today's moment: exactly ONE note (today's occurrence, at the apply time); today silent, next occurrence ON TIME; restart changes nothing`, async () => {
      setTz("Europe/Berlin");
      const nowMs = L(2027, 3, 1, 21, 10);
      const h = harness(`B27${kind}`, nowMs); // today's moment (20:00 / 20:45) has passed, timed event runs till 22:00
      const e = kind === "whole-day"
        ? wholeDay(h, "Ser", 2027, 3, 2, "FREQ=DAILY")
        : h.dev.core.createEvent({ title: "Ser", description: "", startMs: L(2027, 3, 1, 21), endMs: L(2027, 3, 1, 22), allDay: false, recurrenceRule: "FREQ=DAILY" });
      if (kind === "whole-day") setRem(h, e.id, "20:00"); else setRem(h, e.id, undefined, 15);
      const notes = h.firstSeen();
      expect(notes, "exactly one note: the occurrence whose time already passed").toHaveLength(1);
      expect(notes[0]!.first_seen_ms).toBe(nowMs);
      expect(notes[0]!.schedule_key, "key names today's occurrence").toContain(kind === "whole-day" ? "#20270302T000000" : "#20270301T210000");
      expect(notes[0]!.ends_at_ms, "removal at the occurrence's end").toBe(kind === "whole-day" ? L(2027, 3, 3) : L(2027, 3, 1, 22));
      const before = noteOf(h);
      const rt1 = await h.start();
      rt1.tick();
      h.run(rt1, nowMs + 10 * MIN);
      expect(h.delivered, "today's occurrence is silent (not on time, not missed)").toHaveLength(0);
      expect(noteOf(h), "tick wrote nothing").toEqual(before);
      const next = kind === "whole-day" ? L(2027, 3, 2, 20, 0) : L(2027, 3, 2, 20, 45);
      h.clock.now = next - 40_000;
      const rt2 = await h.start();
      rt2.tick();
      h.run(rt2, next + 60_000);
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed]), "the next occurrence rings once, ON TIME").toEqual([[next, false]]);
      for (const [k, v] of Object.entries(noteOf(h))) expect(before[k], `note ${k} was not written or changed by the restart`).toBe(v);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// New after the owner's rewrite of C.6 "When a note is written" (2026-11-24): a note only for a time that APPEARS
// in the apply, whose moment is already > 30 s past, and whose appointment has not ended.
describe("B28 (C.6 example) switched off before its moment, switched back on after it while the appointment runs -> SILENT, exactly one note", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    const mk = (h: Harness) => kind === "whole-day"
      ? wholeDay(h, "Toggle", 2027, 1, 26)
      : h.dev.core.createEvent({ title: "Toggle", description: "", startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0), allDay: false });
    const set = (h: Harness, id: string, enabled: boolean) => (kind === "whole-day" ? setRem(h, id, "20:00", 0, enabled) : setRem(h, id, undefined, 15, enabled)); // moment 20:00 both
    test(`B28: ${kind}: off at 18:30, on again at 20:30 -> silent, one note at 20:30`, async () => {
      setTz("Europe/Berlin");
      const h = harness(`B28a${kind}`, L(2027, 1, 25, 18, 0));
      const e = mk(h);
      set(h, e.id, true);
      expect(h.firstSeen(), "first save: moment ahead, no note").toHaveLength(0);
      const rt = await h.start();
      rt.tick();
      h.clock.now = L(2027, 1, 25, 18, 30);
      set(h, e.id, false);
      h.clock.now = L(2027, 1, 25, 20, 30);
      set(h, e.id, true);
      const notes = h.firstSeen();
      expect(notes, "exactly one note: the re-appearing key").toHaveLength(1);
      expect(notes[0]!.first_seen_ms).toBe(L(2027, 1, 25, 20, 30));
      rt.tick();
      h.run(rt, L(2027, 1, 25, 22, 0));
      expect(h.delivered, "silent: neither on time nor missed").toHaveLength(0);
      expect(h.firstSeen(), "tick wrote nothing more").toHaveLength(1);
    });
    test(`B28 control: ${kind}: off and on again BEFORE the moment -> no note, fires ON TIME`, async () => {
      setTz("Europe/Berlin");
      const h = harness(`B28b${kind}`, L(2027, 1, 25, 18, 0));
      const e = mk(h);
      set(h, e.id, true);
      const rt = await h.start();
      rt.tick();
      h.clock.now = L(2027, 1, 25, 18, 30);
      set(h, e.id, false);
      h.clock.now = L(2027, 1, 25, 19, 0);
      set(h, e.id, true);
      expect(h.firstSeen(), "time ahead: no note").toHaveLength(0);
      h.run(rt, L(2027, 1, 25, 20, 30));
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[U(2027, 1, 25, 19, 0), false]]);
    });
  }
});

describe("B29 (C.6) a cancelled occurrence restored after its reminder moment, occurrence still running -> SILENT, one note; the next occurrence rings", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    test(`B29: ${kind} daily series`, async () => {
      setTz("Europe/Berlin");
      const h = harness(`B29${kind}`, L(2027, 1, 25, 17, 0));
      const e = kind === "whole-day"
        ? wholeDay(h, "Ser", 2027, 1, 26, "FREQ=DAILY;COUNT=3")
        : h.dev.core.createEvent({ title: "Ser", description: "", startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0), allDay: false, recurrenceRule: "FREQ=DAILY;COUNT=3" });
      const rid = kind === "whole-day" ? "20270126T000000" : "20270125T201500";
      if (kind === "whole-day") setRem(h, e.id, "20:00"); else setRem(h, e.id, undefined, 15); // first moment 20:00 on 25 Jan
      const sid = h.dev.core.listSeries()[0]!.seriesId;
      expect(h.firstSeen(), "all moments ahead: no note").toHaveLength(0);
      h.clock.now = L(2027, 1, 25, 18, 0);
      h.dev.core.updateOccurrence(sid, rid, { cancelled: true });
      expect(h.firstSeen(), "cancelling creates no key and no note").toHaveLength(0);
      const rt = await h.start();
      rt.tick();
      h.clock.now = L(2027, 1, 25, 20, 30);
      h.dev.core.updateOccurrence(sid, rid, { cancelled: false }); // restored after its moment, the occurrence runs
      const notes = h.firstSeen();
      expect(notes, "exactly one note: the restored occurrence").toHaveLength(1);
      expect(notes[0]!.first_seen_ms).toBe(L(2027, 1, 25, 20, 30));
      expect(notes[0]!.schedule_key).toContain("#" + rid);
      rt.tick();
      h.run(rt, L(2027, 1, 25, 22, 0));
      expect(h.delivered, "restored occurrence is silent").toHaveLength(0);
      expect(h.firstSeen(), "while the occurrence still runs (22:00): still the one note").toHaveLength(1);
      h.around(rt, U(2027, 1, 26, 19, 0)); // next occurrence: 20:00 Berlin the next day (timed: its own day too)
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed]), "the next occurrence rings ON TIME").toEqual([[U(2027, 1, 26, 19, 0), false]]);
      // C.6: the note is removed when the occurrence has ended. Timed: ended 23:00 on 25 Jan. Whole-day: the 26 Jan
      // occurrence runs until 27 Jan 00:00, so at 26 Jan 20:00 its note is still there.
      expect(h.firstSeen(), kind === "timed" ? "occurrence ended (23:00): its note is gone" : "whole-day occurrence not ended yet: still the one note")
        .toHaveLength(kind === "timed" ? 0 : 1);
    });
  }
});

describe("B30 (owner's test) moment passed during downtime; a TITLE-ONLY change applied right after start, BEFORE the first check -> no note, still MISSED", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    test(`B30 engine: ${kind}`, async () => {
      setTz("Europe/Berlin");
      const h = harness(`B30${kind}`, L(2027, 1, 25, 18, 0));
      const e = kind === "whole-day"
        ? wholeDay(h, "Old", 2027, 1, 26)
        : h.dev.core.createEvent({ title: "Old", description: "", startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0), allDay: false });
      if (kind === "whole-day") setRem(h, e.id, "20:00"); else setRem(h, e.id, undefined, 15); // moment 20:00, known at 18:00
      expect(h.firstSeen(), "known before its moment: no note").toHaveLength(0);
      h.clock.now = L(2027, 1, 25, 20, 30); // app was down over the moment and starts at 20:30
      const rt = await h.start(); // NO check yet
      h.dev.core.updateEvent(e.id, kind === "whole-day"
        ? { title: "New", description: "", allDay: true, startMs: L(2027, 1, 26), endMs: L(2027, 1, 27) }
        : { title: "New", description: "", allDay: false, startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0) });
      expect(h.firstSeen(), "a title-only change makes no reminder time appear: no note").toHaveLength(0);
      rt.tick(); // first check
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed]), "still MISSED, not silent").toEqual([[U(2027, 1, 25, 19, 0), true]]);
      expect(h.firstSeen()).toHaveLength(0);
    });
  }
});

describe("B31 (C.6) a late edit that makes nothing appear for a FUTURE time (title-only before the moment) -> no note, fires ON TIME", () => {
  for (const kind of ["whole-day", "timed"] as const) {
    test(`B31: ${kind}`, async () => {
      setTz("Europe/Berlin");
      const h = harness(`B31${kind}`, L(2027, 1, 25, 18, 0));
      const e = kind === "whole-day"
        ? wholeDay(h, "Old", 2027, 1, 26)
        : h.dev.core.createEvent({ title: "Old", description: "", startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0), allDay: false });
      if (kind === "whole-day") setRem(h, e.id, "20:00"); else setRem(h, e.id, undefined, 15);
      const rt = await h.start();
      rt.tick();
      h.clock.now = L(2027, 1, 25, 19, 30); // late in the day, still before 20:00
      h.dev.core.updateEvent(e.id, kind === "whole-day"
        ? { title: "New", description: "", allDay: true, startMs: L(2027, 1, 26), endMs: L(2027, 1, 27) }
        : { title: "New", description: "", allDay: false, startMs: L(2027, 1, 25, 20, 15), endMs: L(2027, 1, 25, 23, 0) });
      expect(h.firstSeen(), "nothing appeared: no note").toHaveLength(0);
      h.run(rt, L(2027, 1, 25, 21, 0));
      expect(h.delivered.map((f) => [f.fire_at_ms, f.missed])).toEqual([[U(2027, 1, 25, 19, 0), false]]);
    });
  }
});

describe("n3 applyWithFirstSeen is only valid inside the apply transaction", () => {
  test("n3: applyWithFirstSeen outside a transaction throws, never runs apply, and writes no change, event, reminder or note row", async () => {
    const { applyWithFirstSeen } = await import("../src/persistence/reminder_first_seen.ts");
    setTz("Europe/Berlin");
    const h = harness("n3", L(2027, 1, 25, 21, 0));
    const w = wholeDay(h, "W", 2027, 1, 26);
    const db = h.dev.db;
    const counts = () => ["changes", "events", "reminders", "reminder_first_seen"].map(
      (t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const before = counts();
    expect(db.inTransaction, "precondition: no open transaction").toBe(false);
    const record = {
      change_id: "n3-dev:1", device_id: "n3-dev", local_seq: 1, entity_id: w.id, entity_type: "reminder",
      field_path: "", operation: "upsert", payload: { minutes_before: 0, enabled: true, at_time: "20:00" },
      hlc_timestamp: "0", causality_clock: { "n3-dev": 1 }, schema_version: 1,
    } as unknown as Parameters<typeof applyWithFirstSeen>[1];
    let applyRuns = 0;
    const apply = () => {
      applyRuns++;
      db.prepare("INSERT INTO reminders (member_id, entity_id, minutes_before, updated_hlc, enabled) VALUES (?,?,?,?,1)").run("n3-m", w.id, 0, 1);
    };
    expect(() => applyWithFirstSeen(db, record, apply)).toThrow("applyWithFirstSeen must run inside the apply transaction");
    expect(applyRuns, "apply callback never ran").toBe(0);
    expect(counts(), "no row written in changes/events/reminders/reminder_first_seen").toEqual(before);
  });
});
