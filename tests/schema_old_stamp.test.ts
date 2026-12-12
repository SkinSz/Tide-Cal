// An existing DB that lacks the v7 reminder columns is repaired/migrated on
// open, whatever its schema stamp. Fixture = a real current-schema file DB
// with 3 events, then the two columns dropped and the stamp rewritten. No
// dependence on any real user data (replaces the smoke_prod_* tests).
import { afterEach, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "../src/persistence/schema.ts";
import { EventCore } from "../src/persistence/bridges/event_core.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function oldDb(stamp: number): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-oldstamp-"));
  dirs.push(dir);
  const path = join(dir, "t.db");
  const core = new EventCore(path, "d-old-stamp");
  for (let i = 0; i < 3; i++) {
    const startMs = Date.UTC(2026, 8, 10 + i, 9, 0);
    core.createEvent({ title: `E${i}`, description: "", startMs, endMs: startMs + 3_600_000, allDay: false });
  }
  // A reminder row that exists before the column is added: ADD COLUMN must keep it (NULL enabled = active).
  core.setReminder(core.listEvents()[0]!.id, { minutesBefore: 15, enabled: true });
  core.db.close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE reminders DROP COLUMN enabled; ALTER TABLE events DROP COLUMN all_day_reminder_time;");
  raw.prepare("UPDATE schema_version SET version = ?").run(stamp);
  raw.close();
  return path;
}

describe("old-stamp DB gains the reminder columns on open", () => {
  const cases: Array<[string, number]> = [
    ["a: stamp == SCHEMA_VERSION (repair branch)", SCHEMA_VERSION],
    ["b: stamp 7 (forward migration)", 7],
    ["c: stamp 6 (pre-reminder DB)", 6],
  ];
  for (const [name, stamp] of cases) {
    test(name, () => {
      const core = new EventCore(oldDb(stamp), "d-old-stamp");
      const cols = (t: string) =>
        (core.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols("reminders")).toContain("enabled");
      expect(cols("events")).toContain("all_day_reminder_time");
      const events = core.listEvents();
      expect(events).toHaveLength(3);
      const id = events[0]!.id;
      expect(core.reminderFor(id), "the pre-existing reminder row survives with the column default").toEqual({ minutesBefore: 15, enabled: true, atTime: null });
      core.setReminder(id, { minutesBefore: 15, enabled: true });
      expect(core.reminderFor(id)).toEqual({ minutesBefore: 15, enabled: true, atTime: null });
      core.clearReminder(id);
      expect(core.reminderFor(id)).toBeNull();
      expect((core.db.prepare("SELECT version FROM schema_version").get() as { version: number }).version).toBe(SCHEMA_VERSION);
      core.db.close();
    });
  }
});
