// TD-149 WP 4: reminders for a host that delivers them itself (Android): reminders_upcoming, the delivered-key
// import with its fixed order, and the host mode (no tick, no first check, no delivery tool).
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { makeDispatcher } from "../src/persistence/bridges/sidecar_server.ts";
import { loadOrCreateIdentity } from "../src/network/sync_runtime.ts";
import { DELIVERED_DIR, FIRES_FILE, realIo, refreshReminderHost, type HostIo } from "../src/application/reminder_host.ts";
import { RealSidecar, buildSidecar, pairDevices, removeBuild } from "./real_sidecar.ts";
import { buildDebugBundle, dial, evRec, fakeId, mkDev, plantQuarantine, q, readyAll, removeDebugBundle, startAgain, stopKeep } from "./helpers/batchb_real.ts";

const MIN = 60_000;
let dir: string;
let core: EventCore;
let op: ReturnType<typeof makeDispatcher>;
let fixtureEvent = ""; // a real appointment: the refresh drops delivered records of appointments that no longer exist
const savedTz = process.env.TZ;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tide-wp4rem-"));
  core = new EventCore(join(dir, "t.db"), loadOrCreateIdentity(dir).deviceId);
  op = makeDispatcher(core);
  const t = Date.now() + 24 * 60 * MIN;
  fixtureEvent = core.createEvent({ title: "Fixture", description: "", startMs: t, endMs: t + 30 * MIN, allDay: false } as never).id;
});
afterEach(() => {
  core.db.close();
  rmSync(dir, { recursive: true, force: true });
  if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
  delete process.env.TIDE_DATA_DIR;
});
const hash = (k: string): string => createHash("sha256").update(k).digest("hex");
const mk = (title: string, startMs: number, minutes: number, extra: Record<string, unknown> = {}): string => {
  const e = core.createEvent({ title, description: "", startMs, endMs: startMs + 30 * MIN, allDay: false, ...extra } as never);
  core.setReminder(e.id, { minutesBefore: minutes, enabled: true });
  return e.id;
};
const upcoming = (now: number, limit?: number) => (op("reminders_upcoming", { now_ms: now, limit }) as { fires: Array<Record<string, any>> }).fires;
const marker = (key: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ schedule_key: key, event_id: fixtureEvent, ends_at_ms: 9_000_000_000_000, delivered_at_ms: 1_700_000_000_000, posted: true, ...extra });
const putMarker = (key: string, body = marker(key)): string => {
  const d = join(dir, DELIVERED_DIR);
  mkdirSync(d, { recursive: true });
  const f = join(d, hash(key) + ".json");
  writeFileSync(f, body);
  return f;
};
const rows = (): string[] => (core.db.prepare("SELECT schedule_key FROM delivered_reminders ORDER BY 1").all() as Array<{ schedule_key: string }>).map((r) => r.schedule_key);

