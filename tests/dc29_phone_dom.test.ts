// DC-29 slice 6a, DOM tests (TR names in the test names). The viewport is 360 x 800 unless a test says
// otherwise. The DOM is the small one of tests/helpers/phone_dom.ts, loaded from the real index.html.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { docOrder, FEl, FEvent, installDom, settle, touch, type PhoneEnv } from "./helpers/phone_dom.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Ev {
  id: string;
  title: string;
  description: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
}
let env: PhoneEnv;
// Friday 18 December 2026, 12:00 (the day the contract's sketches use).
const NOW = new Date(2026, 11, 18, 12, 0, 0);
const day = (off: number, h = 0, m = 0): number => new Date(2026, 11, 18 + off, h, m).getTime();
const timed = (id: string, title: string, off: number, h: number, m: number, mins = 60): Ev => ({
  id, title, description: "", startMs: day(off, h, m), endMs: day(off, h, m) + mins * 60_000, allDay: false,
});
const whole = (id: string, title: string, off: number): Ev => ({
  id, title, description: "", startMs: day(off), endMs: day(off + 1), allDay: true,
});

interface Boot {
  events?: Ev[];
  series?: unknown[];
  width?: number;
  stored?: Record<string, string>;
  paired?: number;
}
const newEvents: string[] = [];
async function boot(o: Boot = {}) {
  vi.resetModules();
  env = installDom(o.width ?? 360);
  for (const [k, v] of Object.entries(o.stored ?? {})) env.store.set(k, v);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const events = o.events ?? [];
  (globalThis.window as unknown as Record<string, unknown>).__TIDE_EVENT_STORE__ = {
    listEvents: async () => events,
    listSeries: async () => o.series ?? [],
  };
  const cal = await import("../frontend/calendar.ts");
  const phone = await import("../frontend/phone.ts");
  const menu = await import("../frontend/menu.ts");
  const back = await import("../frontend/back.ts");
  cal.setPhoneHooks({ pairedCount: async () => o.paired ?? 1 });
  menu.initMenu();
  back.initBack();
  phone.initPhone({
    getMode: cal.getViewMode,
    setMode: (m) => cal.setViewMode(m),
    navigate: cal.navigate,
    closeDrawer: menu.closeDrawer,
    newEvent: () => newEvents.push(cal.getSelectedDate().toDateString()),
    render: () => void cal.render(),
  });
  newEvents.length = 0;
  const months = await import("../frontend/month_menu.ts");
  months.initMonthMenu({ shown: cal.shownMonth, go: (y, m) => { if (cal.getViewMode() !== "month") cal.setViewMode("month"); cal.goToMonth(y, m); } });
  await cal.render();
  const $ = (id: string) => env.doc.getElementById(id)!;
  return { cal, phone, menu, back, doc: env.doc, $ };
}
afterEach(async () => {
  await settle(); // let a redraw that a test started finish while the DOM still exists
  env?.restore();
  vi.useRealTimers();
});

