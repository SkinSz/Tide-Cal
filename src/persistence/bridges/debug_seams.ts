import { existsSync, readFileSync, writeFileSync } from "node:fs";
// Debug-only seams (design-A1 section 11). Compiled into the Step B harness bundle ONLY
// (`npm run sidecar:build -- --debug-seams --outfile=dist/stepb/...`); a release build aliases this module to an empty
// stub. The op that reaches it is never listed in the Rust shell (sync_op ALLOWED, generate_handler!).
import type { EventCore } from "./event_core.ts";
import { makeEntityMutator } from "./sync_service.ts";
import { createLocalChange } from "../database.ts";

export const DEFAULT_CALENDAR = "local";

/**
 * debug_set_calendar { calendar_id?: string (default "local"), title?: string, color?: string | null }
 * Writes one change per given field (entity_type calendar, field_path "title" / "color", operation set) through
 * createLocalChange with the entity mutator, so the row and the change record land in one transaction.
 */
export function debugSetCalendar(core: EventCore, args: Record<string, unknown>): { written: string[] } {
  const id = args.calendar_id === undefined ? DEFAULT_CALENDAR : args.calendar_id;
  if (typeof id !== "string" || id.length === 0) throw new Error("debug_set_calendar: calendar_id must be a non-empty string");
  const fields: Array<["title" | "color", string | null]> = [];
  if (args.title !== undefined) {
    if (typeof args.title !== "string" || args.title.length === 0) throw new Error("debug_set_calendar: title must be a non-empty string");
    fields.push(["title", args.title]);
  }
  if (args.color !== undefined) {
    if (args.color !== null && typeof args.color !== "string") throw new Error("debug_set_calendar: color must be a string or null");
    fields.push(["color", args.color as string | null]);
  }
  if (fields.length === 0) throw new Error("debug_set_calendar: give title and/or color");
  const mutate = makeEntityMutator();
  core.db.transaction(() => {
    for (const [field, value] of fields) {
      const hlc = core.hlcNow();
      createLocalChange(
        core.db,
        core.selfDeviceId,
        { entity_id: id, entity_type: "calendar", field_path: field, operation: "set", payload: { value }, hlc_now: () => hlc },
        (db, rec) => mutate(db, rec),
      );
    }
  })();
  return { written: fields.map(([f]) => f) };
}

import { LIMITS } from "../../sync/record_limits.ts";

/**
 * Harness-only limit overrides (SEAMS.md B-L): per-instance environment variables read once at start, each replacing one
 * constant of record_limits.ts. This module exists only in a --debug-seams bundle; a release bundle ignores them all.
 */
export function applyLimitOverrides(env: NodeJS.ProcessEnv): void {
  const map: Array<[string, keyof typeof LIMITS]> = [
    ["TIDE_LIMIT_RECORD_BYTES", "recordBytes"],
    ["TIDE_LIMIT_TITLE", "title"],
    ["TIDE_LIMIT_NOTES", "notes"],
    ["TIDE_LIMIT_ORIGIN_BYTES", "originBytes"],
    ["TIDE_LIMIT_GLOBAL_BYTES", "globalBytes"],
    ["TIDE_LIMIT_UNATTRIBUTED_BYTES", "unattributedBytes"],
    ["TIDE_LIMIT_HAYWIRE_COUNT", "haywireCount"],
    ["TIDE_LIMIT_HAYWIRE_WINDOW_MS", "haywireWindowMs"],
  ];
  for (const [name, key] of map) {
    const raw = env[name];
    if (raw === undefined || !/^\d+$/.test(raw.trim())) continue;
    LIMITS[key] = Number(raw.trim());
    console.error(`[tide] test limit override: ${name}=${raw.trim()}`);
  }
}

/**
 * TIDE_TEST_FAIL_ENGINE_CREATE=n: the next n inbound sessions throw where the sync engine is created (design test 12).
 * The remaining count is kept in a small file beside the database, so a restart of the instance (the harness restarts
 * a device to plant trusted peers) does not re-arm it.
 */
export function engineCreateFault(inbound: boolean): void {
  if (!inbound || !/^\d+$/.test(process.env.TIDE_TEST_FAIL_ENGINE_CREATE ?? "")) return;
  const db = process.env.TIDE_DB_PATH;
  if (db === undefined) return;
  const file = `${db}.engine_fault_left`;
  const left = existsSync(file) ? Number(readFileSync(file, "utf8")) : Number(process.env.TIDE_TEST_FAIL_ENGINE_CREATE);
  if (left <= 0) return;
  writeFileSync(file, String(left - 1));
  throw new Error("injected failure while creating the sync session");
}
