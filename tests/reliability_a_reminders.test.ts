// Step A, R1-R6 (DC-22 amendment B.1-B.4, TD-080): reminders fire once; missed labels.
// Simulated clock + the REAL database layer (EventCore on a real SQLite file). Delivery is a
// recording stand-in for the notification service, so nothing is ever shown on the desktop.
//
// These tests drive the reminder runtime through the seam described in SEAMS.md (S-R):
//   createReminderRuntime({ db, now, deliver, log? }) -> { tick(), startedAtMs }
//   - creating the runtime IS the service start: startedAtMs = now() at that instant
//   - tick() is one check (the first call after creation is the initial check at start-up)
//   - deliver(fire, onResult) receives the fire; calling onResult(true) confirms delivery
// A "restart" is a NEW runtime over the SAME database file with the clock moved on.
import { afterAll, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { makeDevice, guardProcess } from "./probes/sync_probe_helpers.ts";
import type { ScheduledFire } from "../src/application/reminder_engine.ts";

guardProcess();
const devs: Array<ReturnType<typeof makeDevice>> = [];
afterAll(() => {
  for (const d of devs) {
    try { d.db.close(); } catch { /* closed */ }
    try { rmSync(d.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const L = (y: number, mo: number, d: number, h: number, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const MIN = 60_000;
const TICK = 30_000; // DC-22 §10.6 check interval

async function loadRuntimeFactory(): Promise<any> {
  // The seam module does not exist before Step B; the import failure IS the red state.
  const mod: any = await import("../src/application/reminder_runtime.ts");
  return mod.createReminderRuntime;
}

interface Harness {
  dev: ReturnType<typeof makeDevice>;
  clock: { now: number };
  delivered: ScheduledFire[];
  start(): Promise<{ tick(): void; startedAtMs: number }>;
  /** tick every 30 s from the current clock until `toMs` (inclusive) */
  run(rt: { tick(): void }, toMs: number): void;
  localRows(): Array<{ schedule_key: string; event_id: string; ends_at_ms: number; delivered_at_ms: number }>;
}

function harness(tag: string, startClock: number): Harness {
  const dev = makeDevice(tag);
  devs.push(dev);
  const clock = { now: startClock };
  const delivered: ScheduledFire[] = [];
  return {
    dev, clock, delivered,
    async start() {
      const create = await loadRuntimeFactory();
      return create({
        db: dev.db,
        now: () => clock.now,
        deliver: (fire: ScheduledFire, onResult: (ok: boolean) => void) => {
          delivered.push(fire);
          onResult(true); // the notification service confirmed
        },
      });
    },
    run(rt, toMs) {
      while (clock.now < toMs) {
        clock.now = Math.min(clock.now + TICK, toMs);
        rt.tick();
      }
    },
    localRows() {
      return dev.db.prepare("SELECT schedule_key, event_id, ends_at_ms, delivered_at_ms FROM delivered_reminders").all() as any;
    },
  };
}

// Appointment 2027-01-20 14:00-15:00, reminder 15 min before (fire time 13:45).
function oneShot(h: Harness): string {
  const e = h.dev.core.createEvent({ title: "Review", description: "", startMs: L(2027, 1, 20, 14), endMs: L(2027, 1, 20, 15), allDay: false });
  h.dev.core.setReminder(e.id, { minutesBefore: 15, enabled: true });
  return e.id;
}

describe("DC-22 B.4 / TD-080: reminders fire once", () => {
  test("R1: restart after a reminder fired, appointment still running -> no second notification", async () => {
    const h = harness("R1", L(2027, 1, 20, 13, 0));
    oneShot(h);
    const rt1 = await h.start();
    rt1.tick(); // initial check at start-up
    h.run(rt1, L(2027, 1, 20, 13, 50));
    expect(h.delivered, "fired once before the restart").toHaveLength(1);
    expect(h.localRows(), "the delivery is recorded in the local table").toHaveLength(1);

    h.clock.now = L(2027, 1, 20, 14, 10); // service restarts while the appointment is running
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, L(2027, 1, 20, 14, 20));
    expect(h.delivered, "no second notification after the restart").toHaveLength(1);
  });

  test("R2: restart after the appointment ended -> record removed, nothing fires", async () => {
    const h = harness("R2", L(2027, 1, 20, 13, 0));
    oneShot(h);
    const rt1 = await h.start();
    rt1.tick();
    h.run(rt1, L(2027, 1, 20, 13, 50));
    expect(h.delivered).toHaveLength(1);
    expect(h.localRows()).toHaveLength(1);

    h.clock.now = L(2027, 1, 20, 15, 30); // appointment (ends 15:00) is over
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, L(2027, 1, 20, 15, 35));
    expect(h.delivered, "nothing fires").toHaveLength(1);
    expect(h.localRows(), "the record is removed once the occurrence ended").toHaveLength(0);
  });

  test("R3: fire time 10 s after start, first check at 30 s -> ON TIME", async () => {
    const h = harness("R3", L(2027, 1, 20, 13, 44, 50));
    oneShot(h); // fire time 13:45:00 = start + 10 s
    const rt = await h.start();
    rt.tick(); // initial check at start: not due yet
    expect(h.delivered).toHaveLength(0);
    h.clock.now += TICK; // first interval check at start + 30 s
    rt.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.fire_at_ms).toBe(L(2027, 1, 20, 13, 45));
    expect(h.delivered[0]!.missed, "labelled ON TIME").toBe(false);
  });

  test("R4: checks paused 13:58 -> 14:05, fire time 14:00 -> delivered once, MISSED, shows 14:00", async () => {
    const h = harness("R4", L(2027, 1, 20, 13, 0));
    // starts 14:00, reminder 0 min before: fire time 14:00 = event start (label 14:00 too)
    const e = h.dev.core.createEvent({ title: "Call", description: "", startMs: L(2027, 1, 20, 14), endMs: L(2027, 1, 20, 15), allDay: false });
    h.dev.core.setReminder(e.id, { minutesBefore: 0, enabled: true });
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 20, 13, 58));
    expect(h.delivered).toHaveLength(0);
    h.clock.now = L(2027, 1, 20, 14, 5); // timers were suspended (sleep); first check after resume
    rt.tick();
    expect(h.delivered, "delivered once").toHaveLength(1);
    expect(h.delivered[0]!.missed, "more than 30 s late: MISSED").toBe(true);
    expect(h.delivered[0]!.fire_at_ms, "with its original time").toBe(L(2027, 1, 20, 14, 0));
    expect(h.delivered[0]!.event_start_label).toContain("14:00");
    h.run(rt, L(2027, 1, 20, 14, 10));
    expect(h.delivered, "still once").toHaveLength(1);
  });

  test("R5: appointment deleted -> its record removed", async () => {
    const h = harness("R5", L(2027, 1, 20, 13, 0));
    const id = oneShot(h);
    const rt = await h.start();
    rt.tick();
    h.run(rt, L(2027, 1, 20, 13, 50));
    expect(h.localRows()).toHaveLength(1);
    h.dev.core.deleteEvent(id);
    h.clock.now += TICK;
    rt.tick();
    expect(h.localRows(), "record removed with the appointment").toHaveLength(0);
  });

  test("R6: recurring appointment: occurrence 1 delivered -> occurrence 2 still fires; a restart between changes nothing", async () => {
    const h = harness("R6", L(2027, 1, 18, 8, 0));
    // Mondays 09:00-10:00, reminder 15 min before: fire times 08:45 on 18 Jan and 25 Jan.
    const e = h.dev.core.createEvent({
      title: "Standup", description: "", startMs: L(2027, 1, 18, 9), endMs: L(2027, 1, 18, 10),
      allDay: false, recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
    });
    h.dev.core.setReminder(e.id, { minutesBefore: 15, enabled: true });

    const rt1 = await h.start();
    rt1.tick();
    h.run(rt1, L(2027, 1, 18, 8, 50));
    expect(h.delivered, "occurrence 1 delivered").toHaveLength(1);
    expect(h.delivered[0]!.fire_at_ms).toBe(L(2027, 1, 18, 8, 45));
    const rows1 = h.localRows();
    expect(rows1).toHaveLength(1);
    expect(rows1[0]!.schedule_key, "the key identifies ONE occurrence, not the plain event id").not.toBe(e.id);
    expect(rows1[0]!.schedule_key).toContain(String(L(2027, 1, 18, 8, 45)));

    // restart between the two occurrences, occurrence 1 still running
    h.clock.now = L(2027, 1, 18, 9, 30);
    const rt2 = await h.start();
    rt2.tick();
    h.run(rt2, L(2027, 1, 18, 9, 40));
    expect(h.delivered, "occurrence 1 does not fire again after the restart").toHaveLength(1);

    // a week later (clock jumps; the service keeps running, checks resume just before 08:45)
    h.clock.now = L(2027, 1, 25, 8, 44, 0);
    rt2.tick();
    h.run(rt2, L(2027, 1, 25, 8, 50));
    expect(h.delivered, "occurrence 2 still fires").toHaveLength(2);
    expect(h.delivered[1]!.fire_at_ms).toBe(L(2027, 1, 25, 8, 45));
    expect(new Set(h.delivered.map((f) => f.key)).size, "two distinct occurrence keys").toBe(2);

    // another restart: neither occurrence fires again
    h.clock.now = L(2027, 1, 25, 9, 20);
    const rt3 = await h.start();
    rt3.tick();
    h.run(rt3, L(2027, 1, 25, 9, 30));
    expect(h.delivered, "exactly one notification per occurrence").toHaveLength(2);
  });
});
