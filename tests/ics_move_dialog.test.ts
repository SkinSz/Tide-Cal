// Dialog and import window (DC-23 A.4.10, A.9.2). Same DOM stub as tests/reminder_dialog.test.ts, plus a "Remind me" list
// that behaves like a real <select>: a value that is not one of its entries is dropped.
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

const rem = vi.hoisted(() => ({
  get: null as null | { minutesBefore: number; enabled: boolean; atTime?: string | null; count?: number },
  sets: [] as Array<[string, number]>,
  times: [] as Array<string | undefined>,
  clears: [] as string[],
}));
vi.mock("../frontend/store.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    getReminder: async () => rem.get,
    setReminder: async (id: string, m: number) => { rem.sets.push([id, m]); },
    clearReminder: async () => {},
  };
});
const tauri = vi.hoisted(() => ({ shown: [] as string[], report: null as any }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async () => "/tmp/calendar.ics",
  message: async (text: string) => { tauri.shown.push(text); },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => ({ report: tauri.report }) }));
import { attachSelect } from "./helpers/select_stub.ts";
import { initDialog } from "../frontend/dialog.ts";
import type { CalendarEvent, EventInput, EventStoreBridge } from "../frontend/store.ts";

type Listener = (e: unknown) => void;

const docListeners = new Map<string, Set<Listener>>();
const byId = new Map<string, DomEl>();

class ClassList {
  constructor(private el: DomEl) {}
  private list(): Set<string> {
    return new Set(this.el.className.split(/\s+/).filter(Boolean));
  }
  private write(s: Set<string>) {
    this.el.className = Array.from(s).join(" ");
  }
  add(...cs: string[]) {
    const s = this.list();
    for (const c of cs) s.add(c);
    this.write(s);
  }
  remove(...cs: string[]) {
    const s = this.list();
    for (const c of cs) s.delete(c);
    this.write(s);
  }
  contains(c: string) {
    return this.list().has(c);
  }
  toggle(c: string, force?: boolean) {
    const on = force ?? !this.list().has(c);
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
}

class DomEl {
  className = "";
  classList: ClassList;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: DomEl[] = [];
  parentElement: DomEl | null = null;
  textContent = "";
  title = "";
  hidden = false;
  value = "";
  checked = false;
  shown = false;
  listeners = new Map<string, Set<Listener>>();
  attrs = new Map<string, string>();
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }

  constructor(public tagName = "div") {
    this.classList = new ClassList(this);
  }

