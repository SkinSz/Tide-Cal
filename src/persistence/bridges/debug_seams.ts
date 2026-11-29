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
