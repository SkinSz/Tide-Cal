// DC-29 slice 6b, DOM tests (TR names in the test names): details sheet, editor sheet, scope sheet, back,
// delete and move, inert background. Same small DOM as the 6a tests, loaded from the real index.html, with the
// real calendar, dialog, scope question, phone sheets and back modules. Viewport 360 x 800 unless a test says so.
import { afterEach, describe, expect, test, vi } from "vitest";
import { docOrder, FEl, FEvent, installDom, settle, touch, type PhoneEnv } from "./helpers/phone_dom.ts";

const rpc = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  reminder: null as null | { minutesBefore: number; enabled: boolean; atTime?: string | null },
  cmds: {} as Record<string, unknown>,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: unknown) => {
    rpc.calls.push([cmd, args]);
    return cmd === "get_reminder" ? rpc.reminder : (rpc.cmds[cmd] ?? null);
  },
}));

interface Ev {
  id: string;
  title: string;
  description: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
}
let env: PhoneEnv;
const NOW = new Date(2026, 11, 18, 12, 0, 0);
const day = (off: number, h = 0, m = 0): number => new Date(2026, 11, 18 + off, h, m).getTime();
const timed = (id: string, title: string, off: number, h: number, m: number, mins = 60, description = ""): Ev => ({
  id, title, description, startMs: day(off, h, m), endMs: day(off, h, m) + mins * 60_000, allDay: false,
});
const whole = (id: string, title: string, off: number): Ev => ({ id, title, description: "", startMs: day(off), endMs: day(off + 1), allDay: true });
const SERIES = [{ seriesId: "s1", baseEventId: "r", recurrenceRule: "FREQ=WEEKLY;BYDAY=FR;UNTIL=20271231", overrides: [] }];

interface Spies {
  created: unknown[];
  updated: Array<[string, unknown]>;
  deleted: string[];
  occurrences: Array<[string, string, Record<string, unknown>]>;
}
async function boot(o: { events?: Ev[]; series?: unknown[]; width?: number } = {}) {
  vi.resetModules();
  rpc.calls = [];
  rpc.reminder = null;
  env = installDom(o.width ?? 360);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const events = o.events ?? [];
  const spies: Spies = { created: [], updated: [], deleted: [], occurrences: [] };
  (globalThis.window as unknown as Record<string, unknown>).__TIDE_EVENT_STORE__ = {
    listEvents: async () => events,
    listSeries: async () => o.series ?? [],
    createEvent: async (i: unknown) => (spies.created.push(i), { id: "new", ...(i as object) }),
    updateEvent: async (id: string, i: unknown) => (spies.updated.push([id, i]), { id, ...(i as object) }),
    deleteEvent: async (id: string) => void spies.deleted.push(id),
    updateOccurrence: async (s: string, r: string, p: Record<string, unknown>) => (spies.occurrences.push([s, r, p]), { seriesId: s, recurrenceId: r, changed: [] }),
  };
  const cal = await import("../frontend/calendar.ts");
  const phone = await import("../frontend/phone.ts");
  const menu = await import("../frontend/menu.ts");
  const back = await import("../frontend/back.ts");
  const dialog = await import("../frontend/dialog.ts");
  const sheets = await import("../frontend/phone_sheets.ts");
  const scope = await import("../frontend/scope_question.ts");
  cal.setPhoneHooks({ pairedCount: async () => 1 });
  menu.initMenu();
  back.initBack();
  dialog.initDialog();
  sheets.initSheets();
  phone.initPhone({ getMode: cal.getViewMode, setMode: (m) => cal.setViewMode(m), navigate: cal.navigate, closeDrawer: menu.closeDrawer, newEvent: () => {}, render: () => void cal.render() });
  document.addEventListener("tide:refresh", () => void cal.render());
  await cal.render();
  const $ = (id: string) => env.doc.getElementById(id)!;
  return { cal, back, scope, sheets, spies, $ };
}
afterEach(async () => {
  await settle();
  env?.restore();
  vi.useRealTimers();
});

