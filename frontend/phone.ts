// Phone mode (DC-29 4.1, 4.2, 4.4, 4.8): one switch (a media query, never a
// user-agent test) and the parts of the page that change place when it flips.
// The desktop DOM is the starting point; this file only moves existing
// elements and puts every one of them back when the window grows again.

import { weekSide } from "./local_choices.ts";

/** The one breakpoint (4.1). style.css and phone.css carry the same text; a test keeps them equal. */
export const PHONE_MQ = "(max-width: 599px), (pointer: coarse) and (max-height: 499px)";

export function isPhone(): boolean {
  return typeof matchMedia === "function" && matchMedia(PHONE_MQ).matches;
}

const $ = (id: string): HTMLElement | null => document.getElementById(id);

// --- swipe (4.8b) -----------------------------------------------------------

export const SWIPE_EDGE_DP = 24;
export const SWIPE_MIN_DP = 64;
export const SWIPE_RATIO = 1.5;

/** +1 = next period, -1 = previous, 0 = not a swipe (a scroll, an edge gesture, too short). */
export function swipeStep(sx: number, sy: number, ex: number, ey: number, screenWidth: number): -1 | 0 | 1 {
  if (sx < SWIPE_EDGE_DP || sx > screenWidth - SWIPE_EDGE_DP) return 0; // the system back gesture owns the edges
  const dx = ex - sx;
  const dy = ey - sy;
  if (Math.abs(dx) >= SWIPE_MIN_DP && Math.abs(dx) >= SWIPE_RATIO * Math.abs(dy)) return dx < 0 ? 1 : -1;
  return 0;
}

// --- double tap on a day (4.5f) ---------------------------------------------

export const DOUBLE_TAP_MS = 350;
export const DOUBLE_TAP_DP = 24;

// --- pull down to sync (4.15g) ---------------------------------------------

export const PULL_MIN_DP = 64;

/** A downward pull of at least 64 dp that is clearly more vertical than sideways (a sideways swipe never counts). */
export function isPull(sx: number, sy: number, ex: number, ey: number): boolean {
  const dx = ex - sx;
  const dy = ey - sy;
  return dy >= PULL_MIN_DP && dy >= SWIPE_RATIO * Math.abs(dx);
}

interface TouchLike {
  clientX: number;
  clientY: number;
}
const firstTouch = (e: Event, list: "touches" | "changedTouches"): TouchLike | undefined =>
  (e as unknown as Record<string, ArrayLike<TouchLike> | undefined>)[list]?.[0];

// --- parts that change place ------------------------------------------------

const PHONE_BAR = ["btn-menu", "cal-label", "btn-today", "btn-prev", "btn-next"];
const DESKTOP_BAR_HEAD = ["btn-menu", "btn-prev", "btn-today", "btn-next", "cal-label"];
const DESKTOP_BAR_TAIL = ["sync-status", "btn-conflicts", "btn-sync-errors", "editing-off-line", "btn-new"];

const els = (ids: string[]): HTMLElement[] => ids.map($).filter((e): e is HTMLElement => e !== null);

/** Menu entries whose tooltip text becomes a visible second line on the phone (4.4f). */
const SUB_LINES = ["menu-conflicts", "menu-sync-errors", "btn-devices"];

/**
 * Put the page into the phone arrangement (`on`) or back into the desktop
 * one. Moves existing elements only; ids, listeners and desktop text survive.
 */
export function applyChrome(on: boolean): void {
  const bar = $("toolbar");
  if (!bar) return;
  const spacer = bar.querySelector(".spacer") as HTMLElement | null;
  const seg = bar.querySelector(".seg") as HTMLElement | null;
  const tail = (...x: Array<HTMLElement | null>) => x.filter((e): e is HTMLElement => e !== null);
  const newBtn = $("btn-new");
  const label = $("cal-label");
  if (on) {
    bar.append(...els(PHONE_BAR), ...tail(spacer, seg));
    $("attention-row")?.append(...els(["btn-conflicts", "btn-sync-errors", "editing-off-line"]));
    $("drawer-status")?.prepend(...els(["sync-status"])); // text first, then its detail line and Sync now (4.15a, 4.15b)
    const main = $("calendar-grid");
    if (main && newBtn) main.parentElement?.insertBefore(newBtn, main.nextSibling);
    if (newBtn) {
      newBtn.textContent = "+";
      newBtn.setAttribute("aria-label", "New event");
    }
    label?.setAttribute("aria-live", "polite");
    const exp = $("menu-export");
    if (exp) exp.textContent = "Share calendar file…";
    for (const id of SUB_LINES) {
      const b = $(id);
      if (!b || b.querySelector(".menu-sub") || !b.title) continue;
      const sub = document.createElement("span");
      sub.className = "menu-sub";
      sub.textContent = b.title;
      b.appendChild(sub);
    }
  } else {
    bar.append(...els(DESKTOP_BAR_HEAD), ...tail(spacer), ...els(DESKTOP_BAR_TAIL), ...tail(seg));
    $("btn-prev")?.setAttribute("aria-label", "Previous");
    $("btn-next")?.setAttribute("aria-label", "Next");
    label?.removeAttribute("aria-live");
    label?.removeAttribute("aria-label");
    if (newBtn) {
      newBtn.textContent = "+ New event";
      newBtn.removeAttribute("aria-label");
    }
    const exp = $("menu-export");
    if (exp) exp.textContent = "Export calendar file…";
    for (const id of SUB_LINES) $(id)?.querySelector(".menu-sub")?.remove();
    $("btn-menu")?.classList.remove("needs-attention");
    $("btn-menu")?.setAttribute("aria-label", "Open menu");
  }
  const status = $("drawer-status");
  if (status) status.hidden = !on;
  const view = $("menu-view");
  if (view) view.hidden = !on;
  // Import and export: under Sync & settings on the phone, above it on the desktop (owner 2026-12-27).
  const data = $("menu-data");
  const sync = $("btn-devices")?.closest(".menu-section");
  if (data && sync) sync.parentElement?.insertBefore(data, on ? sync.nextSibling : sync);
  const row = $("attention-row");
  if (row) row.hidden = true;
  document.documentElement.dataset.phone = on ? "1" : "0";
  if (on) refreshAttention();
}