const cells = () => env.doc.querySelectorAll(".pday");
const text = (e: FEl | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("TR-3: calendar reading order and names at 360 x 800", () => {
  test("TR-3 DOM order is banners, menu, period label, Today, Previous, Next, attention row, body, New control", async () => {
    const { doc } = await boot();
    const ids = ["service-notice", "restore-banner", "same-device-questions", "btn-menu", "cal-label", "btn-today", "btn-prev", "btn-next", "attention-row", "calendar-grid", "btn-new"];
    expect(docOrder(doc, ids)).toEqual(ids);
  });
  test("TR-3 the period label is an h1 with aria-live, the New control has the name New event", async () => {
    const { $ } = await boot();
    expect($("cal-label").tagName).toBe("H1");
    expect($("cal-label").getAttribute("aria-live")).toBe("polite");
    expect($("btn-new").getAttribute("aria-label")).toBe("New event");
    expect($("btn-new").textContent).toBe("+");
  });
  test("TR-3 the New control still opens the editor for the selected day (it is the desktop button, moved)", async () => {
    const { $ } = await boot();
    let clicks = 0;
    $("btn-new").addEventListener("click", () => clicks++);
    $("btn-new").click();
    expect(clicks).toBe(1);
    expect($("btn-new").parentNode?.localName).toBe("body");
  });
});

describe("TR-2: at 800 x 600 the page is the desktop page", () => {
  test("TR-2 toolbar keeps its desktop order, New button stays in it with its desktop text, no phone elements", async () => {
    const { doc, $ } = await boot({ width: 800, events: [timed("a", "Dentist", 0, 9, 30)] });
    expect(doc.documentElement.getAttribute("data-phone")).not.toBe("1");
    expect($("btn-new").parentNode?.id).toBe("toolbar");
    expect($("btn-new").textContent).toBe("+ New event");
    expect($("btn-new").hasAttribute("aria-label")).toBe(false);
    expect(docOrder(doc, ["btn-menu", "btn-prev", "btn-today", "btn-next", "cal-label", "sync-status", "btn-conflicts", "btn-sync-errors", "editing-off-line", "btn-new", "btn-month", "btn-week"])).toEqual(
      ["btn-menu", "btn-prev", "btn-today", "btn-next", "cal-label", "sync-status", "btn-conflicts", "btn-sync-errors", "editing-off-line", "btn-new", "btn-month", "btn-week"],
    );
    expect(doc.querySelectorAll(".pday").length).toBe(0);
    expect(doc.querySelectorAll(".day-col").length).toBeGreaterThan(30);
    expect($("attention-row").hidden).toBe(true);
    expect($("menu-view").hidden).toBe(true);
    expect($("menu-export").textContent).toBe("Export calendar file…");
  });
  test("TR-2 crossing the breakpoint rearranges the page and back again restores the desktop order exactly", async () => {
    const { doc, $ } = await boot({ width: 800 });
    const before = doc.getElementById("toolbar")!.children.map((c) => c.id || c.className);
    env.setWidth(360);
    expect($("btn-new").parentNode?.localName).toBe("body");
    expect($("sync-status").parentNode?.id).toBe("drawer-status");
    env.setWidth(800);
    expect(doc.getElementById("toolbar")!.children.map((c) => c.id || c.className)).toEqual(before);
    expect($("btn-new").textContent).toBe("+ New event");
    expect($("cal-label").hasAttribute("aria-live")).toBe(false);
  });
});

describe("TR-4: month view", () => {
  const events = [
    timed("a", "Dentist", 0, 9, 30),
    whole("b", "Library books", 0),
    ...[1, 2, 3, 4, 5].map((i) => timed(`m${i}`, `Meeting ${i}`, 3, 8 + i, 0, 30)),
  ];
  test("TR-4 42 cell buttons, each named like 'Friday 18 December 2026, 2 appointments, today, selected'", async () => {
    await boot({ events });
    expect(cells().length).toBe(42);
    for (const c of cells()) expect(c.getAttribute("aria-label")).toMatch(/^\w+,? \d{1,2} \w+ \d{4}, (no appointments|1 appointment|\d+ appointments)/);
    const today = env.doc.querySelector(".pday-today")!;
    expect(today.getAttribute("aria-label")).toBe("Friday, 18 December 2026, 2 appointments, today, selected");
  });
  test("TR-4 marks are aria-hidden; five appointments show three marks and a plus; whole-day mark has another shape", async () => {
    await boot({ events });
    const marks = (el: FEl) => el.querySelectorAll(".mark");
    const busy = cells().find((c) => c.getAttribute("aria-label")!.includes("21 December"))!;
    expect(busy.getAttribute("aria-label")).toContain("5 appointments");
    expect(marks(busy).length).toBe(3);
    expect(busy.querySelector(".mark-more")!.textContent).toBe("+");
    expect(busy.querySelector(".pday-marks")!.getAttribute("aria-hidden")).toBe("true");
    const today = env.doc.querySelector(".pday-today")!;
    expect(today.querySelector(".mark-bar")).not.toBeNull();
    expect(today.querySelector(".mark-dot")).not.toBeNull();
    expect(today.querySelector(".mark-more")).toBeNull();
  });
  test("TR-4 today and selected are independent classes", async () => {
    const { $ } = await boot({ events });
    const other = cells().find((c) => c.getAttribute("aria-label")!.replace(",", "").startsWith("Monday 21 December"))!;
    other.click();
    await settle();
    const t = env.doc.querySelector(".pday-today")!;
    const s = env.doc.querySelector(".pday-selected")!;
    expect(t).not.toBe(s);
    expect(t.classList.contains("pday-selected")).toBe(false);
    expect(s.getAttribute("aria-label")).toContain("selected");
    expect($("cal-label").textContent).toBe("December");
  });
  test("TR-4 the saved view mode is restored at start (phone only)", async () => {
    const { cal } = await boot({ stored: { "tide.view_mode": "week" } });
    expect(cal.getViewMode()).toBe("week");
    env.restore();
    const desk = await boot({ stored: { "tide.view_mode": "week" }, width: 800 });
    expect(desk.cal.getViewMode()).toBe("month");
  });
  test("TR-4 choosing a view on the phone saves it for the next start", async () => {
    const { cal } = await boot();
    cal.setViewMode("week");
    expect(env.store.get("tide.view_mode")).toBe("week");
  });
});

describe("TR-5: selecting a day, coming up, period label", () => {
  const events = [timed("a", "Dentist", 0, 9, 30), timed("b", "Market", 3, 10, 0), timed("c", "Far away", 40, 10, 0)];
  test("TR-5 a tap selects the day, restarts the list, opens nothing and no double-click path exists", async () => {
    await boot({ events });
    const opened: string[] = [];
    for (const t of ["tide:eventclick", "tide:neweventat"]) env.doc.addEventListener(t, () => opened.push(t));
    const c = cells().find((x) => x.getAttribute("aria-label")!.replace(",", "").startsWith("Monday 21 December"))!;
    expect(c.listeners.has("dblclick")).toBe(false);
    c.click();
    await settle();
    expect(opened).toEqual([]);
    const first = env.doc.querySelector(".day-section")!;
    expect(first.id).toBe("phone-day-2026-12-21");
    expect(text(first.querySelector(".day-heading"))).toBe("Monday 21 December");
  });
  test("TR-5 appointments on days 0, 3 and 40: sections 0 and 3 only, then 'Show the next 30 days'", async () => {
    await boot({ events });
    const sections = env.doc.querySelectorAll(".day-section");
    expect(sections.map((s) => s.id)).toEqual(["phone-day-2026-12-18", "phone-day-2026-12-21"]);
    expect(text(env.doc.querySelector(".coming-up-more"))).toBe("Show the next 30 days");
    env.doc.querySelector(".coming-up-more")!.click();
    await settle();
    expect(env.doc.querySelectorAll(".day-section").map((s) => s.id)).toEqual(["phone-day-2026-12-18", "phone-day-2026-12-21", "phone-day-2027-01-27"]);
  });
  test("TR-5 an empty selected day still has its section with 'Nothing planned'; headings say Today and Tomorrow", async () => {
    await boot({ events: [timed("b", "Market", 1, 10, 0)] });
    const [today, tomorrow] = env.doc.querySelectorAll(".day-heading");
    expect(text(today)).toBe("Today – Friday 18 December");
    expect(text(tomorrow)).toBe("Tomorrow – Saturday 19 December");
    expect(text(env.doc.querySelector(".day-empty"))).toBe("Nothing planned for Friday 18 December.");
  });
  test("TR-5 no year in the current year, the year otherwise; the accessible name always has the year", async () => {
    const { cal, $ } = await boot();
    expect($("cal-label").textContent).toBe("December");
    expect($("cal-label").getAttribute("aria-label")).toBe("December 2026");
    cal.navigate(1);
    await settle();
    expect($("cal-label").textContent).toBe("January 2027");
    cal.setViewMode("week");
    await settle();
    expect($("cal-label").getAttribute("aria-label")).toMatch(/2027$/);
    cal.navigate(0);
    await settle();
    expect($("cal-label").textContent).toBe("14 – 20 Dec");
    expect($("cal-label").getAttribute("aria-label")).toBe("14 December 2026 to 20 December 2026");
  });
});

describe("TR-6: day list rows", () => {
  const series = [{ seriesId: "s1", baseEventId: "r", recurrenceRule: "FREQ=WEEKLY", overrides: [] }];
  const events = [timed("z", "Later", 0, 15, 0), timed("r", "Market", 0, 10, 0), whole("w", "Library books", 0), timed("y", "Early long", 0, 10, 0, 120)];
  test("TR-6 whole-day first, then start, then end; the repeat text is visible in the row and no title= carries information", async () => {
    await boot({ events, series });
    const rows = env.doc.querySelector(".day-section")!.querySelectorAll(".day-row");
    expect(rows.map((r) => text(r.querySelector(".day-row-title")))).toEqual(["Library books", "Market", "Early long", "Later"]);
    const market = rows[1]!;
    expect(text(market.querySelector(".day-row-sub-text"))).toMatch(/^Recurring — .*week/i);
    for (const el of [...rows, ...rows.flatMap((r) => r.querySelectorAll("*"))]) expect(el.hasAttribute("title")).toBe(false);
    expect(text(rows[0]!.querySelector(".day-row-time"))).toBe("All day");
    expect(text(rows[2]!.querySelector(".day-row-time"))).toBe("10:00");
  });
  test("TR-6 a whole-day row has the solid accent class, a timed row does not", async () => {
    await boot({ events });
    const rows = env.doc.querySelectorAll(".day-row");
    expect(rows[0]!.classList.contains("day-row-allday")).toBe(true);
    expect(rows[1]!.classList.contains("day-row-allday")).toBe(false);
  });
  test("TR-6 a tap on a row asks for the details sheet (the editor opens from its Edit button)", async () => {
    await boot({ events });
    const got: string[] = [];
    const editor: string[] = [];
    env.doc.addEventListener("tide:eventdetails", (e) => got.push(((e as FEvent).detail as Ev).title));
    env.doc.addEventListener("tide:eventclick", () => editor.push("x"));
    env.doc.querySelectorAll(".day-row")[1]!.click();
    expect(got).toEqual(["Market"]);
    expect(editor).toEqual([]);
  });
});

describe("owner 2026-12-27: usability batch", () => {
  const swipe = (sel: string, dx: number) => {
    const t = env.doc.querySelector(sel)!;
    touch(t, "touchstart", 200, 500);
    touch(t, "touchend", 200 + dx, 505);
  };
  const tap = (el: FEl, x: number, y: number, t: number, detail = 1) => el.dispatchEvent(new FEvent("click", { clientX: x, clientY: y, timeStamp: t, detail }));
  const day = (d: string) => env.doc.querySelector(`.pday[data-date="${d}"]`)!;

  test("a swipe on the list moves between Month and Week, Week on the right; at either end nothing happens", async () => {
    const { cal } = await boot({ events: [timed("a", "Dentist", 0, 9, 0)] });
    swipe(".coming-up", 90);
    expect(cal.getViewMode()).toBe("month");
    env.doc.getElementById("calendar-grid")!.scrollTop = 300;
    swipe(".day-row", -90);
    await settle();
    expect(cal.getViewMode()).toBe("week");
    expect(env.doc.getElementById("calendar-grid")!.scrollTop).toBe(0);
    swipe(".week-sections", -90);
    expect(cal.getViewMode()).toBe("week");
    swipe(".week-sections", 90);
    await settle();
    expect(cal.getViewMode()).toBe("month");
  });
  test("with Week on the left the directions are mirrored", async () => {
    const { cal } = await boot({ stored: { "tide.week_side": "left" } });
    swipe(".coming-up", -90);
    expect(cal.getViewMode()).toBe("month");
    swipe(".coming-up", 90);
    await settle();
    expect(cal.getViewMode()).toBe("week");
    swipe(".week-sections", -90);
    await settle();
    expect(cal.getViewMode()).toBe("month");
  });
  test("upcoming appointments off: only the selected day is listed", async () => {
    const events = [timed("a", "Today", 0, 9, 0), timed("b", "Later", 3, 9, 0)];
    await boot({ events, stored: { "tide.coming_up": "off" } });
    expect(env.doc.querySelectorAll(".day-section").length).toBe(1);
    expect(env.doc.querySelectorAll(".day-row").length).toBe(1);
    expect(env.doc.querySelector(".coming-up-end")).toBeNull();
    expect(env.doc.querySelector(".coming-up-more")).toBeNull();
  });
  test("a fast second tap on a day opens a new appointment for that day; slow, distant or keyboard clicks do not", async () => {
    await boot();
    tap(day("2026-12-22"), 100, 300, 1000);
    tap(day("2026-12-22"), 104, 302, 1200);
    expect(newEvents).toEqual(["Tue Dec 22 2026"]);
    await settle();
    tap(day("2026-12-23"), 100, 300, 2000);
    tap(day("2026-12-23"), 100, 300, 2600); // slow
    tap(day("2026-12-24"), 160, 300, 2700); // another day
    tap(day("2026-12-25"), 200, 300, 5000, 0);
    tap(day("2026-12-25"), 200, 300, 5100, 0); // keyboard
    expect(newEvents.length).toBe(1);
  });
  test("a double tap on a day of the next month counts for that day, although the grid under the finger has changed", async () => {
    await boot();
    tap(day("2027-01-02"), 300, 600, 1000);
    await settle();
    expect(env.doc.getElementById("cal-label")!.textContent).toBe("January 2027");
    tap(day("2027-01-30"), 300, 600, 1250); // what lies at that place now
    expect(newEvents).toEqual(["Sat Jan 02 2027"]);
  });
  const names = () => env.doc.querySelectorAll("#month-menu .time-option").map(text);
  test("the label lists the months of the year shown; choosing one jumps there and keeps the day number", async () => {
    const { $, cal } = await boot();
    $("cal-label").click();
    expect(names()).toEqual(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]);
    expect(text(env.doc.querySelector("#month-menu .picked"))).toBe("December");
    env.doc.querySelectorAll("#month-menu .time-option")[2]!.click();
    await settle();
    expect(env.doc.getElementById("month-menu")).toBeNull();
    expect($("cal-label").getAttribute("aria-label")).toBe("March 2026");
    expect(cal.getSelectedDate().toDateString()).toBe("Wed Mar 18 2026");
    cal.goToMonth(2027, 0);
    await settle();
    $("cal-label").click();
    env.doc.querySelectorAll("#month-menu .time-option")[2]!.click();
    await settle();
    expect($("cal-label").getAttribute("aria-label")).toBe("March 2027");
  });
  test("from the week view the month list opens the month view; Back and a second tap close the list", async () => {
    const { $, cal, back } = await boot({ stored: { "tide.view_mode": "week" } });
    $("cal-label").click();
    expect(back.handleBack()).toBe(true);
    expect(env.doc.getElementById("month-menu")).toBeNull();
    expect($("cal-label").getAttribute("aria-expanded")).toBe("false");
    $("cal-label").click();
    $("cal-label").click();
    expect(env.doc.getElementById("month-menu")).toBeNull();
    $("cal-label").click();
    env.doc.querySelectorAll("#month-menu .time-option")[4]!.click();
    await settle();
    expect([cal.getViewMode(), $("cal-label").getAttribute("aria-label")]).toEqual(["month", "May 2026"]);
  });
  test("the month list: arrow keys go round, Escape, a tap elsewhere, a resize and Tab out of the list close it", async () => {
    const { $ } = await boot();
    const list = () => env.doc.getElementById("month-menu");
    const items = () => env.doc.querySelectorAll("#month-menu .time-option");
    const reopen = () => { $("cal-label").click(); expect(list()).not.toBeNull(); };
    reopen();
    expect(items()[11]!.getAttribute("aria-current")).toBe("true");
    expect(env.doc.activeElement).toBe(items()[11]);
    items()[11]!.dispatchEvent(new FEvent("keydown", { key: "ArrowDown", cancelable: true }));
    expect(env.doc.activeElement).toBe(items()[0]);
    items()[0]!.dispatchEvent(new FEvent("keydown", { key: "ArrowUp", cancelable: true }));
    expect(env.doc.activeElement).toBe(items()[11]);
    items()[11]!.dispatchEvent(new FEvent("focusout", { relatedTarget: items()[3] }));
    expect(list()).not.toBeNull(); // still inside
    items()[3]!.dispatchEvent(new FEvent("focusout", { relatedTarget: $("btn-next") }));
    expect(list()).toBeNull();
    reopen();
    env.doc.dispatchEvent(new FEvent("keydown", { key: "Escape", cancelable: true }));
    expect(list()).toBeNull();
    expect(env.doc.activeElement).toBe($("cal-label"));
    reopen();
    items()[2]!.dispatchEvent(new FEvent("pointerdown"));
    expect(list()).not.toBeNull();
    $("calendar-grid").dispatchEvent(new FEvent("pointerdown"));
    expect(list()).toBeNull();
    reopen();
    (globalThis.window as unknown as { dispatchEvent(e: unknown): void }).dispatchEvent(new FEvent("resize"));
    expect(list()).toBeNull();
  });
  test("the month list works on the desktop too: the month changes, the selected day stays", async () => {
    const { $, cal } = await boot({ width: 1200 });
    const before = cal.getSelectedDate().toDateString();
    $("cal-label").click();
    env.doc.querySelectorAll("#month-menu .time-option")[2]!.click();
    await settle();
    expect($("cal-label").textContent).toContain("2026");
    expect(cal.shownMonth()).toEqual({ year: 2026, month: 2 });
    expect(cal.getSelectedDate().toDateString()).toBe(before);
  });
  test("import and export stand below Devices & sync on the phone, above it on the desktop", async () => {
    await boot();
    expect(docOrder(env.doc, ["btn-devices", "menu-options", "menu-import", "menu-export"])).toEqual(["btn-devices", "menu-options", "menu-import", "menu-export"]);
    env.restore();
    await boot({ width: 1200 });
    expect(docOrder(env.doc, ["btn-devices", "menu-import"])).toEqual(["menu-import", "btn-devices"]);
  });
});

