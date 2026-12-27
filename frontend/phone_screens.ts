// Phone screens (DC-29 3 "screen", 4.13, 4.14, 4.15c, 4.17, 4.19, 4.21c): Conflicts, Devices & sync, Paired devices,
// Sync errors and Options keep their desktop dialogs and ids. On a phone each gets an app bar with a Back button, the
// page behind it goes inert, focus moves to the title on open and returns to the opener on close. Conflicts switches
// between its list and its detail by one attribute. Nothing here changes data; the buttons are the desktop buttons.
import { closeLikeBack } from "./back.ts";
import { BOTTOM_IDS, SCREEN_IDS, refreshInert } from "./phone_sheets.ts";
import { isPhone, PHONE_MQ } from "./phone.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);
const dlgOf = (id: string): HTMLDialogElement | null => $(id) as HTMLDialogElement | null;

/** Dialog id -> its title element (the h2 moves into the app bar). */
const TITLES: Record<string, string> = {
  "conflict-dialog": "conflict-title",
  "devices-dialog": "devices-title",
  "sync-errors-dialog": "sync-errors-title",
  "paired-devices-dialog": "paired-devices-title",
  "options-dialog": "options-title",
  "scan-dialog": "scan-title",
};

function setBar(dlgId: string, on: boolean): void {
  const dlg = dlgOf(dlgId);
  const body = dlg?.querySelector(".dlg-body") as HTMLElement | null;
  const title = $(TITLES[dlgId]!);
  if (!dlg || !body || !title) return;
  const barId = `${dlgId}-bar`;
  if (on) {
    if ($(barId)) return;
    const bar = document.createElement("div");
    bar.id = barId;
    bar.className = "sheet-bar";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "screen-back";
    back.setAttribute("aria-label", "Back");
    back.textContent = "←";
    back.addEventListener("click", () => closeLikeBack(dlg));
    bar.append(back, title);
    dlg.insertBefore(bar, body);
    title.setAttribute("tabindex", "-1"); // focus lands here on open (4.21c)
    dlg.setAttribute("aria-labelledby", TITLES[dlgId]!);
  } else {
    body.insertBefore(title, body.firstChild);
    $(barId)?.remove();
    title.removeAttribute("tabindex");
    dlg.removeAttribute("aria-labelledby");
  }
}

/** The phone-only parts of the pairing area (DC-29 4.14c): Paste from clipboard. */
function setPairingWords(on: boolean): void {
  const paste = $("btn-pairing-paste");
  if (paste) paste.hidden = !on;
  const status = $("devices-status");
  if (status) status.hidden = !on;
}


function applyChrome(on: boolean): void {
  for (const id of SCREEN_IDS) setBar(id, on);
  setPairingWords(on);
  if (!on) refreshInert();
}

/** Back out of the detail of one conflict: the list is the screen below it (4.13d). Nothing is resolved by leaving. */
function wireConflictsBack(): void {
  const dlg = dlgOf("conflict-dialog");
  dlg?.addEventListener("cancel", (e) => {
    if (!isPhone() || dlg.dataset.pane !== "detail") return;
    e.preventDefault();
    dlg.dataset.pane = "list";
    const title = $("conflict-title");
    if (title) title.textContent = "Conflicts"; // the app bar names the pane (4.13a), as conflicts.ts setPane does
    ($("conflict-dialog-bar")?.querySelector(".screen-back") as HTMLElement | null)?.focus?.();
  });
}

/** Opening and closing a screen or sheet: the page behind goes inert, focus moves in, and comes back to the opener. */
function track(id: string): void {
  const dlg = dlgOf(id);
  if (!dlg) return;
  const original = dlg.showModal.bind(dlg);
  let opener: HTMLElement | null = null;
  dlg.showModal = (): void => {
    opener = document.activeElement as HTMLElement | null;
    original();
    if (!isPhone()) return;
    refreshInert();
    const t = $(TITLES[id] ?? `${id.replace("-dialog", "")}-title`);
    t?.focus?.({ preventScroll: true });
  };
  dlg.addEventListener("close", () => {
    refreshInert(); // before the focus call: an inert page cannot take focus
    if (!isPhone()) return;
    const back = opener;
    opener = null;
    // A drawer entry is hidden by now, so the calendar title takes the focus then, as it does when the opener is gone.
    const live = back && document.documentElement.contains(back) && !back.closest?.("#menu-drawer") ? back : $("cal-label");
    (live as HTMLElement | null)?.focus?.({ preventScroll: true });
  });
}

export function initScreens(): void {
  for (const id of [...SCREEN_IDS, ...BOTTOM_IDS.filter((b) => b === "result-dialog" || b === "share-dialog")]) track(id);
  wireConflictsBack();

  // Options is a screen on a phone; "Close" is the desktop footer and stays hidden there.
  $("options-close")?.addEventListener("click", () => dlgOf("options-dialog")?.close());
  if (isPhone()) applyChrome(true);
  if (typeof matchMedia === "function") matchMedia(PHONE_MQ).addEventListener?.("change", () => applyChrome(isPhone()));
}