const text = (e: FEl | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();
const rows = () => env.doc.querySelectorAll(".day-row");
const row = (title: string) => rows().find((r) => text(r.querySelector(".day-row-title")) === title)!;
const type = (el: FEl, v: string) => {
  (el as unknown as { value: string }).value = v;
  el.dispatchEvent(new FEvent("input"));
};
const open = (id: string) => env.doc.getElementById(id)!.open;
const events = [timed("a", "Dentist", 0, 9, 30, 45, "Check-up and cleaning."), timed("r", "Market", 0, 10, 0), whole("w", "Library books", 0)];

describe("TR-9: the details sheet", () => {
  test("TR-9 a tap on a row opens a dialog with title, time line, repeat line, reminder line, description", async () => {
    const { $ } = await boot({ events, series: SERIES });
    rpc.reminder = { minutesBefore: 60, enabled: true };
    row("Market").click();
    await settle();
    expect($("details-dialog").open).toBe(true);
    expect(text($("details-title"))).toBe("Market");
    expect(text($("details-when"))).toBe("Fri 18 December, 10:00 – 11:00");
    expect(text($("details-repeat"))).toMatch(/^Recurring — .*week/i);
    expect(text($("details-reminder"))).toBe("Reminder: 1 hour before");
    rpc.reminder = null;
    row("Dentist").click();
    await settle();
    expect(text($("details-desc"))).toBe("Check-up and cleaning.");
    expect($("details-repeat").hidden).toBe(true);
    expect($("details-reminder").hidden).toBe(true);
  });
  test("TR-9 a whole-day appointment reads 'all day'; its reminder reads 'the day before at'", async () => {
    const { $ } = await boot({ events });
    rpc.reminder = { minutesBefore: 0, enabled: true, atTime: "20:00" };
    row("Library books").click();
    await settle();
    expect(text($("details-when"))).toBe("Fri 18 December, all day");
    expect(text($("details-reminder"))).toBe("Reminder: the day before at 20:00");
  });
  test("TR-9 Edit is first and the only primary button, then Delete, then Close; the sheet has a grab handle", async () => {
    const { $ } = await boot({ events });
    row("Dentist").click();
    const dlg = $("details-dialog");
    expect(docOrder(env.doc, ["details-edit", "details-delete", "details-close"])).toEqual(["details-edit", "details-delete", "details-close"]);
    expect(dlg.querySelectorAll("button.primary").map((b) => b.id)).toEqual(["details-edit"]);
    expect(dlg.querySelector(".sheet-handle")).not.toBeNull();
    expect(dlg.querySelector(".sheet-handle")!.getAttribute("aria-hidden")).toBe("true");
  });
  test("TR-9 a drag down past a quarter of the height closes it; a short slow drag does not; a flick does", async () => {
    const { $ } = await boot({ events });
    const dlg = $("details-dialog");
    (dlg as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ height: 400, top: 0, left: 0, bottom: 0, right: 0, width: 0 });
    row("Dentist").click();
    const drag = (dy: number, ms: number) => {
      touch(dlg, "touchstart", 100, 300);
      vi.setSystemTime(Date.now() + ms);
      touch(dlg, "touchend", 100, 300 + dy);
    };
    drag(90, 1000);
    expect(dlg.open).toBe(true);
    drag(101, 1000);
    expect(dlg.open).toBe(false);
    row("Dentist").click();
    drag(40, 20);
    expect(dlg.open).toBe(false);
  });
  test("TR-9 a tap on the scrim closes it; Close puts focus back on the row", async () => {
    const { $ } = await boot({ events });
    const r = row("Dentist");
    r.focus();
    r.click();
    $("details-dialog").dispatchEvent(new FEvent("click"));
    await settle();
    expect($("details-dialog").open).toBe(false);
    expect(env.doc.activeElement).toBe(r);
    r.click();
    $("details-close").click();
    await settle();
    expect($("details-dialog").open).toBe(false);
    expect(env.doc.activeElement).toBe(r);
  });
  test("TR-9 Edit opens the editor on the same appointment and closes the sheet", async () => {
    const { $ } = await boot({ events });
    row("Dentist").click();
    $("details-edit").click();
    await settle();
    expect($("details-dialog").open).toBe(false);
    expect($("event-dialog").open).toBe(true);
    expect((($("ev-id") as unknown) as { value: string }).value).toBe("a");
    expect((($("ev-title") as unknown) as { value: string }).value).toBe("Dentist");
  });
  test("TR-9 Delete on a single appointment needs two taps and shows the existing warning", async () => {
    const { $, spies } = await boot({ events });
    row("Dentist").click();
    await settle();
    $("details-delete").click();
    await settle();
    expect(text($("details-delete"))).toBe("Confirm delete?");
    expect(text(env.doc.querySelector(".delete-warning"))).toBe("This event will be permanently deleted on this device.");
    expect(spies.deleted).toEqual([]);
    $("details-delete").click();
    await settle();
    expect(spies.deleted).toEqual(["a"]);
    expect($("details-dialog").open).toBe(false);
  });
  test("TR-9 Delete on a series asks the scope question; 'Only this appointment' cancels that one occurrence", async () => {
    const { $, spies } = await boot({ events, series: SERIES });
    row("Market").click();
    await settle();
    $("details-delete").click();
    await settle();
    expect($("scope-dialog").open).toBe(true);
    expect(text($("scope-question"))).toBe("Delete only this appointment, or the whole series?");
    $("scope-one").click();
    await settle();
    expect(spies.deleted).toEqual([]);
    expect(spies.occurrences).toHaveLength(1);
    expect(spies.occurrences[0]![0]).toBe("s1");
    expect(spies.occurrences[0]![2]).toEqual({ cancelled: true });
  });
  test("TR-9 'Whole series' deletes the series; Cancel deletes nothing", async () => {
    const { $, spies } = await boot({ events, series: SERIES });
    row("Market").click();
    await settle();
    $("details-delete").click();
    await settle();
    $("scope-cancel").click();
    await settle();
    expect(spies.deleted).toEqual([]);
    expect(spies.occurrences).toEqual([]);
    expect($("details-dialog").open).toBe(true);
    $("details-delete").click();
    await settle();
    $("scope-all").click();
    await settle();
    expect(spies.deleted).toEqual(["r"]);
  });
  test("TR-9 while editing is off, Edit and Delete are disabled and the reason is shown", async () => {
    const { $ } = await boot({ events });
    const { setEditingOff } = await import("../frontend/editing_state.ts");
    setEditingOff(true);
    row("Dentist").click();
    expect(($("details-edit") as FEl).disabled).toBe(true);
    expect(($("details-delete") as FEl).disabled).toBe(true);
    expect(text($("details-note"))).toBe("Editing is off until you Start fresh.");
  });
});

