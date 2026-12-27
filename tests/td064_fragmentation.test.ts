// TD-064 / DC-08 Appendix C.2-C.4: fragment codec rules, a FIN in the
// middle of a fragmented message, and the byte-sized batch splitter.
import { describe, expect, test } from "vitest";
import {
  FRAGMENT_DATA_BYTES,
  FragmentError,
  Fragmenter,
  MAX_MESSAGE_BYTES,
  NOISE_MAX_PLAINTEXT,
  Reassembler,
  buildFragment,
} from "../src/network/fragmentation.ts";
import {
  BATCH_MAX_RECORDS,
  changesBatchBytes,
  splitChangesByBytes,
} from "../src/sync/batch_split.ts";
import { connectSync, serveSync, type InboundSession } from "../src/network/sync_runtime.ts";
import { generateIdentity } from "../src/security/identity.ts";

const enc = new TextEncoder();

/** A JSON object of exactly n UTF-8 bytes. */
function jsonOf(n: number): Uint8Array {
  const base = '{"v":1,"type":"PING","pad":""}';
  const s = base.replace('""', `"${"y".repeat(n - base.length)}"`);
  const b = enc.encode(s);
  expect(b.length).toBe(n);
  return b;
}

const LAST = 0x01;
const data = (n: number, fill = 0x61): Uint8Array => new Uint8Array(n).fill(fill);
const TOTAL = FRAGMENT_DATA_BYTES + 100; // two fragments

/** First fragment of a valid two-fragment message, data starting with "{". */
function first(overrides: Partial<Parameters<typeof buildFragment>[0]> = {}): Uint8Array {
  const d = data(FRAGMENT_DATA_BYTES);
  d[0] = 0x7b;
  return buildFragment({ flags: 0, reserved: 0, messageId: 1, index: 0, totalLength: TOTAL, ...overrides }, d);
}
function second(overrides: Partial<Parameters<typeof buildFragment>[0]> = {}, n = 100): Uint8Array {
  return buildFragment({ flags: LAST, reserved: 0, messageId: 1, index: 1, totalLength: TOTAL, ...overrides }, data(n));
}

describe("DC-08 C.2/C.3 fragment codec", () => {
  test("split + reassemble round-trips at the boundaries; small messages stay whole", () => {
    const f = new Fragmenter();
    const r = new Reassembler();
    for (const n of [2 + 28, NOISE_MAX_PLAINTEXT, NOISE_MAX_PLAINTEXT + 1, 3 * FRAGMENT_DATA_BYTES, MAX_MESSAGE_BYTES]) {
      const msg = jsonOf(Math.max(n, 30));
      const parts = f.split(msg);
      expect(parts.length).toBe(msg.length <= NOISE_MAX_PLAINTEXT ? 1 : Math.ceil(msg.length / FRAGMENT_DATA_BYTES));
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(NOISE_MAX_PLAINTEXT);
      if (parts.length === 1) expect(parts[0]).toBe(msg); // byte-identical whole message
      let out: Uint8Array | null = null;
      for (const [i, p] of parts.entries()) {
        out = r.accept(p);
        if (i < parts.length - 1) expect(out).toBeNull();
      }
      expect(Buffer.from(out!).equals(Buffer.from(msg))).toBe(true);
      expect(r.incomplete).toBe(false);
    }
  });

  test("the sender refuses a message over the cap before producing anything", () => {
    expect(() => new Fragmenter().split(new Uint8Array(MAX_MESSAGE_BYTES + 1).fill(0x7b))).toThrow(
      /message too large to send/,
    );
  });

  const violations: Array<[string, Uint8Array[]]> = [
    ["overflow: total_length over the cap", [first({ totalLength: MAX_MESSAGE_BYTES + 1 })]],
    ["small message fragmented", [buildFragment({ flags: LAST, reserved: 0, messageId: 1, index: 0, totalLength: 100 }, data(100))]],
    ["bad message_id on the first fragment", [first({ messageId: 2 })]],
    ["bad message_id inside a message", [first(), second({ messageId: 2 })]],
    ["first fragment index not 0", [first({ index: 1 })]],
    ["skipped fragment index", [first(), second({ index: 2 })]],
    ["total_length changed", [first(), second({ totalLength: TOTAL + 1 }, 101)]],
    ["reserved field set", [first({ reserved: 1 })]],
    ["unknown flag bit", [first({ flags: 0x02 })]],
    ["whole message inside a fragmented one", [first(), jsonOf(40)]],
    ["LAST set early", [first({ flags: LAST })]],
    ["LAST missing on the completing fragment", [first(), second({ flags: 0 })]],
    ["data past total_length", [first(), second({}, 101)]],
    ["short non-last fragment", [buildFragment({ flags: 0, reserved: 0, messageId: 1, index: 0, totalLength: TOTAL }, data(10))]],
    ["unknown first byte", [new Uint8Array([0x02, 0, 0])]],
    ["empty payload", [new Uint8Array(0)]],
    ["fragment shorter than its header", [new Uint8Array([0x01, 0, 0, 0])]],
    ["reassembled bytes do not start with {", [buildFragment({ flags: 0, reserved: 0, messageId: 1, index: 0, totalLength: TOTAL }, data(FRAGMENT_DATA_BYTES)), second()]],
  ];
  test.each(violations)("violation rejected, nothing delivered: %s", (_name, payloads) => {
    const r = new Reassembler();
    let delivered = 0;
    let error: unknown;
    for (const p of payloads) {
      try {
        if (r.accept(p) !== null) delivered++;
      } catch (e) {
        error = e;
        break;
      }
    }
    expect(error).toBeInstanceOf(FragmentError);
    expect(delivered).toBe(0);
    expect(r.incomplete).toBe(false); // buffer dropped
  });
});

