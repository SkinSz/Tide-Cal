// Series edit fixes (dialog side): enabling Repeat on a single appointment, the reminder on every save path,
// the "end the series" question when Repeat is unticked, the series line under the reminder switch, and the removed
// separate-appointment note. The backend side (real devices) is in series_edit_fixes_real.test.ts.
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
const rem = vi.hoisted(() => ({
  get: null as null | { minutesBefore: number; enabled: boolean; atTime?: string | null; count?: number },
  sets: [] as Array<[string, number]>,
  clears: [] as string[],
}));
vi.mock("../frontend/store.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    getReminder: async () => rem.get,
    setReminder: async (id: string, m: number) => { rem.sets.push([id, m]); },
    clearReminder: async (id: string) => { rem.clears.push(id); },
  };
});
import { initDialog } from "../frontend/dialog.ts";
import { existsSync, readFileSync } from "node:fs";
import type { CalendarEvent, EventInput, EventStoreBridge, SeriesRow } from "../frontend/store.ts";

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
  setAttribute() {}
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
  makes: Array<{ eventId: string; rule: string }>;
  occurrencePatches: Array<{ seriesId: string; recurrenceId: string; patch: Record<string, unknown> }>;
}

let events: CalendarEvent[] = [];
let seriesRows: SeriesRow[] = [];
const calls: Calls = { updates: [], deletes: [], ruleUpdates: [], makes: [], occurrencePatches: [] };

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
    makeSeries(eventId: string, rule: string) {
      calls.makes.push({ eventId, rule });
      return Promise.resolve({ seriesId: "ser-new", recurrenceRule: rule });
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
  calls.makes = [];
  rem.get = null;
  rem.sets.length = 0;
  rem.clears.length = 0;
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
async function openSeriesDialog(rule = BASE_RULE): Promise<void> {
  const ev = baseEvent();
  events = [ev];
  seriesRows = [{ ...seriesRow(), recurrenceRule: rule }];
  for (const fn of docListeners.get("tide:eventclick") ?? []) {
    fn({ detail: ev });
  }
  await new Promise((r) => setTimeout(r, 0));
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const Q = () => byId.get("scope-question")!.textContent;
const askOpen = () => byId.get("scope-dialog")!.shown;

const click = async (id: string) => { byId.get(id)!.dispatch("click"); await tick(); };

async function openOn(ev: CalendarEvent, series: SeriesRow[]): Promise<void> {
  events = [ev];
  seriesRows = series;
  for (const fn of docListeners.get("tide:eventclick") ?? []) fn({ detail: ev });
  await tick();
}
const single = (): CalendarEvent => ({ ...baseEvent(), id: "evt-single", title: "Dentist" });

describe("[item 1] Repeat ticked on an existing single appointment", () => {
  test("Save turns it into a series with the chosen rule: keeps its id, no other event is created", async () => {
    await openOn(single(), []);
    byId.get("ev-repeat")!.value = "DAILY";
    byId.get("ev-until")!.value = "2026-12-31";
    const on = byId.get("ev-repeat-on")!;
    on.checked = true;
    on.dispatch("change");
    await click("ev-save");
    expect(calls.makes).toHaveLength(1);
    expect(calls.makes[0]!.eventId).toBe("evt-single");
    expect(calls.makes[0]!.rule).toMatch(/^FREQ=DAILY;.*UNTIL=20261231/);
    expect(calls.ruleUpdates).toEqual([]);
    expect(askOpen()).toBe(false);
    expect(byId.get("event-dialog")!.shown).toBe(false);
  });

  test("Repeat left off: no series is made", async () => {
    await openOn(single(), []);
    await click("ev-save");
    expect(calls.makes).toEqual([]);
  });
});

describe("[item 2] the reminder is written on every save path that saves", () => {
  const withReminder = () => { rem.get = { minutesBefore: 15, enabled: true, count: 1 }; };

  test("unticking Repeat (End series here) also saves a changed reminder", async () => {
    withReminder();
    await openSeriesDialog();
    byId.get("ev-remind-on")!.checked = false; // user switches the reminder off in the same save
    byId.get("ev-repeat-on")!.checked = false;
    byId.get("ev-repeat-on")!.dispatch("change");
    await click("ev-save");
    await click("scope-all");
    expect(calls.ruleUpdates).toHaveLength(1);
    expect(rem.clears).toEqual([BASE_ID]);
  });

  test("unticking Repeat with a reminder kept or set writes it too", async () => {
    withReminder();
    await openSeriesDialog();
    byId.get("ev-remind-minutes")!.value = "30";
    byId.get("ev-repeat-on")!.checked = false;
    byId.get("ev-repeat-on")!.dispatch("change");
    await click("ev-save");
    await click("scope-all");
    expect(rem.sets).toEqual([[BASE_ID, 30]]);
  });

  test("Cancel on the end-series question saves nothing, reminder included", async () => {
    withReminder();
    await openSeriesDialog();
    byId.get("ev-remind-on")!.checked = false;
    byId.get("ev-repeat-on")!.checked = false;
    byId.get("ev-repeat-on")!.dispatch("change");
    await click("ev-save");
    await click("scope-cancel");
    expect(rem.clears).toEqual([]);
    expect(rem.sets).toEqual([]);
    expect(calls.ruleUpdates).toEqual([]);
    expect(calls.updates).toEqual([]);
  });

  test("a whole-series save still writes the reminder", async () => {
    withReminder();
    await openSeriesDialog();
    byId.get("ev-remind-on")!.checked = false;
    byId.get("ev-title")!.value = "Renamed";
    await click("ev-save");
    await click("scope-all");
    expect(rem.clears).toEqual([BASE_ID]);
  });
  test("m1: 'Only this appointment' saves the reminder too", async () => {
    withReminder();
    await openSeriesDialog();
    byId.get("ev-remind-minutes")!.value = "30";
    byId.get("ev-title")!.value = "Renamed";
    await click("ev-save");
    await click("scope-one");
    expect(rem.sets).toEqual([[BASE_ID, 30]]);
    expect(calls.ruleUpdates).toEqual([]);
  });
});

describe("[M1] a stored rule not in the builder's spelling is not a rule change", () => {
  // Wednesday 2026-09-02 is the edited date. Each rule means the same as its builder spelling.
  const RULES: Array<[string, string]> = [
    ["parts in another order", "FREQ=WEEKLY;UNTIL=20261231;BYDAY=WE"],
    ["INTERVAL=1 spelled out", "FREQ=DAILY;INTERVAL=1;UNTIL=20261231"],
    ["weekly without BYDAY", "FREQ=WEEKLY;UNTIL=20261231"],
    ["weekdays in another order", "FREQ=WEEKLY;BYDAY=WE,MO;UNTIL=20261231"],
  ];
  beforeEach(() => { // the weekday buttons of the real page (the stub has none by default)
    const dlgEl = byId.get("event-dialog") ?? (byId.set("event-dialog", new DomEl("dialog")), byId.get("event-dialog")!);
    for (const day of ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]) {
      const b = new DomEl("button");
      b.classList.add("byday-toggle");
      b.dataset.day = day;
      dlgEl.appendChild(b);
    }
  });
  for (const [name, rule] of RULES) {
    test(`${name}: the question is asked and the rule is not rewritten`, async () => {
      await openSeriesDialog(rule);
      byId.get("ev-title")!.value = "Renamed";
      await click("ev-save");
      expect(Q()).toBe("Change only this appointment, or the whole series?");
      await click("scope-all");
      expect(calls.ruleUpdates).toEqual([]);
      expect(calls.updates).toHaveLength(1);
    });
  }
  test("a real rule change on such a series is still written", async () => {
    await openSeriesDialog("FREQ=DAILY;INTERVAL=1;UNTIL=20261231");
    byId.get("ev-until")!.value = "2026-11-30";
    await click("ev-save");
    expect(askOpen()).toBe(false);
    expect(calls.ruleUpdates).toHaveLength(1);
    expect(calls.ruleUpdates[0]!.rule).toMatch(/UNTIL=20261130/);
  });
});

describe("[item 3] unticking Repeat on a series asks first", () => {
  async function untick(): Promise<void> {
    await openSeriesDialog();
    byId.get("ev-repeat-on")!.checked = false;
    byId.get("ev-repeat-on")!.dispatch("change");
    await click("ev-save");
  }

  test("the question, its two buttons, and nothing saved yet", async () => {
    await untick();
    expect(askOpen()).toBe(true);
    expect(Q()).toBe("End the series on this date? Later dates will be removed.");
    expect(byId.get("scope-all")!.textContent).toBe("End series here");
    expect(byId.get("scope-all")!.classList.contains("danger")).toBe(true);
    expect(byId.get("scope-one")!.hidden).toBe(true);
    expect(calls.ruleUpdates).toEqual([]);
    expect(calls.updates).toEqual([]);
  });

  test("Cancel returns to the edit dialog, nothing saved", async () => {
    await untick();
    await click("scope-cancel");
    expect(askOpen()).toBe(false);
    expect(byId.get("event-dialog")!.shown).toBe(true);
    expect(calls.ruleUpdates).toEqual([]);
    expect(calls.updates).toEqual([]);
  });

  test("End series here ends the series at the edited date (UNTIL), as before", async () => {
    await untick();
    await click("scope-all");
    expect(calls.ruleUpdates).toHaveLength(1);
    expect(calls.ruleUpdates[0]!.rule).toMatch(/UNTIL=20260902/);
    expect(byId.get("event-dialog")!.shown).toBe(false);
  });

  test("the other questions keep their own buttons after an end-series question", async () => {
    await untick();
    await click("scope-cancel");
    byId.get("ev-until")!.value = "2026-12-31";
    byId.get("ev-repeat-on")!.checked = true;
    byId.get("ev-repeat-on")!.dispatch("change");
    byId.get("ev-title")!.value = "Renamed";
    await click("ev-save");
    expect(Q()).toBe("Change only this appointment, or the whole series?");
    expect(byId.get("scope-all")!.textContent).toBe("Whole series");
    expect(byId.get("scope-all")!.classList.contains("danger")).toBe(false);
    expect(byId.get("scope-one")!.hidden).toBe(false);
  });
});

describe("[item 4] series line under the reminder switch", () => {
  const LINE = "Applies to every date of this series.";
  test("shown for a series, hidden for a single appointment", async () => {
    await openSeriesDialog();
    expect(byId.get("ev-series-note")!.hidden).toBe(false);
    await openOn(single(), []);
    expect(byId.get("ev-series-note")!.hidden).toBe(true);
  });
  test("the line is in the page markup under the reminder note, hidden by default", () => {
    const html = readFileSync("frontend/index.html", "utf8");
    expect(html).toMatch(/<p id="ev-remind-note"[^>]*><\/p>\s*<p id="ev-series-note" class="muted" hidden>Applies to every date of this series\.<\/p>/);
    expect(html).toContain(LINE);
  });
});

describe("[item 5] no separate-appointment note", () => {
  test("the note module and every use of it are gone; the saving dialog never dispatches a note", async () => {
    expect(existsSync("frontend/notices.ts")).toBe(false);
    for (const f of ["frontend/dialog.ts", "frontend/calendar.ts", "frontend/main.ts"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/separatedNoteText|tide:note|initNotices|notices\.ts/);
    }
    const notes: unknown[] = [];
    document.addEventListener("tide:note", (e) => notes.push(e));
    await openSeriesDialog();
    byId.get("ev-title")!.value = "Renamed";
    await click("ev-save");
    await click("scope-all");
    expect(notes).toEqual([]);
  });
  test("the backend no longer offers the notice operations on either side of the seam", () => {
    const rs = readFileSync("src-tauri/src/lib.rs", "utf8");
    const sc = readFileSync("src/persistence/bridges/sidecar_server.ts", "utf8");
    expect(rs).not.toMatch(/local_notice/);
    expect(sc).not.toMatch(/local_notice/);
    expect(rs).toContain('"make_series"');
    expect(sc).toContain('case "make_series"');
  });
});
