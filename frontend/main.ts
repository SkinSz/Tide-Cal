// Tide app-shell entry: toolbar wiring + calendar render loop.
import { getViewMode, goToMonth, isDragging, navigate, render, setPhoneHooks, setViewMode, shownMonth } from "./calendar.ts";
import { initMonthMenu } from "./month_menu.ts";
import { initDialog } from "./dialog.ts";
import { initConflicts } from "./conflicts.ts";
import { initDataRefresh } from "./data_refresh.ts";
import { initDevices, openDevicesDialog, syncOp } from "./devices.ts";
import { initRestoreWarning, type RestoreView } from "./restore_warning.ts";
import { initSameDeviceQuestions } from "./same_device_question.ts";
import { initSyncErrors } from "./sync_errors.ts";
import { closeDrawer, initMenu } from "./menu.ts";
import { initBack } from "./back.ts";
import { initSheets } from "./phone_sheets.ts";
import { initScreens } from "./phone_screens.ts";
import { initPhoneIo, serviceExhaustedText, showSnackbar } from "./phone_io.ts";
import { importFromUri } from "./import_dialog.ts";
import { initSyncNow, syncNow } from "./sync_now.ts";
import { initInsets, initPhone, isPhone, syncViewRadios } from "./phone.ts";
import { fetchPairedDevices, initPairedDevices } from "./paired_devices.ts";
import { initSyncStatus } from "./sync_status.ts";
import { applyTheme, getTheme, setTheme, setTimeFormat, type Theme, type TimeFormat } from "./theme.ts";

applyTheme(getTheme()); // theme layer; the General options own the choice

// Smoke-test fix (2026-09-03): the clock style previously initialized ONLY
// from the localStorage cache — a stale "12h" cache survived even though
// config.toml (the authoritative store) says 24h. On startup in the desktop
// app, read the shell's effective settings and sync the cache before first
// render, so the options choice always wins.
if ("__TAURI_INTERNALS__" in globalThis) {
  void (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      // The shell answers with dotted keys (`general.theme`), see settingsFromShell.
      const shell = await invoke<Record<string, unknown>>("get_settings");
      const theme = shell["general.theme"];
      const timeFormat = shell["general.time_format"];
      if (theme === "light" || theme === "dark") {
        setTheme(theme);
      }
      if (timeFormat === "12h" || timeFormat === "24h") {
        setTimeFormat(timeFormat);
        void render();
      }
    } catch (err) {
      console.warn("[tide] settings sync unavailable:", err);
    }
  })();
}

// General options live in a separate window. Live-apply (Save in the
// options window): Tauri event from there, mirrored as an in-window event
// for non-Tauri/test contexts. localStorage is kept in sync as the cache.
interface GeneralChange {
  theme?: string;
  time_format?: string;
}
function applyGeneralChange(msg: Partial<GeneralChange>): void {
  const theme: Theme = msg.theme === "light" ? "light" : "dark";
  const fmt: TimeFormat = msg.time_format === "12h" ? "12h" : "24h";
  setTheme(theme);
  setTimeFormat(fmt);
  // Time format is baked into rendered labels (chips, hour ruler), so the
  // calendar must re-render for it to show up without a restart (theme
  // applies via CSS alone and needs no repaint).
  void render();
}
document.addEventListener("tide:settings-changed", (e) => {
  applyGeneralChange((e as CustomEvent<GeneralChange>).detail ?? {});
});
if ("__TAURI_INTERNALS__" in globalThis) {
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<GeneralChange>("tide:settings-changed", (ev) =>
        applyGeneralChange(ev.payload),
      ),
    )
    .catch((err) => console.warn("[tide] event listen unavailable:", err));
}

// DC-13 A.5: what the window says when the background service was restarted, or keeps stopping.
{
  const box = document.getElementById("service-notice");
  const text = document.getElementById("service-notice-text");
  const dismiss = document.getElementById("service-notice-dismiss");
  const show = (msg: string, dismissible: boolean): void => {
    if (!box || !text) return;
    text.textContent = msg;
    if (dismiss) dismiss.hidden = !dismissible;
    box.hidden = false;
  };
  dismiss?.addEventListener("click", () => {
    if (box) box.hidden = true;
  });
  if ("__TAURI_INTERNALS__" in globalThis) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        void listen<{ by_owner?: boolean }>("tide://service-restarted", (ev) => {
          // Not after the owner's own "Use a new identity": nothing crashed then.
          if (!ev.payload?.by_owner) show("Tide's background service stopped and was restarted.", true);
          // A render during the restart showed an empty calendar (a failed list); reload it from the new service.
          document.dispatchEvent(new Event("tide:data-changed"));
        });
        void listen("tide://service-exhausted", () => show(serviceExhaustedText(isPhone()), false));
      })
      .catch((err) => console.warn("[tide] service notice listen unavailable:", err));
  }
}

