// Batch E: one session per peer is shared by automatic attempts and manual Sync now (DC-13 section 4.1).
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { startSchedulerRuntime } from "../src/application/scheduler_runtime.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const opened: string[] = [];
  const gates: Array<() => void> = [];
  const handle = startSchedulerRuntime({
    now: () => Date.now(),
    listPeers: () => [{ deviceId: "p", candidates: [{ host: "h", port: 1 }] }],
    openSession: () => new Promise<boolean>((res) => { opened.push("auto"); gates.push(() => res(true)); }),
    log: () => {},
  });
  return { handle, opened, gates };
}

describe("per-peer lock shared by automatic and manual sessions", () => {
  it("a manual session waits for an automatic one in flight, then runs once, with its own result", async () => {
    const { handle, opened, gates } = setup();
    handle.onPeerDiscovered("p"); // automatic session starts and stays open
    expect(opened).toEqual(["auto"]);
    let manualRuns = 0;
    const manual = handle.runExclusive("p", async () => (manualRuns++, "manual-result"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manualRuns, "the click waits while the automatic session is open").toBe(0);
    gates[0]!();
    expect(await manual, "the click's own result").toBe("manual-result");
    expect(manualRuns, "one click = one dial").toBe(1);
    handle.stop();
  });

  it("an automatic attempt while a manual session runs is deferred until it ends (no second parallel dial)", async () => {
    const { handle, opened } = setup();
    let release!: () => void;
    const manual = handle.runExclusive("p", () => new Promise<void>((r) => (release = r)));
    handle.onPeerDiscovered("p");
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(0);
    release();
    await manual;
    handle.onPeerDiscovered("p");
    expect(opened, "the lock is free again").toEqual(["auto"]);
    handle.stop();
  });

  it("two clicks run one after the other, and a failing one does not block the next", async () => {
    const { handle } = setup();
    const order: string[] = [];
    const a = handle.runExclusive("p", async () => { order.push("a"); throw new Error("x"); });
    const b = handle.runExclusive("p", async () => { order.push("b"); return 1; });
    await expect(a).rejects.toThrow("x");
    expect(await b).toBe(1);
    expect(order).toEqual(["a", "b"]);
    handle.stop();
  });
});
