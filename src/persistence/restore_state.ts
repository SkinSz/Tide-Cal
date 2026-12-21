// A2 (design r3 2.4, 2.7): the local restore-warning state of one installation.
//
// Files in the data folder (never in the database: a database restore would rewind a database flag):
//   restore_warning.json  the warning marker. Present = sync paused and editing off. Cleared ONLY by Start fresh.
//   sent_mark             plain decimal text: the highest own change number ever written here (high-water mark).
//                         Unreadable, empty, truncated or non-numeric counts as ABSENT (0): never a warning, never
//                         a lock-out.
// Pure Node file code, no database access: the callers pass numbers in.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MARKER_FILE = "restore_warning.json";
export const SENT_MARK_FILE = "sent_mark";

/** The one sentence shown wherever editing is refused (design 1.2, n8). Also the error text of the backend guard. */
export const EDITING_OFF_TEXT = "Editing is off until you Start fresh.";
/** Plain reason when Sync now is pressed on a paused device. */
export const SYNC_PAUSED_TEXT = "Syncing is paused on this device until you Start fresh.";

export interface RestoreMarker {
  /** The device that reported it; null for the start-up variant (no reporting device). */
  peerId: string | null;
  peerClaim: number;
  ownMax: number;
  source: "session" | "startup";
  at: number;
}

export interface IdentityMismatch {
  /** The identity the database belongs to. */
  database_device_id: string;
  /** The identity of the key that was found. */
  key_device_id: string;
}

/** Write `data` to `path` through a temp file: write, fsync, rename. */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = `${path}.tmp`;
  try { unlinkSync(tmp); } catch { /* none, or not removable: openSync below reports what matters */ } // a leftover temp file would keep its old (maybe wider) mode: openSync(mode) only applies to new files
  const fd = openSync(tmp, "w", mode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** fsync a directory so a rename inside it is durable. A no-op on Windows (it fails there, M8). */
export function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* best effort */
  }
}

/** Parse the high-water file: only plain non-negative decimal text counts; everything else is absent (0). */
export function parseSentMark(text: string): number {
  const t = text.trim();
  if (!/^\d{1,15}$/.test(t)) return 0;
  return Number(t);
}

export class RestoreState {
  private marker: RestoreMarker | null;
  /** Set when the identity record does not match the key and trusted peers exist (design 2.7 a). */
  mismatch: IdentityMismatch | null = null;
  /** True for this run when the identity record was re-bound because the key file had gone (zero trusted peers). */
  identityRebound = false;
  /** True once Start fresh has been journalled: nothing may start again in this process. */
  switching = false;
  /** An own change was made inside a larger transaction: the high-water file is settled after it ended. */
  highWaterDirty = false;
  /** The highest own change number known outside the database (the allocator never goes below it). */
  highWater = 0;

  constructor(readonly dataDir: string) {
    this.marker = this.readMarkerFile();
  }

  private get markerPath(): string {
    return join(this.dataDir, MARKER_FILE);
  }
  private get sentMarkPath(): string {
    return join(this.dataDir, SENT_MARK_FILE);
  }

  private readMarkerFile(): RestoreMarker | null {
    if (!existsSync(this.markerPath)) return null;
    try {
      const m = JSON.parse(readFileSync(this.markerPath, "utf8")) as Partial<RestoreMarker>;
      return {
        peerId: typeof m.peerId === "string" ? m.peerId : null,
        peerClaim: typeof m.peerClaim === "number" ? m.peerClaim : 0,
        ownMax: typeof m.ownMax === "number" ? m.ownMax : 0,
        source: m.source === "session" ? "session" : "startup",
        at: typeof m.at === "number" ? m.at : 0,
      };
    } catch {
      // A marker that exists but cannot be read still pauses the device: safest, and only Start fresh clears it.
      return { peerId: null, peerClaim: 0, ownMax: 0, source: "startup", at: 0 };
    }
  }

  warning(): RestoreMarker | null {
    return this.marker;
  }

  /** Sync paused, editing off: a restore warning, an identity mismatch, or a switch in progress. */
  paused(): boolean {
    return this.marker !== null || this.mismatch !== null || this.switching;
  }

  /** Record a warning. The first one wins: a second witness leaves ONE warning (test 23). */
  raise(m: RestoreMarker): boolean {
    if (this.marker !== null) return false;
    writeFileAtomic(this.markerPath, JSON.stringify(m));
    fsyncDir(this.dataDir);
    this.marker = m;
    return true;
  }

  readSentMark(): number {
    try {
      return parseSentMark(readFileSync(this.sentMarkPath, "utf8"));
    } catch {
      return 0;
    }
  }

  sentMarkExists(): boolean {
    return existsSync(this.sentMarkPath);
  }

  /** Write the high-water number (temp + rename; the fsync happens at start and shutdown, see flushSentMark). */
  writeSentMark(n: number): void {
    const tmp = `${this.sentMarkPath}.tmp`;
    writeFileSync(tmp, String(n), { mode: 0o600 });
    renameSync(tmp, this.sentMarkPath);
  }

  /**
   * Settle the high-water file after a request ended: when an own change was made inside a larger transaction
   * (conflict resolve, undo ...), read the COMMITTED highest own number back from the database (a rolled-back
   * number never counts) and advance the file. Nothing to do when no such change happened.
   */
  settleHighWater(db: { inTransaction: boolean; prepare(sql: string): { get(...a: unknown[]): unknown } }, selfId: string): void {
    if (!this.highWaterDirty || db.inTransaction) return;
    this.highWaterDirty = false;
    const own = (db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?").get(selfId) as { m: number }).m;
    if (own > this.highWater) {
      this.highWater = own;
      try {
        this.writeSentMark(own);
      } catch {
        /* a safeguard file; never fails the request */
      }
    }
  }

  /** fsync the high-water file (start and shutdown). */
  flushSentMark(): void {
    try {
      const fd = openSync(this.sentMarkPath, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      /* absent or unreadable: nothing to flush */
    }
  }

  /** Remove the marker (Start fresh only, called by the identity-switch roll-forward through the file system). */
  static removeMarkerFile(dataDir: string): void {
    try {
      unlinkSync(join(dataDir, MARKER_FILE));
    } catch {
      /* already gone */
    }
  }
}

/** A start-up write that could not be made even after the bounded retries (a plain sentence; see main()). */
export class StartupFilesError extends Error {
  constructor(readonly file: string) {
    super(`could not write ${file}; close other programs that use Tide's folder`);
    this.name = "StartupFilesError";
  }
}

/**
 * TD-133: ONE waiting budget for all locked files of a start, below the supervisor's 30 s freeze limit. Without it several
 * held files add up, the supervisor stops the service as frozen, and the user never sees the text about locked files.
 */
let startupWaitLeftMs = 20_000;

/** Wait before the next try; false when this start has waited long enough in total. */
export function startupWait(ms: number): boolean {
  if (ms > startupWaitLeftMs) return false;
  startupWaitLeftMs -= ms;
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  return true;
}

/**
 * Run a start-up file write with bounded retries on EPERM/EBUSY (Windows Defender or an indexer can hold a file
 * for a moment, M8). Any other error, or still failing after `tries`, is a loud StartupFilesError: the service exits
 * with its own code and is NOT restarted in a loop. Only for start-up: the per-commit path never blocks.
 */
export function retryStartupWrite<T>(file: string, fn: () => T, tries = 10, waitMs = 500): T {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === "EBUSY" || code === "EPERM") && i + 1 < tries && startupWait(waitMs)) continue;
      throw new StartupFilesError(file);
    }
  }
}
