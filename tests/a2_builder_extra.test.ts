// A2 builder tests (design r3): what the independent author's real-instance tests could not reach.
//   A  frontend: banner / explanation / confirmation panel / disabled controls / disabled Start fresh text
//   B  SyncManager: paused close (HELLO then close), no outgoing session, reset() of running sessions,
//      start_fresh order and refusals, device_info status
//   C  identity switch journal: crash points, key-id check, damaged journal, step-0 refusals
//   D  local write hooks: refusal, allocator floor (high-water file), high-water file after commit
//   E  retired unpair: MAX_SAFE_INTEGER record and no readCutoff retry
// Rust-side items (mDNS withdraw, supervisor exemption once per journal, shell opens no DB while a journal is
// pending, failure message) live in src-tauri (supervisor_a2_extra_tests.rs, discovery.rs, lib.rs tests).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../src/persistence/bridges/event_core.ts";
import {
  SyncManager, startupRestoreChecks, makeSwitchGate, finishSwitchExit, makeSyncDispatcher, RESTARTING_TEXT, PAIRING_PAUSED_TEXT,
} from "../src/persistence/bridges/sidecar_server.ts";
import { EndpointCache } from "../src/network/endpoint_bridge.ts";
import { NOT_OPEN_TEXT } from "../src/persistence/same_device_question.ts";
import { buildSidecar, removeBuild, pairDevices, RealSidecar } from "./real_sidecar.ts";
import { notifications } from "./helpers/stepb_real.ts";
import { connect } from "node:net";
import { questionLines, renderQuestions, BTN_YES, BTN_NO } from "../frontend/same_device_question.ts";
import { generateIdentity, identityFromPrivateKey } from "../src/security/identity.ts";
import { ed25519ToX25519PublicKey } from "../src/network/noise_transport.ts";
import { RestoreState, EDITING_OFF_TEXT, SYNC_PAUSED_TEXT, MARKER_FILE, SENT_MARK_FILE } from "../src/persistence/restore_state.ts";
import {
  EXIT_FRESH_START, EXIT_SWITCH_FAILED, INTENT_FILE, JOURNAL_MISMATCH_TEXT, NO_PEER_TEXT, SwitchError, installationFiles,
  rollForward, upFrontChecks, writeIntent, exitCodeFor, EXIT_JOURNAL_DAMAGED, EXIT_FILES_LOCKED,
} from "../src/persistence/identity_switch.ts";
import { StartupFilesError, retryStartupWrite } from "../src/persistence/restore_state.ts";
import { createLocalChange, setLocalWriteHooks, EditingOffError } from "../src/persistence/database.ts";
import { revokedCutoffs, unpairLocal } from "../src/security/revocation_store.ts";
import { blockFor, bannerFor, tooltipRoundTrip } from "./helpers/a2_builder_dom.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tide-a2x-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

// ===========================================================================
// A  frontend
// ===========================================================================
describe("A: the window", () => {
  test("banner shows the reporter's name, never advises unpairing, and the two actions", async () => {
    const f = await bannerFor({ restore_warning: { peerLabel: "Laptop", peerId: "d-x", source: "session" }, identity_mismatch: null, editing_off: true });
    expect(f.hidden).toBe(false);
    expect(f.text).toContain("This device looks like it was restored from an older copy, or it lost its most recent changes.");
    expect(f.text).toContain("Laptop remembers changes made on this device that this device no longer has.");
    expect(f.text).toContain("Syncing is paused on this device. Your calendar is still here, but editing is off until you Start fresh.");
    expect(f.text).not.toMatch(/unpair/i);
    expect(f.buttons).toEqual(["Start fresh...", "What does this mean?"]);
  });

  test("start-up variant drops the device line and says the own records show fewer changes", async () => {
    const f = await bannerFor({ restore_warning: { peerLabel: null, peerId: null, source: "startup" }, identity_mismatch: null, editing_off: true });
    expect(f.text).toContain("This device's own records show fewer changes than it wrote before.");
    expect(f.text).not.toContain("remembers changes");
  });

  test("identity mismatch shows its own text and the same way out", async () => {
    const f = await bannerFor({ restore_warning: null, identity_mismatch: { text: "This calendar data belongs to a different device identity than the key Tide found. Nothing was changed." }, editing_off: true });
    expect(f.text).toContain("belongs to a different device identity");
    expect(f.buttons).toContain("Start fresh...");
  });

  test("no warning: banner hidden and editing controls enabled", async () => {
    const f = await bannerFor({ restore_warning: null, identity_mismatch: null, editing_off: false });
    expect(f.hidden).toBe(true);
    expect(f.disabledControls).toEqual([]);
  });

  test("What does this mean? toggles the explanation text (no export/import advice anywhere)", async () => {
    const f = await bannerFor({ restore_warning: { peerLabel: "Laptop", peerId: "d-x", source: "session" }, identity_mismatch: null, editing_off: true });
    expect(f.explanationHiddenBefore).toBe(true);
    expect(f.explanationHiddenAfterClick).toBe(false);
    expect(f.explanation).toContain("Tide counts the changes each device has made.");
    expect(f.explanation).toContain('"previous-<date>-<time>"');
    expect(f.explanation).toContain("Tide never deletes it.");
    expect(f.explanation).not.toMatch(/export|import/i);
  });

  test("while editing is off: every add/change/delete/import control is disabled and the one line is shown", async () => {
    const f = await bannerFor({ restore_warning: { peerLabel: "Laptop", peerId: "d-x", source: "session" }, identity_mismatch: null, editing_off: true });
    expect(f.disabledControls.sort()).toEqual(["btn-new", "ev-delete", "ev-save", "menu-import"]);
    expect(f.editingOffLine).toBe("Editing is off until you Start fresh.");
    expect(f.editingOffLine).toBe(EDITING_OFF_TEXT); // the backend refuses with the same sentence
  });

  test("Start fresh is disabled with the exact line while nobody is paired, enabled with a peer, always enabled on a mismatch", async () => {
    const none = await blockFor({ pairedCount: 0, view: null });
    expect(none.startDisabled).toBe(true);
    expect(none.texts).toContain("Pair another device first. Start fresh gets your calendar back from your other devices.");
    expect(none.texts).toContain(NO_PEER_TEXT);
    const one = await blockFor({ pairedCount: 1, view: null });
    expect(one.startDisabled).toBe(false);
    const mism = await blockFor({ pairedCount: 0, view: { restore_warning: null, identity_mismatch: { text: "x" } } });
    expect(mism.startDisabled).toBe(false);
  });

  test("the confirmation: Cancel is the way back, the button needs the tick, the request carries confirmed:true", async () => {
    const r = await blockFor({ pairedCount: 1, view: null, walk: true });
    expect(r.panelHiddenBefore).toBe(true);
    expect(r.panelHiddenAfterOpen).toBe(false);
    expect(r.confirmTexts).toContain("Start fresh on this device?");
    expect(r.confirmTexts).toContain("I understand this device will be paired again as a new device.");
    expect(r.goDisabledUntilTick).toBe(true);
    expect(r.goEnabledAfterTick).toBe(true);
    expect(r.requests).toEqual([]); // nothing sent before the click
    expect(r.requestsAfterGo).toEqual([{ op: "start_fresh", args: { confirmed: true } }]);
    expect(r.statusAfterGo).toBe("Restarting with a new identity...");
    expect(r.panelHiddenAfterCancel).toBe(true);
  });
});

