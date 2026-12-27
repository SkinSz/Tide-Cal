// Tide calendar grid: month view and week view, vanilla TS DOM rendering.
import { EDITING_OFF_LINE, isEditingOff } from "./editing_state.ts";
import type { CalendarEvent } from "./store.ts";
import { listEvents, listSeries, updateEvent, updateOccurrence, deleteEvent, type SeriesRow } from "./store.ts";
import { askScope } from "./scope_question.ts";
import { wallStamp } from "./recurrence_edit.ts";
import { recurrenceBadge, type SeriesInfo } from "./recurrence.ts";
import { expandOccurrences } from "../src/domain/recurrence_conflicts.ts";
import { msFromWallId, baseStartWall } from "../src/domain/wall_time.ts";
import { formatTimeLabel, getTimeFormat } from "./theme.ts";
import { uiLocale } from "./device-label.ts";
import { comingUpOn, lsRead, lsWrite } from "./local_choices.ts";
import { isPhone } from "./phone.ts";
import { addDays, dayName, sameDay, startOfDay, startOfWeek } from "./day_math.ts";

export { addDays, startOfDay, startOfWeek };
import {
  buildPhoneBody,
  COMING_UP_STEP_DAYS,
  dayKey,
  periodLabel,
  phoneMonthDays,
  phoneWeekDays,
} from "./calendar_phone.ts";

export type ViewMode = "month" | "week";

const DAY_MS = 86_400_000;

function startOfMonth(d: Date): Date {
  const c = startOfDay(d);
  c.setDate(1);
  return c;
}

function fmtTime(ms: number): string {
  // Calendar chips follow the General time-format setting (the grid itself
  // is and stays 24h; this is the visible "9:00 AM" / "09:00" label).
  const d = new Date(ms);
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return formatTimeLabel(hhmm, getTimeFormat());
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

let current: Date = new Date();
let mode: ViewMode = "month";
let selectedDate: Date = startOfDay(new Date());

export function getViewMode(): ViewMode {
  return mode;
}

/** Currently selected day (source of truth for the event dialog). */
export function getSelectedDate(): Date {
  return new Date(selectedDate);
}

export function setViewMode(m: ViewMode): void {
  const shownMode = mode;
  mode = m;
  comingUpDays = COMING_UP_STEP_DAYS;
  if (isPhone()) {
    const box = document.getElementById("calendar-grid");
    if (box && m !== shownMode) box.scrollTop = 0; // the other view starts at its top, not where this list was
    lsWrite(VIEW_KEY, m); // desktop keeps its own habit: it starts on Month
    current = new Date(selectedDate); // the period shown must hold the selected day (DC-29 4.8c, 4.4h)
  }
  render();
}

// DC-29 4.4g: the phone keeps the chosen view for the next start.
const VIEW_KEY = "tide.view_mode";
const FIRST_START_KEY = "tide.first_start_card_hidden";
if (isPhone() && lsRead(VIEW_KEY) === "week") mode = "week";

/** How many days the phone's coming-up list covers (DC-29 4.7f). */
let comingUpDays = COMING_UP_STEP_DAYS;
let phoneHooks: { pairedCount: () => Promise<number> } | null = null;
/** main.ts hands in what the phone body needs from other modules (keeps this file free of their imports). */
export function setPhoneHooks(hooks: { pairedCount: () => Promise<number> }): void {
  phoneHooks = hooks;
}

/** Phone: show the month of `target` with the same day number selected, clamped to the month length. */
function selectInMonth(target: Date): void {
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(selectedDate.getDate(), last));
  selectedDate = startOfDay(target);
  current = startOfMonth(target);
}

/** The month the month list marks, in the year the label shows (a week over New Year: the year it ends in). */
export function shownMonth(): { year: number; month: number } {
  const d = mode === "month" ? current : addDays(startOfWeek(current), 6);
  return { year: d.getFullYear(), month: d.getMonth() };
}

/** Jump the month view to a month (the caller has switched to the month view). */
export function goToMonth(year: number, month: number): void {
  comingUpDays = COMING_UP_STEP_DAYS;
  const target = new Date(year, month, 1);
  if (isPhone()) selectInMonth(target);
  else current = target;
  void render();
}

export function navigate(dir: -1 | 1 | 0): void {
  comingUpDays = COMING_UP_STEP_DAYS;
  if (dir === 0) {
    current = new Date();
    selectedDate = startOfDay(new Date());
  } else if (isPhone()) {
    // DC-29 4.8c: the selected day follows the period, so the list never shows a day outside it.
    if (mode === "month") {
      selectInMonth(new Date(selectedDate.getFullYear(), selectedDate.getMonth() + dir, 1));
    } else {
      selectedDate = startOfDay(addDays(selectedDate, dir * 7));
      current = addDays(current, dir * 7);
    }
  } else if (mode === "month") {
    current = new Date(current.getFullYear(), current.getMonth() + dir, 1);
  } else {
    current = addDays(current, dir * 7);
  }
  render();
}

