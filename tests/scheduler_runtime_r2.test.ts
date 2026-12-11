// Round 2 (independent test author): a change must not be stranded when its peer is busy, in backoff, or over the
// concurrency cap at the moment the debounce fires / the app starts (DC-13 sections 3.1, 4.1, 4.2: attempts over the cap
// QUEUE first-in-first-out; the sweep is a no-op, so nothing else would ever retry).
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { startSchedulerRuntime } from "../src/application/scheduler_runtime.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Peers whose sessions stay open until the test releases them; every started session is recorded in order. */
function setup(ids: string[], maxConcurrentSessions: number, opts: { failFirst?: boolean } = {}) {
  const opened: string[] = [];
  const open = new Map<string, () => void>();
  let failed = !opts.failFirst;
  const handle = startSchedulerRuntime({
    now: () => Date.now(),
    listPeers: () => ids.map((deviceId) => ({ deviceId, candidates: [{ host: "h", port: 1 }] })),
    openSession: ({ deviceId }) => new Promise<boolean>((res, rej) => {
      opened.push(deviceId);
      if (!failed) { failed = true; rej(new Error("connect failed")); return; }
      open.set(deviceId, () => { open.delete(deviceId); res(true); });
    }),
    log: () => {},
    settings: { debounceSeconds: 1, maxConcurrentSessions },
  });
  const release = async (id: string): Promise<void> => { open.get(id)!(); await vi.advanceTimersByTimeAsync(0); };
  return { handle, opened, open, release };
}

describe("a change whose peer is busy when the debounce fires is delivered afterwards", () => {
  it("automatic session to the peer in flight: a follow-up attempt runs after it ends", async () => {
    const { handle, opened, release } = setup(["p"], 3);
    handle.onPeerDiscovered("p"); // session 1, stays open
    expect(opened).toEqual(["p"]);
    handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(1_500); // debounce fires while the session is open
    expect(opened, "no second parallel session").toEqual(["p"]);
    await release("p");
    await vi.advanceTimersByTimeAsync(2_000); // far less than the 10 min sweep
    expect(opened, "the change made during the session is carried by a follow-up attempt").toEqual(["p", "p"]);
    handle.stop();
  });

  it("manual Sync now in flight (runExclusive): a follow-up attempt runs after it ends", async () => {
    const { handle, opened } = setup(["p"], 3);
    let end!: () => void;
    const manual = handle.runExclusive("p", () => new Promise<void>((r) => (end = r)));
    handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(opened).toEqual([]);
    end(); await manual;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened, "the debounced push was not lost").toEqual(["p"]);
    handle.stop();
  });

  it("peer in backoff when the debounce fires: the change is attempted once the backoff has passed (no sweep needed)", async () => {
    const { handle, opened, release } = setup(["p"], 3, { failFirst: true });
    handle.onPeerDiscovered("p"); // fails at once: 1 minute of backoff
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(["p"]);
    handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(1_500); // debounce fires inside the backoff
    expect(opened, "backoff respected").toEqual(["p"]);
    await vi.advanceTimersByTimeAsync(62_000); // backoff over, still far less than the sweep
    expect(opened, "attempted after the backoff").toEqual(["p", "p"]);
    await release("p");
    handle.stop();
  });
});

describe("over the concurrency cap, attempts queue first-in-first-out and nobody is skipped", () => {
  it("maxConcurrent 1, three peers: one local change reaches all three, in peer order", async () => {
    const { handle, opened, release } = setup(["p1", "p2", "p3"], 1);
    handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(opened, "only one at a time").toEqual(["p1"]);
    await release("p1"); await vi.advanceTimersByTimeAsync(500);
    expect(opened).toEqual(["p1", "p2"]);
    await release("p2"); await vi.advanceTimersByTimeAsync(500);
    expect(opened, "FIFO: the third peer is served last, and is served").toEqual(["p1", "p2", "p3"]);
    await release("p3");
    handle.stop();
  });

  it("maxConcurrent 1, two peers: the startup pass reaches both", async () => {
    const { handle, opened, release } = setup(["p1", "p2"], 1);
    handle.onStartup();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(["p1"]);
    await release("p1"); await vi.advanceTimersByTimeAsync(500);
    expect(opened, "the second peer is not dropped by the cap").toEqual(["p1", "p2"]);
    await release("p2");
    handle.stop();
  });

  it("a failed session of a queued peer does not block the queue", async () => {
    const { handle, opened, release } = setup(["p1", "p2"], 1, { failFirst: true });
    handle.onStartup(); // p1 fails at once and takes the slot back
    await vi.advanceTimersByTimeAsync(500);
    expect(opened).toEqual(["p1", "p2"]);
    await release("p2");
    handle.stop();
  });
});

describe("quiesce (Start fresh): a stopped runtime dials nobody", () => {
  it("stop() with a pending debounce: the timer never fires a session, also not after a long wait", async () => {
    const { handle, opened } = setup(["p"], 3);
    handle.onLocalChange(); // debounce pending (1 s)
    handle.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(opened).toEqual([]);
    handle.onPeerDiscovered("p");
    handle.onStartup();
    handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(opened, "no trigger acts after stop()").toEqual([]);
  });
});