// ===========================================================================
// B  SyncManager
// ===========================================================================
interface Fake {
  sent: unknown[];
  calls: string[];
  session: any;
}
function fakeSession(remoteEd: Uint8Array): Fake {
  const sent: unknown[] = [];
  const calls: string[] = [];
  const session = {
    raw: { remoteStaticKey: () => ed25519ToX25519PublicKey(remoteEd) },
    transport: { send: async (m: unknown) => { sent.push(m); } },
    done: () => calls.push("done"),
    reset: () => calls.push("reset"),
    refuse: () => calls.push("refuse"),
    finish: async () => { calls.push("finish"); },
    destroy: () => calls.push("destroy"),
  };
  return { sent, calls, session };
}

function manager(dataDir = root) {
  const id = generateIdentity();
  const peer = generateIdentity();
  const core = new EventCore(join(dataDir, "tide.db"), id.deviceId);
  core.db.prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, '', 1, 'trusted')")
    .run(peer.deviceId, Buffer.from(peer.publicKey));
  const mgr = new SyncManager(core, id);
  const restore = new RestoreState(dataDir);
  mgr.restore = restore;
  mgr.switchPaths = { dbPath: join(dataDir, "tide.db"), dataDir };
  return { id, peer, core, mgr, restore };
}

describe("B: a paused device", () => {
  test("an incoming session gets HELLO and then a drained close (done), never a refusal, and no engine runs", async () => {
    const { peer, mgr, restore, core } = manager();
    restore.raise({ peerId: peer.deviceId, peerClaim: 9, ownMax: 1, source: "session", at: 1 });
    const f = fakeSession(peer.publicKey);
    const r = await mgr.runEngineSession(f.session, undefined, true);
    expect(f.sent).toEqual([{ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} }]);
    expect(f.calls).toEqual(["done"]);
    expect(r.receivedApplied).toBe(0);
    expect(core.db.prepare("SELECT COUNT(*) AS n FROM peer_last_sync").get()).toEqual({ n: 0 });
  });

  test("an outgoing session is refused before anything is sent, with the paused sentence", async () => {
    const { peer, mgr, restore } = manager();
    restore.raise({ peerId: peer.deviceId, peerClaim: 9, ownMax: 1, source: "session", at: 1 });
    const f = fakeSession(peer.publicKey);
    await expect(mgr.runEngineSession(f.session, peer.deviceId, false)).rejects.toThrow(SYNC_PAUSED_TEXT);
    expect(f.sent).toEqual([]);
  });

  test("a stranger's key is still refused at the trust gate while paused (no HELLO leaks to it)", async () => {
    const { mgr, restore } = manager();
    restore.raise({ peerId: null, peerClaim: 9, ownMax: 1, source: "startup", at: 1 });
    const f = fakeSession(generateIdentity().publicKey);
    await expect(mgr.runEngineSession(f.session, undefined, true)).rejects.toThrow(/DENY_UNPAIRED/);
    expect(f.sent).toEqual([]);
  });

  test("endAllSessions ends running sessions with reset(), never done(); outgoing and incoming alike", () => {
    const { mgr } = manager();
    const sessions = [1, 2, 3, 4].map(() => fakeSession(generateIdentity().publicKey));
    sessions.forEach((s, i) => (mgr as any).trackSession(i < 3 ? "out" : "in", s.session));
    mgr.endAllSessions();
    for (const s of sessions) expect(s.calls).toEqual(["reset"]);
  });

  test("the restore rule, when it fires inside a real engine session, raises the marker once and resets every live session", async () => {
    const { id, peer, mgr, restore, core } = manager();
    const live = fakeSession(generateIdentity().publicKey);
    (mgr as any).trackSession("other", live.session);
    const noticed = vi.fn();
    mgr.onRestoreWarning = noticed;
    // The peer claims 5 changes of ours; we hold one (the calendar bootstrap).
    const f = fakeSession(peer.publicKey);
    const hello = { v: 1, type: "HELLO", device_clock: { [id.deviceId]: 5 }, servable_upto: {} };
    f.session.transport = {
      send: async (m: unknown) => { f.sent.push(m); },
      receive: async () => hello,
      close: () => undefined,
    };
    await expect(mgr.runEngineSession(f.session, undefined, true)).rejects.toThrow(/restore suspected/);
    expect(restore.warning()).toMatchObject({ peerId: peer.deviceId, peerClaim: 5, ownMax: 1, source: "session" });
    expect(existsSync(join(root, MARKER_FILE))).toBe(true);
    expect(noticed).toHaveBeenCalledTimes(1);
    expect(live.calls).toEqual(["reset"]);
    expect(f.calls).toContain("reset");
    expect(f.sent.length).toBe(1); // only our own HELLO went out: nothing was pulled
    expect(core.db.prepare("SELECT COUNT(*) AS n FROM changes WHERE device_id <> ?").get(id.deviceId)).toEqual({ n: 0 });
  });

  test("device_info status: warning with label, mismatch text, editing off", () => {
    const { peer, mgr, restore } = manager();
    expect(mgr.restoreStatus()).toMatchObject({ restore_warning: null, identity_mismatch: null, editing_off: false });
    restore.raise({ peerId: peer.deviceId, peerClaim: 9, ownMax: 1, source: "session", at: 1 });
    const s = mgr.restoreStatus();
    expect(s.restore_warning?.peerId).toBe(peer.deviceId);
    expect(s.restore_warning?.peerLabel).toMatch(/^Device /);
    expect(s.editing_off).toBe(true);
    restore.mismatch = { database_device_id: "a", key_device_id: "b" };
    expect(mgr.restoreStatus().identity_mismatch?.text).toContain("different device identity");
  });
});

