// Plain wording of everything the window can show about a sync (review minors 2, 3, 5):
//   * no internal jargon in any outcome message, device line or manual Sync now line; raw technical
//     text goes to the log only;
//   * a device without a name is not called "Device Device ...", and the wording fits a relaying device;
//   * a session cut by a revocation shows ONE consistent, honest result (not "finished", not "failed to run").
// Unit level over the sidecar's own wording functions (SyncManager) and the UI shaping; the real-transport
// classes (refused, cannot connect, incompatible version, cut) are in handshake_failure_labels,
// td068_refusal_close, td064_real_transport and td064_completion_rule.
import { afterEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { closeDevices, makeDevice, type Device } from "./pkg1_helpers.ts";
import { generateIdentity } from "../src/security/identity.ts";
import { NoCandidateSyncedError, SyncManager, IdentityMismatchError } from "../src/persistence/bridges/sidecar_server.ts";
import { PeerClosedBeforeHelloError, type SessionStats } from "../src/sync/sync_engine.ts";
import { JARGON } from "./completion_rule_helpers.ts";
import { manualSyncLine, syncLine } from "../frontend/sync_lines.ts";

const devices: Device[] = [];
afterEach(() => {
  closeDevices(devices);
  for (const d of devices.splice(0)) rmSync(d.dir, { recursive: true, force: true });
});

function setup(named: boolean): { mgr: SyncManager; peerId: string; name: string } {
  const d = makeDevice("wording");
  devices.push(d);
  const peer = generateIdentity();
  d.db
    .prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, ?, ?, 'trusted')")
    .run(peer.deviceId, Buffer.from(peer.publicKey), named ? "Anna's phone" : "", Date.now());
  return { mgr: new SyncManager(d.core, d.identity), peerId: peer.deviceId, name: named ? "Anna's phone" : `Device ${peer.deviceId.slice(2, 10)}` };
}
const attempt = (outcome: string, detail?: string) => ({ host: "127.0.0.1", port: 31067, outcome, ...(detail ? { detail } : {}) }) as never;

describe("minor 2: raw technical text never reaches the window", () => {
  const classes: Array<[string, (peerName: string) => unknown, RegExp]> = [
    ["the other device refused (closed before HELLO)", () => new PeerClosedBeforeHelloError(), /refused the connection/],
    ["a reset in the middle of a session", () => new Error("responder: decryption failed"), /connection was interrupted/],
    ["a closed message in the middle", () => new Error("peer closed in the middle of a message"), /connection was interrupted/],
    ["an idle bound before HELLO", () => new Error("sync session timed out waiting for peer (no message for 15000ms in HELLO)"), /connection was interrupted/],
    ["connection refused", () => new Error("connect ECONNREFUSED 127.0.0.1:31067"), /^Could not connect to /],
    ["every address failed to connect", () => new NoCandidateSyncedError([attempt("connect_failed", "connect ECONNREFUSED 127.0.0.1:31067"), attempt("connect_timeout")]), /^Could not connect to /],
    ["generic handshake failure", () => new NoCandidateSyncedError([attempt("connect_failed", "Could not connect to the other device (it did not answer as expected).")]), /^Could not connect to /],
    ["a session failure after the connect", () => new NoCandidateSyncedError([attempt("connect_failed", "connect ECONNREFUSED 127.0.0.1:1"), attempt("session_failed", "protocol violation: expected HELLO, got closed")]), /refused the connection/],
    ["a session failure: decryption", () => new NoCandidateSyncedError([attempt("session_failed", "initiator: decryption failed")]), /connection was interrupted/],
    ["identity mismatch", () => new NoCandidateSyncedError([attempt("identity_mismatch")]), /not the paired device/],
    ["identity mismatch (typed)", () => new IdentityMismatchError("DC-21 D3 identity mismatch: endpoint attributed to 1234abcd presented a different handshake key"), /not the paired device/],
    ["incompatible version", () => new NoCandidateSyncedError([attempt("connect_failed", "The other device runs an incompatible version of Tide. Update Tide on both devices to the same version.")]), /incompatible version/],
    ["an unknown error", () => new Error("SQLITE_BUSY: database is locked (protocol)"), /could not be completed/],
  ];
  for (const named of [true, false]) {
    for (const [what, make, expected] of classes) {
      test(`${what} (${named ? "named" : "unnamed"} device)`, () => {
        const { mgr, peerId } = setup(named);
        const msg = mgr.plainFailure(make(""), peerId);
        expect(msg).toMatch(expected);
        expect(msg, "no internal jargon").not.toMatch(JARGON);
        // and through every surface of the window
        expect(syncLine({ at_ms: Date.UTC(2026, 10, 22, 14, 2), pull: { state: "failed", message: msg }, peer: "unknown" })).not.toMatch(JARGON);
        expect(manualSyncLine("Anna's phone", { device_id: peerId, ok: false, error: msg })).not.toMatch(JARGON);
      });
    }
  }

  test("the failure of a session is recorded with the plain sentence; the raw text only goes to the log", () => {
    const { mgr, peerId } = setup(true);
    const log: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void log.push(a.join(" "));
    try {
      (mgr as unknown as { recordSession(id: string, s: undefined, e: unknown): void }).recordSession(peerId, undefined, new Error("responder: decryption failed"));
    } finally {
      console.error = orig;
    }
    const last = mgr.peerStateSnapshot(true).find((p) => p.device_id === peerId)?.last_sync;
    expect(JSON.stringify(last)).not.toMatch(JARGON);
    expect(last?.pull).toEqual({ state: "failed", message: "The connection was interrupted." });
    expect(log.join("\n"), "the raw text is in the log").toMatch(/decryption failed/);
  });
});

