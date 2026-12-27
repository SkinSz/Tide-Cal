// Toolbar sync status (owner decision 2026-11-23, D3A): one quiet, read-only
// line that answers "are my devices in sync?" without opening a dialog.
// Clicking it opens Paired devices (or Devices & sync when nothing is paired
// yet). Sync now stays in the tray (owner decision 2026-08-31).
//
// Honesty rule (PRODUCT.md, completion rule A2): "Synced" only when EVERY
// paired device's last sync was complete in both directions. Anything less
// says so; no borrowed success from another device or an older sync.
import { countUnresolvedConflicts } from "./conflicts.ts";
import { fallbackDeviceLabel, uiLocale } from "./device-label.ts";
import { formatTimeLabel, getTimeFormat } from "./theme.ts";
import { fetchPairedDevices, type PairedDeviceRow } from "./paired_devices.ts";
import { fetchQuarantineStats, refreshSyncErrorsBadge } from "./sync_errors.ts";
import { syncLine } from "./sync_lines.ts";

export type SyncStatusTone = "ok" | "neutral" | "attention";

export interface SyncStatusView {
  text: string;
  /** One line per paired device, for the tooltip. */
  detail: string;
  tone: SyncStatusTone;
  /** true when nothing is paired: the click leads to pairing instead. */
  unpaired: boolean;
  /** Where a click goes when open items exist (else Paired devices). */
  opens?: "conflicts" | "sync-errors";
}

/** Open items the user must act on (owner 1a, 2026-11-23). null = unknown. */
export interface OpenItems {
  conflicts: number | null;
  syncErrors: number | null;
}

/** "14:05" today; "22 Nov 14:05" on another day (review r1 m1). */
const clock = (ms: number, now: Date = new Date()): string => {
  const d = new Date(ms);
  // Review r2 N2: honour the 12h/24h choice like the rest of the app.
  const hm = formatTimeLabel(
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
    getTimeFormat(),
  );
  const today =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (today) return hm;
  const day = d.toLocaleDateString(uiLocale(), { day: "numeric", month: "short" });
  return `${day} ${hm}`;
};

