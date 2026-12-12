// B8 (moved from batchb_transport_real.test.ts): the 6,000-change real-transport sync is at most 1.5x slower than the
// build before the transport work (f281c2e). It is a RATIO of two wall times taken one after the other, so it runs in
// the serial "timing" project, alone on the machine (see vitest.config.ts). The threshold is unchanged; to keep drift
// out of the ratio the two builds run alternately twice and the best (minimum) time of each is compared.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { RealSidecar, buildOldSidecar, pairDevices, syncWith } from "../real_sidecar.ts";
import { buildDebugBundle, readyAll, removeDebugBundle } from "../helpers/batchb_real.ts";
import { writeEvents } from "../helpers/a2_real.ts";

const TAG = "batchbb8";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle(TAG); }, 240_000);
afterAll(() => { removeDebugBundle(TAG); });
afterEach(async () => { for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });

describe("B8 throughput (serial)", () => {
  test("B8 throughput: the 6,000-change real-transport sync, before (f281c2e) and after, wall time reported, at most 1.5x slower", async () => {
    const time = async (bundlePath: string, label: string): Promise<number> => {
      const x = new RealSidecar(`tp-${label}-a`, bundlePath), y = new RealSidecar(`tp-${label}-b`, bundlePath);
      all.push(x, y); x.start(); y.start();
      await readyAll([x, y]);
      await pairDevices(x, y);
      await writeEvents(x, 6000, "TP");
      const t0 = Date.now();
      const r = await syncWith(y, x, { timeoutMs: 600_000 });
      const ms = Date.now() - t0;
      expect(r.outcome.state).toBe("complete");
      for (const d of all.splice(0)) await d.stop();
      return ms;
    };
    const old = buildOldSidecar("f281c2e");
    const befores: number[] = [], afters: number[] = [];
    try {
      for (let round = 0; round < 2; round++) {
        befores.push(await time(old.bundle, "old"));
        afters.push(await time(bundle, "new"));
      }
    } finally { old.cleanup(); }
    const before = Math.min(...befores), after = Math.min(...afters);
    console.log(`[B8] 6,000-change sync: before ${befores.join("/")} ms, after ${afters.join("/")} ms, best ratio ${(after / before).toFixed(2)}`);
    expect(after / before, `after ${afters.join("/")} ms vs before ${befores.join("/")} ms (best of each)`).toBeLessThanOrEqual(1.5);
  }, 2_400_000);
});