describe("reminders_upcoming", () => {
  test("ascending, limited, with the ReminderAlarm.kt field names; the answer equals the file", () => {
    const now = Date.now();
    mk("Late", now + 3 * 60 * MIN, 10);
    mk("Soon", now + 30 * MIN, 5);
    mk("Mid", now + 90 * MIN, 15);
    const all = upcoming(now);
    expect(all.map((f) => f.summary.split(" ")[0])).toEqual(["Soon", "Mid", "Late"]);
    expect(all.map((f) => f.at_ms)).toEqual([now + 25 * MIN, now + 75 * MIN, now + 170 * MIN]);
    expect(Object.keys(all[0]!).sort()).toEqual(["at_ms", "body", "ends_at_ms", "event_id", "missed", "missed_body", "missed_summary", "schedule_key", "summary"]);
    expect(all[0]!.missed).toBe(false);
    // C11: a fire that is not late yet still carries the wording for a late post (the receiver decides at post time).
    expect(all[0]!.summary).not.toMatch(/^Missed reminder/);
    expect(all[0]!.missed_summary).toMatch(/^Missed reminder: /);
    expect(all[0]!.missed_body).toMatch(/^Was due /);
    expect(upcoming(now, 2).length).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, FIRES_FILE), "utf8"))).toEqual({ fires: upcoming(now, 2) });
    expect(() => op("reminders_upcoming", { now_ms: "x" })).toThrow(/now_ms/);
    expect(() => op("reminders_upcoming", { now_ms: now, limit: 0 })).toThrow(/limit/);
  });

  test("default limit is 64", () => {
    const now = Date.now();
    for (let i = 0; i < 70; i++) mk(`E${i}`, now + (60 + i) * MIN, 5);
    expect(upcoming(now).length).toBe(64);
  });

  test("a weekly series gives one fire per occurrence", () => {
    const now = Date.now();
    mk("Weekly", now + 2 * 24 * 60 * MIN, 10, { recurrenceRule: "FREQ=WEEKLY;COUNT=4" });
    const f = upcoming(now);
    expect(f.length).toBe(4);
    for (let i = 1; i < 4; i++) {
      const d = f[i]!.at_ms - f[i - 1]!.at_ms;
      expect(Math.abs(d - 7 * 24 * 60 * MIN)).toBeLessThanOrEqual(60 * MIN); // a DST change shifts the wall clock by an hour
    }
    expect(new Set(f.map((x) => x.schedule_key)).size).toBe(4);
    expect(f.every((x) => !x.event_id.includes("#"))).toBe(true);
  });

  test("time zones: a timed event fires at its instant minus the offset in any zone; a whole-day reminder follows the local day", () => {
    const start = Date.UTC(2031, 5, 15, 12, 0);
    const now = Date.UTC(2031, 5, 10, 0, 0);
    mk("Timed", start, 30);
    const day = core.createEvent({ title: "Day", description: "", startMs: Date.UTC(2031, 5, 16, 0, 0), endMs: Date.UTC(2031, 5, 17, 0, 0), allDay: true } as never);
    core.setReminder(day.id, { minutesBefore: 0, enabled: true });
    const at: Record<string, number> = {};
    for (const tz of ["Asia/Tokyo", "America/New_York"]) {
      process.env.TZ = tz;
      const f = upcoming(now);
      expect(f.find((x) => x.summary.startsWith("Timed"))!.at_ms).toBe(start - 30 * MIN);
      at[tz] = f.find((x) => x.summary.startsWith("Day"))!.at_ms;
    }
    // 20:00 the day before, local time: New York is 13 hours behind Tokyo in June.
    expect(at["America/New_York"]! - at["Asia/Tokyo"]!).toBe(13 * 60 * MIN);
  });

  test("delivered keys are left out; a due and undelivered fire is listed as missed", () => {
    const now = Date.now();
    mk("Future", now + 60 * MIN, 5);
    mk("Past", now + 10 * MIN, 5); // its fire moment (now + 5 min) lies 2 minutes behind the query time
    const q = now + 7 * MIN;
    const first = upcoming(q);
    expect(first.length).toBe(2);
    expect(first[0]!.missed).toBe(true);
    expect(first[0]!.summary).toMatch(/^Missed reminder: Past/);
    putMarker(first[0]!.schedule_key);
    const second = upcoming(q);
    expect(second.map((f) => f.schedule_key)).toEqual([first[1]!.schedule_key]);
  });
});

describe("TD-156 notice", () => {
  test("remindersUpdatedNoticeLine is the id-less notice the Android service re-arms on", async () => {
    const { remindersUpdatedNoticeLine } = await import("../src/persistence/bridges/sidecar_server.ts");
    expect(JSON.parse(remindersUpdatedNoticeLine())).toEqual({ notice: "reminders_updated" });
  });
});