describe("B: start_fresh", () => {
  test("refused without confirmation, and with no paired device in a healthy state; nothing is written", () => {
    const { mgr, core } = manager();
    core.db.prepare("DELETE FROM peers").run();
    expect(() => mgr.startFresh(false)).toThrow(/confirmed/);
    expect(() => mgr.startFresh(true)).toThrow(NO_PEER_TEXT);
    expect(existsSync(join(root, INTENT_FILE))).toBe(false);
    expect(mgr.isPaused()).toBe(false);
  });

  test("allowed with no paired device in the identity-mismatch state", () => {
    const { mgr, core, restore } = manager();
    core.db.prepare("DELETE FROM peers").run();
    restore.mismatch = { database_device_id: "a", key_device_id: "b" };
    expect(mgr.startFresh(true)).toEqual({ ok: true, restarting: true });
  });

  test("order: the journal is on disk when the call returns, the exit is requested after it, sync is off from then on", () => {
    const { mgr, id } = manager();
    const exits: number[] = [];
    mgr.requestExit = (c) => { exits.push(c); expect(existsSync(join(root, INTENT_FILE)), "journal first, exit second").toBe(true); };
    const quiesce = vi.fn();
    mgr.quiesce = quiesce;
    expect(mgr.startFresh(true)).toEqual({ ok: true, restarting: true });
    expect(exits).toEqual([EXIT_FRESH_START]);
    expect(quiesce).toHaveBeenCalledTimes(1);
    expect(mgr.isPaused()).toBe(true);
    const intent = JSON.parse(readFileSync(join(root, INTENT_FILE), "utf8"));
    expect(intent.old_id).toBe(id.deviceId);
    expect(intent.new_id).not.toBe(id.deviceId);
    expect(() => mgr.startFresh(true)).toThrow(/already under way/);
  });

  test("a failing step-0 check answers with the plain sentence BEFORE anything is stopped or written", () => {
    const { mgr } = manager();
    mgr.switchPaths = { dbPath: join(root, "nowhere", "tide.db"), dataDir: root };
    const quiesce = vi.fn();
    mgr.quiesce = quiesce;
    expect(() => mgr.startFresh(true)).toThrow("Tide cannot move its files on this disk. Nothing was changed.");
    expect(quiesce).not.toHaveBeenCalled();
    expect(mgr.isPaused()).toBe(false);
    expect(existsSync(join(root, INTENT_FILE))).toBe(false);
  });

  test("the two exit codes are distinct and not 0, 1 or 2", () => {
    expect(EXIT_FRESH_START).not.toBe(EXIT_SWITCH_FAILED);
    for (const c of [EXIT_FRESH_START, EXIT_SWITCH_FAILED]) expect([0, 1, 2]).not.toContain(c);
  });
});

// ===========================================================================
// C  the journal
// ===========================================================================
describe("C: identity switch journal", () => {
  const names = ["tide.db", "tide.db-wal", "tide.db-shm", "tide.db.device_id", "device_identity.key", SENT_MARK_FILE];
  function install(dir: string) {
    mkdirSync(dir, { recursive: true });
    const old = generateIdentity();
    for (const n of names) writeFileSync(join(dir, n), n === "device_identity.key" ? Buffer.from(old.privateKey) : `content of ${n}`);
    writeFileSync(join(dir, MARKER_FILE), "{}");
    const paths = { dbPath: join(dir, "tide.db"), dataDir: dir };
    return { old, paths };
  }
  const listing = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string, pre: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name), `${pre}${e.name.replace(/^previous-.*/, "previous-X")}/`);
        else out.push(`${pre}${e.name}`);
      }
    };
    walk(dir, "");
    return out.sort();
  };

  /** Bring the folder to the state a crash at `point` would leave (the journal always exists). */
  function crashAt(dir: string, paths: { dbPath: string; dataDir: string }, point: "after-intent" | "mid-move" | "after-moves" | "after-new-key"): void {
    const intent = JSON.parse(readFileSync(join(dir, INTENT_FILE), "utf8"));
    const prev = join(dir, intent.previous);
    const move = (n: string): void => { mkdirSync(prev, { recursive: true }); renameSync(join(dir, n), join(prev, n)); };
    if (point === "after-intent") return;
    if (point === "mid-move") { move("tide.db"); move("tide.db-wal"); return; }
    for (const n of names) move(n);
    if (point === "after-moves") return;
    writeFileSync(join(dir, "device_identity.key"), Buffer.from(intent.new_seed, "hex"));
  }

  test.each(["after-intent", "mid-move", "after-moves", "after-new-key"] as const)(
    "a crash %s: the next start finishes, and the final folder equals the uninterrupted run",
    (point) => {
      const ref = install(join(root, "ref"));
      writeIntent(ref.paths, ref.old.deviceId);
      expect(rollForward(ref.paths)).toBe(true);
      const want = listing(join(root, "ref"));

      const d = install(join(root, point));
      writeIntent(d.paths, d.old.deviceId);
      crashAt(join(root, point), d.paths, point);
      expect(rollForward(d.paths), "the journal was pending").toBe(true);
      expect(listing(join(root, point))).toEqual(want);
      // never the old key with an empty database, never the new key with the old database
      const key = identityFromPrivateKey(new Uint8Array(readFileSync(join(root, point, "device_identity.key"))));
      expect(key.deviceId).not.toBe(d.old.deviceId);
      expect(existsSync(join(root, point, "tide.db"))).toBe(false);
      // the saved folder holds the OLD key (content, not just the name): a crash after the new key was written
      // must not let the new key overwrite it
      const prev = readdirSync(join(root, point)).find((n) => n.startsWith("previous-"))!;
      const saved = identityFromPrivateKey(new Uint8Array(readFileSync(join(root, point, prev, "device_identity.key"))));
      expect(saved.deviceId, "the saved key is the old identity").toBe(d.old.deviceId);
      expect(rollForward(d.paths), "idempotent: nothing left to do").toBe(false);
    },
  );

  test("the saved folder holds the complete old installation (old key, database, files, byte for byte)", () => {
    const d = install(join(root, "keep"));
    const oldKey = readFileSync(join(root, "keep", "device_identity.key"));
    writeIntent(d.paths, d.old.deviceId);
    rollForward(d.paths);
    const prev = readdirSync(join(root, "keep")).find((n) => n.startsWith("previous-"))!;
    expect(readFileSync(join(root, "keep", prev, "device_identity.key")).equals(oldKey)).toBe(true);
    expect(readFileSync(join(root, "keep", prev, "tide.db"), "utf8")).toBe("content of tide.db");
    expect(existsSync(join(root, "keep", MARKER_FILE)), "the warning described the old data").toBe(false);
  });

  test("the key must be the old or the new one: any other key refuses loudly and moves nothing", () => {
    const d = install(join(root, "alien"));
    writeIntent(d.paths, d.old.deviceId);
    writeFileSync(join(root, "alien", "device_identity.key"), Buffer.from(generateIdentity().privateKey));
    const before = listing(join(root, "alien"));
    expect(() => rollForward(d.paths)).toThrow(JOURNAL_MISMATCH_TEXT);
    expect(listing(join(root, "alien"))).toEqual(before);
  });

  test("a journal whose new id does not belong to its seed, or that is damaged, refuses loudly and moves nothing", () => {
    const d = install(join(root, "bad"));
    writeIntent(d.paths, d.old.deviceId);
    const p = join(root, "bad", INTENT_FILE);
    const j = JSON.parse(readFileSync(p, "utf8"));
    writeFileSync(p, JSON.stringify({ ...j, new_id: generateIdentity().deviceId }));
    const before = listing(join(root, "bad"));
    expect(() => rollForward(d.paths)).toThrow(JOURNAL_MISMATCH_TEXT);
    writeFileSync(p, "{ not a journal");
    expect(() => rollForward(d.paths)).toThrow(JOURNAL_MISMATCH_TEXT);
    writeFileSync(p, JSON.stringify({ ...j, previous: "../escape" }));
    expect(() => rollForward(d.paths)).toThrow(JOURNAL_MISMATCH_TEXT);
    expect(listing(join(root, "bad"))).toEqual(before);
  });

  test("an orphan temporary journal is removed and nothing else happens", () => {
    const d = install(join(root, "orphan"));
    writeFileSync(join(root, "orphan", `${INTENT_FILE}.tmp`), "half");
    const before = listing(join(root, "orphan")).filter((n) => !n.endsWith(".tmp"));
    expect(rollForward(d.paths)).toBe(false);
    expect(listing(join(root, "orphan"))).toEqual(before);
  });

  test("the move list is derived from the real database path (legacy marker, -wal, -shm, key, high-water file)", () => {
    const files = installationFiles({ dbPath: "/x/tide-domain.db", dataDir: "/x" });
    expect(files).toEqual(["/x/tide-domain.db", "/x/tide-domain.db-wal", "/x/tide-domain.db-shm", "/x/tide-domain.db.device_id", "/x/device_identity.key", "/x/sent_mark"]);
  });

  test("step 0 refuses a second switch while a journal is pending", () => {
    const d = install(join(root, "again"));
    writeIntent(d.paths, d.old.deviceId);
    expect(() => upFrontChecks(d.paths)).toThrow(SwitchError);
  });
});