/** Pure shaping of the status line from list_paired_devices rows. */
export function summarizeSync(
  rows: PairedDeviceRow[],
  open: OpenItems = { conflicts: null, syncErrors: null },
): SyncStatusView {
  // Open conflicts / sync errors come first: they need the user, and the
  // toolbar buttons for them are hidden while their count is zero.
  const c = open.conflicts ?? 0;
  const e = open.syncErrors ?? 0;
  if (c > 0 || e > 0) {
    const parts: string[] = [];
    if (c > 0) parts.push(`${c} conflict${c === 1 ? "" : "s"} to resolve`);
    if (e > 0) parts.push(`${e} sync error${e === 1 ? "" : "s"}`);
    const base = summarizeSync(rows);
    return {
      text: parts.join(" · "),
      detail: base.detail,
      tone: "attention",
      unpaired: base.unpaired,
      opens: c > 0 ? "conflicts" : "sync-errors",
    };
  }
  if (rows.length === 0) {
    return {
      text: "No devices paired",
      detail: "Pair another device to keep your calendar in sync",
      tone: "neutral",
      unpaired: true,
    };
  }
  const name = (r: PairedDeviceRow): string =>
    r.label && r.label.length > 0 ? r.label : fallbackDeviceLabel(r.device_id);
  const detail = rows.map((r) => `${name(r)}: ${syncLine(r.last_sync)}`).join("\n");

  if (rows.some((r) => r.hard_block !== null || r.level > 0)) {
    return { text: "Sync needs attention", detail, tone: "attention", unpaired: false };
  }
  const synced = rows.filter((r) => r.last_sync != null);
  if (synced.length === 0) {
    return { text: "Not synced yet", detail, tone: "neutral", unpaired: false };
  }
  const latest = Math.max(...synced.map((r) => r.last_sync!.at_ms));
  const complete = (r: PairedDeviceRow): boolean =>
    r.last_sync != null && r.last_sync.pull.state === "complete" && r.last_sync.peer === "complete";
  if (synced.some((r) => !complete(r))) {
    return { text: `Last sync incomplete · ${clock(latest)}`, detail, tone: "attention", unpaired: false };
  }
  if (synced.length < rows.length) {
    return {
      text: `Synced with ${synced.length} of ${rows.length} devices · ${clock(latest)}`,
      detail,
      tone: "neutral",
      unpaired: false,
    };
  }
  const all = rows.length === 1 ? name(rows[0]!) : `${rows.length} devices`;
  return { text: `Synced with ${all} · ${clock(latest)}`, detail, tone: "ok", unpaired: false };
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let clickTarget = "btn-paired-devices";

export async function refreshSyncStatus(): Promise<void> {
  const btn = document.getElementById("sync-status");
  if (!btn) return;
  try {
    const [rows, conflicts, errors] = await Promise.all([
      fetchPairedDevices(),
      countUnresolvedConflicts().catch(() => null),
      fetchQuarantineStats().then((s) => s.active).catch(() => null),
    ]);
    const view = summarizeSync(rows, { conflicts, syncErrors: errors });
    btn.textContent = view.text;
    btn.title = view.detail;
    btn.dataset.tone = view.tone;
    // Phone (DC-29 4.15a): the former tooltip is a visible second line, next to the text in the drawer and in Devices & sync.
    for (const id of ["sync-detail-menu", "sync-detail-devices"]) {
      const line = document.getElementById(id);
      if (line) line.textContent = view.detail;
    }
    const big = document.getElementById("devices-status-text");
    if (big) {
      big.textContent = view.text;
      big.dataset.tone = view.tone;
    }
    clickTarget =
      view.opens === "conflicts"
        ? "btn-conflicts"
        : view.opens === "sync-errors"
          ? "btn-sync-errors"
          : view.unpaired
            ? "btn-devices"
            : "btn-paired-devices";
    btn.hidden = false;
  } catch (err) {
    // Backend not answering (startup race or a real fault): say nothing
    // rather than guess; the Sync errors badge reports a dead backend.
    console.warn("[tide] sync status unavailable:", err);
    btn.hidden = true;
  }
}

/** Coalesce bursts (every calendar redraw announces itself). */
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refreshSyncStatus(), 400);
}

export function initSyncStatus(): void {
  document.getElementById("sync-status")?.addEventListener("click", () => {
    document.getElementById(clickTarget)?.click();
  });
  document.addEventListener("tide:rendered", scheduleRefresh);
  // While a dialog is open the calendar is not redrawn, so a pairing and a sync that brought
  // changes refresh the line here. A sync that brought nothing is seen by the timer below (TD-173).
  document.addEventListener("tide:devices-changed", scheduleRefresh);
  // Review r1 M1: a background session that applied nothing (failed, cut
  // short, partial, or only set changes aside) sends no redraw notice, so a
  // timer keeps the label and the Sync errors badge honest within 30 s.
  setInterval(() => {
    void refreshSyncStatus();
    // Review r2 N3: don't restart the badge's startup retry ladder. While it
    // runs ("…") leave it alone; once it settled on "?" (backend gone) make
    // one direct attempt, so a dead backend stays a steady "?" and a
    // recovered one shows its count again.
    const shown = document.getElementById("sync-errors-count")?.textContent;
    if (shown === "…") return;
    void refreshSyncErrorsBadge(shown === "?" ? Number.MAX_SAFE_INTEGER : 0);
  }, 30_000);
  void import("@tauri-apps/api/event")
    .then(async ({ listen }) => {
      await listen("tide://sync-results", () => scheduleRefresh());
      await listen("tide://data-changed", () => scheduleRefresh());
    })
    .catch((err) => console.warn("[tide] event listen unavailable:", err));
  void refreshSyncStatus();
}