/** Show the attention row only while something in it needs action, and mark the menu button (4.4i, 4.4j). */
export function refreshAttention(): void {
  const row = $("attention-row");
  const menu = $("btn-menu");
  if (!row || !menu || document.documentElement.dataset.phone !== "1") return;
  const kids = Array.from(row.children) as HTMLElement[];
  const rowNeeded = kids.some((k) => !k.hidden);
  if (row.hidden === rowNeeded) row.hidden = !rowNeeded; // no write when unchanged: the observer watches this row
  const counts = ["btn-conflicts", "btn-sync-errors"].some((id) => $(id)?.hidden === false);
  const attention = counts || $("sync-status")?.dataset.tone === "attention";
  menu.classList.toggle("needs-attention", attention);
  menu.setAttribute("aria-label", attention ? "Open menu, needs attention" : "Open menu");
}

/** Reflect the current view in the drawer's two radio rows (4.4g). */
export function syncViewRadios(mode: "month" | "week"): void {
  for (const m of ["month", "week"] as const) {
    $(`view-${m}`)?.setAttribute("aria-checked", m === mode ? "true" : "false");
    $(`view-${m}`)?.classList.toggle("picked", m === mode);
  }
}

export interface PhoneHooks {
  getMode: () => "month" | "week";
  setMode: (m: "month" | "week") => void;
  navigate: (dir: -1 | 1) => void;
  closeDrawer: () => void;
  /** Opens the new appointment form for the selected day. */
  newEvent: () => void;
  render: () => void;
  /** Pull down to sync: starts Sync now (or joins the run that is going) and resolves with the status text afterwards. */
  syncNow?: () => Promise<string>;
  /** Shows a short line at the bottom. */
  notify?: (text: string) => void;
}

