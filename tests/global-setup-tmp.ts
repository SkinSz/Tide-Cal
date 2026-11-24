/**
 * TD-109: one temporary root per vitest run.
 *
 * Setup  1. removes roots of earlier runs whose process is gone (crash safety),
 *        2. creates `<TMPDIR>/tide-test-<pid>-<random>` and points TMPDIR (and
 *           TMP/TEMP) at it, so `os.tmpdir()` in every worker, helper and spawned
 *           sidecar lands below it,
 *        3. remembers which tide-*, pkg4-* and tide-oldbuild-* folders already
 *           sit directly in the real temp directory.
 * Teardown removes the root (also after a failed run) and then FAILS the run if
 * a new tide-*, pkg4-* or tide-oldbuild-* folder appeared directly in the real
 * temp directory outside the root (a test or helper that bypasses os.tmpdir()).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT_PREFIX = "tide-test-";
const OWNER_FILE = "owner.pid";
const GUARDED = [/^tide-/, /^pkg4-/];

let realTmp = "";
let root = "";
let before = new Set<string>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function guarded(base: string): string[] {
  return readdirSync(base).filter((n) => !n.startsWith(ROOT_PREFIX) && GUARDED.some((re) => re.test(n)));
}

function removeDeadRoots(base: string): void {
  for (const n of readdirSync(base)) {
    if (!n.startsWith(ROOT_PREFIX)) continue;
    const p = join(base, n);
    let pid = NaN;
    try {
      pid = Number(readFileSync(join(p, OWNER_FILE), "utf8").trim());
    } catch {
      /* no owner file yet: a run is creating it right now, leave it */
      continue;
    }
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) rmSync(p, { recursive: true, force: true });
  }
}

export function setup(): void {
  realTmp = tmpdir();
  removeDeadRoots(realTmp);
  root = mkdtempSync(join(realTmp, `${ROOT_PREFIX}${process.pid}-`));
  writeFileSync(join(root, OWNER_FILE), String(process.pid));
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  before = new Set(guarded(realTmp));
}

export function teardown(): void {
  if (root) rmSync(root, { recursive: true, force: true });
  const leaked = guarded(realTmp).filter((n) => !before.has(n));
  if (leaked.length > 0) {
    throw new Error(
      `TD-109 temp-folder guard: ${leaked.length} folder(s) were created directly in ${realTmp} ` +
        `outside the run root (use os.tmpdir(), never a hard-coded path): ${leaked.join(", ")}`,
    );
  }
}