function label(): string {
  if (mode === "month") {
    return current.toLocaleDateString(undefined, {
      month: "long",
      year: "numeric",
    });
  }
  const ws = startOfWeek(current);
  const we = addDays(ws, 6);
  const fmt = (d: Date) =>
    d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${fmt(ws)} – ${fmt(we)}, ${we.getFullYear()}`;
}

interface DayCell {
  date: Date;
  inMonth: boolean;
}

function monthGrid(): DayCell[] {
  const first = startOfWeek(startOfMonth(current));
  const cells: DayCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = addDays(first, i);
    cells.push({ date: d, inMonth: d.getMonth() === current.getMonth() });
    if (i >= 34 && d.getDay() === 0 && d.getMonth() !== current.getMonth())
      break; // stop after a full final week
  }
  return cells;
}

async function eventsForRange(from: Date, to: Date): Promise<CalendarEvent[]> {
  try {
    return await listEvents({ fromMs: from.getTime(), toMs: to.getTime() + DAY_MS });
  } catch (e) {
    console.error("[tide] failed to load events:", e);
    return [];
  }
}

/**
 * Series lookup for recurrence surfacing: base_event_id -> SeriesInfo.
 * Best-effort/read-only: a failed series fetch renders no indicators
 * (never blocks the calendar).
 */
async function seriesByBaseEvent(): Promise<Map<string, SeriesInfo>> {
  let rows: SeriesRow[] = [];
  try {
    rows = await listSeries();
  } catch (e) {
    console.warn("[tide] series lookup unavailable:", e);
  }
  seriesRowsCache = rows; // raw rows feed series expansion in render()
  const map = new Map<string, SeriesInfo>();
  for (const r of rows) {
    map.set(r.baseEventId, {
      seriesId: r.seriesId,
      baseEventId: r.baseEventId,
      rule: r.recurrenceRule,
      overrides: r.overrides,
    });
  }
  return map;
}

// ---------------------------------------------------------------------------
// DC-12: series expansion on the calendar read path.
//
// listEvents() returns only BASE event rows, so without this a recurring
// series rendered a single chip on its start day (owner bug report). Here we
// expand each series within the rendered window using the domain core's
// expandOccurrences (wall-clock naive arithmetic, DST-correct by construction)
// and honour occurrence overrides: cancelled occurrences render NO chip,
// edited occurrences render with the override fields and a ✎ marker.
// ---------------------------------------------------------------------------

/** Zero-padded 2-digit number (local pad helper — calendar's pad takes 1 arg). */
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 'YYYYMMDDTHHMMSS' from epoch ms (local wall clock, matching chip labels). */
function wallIdFromMs(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

/** Per-chip occurrence metadata consumed by decorateRecurrence (✎ marker). */
export interface OccurrenceMeta {
  recurrenceId: string;
  /** An override (title/start/end) applies to this occurrence. */
  edited: boolean;
}

const occurrenceMeta = new WeakMap<CalendarEvent, OccurrenceMeta>();

/** The repeat info of an appointment, from the last draw (the row's repeat line). */
export function seriesInfoFor(eventId: string): SeriesInfo | undefined {
  return seriesLookup?.get(eventId);
}

/** The series row an appointment belongs to (a base event or one of its occurrences), from the last draw. */
export function seriesRowFor(eventId: string): SeriesRow | undefined {
  return seriesRowsCache.find((r) => r.baseEventId === eventId);
}

/** Occurrence metadata for a chip event, if it came from series expansion. */
export function occurrenceOf(ev: CalendarEvent): OccurrenceMeta | undefined {
  return occurrenceMeta.get(ev);
}

/**
 * Expand recurring series into per-occurrence chip events for the rendered
 * window. Non-series events pass through untouched; series base events are
 * replaced by their occurrence chips (the base day's occurrence included —
 * the first expansion hit is the base start itself). Best-effort: a series
 * whose rule fails to expand falls back to its base-event chip.
 */
export function expandSeriesEvents(
  events: CalendarEvent[],
  seriesRows: SeriesRow[],
  rangeStart: Date,
  rangeEnd: Date,
): CalendarEvent[] {
  const seriesByBase = new Map<string, SeriesRow>();
  for (const s of seriesRows) seriesByBase.set(s.baseEventId, s);

  const winLo = `${wallIdFromMs(rangeStart.getTime()).slice(0, 8)}T000000`;
  const winHi = `${wallIdFromMs(rangeEnd.getTime() - 1).slice(0, 8)}T235959`;

  const out: CalendarEvent[] = [];
  for (const ev of events) {
    const row = seriesByBase.get(ev.id);
    if (!row) {
      out.push(ev); // plain, non-recurring event
      continue;
    }
    let occIds: string[] = [];
    try {
      occIds = expandOccurrences(
        {
          series_id: row.seriesId,
          base_start_wall: baseStartWall(ev.startMs),
          tz_id: "local",
          recurrence_rule: row.recurrenceRule,
        },
        winLo,
        winHi,
      );
    } catch (e) {
      console.warn("[tide] series expansion failed, showing base chip:", e);
      out.push(ev);
      continue;
    }
    if (occIds.length === 0) {
      // Rule yields nothing in-window (e.g. base predates an edited rule) —
      // keep the base chip so the event never silently disappears, but ONLY
      // when the base event itself lies in this window. The range load also
      // returns series that began earlier (TD-129); an ended series must
      // not leave a stray base chip in a later view.
      if (ev.startMs < rangeEnd.getTime() && ev.endMs > rangeStart.getTime()) out.push(ev);
      continue;
    }
    const overrides = new Map(row.overrides.map((o) => [o.recurrenceId, o]));
    const durMs = Math.max(ev.endMs - ev.startMs, 0);
    for (const occId of occIds) {
      const ov = overrides.get(occId);
      if (ov?.cancelled) continue; // cancelled occurrence: NO chip
      const startMs = ov?.startWall ? msFromWallId(ov.startWall) : msFromWallId(occId);
      const endMs = ov?.endWall ? msFromWallId(ov.endWall) : startMs + durMs;
      const chipEvent: CalendarEvent = {
        ...ev,
        id: ev.id, // chips act on the base event (select/edit/delete)
        title: ov?.title ?? ev.title,
        startMs,
        endMs,
      };
      occurrenceMeta.set(chipEvent, {
        recurrenceId: occId,
        edited: ov !== undefined,
      });
      out.push(chipEvent);
    }
  }
  return out;
}

// Drawn icons (one stroke family) instead of emoji, which WebKit renders as
// colour pictograms that ignore the theme. Constant markup, never user data.
export const ICON_REPEAT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>';
export const ICON_EDITED =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

/**
 * Append the read-only recurrence indicator to a chip: repeat icon + tooltip
 * with the plain-language rule (raw RRULE fallback), plus a "changed
 * occurrence" marker when overrides exist (DC-12 §2.2).
 * `occurrence` (set on series-expansion chips) scopes the ✎ marker to THAT
 * occurrence; base chips keep the series-level marker.
 */
function decorateRecurrence(
  chip: HTMLElement,
  ev: CalendarEvent,
  series: Map<string, SeriesInfo>,
  occurrence?: OccurrenceMeta,
): void {
  const info = series.get(ev.id);
  if (!info) return;
  const badge = recurrenceBadge(info);
  const glyph = document.createElement("span");
  glyph.className = "recurrence-glyph";
  glyph.innerHTML = ICON_REPEAT;
  glyph.title = badge.tooltip;
  chip.appendChild(glyph);
  const showOverride = occurrence ? occurrence.edited : badge.hasOverride;
  if (showOverride) {
    const marker = document.createElement("span");
    marker.className = "override-marker";
    marker.innerHTML = ICON_EDITED;
    marker.title = badge.tooltip;
    chip.appendChild(marker);
  }
  chip.title = badge.tooltip;
}

function eventChip(
  ev: CalendarEvent,
  allDayStyle: boolean,
  series: Map<string, SeriesInfo>,
): HTMLElement {
  const chip = document.createElement("div");
  chip.className = allDayStyle ? "chip chip-allday" : "chip";
  chip.dataset.eventId = ev.id;
  // DC-26 §3.3 (review MAJOR-1): a redraw keeps the selection when the
  // selected appointment (same event, same occurrence) is still shown.
  if (selectedEvent && selectionKey(selectedEvent) === selectionKey(ev)) {
    chip.classList.add("chip-selected");
    selectedEvent = ev; // fresh data after a sync
    selectionSeen = true;
  }
  chip.textContent = allDayStyle ? ev.title : `${fmtTime(ev.startMs)} ${ev.title}`;
  chip.title = ev.title;
  // Every occurrence chip carries the 🔁 glyph + tooltip (occurrence metadata
  // scopes the ✎ "changed occurrence" marker to the overridden occurrence).
  decorateRecurrence(chip, ev, series, occurrenceOf(ev));
  chip.title += "\nDouble-click to open";
  // UX contract (owner rule): single-click SELECTS, double-click OPENS the
  // edit dialog. Never open on single click. Delete key deletes (with the
  // dialog's two-step confirm), drag moves (week view).
  chip.tabIndex = 0;
  chip.setAttribute("role", "button");
  chip.addEventListener("click", (e) => {
    e.stopPropagation();
    selectChip(chip);
    selectedEvent = ev;
    document.dispatchEvent(new CustomEvent("tide:eventselect", { detail: ev }));
  });
  chip.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    onEventClick(ev);
  });
  chip.addEventListener("keydown", (e) => {
    const key = (e as KeyboardEvent).key;
    if (chip.dataset.deleteArmed === "1" && key !== "Delete" && key !== "Backspace") {
      disarmDelete(chip); // any other key cancels the armed delete
      return;
    }
    // Keyboard equivalent of double-click: Enter/Space select AND open the
    // appointment (PRODUCT.md: everything doable without a mouse).
    if (key === "Enter" || key === " ") {
      e.preventDefault();
      e.stopPropagation();
      selectChip(chip);
      selectedEvent = ev;
      document.dispatchEvent(new CustomEvent("tide:eventselect", { detail: ev }));
      onEventClick(ev);
      return;
    }
    if (key !== "Delete" && key !== "Backspace") return;
    e.preventDefault();
    e.stopPropagation();
    deleteSelected(chip);
  });
  wireDrag(chip, ev);
  return chip;
}

// ---------------------------------------------------------------------------
// Delete key (owner request): Delete/Backspace on a selected chip opens the
// two-step in-app confirmation (same pattern as the dialog's Delete button —
// arm → "Confirm delete?" → execute; auto-revert after 8s). No native
// confirm() — WebKit popup chrome is banned (smoke-test round 2).
// ---------------------------------------------------------------------------

let selectedEvent: CalendarEvent | null = null;
/** Set during render() when the selected appointment was drawn again. */
let selectionSeen = false;

/** Identity of a chip for selection: event id + occurrence (series). */
function selectionKey(ev: CalendarEvent): string {
  return `${ev.id}|${occurrenceOf(ev)?.recurrenceId ?? ""}`;
}

/** DC-26 (review MINOR-2): true while a chip is being dragged. */
export function isDragging(): boolean {
  return dragEvent !== null;
}

function deleteSelected(chip: HTMLElement): void {
  if (isEditingOff()) return; // A2: no deleting while editing is off
  const ev = selectedEvent;
  if (!ev || chip.dataset.eventId !== ev.id) return;
  if (chip.dataset.deleteArmed !== "1") {
    chip.dataset.deleteArmed = "1";
    chip.dataset.prevTitle = chip.textContent ?? "";
    chip.textContent = "Confirm delete? (Del again)";
    chip.title = "Press Delete again to confirm — click elsewhere or press any other key to cancel";
    chip.classList.add("chip-delete-arm");
    chip.dataset.revertTimer = window
      .setTimeout(() => disarmDelete(chip), 8000)
      .toString();
    return;
  }
  disarmDelete(chip);
  void (async () => {
    try {
      await deleteEvent(ev.id);
      selectedEvent = null;
      document.dispatchEvent(new CustomEvent("tide:refresh"));
    } catch (err) {
      console.error("[tide] delete failed:", err);
    }
  })();
}

function disarmDelete(chip: HTMLElement): void {
  chip.dataset.deleteArmed = "";
  if (chip.dataset.revertTimer) {
    clearTimeout(Number(chip.dataset.revertTimer));
    chip.dataset.revertTimer = "";
  }
  chip.classList.remove("chip-delete-arm");
  // Restore the original label (re-render is the general path; this keeps
  // the armed chip readable if the render hasn't happened yet).
  const ev = selectedEvent;
  if (ev && chip.dataset.eventId === ev.id) {
    chip.textContent = ev.allDay || chip.classList.contains("chip-allday")
      ? ev.title
      : `${fmtTime(ev.startMs)} ${ev.title}`;
    chip.title = ev.title;
    decorateRecurrence(chip, ev, seriesLookup ?? new Map(), occurrenceOf(ev));
    chip.title += "\nDouble-click to open";
  }
}

function cancelDeleteArms(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>(".chip-delete-arm").forEach(disarmDelete);
}

// ---------------------------------------------------------------------------
// Drag-n-drop (owner request, week view): drag a chip to another day/hour to
// move the appointment. HTML5 DnD with the chip as source and the week day
// column as drop target; drop position maps to a new start time (day from the
// column, minutes-of-day from the drop Y). Preserves duration. allDay chips
// are excluded (the all-day lane has no time axis).
// ---------------------------------------------------------------------------

let dragEvent: CalendarEvent | null = null;
let seriesLookup: Map<string, SeriesInfo> | null = null;
/** Raw series rows from the last render (input to series expansion). */
let seriesRowsCache: SeriesRow[] = [];
let dragGhost: HTMLElement | null = null;

/** Remove the live drag ghost (owner request: real-time time feedback). */
function removeDragGhost(): void {
  dragGhost?.remove();
  dragGhost = null;
}

/**
 * Live drag ghost: a semi-transparent block pinned to the day column under
 * the cursor at the SNAPPED start time, labeled with the real wall-clock
 * range the drop would produce — so the owner can see exactly when the
 * appointment will land before releasing the mouse (Outlook-style).
 */
function updateDragGhost(col: HTMLElement, clientY: number, durMin: number): void {
  const rect = col.getBoundingClientRect();
  const yInCol = Math.min(Math.max(clientY - rect.top, 0), rect.height);
  let minutes = Math.round(((yInCol / rect.height) * MINUTES_PER_DAY) / 15) * 15;
  minutes = Math.min(Math.max(minutes, 0), MINUTES_PER_DAY - 15);
  const topPct = (minutes / MINUTES_PER_DAY) * 100;
  const heightPct = Math.min((durMin / MINUTES_PER_DAY) * 100, 100 - topPct);
  const endMin = Math.min(minutes + durMin, MINUTES_PER_DAY);

  if (!dragGhost) {
    dragGhost = document.createElement("div");
    dragGhost.className = "chip chip-timed drag-ghost";
    col.appendChild(dragGhost);
  } else if (dragGhost.parentElement !== col) {
    dragGhost.remove();
    col.appendChild(dragGhost);
  }
  const hh = (m: number) => `${pad(Math.floor(m / 60) % 24)}:${pad(Math.round(m % 60))}`;
  dragGhost.style.top = `${topPct}%`;
  dragGhost.style.height = `${heightPct}%`;
  dragGhost.style.left = "2px";
  dragGhost.style.right = "2px";
  dragGhost.style.width = "auto";
  dragGhost.style.zIndex = "50";
  dragGhost.textContent = `${hh(minutes)} – ${hh(endMin)}`;
  dragGhost.title = "Release to move the appointment here";
}

function wireDrag(chip: HTMLElement, ev: CalendarEvent): void {
  chip.draggable = true;
  chip.addEventListener("dragstart", (e) => {
    if (isEditingOff()) {
      e.preventDefault(); // A2: no moving while editing is off
      return;
    }
    dragEvent = ev;
    e.dataTransfer?.setData("text/plain", ev.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    chip.classList.add("chip-dragging");
  });
  chip.addEventListener("dragend", () => {
    chip.classList.remove("chip-dragging");
    dragEvent = null;
    removeDragGhost();
    document
      .querySelectorAll<HTMLElement>(".drop-target")
      .forEach((el) => el.classList.remove("drop-target"));
  });
  // Global dragover drives the ghost: the source chip fires drag events even
  // when the pointer is over another column, so the ghost follows across days.
  // Registered ONCE per chip render generation; the previous generation's
  // handlers see dragEvent.id mismatch (dragEvent only ever holds the newest
  // chip's event) and return immediately — no unbounded listener growth
  // (blind-review finding F6).
  document.addEventListener("dragover", handleDragOver);
  document.addEventListener("drop", removeDragGhost);
}

/**
 * Global dragover handler — module-level singleton, registered once per chip
 * via handleDragOver re-binding. Stale generations no-op on the id guard.
 */
function handleDragOverImpl(e: DragEvent): void {
  if (!dragEvent) return;
  const target = (e.target as HTMLElement | null)?.closest?.(".week-col") as HTMLElement | null;
  if (!target) {
    removeDragGhost();
    return;
  }
  e.preventDefault();
  if (dragEvent.allDay) {
    updateAllDayGhost(target, dragEvent);
  } else {
    updateDragGhost(target, e.clientY, Math.max((dragEvent.endMs - dragEvent.startMs) / 60000, 30));
  }
}
const handleDragOver: (e: DragEvent) => void = handleDragOverImpl;
function updateAllDayGhost(col: HTMLElement, ev: CalendarEvent): void {
  if (!dragGhost) {
    dragGhost = document.createElement("div");
    col.appendChild(dragGhost);
  } else if (dragGhost.parentElement !== col) {
    dragGhost.remove();
    col.appendChild(dragGhost);
  }
  dragGhost.className = "allday-banner drag-ghost-allday";
  dragGhost.textContent = ev.title;
  dragGhost.style.cssText = "";
  dragGhost.title = "Release to move the whole-day appointment to this day";
}

/**
 * Write a drag-move. A plain appointment just moves. A chip of a repeating
 * appointment asks first: this date only (a change to that one date) or the
 * whole series (every date shifts by the same amount). Returns false when the
 * user cancelled (nothing written).
 */
export async function moveChip(ev: CalendarEvent, startMs: number, endMs: number): Promise<boolean> {
  const meta = occurrenceOf(ev);
  if (!meta) {
    await updateEvent(ev.id, {
      title: ev.title,
      description: ev.description,
      startMs,
      endMs,
      allDay: ev.allDay,
    });
    return true;
  }
  const choice = await askScope("move");
  if (choice === null) return false;
  if (choice === "occurrence") {
    const row = (await listSeries()).find((s) => s.baseEventId === ev.id);
    if (!row) throw new Error("series not found");
    await updateOccurrence(row.seriesId, meta.recurrenceId, {
      start_wall: wallStamp(startMs),
      end_wall: wallStamp(Math.max(endMs, startMs)),
    });
    return true;
  }
  // Whole series: shift the stored first date by the same distance the chip
  // moved (the chip's own date is NOT the series' first date), keeping the
  // series' own title and notes (the chip may show a single date's override).
  const base = (await listEvents({ fromMs: 0, toMs: Date.now() + 3_155_760_000_000 })).find(
    (e) => e.id === ev.id,
  );
  await updateEvent(ev.id, {
    title: base?.title ?? ev.title,
    description: base?.description ?? ev.description,
    startMs: (base?.startMs ?? ev.startMs) + (startMs - ev.startMs),
    endMs: (base?.endMs ?? ev.endMs) + (endMs - ev.endMs),
    allDay: ev.allDay,
  });
  return true;
}

function wireWeekColumnDrop(col: HTMLElement, cell: DayCell): void {
  col.addEventListener("dragover", (e) => {
    if (!dragEvent) return; // only accept our own chips
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    col.classList.add("drop-target");
  });
  col.addEventListener("dragleave", (e) => {
    if (e.target === col) col.classList.remove("drop-target");
  });
  col.addEventListener("drop", (e) => {
    e.preventDefault();
    col.classList.remove("drop-target");
    removeDragGhost();
    const ev = dragEvent;
    if (!ev) return;
    const day = startOfDay(cell.date);
    if (ev.allDay) {
      // Whole-day drag: move the DATE only, keep the all-day flag. Duration
      // stays 24h (whole-day events are single-day per design contract).
      const dur = Math.max(ev.endMs - ev.startMs, DAY_MS);
      const startMs = day.getTime();
      if (startMs === ev.startMs) return; // no-op drop
      void (async () => {
        try {
          if (!(await moveChip(ev, startMs, startMs + dur))) return;
          selectedEvent = null;
          document.dispatchEvent(new CustomEvent("tide:refresh"));
        } catch (err) {
          console.error("[tide] whole-day move failed:", err);
        }
      })();
      return;
    }
    // Timed drag: map the drop Y to minutes-of-day; duration is preserved.
    const rect = col.getBoundingClientRect();
    const yInCol = Math.min(Math.max(e.clientY - rect.top, 0), rect.height);
    let minutes = Math.round(((yInCol / rect.height) * MINUTES_PER_DAY) / 15) * 15;
    minutes = Math.min(Math.max(minutes, 0), MINUTES_PER_DAY - 15);
    const dur = Math.max(ev.endMs - ev.startMs, 60_000);
    day.setMinutes(minutes);
    const startMs = day.getTime();
    if (startMs === ev.startMs) return; // no-op drop
    void (async () => {
      try {
        if (!(await moveChip(ev, startMs, startMs + dur))) return;
        selectedEvent = null;
        document.dispatchEvent(new CustomEvent("tide:refresh"));
      } catch (err) {
        console.error("[tide] drag-move failed:", err);
      }
    })();
  });
}


/** Visual selection: exactly one chip highlighted at a time. */
function selectChip(chip: HTMLElement): void {
  document
    .querySelectorAll<HTMLElement>(".chip.chip-selected")
    .forEach((el) => el.classList.remove("chip-selected"));
  chip.classList.add("chip-selected");
}

function dayColumn(
  cell: DayCell,
  events: CalendarEvent[],
  series: Map<string, SeriesInfo>,
  onEventClick: (ev: CalendarEvent) => void,
): HTMLElement {
  const col = document.createElement("div");
  col.className =
    "day-col" +
    (cell.inMonth ? "" : " day-outside") +
    (sameDay(cell.date, new Date()) ? " day-today" : "") +
    (sameDay(cell.date, selectedDate) ? " day-selected" : "");
  col.dataset.date = cell.date.toISOString().slice(0, 10);

  const head = document.createElement("div");
  head.className = "day-num";
  head.textContent = String(cell.date.getDate());
  col.appendChild(head);

  const list = document.createElement("div");
  list.className = "day-events";
  const dayEvents = events
    .filter((e) => {
      const s = new Date(e.startMs);
      const en = new Date(e.endMs - 1);
      return s <= endOfDay(cell.date) && en >= startOfDay(cell.date);
    })
    .map((ev) => ({ ev, banner: ev.allDay || !sameDay(new Date(ev.startMs), cell.date) }))
    // Whole-day banners first, then by start time (the list arrives in storage order).
    .sort((a, b) => Number(b.banner) - Number(a.banner) || a.ev.startMs - b.ev.startMs || a.ev.endMs - b.ev.endMs);
  for (const { ev, banner } of dayEvents) {
    list.appendChild(eventChip(ev, banner, series));
  }
  col.appendChild(list);
  wireDayKeyboard(col, cell);

  col.addEventListener("click", () => {
    selectedDate = startOfDay(cell.date);
    // The redraw replaces this element; keep keyboard focus on the clicked
    // day so the arrow keys continue from where the mouse left off.
    focusGridAfterRender = true;
    render();
    document.dispatchEvent(
      new CustomEvent("tide:dayclick", { detail: cell.date.toISOString() }),
    );
  });
  // Month view: double-click an empty day -> new-event dialog for that day
  // (chip dblclicks stopPropagation above and open the edit dialog instead).
  col.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".chip")) return;
    selectedDate = startOfDay(cell.date);
    document.dispatchEvent(
      new CustomEvent("tide:neweventat", { detail: cell.date.toISOString() }),
    );
  });
  return col;
}

function endOfDay(d: Date): Date {
  const c = startOfDay(d);
  c.setHours(23, 59, 59, 999);
  return c;
}

let renderSeq = 0;

export async function render(): Promise<void> {
  const root = document.getElementById("calendar-grid");
  if (!root) return;
  if (isPhone()) return renderPhone(root);
  root.classList.remove("phone-body");
  const seq = ++renderSeq;
  // Fetch BEFORE clearing (review MINOR-4): the old grid stays on screen
  // while data loads, so a background refresh never flashes an empty grid
  // or resets the scroll position.
  const cells = mode === "month" ? monthGrid() : weekCells();
  tabStopDate = chooseTabStop(cells);
  const rangeStart = cells[0]!.date;
  const rangeEnd = addDays(cells[cells.length - 1]!.date, 1);
  const [baseEvents, series] = await Promise.all([
    eventsForRange(rangeStart, rangeEnd),
    seriesByBaseEvent(),
  ]);
  // Re-check: async gap may mean the user navigated meanwhile.
  if (seq !== renderSeq) {
    return;
  }
  seriesLookup = series;
  // DC-12: expand recurring series into per-occurrence chips (cancelled
  // occurrences dropped, edited occurrences carry their override fields).
  const events = expandSeriesEvents(baseEvents, seriesRowsCache, rangeStart, rangeEnd);
  const scrollBox = root.closest("main");
  const scrollTop = scrollBox?.scrollTop ?? 0;
  selectionSeen = false;
  // Review r1 M4: a redraw (paging, Today, a sync refresh, Save) replaces the
  // focused day. If keyboard focus was in the grid, put it back afterwards.
  const active = typeof document !== "undefined" ? (document as Document).activeElement : null;
  const wasInGrid =
    !!active && active !== root && typeof root.contains === "function" && root.contains(active);
  if (wasInGrid) focusGridAfterRender = true;

  root.replaceChildren();
  root.classList.toggle("week", mode === "week");

  // weekday header
  if (mode === "week") {
    const corner = document.createElement("div");
    corner.className = "weekday-head hour-corner";
    root.appendChild(corner);
  }
  for (const wd of WEEKDAYS) {
    const h = document.createElement("div");
    h.className = "weekday-head";
    h.textContent = wd;
    root.appendChild(h);
  }

  if (mode === "week") {
    renderHourRuler(root);
    for (const cell of cells) {
      root.appendChild(
        weekDayColumn(cell, events, series, onEventClick),
      );
    }
    addHourLines();
  } else {
    for (const cell of cells) {
      root.appendChild(dayColumn(cell, events, series, onEventClick));
    }
  }
  document.getElementById("cal-label")!.textContent = label();
  // The selected appointment no longer exists (or is out of view): clear
  // the selection so Delete can't act on a stale event (DC-26 §3.3).
  if (!selectionSeen) selectedEvent = null;
  if (scrollBox) scrollBox.scrollTop = scrollTop;
  if (focusGridAfterRender) {
    focusGridAfterRender = false;
    // Never steal focus from something the user moved to meanwhile (a
    // toolbar button, a dialog): only take it back when it was lost.
    const now = typeof document !== "undefined" ? (document as Document).activeElement : null;
    // Lost = nothing focused, the body, still inside the grid, or the very
    // element focused before the redraw (it was replaced and is detached).
    if (
      !now ||
      now === (document as Document).body ||
      (wasInGrid && now === active) || // the focused day itself was replaced
      (typeof root.contains === "function" && root.contains(now))
    ) {
      findTabStopDay(root)?.focus({ preventScroll: true }); // r3 n1: keep the scroll position
    }
  }
  // TD-031 / DC-26 TR-8: listeners (conflicts badge) re-read their state
  // on every completed redraw, so a conflict created by a sync or any
  // other path is visible without a restart.
  document.dispatchEvent(new CustomEvent("tide:rendered"));
}

// --- Week view: time-grid ---------------------------------------------------
// Blocks are absolutely positioned per-day; top/height track start time and
// DURATION so an appointment's length is visible at a glance.

const MINUTES_PER_DAY = 24 * 60;

function fmtHour(h: number): string {
  // Week-view hour ruler follows the General time-format setting, same as
  // the event chips (owner request 2026-08-31).
  return formatTimeLabel(`${pad(h)}:00`, getTimeFormat());
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function renderHourRuler(root: HTMLElement): void {
  const ruler = document.createElement("div");
  ruler.className = "hour-ruler";
  // Owner layout v3 (2026-10-12, W2 follow-up): labels sit ON their hour
  // line (Outlook-style) — h:00 centred at top = h/24 — instead of
  // centred in the slot above. The old slot-centred placement made the
  // "02:00" label float over the 01:00–02:00 band, so dblclicking "02:00"
  // opened 01:00–02:00 and the "01:00" label landed in band 0 (midnight →
  // 09:00 default). Labels ON the line remove the ambiguity.
  for (let h = 0; h <= 24; h++) {
    const lbl = document.createElement("div");
    lbl.className = "hour-label";
    lbl.textContent = fmtRulerLabel(h);
    lbl.style.top = `${(h / 24) * 100}%`;
    ruler.appendChild(lbl);
  }
  root.appendChild(ruler);
}

/** Ruler label for the h:00 line; h=0 is 00:00, h=24 is the day boundary. */
function fmtRulerLabel(h: number): string {
  if (h === 0) return getTimeFormat() === "12h" ? "12:00 AM" : "00:00";
  if (h === 24) return getTimeFormat() === "12h" ? "12:00 AM" : "24:00";
  return fmtHour(h);
}

/** Horizontal guide lines across all day columns (call after columns mount). */
function addHourLines(): void {
  for (let h = 0; h < 24; h++) {
    const line = document.createElement("div");
    line.className = "hour-line";
    line.style.top = `${(h / 24) * 100}%`;
    document
      .querySelectorAll<HTMLElement>("#calendar-grid .week-col")
      .forEach((col) => col.appendChild(line.cloneNode(true)));
  }
}

function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * Outlook-style overlap layout: assign each event a horizontal "lane" so
 * events overlapping in time sit side by side, and events that merely chain
 * (A ends when B starts — touching is NOT overlapping) reuse the same lane.
 * `total` is the number of lanes in the event's own overlap cluster, so a
 * pair of overlapping events each span 50% while a lone event spans 100%.
 */
interface OverlapItem {
  ev: CalendarEvent;
  lane: number;
  total: number;
}

function layoutOverlapColumns(events: CalendarEvent[]): OverlapItem[] {
  const out: OverlapItem[] = [];
  let cluster: { ev: CalendarEvent; lane: number; laneEnd: number }[] = [];
  let clusterEnd = 0;

  const flush = () => {
    const total = cluster.reduce((m, c) => Math.max(m, c.lane + 1), 0);
    for (const c of cluster) out.push({ ev: c.ev, lane: c.lane, total });
    cluster = [];
  };

  for (const ev of events) {
    if (cluster.length > 0 && ev.startMs >= clusterEnd) flush(); // new cluster
    if (cluster.length === 0) {
      clusterEnd = ev.endMs;
      cluster.push({ ev, lane: 0, laneEnd: ev.endMs });
      continue;
    }
    // Place in the first lane whose last event ends at or before this start
    // (touching counts as free); otherwise open a new lane.
    let lane = cluster.findIndex((c) => ev.startMs >= c.laneEnd);
    if (lane === -1) {
      lane = cluster.length;
      cluster.push({ ev, lane, laneEnd: ev.endMs });
    } else {
      cluster[lane] = { ev, lane, laneEnd: ev.endMs };
    }
    clusterEnd = Math.max(clusterEnd, ev.endMs);
  }
  if (cluster.length > 0) flush();
  return out;
}


function weekDayColumn(
  cell: DayCell,
  events: CalendarEvent[],
  series: Map<string, SeriesInfo>,
  onEventClick: (ev: CalendarEvent) => void,
  clickedHour: number | null = null,
): HTMLElement {
  const col = document.createElement("div");
  col.className =
    "day-col week-col" +
    (sameDay(cell.date, new Date()) ? " day-today" : "") +
    (sameDay(cell.date, selectedDate) ? " day-selected" : "");
  col.dataset.date = cell.date.toISOString().slice(0, 10);
  if (clickedHour != null) col.classList.add("hour-clicked");
  wireWeekColumnDrop(col, cell);

  // All-day lane on top (compact indicator on every day the event spans).
  // PLUS (owner request): a full 24h "column banner" inside the time grid so
  // the whole-day appointment visibly covers the entire day, Outlook-style.
  // The grid banner is click-through-inert (pointer-events: none) — the lane
  // chip owns selection/edit/delete, and the hour cells keep their click and
  // drop behavior (DnD targets ignore all-day events).
  for (const ev of events.filter(
    (e) =>
      e.allDay &&
      new Date(e.startMs) <= endOfDay(cell.date) &&
      new Date(e.endMs - 1) >= startOfDay(cell.date),
  )) {
    const laneChip = eventChip(ev, true, series);
    laneChip.classList.add("lane-chip");
    col.appendChild(laneChip);

    const banner = document.createElement("div");
    banner.className = "allday-banner";
    banner.textContent = ev.title;
    banner.title = `${ev.title} (whole day)`;
    col.appendChild(banner);
  }

  // Timed blocks: absolute positioning from clock times, with Outlook-style
  // overlap layout — events that overlap in time share the column's width
  // side by side (each gets left/width percentages), non-overlapping events
  // keep the full width.
  const timed = events
    .filter(
      (e) =>
        !e.allDay &&
        e.startMs < cell.date.getTime() + DAY_MS &&
        e.endMs > cell.date.getTime(),
    )
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const lanes = layoutOverlapColumns(timed);
  for (const item of lanes) {
    const ev = item.ev;
    const s = Math.max(ev.startMs, cell.date.getTime());
    const en = Math.min(ev.endMs, cell.date.getTime() + DAY_MS);
    const startMin =
      s > cell.date.getTime() ? minutesOfDay(new Date(s)) : 0;
    const durMin = Math.max(
      (en - s) / 60000,
      30, // minimum visual block
    );
    const topPct = (startMin / MINUTES_PER_DAY) * 100;
    const heightPct = Math.min((durMin / MINUTES_PER_DAY) * 100, 100 - topPct);

    const chip = eventChip(ev, false, series);
    chip.classList.add("chip-timed");
    chip.style.top = `${topPct}%`;
    chip.style.height = `${heightPct}%`;
    // Horizontal split: lane index / lane count. A lone event spans 100%.
    const laneCount = Math.max(item.total, 1);
    chip.style.left = `${(item.lane / laneCount) * 100}%`;
    chip.style.width = `${(1 / laneCount) * 100}%`;
    chip.style.zIndex = String(3 + item.lane);
    chip.textContent = `${fmtTime(ev.startMs)} ${ev.title}`;
    col.appendChild(chip);
  }
  void onEventClick;

  // Real hour cells overlaying the column: hover shows the band, single
  // click selects it (highlight), double-click creates an event there.
  for (let h = 0; h < 24; h++) {
    const band = document.createElement("div");
    band.className = "hour-cell";
    // Picked slot: the selected day at the picked hour, once the user has
    // picked one (click or arrow keys); survives redraws (Left/Right).
    if (h === clickedHour || (hourPicked && h === weekHour && sameDay(cell.date, selectedDate))) {
      band.classList.add("picked-band");
    }
    if (h === weekHour) band.classList.add("kb-hour"); // keyboard hour (visible while focused)
    band.dataset.hour = String(h);
    const startMin = h * 60;
    band.style.top = `${(startMin / MINUTES_PER_DAY) * 100}%`;
    band.style.height = `${(60 / MINUTES_PER_DAY) * 100}%`;
    band.title = `${formatTimeLabel(`${pad(h)}:00`, getTimeFormat())} – ${formatTimeLabel(`${pad((h + 1) % 24)}:00`, getTimeFormat())} (double-click: new appointment)`;
    col.appendChild(band);
  }

  // Single click on empty space: select day + highlight that hour band.
  // NOTE (owner bug 2026-09-04): NO render() here. render() synchronously
  // calls root.replaceChildren(), destroying this column between the two
  // clicks of a double-click — the browser then never dispatches dblclick
  // (both clicks must land on the same element) and dblclick-to-create was
  // dead. Selection state alone is enough: the .picked-band highlight is
  // applied by the next natural render (event save, view switch, nav), and
  // the band keeps its :hover affordance meanwhile.
  col.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".chip")) return; // chip handler owns that click
    selectedDate = startOfDay(cell.date);
    // No redraw here (it would break double-click), so move the keyboard
    // tab stop to the clicked day in place and keep focus on it.
    makeTabStop(col);
    const cellDiv = target.closest(".hour-cell") as HTMLElement | null;
    clickedHour = cellDiv ? Number(cellDiv.dataset.hour) : null;
    markSelectedInPlace(col);
    if (clickedHour != null) {
      hourPicked = true;
      setWeekHour(col, cell, clickedHour); // keyboard continues here
    }
    document.dispatchEvent(
      new CustomEvent("tide:dayclick", { detail: cell.date.toISOString() }),
    );
  });
  // Double click: open the new-event dialog pre-seeded with day + hour.
  col.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".chip")) return;
    const cellDiv = target.closest(".hour-cell") as HTMLElement | null;
    const hour = cellDiv ? Number(cellDiv.dataset.hour) : new Date().getHours();
    selectedDate = startOfDay(cell.date);
    const d = new Date(cell.date);
    d.setHours(hour, 0, 0, 0);
    document.dispatchEvent(
      new CustomEvent("tide:neweventat", { detail: d.toISOString() }),
    );
  });
  wireDayKeyboard(col, cell); // last: chips must exist to set their tab stops
  return col;
}

// ---------------------------------------------------------------------------
// Keyboard model for the grid (PRODUCT.md: everything doable without a
// mouse). One day is the tab stop: the selected day. Left/Right move one
// day. Up/Down move one week in month view and one hour in week view; the
// shown month or week follows when the selection leaves it. Enter/Space
// start a new appointment on that day (week view: at that hour), like a
// double-click. Tab from the day goes to that day's
// appointments only, so the grid is never a long chain of tab stops.
// ---------------------------------------------------------------------------

let focusGridAfterRender = false;
/** Week view: the hour the keyboard points at (Up/Down move it, Enter uses it). */
let weekHour: number = new Date().getHours();
/** True once an hour was picked (click or Up/Down): the slot stays highlighted. */
let hourPicked = false;
/** The day that carries the grid's tab stop in the current render. */
let tabStopDate: Date = startOfDay(new Date());

/**
 * The selected day when it is on screen; otherwise today when on screen;
 * otherwise the first day of the shown month/week. Without this, paging to
 * another month left NO day reachable by Tab.
 */
function chooseTabStop(cells: DayCell[]): Date {
  const inView = (d: Date) => cells.some((c) => sameDay(c.date, d));
  if (inView(selectedDate)) return startOfDay(selectedDate);
  const today = new Date();
  if (inView(today)) return startOfDay(today);
  const first = cells.find((c) => c.inMonth) ?? cells[0]!;
  return startOfDay(first.date);
}

function dayAriaLabel(d: Date): string {
  const text = dayName(d);
  return sameDay(d, new Date()) ? `${text}, today` : text;
}

/** Walk an element tree (works on the real DOM and on test doubles). */
function eachDescendant(el: Element, fn: (child: HTMLElement) => void): void {
  for (const child of Array.from(el.children ?? []) as HTMLElement[]) {
    fn(child);
    eachDescendant(child, fn);
  }
}

function findTabStopDay(root: Element): HTMLElement | null {
  let found: HTMLElement | null = null;
  eachDescendant(root, (c) => {
    if (!found && c.classList?.contains("day-col") && c.tabIndex === 0) found = c;
  });
  return found;
}

function wireDayKeyboard(col: HTMLElement, cell: DayCell): void {
  const isStop = sameDay(cell.date, tabStopDate);
  col.tabIndex = isStop ? 0 : -1;
  // A group, not a button: a button's children are hidden from screen
  // readers, which made every appointment inside the day unreachable.
  col.setAttribute("role", "group");
  col.setAttribute("aria-label", dayLabelFor(cell));
  // Only the selected day's appointments are in the Tab order.
  eachDescendant(col, (c) => {
    if (c.classList?.contains("chip")) c.tabIndex = isStop ? 0 : -1;
  });
  col.addEventListener("keydown", (e) => {
    if (e.target !== col) return; // chips handle their own keys
    const key = (e as KeyboardEvent).key;
    // Week view: Up/Down walk the hours of the focused day (no week jump).
    if (mode === "week" && (key === "ArrowUp" || key === "ArrowDown")) {
      e.preventDefault();
      hourPicked = true;
      setWeekHour(col, cell, Math.min(23, Math.max(0, weekHour + (key === "ArrowUp" ? -1 : 1))));
      return;
    }
    const step =
      key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : key === "ArrowUp" ? -7 : key === "ArrowDown" ? 7 : 0;
    if (step !== 0) {
      e.preventDefault();
      selectedDate = startOfDay(cell.date); // move from the day that has focus
      moveSelection(step);
      return;
    }
    if (key === "Enter" || key === " ") {
      e.preventDefault();
      const d = new Date(cell.date);
      // Week view: the appointment starts at the hour the keyboard points at.
      if (mode === "week") d.setHours(weekHour, 0, 0, 0);
      document.dispatchEvent(new CustomEvent("tide:neweventat", { detail: d.toISOString() }));
    }
  });
}

function hourLabel(h: number): string {
  return formatTimeLabel(`${pad(h)}:00`, getTimeFormat());
}

/** Screen-reader name of a day; in week view it includes the keyboard hour. */
function dayLabelFor(cell: DayCell): string {
  return mode === "week" ? `${dayAriaLabel(cell.date)}, ${hourLabel(weekHour)}` : dayAriaLabel(cell.date);
}

/**
 * Week view: point the keyboard at hour `h` of `col` in place (no redraw):
 * moves the .kb-hour band on every column, renames the focused column so a
 * screen reader announces the new time.
 */
function setWeekHour(col: HTMLElement, cell: DayCell, h: number): void {
  weekHour = h;
  const grid = col.parentElement;
  for (const day of (grid ? Array.from(grid.children ?? []) : [col]) as HTMLElement[]) {
    if (!day.classList?.contains("day-col")) continue;
    eachDescendant(day, (c) => {
      if (!c.classList?.contains("hour-cell")) return;
      const hit = Number(c.dataset.hour) === h;
      c.classList.toggle("kb-hour", hit);
      c.classList.toggle("picked-band", hourPicked && hit && day === col);
    });
  }
  col.setAttribute("aria-label", dayLabelFor(cell));
}

/** Week view click: move the selected-day outline in place (no redraw). */
function markSelectedInPlace(col: HTMLElement): void {
  const grid = col.parentElement;
  for (const day of (grid ? Array.from(grid.children ?? []) : [col]) as HTMLElement[]) {
    if (day.classList?.contains("day-col")) day.classList.toggle("day-selected", day === col);
  }
}

/**
 * Review r1 M4: when the appointment dialog closes and focus has nowhere to
 * go (the day that opened it was replaced by a redraw), return it to the
 * grid's tab stop instead of leaving it on the page body.
 */
export function returnFocusToGridIfLost(): void {
  if (typeof document === "undefined") return;
  // Review r2 N1: no flag for a later redraw here (a stale flag stole focus
  // from the toolbar). If focus is lost, take it now; a redraw that follows
  // a Save then sees focus inside the grid and keeps it there.
  const active = (document as Document).activeElement;
  if (active && active !== (document as Document).body) return;
  const root = document.getElementById("calendar-grid");
  if (isPhone()) {
    // Phone: the selected day's cell, else the period label (DC-29 4.21c).
    const target = (root?.querySelector(".pday-selected") ?? document.getElementById("cal-label")) as HTMLElement | null;
    target?.focus?.({ preventScroll: true });
    return;
  }
  if (root) findTabStopDay(root)?.focus({ preventScroll: true }); // r3 n1: keep the scroll position
}

/** Make `col` the grid's only day tab stop without a redraw (week view click). */
function makeTabStop(col: HTMLElement): void {
  const grid = col.parentElement;
  if (grid) {
    for (const day of Array.from(grid.children ?? []) as HTMLElement[]) {
      if (!day.classList?.contains("day-col")) continue;
      const on = day === col;
      day.tabIndex = on ? 0 : -1;
      eachDescendant(day, (c) => {
        if (c.classList?.contains("chip")) c.tabIndex = on ? 0 : -1;
      });
    }
  }
  col.focus();
}

function moveSelection(days: number): void {
  selectedDate = startOfDay(addDays(selectedDate, days));
  const shown = mode === "month" ? monthGrid() : weekCells();
  const first = shown[0]!.date;
  const last = shown[shown.length - 1]!.date;
  if (selectedDate < startOfDay(first) || selectedDate > startOfDay(last)) {
    current = mode === "month" ? startOfMonth(selectedDate) : new Date(selectedDate);
  }
  focusGridAfterRender = true;
  void render();
  document.dispatchEvent(new CustomEvent("tide:dayclick", { detail: selectedDate.toISOString() }));
}

function weekCells(): DayCell[] {
  const ws = startOfWeek(current);
  return Array.from({ length: 7 }, (_, i) => ({
    date: addDays(ws, i),
    inMonth: true,
  }));
}

// Event click hook — wired by dialog.ts via tide:eventclick listener.
function onEventClick(ev: CalendarEvent): void {
  document.dispatchEvent(
    new CustomEvent("tide:eventclick", { detail: ev }),
  );
}

// ---------------------------------------------------------------------------
// Phone form (DC-29 4.4 to 4.8, 4.18): the same data as above, drawn as a month
// of marks plus a day list, or a week strip plus seven day sections.
// ---------------------------------------------------------------------------

async function renderPhone(root: HTMLElement): Promise<void> {
  const seq = ++renderSeq;
  const days = mode === "month" ? phoneMonthDays(current) : phoneWeekDays(current);
  let rangeStart = days[0]!;
  let rangeEnd = addDays(days[days.length - 1]!, 1);
  if (mode === "month") {
    // The coming-up list may reach past the grid (and the selected day may lie before it).
    const listEnd = addDays(startOfDay(selectedDate), comingUpOn() ? comingUpDays : 1);
    if (listEnd > rangeEnd) rangeEnd = listEnd;
    if (selectedDate < rangeStart) rangeStart = startOfDay(selectedDate);
  }
  const [baseEvents, series, pairedCount] = await Promise.all([
    eventsForRange(rangeStart, rangeEnd),
    seriesByBaseEvent(),
    phoneHooks ? phoneHooks.pairedCount().catch(() => -1) : Promise.resolve(-1),
  ]);
  if (seq !== renderSeq) return; // the user moved on while the data loaded
  seriesLookup = series;
  const events = expandSeriesEvents(baseEvents, seriesRowsCache, rangeStart, rangeEnd);
  const scrollBox = root.closest("main");
  const scrollTop = scrollBox?.scrollTop ?? 0;
  const refocus = phoneFocusKey(root);

  const today = new Date();
  root.classList.remove("week");
  root.classList.add("phone-body");
  root.replaceChildren();
  buildPhoneBody(root, {
    mode,
    current,
    selected: selectedDate,
    today,
    events,
    series,
    occurrenceOf,
    fmtTime,
    editingOff: isEditingOff(),
    editingOffReason: EDITING_OFF_LINE,
    comingUpDays: comingUpOn() ? comingUpDays : 0,
    pairedCount,
    firstStartCardHidden: lsRead(FIRST_START_KEY) === "1",
    iconRepeat: ICON_REPEAT,
    iconEdited: ICON_EDITED,
    select: phoneSelect,
    // A tap opens the read-only details sheet (DC-29 4.9); its Edit button fires tide:eventclick.
    open: (ev) => document.dispatchEvent(new CustomEvent("tide:eventdetails", { detail: ev })),
    newEvent: () => document.getElementById("btn-new")?.click(),
    showMore: () => {
      comingUpDays += COMING_UP_STEP_DAYS;
      void render();
    },
    pairDevice: () => document.getElementById("btn-devices")?.click(),
    hideFirstStartCard: () => {
      lsWrite(FIRST_START_KEY, "1");
      document.getElementById("first-start-card")?.remove();
    },
  });

  const label = periodLabel(mode, current, today);
  const labelEl = document.getElementById("cal-label")!;
  labelEl.textContent = label.text;
  labelEl.setAttribute("aria-label", label.full);
  const noun = mode === "month" ? "month" : "week";
  document.getElementById("btn-prev")?.setAttribute("aria-label", `Previous ${noun}`);
  document.getElementById("btn-next")?.setAttribute("aria-label", `Next ${noun}`);

  selectedEvent = null; // no selection highlight on the phone: a tap opens (DC-29 4.7d)
  if (scrollBox) scrollBox.scrollTop = scrollTop;
  // A redraw gives focus back to the very element that had it, and never moves it elsewhere (DC-29 4.21).
  if (refocus) (root.querySelector(refocus) as HTMLElement | null)?.focus({ preventScroll: true });
  // The paired-device question doubles as "is the background service up yet?". Just after a start it is not, and
  // the lists above came back empty: draw again a few times until it answers.
  if (pairedCount === -1 && phoneHooks && phoneRetries < PHONE_RETRY_MAX) {
    phoneRetries++;
    setTimeout(() => {
      if (seq === renderSeq) void render();
    }, PHONE_RETRY_MS);
  } else if (pairedCount !== -1) {
    phoneRetries = 0;
  }
  document.dispatchEvent(new CustomEvent("tide:rendered"));
}
const PHONE_RETRY_MAX = 6;
const PHONE_RETRY_MS = 2000;
let phoneRetries = 0;

/** A selector that finds, after a redraw, the element of the body that has focus now (null when none has). */
function phoneFocusKey(root: HTMLElement): string | null {
  const a = document.activeElement as HTMLElement | null;
  if (!a || a === root || !root.contains(a)) return null;
  const el = a.closest("button");
  if (!el) return null;
  const q = (v: string): string => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : v.replace(/["\\\]]/g, "\\$&"));
  if (el.dataset.date) return `.pday[data-date="${q(el.dataset.date)}"]`;
  if (el.dataset.eventId) {
    // An appointment past midnight has a row on two days: keep the day too, or focus lands on the other one.
    const sec = el.closest("section.day-section");
    const row = `.day-row[data-event-id="${q(el.dataset.eventId)}"]`;
    return sec?.id ? `#${q(sec.id)} ${row}` : row;
  }
  for (const c of ["coming-up-more", "day-empty-new"]) if (el.classList.contains(c)) return `.${c}`;
  return null;
}

function phoneSelect(d: Date): void {
  selectedDate = startOfDay(d);
  comingUpDays = COMING_UP_STEP_DAYS;
  // A day of the neighbouring month shows that month; the day stays selected.
  if (mode === "month" && (d.getMonth() !== current.getMonth() || d.getFullYear() !== current.getFullYear())) {
    current = startOfMonth(d);
  }
  void render().then(() => {
    const sec = document.getElementById(`phone-day-${dayKey(selectedDate)}`);
    sec?.scrollIntoView?.({ block: mode === "week" ? "start" : "nearest" });
  });
  document.dispatchEvent(new CustomEvent("tide:dayclick", { detail: selectedDate.toISOString() }));
}
