// Series save question: saving one date of a repeating appointment asks
// "Change only this appointment, or the whole series?" (Only this appointment /
// Whole series / Cancel). A repeat-rule change, a plain appointment: no question.
// Delete and drag-move of a series chip ask the same question.
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { initDialog } from "../frontend/dialog.ts";
import { expandSeriesEvents, moveChip } from "../frontend/calendar.ts";
import type {
  CalendarEvent,
  EventInput,
  EventStoreBridge,
  SeriesRow,
} from "../frontend/store.ts";
import { expandOccurrences } from "../src/domain/recurrence_conflicts.ts";

// ---------------------------------------------------------------------------
// Minimal DOM stub (same shape as tests/dc12_render.test.ts)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Store bridge stub that RECORDS every write
// ---------------------------------------------------------------------------

interface Calls {
  updates: Array<{ id: string; input: EventInput }>;
  deletes: string[];
  ruleUpdates: Array<{ seriesId: string; rule: string }>;
  occurrencePatches: Array<{ seriesId: string; recurrenceId: string; patch: Record<string, unknown> }>;
}

let events: CalendarEvent[] = [];
let seriesRows: SeriesRow[] = [];
const calls: Calls = { updates: [], deletes: [], ruleUpdates: [], occurrencePatches: [] };

function installBridge(): void {
  const bridge: EventStoreBridge = {
    listEvents: () => events.slice(),
    createEvent() {
      throw new Error("TD-016 test: createEvent not used");
    },
    updateEvent(id: string, input: EventInput) {
      calls.updates.push({ id, input });
      const idx = events.findIndex((e) => e.id === id);
      if (idx !== -1) events[idx] = { id, ...input };
      return events[idx] ?? { id, ...input };
    },
    deleteEvent(id: string) {
      calls.deletes.push(id);
      events = events.filter((e) => e.id !== id);
    },
    listSeries: () => seriesRows.map((s) => ({ ...s, overrides: s.overrides.map((o) => ({ ...o })) })),
    // Optional DC-12 write hooks:
    updateSeriesRule(seriesId: string, rule: string) {
      calls.ruleUpdates.push({ seriesId, rule });
      const row = seriesRows.find((s) => s.seriesId === seriesId);
      if (row) row.recurrenceRule = rule;
      return Promise.resolve({ seriesId, recurrenceRule: rule });
    },
    updateOccurrence(seriesId: string, recurrenceId: string, patch: Record<string, unknown>) {
      calls.occurrencePatches.push({ seriesId, recurrenceId, patch });
      return Promise.resolve({ seriesId, recurrenceId, changed: [] });
    },
  } as unknown as EventStoreBridge;
  (globalThis as { window?: unknown }).window = {
    __TIDE_EVENT_STORE__: bridge,
    setTimeout,
    clearTimeout,
  };
}

const prevDoc = (globalThis as { document?: unknown }).document;
const prevWin = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  installDom();
  installBridge();
  events = [];
  seriesRows = [];
  calls.updates = [];
  calls.deletes = [];
  calls.ruleUpdates = [];
  calls.occurrencePatches = [];
  initDialog();
});

afterEach(() => {
  (globalThis as { document?: unknown }).document = prevDoc;
  (globalThis as { window?: unknown }).window = prevWin;
});

// ---------------------------------------------------------------------------
// Fixture: a DAILY series anchored 2026-09-02 10:00 local, ending 2026-12-31
// ---------------------------------------------------------------------------

const BASE_ID = "evt-series";
const BASE_RULE = "FREQ=DAILY;UNTIL=20261231";

function baseEvent(): CalendarEvent {
  const start = new Date(2026, 8, 2, 10, 0, 0, 0).getTime();
  return {
    id: BASE_ID,
    title: "Standup",
    description: "",
    startMs: start,
    endMs: start + 3_600_000,
    allDay: false,
  };
}

function seriesRow(): SeriesRow {
  return {
    seriesId: "ser-1",
    baseEventId: BASE_ID,
    recurrenceRule: BASE_RULE,
    overrides: [],
  };
}

