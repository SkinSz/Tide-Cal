// Phone form of the calendar body (DC-29 4.5 to 4.7, 4.18): month grid of
// marks with a "coming up" list under it, and the week as a strip plus seven
// day sections. Pure builders: calendar.ts owns the state and the data and
// hands them in; nothing here reads or writes the store.
import type { CalendarEvent } from "./store.ts";
import { recurrenceBadge, type SeriesInfo } from "./recurrence.ts";
import { uiLocale } from "./device-label.ts";
import type { OccurrenceMeta } from "./calendar.ts";
import { addDays, dayName, sameDay, startOfDay, startOfWeek } from "./day_math.ts";

export const COMING_UP_STEP_DAYS = 30;
const MAX_MARKS = 3;
const LETTERS = ["M", "T", "W", "T", "F", "S", "S"];

export interface PhoneState {
  mode: "month" | "week";
  /** The month or the week being shown (any day inside it). */
  current: Date;
  selected: Date;
  today: Date;
  events: CalendarEvent[];
  series: Map<string, SeriesInfo>;
  occurrenceOf: (ev: CalendarEvent) => OccurrenceMeta | undefined;
  fmtTime: (ms: number) => string;
  /** How many days the coming-up list covers, counted from the selected day. */
  comingUpDays: number;
  editingOff: boolean;
  editingOffReason: string;
  /** Paired devices; -1 while unknown (the first-start card then stays away). */
  pairedCount: number;
  firstStartCardHidden: boolean;
  iconRepeat: string;
  iconEdited: string;
  select: (d: Date) => void;
  open: (ev: CalendarEvent) => void;
  newEvent: () => void;
  showMore: () => void;
  pairDevice: () => void;
  hideFirstStartCard: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Whole days from a to b (local midnights, DST safe). */
function daysFrom(a: Date, b: Date): number {
  return Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / 86_400_000);
}

/** Local YYYY-MM-DD (the id of a day section; toISOString would use UTC). */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** "Friday 18 December": weekday and date composed by hand, so a locale's comma after the weekday cannot creep in. */
const weekdayName = (d: Date): string => d.toLocaleDateString(uiLocale(), { weekday: "long" });
const longDay = (d: Date): string =>
  `${weekdayName(d)} ${d.toLocaleDateString(uiLocale(), { day: "numeric", month: "long" })}`;

// --- period label (4.4b) ----------------------------------------------------

export interface PeriodLabel {
  text: string;
  /** Always carries the year (accessible name). */
  full: string;
}

export function periodLabel(mode: "month" | "week", current: Date, today: Date): PeriodLabel {
  const loc = uiLocale();
  if (mode === "month") {
    const full = current.toLocaleDateString(loc, { month: "long", year: "numeric" });
    const text =
      current.getFullYear() === today.getFullYear()
        ? current.toLocaleDateString(loc, { month: "long" })
        : full;
    return { text, full };
  }
  const ws = startOfWeek(current);
  const we = addDays(ws, 6);
  const dm = (d: Date) => d.toLocaleDateString(loc, { day: "numeric", month: "short" });
  const dmy = (d: Date) => d.toLocaleDateString(loc, { day: "numeric", month: "short", year: "numeric" });
  const dmyLong = (d: Date) => d.toLocaleDateString(loc, { day: "numeric", month: "long", year: "numeric" });
  const full = `${dmyLong(ws)} to ${dmyLong(we)}`;
  const y = today.getFullYear();
  const sameMonth = ws.getMonth() === we.getMonth();
  if (ws.getFullYear() === y && we.getFullYear() === y) {
    return { text: `${sameMonth ? ws.getDate() : dm(ws)} – ${dm(we)}`, full };
  }
  if (ws.getFullYear() === we.getFullYear()) {
    return { text: `${sameMonth ? ws.getDate() : dm(ws)} – ${dmy(we)}`, full };
  }
  return { text: `${dmy(ws)} – ${dmy(we)}`, full };
}

// --- the events of one day --------------------------------------------------

function endOfDay(d: Date): Date {
  const c = startOfDay(d);
  c.setHours(23, 59, 59, 999);
  return c;
}

export interface DayItem {
  ev: CalendarEvent;
  /** Shown as a whole-day row: a whole-day appointment, or a long one on a day after its start. */
  banner: boolean;
}

