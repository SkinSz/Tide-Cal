// Whether this phone will really show a reminder (DC-29 4.10e, 4.17a). The shell answers "yes" everywhere but on
// Android. The reminder is always written first: nothing here can stop or delay a save.
import { invoke } from "@tauri-apps/api/core";
import { showSnackbar } from "./phone_io.ts";

export const REMINDERS_OFF_TEXT = "Notifications are off for Tide, so this reminder will not show.";
export const REMINDERS_LATE_TEXT = "Reminders may arrive a few minutes late.";
/** Options speaks about all reminders, not about one. */
export const ALL_REMINDERS_OFF_TEXT = "Notifications are off for Tide, so reminders will not show.";

interface NotificationState {
  enabled: boolean;
  /** The system question has not been shown yet (the shell shows it once). */
  can_ask: boolean;
}

const inShell = (): boolean => "__TAURI_INTERNALS__" in globalThis;
const isOff = (s: NotificationState | null): s is NotificationState => s?.enabled === false;
const readState = () => invoke<NotificationState | null>("notification_permission_state");
const isLate = async (): Promise<boolean> => (await invoke<{ allowed: boolean } | null>("exact_alarm_state"))?.allowed === false;

/** After a reminder was written: the system question the first time, and a short line while something is off. */
export async function afterReminderSaved(): Promise<void> {
  if (!inShell()) return;
  try {
    let s = await readState();
    if (isOff(s) && s.can_ask) s = await invoke<NotificationState | null>("request_notification_permission");
    if (isOff(s)) showSnackbar(REMINDERS_OFF_TEXT);
    else if (await isLate()) showSnackbar(REMINDERS_LATE_TEXT);
  } catch (err) {
    console.warn("[tide] notification state unavailable:", err);
  }
}

const runs = new Map<string, number>();

/**
 * The line and button in the box `id` (with `id`-text and `id`-open inside). The editor stays quiet while the system
 * question can still come, because Save asks it; Options (`always`) says so then too.
 */
export async function refreshReminderHint(id: string, wanted: boolean, always = false): Promise<void> {
  const box = document.getElementById(id);
  if (!box) return;
  const run = (runs.get(id) ?? 0) + 1;
  runs.set(id, run);
  if (!wanted || !inShell()) {
    box.hidden = true;
    return;
  }
  let off = false;
  let late = false;
  try {
    const s = await readState();
    off = isOff(s) && (always || !s.can_ask);
    late = !isOff(s) && (await isLate());
  } catch (err) {
    console.warn("[tide] reminder state unavailable:", err);
  }
  if (runs.get(id) !== run) return; // a newer check owns the line
  if (off || late) {
    document.getElementById(`${id}-text`)!.textContent = off ? (always ? ALL_REMINDERS_OFF_TEXT : REMINDERS_OFF_TEXT) : REMINDERS_LATE_TEXT;
    const btn = document.getElementById(`${id}-open`) as HTMLButtonElement;
    btn.textContent = off ? "Open settings" : "Open alarm settings";
    btn.onclick = () => void invoke(off ? "open_notification_settings" : "open_alarm_settings").catch((err) => console.warn("[tide] settings screen unavailable:", err));
  }
  box.hidden = !off && !late;
}