  appendChild(child: DomEl): DomEl {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...kids: DomEl[]) {
    for (const k of this.children) k.parentElement = null;
    this.children = kids;
    for (const k of kids) k.parentElement = this;
  }
  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  dispatch(type: string): void {
    const e = { target: this, stopPropagation() {} };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  after(node: DomEl) {
    this.parentElement?.appendChild(node);
  }
  remove() {
    const p = this.parentElement;
    if (p) p.children = p.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  closest(sel: string): DomEl | null {
    let el: DomEl | null = this;
    const want = sel.replace(/^\./, "").split(".");
    while (el) {
      if (want.every((c) => el!.classList.contains(c))) return el;
      el = el.parentElement;
    }
    return null;
  }
  querySelector(sel: string): DomEl | null {
    if (sel.startsWith("#")) {
      const id = sel.slice(1);
      if (!byId.has(id)) byId.set(id, new DomEl("div"));
      return byId.get(id)!;
    }
    if (sel.includes("option")) return new DomEl("option"); // ev-repeat NONE option
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): DomEl[] {
    const parts = sel.replace(/^\./, "").split(".");
    const matches: DomEl[] = [];
    const walk = (el: DomEl) => {
      for (const child of el.children) {
        if (parts.every((c) => child.classList.contains(c))) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }
  scrollIntoView() {}
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }
  showModal() {
    this.shown = true;
  }
  close() {
    this.shown = false;
  }
  blur() {}
  focus() {}
}

function installDom(): void {
  docListeners.clear();
  byId.clear();
  const doc = {
    createElement: (tag: string) => new DomEl(tag),
    getElementById: (id: string) => {
      if (!byId.has(id)) byId.set(id, new DomEl("div"));
      return byId.get(id)!;
    },
    querySelectorAll: (sel: string) => new DomEl().querySelectorAll(sel),
    addEventListener: (type: string, fn: Listener) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    dispatchEvent: (e: { type: string; detail: unknown }) => {
      for (const fn of docListeners.get(e.type) ?? []) fn({ detail: e.detail });
    },
  };
  (globalThis as { document?: unknown }).document = doc;
}


let events: CalendarEvent[] = [];
const updates: Array<{ id: string; input: EventInput }> = [];

function installBridge(): void {
  const bridge = {
    listEvents: () => events.slice(),
    createEvent(input: EventInput) { return { id: "evt-new", ...input }; },
    updateEvent(id: string, input: EventInput) { updates.push({ id, input }); return { id, ...input }; },
    deleteEvent() {},
    listSeries: () => [],
  } as unknown as EventStoreBridge;
  (globalThis as { window?: unknown }).window = { __TIDE_EVENT_STORE__: bridge, setTimeout, clearTimeout };
}

const prevDoc = (globalThis as { document?: unknown }).document;
const prevWin = (globalThis as { window?: unknown }).window;
beforeEach(() => {
  installDom();
  installBridge();
  events = [];
  updates.length = 0;
  rem.get = null;
  rem.sets.length = 0;
  rem.times.length = 0;
  rem.clears.length = 0;
  initDialog();
});
afterEach(() => {
  (globalThis as { document?: unknown }).document = prevDoc;
  (globalThis as { window?: unknown }).window = prevWin;
});

function evt(allDay: boolean): CalendarEvent {
  const start = new Date(2027, 2, 2, allDay ? 0 : 9, 0).getTime();
  return { id: "evt-1", title: "T", description: "", startMs: start, endMs: start + (allDay ? 86_400_000 : 3_600_000), allDay };
}
async function openOn(ev: CalendarEvent): Promise<void> {
  events = [ev];
  for (const fn of docListeners.get("tide:eventclick") ?? []) fn({ detail: ev });
  await new Promise((r) => setTimeout(r, 0));
}
async function save(): Promise<void> {
  byId.get("ev-save")!.dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
}
/** The "Remind me" list as the page defines it (frontend/index.html), with the standard HTMLSelectElement API. */
function installSelect(): DomEl {
  const sel = new DomEl("select");
  attachSelect(sel as any, [["5", "5 minutes before"], ["10", "10 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["1440", "1 day before"]], "15", () => new DomEl("option") as any);
  byId.set("ev-remind-minutes", sel);
  return sel;
}

describe("A.4.10 the editor keeps an imported reminder value that is not in its list", () => {
  test("A.4.10: 120 minutes is shown as its own entry (2 hours) and an untouched save keeps it", async () => {
    const sel = installSelect();
    rem.get = { minutesBefore: 120, enabled: true, count: 1 };
    await openOn(evt(false));
    const entry = sel.children.find((o) => o.value === "120");
    expect(entry, "an entry for 120 minutes").toBeDefined();
    expect(entry!.textContent).toMatch(/2 hours/);
    expect(sel.value, "shown as selected").toBe("120");
    expect(sel.children.filter((o) => o.value === "120"), "one entry, not several").toHaveLength(1);
    await save();
    expect(rem.sets).toEqual([["evt-1", 120]]);
  });
  test("A.4.10: 0 minutes on a timed appointment is shown and kept on an untouched save", async () => {
    const sel = installSelect();
    rem.get = { minutesBefore: 0, enabled: true, count: 1 };
    await openOn(evt(false));
    expect(sel.children.some((o) => o.value === "0"), "an entry for 0 minutes").toBe(true);
    expect(sel.value).toBe("0");
    await save();
    expect(rem.sets).toEqual([["evt-1", 0]]);
  });
  test("A.4.10 (control): a value that is in the list is not added a second time", async () => {
    const sel = installSelect();
    rem.get = { minutesBefore: 30, enabled: true, count: 1 };
    await openOn(evt(false));
    expect(sel.children.filter((o) => o.value === "30")).toHaveLength(1);
    expect(sel.children).toHaveLength(6);
    await save();
    expect(rem.sets).toEqual([["evt-1", 30]]);
  });
});

describe("A.9.2 the import window", () => {
  test("A.9.2: plain words, counts, reminders taken over, losses grouped with titles, no UID and no internal term", async () => {
    const { importCalendar } = await import("../frontend/import_dialog.ts");
    tauri.shown.length = 0;
    tauri.report = {
      created: ["SECRETUID-a@host.example", ...Array.from({ length: 16 }, (_, i) => `c${i}@x`)],
      updated: Array.from({ length: 23 }, (_, i) => `u${i}@x`),
      unchanged: Array.from({ length: 31 }, (_, i) => `n${i}@x`),
      skipped: Array.from({ length: 5 }, (_, i) => ({ uid: `SECRETUID-s${i}@host.example`, reason: "deleted earlier" })),
      failed: [{ uid: "SECRETUID-f@host.example", reason: "The notes are too long" }],
      notices: ["UID \"SECRETUID-n@host.example\" is a foreign id, imported with a fresh Tide event_id (re-importing this file will duplicate it)"],
      reminders: 41,
      losses: [
        { kind: "attendees", count: 2, titles: ["Dentist visit", "Team lunch"] },
        { kind: "repeat", count: 1, titles: ["Monthly review"] },
      ],
    };
    await importCalendar();
    expect(tauri.shown).toHaveLength(1);
    const t = tauri.shown[0]!;
    for (const n of ["17", "23", "31", "5", "1", "41"]) expect(t, `the count ${n}`).toContain(n);
    for (const title of ["Dentist visit", "Team lunch", "Monthly review"]) expect(t).toContain(title);
    expect(t, "no UID").not.toMatch(/SECRETUID|@host\.example|evt-/);
    expect(t, "the line about fresh ids and duplicates is removed").not.toMatch(/fresh|duplicate|foreign|event_id|UID/i);
    expect(t, "the failed reason is shown").toContain("The notes are too long");
  });

  test("A.9.2: at most 5 titles per kind, then 'and N more'; a failed appointment with its reason", async () => {
    const { importCalendar } = await import("../frontend/import_dialog.ts");
    tauri.shown.length = 0;
    const titles = Array.from({ length: 8 }, (_, i) => `Appointment number ${i + 1}`);
    tauri.report = {
      created: [], updated: [], unchanged: [], skipped: [],
      failed: [
        { uid: "SECRETUID-f1@host.example", reason: "The notes are too long: 6,210 characters" },
        { uid: "SECRETUID-f2@host.example", reason: "The end is before the start" },
      ],
      notices: [], reminders: 0,
      losses: [{ kind: "attendees", count: 8, titles }],
    };
    await importCalendar();
    const t = tauri.shown[0]!;
    expect(titles.filter((x) => t.includes(x)), "exactly five titles are named").toHaveLength(5);
    expect(t).toMatch(/and 3 more/);
    expect(t).toContain("The notes are too long: 6,210 characters");
    expect(t).toContain("The end is before the start");
    expect(t).not.toMatch(/SECRETUID|@host\.example/);
  });

  test("A.9.2: an appointment that fails counts once; one left out is named with its title and reason, never with its UID", async () => {
    const { importCalendar } = await import("../frontend/import_dialog.ts");
    tauri.shown.length = 0;
    tauri.report = {
      created: ["a@x"], updated: [], unchanged: [],
      skipped: [{ uid: "SECRETUID-s@host.example", title: "Left out meeting", reason: "deleted in Tide earlier" }],
      failed: [{ uid: "SECRETUID-f@host.example", title: "Failing meeting", reason: "The notes are too long: 6,210 characters" }],
      notices: [], reminders: 0, losses: [],
    };
    await importCalendar();
    const t = tauri.shown[0]!;
    expect(t).toContain("Left out meeting");
    expect(t).toContain("deleted in Tide earlier");
    expect(t.split("The notes are too long").length - 1, "the failure appears once").toBe(1);
    expect(t).not.toMatch(/SECRETUID|@host\.example|evt-/);
  });

  test("A.9.3 / A.7.5 c: categories and 'hour-off' each have a line of their own in plain words", async () => {
    const { importCalendar } = await import("../frontend/import_dialog.ts");
    tauri.shown.length = 0;
    tauri.report = {
      created: [], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0,
      losses: [
        { kind: "categories", count: 3, titles: ["Tagged one", "Tagged two", "Tagged three"] },
        { kind: "hour-off", count: 1, titles: ["Weekly from New York"] },
      ],
    };
    await importCalendar();
    const lines = tauri.shown[0]!.split("\n");
    const cat = lines.filter((l) => /categor/i.test(l));
    const hour = lines.filter((l) => /hour/i.test(l));
    expect(cat, "a line about categories").toHaveLength(1);
    expect(hour, "a line about the hour, with a sentence of its own").toHaveLength(1);
    expect(cat[0]).not.toBe(hour[0]);
    expect(tauri.shown[0]).toContain("Weekly from New York");
    expect(tauri.shown[0], "no internal term").not.toMatch(/hour-off|changed-date|removed-date/);
  });

  const win = async (losses: Array<{ kind: string; count: number; titles: string[] }>): Promise<string> => {
    const { importCalendar } = await import("../frontend/import_dialog.ts");
    tauri.shown.length = 0;
    tauri.report = { created: [], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0, losses };
    await importCalendar();
    return tauri.shown[0]!;
  };
  test("A.3.6: 'repeat-kept' says that the repeat stays (the sentence is true); 'repeat' says it no longer repeats", async () => {
    const kept = (await win([{ kind: "repeat-kept", count: 1, titles: ["Weekly review"] }])).split("\n").filter((l) => l.includes("Weekly review"));
    expect(kept.length, "named once").toBe(1);
    expect(kept[0] ?? "").not.toMatch(/no longer|does not repeat|single/i);
    const lineWithKind = (await win([{ kind: "repeat-kept", count: 1, titles: ["Weekly review"] }])).split("\n").filter((l) => /repeat/i.test(l));
    expect(lineWithKind.join(" ")).toMatch(/still|stay|keep|kept/i);
    const lost = await win([{ kind: "repeat", count: 1, titles: ["Monthly review"] }]);
    expect(lost).toMatch(/no longer repeat/i);
  });
  test("A.3.7 / A.9.7: 'kept-date', 'extra-date' and 'first-date' each have a line of their own, in plain words, with their titles", async () => {
    const t = await win([
      { kind: "kept-date", count: 1, titles: ["Kept one"] },
      { kind: "extra-date", count: 1, titles: ["Extra one"] },
      { kind: "first-date", count: 1, titles: ["First one"] },
    ]);
    for (const title of ["Kept one", "Extra one", "First one"]) expect(t.split("\n").filter((l) => l.includes(title)), title).toHaveLength(1);
    const lines = ["Kept one", "Extra one", "First one"].map((x) => t.split("\n").find((l) => l.includes(x))!);
    expect(new Set(lines).size, "three different lines").toBe(3);
    expect(t, "no internal term").not.toMatch(/kept-date|extra-date|first-date|repeat-kept/);
  });
  test("A.9.6: a title from the file is shown on ONE line and cut at 80 characters", async () => {
    const long = "T".repeat(300);
    const t = await win([{ kind: "attendees", count: 2, titles: ["Line one\nLine two\r\nLine three", long] }]);
    expect(t).toContain("Line one");
    const l = t.split("\n").find((x) => x.includes("Line one"))!;
    expect(l, "the line breaks of the title are gone: it is one line").toMatch(/Line one.*Line two.*Line three/);
    expect(t, "cut at 80 characters").not.toContain("T".repeat(81));
    expect(t, "the first 70 characters are still there").toContain("T".repeat(70));
  });
});
