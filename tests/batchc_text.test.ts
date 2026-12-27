// Batch C approved user texts (owner 2026-12-10, design C r2 section 10 with review r2 n6 wording). Exact strings.
// Panel (lines 1-4, hint), question, Removed-devices rows and heading note are asserted in dc27_unpair_ui.test.ts / a2_builder_extra.test.ts;
// this file holds the remaining string (sync_errors) and the "no stale claim anywhere" sweep.
import { describe, expect, test } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const FE = join(__dirname, "../frontend");
/** Source text with adjacent string literals joined ("a" + "b" -> "ab") so a wrapped literal still matches. */
const flat = (f: string): string => readFileSync(join(FE, f), "utf8").replace(/["'`]\s*\+\s*["'`]/g, "").replace(/\s*\n\s*/g, " ");

describe("batch C texts", () => {
  test("text 5: the sync-errors suggestion says unpairing stops this device only", () => {
    const want =
      "This device keeps sending changes that can't be used. Consider unpairing it (Paired devices → Unpair...). " +
      "That stops only this device from syncing with it; to stop its changes completely, unpair it on every one of your devices. " +
      "Nothing happens automatically.";
    expect(flat("sync_errors.ts")).toContain(want);
  });

  test("no frontend source still claims the old mesh-wide scope", () => {
    const stale = [
      "and with your other paired devices",
      "Other devices told",
      "No other devices to tell",
      "devices this device tells",
      "cut off wherever this removal reaches",
      "removes it from devices this one can still reach",
      "will not arrive. If",
    ];
    for (const f of readdirSync(FE).filter((n) => /\.(ts|html)$/.test(n))) {
      const s = flat(f);
      for (const x of stale) expect(s, `${f} still contains: ${x}`).not.toContain(x);
    }
  });

  test("the README line about unpairing is unchanged (already direct-link wording)", () => {
    const readme = readFileSync(join(__dirname, "../README.md"), "utf8").replace(/\*\*/g, "");
    expect(readme).toContain("Unpairing removes only the direct pairing link. To remove a device completely, unpair it on every one of your devices.");
  });
});