describe("TR-10: the editor as a full sheet", () => {
  test("TR-10 all fields of 4.10 exist in the order given; there is no calendar selector", async () => {
    const { $ } = await boot({ events });
    row("Dentist").click();
    $("details-edit").click();
    const ids = ["ev-title", "ev-desc", "ev-date", "ev-allday", "ev-start-t", "ev-end-t", "ev-repeat-on", "ev-rule-builder", "ev-remind-on", "ev-delete"];
    expect(docOrder(env.doc, ids)).toEqual(ids);
    const selects = $("event-dialog").querySelectorAll("select").map((s) => s.id);
    expect(selects).toEqual(["ev-repeat", "ev-remind-minutes"]);
  });
  test("TR-10 Save is in the app bar (not in a footer); Close, title and Save sit in that bar", async () => {
    const { $ } = await boot({ events });
    row("Dentist").click();
    $("details-edit").click();
    const bar = $("ev-bar");
    expect(bar.children.map((c) => c.id)).toEqual(["ev-close", "dialog-title", "ev-save"]);
    expect($("ev-save").closest("menu")).toBeNull();
    expect($("event-dialog").getAttribute("aria-labelledby")).toBe("dialog-title");
  });
  test("TR-10 weekday toggles have full day names, time boxes are numeric, toggles and arrows are named", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    const names = $("ev-byday").querySelectorAll("button").map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
    for (const id of ["ev-start-t", "ev-end-t", "ev-remind-time"]) expect($(id).getAttribute("inputmode")).toBe("numeric");
    for (const b of $("event-dialog").querySelectorAll(".time-arrow")) expect(b.getAttribute("aria-label")).toBe("Choose time");
  });
  test("TR-10 a new appointment focuses the title field; an existing one focuses the sheet title", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    expect(env.doc.activeElement).toBe($("ev-title"));
    $("ev-close").click();
    row("Dentist").click();
    $("details-edit").click();
    expect(env.doc.activeElement).toBe($("dialog-title"));
  });
  test("TR-10 an unchanged form closes at once; a changed one asks 'Discard changes?' first", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    $("ev-close").click();
    expect($("event-dialog").open).toBe(false);
    $("btn-new").click();
    type($("ev-title"), "Pharmacy");
    $("ev-close").click();
    expect($("event-dialog").open).toBe(true);
    expect($("ev-discard").hidden).toBe(false);
    expect(text($("ev-discard-text"))).toBe("Discard changes?");
    $("ev-keep").click();
    expect($("ev-discard").hidden).toBe(true);
    expect($("event-dialog").open).toBe(true);
    $("ev-close").click();
    $("ev-discard-yes").click();
    expect($("event-dialog").open).toBe(false);
  });
  test("TR-10 values the code sets (an opened appointment, a reminder that arrives) do not count as a change", async () => {
    const { $ } = await boot({ events });
    rpc.reminder = { minutesBefore: 30, enabled: true };
    row("Dentist").click();
    $("details-edit").click();
    await settle();
    $("ev-close").click();
    expect($("event-dialog").open).toBe(false);
  });
  test("TR-10 an empty title shows an inline line under the field, not a pop-up; the field has focus", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    $("ev-save").click();
    await settle();
    const err = env.doc.querySelector(".dialog-error")!;
    expect(text(err)).toBe("Enter a title.");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.parentElement).toBe($("ev-title").closest("label")!.parentElement);
    expect($("ev-title").closest("label")!.nextSibling).toBe(err);
    expect(env.doc.activeElement).toBe($("ev-title"));
  });
  test("TR-10 on a desktop-width window the editor keeps its desktop arrangement", async () => {
    const { $ } = await boot({ events, width: 800 });
    expect(env.doc.getElementById("ev-bar")).toBeNull();
    expect($("ev-save").closest("menu")).not.toBeNull();
    expect(docOrder(env.doc, ["ev-allday", "ev-repeat-on", "ev-remind-on", "ev-start-t", "ev-rule-builder"])).toEqual(["ev-allday", "ev-repeat-on", "ev-remind-on", "ev-start-t", "ev-rule-builder"]);
  });
  test("TR-10 going back to a wide window puts the editor parts back where the desktop has them", async () => {
    const { $ } = await boot({ events });
    env.setWidth(800);
    expect(env.doc.getElementById("ev-bar")).toBeNull();
    expect($("ev-save").closest("menu")).not.toBeNull();
    expect($("dialog-title").closest(".dlg-body")).not.toBeNull();
  });
});

