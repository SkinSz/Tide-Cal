// Review round 2, M2: a refused record that is delivered AGAIN must not put anything into the victim's own clock. Real victim
// (build under test) over real Noise TCP, a scripted paired peer, and a real second device B.
// Expected, from DC-01 3.5 a (every clock key has the format d-<64 hex>; a record with another key is invalid and refused by every
// device), DC-01 3.5 c and DC-08 C.9/C.11 (an over-size record is replaced by a stub; nothing of it is used), DC-16 2.1 (a record
// that is set aside is not trusted): whatever a set-aside record carried, the victim's own LATER saves contain only well-formed
// device ids, nothing taken from the refused record, are not refused for their size, and another device accepts them.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { RealSidecar } from "./real_sidecar.ts";
import { T, describeQ, eventOf, initRig, link, makeRig, ownSince, pairDevices, quarantineRows } from "./helpers/r53_real.ts";
import { Scripted, fakeId, runScripted, trustScripted } from "./helpers/batchb_real.ts";
import { DEVICE_ID_RE, ev } from "./helpers/r2fix_real.ts";

const rig = makeRig("r2fixm2");
beforeAll(() => initRig(rig), 360_000);
afterAll(() => rig.dispose());
afterEach(() => rig.teardown());

const base = (p: Scripted, clock: Record<string, number>, description = "") => ({
  change_id: `${p.id}:1`, device_id: p.id, local_seq: 1, entity_id: "evt-m2-refused", entity_type: "event", field_path: "event", operation: "set",
  payload: { value: { title: "refused", description, startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, allDay: false } },
  hlc_timestamp: 5, causality_clock: clock, schema_version: 1,
});

interface Variant { name: string; record: (p: Scripted) => object; forbidden: (p: Scripted) => string[] }
const FAKE = fakeId("m2-fake");
const variants: Variant[] = [
  { name: "a malformed clock key (not a device id)", record: (p) => base(p, { [p.id]: 1, "not-a-device-id": 7 }), forbidden: () => ["not-a-device-id"] },
  { name: "a malformed clock key with a well-formed second key (an id of a device that does not exist)", record: (p) => base(p, { [p.id]: 1, "D-UPPER": 3, [FAKE]: 9 }), forbidden: () => ["D-UPPER", FAKE] },
  { name: "an over-size record (200,000-character note) with a malformed key", record: (p) => base(p, { [p.id]: 1, "bad key": 2, [FAKE]: 4 }, "x".repeat(200_000)), forbidden: () => ["bad key", FAKE] },
  { name: "a huge clock (3,000 well-formed foreign ids and one malformed key), over the 128 KiB record limit", record: (p) => base(p, { [p.id]: 1, "oops": 1, ...Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [fakeId(`m2-huge-${i}`), 5])) }), forbidden: () => ["oops", ...Array.from({ length: 3000 }, (_, i) => fakeId(`m2-huge-${i}`))] },
];

for (const v of variants) {
  describe(`M2 ${v.name}`, () => {
    test("sent twice: the victim's later saves hold only well-formed ids (nothing from the refused record), succeed, and another device accepts them", async () => {
      const V = await rig.neu("V"), B = await rig.neu("B");
      await pairDevices(V, B);
      const P = new Scripted();
      await trustScripted(V, [P]);
      const rec = v.record(P);
      const res = await runScripted(V, P, { announce: { [P.id]: 1 }, serve: (ranges) => ranges.map((range) => ({ range, records: [rec, rec] })), perBatch: 1, maxMs: 60_000 });
      const refused = quarantineRows(V).filter((r) => r.origin === P.id || r.reason.startsWith("invalid_change_record"));
      expect(refused.length, `setup: the record was refused and set aside (${describeQ(V)}; script: ${res.error ?? "ok"}, ${res.received.map((m) => m.type).join(",")})`).toBeGreaterThan(0);
      const errors: string[] = [];
      for (const op of [() => V.rpc("create_event", { input: ev("own one") }), () => V.rpc("create_event", { input: ev("own two") })]) {
        try { await op(); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      }
      expect(errors, "the victim's own saves are not refused (not too big, not malformed)").toEqual([]);
      const own = ownSince(V, 0);
      expect(own.length, "setup: the victim wrote its own records").toBeGreaterThanOrEqual(2);
      const keys = new Set(own.flatMap((c) => Object.keys(c.clock)));
      const badKeys = [...keys].filter((k) => !DEVICE_ID_RE.test(k));
      expect(badKeys, "every key of every clock the victim wrote has the id format").toEqual([]);
      const taken = v.forbidden(P).filter((k) => keys.has(k));
      expect(taken.length, `nothing of the refused record's clock was taken over (${taken.slice(0, 3).join(",")})`).toBe(0);
      // the other device accepts them
      await link(V, B);
      await link(B, V);
      const ownEvents = own.filter((c) => c.entity_type === "event");
      expect(ownEvents.length, "setup: at least two event records of V").toBeGreaterThanOrEqual(2);
      for (const c of ownEvents) expect((await eventOf(B, c.entity_id))?.title, `B shows ${c.entity_id}`).toBeDefined();
      expect(quarantineRows(B).filter((r) => r.origin === V.deviceId), `B refused nothing of V's: ${describeQ(B)}`).toEqual([]);
      // B may hold P's relayed original (DC-04 4.3 e, DC-08 Appendix D), exactly that one record, and nothing else
      expect(quarantineRows(B).filter((r) => !(r.origin === P.id && r.seq === 1)), `B holds nothing but P's refused record: ${describeQ(B)}`).toEqual([]);
    }, T);
  });
}
