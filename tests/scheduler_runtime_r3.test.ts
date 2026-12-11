// Round 3 (independent test author), unit level, fake timers. Automatic sync review findings:
//  MINOR-4a: a queued peer that is no longer a trusted, active peer leaves the queue and is never dialled; a queued peer
//            without an address leaves the queue and triggers the discovery kick exactly once.
//  MINOR-5:  a successful manual session to a peer that is in backoff ends that backoff for the queued automatic attempt.
// MINOR-1 (a waiting manual Sync now overtaken by a queued automatic follow-up) is deliberately NOT tested: see report.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { startSchedulerRuntime, type RuntimePeer } from "../src/application/scheduler_runtime.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const addr = { host: "h", port: 1 };

function setup(maxConcurrentSessions: number, initial: RuntimePeer[], opts: { failFirst?: boolean } = {}) {
  let peers = initial;
  const opened: string[] = [];
  const open = new Map<string, () => void>();
  let kicks = 0;
  let failed = !opts.failFirst;
  const handle = startSchedulerRuntime({
    now: () => Date.now(),
    listPeers: () => peers,
    openSession: ({ deviceId }) => new Promise<boolean>((res, rej) => {
      opened.push(deviceId);
      if (!failed) { failed = true; rej(new Error("connect failed")); return; }
      open.set(deviceId, () => { open.delete(deviceId); res(true); });
    }),
    onPeerUnreachable: () => { kicks++; },
    log: () => {},
    settings: { debounceSeconds: 1, maxConcurrentSessions },
  });
  const release = async (id: string): Promise<void> => { open.get(id)!(); await vi.advanceTimersByTimeAsync(0); };
  return { handle, opened, release, kicks: () => kicks, setPeers: (p: RuntimePeer[]) => { peers = p; } };
}
const peer = (deviceId: string, withAddr = true): RuntimePeer => ({ deviceId, candidates: withAddr ? [addr] : [] });

describe("MINOR-4a: a queued peer that can no longer be dialled leaves the queue", () => {
  it("unpaired / revoked / paused while queued: never dialled, also not after it is listed again and other triggers run", async () => {
    const { handle, opened, release, setPeers } = setup(1, [peer("p1"), peer("p2")]);
    handle.onStartup();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened, "cap 1: p2 waits in the queue").toEqual(["p1"]);
    setPeers([peer("p1")]); // p2 was unpaired (or revoked, or paused) while it waited
    await release("p1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened, "p2 left the queue and was not dialled").toEqual(["p1"]);
    setPeers([peer("p1"), peer("p2")]); // listed again (re-paired) but nobody asked for a session
    handle.onPeerDiscovered("p1"); // an unrelated trigger pumps the queue
    await vi.advanceTimersByTimeAsync(0);
    await release("p1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened, "the stale queue entry did not come back").toEqual(["p1", "p1"]);
    handle.stop();
  });

  it("a paused device (listPeers returns nothing at all): the whole queue is dropped, nobody is dialled", async () => {
    const { handle, opened, release, setPeers } = setup(1, [peer("p1"), peer("p2"), peer("p3")]);
    handle.onStartup();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(["p1"]);
    setPeers([]);
    await release("p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opened, "p2 and p3 are not dialled while paused").toEqual(["p1"]);
    handle.stop();
  });

  it("a queued peer without an address leaves the queue and triggers the discovery kick exactly once; it is never dialled later", async () => {
    const { handle, opened, release, kicks, setPeers } = setup(1, [peer("p1"), peer("p2", false)]);
    handle.onStartup();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(["p1"]);
    await release("p1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened, "no address: not dialled").toEqual(["p1"]);
    expect(kicks(), "one discovery kick for the unreachable queued peer").toBe(1);
    setPeers([peer("p1"), peer("p2")]); // the address shows up later
    handle.onPeerDiscovered("p1");
    await vi.advanceTimersByTimeAsync(0);
    await release("p1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened, "p2 is not still queued from before").toEqual(["p1", "p1"]);
    expect(kicks(), "and no second kick").toBe(1);
    handle.stop();
  });
});

describe("MINOR-5: a successful manual session ends the backoff for the queued automatic attempt", () => {
  const failedThenQueued = async () => {
    const t = setup(3, [peer("p")], { failFirst: true });
    t.handle.onPeerDiscovered("p"); // fails at once: 1 minute of backoff
    await vi.advanceTimersByTimeAsync(0);
    expect(t.opened).toEqual(["p"]);
    t.handle.onLocalChange();
    await vi.advanceTimersByTimeAsync(1_500); // debounce fires inside the backoff: queued
    expect(t.opened, "backoff respected").toEqual(["p"]);
    return t;
  };

  it("manual session succeeds: the queued attempt runs now, not after the old backoff", async () => {
    const { handle, opened, release } = await failedThenQueued();
    await handle.runExclusive("p", async () => "synced");
    await vi.advanceTimersByTimeAsync(2_000); // far less than the 60 s backoff
    expect(opened, "the queued automatic attempt ran after the successful manual session").toEqual(["p", "p"]);
    await release("p");
    handle.stop();
  });

  it("guard: a FAILED manual session does not end the backoff", async () => {
    const { handle, opened } = await failedThenQueued();
    await handle.runExclusive("p", async () => { throw new Error("manual failed"); }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(opened, "still waiting out the backoff").toEqual(["p"]);
    handle.stop();
  });
});