describe("4.10c: the Day and Until fields open the system date picker", () => {
  test("4.10c a tap anywhere on a date field (also on the year) is left alone, so the system picker opens", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    for (const id of ["ev-date", "ev-until"]) {
      (($(id) as unknown) as { value: string }).value = "2026-12-21";
      const click = new FEvent("click", { cancelable: true, offsetX: 330 });
      $(id).dispatchEvent(click);
      expect(click.defaultPrevented, id).toBe(false);
    }
  });
});

describe("TR-11: the scope question as a bottom sheet", () => {
  test("TR-11 the three buttons are in the order of 4.11 and the texts are the desktop ones", async () => {
    const { $, scope } = await boot({ events });
    expect($("scope-dialog").querySelectorAll("menu button").map((b) => b.id)).toEqual(["scope-one", "scope-all", "scope-cancel"]);
    const asked: Record<string, string> = {};
    for (const kind of ["save", "delete", "move", "end"] as const) {
      void scope.askScope(kind);
      asked[kind] = text($("scope-question"));
    }
    expect(asked).toEqual({
      save: "Change only this appointment, or the whole series?",
      delete: "Delete only this appointment, or the whole series?",
      move: "Move only this appointment, or the whole series?",
      end: "End the series on this date? Later dates will be removed.",
    });
  });
  test("TR-11 default focus is 'Only this appointment' (Cancel for 'end'); delete and end style the series button as danger", async () => {
    const { $, scope } = await boot({ events });
    void scope.askScope("save");
    expect(env.doc.activeElement).toBe($("scope-one"));
    expect($("scope-all").classList.contains("danger")).toBe(false);
    void scope.askScope("delete");
    expect($("scope-all").classList.contains("danger")).toBe(true);
    void scope.askScope("end");
    expect(env.doc.activeElement).toBe($("scope-cancel"));
    expect($("scope-one").hidden).toBe(true);
  });
  test("TR-11 a tap on the scrim and the back button are Cancel (nothing saved)", async () => {
    const { $, scope, back } = await boot({ events });
    const first = scope.askScope("save");
    $("scope-dialog").dispatchEvent(new FEvent("click"));
    expect(await first).toBeNull();
    const second = scope.askScope("save");
    expect(back.handleBack()).toBe(true);
    expect(await second).toBeNull();
    expect($("scope-dialog").open).toBe(false);
  });
  test("TR-11 the sheet has a grab handle and a drag down cancels it", async () => {
    const { $, scope } = await boot({ events });
    const dlg = $("scope-dialog");
    expect(dlg.querySelector(".sheet-handle")).not.toBeNull();
    (dlg as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ height: 300 });
    const p = scope.askScope("save");
    touch(dlg, "touchstart", 100, 300);
    vi.setSystemTime(Date.now() + 1000);
    touch(dlg, "touchend", 100, 400);
    expect(await p).toBeNull();
  });
});

