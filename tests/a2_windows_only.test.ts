// A2 (design r3, test plan 21): behaviour that exists only on Windows. RUNS ONLY ON WINDOWS: on every other
// platform these tests are reported as skipped. They have NOT been run by their author (no Windows here).
//
// A second process holds the database with no sharing, as Windows Defender or an indexer can. The identity switch
// must wait for it (bounded retries, about 5 s), finish when it lets go in time, and fail loudly when it does not.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import { mk, writeEvents, startAgain, savedFolders } from "./helpers/a2_real.ts";

const onWindows = process.platform === "win32";
const TAG = "a2win";
let bundle = "";
const all: RealSidecar[] = [];
const holders: ChildProcess[] = [];
beforeAll(() => { if (onWindows) bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { if (onWindows) removeBuild(TAG); });
afterEach(async () => {
  for (const h of holders.splice(0)) h.kill();
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
});

/** Hold `file` open with no sharing for `ms` milliseconds (PowerShell FileStream, FileShare.None). */
function hold(file: string, ms: number): ChildProcess {
  const ps = `$f=[System.IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','None'); Start-Sleep -Milliseconds ${ms}; $f.Close()`;
  const p = spawn("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
  holders.push(p);
  return p;
}
async function journalled(): Promise<{ a: RealSidecar; db: string }> {
  const a = mk("Alpha", bundle, all), b = mk("Bravo", bundle, all);
  await a.ready(); await b.ready();
  await pairDevices(a, b);
  await writeEvents(a, 3);
  await a.rpc("start_fresh", { confirmed: true }, 120_000);
  await a.exited;
  return { a, db: join(a.dir, "tide.db") };
}

describe("21 (runs only on Windows): the identity switch with a file held by another program", () => {
  test.skipIf(!onWindows)("21a: the database is held for 2 s: the switch waits and then completes", async () => {
    const { a, db } = await journalled();
    hold(db, 2000);
    await new Promise((r) => setTimeout(r, 500));
    await startAgain(a);
    expect(savedFolders(a)).toHaveLength(1);
    expect(existsSync(join(a.dir, "fresh_start.intent")), "journal removed last").toBe(false);
  }, 120_000);

  test.skipIf(!onWindows)("21b: the database is held for 20 s: the start fails loudly with the plain message and moves nothing away", async () => {
    const { a, db } = await journalled();
    hold(db, 20_000);
    await new Promise((r) => setTimeout(r, 500));
    a.start();
    const { code } = await a.exited;
    expect(code, "non-zero exit").not.toBe(0);
    expect(a.stderr.join("\n")).toMatch(/could not move .*close other programs that use Tide's folder/);
    expect(existsSync(join(a.dir, "fresh_start.intent")), "journal stays so the next start finishes the job").toBe(true);
  }, 120_000);
});