describe("delivered-key import", () => {
  const key = "rem:evt-1:1700000000000";

  test("the file of ReminderAlarm.kt is accepted exactly (hash name, fields, posted:false), imported once, then deleted", () => {
    const f = putMarker(key, marker(key, { posted: false }));
    const fires = join(dir, FIRES_FILE);
    refreshReminderHost(core.db, dir, Date.now());
    expect(rows()).toEqual([key]);
    expect(core.db.prepare("SELECT event_id, ends_at_ms, delivered_at_ms FROM delivered_reminders").get()).toEqual({
      event_id: fixtureEvent, ends_at_ms: 9_000_000_000_000, delivered_at_ms: 1_700_000_000_000,
    });
    expect(existsSync(f)).toBe(false);
    expect(existsSync(fires)).toBe(true);
  });

  test("a marker of a discarded fire (no posted field, discarded:true) is imported like a delivered one and deleted", () => {
    const m = JSON.parse(marker(key)) as Record<string, unknown>;
    delete m.posted; m.discarded = true;
    const f = putMarker(key, JSON.stringify(m));
    refreshReminderHost(core.db, dir, Date.now());
    expect(rows()).toEqual([key]);
    expect(existsSync(f)).toBe(false);
  });

  test("a key delivered twice is one row", () => {
    putMarker(key);
    refreshReminderHost(core.db, dir, Date.now());
    putMarker(key, marker(key, { delivered_at_ms: 1_800_000_000_000 }));
    refreshReminderHost(core.db, dir, Date.now());
    expect(rows()).toEqual([key]);
    expect((core.db.prepare("SELECT delivered_at_ms AS t FROM delivered_reminders").get() as { t: number }).t).toBe(1_700_000_000_000);
    expect(readdirSync(join(dir, DELIVERED_DIR))).toEqual([]);
  });

  test("a file created while the import runs is not lost: kept now, imported next time", () => {
    const k2 = "rem:evt-2:1700000000001";
    putMarker(key);
    let injected = false;
    const io: HostIo = { ...realIo, list: (d) => { const l = realIo.list(d); if (!injected) { injected = true; putMarker(k2); } return l; } };
    refreshReminderHost(core.db, dir, Date.now(), 64, io);
    expect(rows()).toEqual([key]);
    expect(readdirSync(join(dir, DELIVERED_DIR))).toEqual([hash(k2) + ".json"]);
    refreshReminderHost(core.db, dir, Date.now());
    expect(rows().sort()).toEqual([key, k2].sort());
    expect(readdirSync(join(dir, DELIVERED_DIR))).toEqual([]);
  });

  test("order: the database has the keys and the fires file exists before any imported file is deleted", () => {
    putMarker(key);
    const log: string[] = [];
    const io: HostIo = {
      ...realIo,
      writeFires: (p, d) => { realIo.writeFires(p, d); log.push(`write fires (keys in db: ${rows().length})`); },
      remove: (p) => { log.push(`remove (fires file exists: ${existsSync(join(dir, FIRES_FILE))}, keys in db: ${rows().length})`); realIo.remove(p); },
    };
    refreshReminderHost(core.db, dir, Date.now(), 64, io);
    expect(log).toEqual(["write fires (keys in db: 1)", "remove (fires file exists: true, keys in db: 1)"]);
  });

  test("if the fires file cannot be written nothing is deleted, and the next run completes", () => {
    const f = putMarker(key);
    const bad: HostIo = { ...realIo, writeFires: () => { throw new Error("disk full"); } };
    expect(() => refreshReminderHost(core.db, dir, Date.now(), 64, bad)).toThrow(/disk full/);
    expect(existsSync(f)).toBe(true);
    expect(existsSync(join(dir, FIRES_FILE))).toBe(false);
    refreshReminderHost(core.db, dir, Date.now());
    expect(existsSync(f)).toBe(false);
    expect(rows()).toEqual([key]);
  });

  test("a file that is not a valid marker for its own name is left alone; temp files are ignored", () => {
    const d = join(dir, DELIVERED_DIR);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "wrong-name.json"), marker(key));
    writeFileSync(join(d, hash(key) + ".tmp"), marker(key));
    writeFileSync(join(d, hash("x") + ".json"), "{not json");
    refreshReminderHost(core.db, dir, Date.now());
    expect(rows()).toEqual([]);
    expect(readdirSync(d).length).toBe(3);
  });

  test("old records go: ended occurrences and deleted appointments are cleared by the refresh (host mode has no tick)", () => {
    const now = Date.now();
    const id = mk("Keep", now + 60 * MIN, 5);
    const gone = mk("Gone", now + 90 * MIN, 5);
    const ins = core.db.prepare("INSERT INTO delivered_reminders (schedule_key, event_id, ends_at_ms, delivered_at_ms) VALUES (?,?,?,?)");
    ins.run("k-keep", id, now + 3_600_000, now);
    ins.run("k-ended", id, now - 1000, now - 5000);
    ins.run("k-deleted", "evt-deleted", now + 3_600_000, now);
    refreshReminderHost(core.db, dir, now);
    expect(rows()).toEqual(["k-keep"]);
    void gone;
  });

  test("the op imports before it builds the list: an imported key is not in the answer", () => {
    const now = Date.now();
    mk("A", now + 60 * MIN, 5);
    const k = upcoming(now)[0]!.schedule_key;
    putMarker(k);
    expect(upcoming(now)).toEqual([]);
    expect(rows()).toEqual([k]);
  });
});

