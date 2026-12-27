// TD-058 / DC-05 B.1b: the line shown in Paired Devices for a device that
// closed our last TWO dialed sessions in a row right after the secure
// handshake ("doesnt_accept" from the backend). Offline or unreachable
// devices, interrupted sessions and good sessions end the streak.
// Self-contained on purpose (no dependency on sync_lines.ts).
import type { LastSyncRow } from "./sync_lines.ts";

export const ONE_SIDED_LINE =
  "This device doesn't accept the connection. Try syncing again; if it keeps happening, pair again or unpair.";

/** The device's status line: the refusal text wins over an older sync outcome. */
export function deviceStatusLine(
  refusedUs: boolean,
  last: LastSyncRow | null | undefined,
  syncLine: (l: LastSyncRow | null | undefined) => string,
): string {
  return refusedUs ? ONE_SIDED_LINE : syncLine(last);
}
