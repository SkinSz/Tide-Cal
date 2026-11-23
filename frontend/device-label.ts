// Shared device-label resolution for sync surfaces (Sync-Errors cards,
// Paired Devices, Devices & sync). Pure and DOM-free so it is unit-testable
// and usable from any module without pulling in the Tauri IPC layer.
//
// DC-28 §4.7 (one label rule, every surface). The sidecar computes each
// paired device's `label` (nickname > announced name > "Device <short id>",
// duplicates disambiguated per list); this module only picks it up:
//   1. "This device" when the id is OUR own device id (P11, the
//      owner-approved precedence)
//   2. the sidecar label of a paired device
//   3. "Device <short id>" — a complete token, never a "..." truncation
//      (TD-032 / P10)
import { SELF_LABEL, shortId } from "../src/domain/device_names.ts";

export { shortId };

/** One paired peer as device_info / list_paired_devices return it (§4.9). */
export interface PairedDeviceEntry {
  device_id: string;
  label: string;
  short_id?: string;
  nickname?: string | null;
  announced_name?: string | null;
}

/** "Device <short id>" fallback for a device with no usable label. */
export function fallbackDeviceLabel(deviceId: string): string {
  return `Device ${shortId(deviceId)}`;
}

/**
 * Resolve a display label for a device id. `paired` is the paired-peers list
 * (from device_info / list_paired_devices); `selfId` is our own device id.
 * Both are optional — resolution degrades to "Device <short id>".
 */
export function resolveDeviceLabel(
  deviceId: string,
  paired?: PairedDeviceEntry[] | null,
  selfId?: string | null,
): string {
  if (selfId && deviceId === selfId) return SELF_LABEL;
  const hit = paired?.find((p) => p.device_id === deviceId);
  if (hit && typeof hit.label === "string" && hit.label.length > 0) return hit.label;
  return fallbackDeviceLabel(deviceId);
}

/**
 * Plain-language name of a DC-16 misbehavior level, for user-facing lines.
 * The level number stays visible in brackets (DC-16 §4.1 requires the
 * ladder level to be shown); the wording says what it means for the user.
 * Level 0 is healthy and is never shown (§4.1: "Level 0 adds nothing").
 */
export function ladderPlain(level: number): string {
  switch (level) {
    case 1:
      return "Sent changes that couldn't be used (level 1)";
    case 2:
      return "Changes from this device paused for a while (level 2)";
    case 3:
      return "Changes from this device stopped until Tide restarts (level 3)";
    default:
      return "";
  }
}

/**
 * The UI language for dates in our own sentences: the document language
 * (en-GB, set by theme.ts), so a German OS does not mix German dates into
 * English text. Outside a page (tests) the runtime default applies.
 */
export function uiLocale(): string | undefined {
  return typeof document !== "undefined" && document.documentElement?.lang
    ? document.documentElement.lang
    : undefined;
}

/** Local, readable date and time for user-facing lines (no ISO strings). */
export function localDateTime(ms: number): string {
  return new Date(ms).toLocaleString(uiLocale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
