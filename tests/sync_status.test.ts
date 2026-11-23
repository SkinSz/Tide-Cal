// Toolbar sync status (owner D3A, 2026-11-23): "Synced" only when every paired
// device's last sync completed in both directions; anything less says so.
import { describe, expect, test } from "vitest";
import { summarizeSync } from "../frontend/sync_status.ts";
import type { PairedDeviceRow } from "../frontend/paired_devices.ts";

const NOW = new Date();
const AT = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 14, 5).getTime();

function row(over: Partial<PairedDeviceRow> = {}): PairedDeviceRow {
  return {
    device_id: "d-aaaaaaaa11111111",
    level: 0,
    recommend_unpair: false,
    window_invalid: 0,
    window_total: 0,
    window_ratio: 0,
    dropped_while_throttled: 0,
    paired: true,
    label: "Laptop",
    short_id: "aaaaaaaa",
    nickname: null,
    announced_name: null,
    paired_at: 1700000000000,
    ladder_label: "observe",
    hard_block: null,
    tally: null,
    last_sync: { at_ms: AT, pull: { state: "complete" }, peer: "complete" },
    ...over,
  } as PairedDeviceRow;
}

describe("toolbar sync status", () => {
  test("nothing paired: leads to pairing", () => {
    const v = summarizeSync([]);
    expect(v.text).toBe("No devices paired");
    expect(v.unpaired).toBe(true);
  });

  test("one device, complete both ways: names it with the time", () => {
    const v = summarizeSync([row()]);
    expect(v.text).toBe("Synced with Laptop · 14:05");
    expect(v.tone).toBe("ok");
    expect(v.detail).toContain("Laptop: Last sync 14:05: complete");
  });

  test("two devices complete: counts them, latest time", () => {
    const v = summarizeSync([row(), row({ device_id: "d-b", label: "PC", last_sync: { at_ms: AT - 60_000, pull: { state: "complete" }, peer: "complete" } })]);
    expect(v.text).toBe("Synced with 2 devices · 14:05");
  });

  test("the other side may not have everything: never 'Synced'", () => {
    const v = summarizeSync([row({ last_sync: { at_ms: AT, pull: { state: "complete" }, peer: "may_not_have_all" } })]);
    expect(v.text).toBe("Last sync incomplete · 14:05");
    expect(v.tone).toBe("attention");
  });

  test("partial pull: never 'Synced'", () => {
    const v = summarizeSync([row({ last_sync: { at_ms: AT, pull: { state: "incomplete", needed: 10, received: 4, reason: "interrupted" }, peer: "complete" } })]);
    expect(v.text).toMatch(/^Last sync incomplete/);
  });

  test("one device never synced: says how many did", () => {
    const v = summarizeSync([row(), row({ device_id: "d-b", label: "PC", last_sync: null })]);
    expect(v.text).toBe("Synced with 1 of 2 devices · 14:05");
    expect(v.tone).toBe("neutral");
  });

  test("no device ever synced", () => {
    expect(summarizeSync([row({ last_sync: null })]).text).toBe("Not synced yet");
  });

  test("a sync from another day shows its date, never just a time (review r1 m1)", () => {
    const old = AT - 3 * 86_400_000;
    const v = summarizeSync([row({ last_sync: { at_ms: old, pull: { state: "complete" }, peer: "complete" } })]);
    expect(v.text).toMatch(/^Synced with Laptop · (\d{1,2} \S+|\S+ \d{1,2}) 14:05$/); // "20 Nov" or "Nov 20" by locale
  });

  test("held-back or blocked device: needs attention, regardless of last sync", () => {
    expect(summarizeSync([row({ level: 2 })]).text).toBe("Sync needs attention");
    expect(
      summarizeSync([row({ hard_block: { first_triggered_at: AT, last_triggered_at: AT, trigger_count: 1 } })]).tone,
    ).toBe("attention");
  });

  test("open conflicts and sync errors come first, in red, and lead to their dialog", () => {
    const both = summarizeSync([row()], { conflicts: 2, syncErrors: 1 });
    expect(both.text).toBe("2 conflicts to resolve · 1 sync error");
    expect(both.tone).toBe("attention");
    expect(both.opens).toBe("conflicts");
    const errs = summarizeSync([row()], { conflicts: 0, syncErrors: 3 });
    expect(errs.text).toBe("3 sync errors");
    expect(errs.opens).toBe("sync-errors");
  });

  test("zero or unknown open items fall back to the sync line", () => {
    expect(summarizeSync([row()], { conflicts: 0, syncErrors: 0 }).text).toBe("Synced with Laptop · 14:05");
    expect(summarizeSync([row()], { conflicts: null, syncErrors: null }).opens).toBeUndefined();
  });
});