describe("minor 3: wording for named and unnamed devices", () => {
  const stats = (o: Record<string, unknown>): SessionStats =>
    ({ sent: 0, receivedApplied: 0, receivedBuffered: 0, receivedDuplicate: 0, receivedQuarantined: 0, receivedDroppedIntake: 0, requestsSent: 1, outcome: o }) as never;
  const describe3 = (mgr: SyncManager, s: SessionStats, id: string) =>
    (mgr as unknown as { describePull(s: SessionStats, id: string): { message?: string } }).describePull(s, id);

  test("named device: cannot pass on changes", () => {
    const { mgr, peerId } = setup(true);
    const m = describe3(mgr, stats({ state: "incomplete", needed: 20, received: 17, reason: "not_servable", unservable: 3 }), peerId).message!;
    expect(m).toMatch(/^Anna's phone couldn't pass on 3 changes/);
    expect(m).not.toMatch(/no longer has/);
  });
  test("unnamed device: no doubled 'Device'", () => {
    const { mgr, peerId, name } = setup(false);
    const m = describe3(mgr, stats({ state: "incomplete", needed: 20, received: 17, reason: "not_servable", unservable: 3 }), peerId).message!;
    expect(m).toBe(`${name} couldn't pass on 3 changes: it does not have them.`);
    expect(m).not.toMatch(/Device Device/i);
  });
  test("held change: named and unnamed origin", () => {
    const n = setup(true);
    expect(describe3(n.mgr, stats({ state: "incomplete", needed: 5, received: 4, reason: "held", held_origin: n.peerId }), n.peerId).message).toBe("Waiting on a change from device Anna's phone");
    const u = setup(false);
    const m = describe3(u.mgr, stats({ state: "incomplete", needed: 5, received: 4, reason: "held", held_origin: u.peerId }), u.peerId).message!;
    expect(m).toBe(`Waiting on a change from device ${u.peerId.slice(2, 10)}`);
    expect(m).not.toMatch(/device Device/i);
  });
});

describe("minor 5: a session cut by a revocation shows one honest result everywhere", () => {
  test("device line and Sync now log agree; neither says finished, failed or complete", () => {
    const { mgr, peerId } = setup(true);
    const s = { sent: 1, receivedApplied: 0, receivedBuffered: 0, receivedDuplicate: 0, receivedQuarantined: 0, receivedDroppedIntake: 0, requestsSent: 0, peerRevoked: true } as SessionStats;
    const anyMgr = mgr as unknown as {
      describePull(s: SessionStats, id: string): { state: string; reason?: string; message?: string };
      recordSession(id: string, s: SessionStats): void;
    };
    const outcome = anyMgr.describePull(s, peerId);
    expect(outcome).toMatchObject({ state: "incomplete", reason: "removed" });
    anyMgr.recordSession(peerId, s);
    const last = mgr.peerStateSnapshot(true).find((p) => p.device_id === peerId)?.last_sync;
    const deviceLine = syncLine(last as never);
    const logLine = manualSyncLine("Anna's phone", { device_id: peerId, ok: true, result: { outcome } });
    for (const l of [deviceLine, logLine]) {
      expect(l).toMatch(/was stopped: the device was removed/);
      expect(l).not.toMatch(/finished|failed|\bcomplete\b|did not run|continuing on next sync/i);
    }
  });
});