// ===========================================================================
// D  local write hooks and the high-water file
// ===========================================================================
describe("D: refusal, allocator floor, high-water file", () => {
  const input = (core: EventCore) => ({
    entity_id: "e1", entity_type: "event" as const, field_path: "title", operation: "set" as const,
    payload: { value: "x" }, hlc_now: () => core.hlcNow(),
  });

  test("the refusal throws the plain sentence and writes no row, whichever path calls createLocalChange", () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "w.db"), id.deviceId);
    const before = core.db.prepare("SELECT COUNT(*) AS n FROM changes").get();
    setLocalWriteHooks(core.db, { editRefusal: () => EDITING_OFF_TEXT });
    expect(() => createLocalChange(core.db, id.deviceId, input(core))).toThrow(EditingOffError);
    expect(() => createLocalChange(core.db, id.deviceId, input(core))).toThrow(EDITING_OFF_TEXT);
    expect(core.db.prepare("SELECT COUNT(*) AS n FROM changes").get()).toEqual(before);
    setLocalWriteHooks(core.db, { editRefusal: () => null });
    expect(createLocalChange(core.db, id.deviceId, input(core)).local_seq).toBeGreaterThan(0);
  });

  test("the allocator never goes below the high-water file, even when the database knows less (defence in depth)", () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "f.db"), id.deviceId);
    setLocalWriteHooks(core.db, { seqFloor: () => 500 });
    expect(createLocalChange(core.db, id.deviceId, input(core)).local_seq).toBe(501);
  });

  test("startup: the file follows own changes; a file ahead of the database raises the start-up warning without a peer", () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "s.db"), id.deviceId);
    const restore = new RestoreState(root);
    startupRestoreChecks(core.db, id, restore);
    expect(restore.sentMarkExists(), "created at first start from the database").toBe(true);
    createLocalChange(core.db, id.deviceId, input(core));
    const n = (core.db.prepare("SELECT MAX(local_seq) AS m FROM changes WHERE device_id = ?").get(id.deviceId) as { m: number }).m;
    expect(readFileSync(join(root, SENT_MARK_FILE), "utf8")).toBe(String(n));
    // a restored database (older rows) with the file kept: ahead
    writeFileSync(join(root, SENT_MARK_FILE), String(n + 7));
    const second = new RestoreState(root);
    startupRestoreChecks(core.db, id, second);
    expect(second.warning()).toMatchObject({ peerId: null, source: "startup", peerClaim: n + 7, ownMax: n });
    expect(second.paused()).toBe(true);
    expect(() => createLocalChange(core.db, id.deviceId, input(core))).toThrow(EDITING_OFF_TEXT);
  });

  test("inside a larger transaction the number is reported as NOT committed; settling reads the committed number after it ended, and a rolled-back number never counts", () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "t.db"), id.deviceId);
    const restore = new RestoreState(root);
    startupRestoreChecks(core.db, id, restore);
    const seen: Array<[number, boolean]> = [];
    const base = restore.highWater;
    core.db.transaction(() => {
      createLocalChange(core.db, id.deviceId, input(core));
      restore.settleHighWater(core.db, id.deviceId); // still inside: nothing happens
      expect(restore.highWater).toBe(base);
    })();
    expect(restore.highWaterDirty).toBe(true);
    restore.settleHighWater(core.db, id.deviceId);
    const own = (core.db.prepare("SELECT MAX(local_seq) AS m FROM changes WHERE device_id = ?").get(id.deviceId) as { m: number }).m;
    expect(own).toBeGreaterThan(base);
    expect(restore.highWater).toBe(own);
    expect(readFileSync(join(root, SENT_MARK_FILE), "utf8")).toBe(String(own));
    // a rolled-back outer transaction leaves the file where it was
    expect(() => core.db.transaction(() => { createLocalChange(core.db, id.deviceId, input(core)); throw new Error("rollback"); })()).toThrow("rollback");
    restore.settleHighWater(core.db, id.deviceId);
    expect(readFileSync(join(root, SENT_MARK_FILE), "utf8")).toBe(String(own));
    setLocalWriteHooks(core.db, { afterCommit: (s, c) => seen.push([s, c]) });
    const r = createLocalChange(core.db, id.deviceId, input(core));
    expect(seen).toEqual([[r.local_seq, true]]);
  });
});

