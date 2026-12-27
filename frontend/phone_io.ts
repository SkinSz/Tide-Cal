// Phone feedback for files and sync (DC-29 4.15g, 4.16): the snackbar, the import/export result as a bottom sheet
// instead of the desktop's native message box, and the question that comes first when another app hands Tide a
// calendar file. Everything shown here is set with textContent: file names and report lines are untrusted text.
import { isPhone } from "./phone.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);
const dlgOf = (id: string): HTMLDialogElement | null => $(id) as HTMLDialogElement | null;

/** The notice when the background service keeps stopping. A phone has no restart command: closing the app and opening it again is the same thing (DC-29 8, OI-4). */
export function serviceExhaustedText(phone: boolean): string {
  return phone
    ? "Tide's background service keeps stopping. Close Tide and open it again. Sync and reminders are not working until then."
    : "Tide's background service keeps stopping. Please restart Tide. Sync and reminders are not working until then.";
}

export const SNACKBAR_MS = 4000;
let snackTimer: ReturnType<typeof setTimeout> | undefined;

/** A short line at the bottom (role status, so a screen reader announces it). Gone after `ms`. */
export function showSnackbar(text: string, ms: number = SNACKBAR_MS): void {
  const bar = $("snackbar");
  if (!bar) return;
  clearTimeout(snackTimer);
  bar.textContent = text;
  bar.hidden = false;
  snackTimer = setTimeout(() => {
    bar.hidden = true;
  }, ms);
}

/** The result of an import or export as a bottom sheet (4.16c). `bad` marks it as a failure (danger colour and the word). */
export function showResultSheet(title: string, text: string, bad: boolean): void {
  const dlg = dlgOf("result-dialog");
  if (!dlg) return;
  const h = $("result-title");
  if (h) h.textContent = title;
  dlg.dataset.bad = bad ? "1" : "0";
  const body = $("result-text");
  if (body) body.textContent = text; // lines keep their line breaks through CSS (white-space: pre-wrap)
  dlg.showModal();
}

/** Desktop shows its native box; a phone shows the sheet. Returns when the box is answered (the sheet answers by itself). */
export async function reportOutcome(title: string, text: string, bad: boolean, desktop: () => Promise<unknown>): Promise<void> {
  if (isPhone()) showResultSheet(title, text, bad);
  else await desktop();
}

// --- a file from another app (4.16b) ---------------------------------------------------------------------------

/** A readable name from a content address; the address is untrusted, so only its last segment and only as text. */
export function shareFileName(uri: string): string | null {
  let seg = "";
  try {
    seg = decodeURIComponent(uri.split("?")[0]!.split("#")[0]!.split("/").pop() ?? "");
  } catch {
    return null;
  }
  seg = seg.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (seg.length === 0 || seg.length > 80 || !/\.ics$/i.test(seg)) return null;
  return seg;
}

export interface ShareHandlers {
  /** Reads and imports the file behind the address; throws a plain sentence when that is not possible. */
  importUri: (uri: string) => Promise<string>;
}

/** The question before anything from another app is added: nothing is read until the user taps Import. */
let endQuestion: (() => void) | null = null;

export function askShareIn(uri: string, h: ShareHandlers): void {
  endQuestion?.(); // a second file replaces the open question: one question at a time, one Import tap, one import
  const dlg = dlgOf("share-dialog");
  const title = $("share-title");
  if (!dlg || !title) return;
  const name = shareFileName(uri);
  title.textContent = name ? `Add appointments from ${name}?` : "Add appointments from this file?";
  const go = $("share-import") as HTMLButtonElement;
  const no = $("share-cancel") as HTMLButtonElement;
  const done = (): void => {
    go.removeEventListener("click", onGo);
    no.removeEventListener("click", onNo);
    dlg.removeEventListener("close", done);
    if (endQuestion === done) endQuestion = null;
  };
  endQuestion = done;
  const onNo = (): void => {
    done();
    dlg.close();
  };
  const onGo = (): void => {
    done();
    dlg.close();
    void h.importUri(uri).then(
      (summary) => showResultSheet("Import complete", summary, false),
      (err) => showResultSheet("Import failed", err instanceof Error ? err.message : String(err), true),
    );
  };
  go.addEventListener("click", onGo);
  no.addEventListener("click", onNo);
  dlg.addEventListener("close", done);
  if (!dlg.open) dlg.showModal();
}

export function initPhoneIo(h: ShareHandlers): void {
  $("result-ok")?.addEventListener("click", () => dlgOf("result-dialog")?.close());
  if (!("__TAURI_INTERNALS__" in globalThis)) return;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<{ uri?: unknown }>("tide://share-in", (ev) => {
        const uri = ev.payload?.uri;
        if (isPhone() && typeof uri === "string" && uri.startsWith("content://")) askShareIn(uri, h);
      }),
    )
    .catch((err) => console.warn("[tide] share-in events unavailable:", err));
}
