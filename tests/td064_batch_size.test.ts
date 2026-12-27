// TD-064: sync messages larger than one Noise transport message.
//
// A Noise transport message is at most 65,535 bytes of ciphertext, which is
// 65,519 bytes of plaintext plus the 16-byte ChaChaPoly tag (Noise spec §3;
// noise-c returns NOISE_ERROR_INVALID_LENGTH above it). The transport sends
// exactly ONE Noise message per sync message (noise_transport.ts send():
// one EncryptWithAd call, no chunking below the JSON boundary).
//
// The engine sliced CHANGES_BATCH (and buildSnapshot sliced
// FULL_STATE_SNAPSHOT) by record COUNT only (256, DC-08 §6.1), never by
// encoded bytes. With realistic event payloads a 256-record batch is far
// above 65,519 bytes: the serving peer's send fails ("encrypt failed"), its
// session dies, it closes the socket with a normal FIN, and the dialing peer
// sees a clean end of session and reports success with nothing applied.
//
// Fix (DC-08 Appendix C, owner decisions 2026-11-15): transport-level
// fragmentation below the message types (reassembly cap 8 MiB), byte-sized
// CHANGES_BATCH (about 1 MiB, record cap 256 kept), and a reset instead of a
// FIN when a session fails, so both peers report the failure.
//
// Real seams: real SQLite files, the real SyncManager session path (the one
// sync_now and the inbound listener use), real TCP + Noise_XX (serveSync /
// connectSync).
import { afterEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import type Database from "better-sqlite3";
import { closeDevices, makeDevice, type Device } from "./pkg1_helpers.ts";
import { connectSync, serveSync, type InboundSession } from "../src/network/sync_runtime.ts";
import { makeLocalDuplexPair } from "../src/network/noise_transport.ts";
import { MAX_MESSAGE_BYTES } from "../src/network/fragmentation.ts";
import { BATCH_MAX_RECORDS, BATCH_TARGET_BYTES } from "../src/sync/batch_split.ts";
import { SyncManager } from "../src/persistence/bridges/sidecar_server.ts";
import { makeEntityMutator } from "../src/persistence/bridges/sync_service.ts";
import { createSyncEngine, type SyncMessage, type SyncTransport } from "../src/sync/sync_engine.ts";

/** Largest plaintext one Noise transport message carries (65,535 − 16). */
const NOISE_MAX_PLAINTEXT = 65_519;

const devices: Device[] = [];
afterEach(() => {
  closeDevices(devices);
  for (const d of devices.splice(0)) rmSync(d.dir, { recursive: true, force: true });
});

function dev(tag: string): Device {
  const d = makeDevice(tag);
  devices.push(d);
  return d;
}

/** Make `peer` a trusted paired device in `host`'s trust store. */
function trust(host: Device, peer: Device): void {
  host.db
    .prepare(
      "INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')",
    )
    .run(peer.identity.deviceId, Buffer.from(peer.identity.publicKey), peer.tag, Date.now());
}

const bytesOf = (m: unknown): number => Buffer.byteLength(JSON.stringify(m), "utf8");

/** A realistic event description (~600 bytes, some multi-byte UTF-8). */
function realisticDescription(i: number): string {
  return (
    `Agenda #${i}: Quartalsplanung mit dem Team Nord — Budget, Roadmap, Urlaubsplanung. ` +
    `Bitte vorher die Unterlagen im geteilten Ordner lesen (Präsentation v3, Zahlen Q3). ` +
    `Dial-in: +49 30 1234567, PIN 4711#. Ort: Gebäude B, Raum 3.14, 3. OG, links neben der Küche. ` +
    `Notes: bring laptop, charger; parking at the rear entrance. Follow-up actions owner: Jürgen, Ana, Søren. ` +
    `Reminder: café order by 09:30 ☕. Links: https://example.invalid/meetings/${i}/notes?ref=calendar&lang=de`
  );
}

function addEvents(d: Device, n: number, description: (i: number) => string): void {
  const t = Date.UTC(2026, 10, 20, 9);
  for (let i = 0; i < n; i++) {
    d.core.createEvent({
      title: `Planning session ${i} — Büro Nord (Raum 3.14)`,
      description: description(i),
      startMs: t + i * 3_600_000,
      endMs: t + i * 3_600_000 + 1_800_000,
      allDay: false,
    });
  }
}


/**
 * DC-01 3.5 / DC-08 C.9 (batch B): the ordinary write path now refuses text over its limit, so a giant record is PLANTED:
 * the stored change of the newest event gets `pad` extra characters in its payload value (as a peer would hold it).
 * `field` "description" plants an over-limit note itself; "pad" plants an in-limit record that is only large.
 */
function plantBig(d: Device, field: "description" | "pad", chars: number, fill: string): void {
  const row = d.db.prepare("SELECT change_id, payload FROM changes WHERE entity_type = 'event' ORDER BY rowid DESC LIMIT 1").get() as { change_id: string; payload: string };
  const p = JSON.parse(row.payload) as { value: Record<string, unknown> };
  p.value[field] = fill.repeat(chars);
  d.db.prepare("UPDATE changes SET payload = ? WHERE change_id = ?").run(JSON.stringify(p), row.change_id);
}

const count = (db: Database.Database, sql: string): number =>
  (db.prepare(sql).get() as { n: number }).n;

interface WireLog {
  sent: Array<{ type: string; bytes: number; records?: number }>;
  /** How the session path closed the connection. */
  closedWith?: string[];
}

/** Record type and encoded size of every message a session sends. */
function tapped(s: InboundSession, log: WireLog): InboundSession {
  const inner = s.transport;
  const transport = Object.create(inner) as typeof inner;
  transport.send = async (m: SyncMessage) => {
    log.sent.push({
      type: m.type,
      bytes: bytesOf(m),
      ...(m.type === "CHANGES_BATCH" ? { records: m.changes.length } : {}),
    });
    return inner.send(m);
  };
  transport.receive = () => inner.receive();
  const closedWith = (log.closedWith ??= []);
  return {
    ...s,
    transport,
    done: () => {
      closedWith.push("done");
      s.done();
    },
    refuse: () => {
      closedWith.push("refuse");
      s.refuse();
    },
    destroy: () => {
      closedWith.push("destroy");
      s.destroy();
    },
    reset: () => {
      closedWith.push("reset");
      s.reset();
    },
  };
}

type Outcome =
  | { ok: true; value: { receivedApplied: number; outcome?: { state: string; reason?: string } } }
  | { ok: false; error: string };
const settle = (p: Promise<{ receivedApplied: number }>): Promise<Outcome> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
  );