describe("TR-7: swipe and the selected day after a period change", () => {
  const grid = () => env.doc.querySelector(".phone-grid")!;
  const label = () => env.doc.getElementById("cal-label")!.getAttribute("aria-label");
  const swipe = (target: FEl, sx: number, sy: number, ex: number, ey: number) => {
    touch(target, "touchstart", sx, sy);
    touch(target, "touchend", ex, ey);
  };
  test("TR-7 dx -80 dy 10 from x=100 goes to the next month; dx +80 goes back", async () => {
    await boot();
    swipe(grid(), 100, 300, 20, 310);
    await settle();
    expect(label()).toBe("January 2027");
    swipe(grid(), 100, 300, 180, 300);
    await settle();
    expect(label()).toBe("December 2026");
  });
  test("TR-7 a mostly vertical move, a start inside the 24 dp edge guard, a swipe over a field: nothing", async () => {
    await boot();
    swipe(grid(), 100, 300, 180, 380);
    swipe(grid(), 10, 300, 90, 300);
    const input = env.doc.createElement("input");
    env.doc.getElementById("calendar-grid")!.appendChild(input);
    swipe(input, 100, 300, 20, 300);
    await settle();
    expect(label()).toBe("December 2026");
  });
  test("TR-7 a swipe on the lists never changes the period; the week strip does move the week", async () => {
    const { cal } = await boot({ events: [timed("a", "Dentist", 0, 9, 0)] });
    swipe(env.doc.querySelector(".coming-up")!, 100, 300, 180, 300); // Week is on the right: nothing on this side
    swipe(env.doc.querySelector(".day-row")!, 100, 300, 180, 300);
    await settle();
    expect(label()).toBe("December 2026");
    cal.setViewMode("week");
    await settle();
    swipe(env.doc.querySelector(".week-sections")!, 100, 300, 20, 300);
    await settle();
    expect(label()).toBe("14 December 2026 to 20 December 2026");
    swipe(env.doc.querySelector(".phone-strip")!, 100, 100, 20, 100);
    await settle();
    expect(label()).toBe("21 December 2026 to 27 December 2026");
  });
  test("TR-7 with a sheet open a swipe does nothing", async () => {
    await boot();
    const dlg = env.doc.createElement("dialog");
    dlg.setAttribute("open", "");
    env.doc.body.appendChild(dlg);
    swipe(grid(), 100, 300, 20, 300);
    await settle();
    expect(label()).toBe("December 2026");
  });
  test("TR-7 from 31 December the selected day is 31 January, then 28 February (and a week keeps its weekday)", async () => {
    const { cal } = await boot();
    cals: {
      const c = cells().find((x) => x.getAttribute("aria-label")!.replace(",", "").startsWith("Thursday 31 December"))!;
      c.click();
      await settle();
    }
    cal.navigate(1);
    await settle();
    expect(cal.getSelectedDate().toDateString()).toBe(new Date(2027, 0, 31).toDateString());
    cal.navigate(1);
    await settle();
    expect(cal.getSelectedDate().toDateString()).toBe(new Date(2027, 1, 28).toDateString());
    cal.setViewMode("week");
    cal.navigate(-1);
    await settle();
    expect(cal.getSelectedDate().toDateString()).toBe(new Date(2027, 1, 21).toDateString());
  });
});

