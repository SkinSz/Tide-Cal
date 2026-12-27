// Tide DC-27 v4 (owner 2026-12-10): unpairing cuts only the direct link. This module is the local unpair transaction,
// the "is this device unpaired here" check, and the Removed devices listing, all over peers.status / peers.revoked_at.
// Nothing is signed, stored or sent for other devices.
//
// Logging (DC-27 P9 / §4.12): one info line per event, short ids only. Never
// logged: keys, signatures, display names, addresses.
import { deviceNameViews } from "../domain/device_names.ts";
import type { Database } from "better-sqlite3";

/** DC-05 §7.3 "locally known-revoked": the user unpaired this device id on THIS device. */
export function isKnownRevoked(db: Database, deviceId: string): boolean {
  return db.prepare("SELECT 1 FROM peers WHERE device_id = ? AND status = 'revoked'").get(deviceId) !== undefined;
}

/**
 * DC-27 §4.3: endpoint of an unpaired device is forgotten (this device stops dialing it). Its misbehavior block and
 * tally stay: its changes still arrive through other devices (DC-16 §2.4 as amended).
 */
function clearRevokedPeerState(db: Database, deviceId: string): void {
  db.prepare(
    `UPDATE peers SET last_endpoint_host = NULL, last_endpoint_port = NULL,
            last_endpoint_seen = NULL
     WHERE device_id = ?`,
  ).run(deviceId);
}

export class UnpairError extends Error {
  constructor(
    readonly code: "ERR_CONFIRM" | "ERR_NOT_PAIRED",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "UnpairError";
  }
}

export type UnpairOutcome = { already: boolean };

/**
 * DC-27 §4.3: flip the peer to revoked, stamp revoked_at and forget its endpoint in ONE transaction (DC-07 T5). The
 * status check runs inside the transaction, so a second concurrent call sees 'revoked' and returns {already: true}.
 */
export function unpairLocal(
  db: Database,
  opts: {
    deviceId: string;
    selfDeviceId: string;
    /** Same clock as change records (EventCore HLC, DC-27 V3); ms. */
    hlcNow: () => number;
    /** Test-only fault injection: runs as the last step inside the transaction. */
    beforeCommit?: () => void;
  },
): UnpairOutcome {
  if (opts.deviceId === opts.selfDeviceId) {
    throw new UnpairError("ERR_NOT_PAIRED", "this device cannot unpair itself");
  }
  return db.transaction((): UnpairOutcome => {
    const row = db.prepare("SELECT status FROM peers WHERE device_id = ?").get(opts.deviceId) as
      | { status: string }
      | undefined;
    if (row === undefined) throw new UnpairError("ERR_NOT_PAIRED", "device is not paired");
    if (row.status === "revoked") return { already: true };
    db.prepare("UPDATE peers SET status = 'revoked', revoked_at = ? WHERE device_id = ?").run(
      opts.hlcNow(),
      opts.deviceId,
    );
    clearRevokedPeerState(db, opts.deviceId);
    opts.beforeCommit?.();
    return { already: false };
  })();
}

// ---------------------------------------------------------------------------
// DC-27 §4.11 / P8: Removed devices listing
// ---------------------------------------------------------------------------

export interface RemovedDevice {
  device_id: string;
  label: string;
  /** ms; 0 = unknown (the date is then not shown). */
  removed_at: number;
}

/** Each revoked peer once, with its label (DC-28 §4.7/§4.10) and the time it was unpaired here. */
export function listRemovedDevices(db: Database, selfDeviceId: string): RemovedDevice[] {
  const revoked = db
    .prepare(
      "SELECT device_id, display_name, announced_name, revoked_at FROM peers WHERE status = 'revoked' ORDER BY device_id",
    )
    .all() as Array<{ device_id: string; display_name: string; announced_name: string | null; revoked_at: number | null }>;
  const labels = deviceNameViews(revoked, selfDeviceId);
  return revoked.map((p, i) => ({
    device_id: p.device_id,
    label: labels[i]!.label,
    removed_at: p.revoked_at ?? 0,
  }));
}
