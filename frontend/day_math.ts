// Small date helpers shared by the desktop grid (calendar.ts) and the phone body (calendar_phone.ts).
// A leaf module: it imports nothing from the calendar, so neither side needs the other at load time.
import { uiLocale } from "./device-label.ts";

export function startOfDay(d: Date): Date {
  const c = new Date(d);
  c.setHours(0, 0, 0, 0);
  return c;
}

/** Monday-based week start. */
export function startOfWeek(d: Date): Date {
  const c = startOfDay(d);
  const dow = (c.getDay() + 6) % 7; // Mon=0..Sun=6
  c.setDate(c.getDate() - dow);
  return c;
}

export function addDays(d: Date, n: number): Date {
  const c = new Date(d);
  c.setDate(c.getDate() + n);
  return c;
}

export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "Friday 18 December 2026": the spoken name of a day (DC-29 4.5e), the base of every day label. */
export function dayName(d: Date): string {
  return d.toLocaleDateString(uiLocale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}
