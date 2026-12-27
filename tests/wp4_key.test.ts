// TD-149 WP 4, T-KEY: the identity key file is written atomically and an unusable existing file is an error, never a new identity.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// One switch for "the rename of the temp file fails" (the process is killed after the temp file was written).
const fault = vi.hoisted(() => ({ failRename: false, readCode: "" }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    readFileSync: (...args: Parameters<typeof real.readFileSync>) => {
      if (fault.readCode !== "" && String(args[0]).endsWith("device_identity.key")) {
        throw Object.assign(new Error(`injected ${fault.readCode}`), { code: fault.readCode });
      }
      return real.readFileSync(...args);
    },
    renameSync: (a: string, b: string) => {
      if (fault.failRename) throw new Error("injected: killed after the temp file");
      return real.renameSync(a, b);
    },
  };
});

import { loadOrCreateIdentity } from "../src/network/sync_runtime.ts";
import { EXIT_KEY_UNREADABLE, KeyUnreadableError, exitCodeFor } from "../src/persistence/identity_switch.ts";
import { RealSidecar, buildSidecar, removeBuild } from "./real_sidecar.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tide-key-")); fault.failRename = false; fault.readCode = ""; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const key = (): string => join(dir, "device_identity.key");

describe("T-KEY loadOrCreateIdentity", () => {
  test("first start: a 32-byte key with mode 0600, no temp file left, the same identity next time", () => {
    const a = loadOrCreateIdentity(dir);
    expect(readFileSync(key()).length).toBe(32);
    if (process.platform !== "win32") expect(statSync(key()).mode & 0o777).toBe(0o600);
    expect(existsSync(key() + ".tmp")).toBe(false);
    expect(loadOrCreateIdentity(dir).deviceId).toBe(a.deviceId);
  });

  test("killed between the temp file and the rename: no key yet; the next start is a clean first start", () => {
    fault.failRename = true;
    expect(() => loadOrCreateIdentity(dir)).toThrow(/injected/);
    expect(existsSync(key())).toBe(false);
    expect(existsSync(key() + ".tmp")).toBe(true); // what the crash leaves behind
    fault.failRename = false;
    const a = loadOrCreateIdentity(dir);
    expect(readFileSync(key()).length).toBe(32);
    expect(existsSync(key() + ".tmp")).toBe(false);
    expect(loadOrCreateIdentity(dir).deviceId).toBe(a.deviceId);
  });

  test("a complete key beside a stale temp file is found, not replaced", () => {
    const a = loadOrCreateIdentity(dir);
    writeFileSync(key() + ".tmp", "junk");
    expect(loadOrCreateIdentity(dir).deviceId).toBe(a.deviceId);
  });

  test.each([[0], [3], [31], [33]])("an existing key file of %i bytes is an error and stays as it is", (n) => {
    const bytes = Buffer.alloc(n, 7);
    writeFileSync(key(), bytes);
    let err: unknown;
    try { loadOrCreateIdentity(dir); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(KeyUnreadableError);
    expect(exitCodeFor(err)).toBe(EXIT_KEY_UNREADABLE);
    expect(readFileSync(key()).equals(bytes)).toBe(true);
  });

  test("a key path that cannot be read as a file is an error too", () => {
    mkdirSync(key());
    expect(() => loadOrCreateIdentity(dir)).toThrow(KeyUnreadableError);
    expect(statSync(key()).isDirectory()).toBe(true);
  });

  test.each(["EACCES", "EISDIR", "ELOOP", "ENOTDIR"])("a permanent read error (%s) is KeyUnreadableError", (code) => {
    writeFileSync(key(), Buffer.alloc(32, 1));
    fault.readCode = code;
    expect(() => loadOrCreateIdentity(dir)).toThrow(KeyUnreadableError);
  });

  // A virus scanner or another program holding the file for a moment (Windows: EBUSY/EPERM) must not become exit 79.
  test.each(["EBUSY", "EPERM", "EMFILE", "ENFILE", "EAGAIN", "EIO"])("a brief read error (%s) is a plain error, not exit 79", (code) => {
    writeFileSync(key(), Buffer.alloc(32, 1));
    fault.readCode = code;
    let err: unknown;
    try { loadOrCreateIdentity(dir); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(KeyUnreadableError);
    expect(exitCodeFor(err)).not.toBe(EXIT_KEY_UNREADABLE);
    fault.readCode = "";
    expect(readFileSync(key()).length).toBe(32); // untouched
  });

  test("a leftover temp file with a wide mode does not leak its mode to the key", () => {
    if (process.platform === "win32") return;
    writeFileSync(key() + ".tmp", "old", { mode: 0o666 });
    chmodSync(key() + ".tmp", 0o666);
    loadOrCreateIdentity(dir);
    expect(statSync(key()).mode & 0o777).toBe(0o600);
  });

  test("the code is 79 and sits next to 76 to 78", () => {
    expect(EXIT_KEY_UNREADABLE).toBe(79);
  });
});

describe("T-KEY real service", () => {
  test("a 3-byte key file: the service exits with 79, says why, and leaves the file alone", async () => {
    const bundle = buildSidecar("wp4key");
    const a = new RealSidecar("Key", bundle, 0, {});
    try {
      writeFileSync(join(a.dir, "device_identity.key"), Buffer.from([1, 2, 3]));
      a.start();
      const { code } = await a.exited;
      expect(code).toBe(79);
      expect(a.stderr.join("\n")).toMatch(/cannot start: The key file .* is damaged \(3 bytes instead of 32\)/);
      expect(readFileSync(join(a.dir, "device_identity.key")).length).toBe(3);
    } finally {
      try { await a.stop(); } catch { /* best effort */ }
      removeBuild("wp4key");
    }
  }, 60_000);

  test("a key that cannot be written on a first start exits 1 (restarted), not 76 or 79", async () => {
    const bundle = buildSidecar("wp4key1");
    const a = new RealSidecar("Key1", bundle, 0, {});
    try {
      // No key yet, and a non-empty folder holds the temp file's name: the atomic write fails (EISDIR), whatever the rights.
      mkdirSync(join(a.dir, "device_identity.key.tmp", "x"), { recursive: true });
      a.start();
      const { code } = await Promise.race([a.exited, new Promise<{ code: string }>((r) => setTimeout(() => r({ code: "still running" }), 30_000))]);
      expect(code).toBe(1);
      expect(existsSync(join(a.dir, "device_identity.key"))).toBe(false);
    } finally {
      try { await a.stop(); } catch { /* best effort */ }
      removeBuild("wp4key1");
    }
  }, 60_000);
});