// ===========================================================================
// E  retired unpair
// ===========================================================================
describe("E: removing a retired identity", () => {
  test("the record carries MAX_SAFE_INTEGER and no readCutoff retry happens even when applied_upto moves during signing", async () => {
    const me = generateIdentity();
    const old = generateIdentity();
    const core = new EventCore(join(root, "r.db"), me.deviceId);
    core.db.prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, '', 1, 'trusted')")
      .run(old.deviceId, Buffer.from(old.publicKey));
    let hlcCalls = 0;
    const out = await unpairLocal(core.db, {
      deviceId: old.deviceId,
      selfDeviceId: me.deviceId,
      privateKey: me.privateKey,
      hlcNow: () => {
        hlcCalls++;
        // a session applies more of the old identity's changes while we sign
        core.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, ?) ON CONFLICT(producer_device_id) DO UPDATE SET applied_through = excluded.applied_through")
          .run(old.deviceId, 10 * hlcCalls);
        return core.hlcNow();
      },
      retired: true,
    });
    expect(out).toMatchObject({ already: false, cutoff: Number.MAX_SAFE_INTEGER });
    expect(hlcCalls, "one pass, no retry").toBe(1);
    expect(revokedCutoffs(core.db).get(old.deviceId)).toBe(Number.MAX_SAFE_INTEGER);
    expect((core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(old.deviceId) as { status: string }).status).toBe("revoked");
  });

  test("an ordinary unpair keeps the applied_upto cutoff (the documented clamp)", async () => {
    const me = generateIdentity();
    const other = generateIdentity();
    const core = new EventCore(join(root, "o.db"), me.deviceId);
    core.db.prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status) VALUES (?, ?, '', 1, 'trusted')")
      .run(other.deviceId, Buffer.from(other.publicKey));
    core.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 52)").run(other.deviceId);
    const out = await unpairLocal(core.db, { deviceId: other.deviceId, selfDeviceId: me.deviceId, privateKey: me.privateKey, hlcNow: () => core.hlcNow() });
    expect(out).toMatchObject({ already: false, cutoff: 52 });
  });
});