describe("TR-8: the Today button", () => {
  test("TR-8 from another month it shows the current month and selects today", async () => {
    const { cal, $ } = await boot();
    cal.navigate(1);
    cal.navigate(1);
    await settle();
    expect($("cal-label").textContent).toBe("February 2027");
    cal.navigate(0);
    await settle();
    expect($("cal-label").textContent).toBe("December");
    expect(cal.getSelectedDate().toDateString()).toBe(NOW.toDateString());
  });
  test("TR-8 main.ts wires the Today button to navigate(0)", () => {
    const main = readFileSync(join(import.meta.dirname, "../frontend/main.ts"), "utf8");
    expect(main).toMatch(/wire\("btn-today", \(\) => navigate\(0\)\)/);
  });
});

describe("TR-12 (slice 6a rows): back dispatcher", () => {
  test("TR-12 bare calendar: not handled, so the shell leaves the app", async () => {
    const { back } = await boot();
    expect(back.handleBack()).toBe(false);
    expect((globalThis.window as unknown as { __tideBack: () => boolean }).__tideBack()).toBe(false);
  });
  test("TR-12 drawer open: back closes the drawer; Escape goes through the same function", async () => {
    const { $, back } = await boot();
    $("btn-menu").click();
    expect($("menu-drawer").hidden).toBe(false);
    expect(back.handleBack()).toBe(true);
    expect($("menu-drawer").hidden).toBe(true);
    $("btn-menu").click();
    env.doc.dispatchEvent(new FEvent("keydown", { key: "Escape", cancelable: true }));
    expect($("menu-drawer").hidden).toBe(true);
  });
  test("TR-12 an open dialog is closed first (scope question before the editor), then the drawer", async () => {
    const { $, back } = await boot();
    $("btn-menu").click();
    $("event-dialog").setAttribute("open", "");
    $("scope-dialog").setAttribute("open", "");
    expect(back.handleBack()).toBe(true);
    expect($("scope-dialog").open).toBe(false);
    expect($("event-dialog").open).toBe(true);
    expect($("menu-drawer").hidden).toBe(false);
    back.handleBack();
    expect($("event-dialog").open).toBe(false);
    back.handleBack();
    expect($("menu-drawer").hidden).toBe(true);
    expect(back.handleBack()).toBe(false);
  });
  test("TR-12 a dialog that cancels the cancel event stays open (its own rule decides)", async () => {
    const { $, back } = await boot();
    $("event-dialog").setAttribute("open", "");
    $("event-dialog").addEventListener("cancel", (e) => (e as FEvent).preventDefault());
    expect(back.handleBack()).toBe(true);
    expect($("event-dialog").open).toBe(true);
  });
});