/** Open the edit dialog on the series base event and let the async series lookup settle. */
async function openSeriesDialog(): Promise<void> {
  const ev = baseEvent();
  events = [ev];
  seriesRows = [seriesRow()];
  for (const fn of docListeners.get("tide:eventclick") ?? []) {
    fn({ detail: ev });
  }
  await new Promise((r) => setTimeout(r, 0));
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const Q = () => byId.get("scope-question")!.textContent;
const askOpen = () => byId.get("scope-dialog")!.shown;

async function retitleAndSave(): Promise<void> {
  byId.get("ev-title")!.value = "Renamed";
  byId.get("ev-save")!.dispatch("click");
  await tick();
}

describe("save question on a repeating appointment", () => {
  test("Save opens the question; nothing is written until an answer", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    expect(askOpen()).toBe(true);
    expect(Q()).toBe("Change only this appointment, or the whole series?");
    expect(calls.updates).toEqual([]);
    expect(calls.occurrencePatches).toEqual([]);
    expect(calls.ruleUpdates).toEqual([]);
    expect(byId.get("event-dialog")!.shown).toBe(true);
  });

  test("Only this appointment: one occurrence change, series untouched", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    byId.get("scope-one")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(false);
    expect(calls.occurrencePatches).toHaveLength(1);
    expect(calls.occurrencePatches[0]!.patch.title).toBe("Renamed");
    expect(calls.updates).toEqual([]);
    expect(calls.ruleUpdates).toEqual([]);
    expect(byId.get("event-dialog")!.shown).toBe(false);
  });

  test("Whole series: the series itself is updated, no occurrence change", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    byId.get("scope-all")!.dispatch("click");
    await tick();
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]!.id).toBe(BASE_ID);
    expect(calls.updates[0]!.input.title).toBe("Renamed");
    expect(calls.occurrencePatches).toEqual([]);
    expect(byId.get("event-dialog")!.shown).toBe(false);
  });

  test("Cancel: back to the edit dialog, nothing saved", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    byId.get("scope-cancel")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(false);
    expect(byId.get("event-dialog")!.shown).toBe(true);
    expect(byId.get("ev-title")!.value).toBe("Renamed");
    expect(calls.updates).toEqual([]);
    expect(calls.occurrencePatches).toEqual([]);
    expect(calls.ruleUpdates).toEqual([]);
  });

  test("Escape (dialog close) counts as Cancel", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    byId.get("scope-dialog")!.close();
    byId.get("scope-dialog")!.dispatch("close");
    await tick();
    expect(byId.get("event-dialog")!.shown).toBe(true);
    expect(calls.updates).toEqual([]);
    expect(calls.occurrencePatches).toEqual([]);
  });

  test("the question can be asked again after Cancel", async () => {
    await openSeriesDialog();
    await retitleAndSave();
    byId.get("scope-cancel")!.dispatch("click");
    await tick();
    byId.get("ev-save")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(true);
    byId.get("scope-one")!.dispatch("click");
    await tick();
    expect(calls.occurrencePatches).toHaveLength(1);
  });

  test("a plain appointment is saved without a question", async () => {
    const ev = baseEvent();
    events = [ev];
    seriesRows = [];
    for (const fn of docListeners.get("tide:eventclick") ?? []) fn({ detail: ev });
    await tick();
    await retitleAndSave();
    expect(askOpen()).toBe(false);
    expect(calls.updates).toHaveLength(1);
  });

  test("changing the repeat rule saves series-wide without a question", async () => {
    await openSeriesDialog();
    byId.get("ev-repeat")!.value = "WEEKLY";
    byId.get("ev-repeat")!.dispatch("change");
    byId.get("ev-until")!.value = "2026-12-31";
    byId.get("ev-title")!.value = "Renamed";
    byId.get("ev-save")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(false);
    expect(calls.ruleUpdates).toHaveLength(1);
    expect(calls.updates).toHaveLength(1);
    expect(calls.occurrencePatches).toEqual([]);
  });

  test("ending the repetition (Repeat unticked) asks its own question; the rule is untouched until 'End series here'", async () => {
    await openSeriesDialog();
    byId.get("ev-repeat-on")!.checked = false;
    byId.get("ev-repeat-on")!.dispatch("change");
    byId.get("ev-save")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(true);
    expect(Q()).toBe("End the series on this date? Later dates will be removed.");
    expect(calls.ruleUpdates).toEqual([]);
    byId.get("scope-all")!.dispatch("click");
    await tick();
    expect(calls.ruleUpdates).toHaveLength(1);
  });
});

