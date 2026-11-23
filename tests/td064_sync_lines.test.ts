// T9: the outcome line per device, for the paired-devices view (A2) and for a manual Sync now.
// Tests-first: red on stage-1 code because `sync_line` / `manualSyncLine` do not exist and the shell
// never sends the per-device results to the window.
//
// Which part is what:
//   * UNIT / SEAM  pure line shaping (frontend/paired_devices.ts) from the data shapes the backend
//                  returns (interface: tests/completion_rule_helpers.ts header).
//   * SEAM (source) the shell emits the per-device manual results as "tide://sync-results" and the
//                  window listens for it (a Rust unit test of the same fact is in lib.rs).
//   * REAL TRANSPORT one real sync between two built sidecars produces the result that is then run
//                  through manualSyncLine (the outcome data itself is proven by T1-T7).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as pd from "../frontend/paired_devices.ts";
import { RealSidecar, buildSidecar, freePort, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";
import { addEvents } from "./completion_rule_helpers.ts";

const NAME = "Anna's phone";
const NO_ADDRESS = `No address known for device ${NAME} yet. Searching the network; try again in a moment.`;

type Entry = { device_id: string; ok: boolean; result?: unknown; error?: string };
const line = (e: Entry): string => {
  expect(typeof (pd as Record<string, unknown>).manualSyncLine, "frontend/paired_devices.ts must export manualSyncLine(deviceName, entry)").toBe("function");
  return (pd as unknown as { manualSyncLine(n: string, e: Entry): string }).manualSyncLine(NAME, e);
};
const ok = (outcome: Record<string, unknown>): Entry => ({
  device_id: "d-x",
  ok: true,
  result: { device_id: "d-x", endpoint: { host: "127.0.0.1", port: 1 }, attempts: [], session: {}, outcome },
});

describe("T9 manual Sync now: one outcome line per device", () => {
  test("complete", () => {
    const l = line(ok({ state: "complete", needed: 441, received: 441 }));
    expect(l).toContain(NAME);
    expect(l).toMatch(/\bcomplete\b/i);
    expect(l).not.toMatch(/incomplete|failed|couldn.t|waiting/i);
  });
  test("incomplete after an interrupted connection shows progress and says it continues", () => {
    const l = line(ok({ state: "incomplete", needed: 3001, received: 2560, reason: "interrupted" }));
    expect(l).toContain(NAME);
    expect(l).toMatch(/2,560 of 3,001/);
    expect(l).toMatch(/continuing on next sync/i);
    expect(l, "never shown as complete/OK").not.toMatch(/\bcomplete\b|\bOK\b/i);
  });
  test("incomplete because a change is held shows the REASON, not a count (A1)", () => {
    const l = line(
      ok({ state: "incomplete", needed: 5, received: 4, reason: "held", message: `Waiting on a change from device ${NAME}` }),
    );
    expect(l).toMatch(/waiting on a change from device/i);
    expect(l).not.toMatch(/\d+ of \d+/);
  });
  test("incomplete because the other device cannot send shows the REASON (A1)", () => {
    const msg = `Device ${NAME} couldn't send 3 changes: it no longer has them.`;
    const l = line(ok({ state: "incomplete", needed: 20, received: 17, reason: "not_servable", message: msg }));
    expect(l).toContain(msg);
    expect(l).not.toMatch(/\bcomplete\b|\bOK\b/i);
  });
  test("failed (refused, version mismatch, transport error) shows the error", () => {
    const l = line({ device_id: "d-x", ok: false, error: "no address synced: 127.0.0.1:1 connect_failed (The other device runs an incompatible version of Tide.)" });
    expect(l).toContain(NAME);
    expect(l).toMatch(/failed|could not|couldn.t/i);
    expect(l).toMatch(/incompatible version/i);
  });
  test(`no known address: "${NO_ADDRESS}"`, () => {
    // today this text exists only in the shell's log (lib.rs no_address_message)
    const l = line({ device_id: "d-x", ok: false, error: NO_ADDRESS });
    expect(l).toContain(NO_ADDRESS);
    expect(l, "not wrapped as a failure of the sync itself").not.toMatch(/failed/i);
  });
});

describe("T9 paired-devices view: one line per device (A2)", () => {
  const base = {
    device_id: "d-7178a859" + "a".repeat(56),
    level: 0,
    recommend_unpair: false,
    window_invalid: 0,
    window_total: 0,
    window_ratio: 0,
    dropped_while_throttled: 0,
    paired: true,
    label: NAME,
    short_id: "7178a859",
    nickname: null,
    announced_name: null,
    paired_at: 1,
    ladder_label: "normal",
    hard_block: null,
    tally: null,
  };
  const syncLine = (last_sync: unknown): unknown =>
    (pd.shapePairedDevices([{ ...base, last_sync } as never])[0] as unknown as { sync_line?: string }).sync_line;
  const at = Date.UTC(2026, 10, 22, 14, 2);

  test("never synced", () => {
    expect(syncLine(null)).toMatch(/no sync yet|not synced yet/i);
  });
  test("complete", () => {
    expect(syncLine({ at_ms: at, pull: { state: "complete", needed: 441, received: 441 }, peer: "complete" })).toMatch(
      /^Last sync \d{1,2}:\d{2}: complete$/,
    );
  });
  test("incomplete: progress per sync", () => {
    expect(
      syncLine({ at_ms: at, pull: { state: "incomplete", needed: 3001, received: 2560, reason: "interrupted" }, peer: "complete" }),
    ).toMatch(/^Last sync \d{1,2}:\d{2}: 2,560 of 3,001 changes, continuing on next sync$/);
  });
  test("incomplete: held change shows the reason", () => {
    expect(
      syncLine({
        at_ms: at,
        pull: { state: "incomplete", needed: 5, received: 4, reason: "held", message: `Waiting on a change from device ${NAME}` },
        peer: "complete",
      }),
    ).toMatch(/Waiting on a change from device/);
  });
  test("what the other device received is part of the line when it may be incomplete (S3)", () => {
    expect(syncLine({ at_ms: at, pull: { state: "complete", needed: 0, received: 0 }, peer: "may_not_have_all" })).toMatch(
      /may not have received everything/i,
    );
  });
  test("failed", () => {
    expect(syncLine({ at_ms: at, pull: { state: "failed", message: "The other device runs an incompatible version of Tide." }, peer: "unknown" })).toMatch(
      /^Last sync failed: The other device runs an incompatible version of Tide\./,
    );
  });
});

describe("T9 shell seam: the per-device results of a manual Sync now reach the window", () => {
  const root = join(import.meta.dirname, "..");
  test('the shell emits "tide://sync-results" (today the results, incl. "No address known", are log-only)', () => {
    const lib = readFileSync(join(root, "src-tauri", "src", "lib.rs"), "utf8");
    expect(lib).toMatch(/emit\(\s*"tide:\/\/sync-results"/);
  });
  test('the window listens for "tide://sync-results"', () => {
    const files = readdirSync(join(root, "frontend")).filter((f) => f.endsWith(".ts"));
    const hit = files.filter((f) => readFileSync(join(root, "frontend", f), "utf8").includes("tide://sync-results"));
    expect(hit, "a frontend module must subscribe to tide://sync-results").not.toEqual([]);
  });
});

describe("T9 real transport -> line", () => {
  let a: RealSidecar;
  let b: RealSidecar;
  beforeAll(async () => {
    const bundle = buildSidecar("td064-lines");
    a = new RealSidecar("lines-a", bundle, await freePort());
    b = new RealSidecar("lines-b", bundle, await freePort());
    a.start();
    b.start();
    await a.ready();
    await b.ready();
    await pairDevices(a, b);
  }, 180_000);
  afterAll(async () => {
    await a?.stop();
    await b?.stop();
    removeBuild("td064-lines");
  });

  test("a real sync result becomes a 'complete' line for that device", { timeout: 60_000 }, async () => {
    await addEvents(b, 12, "R");
    const result = await syncWith(a, b);
    expect(typeof (pd as Record<string, unknown>).manualSyncLine).toBe("function");
    const l = line({ device_id: b.deviceId, ok: true, result });
    expect(l).toContain(NAME);
    expect(l).toMatch(/\bcomplete\b/i);
  });
});

// TD-120 item 4: a device whose name is a word the generic sentences contain keeps its name.
import { manualSyncLine as td120Line } from "../frontend/sync_lines.ts";
import { test as td120Test, expect as td120Expect } from "vitest";
td120Test("TD-120: a device named Tide or device keeps its name in the Sync now line", () => {
  for (const name of ["Tide", "device"]) {
    td120Expect(td120Line(name, { device_id: "d", ok: false, error: "The other device runs an incompatible version of Tide. Update Tide on both devices to the same version." })).toBe(
      `${name}: sync failed: The other device runs an incompatible version of Tide. Update Tide on both devices to the same version.`,
    );
    td120Expect(td120Line(name, { device_id: "d", ok: false, error: "The connection was interrupted." })).toBe(`${name}: sync failed: The connection was interrupted.`);
  }
  td120Expect(td120Line("Anna's phone", { device_id: "d", ok: false, error: "Could not connect to Anna's phone." })).toBe("Sync failed: Could not connect to Anna's phone.");
});

td120Test("TD-120 review r1: shell 'no longer paired' sentence and the held sentence match exactly", () => {
  td120Expect(td120Line("Anna's phone", { device_id: "d", ok: false, error: "Anna's phone is no longer paired with this device." })).toBe("Sync failed: Anna's phone is no longer paired with this device.");
  td120Expect(td120Line("Anna", { device_id: "d", ok: true, result: { outcome: { state: "incomplete", needed: 1, received: 0, reason: "held", message: "Waiting on a change from device Anna's phone" } } })).toBe("Anna: Waiting on a change from device Anna's phone");
  td120Expect(td120Line("Anna", { device_id: "d", ok: true, result: { outcome: { state: "incomplete", needed: 1, received: 0, reason: "held", message: "Waiting on a change from device Anna" } } })).toBe("Waiting on a change from device Anna");
});
