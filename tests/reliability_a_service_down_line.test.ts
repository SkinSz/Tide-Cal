// Review r1 MAJOR-2 (DC-13 A.6): during an outage the window shows exactly the sentence, never "sync failed".
import { describe, expect, test } from "vitest";
import { manualSyncLine } from "../frontend/sync_lines.ts";

describe("manualSyncLine during an outage of the background service", () => {
  test("shows exactly 'Background service not responding'", () => {
    const line = manualSyncLine("Laptop", { device_id: "d1", name: "Laptop", ok: false, error: "Background service not responding" });
    expect(line).toBe("Background service not responding");
    expect(line.toLowerCase()).not.toContain("sync failed");
  });
  test("other errors keep the existing text", () => {
    expect(manualSyncLine("Laptop", { device_id: "d1", ok: false, error: "boom" })).toBe("Laptop: sync failed: boom");
  });
});
