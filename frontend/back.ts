// Android back button (DC-29 4.19): one function decides what a "back" does. Escape
// on the drawer reaches the same close function (menu.ts closeDrawer); an open dialog
// handles its own Escape. It answers true when it closed something, false when nothing
// was open: the shell then leaves the app. Slice 6a knows the dialogs of the
// desktop UI and the drawer; the later screens add their own rows here.
import { closeDrawer, isDrawerOpen } from "./menu.ts";

/** The topmost open dialog: the scope question sits over the editor, otherwise the last one open. */
function topDialog(): HTMLDialogElement | null {
  const open = Array.from(document.querySelectorAll("dialog[open]")) as HTMLDialogElement[];
  return open.find((d) => d.id === "scope-dialog") ?? open[open.length - 1] ?? null;
}

export function handleBack(): boolean {
  const dlg = topDialog();
  if (dlg) {
    // The dialog's own cancel handling decides (the scope question means "Cancel"); close it if nothing objects.
    const ok = dlg.dispatchEvent(new Event("cancel", { cancelable: true }));
    if (ok && dlg.open) dlg.close();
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
