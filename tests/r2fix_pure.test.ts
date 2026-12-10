// Review round 2, B1 (pure): neededRanges and advanceApplied over every arrival order of up to 6 numbers.
// Model of the receiver (DC-02 4.4, 5, TD-001): a number is VALID, SKIPPED (set aside at arrival: a skip row, never buffered) or
// HELD (valid, but its first apply attempt is not applicable yet: its buffered copy is dropped and the drain stops there; a later
// attempt applies it). The sender holds every number. Expected, from the contract and not from the code: after the arrivals and
// enough request rounds every valid number is applied exactly once and in order, nothing is left buffered, and a number that
// carries a skip row is never requested. Independent test author; written before the fix exists.
import { describe, expect, test } from "vitest";
import { advanceApplied, bufferPending, classifyArrival, emptyKnowledge, neededRanges, nextExpected, type KnowledgeState } from "../src/sync/knowledge_state.ts";

type Kind = "valid" | "skip" | "held";
const P = "d-" + "a".repeat(64);

interface Sim { k: KnowledgeState; applied: number[]; heldTried: Set<number>; requestedSkipped: number[]; kinds: Kind[] }

function newSim(kinds: Kind[]): Sim {
  const k = emptyKnowledge();
  k.skipped = new Map();
  return { k, applied: [], heldTried: new Set(), requestedSkipped: [], kinds };
}
const kindOf = (s: Sim, n: number): Kind => s.kinds[n - 1]!;

/** One number arrives (the DB path of applyRemoteChangeDetailed, reduced to knowledge state). */
function arrive(s: Sim, n: number): void {
  const k = s.k;
  if (kindOf(s, n) === "skip") {
    // validation failure: a skip row is written, the number is never buffered
    if (!k.skipped!.has(P)) k.skipped!.set(P, new Set());
    if (n > (k.appliedUpto[P] ?? 0)) k.skipped!.get(P)!.add(n);
    k.pending.get(P)?.delete(n);
    return;
  }
  const cls = classifyArrival(k, P, n);
  if (cls === "duplicate") return;
  if (cls === "buffer") { bufferPending(k, P, n); return; }
  const before = JSON.parse(JSON.stringify({ a: k.appliedUpto, p: [...(k.pending.get(P) ?? [])], s: [...(k.skipped?.get(P) ?? [])] }));
  const drained = advanceApplied(k, P, n).map((d) => d.local_seq);
  // the first HELD number in the run that has not been tried yet blocks the drain (not applicable yet)
  const j = drained.findIndex((x) => kindOf(s, x) === "held" && !s.heldTried.has(x));
  if (j < 0) { s.applied.push(...drained); return; }
  s.heldTried.add(drained[j]!);
  // revert to the state before the call, then keep what really applied (drained[0..j-1]); the blocked copy is dropped, the rest stays buffered
  k.appliedUpto = before.a;
  k.pending = new Map(before.p.length ? [[P, new Set<number>(before.p)]] : []);
  k.skipped = new Map(before.s.length ? [[P, new Set<number>(before.s)]] : []);
  if (j > 0) {
    for (const x of drained.slice(0, j)) k.pending.get(P)?.delete(x);
    k.appliedUpto[P] = drained[j - 1]!;
    for (const x of [...(k.skipped.get(P) ?? [])]) if (x <= drained[j - 1]!) k.skipped.get(P)!.delete(x);
    s.applied.push(...drained.slice(0, j));
  }
  k.pending.get(P)?.delete(drained[j]!);
  if (k.pending.get(P)?.size === 0) k.pending.delete(P);
}

/** One request round: ask neededRanges, check no skipped number is asked for, deliver every number asked for, ascending. */
function round(s: Sim, n: number): number {
  const ranges = neededRanges(s.k, { [P]: n }, undefined);
  const asked: number[] = [];
  for (const r of ranges) for (let x = r.lo; x <= r.hi; x++) asked.push(x);
  for (const x of asked) if (s.k.skipped?.get(P)?.has(x)) s.requestedSkipped.push(x);
  for (const x of asked) arrive(s, x);
  return asked.length;
}

function permutations<T>(a: T[]): T[][] {
  if (a.length <= 1) return [a.slice()];
  const out: T[][] = [];
  a.forEach((x, i) => { for (const rest of permutations([...a.slice(0, i), ...a.slice(i + 1)])) out.push([x, ...rest]); });
  return out;
}
function kindsOf(n: number): Kind[][] {
  let out: Kind[][] = [[]];
  for (let i = 0; i < n; i++) out = out.flatMap((p) => (["valid", "skip", "held"] as Kind[]).map((c) => [...p, c]));
  return out;
}

function runCase(kinds: Kind[], order: number[]): string | null {
  const n = kinds.length;
  const s = newSim(kinds);
  for (const x of order) arrive(s, x);
  let idle = 0;
  for (let r = 0; r < 3 * n + 3; r++) { if (round(s, n) === 0) { idle++; break; } }
  const want = kinds.map((c, i) => (c === "skip" ? 0 : i + 1)).filter((x) => x > 0);
  const label = `kinds=${kinds.join(",")} order=${order.join(",")}`;
  if (JSON.stringify(s.applied) !== JSON.stringify(want)) return `${label}: applied ${JSON.stringify(s.applied)} wanted ${JSON.stringify(want)} (nothing asked for any more: ${idle === 1}; buffered ${JSON.stringify([...(s.k.pending.get(P) ?? [])])})`;
  if (s.requestedSkipped.length > 0) return `${label}: skipped numbers were requested: ${JSON.stringify(s.requestedSkipped)}`;
  if ((s.k.pending.get(P)?.size ?? 0) !== 0) return `${label}: numbers left buffered`;
  if (nextExpected(s.k, P) !== n + 1) return `${label}: read position ${nextExpected(s.k, P)} wanted ${n + 1}`;
  return null;
}

