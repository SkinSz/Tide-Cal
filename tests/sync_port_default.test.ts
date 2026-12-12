// Port selection of the sync listener, tested WITHOUT binding any port (vitest sets TIDE_SYNC_PORT=0 globally, so no
// test reaches the production default 47471 by omission; this pins what the product does when the variable is absent).
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { SyncManager } from "../src/persistence/bridges/sidecar_server.ts";
import { SYNC_DEFAULT_PORT } from "../src/network/sync_runtime.ts";
import { generateIdentity } from "../src/security/identity.ts";

const saved = process.env.TIDE_SYNC_PORT;
const dirs: string[] = [];
afterEach(() => {
  if (saved === undefined) delete process.env.TIDE_SYNC_PORT; else process.env.TIDE_SYNC_PORT = saved;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function manager(): { resolvedPort(requested?: number): number } {
  const dir = mkdtempSync(join(tmpdir(), "tide-portsel-"));
  dirs.push(dir);
  const id = generateIdentity();
  const core = new EventCore(join(dir, "t.db"), id.deviceId);
  return new SyncManager(core, id) as unknown as { resolvedPort(requested?: number): number };
}

test("no TIDE_SYNC_PORT: the default 47471 is chosen; the variable and an explicit port override it", () => {
  const m = manager();
  delete process.env.TIDE_SYNC_PORT;
  expect(SYNC_DEFAULT_PORT).toBe(47471);
  expect(m.resolvedPort()).toBe(47471);
  process.env.TIDE_SYNC_PORT = "0";
  expect(m.resolvedPort()).toBe(0);
  process.env.TIDE_SYNC_PORT = "51234";
  expect(m.resolvedPort()).toBe(51234);
  expect(m.resolvedPort(40000)).toBe(40000);
});
