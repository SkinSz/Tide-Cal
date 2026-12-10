// Completion rule A2 / manual Sync now: one plain line per device describing
// how a sync ended. Pure text shaping (no DOM, no Tauri), shared by the
// paired-devices view and the Devices & Sync log.

export interface PullOutcomeRow {
  state: "complete" | "incomplete" | "failed";
  needed?: number;
  received?: number;
  reason?: string;
  message?: string;
}

/** What the backend remembers about the last session with one device. */
export interface LastSyncRow {
  at_ms: number;
  pull: PullOutcomeRow;
  /** What the other device reported about OUR serving of it (its final ACK). */
  peer: "complete" | "may_not_have_all" | "unknown";
}

/** One element of the shell's per-device manual Sync now result. */
export interface ManualSyncEntry {
  device_id: string;
  name?: string;
  ok: boolean;
  result?: { outcome?: PullOutcomeRow } | unknown;
  error?: string;
}

const count = (n: number | undefined): string => (n ?? 0).toLocaleString("en-US");

/** "2,560 of 3,001 changes, continuing on next sync" / the reason, or "complete". */
function pullText(pull: PullOutcomeRow): string {
  if (pull.state === "complete") return "complete";
  if (pull.reason === "interrupted" || pull.message === undefined) {
    return `${count(pull.received)} of ${count(pull.needed)} changes, continuing on next sync`;
  }
  return pull.message; // held / not servable: the reason, not a progress count (A1)
}

const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The one line of the paired-devices view for a device. */
export function syncLine(last: LastSyncRow | null | undefined): string {
  if (last === null || last === undefined) return "No sync yet";
  if (last.pull.state === "failed") return `Last sync failed: ${last.pull.message ?? "unknown reason"}`;
  const other = last.peer === "may_not_have_all" ? "; the other device may not have received everything" : "";
  return `Last sync ${clock(last.at_ms)}: ${pullText(last.pull)}${other}`;
}

/**
 * True when `text` already names THIS device, so the name is shown once. A plain substring test is wrong:
 * a device called "Tide" or "device" would match the generic words of other sentences ("Update Tide on
 * both devices", "The other device refused ...") and lose its name (TD-120). The backend names a device in
 * a few fixed sentence shapes only; each is matched exactly, with the whole label.
 */
const names = (text: string, name: string): boolean => {
  const device = name.startsWith("Device ") ? `device ${name.slice(7)}` : `device ${name}`;
  return (
    [
      `Could not connect to ${name}.`,
      `No address is known for ${name} yet.`,
      `The connection to ${name} ended before all changes arrived.`,
      `The sync with ${name} was stopped: the device was removed.`,
      `${name} is no longer paired with this device.`, // the shell's own sentence (lib.rs plain_sync_error)
    ].some((shape) => text.includes(shape)) ||
    text === `Waiting on a change from ${device}` || // the whole sentence, so "Anna" never matches "Anna's phone"
    text.startsWith(`${name} couldn't pass on `) ||
    text.startsWith(`${name} produced far more changes `) || // batch B: runaway origin
    text.startsWith(`${name} has sent more data than this device accepts `) // batch B: allowance
  );
};

/** The line shown for one device after a manual Sync now. Each name appears once. */
export function manualSyncLine(deviceName: string, entry: ManualSyncEntry): string {
  if (!entry.ok) {
    const err = entry.error ?? "unknown reason";
    // The shell's own "no address yet" text is already a full sentence about what to do.
    if (err.startsWith("No address known for ")) return err;
    // DC-13 A.6: an outage ends the sync with exactly this sentence, never "sync failed".
    if (err === "Background service not responding") return err;
    return names(err, deviceName) ? `Sync failed: ${err}` : `${deviceName}: sync failed: ${err}`;
  }
  const outcome = (entry.result as { outcome?: PullOutcomeRow } | undefined)?.outcome;
  if (outcome === undefined) return `${deviceName}: the sync did not report a result`;
  if (outcome.state === "complete") return `${deviceName}: sync complete`;
  if (outcome.reason === "interrupted" || outcome.message === undefined) {
    return `${deviceName}: ${count(outcome.received)} of ${count(outcome.needed)} changes synced, continuing on next sync`;
  }
  return names(outcome.message, deviceName) ? outcome.message : `${deviceName}: ${outcome.message}`;
}
