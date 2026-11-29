// A2 (design r3 1.1-1.4, 2.6): the restore warning banner, the explanation, the "Start fresh" panel.
//
// All user-visible words of this feature live in this one module (test-visible). Every string reaches the page
// through textContent only; the device label inside it is untrusted text (DC-28 §4.8).
import { EDITING_OFF_LINE, setEditingOff } from "./editing_state.ts";

export { EDITING_OFF_LINE };

/** What device_info reports (design 2.6). */
export interface RestoreView {
  restore_warning: { peerLabel: string | null; peerId: string | null; source: "session" | "startup" } | null;
  identity_mismatch: { text: string } | null;
  identity_rebound?: boolean;
  editing_off?: boolean;
}

// --- words --------------------------------------------------------------------------------------------------
const LOOKS_RESTORED = "This device looks like it was restored from an older copy, or it lost its most recent changes.";
const OWN_RECORDS_FEWER = "This device's own records show fewer changes than it wrote before.";
const DIVERGE = "If syncing went on, your devices could end up showing different calendars without telling you.";
const PAUSED = "Syncing is paused on this device. Your calendar is still here, but editing is off until you Start fresh.";
const MISMATCH_PAUSED = "Syncing is off on this device. Your calendar is still here, but editing is off until you Start fresh.";
export const REBOUND_NOTICE =
  "Tide's identity file was missing. A new identity was created and your calendar was kept. Pair your devices again.";
export const NO_PEER_LINE = "Pair another device first. Start fresh gets your calendar back from your other devices.";
export const BTN_START_FRESH = "Start fresh...";
export const BTN_WHAT_MEANS = "What does this mean?";
export const RESTARTING_LINE = "Restarting with a new identity...";

export const EXPLANATION: readonly string[] = [
  "Tide counts the changes each device has made. Your other devices say this device made more changes than it can find now. That happens when the computer or Tide's folder was restored from a backup or a disk copy, or when this device lost its latest changes.",
  "Going on as if nothing happened would reuse numbers your other devices already used for different changes.",
  'Start fresh gives this device a new identity and an empty calendar, then gets everything back from your other devices. Your current data is kept in a folder named "previous-<date>-<time>" next to Tide\'s data. Tide never deletes it.',
  "Changes made on this device after the restore were never sent to your other devices. They stay only in that saved folder and will not come back into your calendar after Start fresh.",
];

export const CONFIRM_TITLE = "Start fresh on this device?";
export const CONFIRM_ITEMS: readonly string[] = [
  "This device gets a new identity and an empty calendar.",
  'Your current calendar is kept as a saved copy in the folder "previous-<date>-<time>" inside Tide\'s data folder. Tide never deletes it.',
  "Tide restarts. Then pair this device with your other devices again. They send everything back.",
  "Changes that never reached another device will NOT come back. They stay only in the saved copy.",
  "Nicknames you gave your devices, conflict decisions and reminder history on this device are not carried over. Your settings and this device's name are kept.",
];
export const CONFIRM_CHECKBOX = "I understand this device will be paired again as a new device.";
export const BTN_CANCEL = "Cancel";

/** The request the confirmed button sends (one place, so the test sees the real call). */
export function startFreshRequest(syncOp: (op: string, args: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  return syncOp("start_fresh", { confirmed: true }).then(() => undefined);
}

/** The lines of the banner (the same text is shown in the Devices & sync block). null = nothing to show. */
export function warningLines(view: RestoreView | null): string[] | null {
  if (view === null) return null;
  const w = view.restore_warning;
  if (w !== null) {
    const second =
      w.peerLabel === null
        ? OWN_RECORDS_FEWER
        : `${w.peerLabel} remembers changes made on this device that this device no longer has.`;
    return [LOOKS_RESTORED, second, DIVERGE, PAUSED];
  }
  if (view.identity_mismatch !== null) return [view.identity_mismatch.text, MISMATCH_PAUSED];
  return null;
}

/** Start fresh: enabled with at least one paired device, or in the identity-mismatch state (m5). */
export function startFreshAvailability(pairedCount: number, view: RestoreView | null): { enabled: boolean; note: string | null } {
  if (pairedCount > 0 || view?.identity_mismatch != null) return { enabled: true, note: null };
  return { enabled: false, note: NO_PEER_LINE };
}

/** The confirmation bullets; in the identity-mismatch state one more says the calendar stays in the saved copy. */
export function confirmItems(view: RestoreView | null): string[] {
  const items = [...CONFIRM_ITEMS];
  if (view?.identity_mismatch != null) {
    items.splice(1, 0, "The calendar on this device stays in the saved copy; nothing is deleted.");
  }
  return items;
}

// --- DOM ----------------------------------------------------------------------------------------------------
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls !== undefined) e.className = cls;
  return e;
}

function explanationBlock(): HTMLElement {
  const box = el("div", undefined, "restore-explanation");
  box.hidden = true;
  for (const p of EXPLANATION) box.appendChild(el("p", p));
  return box;
}

