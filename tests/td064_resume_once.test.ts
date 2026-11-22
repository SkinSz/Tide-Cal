// Completion rule A4: an automatic sync that was INTERRUPTED is continued once, at once; never for
// changes that are held or that the other device cannot send (a retry cannot help there).
// Unit level (the opener is the seam between the scheduler and the dialer); the interruption itself
// is proven over the real transport in td064_completion_rule.test.ts (T1-T3).
import { describe, expect, test } from "vitest";
import { makeSessionOpener } from "../src/application/scheduler_runtime.ts";

const result = (outcome: Record<string, unknown>) => ({ session: { outcome } });
const run = async (first: unknown, second: unknown = result({ state: "complete", needed: 1, received: 1 })) => {
  const calls: number[] = [];
  const open = makeSessionOpener({
    dial: async () => {
      calls.push(calls.length + 1);
      if (calls.length === 2 && second instanceof Error) throw second;
      return calls.length === 1 ? first : second;
    },
  });
  const ok = await open({ deviceId: "d-x", candidates: [{ host: "127.0.0.1", port: 1 }] });
  return { ok, dials: calls.length };
};

describe("A4: one immediate resume, only after an interruption", () => {
  test("interrupted: dialed a second time, once", async () => {
    const r = await run(result({ state: "incomplete", needed: 10, received: 4, reason: "interrupted" }));
    expect(r).toEqual({ ok: true, dials: 2 });
  });
  test("interrupted by the idle bound after HELLO (same reason): resumed once as well", async () => {
    // The engine reports an idle bound after both HELLOs as INCOMPLETE "interrupted" (O2), so A4 applies.
    const r = await run(result({ state: "incomplete", needed: 20, received: 0, reason: "interrupted", message: "ended" }));
    expect(r).toEqual({ ok: true, dials: 2 });
  });
  test("interrupted twice: still only one extra attempt", async () => {
    const r = await run(
      result({ state: "incomplete", needed: 10, received: 4, reason: "interrupted" }),
      result({ state: "incomplete", needed: 6, received: 2, reason: "interrupted" }),
    );
    expect(r.dials).toBe(2);
  });
  test("the extra attempt failing does not fail the first", async () => {
    const r = await run(result({ state: "incomplete", needed: 10, received: 4, reason: "interrupted" }), new Error("down"));
    expect(r).toEqual({ ok: true, dials: 2 });
  });
  test("held change: no extra attempt", async () => {
    expect((await run(result({ state: "incomplete", needed: 5, received: 4, reason: "held" }))).dials).toBe(1);
  });
  test("changes the other device cannot send: no extra attempt", async () => {
    expect((await run(result({ state: "incomplete", needed: 5, received: 2, reason: "not_servable" }))).dials).toBe(1);
  });
  test("complete: no extra attempt", async () => {
    expect((await run(result({ state: "complete", needed: 5, received: 5 }))).dials).toBe(1);
  });
});
