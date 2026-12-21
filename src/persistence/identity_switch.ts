// A2 (design r3 2.3): the crash-safe identity switch ("Start fresh").
//
// A change-management gate with a journal: the running process decides everything (new identity, folder name, the
// exact list of files to move), writes it to `fresh_start.intent` (temp, fsync, rename, fsync dir), answers, and
// exits with EXIT_FRESH_START. The NEXT start rolls the journal forward BEFORE the key is loaded and before the
// database opens. Every step is idempotent, so a crash anywhere re-enters at the same place.
import {
  accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync, unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { generateIdentity, identityFromPrivateKey } from "../security/identity.ts";
import { MARKER_FILE, SENT_MARK_FILE, fsyncDir, startupWait, writeFileAtomic } from "./restore_state.ts";

export const INTENT_FILE = "fresh_start.intent";
export const KEY_FILE_NAME = "device_identity.key";
/** Dedicated exit codes (not 0, 1 or 2). The shell restarts at once on the first, never loops on the second. */
export const EXIT_FRESH_START = 75;
export const EXIT_SWITCH_FAILED = 76;
/** The journal is damaged or does not belong to this installation: nothing was moved; the shell says what to do. */
export const EXIT_JOURNAL_DAMAGED = 77;
/** Tide's own small files (warning marker, high-water file) could not be written at start-up. Not restarted in a loop. */
export const EXIT_FILES_LOCKED = 78;
/** The key file exists but cannot be read or has the wrong length: it is never replaced silently. Not restarted in a loop. */
export const EXIT_KEY_UNREADABLE = 79;

export const JOURNAL_MISMATCH_TEXT = "identity switch journal does not match this installation";
export const NO_PEER_TEXT = "Pair another device first. Start fresh gets your calendar back from your other devices.";

/** A refusal or failure with a plain sentence. */
export class SwitchError extends Error {
  /** "journal": damaged/foreign journal (nothing moved). "files": a file could not be moved or written. */
  constructor(message: string, readonly kind: "journal" | "files" | "refused" = "refused") {
    super(message);
    this.name = "SwitchError";
  }
}

/** The identity key file is there but cannot be used (unreadable, or not exactly one 32-byte seed). */
export class KeyUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyUnreadableError";
  }
}

/** The exit code the service leaves with for a failed start-up step, by cause (design n6). */
export function exitCodeFor(e: unknown): number {
  if (e instanceof KeyUnreadableError) return EXIT_KEY_UNREADABLE;
  if (e instanceof SwitchError && e.kind === "journal") return EXIT_JOURNAL_DAMAGED;
  return EXIT_SWITCH_FAILED;
}

interface Intent {
  v: 1;
  old_id: string;
  new_id: string;
  /** hex of the new private seed */
  new_seed: string;
  previous: string;
  /** absolute paths of the files to move into the saved folder (the exact list, M1) */
  files: string[];
}

export interface SwitchPaths {
  dbPath: string;
  dataDir: string;
}

/** Files that belong to one installation, derived from the real paths (never hard-coded names, M1). */
export function installationFiles({ dbPath, dataDir }: SwitchPaths): string[] {
  return [
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    `${dbPath}.device_id`, // legacy marker (event_core.ts)
    join(dataDir, KEY_FILE_NAME),
    join(dataDir, SENT_MARK_FILE),
  ];
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Step 0: up-front checks. Nothing has been changed yet; a failure is a plain sentence. */
export function upFrontChecks(paths: SwitchPaths): void {
  const intent = join(paths.dataDir, INTENT_FILE);
  if (existsSync(intent)) throw new SwitchError("A fresh start is already under way.");
  const cannotMove = "Tide cannot move its files on this disk. Nothing was changed.";
  try {
    const dataDev = statSync(paths.dataDir).dev;
    if (statSync(dirname(paths.dbPath)).dev !== dataDev) throw new SwitchError(cannotMove);
    accessSync(paths.dataDir, constants.W_OK);
    accessSync(dirname(paths.dbPath), constants.W_OK);
    const free = statfsSync(paths.dataDir);
    if (free.bavail * free.bsize < 1024 * 1024) throw new SwitchError(cannotMove);
  } catch (e) {
    if (e instanceof SwitchError) throw e;
    throw new SwitchError(cannotMove);
  }
}

/**
 * Steps 2-3: generate the new identity and write the journal. Returns the old and new device ids.
 * The caller has already stopped sync and checkpointed the database.
 */
export function writeIntent(paths: SwitchPaths, oldId: string, now = new Date()): { newId: string } {
  const next = generateIdentity();
  const intent: Intent = {
    v: 1,
    old_id: oldId,
    new_id: next.deviceId,
    new_seed: Buffer.from(next.privateKey).toString("hex"),
    previous: `previous-${stamp(now)}`,
    files: installationFiles(paths),
  };
  // The stamp has one-second resolution: never merge into a saved folder that already exists.
  if (existsSync(join(paths.dataDir, intent.previous))) {
    throw new SwitchError("Tide already started fresh a moment ago. Nothing was changed; wait a few seconds and press Start fresh again.");
  }
  try {
    writeFileAtomic(join(paths.dataDir, INTENT_FILE), JSON.stringify(intent));
    fsyncDir(paths.dataDir);
  } catch {
    try {
      unlinkSync(join(paths.dataDir, `${INTENT_FILE}.tmp`)); // a half-written temp file is not a journal
    } catch {
      /* none, or not a plain file: left alone */
    }
    throw new SwitchError("Tide could not write its notes for starting fresh. Nothing was changed.");
  }
  return { newId: next.deviceId };
}

/** Rename with bounded retries on EBUSY/EPERM: Windows Defender or another reader can hold the file (M8). */
function renameBounded(src: string, dst: string, tries = 10, waitMs = 500): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(src, dst);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === "EBUSY" || code === "EPERM") && i + 1 < tries && startupWait(waitMs)) continue;
      throw new SwitchError(`could not move ${basename(src)}; close other programs that use Tide's folder`, "files");
    }
  }
}