describe("TR-12 (for the 6b screens): back", () => {
  test("TR-12 details sheet: back closes it and answers handled", async () => {
    const { back } = await boot({ events });
    row("Dentist").click();
    expect(back.handleBack()).toBe(true);
    expect(open("details-dialog")).toBe(false);
    expect(back.handleBack()).toBe(false);
  });
  test("TR-12 editor with changes: back shows the question, back again keeps editing, the Discard button closes", async () => {
    const { $, back } = await boot({ events });
    $("btn-new").click();
    type($("ev-title"), "x");
    expect(back.handleBack()).toBe(true);
    expect($("ev-discard").hidden).toBe(false);
    expect(open("event-dialog")).toBe(true);
    expect(back.handleBack()).toBe(true);
    expect($("ev-discard").hidden).toBe(true);
    expect(open("event-dialog")).toBe(true);
    back.handleBack();
    $("ev-discard-yes").click();
    expect(open("event-dialog")).toBe(false);
  });
  test("TR-12 editor without changes: back closes it to the calendar", async () => {
    const { $, back } = await boot({ events });
    $("btn-new").click();
    expect(back.handleBack()).toBe(true);
    expect(open("event-dialog")).toBe(false);
    expect(back.handleBack()).toBe(false);
  });
  test("TR-12 scope question over the editor: back closes only the question, the editor stays", async () => {
    const { $, back, scope } = await boot({ events });
    $("btn-new").click();
    const p = scope.askScope("save");
    expect(back.handleBack()).toBe(true);
    expect(await p).toBeNull();
    expect(open("scope-dialog")).toBe(false);
    expect(open("event-dialog")).toBe(true);
  });
  test("TR-12 the time list is closed by back before anything else", async () => {
    const { $, back } = await boot({ events });
    $("btn-new").click();
    const menu = env.doc.createElement("div");
    menu.id = "time-menu";
    $("event-dialog").appendChild(menu);
    expect(back.handleBack()).toBe(true);
    expect(env.doc.getElementById("time-menu")).toBeNull();
    expect(open("event-dialog")).toBe(true);
  });
});

describe("4.2f: the page behind a sheet is inert", () => {
  const behind = () => env.doc.querySelectorAll("body > :not(dialog):not(script):not(style)");
  test("4.2f every page element outside the dialogs has inert while a sheet is open, and loses it when the sheet closes", async () => {
    const { $ } = await boot({ events });
    expect(behind().some((e) => e.hasAttribute("inert"))).toBe(false);
    row("Dentist").click();
    expect(behind().length).toBeGreaterThan(3);
    expect(behind().every((e) => e.hasAttribute("inert"))).toBe(true);
    $("details-close").click();
    await settle();
    expect(behind().some((e) => e.hasAttribute("inert"))).toBe(false);
  });
  test("4.2f the editor is inert too while a question sits over it", async () => {
    const { $, scope } = await boot({ events });
    $("btn-new").click();
    expect(behind().every((e) => e.hasAttribute("inert"))).toBe(true);
    expect($("event-dialog").hasAttribute("inert")).toBe(false);
    void scope.askScope("save");
    expect($("event-dialog").hasAttribute("inert")).toBe(true);
    $("scope-cancel").click();
    expect($("event-dialog").hasAttribute("inert")).toBe(false); // lifted by settle() itself, before the async close event
  });
});

describe("4.21c: sheets are modal dialogs named by their title", () => {
  test("4.21c each sheet is a dialog with aria-modal and a title it is labelled by (the editor gets its label with the app bar)", async () => {
    const { $ } = await boot({ events });
    expect(env.doc.querySelectorAll("dialog").filter((d) => ["event-dialog", "details-dialog", "scope-dialog"].includes(d.id)).every((d) => d.getAttribute("aria-modal") === "true")).toBe(true);
    expect($("details-dialog").getAttribute("aria-labelledby")).toBe("details-title");
    expect($("scope-dialog").getAttribute("aria-labelledby")).toBe("scope-question");
    expect($("event-dialog").getAttribute("aria-labelledby")).toBe("dialog-title");
  });
});

