// Phone sheets (DC-29 3, 4.2e/f, 4.9, 4.10, 4.11, 4.12, 4.21c). The desktop dialogs keep their DOM, their ids and
// their save/delete code; on a phone this file re-arranges the editor into a full sheet with an app bar, turns the
// scope question and the new details card into bottom sheets (grab handle, drag-down close, scrim tap), keeps the
// page behind them inert, asks before an edited form is thrown away, and hands focus back afterwards.
// Nothing here writes data: Save and Delete are the buttons and functions of dialog.ts.
import type { CalendarEvent } from "./store.ts";
import { getReminder } from "./store.ts";
import { clearDeleteArm, requestDelete } from "./dialog.ts";
import { seriesInfoFor } from "./calendar.ts";
import { recurrenceBadge } from "./recurrence.ts";
import { closeLikeBack, handleBack } from "./back.ts";
import { EDITING_OFF_LINE, isEditingOff } from "./editing_state.ts";
import { isPhone, PHONE_MQ } from "./phone.ts";
import { formatTimeLabel, getTimeFormat } from "./theme.ts";
import { uiLocale } from "./device-label.ts";
import { DEFAULT_ALL_DAY_REMINDER_TIME, reminderMinutesLabel } from "../src/application/reminder_engine.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);
const dlgOf = (id: string): HTMLDialogElement | null => $(id) as HTMLDialogElement | null;

// --- drag down to close (3, D35) --------------------------------------------

export const DRAG_CLOSE_FRACTION = 0.25;
export const FLICK_MIN_DP = 32;
export const FLICK_SPEED = 0.6; // dp per millisecond

/** A bottom sheet closes when it was dragged down by more than a quarter of its height, or flicked down. */
export function dragCloses(dy: number, ms: number, height: number): boolean {
  if (dy <= 0) return false;
  if (height > 0 && dy > height * DRAG_CLOSE_FRACTION) return true;
  return dy >= FLICK_MIN_DP && dy / Math.max(ms, 1) >= FLICK_SPEED;
}

interface TouchLike {
  clientX: number;
  clientY: number;
}
const touchOf = (e: Event, list: "touches" | "changedTouches"): TouchLike | undefined =>
  (e as unknown as Record<string, ArrayLike<TouchLike> | undefined>)[list]?.[0];

function wireDragClose(dlg: HTMLDialogElement): void {
  let start: { y: number; t: number; from: HTMLElement | null } | null = null;
  dlg.addEventListener("touchstart", (e) => {
    start = null;
    if (!isPhone()) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.("input, select, textarea")) return;
    const t = touchOf(e, "touches");
    // A scrolled sheet scrolls; only a sheet at its top (or its grab handle) is dragged.
    if (!t || (dlg.scrollTop > 0 && !target?.closest?.(".sheet-handle"))) return;
    start = { y: t.clientY, t: Date.now(), from: target };
  });
  dlg.addEventListener("touchmove", (e) => {
    const t = touchOf(e, "touches");
    if (!start || !t) return;
    const dy = t.clientY - start.y;
    if (dy > 0) dlg.style.transform = `translateY(${dy}px)`;
  });
  const end = (e: Event): void => {
    const s = start;
    start = null;
    dlg.style.transform = "";
    const t = touchOf(e, "changedTouches");
    if (!s || !t) return;
    const height = dlg.getBoundingClientRect().height;
    if (dragCloses(t.clientY - s.y, Date.now() - s.t, height)) closeLikeBack(dlg);
  };
  dlg.addEventListener("touchend", end);
  dlg.addEventListener("touchcancel", () => {
    start = null;
    dlg.style.transform = "";
  });
}

// --- inert background (4.2f) --------------------------------------------------

const BEHIND = "body > :not(dialog):not(script):not(style)";
/** Full screens (DC-29 3 "screen") and the two bottom sheets of slice 6c; phone_screens.ts gives the screens their app bar. */
export const SCREEN_IDS = ["conflict-dialog", "devices-dialog", "sync-errors-dialog", "paired-devices-dialog", "options-dialog", "scan-dialog"];
export const BOTTOM_IDS = ["details-dialog", "scope-dialog", "result-dialog", "share-dialog"];
const SHEET_IDS = ["event-dialog", ...BOTTOM_IDS, ...SCREEN_IDS];