/** The appointments of one day, whole-day first, then start, then end (as the desktop column). */
export function dayItems(events: CalendarEvent[], day: Date): DayItem[] {
  const lo = startOfDay(day).getTime();
  const hi = endOfDay(day).getTime();
  return events
    .filter((e) => e.startMs <= hi && e.endMs - 1 >= lo)
    .map((ev) => ({ ev, banner: ev.allDay || !sameDay(new Date(ev.startMs), day) }))
    .sort((a, b) => Number(b.banner) - Number(a.banner) || a.ev.startMs - b.ev.startMs || a.ev.endMs - b.ev.endMs);
}

// --- day cell (month) and strip cell (week) ---------------------------------

function cellName(day: Date, count: number, today: Date, selected: Date): string {
  const text = dayName(day);
  const n = count === 0 ? "no appointments" : count === 1 ? "1 appointment" : `${count} appointments`;
  return `${text}, ${n}${sameDay(day, today) ? ", today" : ""}${sameDay(day, selected) ? ", selected" : ""}`;
}

function marks(items: DayItem[]): HTMLElement {
  const box = el("span", "pday-marks");
  box.setAttribute("aria-hidden", "true");
  for (const it of items.slice(0, MAX_MARKS)) box.appendChild(el("span", it.banner ? "mark mark-bar" : "mark mark-dot"));
  if (items.length > MAX_MARKS) box.appendChild(el("span", "mark-more", "+"));
  return box;
}

function dayCell(day: Date, st: PhoneState, inMonth: boolean, strip: boolean): HTMLElement {
  const items = dayItems(st.events, day);
  const b = el("button", "pday");
  b.type = "button";
  b.dataset.date = dayKey(day);
  if (!inMonth) b.classList.add("pday-out");
  if (sameDay(day, st.today)) b.classList.add("pday-today");
  if (sameDay(day, st.selected)) b.classList.add("pday-selected");
  b.setAttribute("aria-label", cellName(day, items.length, st.today, st.selected));
  if (strip) {
    const wd = el("span", "pday-wd", LETTERS[(day.getDay() + 6) % 7]);
    wd.setAttribute("aria-hidden", "true");
    b.appendChild(wd);
  }
  b.appendChild(el("span", "pday-num", String(day.getDate())));
  b.appendChild(marks(items));
  b.addEventListener("click", () => st.select(day));
  return b;
}

function weekdayHead(): HTMLElement {
  const head = el("div", "phone-weekdays");
  head.setAttribute("aria-hidden", "true");
  for (const l of LETTERS) head.appendChild(el("span", "phone-weekday", l));
  return head;
}

// --- day list rows (4.7a) ---------------------------------------------------

function dayRow(it: DayItem, st: PhoneState): HTMLElement {
  const { ev } = it;
  const row = el("button", it.banner ? "day-row day-row-allday" : "day-row");
  row.type = "button";
  row.dataset.eventId = ev.id;
  row.appendChild(el("span", "day-row-time", it.banner ? "All day" : st.fmtTime(ev.startMs)));
  const main = el("span", "day-row-main");
  main.appendChild(el("span", "day-row-title", ev.title));
  const info = st.series.get(ev.id);
  if (info) {
    const badge = recurrenceBadge(info);
    const occ = st.occurrenceOf(ev);
    const sub = el("span", "day-row-sub");
    const glyph = el("span", "recurrence-glyph");
    glyph.innerHTML = st.iconRepeat;
    sub.appendChild(glyph);
    if (occ ? occ.edited : badge.hasOverride) {
      const mk = el("span", "override-marker");
      mk.innerHTML = st.iconEdited;
      sub.appendChild(mk);
    }
    sub.appendChild(el("span", "day-row-sub-text", badge.tooltip));
    main.appendChild(sub);
  }
  row.appendChild(main);
  row.addEventListener("click", () => st.open(ev));
  return row;
}

function heading(day: Date, today: Date): HTMLElement {
  const d = daysFrom(today, day);
  const text = d === 0 ? `Today – ${longDay(day)}` : d === 1 ? `Tomorrow – ${longDay(day)}` : longDay(day);
  const h = el("h2", d === 0 ? "day-heading day-heading-today" : "day-heading", text);
  return h;
}

