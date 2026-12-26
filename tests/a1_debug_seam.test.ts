// Batch A1 test 38: the debug-only calendar path (design section 11) must be unreachable in anything that ships.
// Builds the real backend bundle with the project's own build script and inspects the result.
//   release bundle:  none of the seam's names appear, the op is unknown, nothing is written (GUARD: true today
//                    because the seam does not exist yet; it must stay true after the build).
//   debug bundle:    only buildable under dist/stepb/, contains the seam; any other output path is refused.
//   product shell:   the op name is never in the Rust allow-list or handler list (GUARD).
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, RealSidecar, buildSidecar, removeBuild } from "./real_sidecar.ts";
import { q } from "./helpers/stepb_real.ts";

const NAMES = ["debug_set_calendar", "debugSetCalendar", "setCalendarFieldForTest", "debug_seams"];
const live: RealSidecar[] = [];
const cleanup: string[] = [];
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });
afterAll(() => { removeBuild("a1rel"); rmSync(join(REPO_ROOT, "dist", "a1-forbidden"), { recursive: true, force: true }); for (const p of cleanup.splice(0)) rmSync(p, { recursive: true, force: true }); });

function build(args: string[]): { status: number | null; out: string } {
  const r = spawnSync("npm", ["run", "--silent", "sidecar:build", "--", ...args], { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const hits = (file: string): string[] => {
  const text = readFileSync(file, "utf8");
  return NAMES.filter((n) => text.includes(n));
};

describe("[A1-38] the debug calendar path cannot reach a release", () => {
  test("a release bundle built from the current source holds none of the seam's names", () => {
    const bundle = buildSidecar("a1rel");
    expect(hits(bundle)).toEqual([]);
  }, 180_000);

  test("the bundle that ships with the app holds none of the seam's names", () => {
    expect(hits(join(REPO_ROOT, "src-tauri", "resources", "sidecar.mjs"))).toEqual([]);
  });

  test("the product shell never lists the op (allow-list and handler list)", () => {
    const lib = readFileSync(join(REPO_ROOT, "src-tauri", "src", "lib.rs"), "utf8");
    for (const n of NAMES) expect(lib.includes(n), `lib.rs mentions ${n}`).toBe(false);
  });

  test("the product shell never lists the dial-counter op either (TD-149 WP 8: env-gated, reachable only from the Android service)", () => {
    const lib = readFileSync(join(REPO_ROOT, "src-tauri", "src", "lib.rs"), "utf8");
    expect(lib.includes("debug_dial_count")).toBe(false);
  });

  test("in a release bundle the op is unknown and writes nothing", async () => {
    const bundle = join(REPO_ROOT, "dist", "a1rel", "sidecar.mjs");
    if (!existsSync(bundle)) buildSidecar("a1rel");
    const d = new RealSidecar("a1rel", bundle);
    live.push(d);
    d.start();
    await d.ready();
    const before = q<any>(d, "SELECT (SELECT COUNT(*) FROM changes) c, (SELECT COUNT(*) FROM calendars) k, (SELECT title FROM calendars LIMIT 1) t")[0];
    await expect(d.rpc("debug_set_calendar", { title: "X" })).rejects.toThrow(/unknown op/);
    expect(q<any>(d, "SELECT (SELECT COUNT(*) FROM changes) c, (SELECT COUNT(*) FROM calendars) k, (SELECT title FROM calendars LIMIT 1) t")[0]).toEqual(before);
  }, 120_000);

  test("a debug bundle can be built under dist/stepb/ and then contains the seam", () => {
    const dir = join(REPO_ROOT, "dist", "stepb", "a1-debug-test");
    cleanup.push(join(REPO_ROOT, "dist", "stepb", "a1-debug-test"));
    rmSync(dir, { recursive: true, force: true });
    const r = build(["--debug-seams", `--outfile=${join(dir, "sidecar.mjs")}`]);
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(dir, "sidecar.mjs"))).toBe(true);
    expect(hits(join(dir, "sidecar.mjs")), "the debug bundle holds the seam").toContain("debug_set_calendar");
  }, 180_000);

  test.each([
    ["dist/sidecar.mjs", join(REPO_ROOT, "dist", "sidecar.mjs")],
    ["src-tauri/resources/sidecar.mjs", join(REPO_ROOT, "src-tauri", "resources", "sidecar.mjs")],
    ["an unrelated folder under dist", join(REPO_ROOT, "dist", "a1-forbidden", "sidecar.mjs")],
  ])("a debug build is REFUSED when it would write to %s", (_n, outfile) => {
    // Safety net: today the flag does not exist and the build would overwrite a real file, so the original bytes
    // are restored (or the stray file removed) whatever the outcome.
    const before = existsSync(outfile) ? readFileSync(outfile) : null;
    const r = build(["--debug-seams", `--outfile=${outfile}`]);
    const after = existsSync(outfile) ? readFileSync(outfile) : null;
    try {
      if (before !== null) writeFileSync(outfile, before);
      else rmSync(outfile, { force: true }); // only the file itself: never its folder (dist/ holds other tests' bundles)
    } catch { /* best effort */ }
    expect(r.status, `the build must fail; output: ${r.out.slice(0, 400)}`).not.toBe(0);
    expect(after === null ? null : before === null ? "created" : after.equals(before), "the target file was not touched").toBe(before === null ? null : true);
  }, 120_000);

  test.todo("[A1-15 / 38] STOPPED: calendar title and colour conflicts through the debug op, and 'the debug bundle op works': the op's argument names and the calendar colour field path are not specified in the design");
});