describe("4.12: delete and move", () => {
  test("4.12b no drag exists in phone mode: nothing is draggable and the rows have no drag handlers", async () => {
    await boot({ events });
    expect(env.doc.querySelectorAll("[draggable]")).toEqual([]);
    for (const r of rows()) for (const t of ["dragstart", "dragover", "drop"]) expect(r.listeners.has(t)).toBe(false);
  });
  test("4.12b moving a single appointment = editing its day and time; the save writes the new start", async () => {
    const { $, spies } = await boot({ events });
    row("Dentist").click();
    $("details-edit").click();
    await settle();
    type($("ev-date"), "2026-12-21");
    type($("ev-start-t"), "14:00");
    type($("ev-end-t"), "15:00");
    $("ev-save").click();
    await settle();
    expect(spies.updated).toHaveLength(1);
    const [id, input] = spies.updated[0] as [string, { startMs: number; endMs: number }];
    expect(id).toBe("a");
    expect(input.startMs).toBe(day(3, 14, 0));
    expect(input.endMs).toBe(day(3, 15, 0));
    expect($("event-dialog").open).toBe(false);
  });
  test("4.12b moving one date of a series asks the scope question; 'only this' writes an override for that date", async () => {
    const { $, spies } = await boot({ events, series: SERIES });
    row("Market").click();
    $("details-edit").click();
    await settle();
    type($("ev-start-t"), "15:00");
    type($("ev-end-t"), "16:00");
    $("ev-save").click();
    await settle();
    expect($("scope-dialog").open).toBe(true);
    expect(text($("scope-question"))).toBe("Change only this appointment, or the whole series?");
    $("scope-one").click();
    await settle();
    expect(spies.updated).toEqual([]);
    expect(spies.occurrences).toHaveLength(1);
    expect(spies.occurrences[0]![1]).toBe("20261218T100000");
    expect(spies.occurrences[0]![2].start_wall).toBe("2026-12-18T15:00");
  });
  test("4.12a Delete in the editor keeps its two-step confirmation", async () => {
    const { $, spies } = await boot({ events });
    row("Dentist").click();
    $("details-edit").click();
    await settle();
    $("ev-delete").click();
    expect(text($("ev-delete"))).toBe("Confirm delete?");
    expect(spies.deleted).toEqual([]);
    $("ev-delete").click();
    await settle();
    expect(spies.deleted).toEqual(["a"]);
  });
  test("4.12 creating an appointment with the New control saves through createEvent for the selected day", async () => {
    const { $, spies } = await boot({ events });
    $("btn-new").click();
    type($("ev-title"), "Pharmacy");
    $("ev-save").click();
    await settle();
    expect(spies.created).toHaveLength(1);
    expect((spies.created[0] as { title: string; startMs: number }).title).toBe("Pharmacy");
    expect((spies.created[0] as { startMs: number }).startMs).toBe(day(0, 9, 0));
  });
});

describe("4.21c: focus", () => {
  test("4.21c after Edit and Save the focus goes back to the row of the appointment; when it is gone, to the calendar title", async () => {
    const { $ } = await boot({ events });
    const r = row("Dentist");
    r.focus();
    r.click();
    $("details-edit").click();
    await settle();
    $("ev-close").click();
    await settle();
    expect(env.doc.activeElement).toBe(r);
    // the control no longer exists after a redraw
    r.focus();
    r.click();
    r.remove();
    $("details-close").click();
    await settle();
    expect(env.doc.activeElement).toBe($("cal-label"));
  });
});