/**
 * One real sync_now-shaped session: `dialer` connects over TCP + Noise_XX to
 * `listener`'s sync port; both sides run SyncManager.runEngineSession (the
 * listener as an inbound session, exactly like onInbound). Returns both
 * outcomes and the listener's wire log.
 */
async function syncNow(listener: Device, dialer: Device) {
  const mgrL = new SyncManager(listener.core, listener.identity);
  const mgrD = new SyncManager(dialer.core, dialer.identity);
  const listenerLog: WireLog = { sent: [] };
  const dialerLog: WireLog = { sent: [] };
  let listenerRun: Promise<Outcome> | undefined;
  const host = await serveSync(listener.identity.privateKey, 0, (s) => {
    listenerRun = settle(mgrL.runEngineSession(tapped(s, listenerLog), undefined, true));
  });
  try {
    const session = await connectSync(dialer.identity.privateKey, "127.0.0.1", host.actualPort);
    const dialerOutcome = await settle(mgrD.runEngineSession(tapped(session, dialerLog)));
    const deadline = Date.now() + 30_000;
    while (listenerRun === undefined && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const listenerOutcome = await listenerRun!;
    return { dialerOutcome, listenerOutcome, listenerLog, dialerLog };
  } finally {
    host.close();
  }
}

function summarize(log: WireLog): string {
  const byType = new Map<string, { n: number; max: number }>();
  for (const m of log.sent) {
    const e = byType.get(m.type) ?? { n: 0, max: 0 };
    e.n++;
    e.max = Math.max(e.max, m.bytes);
    byType.set(m.type, e);
  }
  return [...byType].map(([t, e]) => `${t} x${e.n} (max ${e.max} B)`).join(", ");
}

describe("TD-064: sync messages larger than one Noise transport message", () => {
  test("TD-064 limit: 65,519 bytes travel whole, 65,520 in fragments, the 8 MiB cap is enforced by the sender", { timeout: 60_000 }, async () => {
    let frames = 0;
    const [a, b] = await makeLocalDuplexPair({
      tapFrames: (from) => {
        if (from === "session") frames++;
      },
    });
    const sized = (n: number): SyncMessage => {
      const base = { v: 1, type: "PING", nonce: 1, pad: "" } as unknown as SyncMessage;
      (base as unknown as { pad: string }).pad = "x".repeat(n - bytesOf(base));
      expect(bytesOf(base)).toBe(n);
      return base;
    };
    const roundTrip = async (n: number): Promise<number> => {
      frames = 0;
      const m = sized(n);
      await a.send(m);
      const got = await b.receive();
      expect(got).toEqual(m);
      return frames;
    };
    expect(await roundTrip(NOISE_MAX_PLAINTEXT)).toBe(1);
    expect(await roundTrip(NOISE_MAX_PLAINTEXT + 1)).toBe(2);
    const capFrames = await roundTrip(MAX_MESSAGE_BYTES);
    console.error(`[td064] ${MAX_MESSAGE_BYTES} B message: ${capFrames} fragments`);
    expect(capFrames).toBe(Math.ceil(MAX_MESSAGE_BYTES / (NOISE_MAX_PLAINTEXT - 16)));
    frames = 0;
    await expect(a.send(sized(MAX_MESSAGE_BYTES + 1))).rejects.toThrow(/message too large to send/);
    expect(frames).toBe(0); // refused before anything was encrypted
    expect(a.isDead()).toBe(true);
  });

  test(
    "TD-064 repro: a 1,202-event backlog with realistic payloads reaches the dialing peer over real TCP + Noise",
    { timeout: 120_000 },
    async () => {
      const holder = dev("HOLD");
      const fresh = dev("FRESH");
      trust(holder, fresh);
      trust(fresh, holder);
      addEvents(holder, 1_202, realisticDescription);
      const records = count(holder.db, "SELECT COUNT(*) AS n FROM changes");
      console.error(`[td064] holder: 1202 events, ${records} change records`);

      const r = await syncNow(holder, fresh);
      console.error(`[td064] dialer outcome: ${JSON.stringify(r.dialerOutcome)}`);
      console.error(`[td064] listener outcome: ${JSON.stringify(r.listenerOutcome)}`);
      console.error(`[td064] listener sent: ${summarize(r.listenerLog)}; closed with ${r.listenerLog.closedWith?.join(",")}`);
      console.error(`[td064] dialer sent: ${summarize(r.dialerLog)}`);
      console.error(
        `[td064] fresh peer events: ${count(fresh.db, "SELECT COUNT(*) AS n FROM events")} / 1202`,
      );

      // Byte-sized batches (Appendix C.4): at most BATCH_TARGET_BYTES unless
      // a single record, never more than 256 records.
      const batches = r.listenerLog.sent.filter((m) => m.type === "CHANGES_BATCH");
      for (const m of batches) {
        expect(m.bytes <= BATCH_TARGET_BYTES || m.records === 1).toBe(true);
        expect(m.records!).toBeLessThanOrEqual(BATCH_MAX_RECORDS);
      }
      // Routine traffic uses the fragment path.
      expect(batches.some((m) => m.bytes > NOISE_MAX_PLAINTEXT)).toBe(true);
      expect(r.listenerOutcome.ok).toBe(true);
      expect(r.dialerOutcome.ok).toBe(true);
      expect(count(fresh.db, "SELECT COUNT(*) AS n FROM events")).toBe(1_202);
    },
  );

  test(
    "TD-064 failure reporting (a): an 80 KB record arrives between two peers, both succeed",
    { timeout: 60_000 },
    async () => {
      const holder = dev("BIG");
      const fresh = dev("PEER");
      trust(holder, fresh);
      trust(fresh, holder);
      // was: one event with a 40,000-character note (80,000 UTF-8 bytes) through the write path. Now: a normal event whose
      // stored record carries 40,000 extra characters (planted), so the single record is still about 80 KB.
      const big = "short note";
      addEvents(holder, 1, () => big);
      plantBig(holder, "pad", 40_000, "Ä");
      const r = await syncNow(holder, fresh);
      console.error(`[td064] dialer outcome: ${JSON.stringify(r.dialerOutcome)}`);
      console.error(`[td064] listener outcome: ${JSON.stringify(r.listenerOutcome)}; sent: ${summarize(r.listenerLog)}`);
      const largest = Math.max(...r.listenerLog.sent.map((m) => m.bytes));
      expect(largest).toBeGreaterThan(NOISE_MAX_PLAINTEXT);
      expect(r.listenerOutcome.ok).toBe(true);
      expect(r.dialerOutcome.ok).toBe(true);
      const got = fresh.db.prepare("SELECT description FROM events").all() as Array<{ description: string }>;
      expect(got.length).toBe(1);
      expect(got[0]!.description).toBe(big);
      // the whole 80 KB record (with its padding) arrived byte for byte
      const payloadOf = (d: Device): string[] =>
        (d.db.prepare("SELECT payload FROM changes WHERE entity_type = 'event' ORDER BY change_id").all() as Array<{ payload: string }>).map((r) => r.payload);
      expect(payloadOf(fresh)).toEqual(payloadOf(holder));
      expect(payloadOf(fresh).some((p) => Buffer.byteLength(p, "utf8") > 80_000)).toBe(true);
    },
  );

  test(
    "TD-064 failure reporting (b): a message over the 8 MiB cap fails on BOTH sides, the serving side resets",
    { timeout: 60_000 },
    async () => {
      const holder = dev("HUGE");
      const fresh = dev("PEER");
      trust(holder, fresh);
      trust(fresh, holder);
      // 300 ordinary events, then one record over the cap: no text-field
      // bound exists yet (separate follow-up), so the ordinary write path
      // accepts it.
      addEvents(holder, 300, realisticDescription);
      addEvents(holder, 1, () => "x"); // was: a 4,200,000-character note through the write path; now planted below
      plantBig(holder, "description", 4_200_000, "Ä"); // 8,400,000 UTF-8 bytes
      const r = await syncNow(holder, fresh);
      console.error(
        `[td064] ordinary events that reached the peer before the failure: ` +
          `${count(fresh.db, "SELECT COUNT(*) AS n FROM events")} / 300`,
      );
      console.error(`[td064] dialer outcome: ${JSON.stringify(r.dialerOutcome)}`);
      console.error(`[td064] listener outcome: ${JSON.stringify(r.listenerOutcome)}; closed with ${r.listenerLog.closedWith?.join(",")}`);
      expect(r.listenerOutcome.ok).toBe(false);
      expect(!r.listenerOutcome.ok && r.listenerOutcome.error).toMatch(/message too large to send/);
      // The dialing side must not report success for a session that failed.
      // O2 (completion rule): the dialer's pull was cut off by the listener's reset: INCOMPLETE
      // (interrupted), resolved but never complete (it used to be a rejected session).
      expect(r.dialerOutcome.ok ? r.dialerOutcome.value.outcome?.state : "failed").not.toBe("complete");
      expect(r.dialerOutcome.ok ? r.dialerOutcome.value.outcome?.reason : "interrupted").toBe("interrupted");
      expect(r.listenerLog.closedWith?.[0]).toBe("reset");
      expect(count(fresh.db, "SELECT COUNT(*) AS n FROM events WHERE LENGTH(description) > 1000000")).toBe(0);
    },
  );

  test(
    "TD-064 deliberate refusal keeps the clean FIN on both sides (no reset)",
    { timeout: 60_000 },
    async () => {
      const holder = dev("REFUSE");
      const stranger = dev("STRANGER");
      trust(stranger, holder); // the dialer trusts the listener, not vice versa
      const r = await syncNow(holder, stranger);
      console.error(`[td064] refusal: dialer ${JSON.stringify(r.dialerOutcome)}, listener ${JSON.stringify(r.listenerOutcome)}`);
      console.error(`[td064] refusal closed with: listener ${r.listenerLog.closedWith?.join(",")}, dialer ${r.dialerLog.closedWith?.join(",")}`);
      expect(r.listenerOutcome.ok).toBe(false);
      expect(r.dialerOutcome.ok).toBe(false);
      // The refusing side now uses refuse(): FIN, stop reading, close fully (TD-068).
      expect(r.listenerLog.closedWith?.[0]).toBe("refuse");
      expect(r.dialerLog.closedWith?.[0]).toBe("done");
      expect(r.listenerLog.closedWith).not.toContain("reset");
      expect(r.dialerLog.closedWith).not.toContain("reset");
    },
  );

  test(
    "TD-064 snapshot: count-sized FULL_STATE_SNAPSHOT messages over one Noise message arrive intact through fragmentation",
    { timeout: 120_000 },
    async () => {
      const s = dev("SNAP");
      addEvents(s, 300, realisticDescription);
      // Tombstones ride in the snapshot too (DC-09 §4.3). Only a snapshot
      // apply writes entities_tombstones (full_state.ts), so seed rows of
      // that exact shape: 600 deletions inherited from three producers.
      const ins = s.db.prepare(
        `INSERT INTO entities_tombstones (entity_id, entity_type, producer_device_id, seq, causality_clock, deleted_at_hlc)
         VALUES (?, 'event', ?, ?, ?, ?)`,
      );
      const producers = [0, 1, 2].map((k) => `d-${String(k).repeat(64)}`);
      for (let i = 0; i < 600; i++) {
        const clock = Object.fromEntries(producers.map((p, k) => [p, 1_000 + i + k]));
        ins.run(`evt-00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, producers[i % 3], 1_000 + i, JSON.stringify(clock), 1_763_000_000_000 + i);
      }

      // The sender's own engine streams its full state (peer asks via a
      // Trigger A offer and accepts), captured as put on the wire.
      const sent: SyncMessage[] = [];
      const inbox: Array<SyncMessage | null> = [
        { v: 1, type: "HELLO", device_clock: {}, servable_upto: {} },
        { v: 1, type: "FULL_STATE_OFFER", snapshot_clock: {}, reason: "GAP_ROUNDS", sender_device_id: "d-peer" },
        { v: 1, type: "FULL_STATE_ACCEPT" } as SyncMessage,
        { v: 1, type: "CHANGES_ACK", applied_upto: {}, complete: true },
        null,
      ];
      const transport: SyncTransport = {
        send: async (m) => {
          sent.push(m);
        },
        receive: async () => (inbox.length > 0 ? inbox.shift()! : null),
      };
      await createSyncEngine({
        db: s.db,
        selfDeviceId: s.identity.deviceId,
        mutateEntity: makeEntityMutator(),
        peerDeviceId: "d-peer",
        snapshots: true, // test-only opt-in: this test exercises the snapshot path
      }).runSession(transport);
      const snaps = sent.filter((m) => m.type === "FULL_STATE_SNAPSHOT");
      const sizes = snaps.map(bytesOf);
      console.error(`[td064] snapshot messages: ${snaps.length}, sizes: ${sizes.join(", ")}`);
      expect(snaps.length).toBeGreaterThan(0);
      const entities = snaps.reduce((n, m) => n + (m as { entities: unknown[] }).entities.length, 0);
      const tombs = snaps.reduce((n, m) => n + ((m as { tombstones?: unknown[] }).tombstones ?? []).length, 0);
      expect(entities).toBe(count(s.db, "SELECT COUNT(*) AS n FROM events") + count(s.db, "SELECT COUNT(*) AS n FROM calendars"));
      expect(tombs).toBe(count(s.db, "SELECT COUNT(*) AS n FROM entities_tombstones"));
      // Snapshots stay count-sized (Appendix C.5.1): some exceed one Noise
      // message, and the real transport carries them in fragments.
      expect(sizes.some((n) => n > NOISE_MAX_PLAINTEXT)).toBe(true);
      let frames = 0;
      const [a, b] = await makeLocalDuplexPair({
        tapFrames: (from) => {
          if (from === "session") frames++;
        },
      });
      for (const m of snaps) {
        await a.send(m);
        expect(await b.receive()).toEqual(m);
      }
      console.error(`[td064] snapshot stream over Noise: ${snaps.length} messages in ${frames} frames`);
      expect(frames).toBeGreaterThan(snaps.length);
    },
  );
});