describe("delete question on a repeating appointment", () => {
  test("Only this appointment cancels that one date", async () => {
    await openSeriesDialog();
    byId.get("ev-delete")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(true);
    expect(Q()).toBe("Delete only this appointment, or the whole series?");
    byId.get("scope-one")!.dispatch("click");
    await tick();
    expect(calls.occurrencePatches).toHaveLength(1);
    expect(calls.occurrencePatches[0]!.patch.cancelled).toBe(true);
    expect(calls.deletes).toEqual([]);
  });

  test("Cancel deletes nothing", async () => {
    await openSeriesDialog();
    byId.get("ev-delete")!.dispatch("click");
    await tick();
    byId.get("scope-cancel")!.dispatch("click");
    await tick();
    expect(calls.deletes).toEqual([]);
    expect(calls.occurrencePatches).toEqual([]);
    expect(byId.get("event-dialog")!.shown).toBe(true);
  });

  test("a plain appointment keeps the existing two-click delete, no question", async () => {
    const ev = baseEvent();
    events = [ev];
    seriesRows = [];
    for (const fn of docListeners.get("tide:eventclick") ?? []) fn({ detail: ev });
    await tick();
    byId.get("ev-delete")!.dispatch("click");
    await tick();
    expect(askOpen()).toBe(false);
    expect(calls.deletes).toEqual([]);
    byId.get("ev-delete")!.dispatch("click");
    await tick();
    expect(calls.deletes).toEqual([BASE_ID]);
  });
});

describe("drag-move of a repeating chip asks the question", () => {
  const moved = () => new Date(2026, 8, 9, 15, 0).getTime();
  function chipOf(): CalendarEvent {
    seriesRows = [seriesRow()];
    events = [baseEvent()];
    const chips = expandSeriesEvents(events, seriesRows, new Date(2026, 8, 1), new Date(2026, 8, 30));
    return chips.find((c) => c.startMs === new Date(2026, 8, 4, 10, 0).getTime())!;
  }
  test("Only this appointment: one occurrence change, base not moved", async () => {
    const chip = chipOf();
    const p = moveChip(chip, moved(), moved() + 3_600_000);
    await tick();
    expect(Q()).toBe("Move only this appointment, or the whole series?");
    byId.get("scope-one")!.dispatch("click");
    expect(await p).toBe(true);
    expect(calls.occurrencePatches).toHaveLength(1);
    expect(calls.occurrencePatches[0]!.recurrenceId).toBe("20260904T100000");
    expect(calls.updates).toEqual([]);
  });
  test("Whole series: base shifts by the same distance (not re-anchored to the chip)", async () => {
    const chip = chipOf();
    const p = moveChip(chip, moved(), moved() + 3_600_000);
    await tick();
    byId.get("scope-all")!.dispatch("click");
    expect(await p).toBe(true);
    const shift = moved() - chip.startMs;
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]!.input.startMs).toBe(baseEvent().startMs + shift);
    expect(calls.updates[0]!.input.title).toBe("Standup");
    expect(calls.occurrencePatches).toEqual([]);
  });
  test("Cancel: nothing written", async () => {
    const chip = chipOf();
    const p = moveChip(chip, moved(), moved() + 3_600_000);
    await tick();
    byId.get("scope-cancel")!.dispatch("click");
    expect(await p).toBe(false);
    expect(calls.updates).toEqual([]);
    expect(calls.occurrencePatches).toEqual([]);
  });
  test("a plain appointment moves without a question", async () => {
    events = [baseEvent()];
    seriesRows = [];
    const ev = baseEvent();
    expect(await moveChip(ev, moved(), moved() + 3_600_000)).toBe(true);
    expect(askOpen()).toBe(false);
    expect(calls.updates).toHaveLength(1);
  });
});