describe("B1 pure: neededRanges and advanceApplied, every arrival order", () => {
  test("the reviewer's case: 1,2 applied; 4 skipped; 5 buffered; 3 held on its first try", () => {
    expect(runCase(["valid", "valid", "held", "skip", "valid"], [1, 2, 4, 5, 3])).toBeNull();
  });
  test("the same case with the held number arriving first of the three (3 before 5)", () => {
    expect(runCase(["valid", "valid", "held", "skip", "valid"], [1, 2, 4, 3, 5])).toBeNull();
  });
  for (const n of [3, 4, 5]) {
    test(`all orders and all valid/skipped/held mixes of ${n} numbers`, () => {
      const bad: string[] = [];
      for (const kinds of kindsOf(n)) for (const order of permutations(Array.from({ length: n }, (_, i) => i + 1))) {
        const r = runCase(kinds, order);
        if (r !== null && bad.length < 8) bad.push(r);
        else if (r !== null) bad.push("");
      }
      const shown = bad.filter((x) => x !== "");
      expect(shown, `${bad.length} failing combinations; first ones:`).toEqual([]);
    }, 120_000);
  }
  test("all orders and all mixes of 6 numbers", () => {
    let failing = 0; const first: string[] = [];
    for (const kinds of kindsOf(6)) for (const order of permutations([1, 2, 3, 4, 5, 6])) {
      const r = runCase(kinds, order);
      if (r !== null) { failing++; if (first.length < 8) first.push(r); }
    }
    expect(first, `${failing} failing combinations of 6 numbers; first ones:`).toEqual([]);
  }, 300_000);
  test("an arrival that is itself skipped after others were buffered never makes the read position stop on it", () => {
    const s = newSim(["valid", "skip", "valid", "valid"]);
    for (const x of [3, 4, 2, 1]) arrive(s, x);
    for (let r = 0; r < 6 && round(s, 4) > 0; r++) { /* rounds */ }
    expect(s.applied).toEqual([1, 3, 4]);
    expect(nextExpected(s.k, P)).toBe(5);
  });
});

// ---------------------------------------------------------------------------------------------
// r3 finding 1 (pure): ONE advanceApplied drains everything that is consecutively available behind refused numbers.
// State: frontier 0; every number 1..n is refused (skip row), buffered, or not here yet. The arriving number is the read position
// (nextExpected). Expected (DC-02 4.4 with TD-001: a refused number is resolved for progress): the call returns the arriving number
// and then every buffered number up to the first number that is neither buffered nor refused, in order, and the frontier is the last
// of them. Independent of the model above.
describe("r3 one advanceApplied drains over refused numbers", () => {
  type S = "skip" | "buf" | "gap";
  const mixes = (n: number): S[][] => {
    let out: S[][] = [[]];
    for (let i = 0; i < n; i++) out = out.flatMap((p) => (["skip", "buf", "gap"] as S[]).map((c) => [...p, c]));
    return out;
  };
  const check = (mix: S[]): string | null => {
    const n = mix.length;
    const k = emptyKnowledge();
    k.skipped = new Map();
    for (let i = 1; i <= n; i++) {
      if (mix[i - 1] === "skip") { if (!k.skipped.has(P)) k.skipped.set(P, new Set()); k.skipped.get(P)!.add(i); }
      if (mix[i - 1] === "buf") bufferPending(k, P, i);
    }
    const m = nextExpected(k, P); // the arriving number
    if (m > n) return null;       // nothing to arrive
    k.pending.get(P)?.delete(m);  // the arriving copy is applied, not buffered
    const want = [m];
    for (let x = m + 1; x <= n; x++) {
      if (mix[x - 1] === "skip") continue;
      if (mix[x - 1] === "buf") { want.push(x); continue; }
      break;
    }
    const got = advanceApplied(k, P, m).map((d) => d.local_seq);
    const label = `mix=${mix.join(",")} arriving=${m}`;
    if (JSON.stringify(got) !== JSON.stringify(want)) return `${label}: drained ${JSON.stringify(got)} wanted ${JSON.stringify(want)}`;
    if (k.appliedUpto[P] !== want[want.length - 1]) return `${label}: frontier ${k.appliedUpto[P]} wanted ${want[want.length - 1]}`;
    const left = [...(k.pending.get(P) ?? [])].filter((x) => x <= want[want.length - 1]!);
    if (left.length > 0) return `${label}: drained numbers still buffered ${JSON.stringify(left)}`;
    return null;
  };
  test("the reviewer's shape: 3 arrives, 4 refused, 5 and 6 buffered: 3,5,6 in one call", () => {
    expect(check(["gap", "gap", "gap", "skip", "buf", "buf"])).toBeNull();
    const k = emptyKnowledge(); k.skipped = new Map([[P, new Set([4])]]); k.appliedUpto[P] = 2; bufferPending(k, P, 5); bufferPending(k, P, 6);
    expect(advanceApplied(k, P, 3).map((d) => d.local_seq)).toEqual([3, 5, 6]);
    expect(k.appliedUpto[P]).toBe(6);
  });
  test("every mix of refused / buffered / not-here for 1 to 7 numbers", () => {
    const bad: string[] = []; let failing = 0;
    for (let n = 1; n <= 7; n++) for (const mix of mixes(n)) { const r = check(mix); if (r !== null) { failing++; if (bad.length < 8) bad.push(r); } }
    expect(bad, `${failing} failing mixes; first ones:`).toEqual([]);
  }, 120_000);
});
