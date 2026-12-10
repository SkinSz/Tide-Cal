// Shared bits for the review round 2 regression tests (tests/r2fix_*.test.ts). Not a test file. Independent test author.
// Rig, builds and readers come from r53_real.ts / batchb_real.ts / real_sidecar.ts unchanged.
export * from "./r53_real.ts";
export * from "./r53_conf.ts";
import { expect } from "vitest";
import type { RealSidecar } from "../real_sidecar.ts";
import { q } from "./r53_real.ts";

export const DEVICE_ID_RE = /^d-[0-9a-f]{64}$/;

/** A stored change is valid iff no string in its payload is over the 5,000-character notes limit (all fixtures use 500+ / 6,000 only for notes). */
export function overLimit(payloadJson: string): boolean {
  let over = false;
  const walk = (v: unknown): void => {
    if (typeof v === "string") { if (v.length > 5000) over = true; }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v as object).forEach(walk);
  };
  walk(JSON.parse(payloadJson));
  return over;
}
/** change ids of every VALID change stored on `d` (any origin). */
export const validChangeIds = (d: RealSidecar): string[] =>
  q<{ change_id: string; payload: string }>(d, "SELECT change_id, payload FROM changes ORDER BY device_id, local_seq").filter((r) => !overLimit(r.payload)).map((r) => r.change_id);

export const pendingOf = (d: RealSidecar): Array<{ device_id: string; local_seq: number }> => q(d, "SELECT device_id, local_seq FROM pending_changes ORDER BY device_id, local_seq");
export const titlesOfAll = async (d: RealSidecar): Promise<string[]> =>
  ((await d.rpc("list_events", { from_ms: null, to_ms: null })) as any[]).map((e) => e.title as string).sort();

/** Sync C with every peer in `peers`, `rounds` times, each session must end complete (the user-visible "sync state"). */
export async function pullAll(syncWith: (a: RealSidecar, b: RealSidecar) => Promise<any>, c: RealSidecar, peers: RealSidecar[], rounds: number): Promise<string[]> {
  const states: string[] = [];
  for (let i = 0; i < rounds; i++) for (const p of peers) {
    const r = await syncWith(c, p);
    states.push(`${p.name}:${r.outcome?.state}`);
  }
  return states;
}
export const expectAllComplete = (states: string[], label: string): void => {
  expect(states.filter((s) => !s.endsWith(":complete")), `${label}: every session ends complete (${states.join(" ")})`).toEqual([]);
};