// ===========================================================================
// F  "Is this the same laptop starting fresh?" (design 1.5, N2 option 1)
// ===========================================================================
describe("F: same-device question", () => {
  function pairEntry(core: EventCore, name: string | null, at: number, status: "trusted" | "revoked" = "trusted") {
    const i = generateIdentity();
    core.db.prepare("INSERT INTO peers (device_id, public_key, display_name, paired_at, status, announced_name) VALUES (?, ?, '', ?, ?, ?)")
      .run(i.deviceId, Buffer.from(i.publicKey), at, status, name);
    return i;
  }
  function setup() {
    const m = manager();
    m.core.db.prepare("DELETE FROM peers").run();
    return m;
  }

  test("asked for a still-trusted entry that shares the new entry's announced name, with the name; not for other names or no name", () => {
    const { core, mgr } = setup();
    const old = pairEntry(core, "Laptop", 10);
    const fresh = pairEntry(core, "Laptop", 20);
    pairEntry(core, "Phone", 30);
    pairEntry(core, null, 40);
    expect(mgr.sameDeviceQuestions()).toEqual([{ old_device_id: old.deviceId, new_device_id: fresh.deviceId, name: "Laptop" }]);
  });

  test("never asked about an entry that was already unpaired (status or a valid record), whichever way it was unpaired", async () => {
    const a = setup();
    pairEntry(a.core, "Laptop", 10, "revoked");
    pairEntry(a.core, "Laptop", 20);
    expect(a.mgr.sameDeviceQuestions(), "old entry already revoked").toEqual([]);
    const b = setup();
    const old = pairEntry(b.core, "Laptop", 10);
    await b.mgr.unpairDevice(old.deviceId, true); // ordinary unpair: a valid record exists
    pairEntry(b.core, "Laptop", 20);
    expect(b.mgr.sameDeviceQuestions()).toEqual([]);
  });

  test("No keeps both, is remembered across a restart, and the pair is never asked again", async () => {
    const dir = join(root, "q-no");
    mkdirSync(dir);
    const m = manager(dir);
    m.core.db.prepare("DELETE FROM peers").run();
    const old = pairEntry(m.core, "Laptop", 10);
    const fresh = pairEntry(m.core, "Laptop", 20);
    expect(m.mgr.sameDeviceQuestions()).toHaveLength(1);
    // a restart with the question still pending: same question (derived from the peers table)
    const again = new SyncManager(m.core, m.id);
    again.restore = new RestoreState(dir);
    expect(again.sameDeviceQuestions()).toHaveLength(1);
    expect(await again.answerSameDevice(old.deviceId, fresh.deviceId, "no")).toMatchObject({ ok: true, answered: "no" });
    expect(again.sameDeviceQuestions()).toEqual([]);
    const afterRestart = new SyncManager(m.core, m.id);
    afterRestart.restore = new RestoreState(dir);
    expect(afterRestart.sameDeviceQuestions(), "the No survives a restart").toEqual([]);
    expect((m.core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(old.deviceId) as { status: string }).status).toBe("trusted");
  });

  test("Yes removes the old entry as a retired identity (MAX_SAFE cutoff) and closes the question; a second answer is refused", async () => {
    const { core, mgr } = setup();
    const old = pairEntry(core, "Laptop", 10);
    const fresh = pairEntry(core, "Laptop", 20);
    expect(await mgr.answerSameDevice(old.deviceId, fresh.deviceId, "yes")).toMatchObject({ ok: true, answered: "yes", already: false });
    expect((core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(old.deviceId) as { status: string }).status).toBe("revoked");
    expect((core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(fresh.deviceId) as { status: string }).status).toBe("trusted");
    expect(revokedCutoffs(core.db).get(old.deviceId)).toBe(Number.MAX_SAFE_INTEGER);
    expect(mgr.sameDeviceQuestions()).toEqual([]);
    await expect(mgr.answerSameDevice(old.deviceId, fresh.deviceId, "yes")).rejects.toThrow(NOT_OPEN_TEXT);
  });

  test("a pair that is not an open question, or a bad answer, is refused and changes nothing", async () => {
    const { core, mgr } = setup();
    const a = pairEntry(core, "Laptop", 10);
    const b = pairEntry(core, "Phone", 20);
    await expect(mgr.answerSameDevice(a.deviceId, b.deviceId, "yes")).rejects.toThrow(NOT_OPEN_TEXT);
    await expect(mgr.answerSameDevice(a.deviceId, b.deviceId, "maybe")).rejects.toThrow(/yes|no/);
    expect((core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(a.deviceId) as { status: string }).status).toBe("trusted");
  });

  test("the two ops exist on the backend dispatcher with the documented arguments and replies", async () => {
    const { core, mgr } = setup();
    const old = pairEntry(core, "Laptop", 10);
    const fresh = pairEntry(core, "Laptop", 20);
    const d = makeSyncDispatcher(mgr, core, { endpointCache: new EndpointCache() });
    expect(await d("list_same_device_questions", {})).toEqual({
      questions: [{ old_device_id: old.deviceId, new_device_id: fresh.deviceId, name: "Laptop" }],
    });
    expect(await d("answer_same_device_question", { old_device_id: old.deviceId, new_device_id: fresh.deviceId, answer: "no" })).toEqual({ ok: true, answered: "no" });
    expect(await d("list_same_device_questions", {})).toEqual({ questions: [] });
  });

  test("the words are exactly the designed ones and the buttons answer", async () => {
    const lines = questionLines("Laptop");
    expect(lines[0]).toBe("Laptop has just paired as a new device. Is this the same laptop starting fresh?");
    expect(lines[1]).toBe("If yes, Tide removes the old entry. Everything the old entry made stays here, including changes that have not reached every device yet. The old entry is cut off wherever this removal reaches: this device and the devices this device tells. To remove it everywhere, answer Yes on each of your devices.");
    expect([BTN_YES, BTN_NO]).toEqual(["Yes, remove the old entry", "No, keep both"]);
    const { byId } = await import("./helpers/a2_builder_dom.ts").then((m) => m.questionRig());
    const host = byId.host!;
    const sent: string[] = [];
    renderQuestions(host as unknown as HTMLElement, [{ old_device_id: "o", new_device_id: "n", name: "Laptop" }], async (_q, a) => { sent.push(a); }, () => undefined);
    expect(host.hidden).toBe(false);
    host.byText(BTN_NO).click();
    expect(sent).toEqual(["no"]);
    renderQuestions(host as unknown as HTMLElement, [], async () => undefined, () => undefined);
    expect(host.hidden).toBe(true);
  });
});

// ===========================================================================
// G  Start fresh: stop new work, close the database cleanly, then exit
// ===========================================================================
describe("G: controlled exit", () => {
  test("the gate refuses every request after the reply (no database access), drops notifications, lets a repeated start_fresh through", () => {
    const inner = vi.fn(() => "ran");
    const restore = { switching: false };
    const gate = makeSwitchGate(restore, inner);
    expect(gate("create_event", {})).toBe("ran");
    restore.switching = true;
    expect(() => gate("create_event", {})).toThrow(RESTARTING_TEXT);
    expect(() => gate("list_events", {})).toThrow(RESTARTING_TEXT);
    expect(gate("mdns_event", {})).toEqual({ applied: false });
    expect(gate("start_fresh", {})).toBe("ran");
    expect(inner).toHaveBeenCalledTimes(2);
  });

  test("the exit waits for ending sessions, closes the database first, then exits with the code", async () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "x.db"), id.deviceId);
    let live = 3;
    const order: string[] = [];
    const sync = { liveSessionTotal: () => (live > 0 ? live-- : 0) };
    await finishSwitchExit(sync, core.db, EXIT_FRESH_START, (c) => order.push(`exit ${c}`, core.db.open ? "db open" : "db closed"));
    expect(order).toEqual([`exit ${EXIT_FRESH_START}`, "db closed"]);
    expect(live).toBe(0);
  });

  test("a stuck session cannot keep the process alive forever: after the bound it closes anyway", async () => {
    const core = new EventCore(join(root, "y.db"), generateIdentity().deviceId);
    const exits: number[] = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await finishSwitchExit({ liveSessionTotal: () => 1 }, core.db, 75, (c) => exits.push(c), 20);
    expect(exits).toEqual([75]);
    expect(core.db.open).toBe(false);
  });
});

describe("G: a real service", () => {
  let bundle = "";
  const live: RealSidecar[] = [];
  beforeAll(() => { bundle = buildSidecar("a2x"); }, 180_000);
  afterAll(() => { removeBuild("a2x"); });
  afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });

  test("a write that arrives right after the start_fresh reply is refused (not a closed-database error), and the exit code is 75", async () => {
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    live.push(a, b);
    a.start(); b.start();
    await a.ready(); await b.ready();
    await pairDevices(a, b);
    // One stdin write for all three lines: the late requests are in the service's hands before it can exit.
    a.proc.stdin!.cork();
    const reply = a.rpc("start_fresh", { confirmed: true }, 60_000);
    const late = a.rpc("create_event", { input: { title: "late", description: "", startMs: 1, endMs: 2, allDay: false } }).then(() => "accepted", (e: Error) => e.message);
    const lateRead = a.rpc("list_events", {}).then(() => "accepted", (e: Error) => e.message);
    a.proc.stdin!.uncork();
    expect(await reply).toMatchObject({ ok: true, restarting: true });
    expect(await late).toContain(RESTARTING_TEXT);
    expect(await lateRead).toContain(RESTARTING_TEXT);
    expect((await a.exited).code).toBe(EXIT_FRESH_START);
    expect(a.stderr.join("\n")).not.toMatch(/not open|closed database/i);
  }, 120_000);
});