/** The banner across the top of the calendar window. */
export function renderBanner(host: HTMLElement, view: RestoreView | null, hooks: { openStartFresh: () => void }): void {
  host.textContent = "";
  const lines = warningLines(view);
  host.hidden = lines === null;
  if (lines === null) return;
  for (const l of lines) host.appendChild(el("p", l));
  const explanation = explanationBlock();
  const row = el("div", undefined, "restore-actions");
  const start = el("button", BTN_START_FRESH);
  start.type = "button";
  start.addEventListener("click", () => hooks.openStartFresh());
  const what = el("button", BTN_WHAT_MEANS);
  what.type = "button";
  what.addEventListener("click", () => {
    explanation.hidden = !explanation.hidden;
  });
  row.append(start, what);
  host.append(row, explanation);
}

/**
 * The "This device" part of Devices & sync: the same warning text, the Start fresh button (disabled with its reason
 * while nothing is paired) and the inline confirmation panel (Cancel is the default; the button needs the tick).
 */
export function renderStartFreshBlock(
  host: HTMLElement,
  view: RestoreView | null,
  pairedCount: number,
  hooks: { startFresh: () => Promise<void> },
): void {
  host.textContent = "";
  const lines = warningLines(view);
  if (lines !== null) {
    const warn = el("div", undefined, "restore-warning-block");
    for (const l of lines) warn.appendChild(el("p", l));
    const what = el("button", BTN_WHAT_MEANS);
    what.type = "button";
    const explanation = explanationBlock();
    what.addEventListener("click", () => {
      explanation.hidden = !explanation.hidden;
    });
    warn.append(what, explanation);
    host.appendChild(warn);
  }
  if (view?.identity_rebound === true) host.appendChild(el("p", REBOUND_NOTICE, "muted"));

  const avail = startFreshAvailability(pairedCount, view);
  const open = el("button", BTN_START_FRESH);
  open.type = "button";
  open.disabled = !avail.enabled;
  host.appendChild(open);
  if (avail.note !== null) host.appendChild(el("p", avail.note, "muted"));

  const panel = el("div", undefined, "start-fresh-panel");
  panel.hidden = true;
  panel.appendChild(el("p", CONFIRM_TITLE, "start-fresh-title"));
  const ul = el("ul");
  for (const i of confirmItems(view)) ul.appendChild(el("li", i));
  panel.appendChild(ul);
  const label = el("label");
  const box = el("input");
  box.type = "checkbox";
  label.append(box, el("span", ` ${CONFIRM_CHECKBOX}`));
  panel.appendChild(label);
  const cancel = el("button", BTN_CANCEL);
  cancel.type = "button";
  const go = el("button", "Start fresh");
  go.type = "button";
  go.disabled = true; // until the box is ticked
  box.addEventListener("change", () => {
    go.disabled = !box.checked;
  });
  cancel.addEventListener("click", () => {
    panel.hidden = true;
    box.checked = false;
    go.disabled = true;
  });
  const status = el("p", undefined, "muted");
  go.addEventListener("click", () => {
    if (!box.checked) return;
    go.disabled = true;
    cancel.disabled = true;
    status.textContent = RESTARTING_LINE;
    hooks.startFresh().catch((err: unknown) => {
      // The refusal is a plain sentence from the backend; shown as it is. The panel stays open for another try.
      status.textContent = err instanceof Error ? err.message : String(err);
      cancel.disabled = false;
      go.disabled = !box.checked;
    });
  });
  panel.append(cancel, go, status);
  host.appendChild(panel);
  open.addEventListener("click", () => {
    if (!open.disabled) panel.hidden = false;
  });
}

/** Apply a device_info answer to the window: editing controls and the banner. */
export function applyRestoreView(view: RestoreView | null, banner: HTMLElement | null, hooks: { openStartFresh: () => void }): void {
  const off = view !== null && (view.editing_off === true || view.restore_warning !== null || view.identity_mismatch !== null);
  setEditingOff(off);
  if (banner !== null) renderBanner(banner, view, hooks);
}

/**
 * Wire the main window: read the state at start and whenever the shell says it may have changed (the backend sends
 * a notice when it raises the warning; a restart of the service re-reads it).
 */
export function initRestoreWarning(deps: {
  fetchInfo: () => Promise<RestoreView>;
  openStartFresh: () => void;
}): () => Promise<void> {
  const banner = document.getElementById("restore-banner");
  const refresh = async (): Promise<void> => {
    try {
      applyRestoreView(await deps.fetchInfo(), banner, deps);
    } catch (err) {
      console.warn("[tide] restore state unavailable:", err);
    }
  };
  void refresh();
  if ("__TAURI_INTERNALS__" in globalThis) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        void listen("tide://restore-warning", () => void refresh());
        void listen("tide://service-restarted", () => void refresh());
      })
      .catch((err) => console.warn("[tide] restore warning listen unavailable:", err));
  }
  return refresh;
}