function daySection(day: Date, items: DayItem[], st: PhoneState, emptyText: string, withNewButton: boolean): HTMLElement {
  const sec = el("section", "day-section");
  sec.id = `phone-day-${dayKey(day)}`;
  sec.appendChild(heading(day, st.today));
  if (items.length === 0) {
    sec.appendChild(el("p", "day-empty muted", emptyText));
    if (withNewButton) {
      const nb = el("button", "day-empty-new", "New event");
      nb.type = "button";
      if (st.editingOff) {
        nb.disabled = true; // same rule as the New control (4.18c); the reason is the line in the attention row
        nb.title = st.editingOffReason;
      }
      nb.addEventListener("click", () => st.newEvent());
      sec.appendChild(nb);
    }
    return sec;
  }
  const list = el("div", "day-list");
  for (const it of items) list.appendChild(dayRow(it, st));
  sec.appendChild(list);
  return sec;
}

// --- coming up (4.7f) -------------------------------------------------------

function comingUp(st: PhoneState): HTMLElement {
  const box = el("div", "coming-up");
  for (let i = 0; i < Math.max(1, st.comingUpDays); i++) {
    const day = addDays(startOfDay(st.selected), i);
    const items = dayItems(st.events, day);
    if (i > 0 && items.length === 0) continue;
    box.appendChild(daySection(day, items, st, `Nothing planned for ${longDay(day)}.`, true));
  }
  if (st.comingUpDays === 0) return box; // switched off in Options: the selected day only
  const until = addDays(startOfDay(st.selected), st.comingUpDays - 1);
  // The year appears when the date is in another year than today (the same rule as the period label).
  const untilText = until.toLocaleDateString(uiLocale(), {
    day: "numeric",
    month: "long",
    ...(until.getFullYear() === st.today.getFullYear() ? {} : { year: "numeric" }),
  });
  box.appendChild(el("p", "coming-up-end muted", `Nothing else planned until ${untilText}.`));
  const more = el("button", "coming-up-more", `Show the next ${COMING_UP_STEP_DAYS} days`);
  more.type = "button";
  more.addEventListener("click", () => st.showMore());
  box.appendChild(more);
  return box;
}

function firstStartCard(st: PhoneState): HTMLElement {
  const card = el("div", "first-start-card");
  card.id = "first-start-card";
  card.appendChild(el("p", "", "Your appointments stay on this phone until you pair another device."));
  const row = el("div", "first-start-actions");
  const pair = el("button", "", "Pair a device");
  pair.type = "button";
  pair.addEventListener("click", () => st.pairDevice());
  const later = el("button", "", "Not now");
  later.type = "button";
  later.addEventListener("click", () => st.hideFirstStartCard());
  row.append(pair, later);
  card.appendChild(row);
  return card;
}

// --- the body ---------------------------------------------------------------

/** 42 days (six weeks) from the Monday on or before the 1st. */
export function phoneMonthDays(current: Date): Date[] {
  const first = startOfDay(current);
  first.setDate(1);
  const start = startOfWeek(first);
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

export function phoneWeekDays(current: Date): Date[] {
  const ws = startOfWeek(current);
  return Array.from({ length: 7 }, (_, i) => addDays(ws, i));
}

/** Fills `root` (emptied by the caller) with the month or week body. */
export function buildPhoneBody(root: HTMLElement, st: PhoneState): void {
  if (st.mode === "month") {
    root.appendChild(weekdayHead());
    const grid = el("div", "phone-grid");
    for (const d of phoneMonthDays(st.current)) grid.appendChild(dayCell(d, st, d.getMonth() === st.current.getMonth(), false));
    root.appendChild(grid);
    root.appendChild(comingUp(st));
    if (st.pairedCount === 0 && !st.firstStartCardHidden) root.appendChild(firstStartCard(st));
    return;
  }
  const strip = el("div", "phone-strip");
  for (const d of phoneWeekDays(st.current)) strip.appendChild(dayCell(d, st, true, true));
  root.appendChild(strip);
  const sections = el("div", "week-sections");
  for (const d of phoneWeekDays(st.current)) {
    sections.appendChild(daySection(d, dayItems(st.events, d), st, "Nothing planned.", false));
  }
  root.appendChild(sections);
}
