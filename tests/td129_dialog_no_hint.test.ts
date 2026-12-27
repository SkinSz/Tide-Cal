// TD-129 (owner decision): the edit dialog no longer shows the "Part of a recurring series — ..." explanation line.
// User-visible outcome checked: after opening a series appointment, no element in the dialog DOM shows that text,
// and the old line element (#ev-recurrence-info), if it still exists, is hidden and empty. The rule builder and
// the Apply-to selector are untouched by this test. Same DOM stub as tests/reminder_dialog.test.ts.
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
vi.mock("../frontend/store.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, getReminder: async () => null, setReminder: async () => {}, clearReminder: async () => {} };
});
import { initDialog } from "../frontend/dialog.ts";
import type { CalendarEvent, EventStoreBridge } from "../frontend/store.ts";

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



const ev: CalendarEvent = { id: "evt-s", title: "Birthday", description: "", startMs: new Date(2026, 10, 26, 9).getTime(), endMs: new Date(2026, 10, 26, 10).getTime(), allDay: false };
function installBridge(series: unknown[]): void {
  const bridge = { listEvents: () => [ev], createEvent() { return ev; }, updateEvent() { return ev; }, deleteEvent() {}, listSeries: () => series } as unknown as EventStoreBridge;
  (globalThis as { window?: unknown }).window = { __TIDE_EVENT_STORE__: bridge, setTimeout, clearTimeout };
}
const prevDoc = (globalThis as { document?: unknown }).document;
const prevWin = (globalThis as { window?: unknown }).window;
afterEach(() => {
  (globalThis as { document?: unknown }).document = prevDoc;
  (globalThis as { window?: unknown }).window = prevWin;
});
const allText = (el: DomEl): string => [el.textContent, ...el.children.map(allText)].join("\n");

async function open(series: unknown[]): Promise<void> {
  installDom();
  installBridge(series);
  initDialog();
  for (const fn of docListeners.get("tide:eventclick") ?? []) fn({ detail: ev });
  await new Promise((r) => setTimeout(r, 20));
}

describe("TD-129: no recurring-series hint line in the edit dialog", () => {
  test("opening a series appointment shows no 'Part of a recurring series' text anywhere in the dialog DOM", async () => {
    await open([{ seriesId: "s1", baseEventId: "evt-s", recurrenceRule: "FREQ=YEARLY;UNTIL=20301126", overrides: [{ recurrenceId: "20271126T090000", cancelled: true, title: null, startWall: null, endWall: null, tzId: null }] }]);
    const texts = [...byId.values()].map((e) => allText(e)).join("\n");
    expect(texts).not.toMatch(/Part of a recurring series/i);
    expect(texts).not.toMatch(/Apply to: Whole series/);
    expect(texts).not.toMatch(/Overrides on this series/);
    const line = byId.get("ev-recurrence-info");
    if (line) {
      expect(line.textContent).toBe("");
      expect(line.hidden).toBe(true);
    }
  });
  test("the dialog still opens on the series appointment (the test is not vacuous)", async () => {
    await open([{ seriesId: "s1", baseEventId: "evt-s", recurrenceRule: "FREQ=YEARLY", overrides: [] }]);
    expect(byId.get("ev-title")?.value).toBe("Birthday");
  });
});