// DC-26: redraw the current view after a sync changed local data. The
// conflicts badge re-reads itself after every render (tide:rendered).
initDataRefresh(() => render(), isDragging);

function wire(id: string, fn: () => void): void {
  document.getElementById(id)?.addEventListener("click", fn);
}

// DC-19 §4.6 tray-less fallback: "Sync now"/"Quit" are TRAY menu items; when
// no tray is available the Rust shell logs the fallback and these toolbar
// buttons were the in-app equivalent. Owner decision 2026-08-31: even with a
// tray present the buttons duplicated the menu and cluttered the toolbar —
// removed. The fallback surface only matters on tray-less desktops; if we
// ever detect that case (tray build failure logged by the shell), re-add
// these two buttons behind that runtime condition.
// Single-key shortcuts for the calendar. Ignored while typing in a field,
// with a modifier held, or while a dialog, the menu drawer or the month list is open, so they
// never steal a keystroke meant for something else.
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.closest?.("input, textarea, select, [contenteditable]"))) return;
  if (document.querySelector("dialog[open]")) return;
  if (document.getElementById("menu-drawer")?.hidden === false) return;
  if (document.getElementById("month-menu")) return;
  const click = (id: string) => document.getElementById(id)?.click();
  switch (e.key) {
    case "t": case "T": click("btn-today"); break;
    case "n": case "N": click("btn-new"); break;
    case "m": case "M": click("btn-month"); break;
    case "w": case "W": click("btn-week"); break;
    case "PageUp": click("btn-prev"); break;
    case "PageDown": click("btn-next"); break;
    default: return;
  }
  e.preventDefault();
});

wire("btn-prev", () => navigate(-1));
wire("btn-next", () => navigate(1));
wire("btn-today", () => navigate(0));
wire("btn-month", () => setMode("month"));
wire("btn-week", () => setMode("week"));

initMonthMenu({
  shown: shownMonth,
  go: (year, month) => {
    if (getViewMode() !== "month") setMode("month");
    goToMonth(year, month);
  },
});

function setMode(m: "month" | "week"): void {
  setViewMode(m);
  document
    .getElementById(`btn-${m}`)
    ?.classList.add("active");
  document.getElementById(`btn-${m}`)?.setAttribute("aria-pressed", "true");
  const other = m === "month" ? "week" : "month";
  document.getElementById(`btn-${other}`)?.classList.remove("active");
  document.getElementById(`btn-${other}`)?.setAttribute("aria-pressed", "false");
  syncViewRadios(m);
}

document.addEventListener("tide:refresh", () => void render());
window.addEventListener("resize", () => {
  // cheap: only re-render if mode actually matters; keep simple debounce
});

initDialog();
initConflicts();
initDevices();
initMenu();
initSyncErrors();
initPairedDevices();
initSyncStatus();
// A2: restore warning banner + editing off (read at start, re-read on the shell's notice).
initRestoreWarning({
  fetchInfo: () => syncOp<RestoreView>("device_info"),
  openStartFresh: openDevicesDialog,
});
initSameDeviceQuestions((op, args) => syncOp(op, args));
// DC-29: the phone form. Nothing below does anything on a window wider than the phone breakpoint.
setPhoneHooks({ pairedCount: async () => (await fetchPairedDevices()).length });
initBack();
initSheets();
initScreens();
initSyncNow();
initPhoneIo({ importUri: importFromUri });
initInsets();
initPhone({
  syncNow,
  notify: showSnackbar,
  getMode: getViewMode,
  setMode,
  navigate,
  closeDrawer,
  newEvent: () => document.getElementById("btn-new")?.click(),
  render: () => void render(),
});
// Words such as "Today" and "Tomorrow" follow the device date: redraw after midnight.
function redrawAtMidnight(): void {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
  setTimeout(() => {
    if (isPhone()) void render();
    redrawAtMidnight();
  }, next.getTime() - now.getTime());
}
redrawAtMidnight();
if (getViewMode() === "week") setMode("week");
else setMode("month");