/** Wire the phone-only behaviour. Safe to call on any window: everything is gated by isPhone(). */
export function initPhone(hooks: PhoneHooks): void {
  const sync = (): void => {
    applyChrome(isPhone());
    syncViewRadios(hooks.getMode());
  };
  if (isPhone()) sync();
  // Crossing the breakpoint (rotation, a resized window): rearrange, then redraw.
  if (typeof matchMedia === "function") {
    matchMedia(PHONE_MQ).addEventListener?.("change", () => {
      sync();
      hooks.render();
    });
  }
  for (const m of ["month", "week"] as const) {
    $(`view-${m}`)?.addEventListener("click", () => {
      hooks.setMode(m);
      syncViewRadios(m);
      hooks.closeDrawer();
    });
  }

  // A second fast tap at the same place opens a new appointment for the day of the first tap (4.5f). The first tap redraws
  // the calendar and can show another month, so what lies under the finger by then does not count, and the browser
  // never reports a double click. Keyboard and screen reader clicks (detail 0) are never a double tap.
  let tap: { x: number; y: number; t: number } | null = null;
  $("calendar-grid")?.addEventListener("click", (ev) => {
    const e = ev as MouseEvent;
    const first = tap;
    tap = null;
    if (!isPhone() || e.detail === 0) return;
    if (first && e.timeStamp - first.t <= DOUBLE_TAP_MS && Math.abs(e.clientX - first.x) <= DOUBLE_TAP_DP && Math.abs(e.clientY - first.y) <= DOUBLE_TAP_DP) {
      e.stopPropagation();
      hooks.newEvent();
      return;
    }
    if ((e.target as HTMLElement | null)?.closest?.(".pday")) tap = { x: e.clientX, y: e.clientY, t: e.timeStamp };
  }, true);

  // Swipe: on the month grid or the week strip it changes the period (4.8b), on the list below them the view (4.8e).
  const root = $("calendar-grid");
  let start: TouchLike | null = null;
  let onList = false;
  root?.addEventListener("touchstart", (e) => {
    start = null;
    const t = e.target as HTMLElement | null;
    if (!isPhone() || !t?.closest) return;
    if (t.closest("input, select, textarea, [contenteditable]")) return;
    if (document.querySelector("dialog[open]")) return;
    onList = !t.closest(".phone-grid, .phone-strip, .phone-weekdays");
    start = firstTouch(e, "touches") ?? null;
  });
  root?.addEventListener("touchend", (e) => {
    const s = start;
    start = null;
    const end = firstTouch(e, "changedTouches");
    if (!s || !end) return;
    const step = swipeStep(s.clientX, s.clientY, end.clientX, end.clientY, window.innerWidth);
    if (step === 0) return;
    if (!onList) return hooks.navigate(step);
    // Month and Week lie side by side: moving towards Week from Month opens it, moving back opens Month, nothing else.
    const towardsWeek = step === (weekSide() === "right" ? 1 : -1);
    if (towardsWeek !== (hooks.getMode() === "week")) hooks.setMode(towardsWeek ? "week" : "month");
  });
  root?.addEventListener("touchcancel", () => {
    start = null;
  });

  // Pull down to sync: only on the calendar, only when the body is scrolled to its very top (4.15g).
  let pull: TouchLike | null = null;
  const indicator = $("pull-indicator");
  const field = (t: HTMLElement | null): boolean => !t?.closest || Boolean(t.closest("input, select, textarea, [contenteditable]"));
  // The round indicator: data-state is pulling / ready / refreshing; --pull (0..1) turns the arc and slides the circle with the finger.
  const say = (state: "pulling" | "ready" | "refreshing" | null, text = "", progress = 1): void => {
    if (!indicator) return;
    indicator.hidden = state === null;
    if (state === null) return;
    indicator.setAttribute("data-state", state);
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) indicator.setAttribute("data-still", "");
    indicator.style.setProperty("--pull", String(Math.min(1, Math.max(0, progress))));
    const label = $("pull-text");
    if (label) label.textContent = text;
  };
  root?.addEventListener("touchstart", (e) => {
    pull = null;
    if (!isPhone() || !hooks.syncNow || field(e.target as HTMLElement | null)) return;
    if (document.querySelector("dialog[open]") || $("menu-drawer")?.hidden === false) return;
    if ((root.scrollTop ?? 0) > 0) return;
    pull = firstTouch(e, "touches") ?? null;
  });
  root?.addEventListener("touchmove", (e) => {
    const t = firstTouch(e, "touches");
    if (!pull || !t) return;
    const dy = t.clientY - pull.clientY;
    if (dy >= PULL_MIN_DP && isPull(pull.clientX, pull.clientY, t.clientX, t.clientY)) say("ready", "Release to sync");
    else if (dy > 16) say("pulling", "Pull down to sync", dy / PULL_MIN_DP);
    else say(null);
  });
  root?.addEventListener("touchend", (e) => {
    const s = pull;
    pull = null;
    const end = firstTouch(e, "changedTouches");
    if (!s || !end || !hooks.syncNow) return say(null);
    if (!isPull(s.clientX, s.clientY, end.clientX, end.clientY)) return say(null);
    say("refreshing", "Syncing…");
    void hooks.syncNow().then((text) => {
      say(null);
      if (text) hooks.notify?.(text);
    });
  });
  root?.addEventListener("touchcancel", () => {
    pull = null;
    say(null);
  });

  // The attention row and the menu dot follow the badges, which change after the page has drawn.
  document.addEventListener("tide:rendered", refreshAttention);
  if (typeof MutationObserver === "function") {
    const mo = new MutationObserver(refreshAttention);
    for (const id of ["attention-row", "sync-status"]) {
      const n = $(id);
      if (n) mo.observe(n, { attributes: true, childList: true, subtree: true });
    }
  }
}

// --- insets (4.2b) ----------------------------------------------------------

export interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
  ime: number;
}

/** The shell reports the system bars and the keyboard in dp; the page keeps them as CSS variables. */
export function applyInsets(i: Partial<Insets>): void {
  const s = document.documentElement.style;
  const px = (n: unknown): string => `${typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0}px`;
  s.setProperty("--inset-top", px(i.top));
  s.setProperty("--inset-bottom", px(i.bottom));
  s.setProperty("--inset-left", px(i.left));
  s.setProperty("--inset-right", px(i.right));
  s.setProperty("--inset-ime", px(i.ime));
  document.dispatchEvent?.(new CustomEvent("tide:insets")); // an open sheet scrolls its focused field into view
}

/** Phone only, inside the shell: take the current sizes, then follow the shell's events. */
export function initInsets(): void {
  if (!isPhone() || !("__TAURI_INTERNALS__" in globalThis)) return;
  // An event is newer than the answer to get_insets, so once one has arrived the late answer is dropped.
  let eventSeen = false;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke<Partial<Insets>>("get_insets"))
    .then((i) => {
      if (!eventSeen) applyInsets(i);
    })
    .catch((err) => console.warn("[tide] insets unavailable:", err));
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen<Partial<Insets>>("tide://android-insets", (ev) => {
        eventSeen = true;
        applyInsets(ev.payload);
      }))
    .catch((err) => console.warn("[tide] insets events unavailable:", err));
}