describe("WP 6b round 2 (review M1-m8)", () => {
  const arrow = (forId: string) => env.doc.querySelectorAll(".time-arrow").find((b) => b.getAttribute("data-for") === forId)!;
  const key = (k: string) => new FEvent("keydown", { key: k, cancelable: true });

  test("M1 the time list opens at the TOP on a phone too, with the picked entry highlighted (owner rule 2026-09-04)", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    arrow("ev-start-t").click();
    const menu = env.doc.getElementById("time-menu")!;
    expect(menu.scrollTop).toBe(0);
    expect(text(menu.querySelector(".picked"))).toBe("09:00");
  });

  test("M2 Cancel on the scope question over the editor puts focus back on Save, although the close event comes later", async () => {
    const { $, scope } = await boot({ events });
    $("btn-new").click();
    $("ev-save").focus();
    void scope.askScope("save");
    $("scope-cancel").click();
    expect(env.doc.activeElement === $("ev-save")).toBe(true);
  });

  test("M2 Cancel on the scope question over the details sheet puts focus back on Delete", async () => {
    const { $ } = await boot({ events, series: SERIES });
    row("Market").click();
    $("details-delete").focus();
    $("details-delete").click();
    await settle();
    expect(open("scope-dialog")).toBe(true);
    $("scope-cancel").click();
    expect(env.doc.activeElement === $("details-delete")).toBe(true);
  });

  test("m4 Escape on the time list closes only the list; on a dirty editor it shows the discard question; Escape again keeps editing", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    type($("ev-title"), "x");
    arrow("ev-start-t").click();
    const esc1 = key("Escape");
    $("ev-title").dispatchEvent(esc1);
    expect(esc1.defaultPrevented).toBe(true);
    expect(env.doc.getElementById("time-menu")).toBeNull();
    expect(open("event-dialog")).toBe(true);
    expect($("ev-discard").hidden).toBe(true);
    $("ev-title").dispatchEvent(key("Escape"));
    expect($("ev-discard").hidden).toBe(false);
    const esc3 = key("Escape");
    $("ev-title").dispatchEvent(esc3);
    expect(esc3.defaultPrevented).toBe(true);
    expect($("ev-discard").hidden).toBe(true);
    expect(open("event-dialog")).toBe(true);
  });

  test("m4 Escape closes the details sheet and cancels the scope question; other keys do nothing", async () => {
    const { $, scope } = await boot({ events });
    row("Dentist").click();
    $("details-title").dispatchEvent(key("a"));
    expect(open("details-dialog")).toBe(true);
    $("details-title").dispatchEvent(key("Escape"));
    expect(open("details-dialog")).toBe(false);
    const p = scope.askScope("save");
    $("scope-one").dispatchEvent(key("Escape"));
    expect(await p).toBeNull();
  });

  test("m5 the Until error is shown after the Until field has focus, so it sits under that field", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    type($("ev-title"), "x");
    (($("ev-repeat-on") as unknown) as { checked: boolean }).checked = true;
    (($("ev-repeat") as unknown) as { value: string }).value = "WEEKLY";
    $("ev-save").click();
    await settle();
    expect(text(env.doc.querySelector(".dialog-error"))).toBe("Choose an end date (Until) for the repeating event.");
    expect(env.doc.activeElement === $("ev-until")).toBe(true);
    const label = $("ev-until").closest("label")!;
    expect(label.nextSibling === env.doc.querySelector(".dialog-error")).toBe(true);
  });

  test("m6 reopening the details sheet within 8 s shows no stale delete warning and an unarmed Delete", async () => {
    const { $ } = await boot({ events });
    row("Dentist").click();
    $("details-delete").click();
    await settle();
    expect(text($("details-delete"))).toBe("Confirm delete?");
    expect(env.doc.querySelectorAll(".delete-warning").length).toBe(1);
    $("details-close").click();
    await settle();
    row("Dentist").click();
    expect(text($("details-delete"))).toBe("Delete");
    expect(env.doc.querySelectorAll(".delete-warning").length).toBe(0);
  });

  test("m7 a failed series lookup during Delete shows a plain message and deletes nothing", async () => {
    // store.listSeries swallows bridge errors itself; this proves requestDelete also survives a lookup that does reject.
    vi.doMock("../frontend/store.ts", async (orig) => ({
      ...(await orig<Record<string, unknown>>()),
      listSeries: async () => {
        throw new Error("offline");
      },
    }));
    try {
      const { $, spies } = await boot({ events });
      row("Dentist").click();
      $("details-delete").click();
      await settle();
      expect(text($("details-note"))).toContain("Could not read this appointment's repeat details");
      expect(spies.deleted).toEqual([]);
    } finally {
      vi.doUnmock("../frontend/store.ts");
    }
  });
  test("m8 the editor is a full sheet: a drag down and a tap on the backdrop do not close it", async () => {
    const { $ } = await boot({ events });
    $("btn-new").click();
    const dlg = $("event-dialog");
    (dlg as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ height: 400, top: 0, left: 0, bottom: 0, right: 0, width: 0 });
    touch(dlg, "touchstart", 100, 100);
    vi.setSystemTime(Date.now() + 100);
    touch(dlg, "touchend", 100, 390);
    dlg.dispatchEvent(new FEvent("click"));
    await settle();
    expect(open("event-dialog")).toBe(true);
  });
});

