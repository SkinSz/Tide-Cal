// Shared helpers for the Step B tests (TD-081 all-day reminders, owner decision 2a). Not a test file.
//
// Engine tests drive the REAL reminder runtime (src/application/reminder_runtime.ts, the same code
// the backend runs) with a simulated clock over the REAL database layer (EventCore on a real SQLite
// file). Delivery is a recording stand-in, so nothing is ever shown on the desktop.
// A "restart" is a NEW runtime over the SAME database file with the clock moved on.
import { rmSync } from "node:fs";
import { makeDevice, guardProcess, type Device } from "../probes/sync_probe_helpers.ts";
import type { ScheduledFire } from "../../src/application/reminder_engine.ts";

export { guardProcess };

export const L = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s, 0).getTime();
export const U = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s, 0);
export const MIN = 60_000;
export const TICK = 30_000; // DC-22 section 10.6 check interval

/** Set the device time zone for this process and prove that it took effect (loud failure if not). */
export function setTz(tz: string): void {
  process.env.TZ = tz;
  const jul = new Date(Date.UTC(2027, 6, 1, 12, 0)).getTimezoneOffset(); // minutes WEST of UTC
  const jan = new Date(Date.UTC(2027, 0, 1, 12, 0)).getTimezoneOffset();
  const want: Record<string, [number, number]> = {
    "Europe/Berlin": [-120, -60],
    "America/New_York": [240, 300],
    "Asia/Tokyo": [-540, -540],
    "Australia/Sydney": [-600, -660],
    UTC: [0, 0],
  };
  const w = want[tz];
  if (w === undefined) throw new Error(`setTz: unknown test zone ${tz}`);
  if (jul !== w[0] || jan !== w[1]) {
    throw new Error(`setTz(${tz}) did not take effect in this process (offsets jul=${jul} jan=${jan}); run with pool=forks`);
  }
}

export interface Harness {
  dev: Device;
  clock: { now: number };
  delivered: ScheduledFire[];
  start(): Promise<{ tick(): void; startedAtMs: number }>;
  /** tick every 30 s from the current clock until `toMs` (inclusive) */
  run(rt: { tick(): void }, toMs: number): void;
  /** jump the clock to 60 s before `instant`, then tick every 30 s until 60 s after it */
  around(rt: { tick(): void }, instant: number): void;
  localRows(): Array<{ schedule_key: string; event_id: string; ends_at_ms: number; delivered_at_ms: number }>;
  firstSeen(): Array<{ schedule_key: string; event_id: string; first_seen_ms: number; ends_at_ms: number }>;
}

// Apply-time first-seen notes (DC-22 C.6) are written by the database layer with THIS process's Date.now()
// (the same clock the real backend shifts with TIDE_TEST_CLOCK_OFFSET_MS, SEAMS S-4). The engine harness
// therefore makes Date.now() return the simulated clock of the harness that was touched last (created,
// started, run, or used through wholeDay/setRem/useClock), so a local edit at simulated time T stores T.
const realDateNow = Date.now.bind(Date);
let activeClock: { now: number } | null = null;
function installClockSeam(): void {
  if ((Date.now as any).__stepb !== true) {
    const f: any = () => (activeClock !== null ? activeClock.now : realDateNow());
    f.__stepb = true;
    Date.now = f;
  }
}
/** Make Date.now() follow this harness's simulated clock (for direct core calls in a test). */
export function useClock(h: { clock: { now: number } }): void { installClockSeam(); activeClock = h.clock; }

const devs: Device[] = [];
export function cleanupDevices(): void {
  activeClock = null;
  Date.now = realDateNow;
  for (const d of devs.splice(0)) {
    try { d.db.close(); } catch { /* closed */ }
    try { rmSync(d.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export async function loadRuntimeFactory(): Promise<any> {
  const mod: any = await import("../../src/application/reminder_runtime.ts");
  return mod.createReminderRuntime;
}

export function harness(tag: string, startClock: number): Harness {
  const dev = makeDevice(tag);
  devs.push(dev);
  const clock = { now: startClock };
  useClock({ clock });
  const delivered: ScheduledFire[] = [];
  const h: Harness = {
    dev, clock, delivered,
    async start() {
      useClock(h);
      const create = await loadRuntimeFactory();
      return create({
        db: dev.db,
        now: () => clock.now,
        deliver: (fire: ScheduledFire, onResult: (ok: boolean) => void) => {
          delivered.push(fire);
          onResult(true);
        },
        log: () => { /* quiet */ },
      });
    },
    run(rt, toMs) {
      useClock(h);
      while (clock.now < toMs) {
        clock.now = Math.min(clock.now + TICK, toMs);
        rt.tick();
      }
    },
    around(rt, instant) {
      useClock(h);
      clock.now = instant - 2 * TICK;
      rt.tick();
      h.run(rt, instant + 2 * TICK);
    },
    localRows() {
      return dev.db.prepare("SELECT schedule_key, event_id, ends_at_ms, delivered_at_ms FROM delivered_reminders").all() as any;
    },
    firstSeen() {
      // The table does not exist before the schema change: that failure IS a red state.
      return dev.db.prepare("SELECT schedule_key, event_id, first_seen_ms, ends_at_ms FROM reminder_first_seen").all() as any;
    },
  };
  return h;
}

/** A whole-day appointment on local date y-mo-d (dialog convention: end = next local midnight). */
export function wholeDay(h: Harness, title: string, y: number, mo: number, d: number, rule?: string): { id: string } {
  useClock(h);
  return h.dev.core.createEvent({
    title, description: "",
    startMs: new Date(y, mo - 1, d).getTime(),
    endMs: new Date(y, mo - 1, d + 1).getTime(),
    allDay: true,
    ...(rule !== undefined ? { recurrenceRule: rule } : {}),
  });
}

/** setReminder with the new optional at_time (SEAM S-1); extra field is ignored by today's code. */
export function setRem(h: Harness, eventId: string, atTime: string | null | undefined, minutesBefore = 0, enabled = true): void {
  useClock(h);
  (h.dev.core as any).setReminder(eventId, {
    minutesBefore, enabled,
    ...(atTime !== undefined ? { atTime } : {}),
  });
}

/** Everything the engine must NOT touch when it only reads a reminder: events, reminders, changes. */
export function dumpSynced(dev: Device): string {
  const q = (sql: string): unknown[] => dev.db.prepare(sql).all();
  return JSON.stringify({
    events: q("SELECT * FROM events ORDER BY event_id"),
    reminders: q("SELECT * FROM reminders ORDER BY member_id"),
    changes: q("SELECT * FROM changes ORDER BY change_id"),
  });
}
