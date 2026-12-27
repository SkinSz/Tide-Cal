// recordBytes (DC-01 3.5 d) is computed without building the JSON text; it must equal the reference on every input.
import { expect, test } from "vitest";
import { recordBytes } from "../src/sync/record_limits.ts";

const ref = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");
const pool = ["", "a", "\"", "\\", "\n", "\t", "\u0001", "\u001f", "\u007f", "é", "ß", "߿", "ࠀ", "€", "￿", "😀", "\ud800", "\udc00", "x\ud83dy", " "];
let seed = 12345;
const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const str = (): string => Array.from({ length: rnd(6) }, () => pool[rnd(pool.length)]).join("");
const val = (d: number): unknown => {
  const t = rnd(d > 3 ? 5 : 8);
  if (t === 0) return null;
  if (t === 1) return rnd(2) === 0;
  if (t === 2) return [0, -0, 1, -1, 1.5, 1e21, 1e-7, 123456789012, NaN, Infinity][rnd(10)];
  if (t === 3 || t === 4) return str();
  if (t === 5 || t === 6) return Array.from({ length: rnd(4) }, () => val(d + 1));
  return Object.fromEntries(Array.from({ length: rnd(4) }, () => [str(), val(d + 1)]));
};

test("recordBytes equals the reference for 20,000 random JSON values", () => {
  for (let i = 0; i < 20000; i++) { const v = val(0); expect(recordBytes(v), JSON.stringify(v)).toBe(ref(v)); }
});
test("values JSON.stringify treats specially still match (reference fallback)", () => {
  const objs: unknown[] = [{ a: undefined, b: 1 }, [undefined, () => 1], { toJSON: () => "x" }, new Date(0), { n: 5n === 5n ? 1 : 0 }];
  for (const v of objs) expect(recordBytes(v)).toBe(ref(v));
});