// ===========================================================================
// H  review r1 fixes
// ===========================================================================
describe("H: failed Start fresh leaves nothing half-done (review MAJOR 1)", () => {
  test("the journal cannot be written: plain sentence, and nothing was stopped (timers, listener, sessions, pause)", () => {
    const { mgr } = manager();
    mkdirSync(join(root, `${INTENT_FILE}.tmp`)); // the probe's trigger: the temp journal name is a directory
    const quiesce = vi.fn();
    const closeListener = vi.spyOn(mgr, "closeListener");
    const endAll = vi.spyOn(mgr, "endAllSessions");
    mgr.quiesce = quiesce;
    mgr.requestExit = vi.fn();
    let msg = "";
    try { mgr.startFresh(true); } catch (e) { msg = (e as Error).message; }
    expect(msg).toBe("Tide could not write its notes for starting fresh. Nothing was changed.");
    expect(msg).not.toMatch(/EISDIR|EPERM|ENOENT|errno/i);
    expect(quiesce).not.toHaveBeenCalled();
    expect(closeListener).not.toHaveBeenCalled();
    expect(endAll).not.toHaveBeenCalled();
    expect(mgr.isPaused()).toBe(false);
    expect(mgr.requestExit).not.toHaveBeenCalled();
    expect(existsSync(join(root, INTENT_FILE))).toBe(false);
  });

  test("a saved folder with the same name blocks the switch before anything is written", () => {
    const { mgr } = manager();
    const quiesce = vi.fn();
    mgr.quiesce = quiesce;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 5, 10, 11, 12) });
    try {
      mkdirSync(join(root, "previous-20270105-101112"));
      expect(() => mgr.startFresh(true)).toThrow(/already started fresh a moment ago/);
      expect(quiesce).not.toHaveBeenCalled();
      expect(existsSync(join(root, INTENT_FILE))).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  test("a real service: after the failed request the listener still accepts (no device_info) and a due reminder still fires", async () => {
    const bundle = buildSidecar("a2xh");
    const a = new RealSidecar("Alpha", bundle, 0, { TIDE_REMINDER_TICK_MS: "200" });
    const b = new RealSidecar("Bravo", bundle, 0, {});
    a.extraEnv.TIDE_NOTIFY_FILE = join(a.dir, "notify.txt");
    try {
      a.start(); b.start();
      await a.ready(); await b.ready();
      await pairDevices(a, b);
      // A reminder that falls due a few seconds from now (5 minutes before an event that starts in 5 min 8 s).
      const start = Date.now() + 5 * 60_000 + 8_000;
      const r = await a.rpc("create_event", { input: { title: "Due", description: "", startMs: start, endMs: start + 600_000, allDay: false } });
      await a.rpc("set_reminder", { event_id: r.id, minutes_before: 5, enabled: true });
      mkdirSync(join(a.dir, `${INTENT_FILE}.tmp`));
      let msg = "";
      try { await a.rpc("start_fresh", { confirmed: true }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toBe("Tide could not write its notes for starting fresh. Nothing was changed.");
      expect(a.proc.exitCode).toBeNull();
      // The listener is checked with a plain TCP connect: device_info would re-open a closed listener.
      const open = await new Promise<boolean>((res) => {
        const s = connect({ host: "127.0.0.1", port: a.port }, () => { s.destroy(); res(true); });
        s.once("error", () => res(false));
      });
      expect(open, "the listener was not closed").toBe(true);
      // The reminder tick still runs: the due reminder is delivered (timers were not stopped).
      const t0 = Date.now();
      while (notifications(a).length === 0 && Date.now() - t0 < 25_000) await new Promise((x) => setTimeout(x, 200));
      expect(notifications(a).length, "a reminder fired after the failed request").toBeGreaterThan(0);
      expect((await a.rpc("device_info")).editing_off).toBe(false);
    } finally {
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("a2xh");
    }
  }, 120_000);
});

describe("H: pairing while paused (review MINOR 2)", () => {
  test("pairing_accept is refused with a plain sentence before anything is dialed", async () => {
    const { mgr, core, restore } = manager();
    restore.raise({ peerId: null, peerClaim: 9, ownMax: 1, source: "startup", at: 1 });
    const d = makeSyncDispatcher(mgr, core, { endpointCache: new EndpointCache() });
    await expect(Promise.resolve().then(() => d("pairing_accept", { qr_text: "anything" }))).rejects.toThrow(PAIRING_PAUSED_TEXT);
    expect(PAIRING_PAUSED_TEXT).toMatch(/^Pairing is not available while syncing is paused/);
  });
});

describe("H: retired only through the answered question (review MINOR 4)", () => {
  test("unpair_device ignores retired:true: the ordinary clamp applies", async () => {
    const { core, mgr, peer } = manager();
    core.db.prepare("INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, 52)").run(peer.deviceId);
    const d = makeSyncDispatcher(mgr, core, { endpointCache: new EndpointCache() });
    await d("unpair_device", { device_id: peer.deviceId, confirm: true, retired: true });
    expect(revokedCutoffs(core.db).get(peer.deviceId)).toBe(52);
  });
});

describe("H: a failed start-up step has its own exit code and text per cause (review MINOR 5, 7)", () => {
  test("exit codes by cause: damaged journal 77, files that stay locked 78, a file that cannot be moved 76", () => {
    expect(exitCodeFor(new SwitchError("x", "journal"))).toBe(EXIT_JOURNAL_DAMAGED);
    expect(exitCodeFor(new SwitchError("x", "files"))).toBe(EXIT_SWITCH_FAILED);
    expect(new Set([EXIT_SWITCH_FAILED, EXIT_JOURNAL_DAMAGED, EXIT_FILES_LOCKED, EXIT_FRESH_START]).size).toBe(4);
  });

  test("a journal that lists other files than this installation's is refused (and nothing moves)", () => {
    const dir = join(root, "files-check");
    mkdirSync(dir);
    // The journal carries the key's REAL old id: the key-id check passes, so only the files check can refuse it.
    const oldKey = generateIdentity();
    writeFileSync(join(dir, "tide.db"), "x");
    writeFileSync(join(dir, "device_identity.key"), Buffer.from(oldKey.privateKey));
    const paths = { dbPath: join(dir, "tide.db"), dataDir: dir };
    writeIntent(paths, oldKey.deviceId);
    const p = join(dir, INTENT_FILE);
    const j = JSON.parse(readFileSync(p, "utf8"));
    expect(rollForwardWouldPassWithout(j, oldKey.deviceId), "control: untouched journal is this installation's").toBe(true);
    writeFileSync(p, JSON.stringify({ ...j, files: [...j.files, join(root, "elsewhere.db")] }));
    expect(() => rollForward(paths)).toThrow(JOURNAL_MISMATCH_TEXT);
    expect(existsSync(join(dir, "tide.db"))).toBe(true);
  });

  test("a damaged journal at start: the real service exits with 77 and a plain message, moving nothing", async () => {
    const bundle = buildSidecar("a2xj");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    try {
      a.start();
      await a.ready();
      await a.rpc("device_info");
      a.proc.stdin!.end();
      await a.exited;
      writeFileSync(join(a.dir, INTENT_FILE), "{ damaged");
      a.start();
      expect((await a.exited).code).toBe(EXIT_JOURNAL_DAMAGED);
      expect(a.stderr.join("\n")).toContain(JOURNAL_MISMATCH_TEXT);
      expect(existsSync(join(a.dir, "tide.db"))).toBe(true);
    } finally {
      try { await a.stop(); } catch { /* best effort */ }
      removeBuild("a2xj");
    }
  }, 120_000);
});

describe("H: a start-up file that cannot be written ends the service with 78", () => {
  test("a real service whose high-water file cannot be replaced exits with 78 and a plain message (no restart loop code)", async () => {
    const bundle = buildSidecar("a2xl");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    try {
      a.start();
      await a.ready();
      a.proc.stdin!.end();
      await a.exited;
      rmSync(join(a.dir, SENT_MARK_FILE), { force: true });
      mkdirSync(join(a.dir, SENT_MARK_FILE)); // a directory where the file belongs: the write can never succeed
      a.start();
      expect((await a.exited).code).toBe(EXIT_FILES_LOCKED);
      expect(a.stderr.join("\n")).toContain("could not write sent_mark; close other programs that use Tide's folder");
    } finally {
      try { await a.stop(); } catch { /* best effort */ }
      removeBuild("a2xl");
    }
  }, 120_000);
});

describe("H: start-up writes are guarded (review MINOR 7)", () => {
  test("bounded retry on EPERM/EBUSY, then a loud plain failure; other errors fail at once", () => {
    let n = 0;
    const flaky = () => { if (n++ < 2) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return "ok"; };
    expect(retryStartupWrite("sent_mark", flaky, 5, 0)).toBe("ok");
    expect(n).toBe(3);
    let m = 0;
    const stuck = () => { m++; throw Object.assign(new Error("denied"), { code: "EPERM" }); };
    expect(() => retryStartupWrite("sent_mark", stuck, 4, 0)).toThrow(StartupFilesError);
    expect(m).toBe(4);
    let k = 0;
    expect(() => retryStartupWrite("sent_mark", () => { k++; throw Object.assign(new Error("x"), { code: "ENOSPC" }); }, 4, 0)).toThrow(/could not write sent_mark; close other programs that use Tide's folder/);
    expect(k).toBe(1);
  });

  test("a start-up step whose file stays locked fails with the plain error (the service then exits 78, no loop)", () => {
    const id = generateIdentity();
    const core = new EventCore(join(root, "z.db"), id.deviceId);
    const restore = new RestoreState(root);
    restore.writeSentMark = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); };
    expect(() => startupRestoreChecks(core.db, id, restore, { tries: 3, waitMs: 0 })).toThrow(StartupFilesError);
  });
});

/** The journal's old id is the installed key's id (so the key-id check cannot be what refuses a changed list). */
function rollForwardWouldPassWithout(j: { old_id: string; files: string[] }, keyId: string): boolean {
  return j.old_id === keyId && j.files.length === 6;
}

describe("H: tooltips come back (review NIT)", () => {
  test("each control gets its OWN tooltip back when editing returns", async () => {
    const r = await tooltipRoundTrip();
    for (const id of ["btn-new", "menu-import", "ev-save", "ev-delete"]) {
      expect(r.during[id]).toBe("Editing is off until you Start fresh.");
      expect(r.after[id]).toBe(`own tooltip of ${id}`);
    }
  });
});

describe("H: sent_mark follows a conflict resolve (review MINOR 3)", () => {
  test("a resolve (outer transaction) advances the high-water file to the committed number", async () => {
    const bundle = buildSidecar("a2xk");
    const a = new RealSidecar("Alpha", bundle, 0, {});
    const b = new RealSidecar("Bravo", bundle, 0, {});
    try {
      a.start(); b.start();
      await a.ready(); await b.ready();
      await pairDevices(a, b);
      const ev = (t: string) => ({ title: t, description: "", startMs: Date.UTC(2027, 3, 1, 9), endMs: Date.UTC(2027, 3, 1, 10), allDay: false });
      const { id } = await a.rpc("create_event", { input: ev("base") });
      for (let i = 0; i < 3; i++) { await announceBoth(a, b); }
      await a.rpc("update_event", { id, input: ev("A-version") });
      await b.rpc("update_event", { id, input: ev("B-version") });
      for (let i = 0; i < 3; i++) { await announceBoth(a, b); }
      const conflicts = (await a.rpc("list_conflicts")).conflicts as Array<{ conflict_id: string }>;
      expect(conflicts.length, "setup: a conflict on A").toBeGreaterThan(0);
      await a.rpc("resolve_conflict", { conflict_id: conflicts[0]!.conflict_id, option: { kind: "keep_mine" } });
      const own = Number(
        (await import("./helpers/a2_real.ts")).q<{ m: number }>(a, "SELECT MAX(local_seq) AS m FROM changes WHERE device_id = ?", a.deviceId)[0]!.m,
      );
      expect(readFileSync(join(a.dir, SENT_MARK_FILE), "utf8").trim(), "the file holds the resolve's number").toBe(String(own));
    } finally {
      for (const d of [a, b]) { try { await d.stop(); } catch { /* best effort */ } }
      removeBuild("a2xk");
    }
  }, 120_000);
});

async function announceBoth(a: RealSidecar, b: RealSidecar): Promise<void> {
  const { tryDial } = await import("./helpers/a2_real.ts");
  await tryDial(a, b);
  await tryDial(b, a);
}
