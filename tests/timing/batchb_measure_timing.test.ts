// Wall-clock assertions of design test B25 (moved from batchb_measure.test.ts). They run in the serial
// "timing" project, alone on the machine (see vitest.config.ts), so load from other tests cannot fail them.
// Thresholds are unchanged. Each measures the best of 3 where it can; the 200,000-row start-up waits for the
// first answer with an explicit long timeout (the harness default of 10 s would be inside the measurement).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, pairDevices, removeBuild, syncWith, type RealSidecar } from "../real_sidecar.ts";
import { mkDevice } from "../helpers/stepb_real.ts";
import { readyAll, plantChanges, evRec, fakeId, storedBytes, startAgain, stopKeep, openDb, Scripted, openSession, trustScripted } from "../helpers/batchb_real.ts";

const TAG = "batchbmeasuret";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } removeBuild(TAG); });

describe("B25 speed (serial)", () => {
  test("B25 start-up counter rebuild on 200,000 rows takes under 2 s (the recount only: the same database started with producer_bytes present, then after DROP)", async () => {
    const d = mkDevice("m5", bundle, all);
    await d.ready();
    await stopKeep(d);
    const origin = fakeId("bulk");
    const recs = [];
    for (let i = 1; i <= 200_000; i++) recs.push(evRec(origin, i, 1_800_000_000_000 + i));
    plantChanges(d, recs);
    const timedStart = async (): Promise<number> => {
      const t0 = Date.now();
      d.start();
      await d.rpc("device_info", {}, 120_000); // explicit start-up wait: the start-up itself is the measured work
      const ms = Date.now() - t0;
      await d.ready(); // listener is up by now; publishes the port
      return ms;
    };
    // Untimed warm start: the first start after planting rows also builds producer_bytes for them (observed ~4 s
    // slower); only after it is the "present" start the same work minus the recount.
    await timedStart();
    await stopKeep(d);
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
    const toHello = async (): Promise<number> => {
      const t0 = Date.now();
      const s = await openSession(a.port, p.seed);
      try {
        await s.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} });
        let hello: any;
        for (;;) { const m = await s.transport.receive(); if (m === null) throw new Error("closed before HELLO"); if (m.type === "HELLO") { hello = m; break; } }
        const ms = Date.now() - t0;
        console.log(`[B25] connect to HELLO against a device with 50,000 still-invalid set-aside rows: ${ms} ms; servable_upto = ${hello.servable_upto[origin]}`);
        expect(hello.servable_upto[origin], "the set-aside run is announced").toBe(50_000);
        return ms;
      } finally { s.destroy(); }
    };
    await toHello(); // warm-up
    const runs = [await toHello(), await toHello(), await toHello()];
    expect(Math.min(...runs), `connect to HELLO, best of 3 (${runs.join(", ")} ms)`).toBeLessThan(500);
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
    const t = async (x: RealSidecar): Promise<number> => { const t0 = Date.now(); await syncWith(x, a, { timeoutMs: 120_000 }); return Date.now() - t0; };
    const base = await t(b), loaded = await t(c);
    console.log(`[B25] 300-event sync: plain ${base} ms, with 100,000 extra producer_bytes rows ${loaded} ms`);
    expect(loaded, "constant-time global check").toBeLessThan(Math.max(3 * base, base + 1500));
  }, 300_000);
});