describe("host mode (real service)", () => {
  test("TIDE_REMINDER_DELIVERY=host: a due reminder delivers nothing and no tool runs; the fire list has it; desktop mode still delivers", async () => {
    const bundle = buildSidecar("wp4host");
    const h = new RealSidecar("Host", bundle, 0, { TIDE_REMINDER_DELIVERY: "host", TIDE_REMINDER_TICK_MS: "200" });
    const d = new RealSidecar("Desk", bundle, 0, { TIDE_REMINDER_TICK_MS: "200" });
    try {
      for (const s of [h, d]) {
        s.start(); await s.ready();
        const start = Date.now() + 5 * MIN + 3_000; // the reminder is due in 3 s
        const e = await s.rpc("create_event", { input: { title: "Due", description: "", startMs: start, endMs: start + 10 * MIN, allDay: false } });
        await s.rpc("set_reminder", { event_id: e.id, minutes_before: 5, enabled: true });
      }
      const notes = (s: RealSidecar): string => existsSync(join(s.dir, "desktop-notifications.txt")) ? readFileSync(join(s.dir, "desktop-notifications.txt"), "utf8") : "";
      const t0 = Date.now();
      while (!notes(d).includes("Due") && Date.now() - t0 < 20_000) await new Promise((x) => setTimeout(x, 200));
      expect(notes(d)).toContain("Due"); // desktop mode: unchanged
      await new Promise((x) => setTimeout(x, 1500));
      expect(notes(h)).toBe("");
      expect(h.stderr.join("\n")).not.toMatch(/reminder dispatch/);
      const fires = JSON.parse(readFileSync(join(h.dir, FIRES_FILE), "utf8")).fires as Array<{ summary: string }>;
      expect(fires.length).toBe(1);
      expect(fires[0]!.summary).toMatch(/Due/);
      expect(existsSync(join(d.dir, FIRES_FILE))).toBe(false); // desktop never writes it
      // TD-156: every rewrite of the file (start, local write) is announced so the Android service re-arms its alarm.
      expect(h.notices.filter((n) => n === "reminders_updated").length).toBeGreaterThanOrEqual(3); // start, create, set
      expect(d.notices).not.toContain("reminders_updated");
      const before = h.notices.length;
      await h.rpc("reminders_upcoming", { now_ms: Date.now() });
      expect(h.notices.slice(before)).toContain("reminders_updated");
    } finally {
      for (const s of [h, d]) { try { await s.stop(); } catch { /* best effort */ } }
      removeBuild("wp4host");
    }
  }, 120_000);

  test("TIDE_PLATFORM=android: attention notices spawn no tool either", async () => {
    const { deliverMessage } = await import("../src/application/notification_delivery.ts");
    const old = process.env.TIDE_PLATFORM, oldFile = process.env.TIDE_NOTIFY_FILE;
    process.env.TIDE_PLATFORM = "android";
    delete process.env.TIDE_NOTIFY_FILE;
    try {
      const r = await new Promise<boolean>((res) => deliverMessage("s", "b", res));
      expect(r).toBe(false);
    } finally {
      if (old === undefined) delete process.env.TIDE_PLATFORM; else process.env.TIDE_PLATFORM = old;
      if (oldFile !== undefined) process.env.TIDE_NOTIFY_FILE = oldFile;
    }
  });
});

describe("retry_quarantine in host mode (real service)", () => {
  test("a retried held-back change that moves an event rewrites the fire list and announces it (TD-156)", async () => {
    const tag = "wp4retry";
    const bundle = buildDebugBundle(tag);
    const all: RealSidecar[] = [];
    try {
      const a = mkDev("rq-a", bundle, all);
      const b = mkDev("rq-b", bundle, all, {}, { TIDE_REMINDER_DELIVERY: "host" });
      await readyAll([a, b]);
      await pairDevices(a, b);
      const T0 = Date.UTC(2028, 4, 1, 9), T1 = Date.UTC(2028, 4, 2, 15);
      const e = await a.rpc("create_event", { input: { title: "Short", description: "", startMs: T0, endMs: T0 + 3_600_000, allDay: false } });
      await a.rpc("set_reminder", { event_id: e.id, minutes_before: 5, enabled: true });
      expect((await dial(b, a)).ok).toBe(true);
      const fires = (): Array<{ at_ms: number; summary: string }> => JSON.parse(readFileSync(join(b.dir, FIRES_FILE), "utf8")).fires;
      expect(fires().map((f) => f.at_ms)).toEqual([T0 - 5 * MIN]);
      // A set-aside original (a record of another device that moves the event) is planted in the stopped database of B
      const P = fakeId("rq-origin");
      await stopKeep(b);
      plantQuarantine(b, { ...evRec(P, 1, 1_900_000_000_000, { extraClock: { [a.deviceId]: 100 } }), entity_id: e.id, field_path: "schedule",
        payload: { value: { startMs: T1, endMs: T1 + 3_600_000, allDay: false } } }, "held_back:planted for the test", P); // not an invalid_change_record reason: the start-up re-check leaves it for Retry
      await startAgain(b);
      const rows = q<{ quarantine_id: number }>(b, "SELECT quarantine_id FROM quarantine WHERE resolved_reason IS NULL");
      expect(rows.length, "the planted original is set aside at B").toBe(1);
      expect(fires().map((f) => f.at_ms), "nothing moved yet").toEqual([T0 - 5 * MIN]);
      const before = b.notices.length;
      const r = await b.rpc("retry_quarantine", { quarantine_id: rows[0]!.quarantine_id });
      expect(r.outcome, JSON.stringify(r)).toBe("applied");
      expect(fires().map((f) => f.at_ms), "the list follows the moved event").toEqual([T1 - 5 * MIN]);
      expect(b.notices.slice(before), "and the service announces it").toContain("reminders_updated");
    } finally {
      for (const d of all) { try { await d.stop(); } catch { /* best effort */ } }
      removeDebugBundle(tag);
    }
  }, 300_000);
});
