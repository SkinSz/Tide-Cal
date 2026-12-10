// Batch B design test 25: MEASUREMENTS that fix the numbers of 2.2.5 (allowance, ceiling), plus the three speed
// checks of test 25. Independent test author. The measurement part (describe "B25 measurement") needs NOTHING from the
// build: it computes the counted bytes per change from real records with the REFERENCE written from the contract text
// (tests/helpers/batchb_ref.ts) and prints a summary. The agreement and speed parts are red until the feature exists.
//
// Fixtures (real instances, real records, nothing invented except the retired clock keys that a long-lived group has):
//   F1  the real 6,000-change fixture: three devices, 2,000 events each, fully synced (as a2 test 6)
//   F2  a 3,001-event calendar-file import with a repeat rule and 5 alarms per event (series + reminder changes)
//   F3  typical and worst-case appointments: long title and notes, a repeating appointment with many overrides
// Clock realism: honest groups carry one clock key per identity ever seen, retired ones included. Every record is
// measured as written (3 keys) and with its clock grown to 5 and to 10 keys (planted retired identities).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { buildSidecar, pairDevices, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { mkDevice, q } from "./helpers/stepb_real.ts";
import { rounds, readyAll, plantChanges, evRec, fakeId, expectCountersExact, hasTable, storedBytes, startAgain, stopKeep, openDb, MiB, Scripted, openSession, trustScripted } from "./helpers/batchb_real.ts";
import { allowanceRule, refCountedBytes, refRecordBytes, stats } from "./helpers/batchb_ref.ts";

const TAG = "batchbmeasure";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } removeBuild(TAG); });

interface Row { change_id: string; device_id: string; local_seq: number; entity_id: string; entity_type: string; field_path: string; operation: string; payload: string; hlc_timestamp: number; causality_clock: string; schema_version: number }
const rowsOf = (d: RealSidecar): Row[] => q<Row>(d, "SELECT * FROM changes ORDER BY device_id, local_seq");
const toRecord = (r: Row, extraKeys: number): any => {
  const clock: Record<string, number> = JSON.parse(r.causality_clock);
  for (let i = Object.keys(clock).length; i < extraKeys; i++) clock[fakeId(`retired${i}`)] = 100 + 17 * i; // a retired identity's last number
  return { change_id: r.change_id, device_id: r.device_id, local_seq: r.local_seq, entity_id: r.entity_id, entity_type: r.entity_type, field_path: r.field_path, operation: r.operation, payload: JSON.parse(r.payload), hlc_timestamp: r.hlc_timestamp, causality_clock: clock, schema_version: r.schema_version };
};
const counted = (rec: any): number => refCountedBytes({ payload: JSON.stringify(rec.payload), causality_clock: JSON.stringify(rec.causality_clock), change_id: rec.change_id, entity_id: rec.entity_id, field_path: rec.field_path });
const KIB = (n: number): string => `${(n / 1024).toFixed(2)} KiB`;

const summary: Record<string, { wire: ReturnType<typeof stats>; counted: ReturnType<typeof stats> }> = {};
function measure(label: string, rows: Row[], keys: number): void {
  const recs = rows.map((r) => toRecord(r, keys));
  const wire = stats(recs.map((r) => refRecordBytes(r)));
  const cnt = stats(recs.map(counted));
  summary[label] = { wire, counted: cnt };
  console.log(`[B25] ${label}: n=${wire.n}  recordBytes min/median/mean/p90/max = ${wire.min}/${wire.median}/${wire.mean}/${wire.p90}/${wire.max}   counted bytes min/median/mean/p90/max = ${cnt.min}/${cnt.median}/${cnt.mean}/${cnt.p90}/${cnt.max}`);
}

let f1: Row[] = [], f2: Row[] = [], f3: Row[] = [];
let worstOwn = 0;

