// MAJOR-3 of the batch-3 review: end-of-stream before the session protocol has
// completed is a FAILURE, never a success.
//
// COMPLETION CONDITION (DC-08 Appendix C.6): for the pulling side, every
// CHANGES_REQUEST it sent was answered by a CHANGES_BATCH, and if the peer's
// stream then ends without the peer's CHANGES_ACK, no change it still needs is
// outstanding. End-of-stream while a requested batch is outstanding fails the
// session (it is not "the peer sent a request").
//
// Real instances: A (serving) is SIGKILLed at several points, early (before the
// first batch) and during the stream; B's sync_now may resolve only if B holds
// every event. A kill after B already has everything may legitimately end
// either way, so the assertion is one-directional: success implies completeness.
import { afterAll, describe, expect, test } from "vitest";
import { cpSync, rmSync } from "node:fs";
import { RealSidecar, buildSidecar, freePort, pairDevices, removeBuild, syncWith } from "./real_sidecar.ts";

const N = 1500;
const TAG = "td064-killmid";
const all: RealSidecar[] = [];
afterAll(async () => {
  for (const d of all) {
    try {
      d.proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    rmSync(d.dir, { recursive: true, force: true });
  }
  removeBuild(TAG);
});

const desc = (i: number): string =>
  `Agenda #${i}: Quartalsplanung mit dem Team Nord. Dial-in +49 30 1234567, Raum 3.14. Links: https://example.invalid/m/${i} — Budget, Roadmap, Büro Nord ☕`;
const count = async (d: RealSidecar): Promise<number> =>
  ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as unknown[]).length;

describe("TD-064: the serving peer dies during a pull", () => {
  test("sync_now never succeeds while the receiver lacks events", { timeout: 240_000 }, async () => {
    const bundle = buildSidecar(TAG);
    const mk = async (name: string, fromDir?: string): Promise<RealSidecar> => {
      const d = new RealSidecar(name, bundle, await freePort());
      all.push(d);
      if (fromDir) cpSync(fromDir, d.dir, { recursive: true });
      d.start();
      await d.ready();
      return d;
    };
    const halt = async (d: RealSidecar): Promise<void> => {
      d.proc.stdin!.end();
      await d.exited;
    };
    const a0 = await mk("kill-a0");
    const b0 = await mk("kill-b0");
    await pairDevices(a0, b0);
    for (let i = 0; i < N; i++) {
      const start = Date.UTC(2026, 8, 11 + (i % 60), 8 + (i % 10));
      await a0.rpc("create_event", {
        input: { title: `Planning session ${i}`, description: i % 25 === 0 ? desc(i).repeat(12) : desc(i), startMs: start, endMs: start + 3600000, allDay: false },
      });
    }
    await halt(a0);
    await halt(b0);

    // calibrate: how long a full pull takes on this machine
    const ac = await mk("kill-acal", a0.dir);
    const bc = await mk("kill-bcal", b0.dir);
    const t0 = Date.now();
    await syncWith(bc, ac, { timeoutMs: 60_000 });
    const full = Date.now() - t0;
    expect(await count(bc)).toBe(N);

    const delays = [15, 30, 45, 55, 70, 0.15, 0.35, 0.55, 0.75, 0.9].map((d) => (d < 1 ? Math.round(full * d) : d));
    const rows: string[] = [];
    let failures = 0;
    for (const [t, delay] of delays.entries()) {
      const a = await mk(`kill-a${t}`, a0.dir);
      const b = await mk(`kill-b${t}`, b0.dir);
      // O2 (completion rule): an interrupted pull RESOLVES as INCOMPLETE. Only a COMPLETE outcome
      // is the success this test guards ("OK"); INCOMPLETE is an interruption, like ERR.
      const p = syncWith(b, a, { timeoutMs: 60_000 }).then(
        (r) => (r.outcome?.state === "complete" ? "OK" : `INCOMPLETE ${r.outcome?.received}/${r.outcome?.needed}`),
        (e: Error) => "ERR " + e.message.slice(0, 80),
      );
      await new Promise((r) => setTimeout(r, delay));
      a.proc.kill("SIGKILL");
      const res = await p;
      const have = await count(b);
      rows.push(`kill@${delay}ms (full pull ${full}ms): ${res} | B holds ${have}/${N}`);
      if (!res.startsWith("OK")) failures++;
      expect.soft(res === "OK" ? have : N, `FALSE SUCCESS at kill@${delay}ms: sync_now resolved but B holds ${have}/${N}`).toBe(N);
      b.proc.kill("SIGKILL");
    }
    console.log("[td064] kill-mid rows:\n" + rows.join("\n"));
    expect(failures, "the kills must actually interrupt some pulls (test power)").toBeGreaterThan(2);
  });
});