describe("DC-08 C.3 connection drop mid-message (real TCP + Noise_XX)", () => {
  async function pair(): Promise<{ dialer: InboundSession; listener: InboundSession; close(): void }> {
    const a = generateIdentity();
    const b = generateIdentity();
    let listener: InboundSession | undefined;
    const host = await serveSync(b.privateKey, 0, (s) => {
      listener = s;
    });
    const dialer = await connectSync(a.privateKey, "127.0.0.1", host.actualPort);
    const deadline = Date.now() + 10_000;
    while (listener === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    return { dialer, listener: listener!, close: () => host.close() };
  }

  test("a clean FIN after the first fragment fails the receive and kills the transport", async () => {
    const p = await pair();
    try {
      const parts = new Fragmenter().split(jsonOf(NOISE_MAX_PLAINTEXT + 10));
      expect(parts.length).toBe(2);
      // Send ONLY the first fragment, through the session's own cipher.
      const pending = p.listener.transport.receive();
      p.dialer.raw.outbound.push(p.dialer.raw.sendCipher.EncryptWithAd(new Uint8Array(0), parts[0]!));
      // FIN only after the listener has taken the fragment off the carrier.
      while (p.listener.transport.receivedFrames() < 1) await new Promise((r) => setImmediate(r));
      p.dialer.done(); // FIN
      await expect(pending).rejects.toThrow(/closed in the middle of a message/);
      expect(p.listener.transport.isDead()).toBe(true);
    } finally {
      p.close();
    }
  });

  test("a violation on the wire kills the transport (small message fragmented)", async () => {
    const p = await pair();
    try {
      const bad = buildFragment({ flags: LAST, reserved: 0, messageId: 1, index: 0, totalLength: 100 }, data(100));
      p.dialer.raw.outbound.push(p.dialer.raw.sendCipher.EncryptWithAd(new Uint8Array(0), bad));
      await expect(p.listener.transport.receive()).rejects.toThrow(/must be sent whole/);
      expect(p.listener.transport.isDead()).toBe(true);
    } finally {
      p.dialer.destroy();
      p.close();
    }
  });
});

describe("DC-08 C.4 byte-sized batch splitter", () => {
  const rec = (i: number, n: number) => ({ id: i, pad: "z".repeat(n) });

  test("sizes are exact", () => {
    for (const recs of [[], [rec(1, 5)], [rec(1, 5), rec(2, 700), rec(3, 0)]]) {
      expect(changesBatchBytes(recs)).toBe(
        Buffer.byteLength(JSON.stringify({ v: 1, type: "CHANGES_BATCH", changes: recs })),
      );
    }
  });

  test("no batch over the target except a one-record batch; count cap kept; order and records preserved", () => {
    const target = 10_000;
    const sizes = [10, 3_000, 4_000, 2_900, 9_990, 25_000, 1, 1, 500, 8_000, 2_000];
    const recs = sizes.map((n, i) => rec(i, n));
    // plus many tiny ones to hit the count cap
    for (let i = 0; i < 600; i++) recs.push(rec(1_000 + i, 0));
    const batches = splitChangesByBytes(recs, target, BATCH_MAX_RECORDS);
    for (const b of batches) {
      expect(b.length).toBeGreaterThan(0);
      expect(b.length).toBeLessThanOrEqual(BATCH_MAX_RECORDS);
      if (b.length > 1) expect(changesBatchBytes(b)).toBeLessThanOrEqual(target);
    }
    expect(batches.flat()).toEqual(recs);
    // greedy: a batch closes only because the next record would not fit
    for (let i = 0; i + 1 < batches.length; i++) {
      const b = batches[i]!;
      const next = batches[i + 1]![0]!;
      expect(b.length === BATCH_MAX_RECORDS || changesBatchBytes([...b, next]) > target).toBe(true);
    }
    expect(batches.some((b) => b.length === BATCH_MAX_RECORDS)).toBe(true);
    expect(batches.some((b) => b.length === 1 && changesBatchBytes(b) > target)).toBe(true);
  });

  test("empty input gives no batches", () => {
    expect(splitChangesByBytes([])).toEqual([]);
  });
});

describe("DC-08 C.3 idle bound counts received frames as activity (real TCP + Noise)", () => {
  // The peer's HELLO arrives as 8 fragments, one every `idle / 3` ms, so
  // the whole message takes about 2.7 idle windows. The engine reads the
  // listener's REAL NoiseSessionTransport (receivedFrames() counts the
  // fragments): it must get past HELLO. Control: the same total delay with
  // no frame in between times out in HELLO.
  async function helloPhase(trickle: boolean): Promise<string> {
    const { createSyncEngine, SyncIdleTimeoutError } = await import("../src/sync/sync_engine.ts");
    const { makeDevice, closeDevices } = await import("./pkg1_helpers.ts");
    const { rmSync } = await import("node:fs");
    const d = makeDevice("IDLE");
    const idle = 150;
    const a = generateIdentity();
    const b = generateIdentity();
    let listener: InboundSession | undefined;
    const host = await serveSync(b.privateKey, 0, (s) => {
      listener = s;
    });
    const dialer = await connectSync(a.privateKey, "127.0.0.1", host.actualPort);
    while (listener === undefined) await new Promise((r) => setImmediate(r));
    const hello = { v: 1, type: "HELLO", device_clock: {}, pad: "h".repeat(7 * FRAGMENT_DATA_BYTES + 10) };
    const parts = new Fragmenter().split(enc.encode(JSON.stringify(hello)));
    expect(parts.length).toBe(8);
    const push = (p: Uint8Array): void =>
      dialer.raw.outbound.push(dialer.raw.sendCipher.EncryptWithAd(new Uint8Array(0), p));
    const sender = (async () => {
      if (!trickle) await new Promise((r) => setTimeout(r, (idle / 3) * 8));
      for (const p of parts) {
        if (trickle) await new Promise((r) => setTimeout(r, idle / 3));
        push(p);
      }
    })();
    try {
      await createSyncEngine({ db: d.db, selfDeviceId: d.identity.deviceId, idleTimeoutMs: idle }).runSession(listener!.transport);
      return "ok";
    } catch (e) {
      return e instanceof SyncIdleTimeoutError ? `idle-timeout in ${e.phase}` : String(e);
    } finally {
      await sender;
      dialer.destroy();
      host.close();
      closeDevices([d]);
      rmSync(d.dir, { recursive: true, force: true });
    }
  }

  test("fragments during the wait re-arm the window; silence still times out", { timeout: 30_000 }, async () => {
    const trickled = await helloPhase(true);
    const silent = await helloPhase(false);
    console.error(`[td064] idle bound: trickled HELLO -> ${trickled}; silent -> ${silent}`);
    expect(trickled).not.toBe("idle-timeout in HELLO"); // got past HELLO
    expect(silent).toBe("idle-timeout in HELLO");
  });
});
