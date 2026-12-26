// The frontend's shape check for a loaded QR picture must accept what the REAL core pairing_offer op writes
// (not a made-up string) and refuse the things other QR codes hold.
import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateIdentity } from "../src/network/sync_runtime.ts";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import { SyncManager, makeSyncDispatcher } from "../src/persistence/bridges/sidecar_server.ts";
import { EndpointCache } from "../src/network/endpoint_bridge.ts";
import { looksLikePairingCode } from "../frontend/pairing_qr.ts";
import { readImagePixels } from "../frontend/qr_image.ts";

describe("looksLikePairingCode", () => {
  test("accepts the code the real pairing_offer op returns, and a real accept of it is not what is refused here", async () => {
    const root = mkdtempSync(join(tmpdir(), "tide-shape-"));
    const dir = join(root, "A");
    mkdirSync(dir, { recursive: true });
    const identity = loadOrCreateIdentity(dir);
    const core = new EventCore(join(dir, "tide.db"), identity.deviceId);
    const mgr = new SyncManager(core, identity);
    try {
      const dispatch = makeSyncDispatcher(mgr, core, { endpointCache: new EndpointCache() });
      const res = (await dispatch("pairing_offer", {})) as { qr_text: string };
      expect(res.qr_text.length).toBeGreaterThan(240);
      expect(looksLikePairingCode(res.qr_text)).toBe(true);
    } finally {
      try { mgr.closeListener(); } catch { /* closed */ }
      core.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses a web address, a Wi-Fi code, plain text, other JSON, a v1 code and a code with an extra key", () => {
    const good = { v: 2, device_id: "d-" + "a".repeat(64), public_key: "k", nonce: "n", secret: "s", connect: { ip: "1.2.3.4", port: 1 } };
    expect(looksLikePairingCode(JSON.stringify(good))).toBe(true);
    for (const bad of [
      "https://example.com/x", "WIFI:T:WPA;S:home;P:secret;;", "TIDE1:abc", "[]", "null", "{}", '{"a":1}',
      JSON.stringify({ ...good, v: 1 }), JSON.stringify({ ...good, extra: 1 }), JSON.stringify({ secret: "s", v: 2 }),
    ]) expect(looksLikePairingCode(bad), bad).toBe(false);
  });
});

describe("readImagePixels", () => {
  test("a canvas that refuses getContext or getImageData gives null, not a throw", async () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { cib: g.createImageBitmap, doc: g.document };
    g.createImageBitmap = async () => ({ width: 10, height: 10, close() {} });
    try {
      for (const canvas of [
        { getContext: () => { throw new Error("canvas too large"); } },
        { getContext: () => ({ fillRect() {}, drawImage() {}, getImageData: () => { throw new Error("tainted"); } }) },
      ]) {
        g.document = { createElement: () => canvas };
        await expect(readImagePixels(new Blob(["x"]))).resolves.toBeNull();
      }
    } finally {
      g.createImageBitmap = saved.cib;
      g.document = saved.doc;
    }
  });
});