function readIntent(dataDir: string): Intent {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, INTENT_FILE), "utf8"));
  } catch {
    throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  }
  const i = raw as Partial<Intent>;
  const ok =
    typeof raw === "object" && raw !== null && i.v === 1 &&
    typeof i.old_id === "string" && typeof i.new_id === "string" &&
    typeof i.new_seed === "string" && /^[0-9a-f]{64}$/.test(i.new_seed) &&
    typeof i.previous === "string" && /^previous-[0-9-]+$/.test(i.previous) &&
    Array.isArray(i.files) && i.files.every((f) => typeof f === "string");
  if (!ok) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  return i as Intent;
}

/**
 * Roll the journal forward (boot, before the key is loaded). No journal: nothing happens.
 * Throws SwitchError (plain sentence) when the journal does not fit this installation or a file cannot be moved;
 * then NOTHING further is moved and the journal stays.
 */
export function rollForward(paths: SwitchPaths): boolean {
  const { dataDir } = paths;
  // a. orphan temp journal (a crash while writing it: the switch never started)
  try {
    unlinkSync(join(dataDir, `${INTENT_FILE}.tmp`));
  } catch {
    /* none */
  }
  if (!existsSync(join(dataDir, INTENT_FILE))) return false;
  const intent = readIntent(dataDir);
  // The list of files must be exactly this installation's own (a journal from another layout is not ours).
  const mine = installationFiles(paths);
  if (intent.files.length !== mine.length || intent.files.some((f, i) => f !== mine[i])) {
    throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  }
  const seed = Buffer.from(intent.new_seed, "hex");
  if (identityFromPrivateKey(new Uint8Array(seed)).deviceId !== intent.new_id) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  const keyPath = join(dataDir, KEY_FILE_NAME);
  if (existsSync(keyPath)) {
    let keyId: string;
    try {
      keyId = identityFromPrivateKey(new Uint8Array(readFileSync(keyPath))).deviceId;
    } catch {
      throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
    }
    if (keyId !== intent.old_id && keyId !== intent.new_id) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  }
  // b. move the listed files into the saved folder (skip what already moved)
  const prev = join(dataDir, intent.previous);
  mkdirSync(prev, { recursive: true });
  const keyBefore = existsSync(keyPath);
  for (const f of intent.files) {
    if (!existsSync(f)) continue;
    // A key that already IS the new key (crash after c) must not be moved away again.
    if (f === keyPath && keyBefore) {
      const id = identityFromPrivateKey(new Uint8Array(readFileSync(f))).deviceId;
      if (id === intent.new_id) continue;
    }
    renameBounded(f, join(prev, basename(f)));
  }
  fsyncDir(dataDir);
  fsyncDir(prev);
  // c. the new key: temp, fsync, rename, fsync dir
  if (!existsSync(keyPath)) {
    writeFileAtomic(keyPath, seed, 0o600);
    fsyncDir(dataDir);
  }
  // d. the marker described the old data
  try {
    unlinkSync(join(dataDir, MARKER_FILE));
  } catch {
    /* none */
  }
  // e. the journal goes LAST
  unlinkSync(join(dataDir, INTENT_FILE));
  fsyncDir(dataDir);
  return true;
}