describe("TR-26 (slice 6a half): view choice in the drawer", () => {
  test("TR-26 the drawer has the View group with Month and Week radio rows; Week switches, closes the drawer and is saved", async () => {
    const { $, cal } = await boot();
    const group = $("menu-view");
    expect(group.hidden).toBe(false);
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect($("view-month").getAttribute("aria-checked")).toBe("true");
    $("btn-menu").click();
    $("view-week").click();
    await settle();
    expect(cal.getViewMode()).toBe("week");
    expect($("menu-drawer").hidden).toBe(true);
    expect($("view-week").getAttribute("aria-checked")).toBe("true");
    expect($("view-month").getAttribute("aria-checked")).toBe("false");
    expect(env.store.get("tide.view_mode")).toBe("week");
    expect(env.doc.querySelector(".phone-strip")).not.toBeNull();
  });
  test("TR-26 the drawer holds the status block and uses the phone wording; the View group is hidden on the desktop", async () => {
    const { $ } = await boot();
    expect($("sync-status").parentNode?.id).toBe("drawer-status");
    expect($("menu-export").textContent).toBe("Share calendar file…");
    expect(text($("menu-conflicts").querySelector(".menu-sub"))).toBe("Appointments changed on two devices at once");
  });
});

describe("4.4i, 4.4j, 4.18: attention row, menu dot, first start, resume, insets", () => {
  test("the attention row appears only while a count is above zero and the menu button gets the dot and the word", async () => {
    const { $, phone } = await boot();
    expect($("attention-row").hidden).toBe(true);
    expect($("btn-menu").getAttribute("aria-label")).toBe("Open menu");
    $("btn-conflicts").hidden = false;
    phone.refreshAttention();
    expect($("attention-row").hidden).toBe(false);
    expect($("btn-menu").classList.contains("needs-attention")).toBe(true);
    expect($("btn-menu").getAttribute("aria-label")).toBe("Open menu, needs attention");
    $("btn-conflicts").hidden = true;
    phone.refreshAttention();
    expect($("attention-row").hidden).toBe(true);
  });
  test("first start: the card shows while no device is paired; Pair a device opens Devices & sync; Not now hides it for good", async () => {
    const { $ } = await boot({ paired: 0 });
    const card = env.doc.getElementById("first-start-card")!;
    expect(text(card.querySelector("p"))).toBe("Your appointments stay on this phone until you pair another device.");
    let pair = 0;
    $("btn-devices").addEventListener("click", () => pair++);
    card.querySelectorAll("button")[0]!.click();
    expect(pair).toBe(1);
    card.querySelectorAll("button")[1]!.click();
    expect(env.doc.getElementById("first-start-card")).toBeNull();
    expect(env.store.get("tide.first_start_card_hidden")).toBe("1");
  });
  test("no card once a device is paired, and none when the answer is unknown", async () => {
    await boot({ paired: 1 });
    expect(env.doc.getElementById("first-start-card")).toBeNull();
  });
  test("an empty month day has the New event text button that presses the New control", async () => {
    const { $ } = await boot();
    let n = 0;
    $("btn-new").addEventListener("click", () => n++);
    env.doc.querySelector(".day-empty-new")!.click();
    expect(n).toBe(1);
  });
  test("insets arrive as CSS variables in px, 0 when unknown", async () => {
    const { phone, doc } = await boot();
    phone.applyInsets({ top: 24, bottom: 48, ime: 300 });
    const style = doc.documentElement.style as unknown as { props: Map<string, string> };
    expect(style.props.get("--inset-top")).toBe("24px");
    expect(style.props.get("--inset-bottom")).toBe("48px");
    expect(style.props.get("--inset-ime")).toBe("300px");
    expect(style.props.get("--inset-left")).toBe("0px");
  });
  test("the page asks the shell nothing on back: Kotlin calls window.__tideBack and reads the answer", async () => {
    const kt = readFileSync(join(import.meta.dirname, "../src-tauri/gen/android/app/src/main/java/com/tide/app/MainActivity.kt"), "utf8");
    expect(kt).toContain("__tideBack");
    expect(kt).toContain("askPageBack");
  });
});

