// Android back button (DC-29 4.19): one function decides what a "back" does. Escape
// on the drawer reaches the same close function (menu.ts closeDrawer); an open dialog
// handles its own Escape. It answers true when it closed something, false when nothing
// was open: the shell then leaves the app. Slice 6a knows the dialogs of the
// desktop UI and the drawer; the later screens add their own rows here.
import { closeDrawer, isDrawerOpen } from "./menu.ts";
import { closeMonthMenu } from "./month_menu.ts";

/**
 * The topmost open dialog. The small questions (a file from another app, the import result, the scope question) sit
 * over everything; otherwise the last one open in page order: Paired devices comes after Devices & sync, so Back
 * from Paired devices lands on Devices & sync (DC-29 4.19).
 */
function topDialog(): HTMLDialogElement | null {
  const open = Array.from(document.querySelectorAll("dialog[open]")) as HTMLDialogElement[];
  for (const id of ["share-dialog", "result-dialog", "scope-dialog"]) {
    const hit = open.find((d) => d.id === id);
    if (hit) return hit;
  }
  return open[open.length - 1] ?? null;
}

/** A dialog closes the way the system back closes it: its own cancel handling decides (scope question = Cancel, editor = discard question). */
export function closeLikeBack(dlg: HTMLDialogElement): void {
  const ok = dlg.dispatchEvent(new Event("cancel", { cancelable: true }));
  if (ok && dlg.open) dlg.close();
}

export function handleBack(): boolean {
  // The editor's time list is the topmost thing while it is open (DC-29 4.10b).
  const timeMenu = document.getElementById("time-menu");
  if (timeMenu) {
    timeMenu.remove();
    return true;
  }
  if (closeMonthMenu(true)) return true;
  const dlg = topDialog();
  if (dlg) {
    closeLikeBack(dlg);
    return true;
  }
  if (isDrawerOpen()) {
    closeDrawer();
    return true;
  }
  return false;
}

export function initBack(): void {
  // The shell asks the page and needs the answer, so Kotlin calls this function directly and reads the result.
  (window as unknown as { __tideBack?: () => boolean }).__tideBack = handleBack;
  if ("__TAURI_INTERNALS__" in globalThis) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        void listen("tide://android-resume", () => document.dispatchEvent(new Event("tide:data-changed")));
      })
      .catch((err) => console.warn("[tide] android events unavailable:", err));
  }
}