/** The page behind an open sheet carries `inert`; a question over another sheet makes that sheet inert too. */
export function refreshInert(): void {
  const open = (id: string): boolean => dlgOf(id)?.open === true;
  const any = isPhone() && SHEET_IDS.some(open);
  const set = (el: Element, on: boolean): void => {
    if (on) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  };
  for (const el of Array.from(document.querySelectorAll(BEHIND))) set(el, any);
  const scopeOpen = isPhone() && open("scope-dialog");
  for (const id of ["event-dialog", "details-dialog"]) {
    const d = $(id);
    if (d) set(d, scopeOpen);
  }
}

// --- focus hand-back (4.21c) --------------------------------------------------

let returnTarget: HTMLElement | null = null;
let returnKey: string | null = null;

function keyOf(el: HTMLElement | null): string | null {
  const row = el?.closest?.(".day-row") as HTMLElement | null;
  const id = row?.dataset.eventId;
  if (!row || !id) return null;
  const sec = row.closest("section.day-section");
  const q = (v: string): string => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : v.replace(/["\\\]]/g, "\\$&"));
  return `${sec?.id ? `#${q(sec.id)} ` : ""}.day-row[data-event-id="${q(id)}"]`;
}

function rememberOpener(el: HTMLElement | null): void {
  returnTarget = el && el !== document.body ? el : null;
  returnKey = keyOf(returnTarget);
}

function restoreFocus(): void {
  const t = returnTarget;
  const key = returnKey;
  returnTarget = null;
  returnKey = null;
  const live = t && document.documentElement.contains(t) ? t : key ? (document.querySelector(key) as HTMLElement | null) : null;
  // The control may be gone after a redraw or a delete: the period label is the calendar's title.
  ((live ?? $("cal-label")) as HTMLElement | null)?.focus?.({ preventScroll: true });
}

// --- the editor as a full sheet (4.10) ---------------------------------------

let dirty = false;

function setEditorChrome(on: boolean): void {
  const dlg = dlgOf("event-dialog");
  const body = dlg?.querySelector(".dlg-body") as HTMLElement | null;
  const title = $("dialog-title");
  const save = $("ev-save");
  const menu = dlg?.querySelector("menu") as HTMLElement | null;
  const timeRow = $("ev-time-row");
  const rule = $("ev-rule-builder");
  if (!dlg || !body || !title || !save || !menu || !timeRow || !rule) return;
  if (on) {
    if ($("ev-bar")) return;
    const bar = document.createElement("div");
    bar.id = "ev-bar";
    bar.className = "sheet-bar";
    const close = document.createElement("button");
    close.type = "button";
    close.id = "ev-close";
    close.setAttribute("aria-label", "Close");
    close.textContent = "✕";
    close.addEventListener("click", () => requestEditorClose());
    bar.append(close, title, save);
    dlg.insertBefore(bar, body);
    // Contract order: Day, Whole day, Start and End, then Repeat with its rule builder, then Remind me.
    $("ev-allday")?.closest("label")?.after?.(timeRow);
    $("ev-repeat-on")?.closest("label")?.after?.(rule);
    title.setAttribute("tabindex", "-1");
    dlg.setAttribute("aria-labelledby", "dialog-title");
  } else {
    body.insertBefore(title, body.firstChild);
    menu.appendChild(save);
    body.insertBefore(timeRow, $("ev-id"));
    body.insertBefore(rule, menu);
    $("ev-bar")?.remove();
    title.removeAttribute("tabindex");
    dlg.removeAttribute("aria-labelledby");
    hideDiscard();
  }
}

function discardPanel(): HTMLElement | null {
  return $("ev-discard");
}
const discardShown = (): boolean => discardPanel()?.hidden === false;

function showDiscard(): void {
  const p = discardPanel();
  if (!p) return;
  p.hidden = false;
  $("ev-bar")?.setAttribute("inert", "");
  dlgOf("event-dialog")?.querySelector(".dlg-body")?.setAttribute("inert", "");
  $("ev-keep")?.focus();
}

function hideDiscard(): void {
  const p = discardPanel();
  if (!p || p.hidden) return;
  p.hidden = true;
  $("ev-bar")?.removeAttribute("inert");
  dlgOf("event-dialog")?.querySelector(".dlg-body")?.removeAttribute("inert");
}

/** The editor's Close: an unchanged form closes at once, a changed one asks first (4.10h). */
function requestEditorClose(): void {
  if (dirty) showDiscard();
  else dlgOf("event-dialog")?.close();
}

function wireEditor(): void {
  const dlg = dlgOf("event-dialog");
  if (!dlg) return;
  // A change by the user (typing, a switch, a weekday, a time from the list). Values the code sets do not fire these.
  const touched = (): void => {
    dirty = true;
  };
  dlg.addEventListener("input", touched);
  dlg.addEventListener("change", touched);
  dlg.addEventListener("click", (e) => {
    if ((e.target as HTMLElement | null)?.closest?.(".byday-toggle, .time-option, .ampm-toggle")) touched();
  });
  // Back and Escape: the discard question first, then the same close as the Close button.
  dlg.addEventListener("cancel", (e) => {
    if (!isPhone()) return;
    if (discardShown()) {
      e.preventDefault();
      hideDiscard();
      $("ev-close")?.focus();
    } else if (dirty) {
      e.preventDefault();
      showDiscard();
    }
  });
  $("ev-keep")?.addEventListener("click", () => {
    hideDiscard();
    $("ev-close")?.focus();
  });
  $("ev-discard-yes")?.addEventListener("click", () => {
    dirty = false;
    hideDiscard();
    dlg.close();
  });
  dlg.addEventListener("close", () => {
    dirty = false;
    hideDiscard();
    refreshInert();
    if (isPhone()) restoreFocus();
  });
  // A focused field is shown in the middle of what the keyboard leaves (4.2e).
  const toMiddle = (): void => {
    const a = document.activeElement as HTMLElement | null;
    if (a && dlg.open && dlg.contains(a) && a.matches?.("input, textarea, select")) a.scrollIntoView?.({ block: "center" });
  };
  dlg.addEventListener("focusin", toMiddle);
  document.addEventListener("tide:insets", toMiddle);
  document.addEventListener("tide:editor-opened", (e) => {
    if (!isPhone()) return;
    const d = (e as CustomEvent<{ isNew: boolean; opener: HTMLElement | null }>).detail;
    dirty = false;
    hideDiscard();
    if (!returnTarget) rememberOpener(d.opener);
    refreshInert();
    // Focus: the first field of a new appointment, the sheet title of an existing one (no keyboard pops up for a look).
    (d.isNew ? $("ev-title") : $("dialog-title"))?.focus();
  });
}

// --- bottom sheets (3) ---------------------------------------------------------

export function setHandle(dlg: HTMLElement, on: boolean): void {
  const body = dlg.querySelector(".dlg-body");
  const had = dlg.querySelector(".sheet-handle");
  if (on && !had && body) {
    const h = document.createElement("div");
    h.className = "sheet-handle";
    h.setAttribute("aria-hidden", "true");
    const grip = document.createElement("span");
    grip.className = "sheet-grip";
    h.appendChild(grip);
    body.insertBefore(h, body.firstChild);
  } else if (!on) had?.remove();
}

export function wireBottomSheet(dlg: HTMLDialogElement): void {
  wireDragClose(dlg);
  // A tap on the scrim is the sheet's own Cancel/Close.
  dlg.addEventListener("click", (e) => {
    if (isPhone() && e.target === dlg) closeLikeBack(dlg);
  });
  dlg.addEventListener("close", () => refreshInert());
}

// --- the details sheet (4.9) ---------------------------------------------------

let shown: CalendarEvent | null = null;
let detailsToken = 0;

const two = (n: number): string => String(n).padStart(2, "0");
const clock = (ms: number): string => {
  const d = new Date(ms);
  return formatTimeLabel(`${two(d.getHours())}:${two(d.getMinutes())}`, getTimeFormat());
};
const dayText = (d: Date): string =>
  `${d.toLocaleDateString(uiLocale(), { weekday: "short" })} ${d.toLocaleDateString(uiLocale(), { day: "numeric", month: "long" })}`;
const sameDate = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();

/** "Thu 17 December, 09:30 - 10:15", "Thu 17 December, all day" (and the longer forms across days). */
export function whenLine(ev: CalendarEvent): string {
  const s = new Date(ev.startMs);
  if (ev.allDay) {
    const last = new Date(ev.endMs - 1);
    return sameDate(s, last) ? `${dayText(s)}, all day` : `${dayText(s)} – ${dayText(last)}, all day`;
  }
  const e = new Date(ev.endMs);
  return sameDate(s, e) ? `${dayText(s)}, ${clock(ev.startMs)} – ${clock(ev.endMs)}` : `${dayText(s)}, ${clock(ev.startMs)} – ${dayText(e)}, ${clock(ev.endMs)}`;
}

function setText(id: string, text: string): void {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.hidden = text === "";
}

function openDetails(ev: CalendarEvent, opener: HTMLElement | null): void {
  const dlg = dlgOf("details-dialog");
  if (!dlg) return;
  shown = ev;
  const token = ++detailsToken;
  rememberOpener(opener);
  setText("details-title", ev.title);
  setText("details-when", whenLine(ev));
  const info = seriesInfoFor(ev.id);
  setText("details-repeat", info ? recurrenceBadge(info).tooltip : "");
  setText("details-reminder", "");
  setText("details-desc", ev.description);
  setText("details-note", "");
  const off = isEditingOff();
  for (const id of ["details-edit", "details-delete"]) ($(id) as HTMLButtonElement).disabled = off;
  if (off) setText("details-note", EDITING_OFF_LINE);
  const del = $("details-delete") as HTMLButtonElement;
  clearDeleteArm(del);
  void getReminder(ev.id)
    .then((rem) => {
      if (token !== detailsToken || !rem || !rem.enabled) return;
      const when = ev.allDay
        ? `the day before at ${formatTimeLabel(rem.atTime ?? DEFAULT_ALL_DAY_REMINDER_TIME, getTimeFormat())}`
        : reminderMinutesLabel(rem.minutesBefore).toLowerCase();
      setText("details-reminder", `Reminder: ${when}`);
    })
    .catch((err) => console.warn("[tide] reminder lookup unavailable:", err));
  dlg.showModal();
  refreshInert();
  $("details-title")?.focus();
}

function wireDetails(): void {
  const dlg = dlgOf("details-dialog");
  if (!dlg) return;
  wireBottomSheet(dlg);
  document.addEventListener("tide:eventdetails", (e) => {
    if (!isPhone()) return;
    openDetails((e as CustomEvent<CalendarEvent>).detail, document.activeElement as HTMLElement | null);
  });
  $("details-close")?.addEventListener("click", () => dlg.close());
  $("details-edit")?.addEventListener("click", () => {
    const ev = shown;
    if (!ev || isEditingOff()) return;
    // The editor takes over: the details sheet closes without handing focus back, the editor does that later.
    editorTakesOver = true;
    dlg.close();
    document.dispatchEvent(new CustomEvent("tide:eventclick", { detail: ev }));
  });
  $("details-delete")?.addEventListener("click", () => {
    const ev = shown;
    if (!ev) return;
    void requestDelete(ev, $("details-delete") as HTMLButtonElement, (error) => {
      if (error) setText("details-note", error);
      else dlg.close();
    });
  });
  dlg.addEventListener("close", () => {
    detailsToken++;
    const handOver = editorTakesOver;
    editorTakesOver = false; // the close event may arrive after the editor has opened
    if (isPhone() && !handOver) restoreFocus();
  });
}

// Set by Edit: the next close of the details sheet must keep the focus target for the editor.
let editorTakesOver = false;

// --- the scope question as a bottom sheet (4.11) ----------------------------------

function wireScope(): void {
  for (const id of ["scope-dialog", "result-dialog", "share-dialog"]) {
    const dlg = dlgOf(id);
    if (dlg) wireBottomSheet(dlg);
  }
}

// --- chrome that follows the breakpoint ---------------------------------------

function applyChrome(on: boolean): void {
  setEditorChrome(on);
  for (const id of BOTTOM_IDS) {
    const d = $(id);
    if (d) setHandle(d, on);
  }
  if (!on) refreshInert();
}

export function initSheets(): void {
  wireEditor();
  wireDetails();
  wireScope();
  document.addEventListener("tide:sheets-changed", refreshInert);
  // Escape is Back (4.19): one path, so the time list and the discard question come first and the native close-watcher never decides.
  for (const id of ["event-dialog", ...BOTTOM_IDS, ...SCREEN_IDS]) {
    dlgOf(id)?.addEventListener("keydown", (e) => {
      if (!isPhone() || (e as KeyboardEvent).key !== "Escape") return;
      e.preventDefault();
      handleBack();
    });
  }
  // Nothing has focus after a redraw that removed the control a sheet came from: the label takes it (4.21c).
  document.addEventListener("tide:rendered", () => {
    if (isPhone() && (!document.activeElement || document.activeElement === document.body)) $("cal-label")?.focus?.({ preventScroll: true });
  });
  if (isPhone()) applyChrome(true);
  if (typeof matchMedia === "function") {
    matchMedia(PHONE_MQ).addEventListener?.("change", () => applyChrome(isPhone()));
  }
}
