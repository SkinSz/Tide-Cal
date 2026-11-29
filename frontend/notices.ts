// One-time notices of this device (DC-07 amendment E, design-A1 8.9): a date that became its own appointment because of a
// change from another device. Shown once, then marked seen. Text is plain language; no ids.
import { syncOp } from "./devices.ts";

/** The one-line text for `n` dates; the saving device uses the same words at save time. */
export function separatedNoteText(n: number): string {
  return n === 1
    ? "1 date you changed separately is now its own appointment."
    : `${n} dates you changed separately are now their own appointments.`;
}

/** Show a one-line note in the window's notice strip (dismissible). */
export function showNote(text: string): void {
  const box = document.getElementById("service-notice");
  const t = document.getElementById("service-notice-text");
  const dismiss = document.getElementById("service-notice-dismiss");
  if (!box || !t) return;
  t.textContent = text;
  if (dismiss) dismiss.hidden = false;
  box.hidden = false;
}

async function showPending(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in globalThis)) return;
  try {
    const res = await syncOp<{ notices: Array<{ notice_id: string; kind: string }> }>("local_notices");
    const mine = res.notices.filter((n) => n.kind === "separate_appointment");
    if (mine.length === 0) return;
    showNote(separatedNoteText(mine.length));
    for (const n of mine) await syncOp("local_notice_seen", { notice_id: n.notice_id });
  } catch (err) {
    console.warn("[tide] notices unavailable:", err);
  }
}

export function initNotices(): void {
  document.addEventListener("tide:note", (e) => showNote(String((e as CustomEvent<string>).detail ?? "")));
  document.addEventListener("tide:rendered", () => void showPending());
}