describe("B25 measurement (needs nothing from the build)", () => {
  test("B25 F1: the real 6,000-change fixture, measured with 3 (as written), 5 and 10 clock keys", async () => {
    const [a, b, c] = ["m1a", "m1b", "m1c"].map((n) => mkDevice(n, bundle, all));
    await readyAll([a!, b!, c!]);
    await pairDevices(a!, b!); await pairDevices(b!, c!); await pairDevices(a!, c!);
    for (const d of [a!, b!, c!]) {
      for (let i = 0; i < 2000; i++) {
        const s = Date.UTC(2028, 0, 3 + (i % 300), 8 + (i % 10));
        await d.rpc("create_event", { input: { title: `${d.name} event ${i}`, description: i % 3 === 0 ? `Notes for ${i}: bring the folder and the printed agenda.` : "", startMs: s, endMs: s + 3_600_000, allDay: false } });
      }
    }
    await rounds([[a!, b!], [b!, c!], [a!, c!]], 3);
    f1 = rowsOf(a!);
    expect(f1.length, "setup: about 6,000 changes (plus the calendars)").toBeGreaterThanOrEqual(6000);
    for (const k of [3, 5, 10]) measure(`F1 6,000-change fixture, clock ${k} keys`, f1, k);
  }, 900_000);

  test("B25 F2: a 3,001-event import with a repeat rule and 5 alarms per event, measured with 5 and 10 clock keys", async () => {
    const d = mkDevice("m2", bundle, all);
    await d.ready();
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Batch B measurement//EN"];
    for (let i = 0; i < 3001; i++) {
      const day = 1 + (i % 28), hour = 8 + (i % 10);
      lines.push("BEGIN:VEVENT", `UID:m2-${i}@batchb`, "DTSTAMP:20271101T000000Z",
        `DTSTART:2028${String(1 + (i % 12)).padStart(2, "0")}${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}0000Z`,
        `DTEND:2028${String(1 + (i % 12)).padStart(2, "0")}${String(day).padStart(2, "0")}T${String(hour + 1).padStart(2, "0")}0000Z`,
        `SUMMARY:Imported appointment ${i} with a realistic title`, `DESCRIPTION:Agenda item ${i}. Please bring the documents.`, "RRULE:FREQ=WEEKLY;COUNT=10");
      for (const m of [5, 10, 15, 30, 60]) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", `TRIGGER:-PT${m}M`, "END:VALARM");
      lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR", "");
    const r = await d.rpc("import_ics", { ics_text: lines.join("\r\n") }, 600_000);
    console.log(`[B25] import report: created ${r.report.created.length}, failed ${r.report.failed.length}`);
    f2 = rowsOf(d);
    const perType: Record<string, number> = {};
    for (const x of f2) perType[`${x.entity_type}/${x.operation}`] = (perType[`${x.entity_type}/${x.operation}`] ?? 0) + 1;
    console.log(`[B25] import wrote ${f2.length} changes: ${JSON.stringify(perType)}`);
    expect(r.report.created.length, "setup: the import created the events").toBeGreaterThan(2900);
    expect(f2.length, "setup: series and reminder changes exist besides the events").toBeGreaterThan(6000);
    for (const k of [1, 5, 10]) measure(`F2 3,001-event import (repeat + 5 alarms), clock ${k} keys`, f2, k);
  }, 900_000);

  test("B25 F3: typical and worst-case appointments, a repeating appointment with many overrides, several alarms", async () => {
    const d = mkDevice("m3", bundle, all);
    await d.ready();
    const T = Date.UTC(2028, 5, 5, 9);
    const mk = (title: string, description: string, extra: Record<string, unknown> = {}) => d.rpc("create_event", { input: { title, description, startMs: T, endMs: T + 3_600_000, allDay: false, ...extra } });
    await mk("Dentist", "Bring the insurance card");                                 // typical
    await mk("T".repeat(500), "N".repeat(5000));                                     // worst ASCII (limits of DC-01 3.5)
    await mk("é".repeat(500), "日".repeat(5000));                                     // worst non-ASCII (3 bytes per unit in notes)
    await mk("c\u0001".repeat(250), "\u0001".repeat(5000));                          // worst escaped (6 bytes per control unit)
    const rec = await mk("Weekly review", "Standing meeting", { recurrenceRule: "FREQ=WEEKLY;BYDAY=MO;COUNT=60" });
    const sid = (await d.rpc("list_series"))[0].seriesId as string;
    for (let i = 0; i < 40; i++) {
      const dt = new Date(Date.UTC(2028, 5, 5 + 7 * i, 9));
      const rid = `${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}T090000`;
      await d.rpc("update_occurrence", { series_id: sid, recurrence_id: rid, patch: { title: `Moved review ${i} ${"x".repeat(200)}` } }).catch(() => undefined);
    }
    for (const m of [5, 10, 15, 30, 60]) await d.rpc("set_reminder", { event_id: rec.id ?? rec.event_id, minutes_before: m, enabled: true }).catch(() => undefined);
    f3 = rowsOf(d);
    for (const k of [5, 10]) measure(`F3 typical and worst-case appointments, clock ${k} keys`, f3, k);
    const own = f3.map((r) => refRecordBytes(toRecord(r, 10)));
    // the synthetic worst own record of design 2.2.2: every unit of notes and title a control character, 10 clock keys
    const worst = evRec(d.deviceId, 1, 1, { title: "\u0001".repeat(500), description: "\u0001".repeat(5000) });
    for (let i = 0; i < 9; i++) worst.causality_clock[fakeId(`w${i}`)] = 99;
    worstOwn = Math.max(...own, refRecordBytes(worst));
    console.log(`[B25] worst own record: honest real maximum (10 keys) ${Math.max(...own)} B; synthetic control-character worst case (10 keys) ${refRecordBytes(worst)} B; record limit 131072 B`);
    expect(worstOwn, "the worst own record fits the record limit with a wide margin").toBeLessThan(131_072 / 2);
  }, 300_000);

  test("B25 SUMMARY and the allowance per the rule of 2.2.5", () => {
    const keys = [5, 10];
    const lines: string[] = [];
    let heavy = 0;
    for (const k of keys) {
      for (const name of [`F1 6,000-change fixture, clock ${k} keys`, `F2 3,001-event import (repeat + 5 alarms), clock ${k} keys`]) {
        const s = summary[name]!;
        const allowance = allowanceRule(s.counted.mean);
        heavy = Math.max(heavy, s.counted.mean);
        lines.push(`  ${name}: mean ${s.counted.mean} B/change -> allowance ${(allowance / MiB).toFixed(0)} MiB (global ceiling 8x = ${((8 * allowance) / (1024 * MiB)).toFixed(2)} GiB)`);
      }
    }
    const allWire = Object.values(summary).flatMap((s) => [s.wire.min, s.wire.median, s.wire.max]);
    const allCnt = Object.values(summary).map((s) => s.counted);
    console.log("[B25] ===== SUMMARY (design B test 25) =====");
    console.log(`[B25] recordBytes per change over all fixtures and clocks: min ${Math.min(...allWire)} / median of medians ${stats(Object.values(summary).map((s) => s.wire.median)).median} / max ${Math.max(...allWire)}`);
    console.log(`[B25] counted bytes per change: min ${Math.min(...allCnt.map((c) => c.min))} / median of medians ${stats(allCnt.map((c) => c.median)).median} / max ${Math.max(...allCnt.map((c) => c.max))}`);
    console.log(`[B25] worst own record size (recordBytes, incl. 10-key clock): ${worstOwn} B (${KIB(worstOwn)}) against MAX_RECORD_BYTES 131072`);
    console.log(["[B25] allowance rule (1.5 x 182,500 changes x mean counted bytes, rounded up to 16 MiB):", ...lines].join("\n"));
    console.log(`[B25] heaviest mean ${heavy} B per change -> allowance ${(allowanceRule(heavy) / MiB).toFixed(0)} MiB; confirmed 288 MiB (owner, 2026-12-03), design range 128-288 MiB`);
    expect(allowanceRule(heavy), "the rule result stays within the owner-confirmed 288 MiB allowance").toBeLessThanOrEqual(288 * MiB);
    expect(allowanceRule(heavy), "and is not below the design range").toBeGreaterThanOrEqual(128 * MiB);
  });
});

describe("B25 agreement and speed (RED until built)", () => {
  test("B25 the built recordBytes equals the reference on every measured record (all fixtures, 10 clock keys)", async () => {
    const api = await import("./helpers/batchb_limits_api.ts");
    const sample = [...f1.filter((_, i) => i % 7 === 0), ...f2.filter((_, i) => i % 13 === 0), ...f3];
    expect(sample.length).toBeGreaterThan(500);
    for (const r of sample) {
      const rec = toRecord(r, 10);
      expect(api.recordBytes(rec), rec.change_id).toBe(refRecordBytes(rec));
    }
  });

  test("B25 the stored counter equals the reference counted bytes: a receiver's producer_bytes row for a foreign origin", async () => {
    const a = mkDevice("m4a", bundle, all), b = mkDevice("m4b", bundle, all);
    await readyAll([a, b]);
    await pairDevices(a, b);
    for (let i = 0; i < 40; i++) await a.rpc("create_event", { input: { title: `E${i} é\u{1F600}`, description: "n".repeat(i * 7), startMs: Date.UTC(2028, 0, 3 + i, 9), endMs: Date.UTC(2028, 0, 3 + i, 10), allDay: false } });
    await rounds([[b, a]], 2);
    expect(hasTable(b, "producer_bytes"), "schema v15 table exists").toBe(true);
    const mine = rowsOf(b).filter((r) => r.device_id === a.deviceId);
    expect(mine.length).toBeGreaterThan(40);
    const want = mine.reduce((s, r) => s + refCountedBytes(r), 0);
    expect(storedBytes(b).get(a.deviceId), "producer_bytes of A on B = reference sum").toBe(want);
    expect(expectCountersExact(b)).toEqual([]);
  }, 120_000);

  test("B25 start-up counter rebuild on 200,000 rows takes under 2 s (the recount only: the same database started with producer_bytes present, then after DROP)", async () => {
    const d = mkDevice("m5", bundle, all);
    await d.ready();
    await stopKeep(d);
    const origin = fakeId("bulk");
    const recs = [];
    for (let i = 1; i <= 200_000; i++) recs.push(evRec(origin, i, 1_800_000_000_000 + i));
    plantChanges(d, recs);
    const timedStart = async (): Promise<number> => { const t0 = Date.now(); d.start(); await d.ready(); return Date.now() - t0; };
    const present = await timedStart(); // producer_bytes present: everything except the recount (ruling 5)
    await stopKeep(d);
    const db = openDb(d, false);
    db.exec("DROP TABLE IF EXISTS producer_bytes"); // the idempotent repair at the SCHEMA_VERSION branch must recreate and recount
    db.close();
    const dropped = await timedStart();
    console.log(`[B25] start with producer_bytes present: ${present} ms; after DROP (recount of 200,000 rows): ${dropped} ms; difference ${dropped - present} ms`);
    expect(storedBytes(d).get(origin)).toBeGreaterThan(200_000 * 200);
    expect(dropped - present, "the recount costs under 2 s").toBeLessThan(2000);
  }, 300_000);

  test("B25 computeServableUpto with 50,000 set-aside rows that stay invalid: the HELLO of a device holding them arrives in under 500 ms and announces 50,000", async () => {
    const a = mkDevice("m6a", bundle, all);
    await a.ready();
    const p = new Scripted();
    await trustScripted(a, [p]);
    await stopKeep(a);
    const origin = fakeId("setaside");
    const db = openDb(a, false);
    const hasCols = db.prepare("SELECT 1 FROM pragma_table_info('quarantine') WHERE name='origin_device_id'").get() !== undefined;
    expect(hasCols, "schema v15 quarantine origin columns exist").toBe(true);
    const ins = db.prepare("INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to) VALUES (?,?,?,?,?,?,?)");
    // title of 501 characters: invalid under the REAL limits (ruling 6), so the per-session revalidation cannot release the rows
    db.transaction(() => { for (let i = 1; i <= 50_000; i++) ins.run("invalid_change_record:field_too_long", 1, "", JSON.stringify(evRec(origin, i, i, { title: "t".repeat(501) })), origin, i, origin); })();
    db.close();
    await startAgain(a);
    const t0 = Date.now();
    const s = await openSession(a.port, p.seed);
    try {
      await s.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
      let hello: any;
      for (;;) { const m = await s.transport.receive(); if (m === null) throw new Error("closed before HELLO"); if (m.type === "HELLO") { hello = m; break; } }
      const ms = Date.now() - t0;
      console.log(`[B25] connect to HELLO against a device with 50,000 still-invalid set-aside rows: ${ms} ms; servable_upto = ${hello.servable_upto[origin]}`);
      expect(hello.servable_upto[origin], "the set-aside run is announced").toBe(50_000);
      expect(ms, "connect to HELLO").toBeLessThan(500);
    } finally { s.destroy(); }
  }, 600_000);

  test("B25 the global check is one row read: 100,000 invented origins in producer_bytes do not slow a sync down", async () => {
    const a = mkDevice("m7a", bundle, all), b = mkDevice("m7b", bundle, all), c = mkDevice("m7c", bundle, all);
    await readyAll([a, b, c]);
    await pairDevices(a, b); await pairDevices(a, c);
    for (let i = 0; i < 300; i++) await a.rpc("create_event", { input: { title: `E${i}`, description: "", startMs: Date.UTC(2028, 0, 3 + (i % 200), 9), endMs: Date.UTC(2028, 0, 3 + (i % 200), 10), allDay: false } });
    await stopKeep(c);
    const db = openDb(c, false);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='producer_bytes'").get(), "producer_bytes exists").toBeDefined();
    const ins = db.prepare("INSERT OR IGNORE INTO producer_bytes (origin, bytes) VALUES (?, 1000)");
    db.transaction(() => { for (let i = 0; i < 100_000; i++) ins.run(fakeId(`inv${i}`)); })();
    db.close();
    await startAgain(c);
    const t = async (x: RealSidecar): Promise<number> => { const t0 = Date.now(); await (await import("./real_sidecar.ts")).syncWith(x, a, { timeoutMs: 120_000 }); return Date.now() - t0; };
    const base = await t(b), loaded = await t(c);
    console.log(`[B25] 300-event sync: plain ${base} ms, with 100,000 extra producer_bytes rows ${loaded} ms`);
    expect(loaded, "constant-time global check").toBeLessThan(Math.max(3 * base, base + 1500));
    expect(createHash("sha256").update("x").digest("hex")).toBeTruthy();
  }, 300_000);
});