describe("each name is shown once, on every surface (named and unnamed device)", () => {
  const stats = (o: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): SessionStats =>
    ({ sent: 0, receivedApplied: 0, receivedBuffered: 0, receivedDuplicate: 0, receivedQuarantined: 0, receivedDroppedIntake: 0, requestsSent: 1, ...(o ? { outcome: o } : {}), ...extra }) as never;
  const occurrences = (text: string, name: string): number => text.toLowerCase().split(name.toLowerCase()).length - 1;
  for (const named of [true, false]) {
    test(`${named ? "named" : "unnamed"} device`, () => {
      const { mgr, peerId, name } = setup(named);
      const any = mgr as unknown as {
        describePull(s: SessionStats, id: string): { state: string; message?: string };
        recordSession(id: string, s: SessionStats | undefined, e?: unknown): void;
      };
      const cases: SessionStats[] = [
        stats({ state: "incomplete", needed: 20, received: 17, reason: "not_servable", unservable: 3 }),
        stats({ state: "incomplete", needed: 5, received: 4, reason: "held", held_origin: peerId }),
        stats({ state: "incomplete", needed: 600, received: 256, reason: "interrupted" }),
        stats({ state: "complete", needed: 5, received: 5 }),
        stats(undefined, { peerRevoked: true }),
      ];
      const lines: string[] = [];
      for (const s of cases) {
        const outcome = any.describePull(s, peerId);
        lines.push(manualSyncLine(name, { device_id: peerId, ok: true, result: { outcome } }));
        any.recordSession(peerId, s);
        lines.push(syncLine(mgr.peerStateSnapshot(true).find((p) => p.device_id === peerId)?.last_sync as never));
      }
      lines.push(manualSyncLine(name, { device_id: peerId, ok: false, error: mgr.plainFailure(new Error("connect ECONNREFUSED 127.0.0.1:1"), peerId) }));
      lines.push(manualSyncLine(name, { device_id: peerId, ok: false, error: mgr.plainFailure(new PeerClosedBeforeHelloError(), peerId) }));
      for (const l of lines) {
        expect(occurrences(l, name), `"${l}" names the device once at most`).toBeLessThanOrEqual(1);
        expect(l).not.toMatch(JARGON);
        expect(l).not.toMatch(/Device Device|device Device/);
      }
    });
  }
});

describe("minor 3 (r2): a close before HELLO on the LISTENING side is not a refusal", () => {
  test("dialing side: refused; listening side: interrupted", () => {
    const { mgr, peerId } = setup(true);
    expect(mgr.plainFailure(new PeerClosedBeforeHelloError(), peerId, false)).toBe("The other device refused the connection.");
    expect(mgr.plainFailure(new PeerClosedBeforeHelloError(), peerId, true)).toBe("The connection was interrupted.");
    expect(mgr.plainFailure(new Error("protocol violation: expected HELLO, got closed"), peerId, true)).toBe("The connection was interrupted.");
  });
});

describe("TD-120 item 4: a reset in the middle of a session is an interrupted connection", () => {
  test("session failure 'read ECONNRESET' reads interrupted; a failed connect still reads could-not-connect", async () => {
    const { mgr, peerId } = setup(true);
    const { NoCandidateSyncedError } = await import("../src/persistence/bridges/sidecar_server.ts");
    const mid = new NoCandidateSyncedError([{ host: "h", port: 1, outcome: "session_failed", detail: "read ECONNRESET" }]);
    expect(mgr.plainFailure(mid, peerId)).toBe("The connection was interrupted.");
    expect(mgr.plainFailure(new Error("read ECONNRESET"), peerId, true)).toBe("The connection was interrupted.");
    const conn = new NoCandidateSyncedError([{ host: "h", port: 1, outcome: "connect_failed", detail: "connect ECONNREFUSED 127.0.0.1:1" }]);
    expect(mgr.plainFailure(conn, peerId)).toMatch(/^Could not connect to /);
  });
});
