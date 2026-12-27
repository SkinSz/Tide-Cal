// Sync now on the phone (DC-29 4.15b, 4.15g). The desktop starts it from the tray; a phone has no tray, so the
// same shell command (manual_sync_now, DC-19) is reached from three places: the Sync now buttons and pull down
// to sync. The shell answers at once and reports the end as an event, so the buttons stay on "Syncing..." until
// that event arrives. One run at a time: a second request waits for the run that is already going.
import { invoke } from "@tauri-apps/api/core";
import { refreshSyncStatus } from "./sync_status.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);
let running: Promise<string> | null = null;

export const isSyncRunning = (): boolean => running !== null;

function paintButtons(busy: boolean): void {
  for (const b of Array.from(document.querySelectorAll(".sync-now")) as HTMLButtonElement[]) {
    b.disabled = busy;
    b.textContent = busy ? "Syncing…" : "Sync now";
  }
}

/** The text of the status line as it is now (what the snackbar after a pull shows). */
export const currentStatusText = (): string => $("sync-status")?.textContent?.trim() ?? "";

/** The shell's reasons for not starting are short technical words; the phone shows one plain sentence for each. */
export function plainStartReason(err: unknown): string {
  const t = String(err);
  if (t.includes("already in flight")) return "A sync is already running.";
  if (t.includes("no peers are paired")) return "No devices are paired yet.";
  return "Tide could not start a sync right now. Try again in a moment.";
}

/** Listens for the shell's end-of-sync event. Without a shell (plain browser) there is nothing to wait for. */
async function waitForEnd(): Promise<{ finish: () => Promise<void>; stop: () => void }> {
  if (!("__TAURI_INTERNALS__" in globalThis)) return { finish: async () => {}, stop: () => {} };
  const { listen } = await import("@tauri-apps/api/event");
  let done!: () => void;
  const finished = new Promise<void>((r) => (done = r));
  const off = await listen("tide://sync-results", () => done());
  return {
    finish: async () => {
      await finished;
      off();
    },
    stop: off, // the run did not start: the listener must not stay
  };
}

/**
 * Start a manual sync, or join the one that is running. Resolves with the status text once the run is over, or
 * with a plain reason when the shell could not start one (already running elsewhere, nothing paired).
 */
export function syncNow(): Promise<string> {
  if (running) return running;
  running = (async () => {
    paintButtons(true);
    try {
      const { finish, stop } = await waitForEnd();
      try {
        await invoke("manual_sync_now");
      } catch (err) {
        stop();
        return plainStartReason(err);
      }
      await finish();
      await refreshSyncStatus();
      return currentStatusText();
    } finally {
      running = null;
      paintButtons(false);
    }
  })();
  return running;
}

export function initSyncNow(): void {
  for (const b of Array.from(document.querySelectorAll(".sync-now"))) {
    b.addEventListener("click", () => void syncNow());
  }
}