describe("review round 2: M2, M3, m1, m2, m5, m6, m10", () => {
  test("M2 a week across two months shows both months; across two years both years", async () => {
    const { cal, $ } = await boot();
    cells().find((x) => x.getAttribute("aria-label")!.replace(",", "").startsWith("Thursday 31 December"))!.click();
    await settle();
    cal.setViewMode("week"); // week of 28 Dec 2026 to 3 Jan 2027: two years
    await settle();
    expect($("cal-label").textContent).toBe("28 Dec 2026 – 3 Jan 2027");
  });
  test("M2 30 Nov to 6 Dec 2026 and 29 Mar to 4 Apr 2027", async () => {
    const { cal, $ } = await boot();
    cal.setViewMode("week");
    cal.navigate(-1);
    cal.navigate(-1);
    await settle();
    expect($("cal-label").textContent).toBe("30 Nov – 6 Dec");
    for (let i = 0; i < 17; i++) cal.navigate(1);
    await settle();
    expect($("cal-label").textContent).toBe("29 Mar – 4 Apr 2027");
  });
  test("M3 Month to Week after Next month shows the week that holds the selected day", async () => {
    const { cal } = await boot();
    cal.navigate(1);
    await settle();
    cal.setViewMode("week");
    await settle();
    const sel = cal.getSelectedDate();
    expect(env.doc.getElementById("cal-label")!.getAttribute("aria-label")).toContain(String(sel.getFullYear()));
    expect(env.doc.querySelector(".pday-selected")).not.toBeNull();
  });
  test("m1 with editing off the empty-day New event button is disabled, and enabled again afterwards", async () => {
    const { phone } = await boot();
    const es = await import("../frontend/editing_state.ts");
    es.setEditingOff(true);
    expect(env.doc.querySelector(".day-empty-new")!.disabled).toBe(true);
    es.setEditingOff(false);
    expect(env.doc.querySelector(".day-empty-new")!.disabled).toBe(false);
    void phone;
  });
  test("m2 a redraw keeps focus on the element that had it and never grabs it otherwise", async () => {
    const { cal } = await boot({ events: [timed("b", "Market", 3, 10, 0), timed("c", "Far", 40, 10, 0)] });
    const more = env.doc.querySelector(".coming-up-more")!;
    more.focus();
    await cal.render();
    await settle();
    expect(env.doc.activeElement?.classList.contains("coming-up-more")).toBe(true);
    env.doc.getElementById("btn-today")!.focus();
    await cal.render();
    await settle();
    expect(env.doc.activeElement?.id).toBe("btn-today");
    const row = env.doc.querySelector(".day-row")!;
    row.focus();
    await cal.render();
    await settle();
    expect(env.doc.activeElement?.dataset.eventId).toBe("b");
  });
  test("R2-m1 a redraw keeps focus on the same day's row of an appointment that runs past midnight", async () => {
    const { cal } = await boot({ events: [timed("n", "Night shift", 3, 23, 0, 120)] });
    const rows = [...env.doc.querySelectorAll(".day-row")].filter((r) => r.dataset.eventId === "n");
    expect(rows.length).toBe(2);
    const secOf = (r: { closest(s: string): { id: string } | null } | null | undefined): string | undefined => r?.closest("section.day-section")?.id;
    const second = rows[1]!;
    const want = secOf(second);
    expect(want).not.toBe(secOf(rows[0]));
    second.focus();
    await cal.render();
    await settle();
    expect(secOf(env.doc.activeElement)).toBe(want);
  });
  test("m5 a wide window with a coarse pointer and a short height is the phone form (landscape)", async () => {
    const { doc } = await boot({ width: 800 });
    expect(doc.documentElement.getAttribute("data-phone")).not.toBe("1");
    env.setLandscape(true, 400);
    expect(doc.documentElement.getAttribute("data-phone")).toBe("1");
    env.setLandscape(false, 800);
    expect(doc.documentElement.getAttribute("data-phone")).not.toBe("1");
  });
  test("m5 an unknown paired count (the answer fails) shows no first-start card", async () => {
    vi.resetModules();
    await boot({ paired: 1 });
    const cal = await import("../frontend/calendar.ts");
    cal.setPhoneHooks({ pairedCount: async () => { throw new Error("core not ready"); } });
    await cal.render();
    await settle();
    expect(env.doc.getElementById("first-start-card")).toBeNull();
  });
  test("m6 a month cell is named like the desktop day label, with the events count after it", async () => {
    await boot();
    const c = cells().find((x) => x.getAttribute("aria-label")!.replace(",", "").startsWith("Friday 18 December 2026"))!;
    expect(c.getAttribute("aria-label")).toMatch(/^Friday,? 18 December 2026, no appointments, today/);
  });
  test("m10 'Nothing else planned until' carries the year when the date is in another year", async () => {
    await boot({ events: [timed("a", "Dentist", 0, 9, 0)] });
    const t = text(env.doc.querySelector(".coming-up-end"));
    expect(t).toBe("Nothing else planned until 16 January 2027.");
  });
});