// 4.10e: the system question comes with the first saved reminder; while notifications stay off, the editor says so.
describe("4.10e reminders and the notification permission", () => {
  const OFF = "Notifications are off for Tide, so this reminder will not show.";
  const calls = (cmd: string) => rpc.calls.filter(([c]) => c === cmd).length;
  const shell = async (cmds: Record<string, unknown>) => {
    const b = await boot({ events });
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    rpc.cmds = cmds;
    return b;
  };
  const newWithReminder = async ($: (id: string) => FEl, on = true) => {
    document.dispatchEvent(new CustomEvent("tide:neweventat", { detail: NOW.toISOString() }));
    await settle();
    type($("ev-title"), "Bins");
    (($("ev-remind-on") as unknown) as { checked: boolean }).checked = on;
    $("ev-remind-on").dispatchEvent(new FEvent("change"));
    await settle();
    await settle();
  };
  afterEach(() => {
    rpc.cmds = {};
    delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  test("first save with a reminder: the reminder is written first, then the system question comes once", async () => {
    const { $ } = await shell({ notification_permission_state: { enabled: false, can_ask: true }, request_notification_permission: { enabled: true, can_ask: false } });
    await newWithReminder($);
    expect($("ev-remind-hint").hidden).toBe(true); // Save will ask
    expect(calls("request_notification_permission")).toBe(0);
    $("ev-save").click();
    for (let i = 0; i < 4; i++) await settle();
    const names = rpc.calls.map(([c]) => c);
    expect(calls("request_notification_permission")).toBe(1);
    expect(names.indexOf("set_reminder")).toBeGreaterThan(-1);
    expect(names.indexOf("set_reminder")).toBeLessThan(names.indexOf("request_notification_permission"));
    expect($("event-dialog").open).toBe(false);
    expect($("snackbar").hidden).toBe(true);
  });
  test("refused: the appointment is saved and a line says the reminder will not show", async () => {
    const { $, spies } = await shell({ notification_permission_state: { enabled: false, can_ask: true }, request_notification_permission: { enabled: false, can_ask: false } });
    await newWithReminder($);
    $("ev-save").click();
    for (let i = 0; i < 4; i++) await settle();
    expect(spies.created).toHaveLength(1);
    expect(text($("snackbar"))).toBe(OFF);
  });
  test("no reminder: nothing is asked", async () => {
    const { $ } = await shell({ notification_permission_state: { enabled: false, can_ask: true } });
    await newWithReminder($, false);
    $("ev-save").click();
    for (let i = 0; i < 4; i++) await settle();
    expect(calls("notification_permission_state")).toBe(0);
    expect(calls("request_notification_permission")).toBe(0);
  });
  test("refused for good: the row shows the line and a button to the settings; unticking removes it", async () => {
    const { $ } = await shell({ notification_permission_state: { enabled: false, can_ask: false } });
    await newWithReminder($);
    expect($("ev-remind-hint").hidden).toBe(false);
    expect(text($("ev-remind-hint-text"))).toBe(OFF);
    expect(text($("ev-remind-hint-open"))).toBe("Open settings");
    (($("ev-remind-hint-open") as unknown) as { onclick: () => void }).onclick();
    expect(calls("open_notification_settings")).toBe(1);
    (($("ev-remind-on") as unknown) as { checked: boolean }).checked = false;
    $("ev-remind-on").dispatchEvent(new FEvent("change"));
    await settle();
    expect($("ev-remind-hint").hidden).toBe(true);
  });
  test("unticking Repeat with a reminder on asks too", async () => {
    const b = await boot({ events, series: SERIES });
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    rpc.cmds = { notification_permission_state: { enabled: false, can_ask: true }, request_notification_permission: { enabled: true, can_ask: false } };
    row("Market").click();
    b.$("details-edit").click();
    for (let i = 0; i < 4; i++) await settle();
    for (const [id, on] of [["ev-remind-on", true], ["ev-repeat-on", false]] as const) {
      ((b.$(id) as unknown) as { checked: boolean }).checked = on;
      b.$(id).dispatchEvent(new FEvent("change"));
    }
    b.$("ev-save").click();
    await settle();
    b.$("scope-all").click();
    for (let i = 0; i < 6; i++) await settle();
    expect(calls("set_reminder")).toBe(1);
    expect(calls("request_notification_permission")).toBe(1);
  });
  test("back from the system settings: the line goes away once notifications are on", async () => {
    const { $ } = await shell({ notification_permission_state: { enabled: false, can_ask: false } });
    await newWithReminder($);
    expect($("ev-remind-hint").hidden).toBe(false);
    rpc.cmds.notification_permission_state = { enabled: true, can_ask: false };
    (document as unknown as Record<string, unknown>).visibilityState = "visible";
    document.dispatchEvent(new FEvent("visibilitychange") as unknown as Event);
    for (let i = 0; i < 4; i++) await settle();
    expect($("ev-remind-hint").hidden).toBe(true);
  });
  test("only inexact alarms: the late line and its own button", async () => {
    const { $ } = await shell({ notification_permission_state: { enabled: true, can_ask: false }, exact_alarm_state: { allowed: false, fallback_in_use: false } });
    await newWithReminder($);
    expect(text($("ev-remind-hint-text"))).toBe("Reminders may arrive a few minutes late.");
    expect(text($("ev-remind-hint-open"))).toBe("Open alarm settings");
  });
});
