// Step B, B14 (dialog, store, Rust command) and B15 (schema), TD-081, DC-22 amendment (B) C.12, DC-07 D.
// Dialog part: same DOM stub as tests/reminder_dialog.test.ts; the reminder store calls are recorded
// by a partial mock of frontend/store.ts. Needed element ids and store signature: SEAMS.md S-6, S-7.
import { describe, expect, test, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "../src/persistence/database.ts";
import { SCHEMA_VERSION } from "../src/persistence/schema.ts";

const rem = vi.hoisted(() => ({
  get: null as null | { minutesBefore: number; enabled: boolean; atTime?: string | null; count?: number },
  sets: [] as Array<[string, number, string | null | undefined]>,
  clears: [] as string[],
  fmt: "24h" as "24h" | "12h",
  invokes: [] as Array<[string, Record<string, unknown>]>,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => { rem.invokes.push([cmd, args]); return null; },
}));
vi.mock("../frontend/theme.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, getTimeFormat: () => rem.fmt };
});
vi.mock("../frontend/store.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    getReminder: async () => rem.get,
    setReminder: async (id: string, m: number, at?: string | null) => { rem.sets.push([id, m, at]); },
    clearReminder: async (id: string) => { rem.clears.push(id); },
  };
});
import { attachSelect } from "./helpers/select_stub.ts";
import { initDialog, normalizeTime } from "../frontend/dialog.ts";
import * as engine from "../src/application/reminder_engine.ts";
const DEFAULT_ALL_DAY_REMINDER_TIME = (engine as any).DEFAULT_ALL_DAY_REMINDER_TIME as string;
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

/** A <select> that behaves like the browser's (standard HTMLSelectElement API, tests/helpers/select_stub.ts):
 *  assigning a value that is not one of its options leaves value "". */
class SelectEl extends DomEl {
  constructor(values: string[], initial: string) {
    super("select");
    attachSelect(this as any, values, initial, () => new DomEl("option") as any);
  }
}
/** the real option values of #ev-remind-minutes in frontend/index.html */
const REMIND_OPTIONS = ["5", "10", "15", "30", "60", "1440"];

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
  byId.set("ev-remind-minutes", new SelectEl(REMIND_OPTIONS, "15"));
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
const el = (id: string): DomEl => (globalThis as any).document.getElementById(id) as DomEl;
async function save(): Promise<void> {
  el("ev-save").dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
}
async function toggleWholeDay(on: boolean): Promise<void> {
  el("ev-allday").checked = on;
  el("ev-allday").dispatch("change");
}
function tick(on: boolean): void { el("ev-remind-on").checked = on; el("ev-remind-on").dispatch("change"); }
/** capture the inline error line the dialog shows above the footer */
const errorNodes: DomEl[] = [];
function captureErrors(): string[] {
  const msgs: string[] = [];
  errorNodes.length = 0;
  const dlgEl = el("event-dialog") as unknown as { querySelector: (s: string) => unknown };
  const orig = dlgEl.querySelector.bind(dlgEl);
  const menu = { parentElement: { insertBefore: (n: DomEl) => { msgs.push(n.textContent); errorNodes.push(n); } } };
  dlgEl.querySelector = (s: string) => (s === "menu" ? menu : orig(s));
  return msgs;
}

describe("B14 dialog: whole-day events offer 'Remind me the day before at [time]'", () => {
  test("B14: whole-day shows the time box and hides the minutes list; a timed event is the other way round", async () => {
    await openOn(evt(true));
    expect(el("ev-remind-row").style.display ?? "", "the row is offered").toBe("");
    expect(el("ev-remind-time").style.display ?? "", "time box shown").not.toBe("none");
    expect(el("ev-remind-minutes").style.display, "minutes list hidden").toBe("none");
    await openOn(evt(false));
    expect(el("ev-remind-time").style.display, "time box hidden for timed").toBe("none");
    expect(el("ev-remind-minutes").style.display ?? "").not.toBe("none");
  });

  test("B14: switching Whole day on and off swaps which control shows; the ticked state is kept", async () => {
    rem.get = { minutesBefore: 15, enabled: true, count: 1 };
    await openOn(evt(false));
    expect(el("ev-remind-on").checked).toBe(true);
    await toggleWholeDay(true);
    expect(el("ev-remind-time").style.display ?? "").not.toBe("none");
    expect(el("ev-remind-minutes").style.display).toBe("none");
    expect(el("ev-remind-on").checked, "ticked state kept").toBe(true);
    await toggleWholeDay(false);
    expect(el("ev-remind-time").style.display).toBe("none");
    expect(el("ev-remind-on").checked).toBe(true);
  });

  test("B14: ticking Remind me on a whole-day event pre-fills 20:00", async () => {
    rem.get = null;
    await openOn(evt(true));
    tick(true);
    expect(el("ev-remind-time").value).toBe("20:00");
  });

  test("B14: a reminder without a time shows 20:00; one with a time shows it", async () => {
    rem.get = { minutesBefore: 0, enabled: true, atTime: null, count: 1 };
    await openOn(evt(true));
    expect(el("ev-remind-on").checked).toBe(true);
    expect(el("ev-remind-time").value).toBe("20:00");
    rem.get = { minutesBefore: 0, enabled: true, atTime: "21:30", count: 1 };
    await openOn(evt(true));
    expect(el("ev-remind-time").value).toBe("21:30");
  });

  test("B14: saving writes the time (24-hour) with minutes 0; the untouched default writes 20:00", async () => {
    rem.get = null;
    await openOn(evt(true));
    tick(true);
    el("ev-remind-time").value = "21:30";
    await save();
    expect(rem.sets).toEqual([["evt-1", 0, "21:30"]]);
    rem.sets.length = 0;
    await openOn(evt(true));
    tick(true);
    await save();
    expect(rem.sets, "the value shown is the value saved").toEqual([["evt-1", 0, "20:00"]]);
  });

  test("B14: unticking and saving clears the reminder", async () => {
    rem.get = { minutesBefore: 0, enabled: true, atTime: "21:30", count: 1 };
    await openOn(evt(true));
    tick(false);
    await save();
    expect(rem.clears).toEqual(["evt-1"]);
    expect(rem.sets).toEqual([]);
  });

  // M4 (owner: the contract wins over S-6): C.12 says the time box is the "Same control as Start", so it accepts and
  // normalises exactly what Start's normalizeTime does (frontend/dialog.ts) and rejects what Start rejects.
  test("B14: invalid text (what Start rejects) blocks Save with 'Enter a time like 20:00.' (nothing is written); the error is announced (role=alert)", async () => {
    rem.get = null;
    await openOn(evt(true));
    const errors = captureErrors();
    tick(true);
    for (const bad of ["25:00", "24:00", "12:60", "930", "abc", "", "  "]) {
      expect(normalizeTime(bad), `precondition: Start rejects '${bad}'`).toBeNull();
      el("ev-remind-time").value = bad;
      await save();
      expect(updates, `'${bad}' blocks the save`).toHaveLength(0);
      expect(rem.sets).toEqual([]);
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((m) => m === "Enter a time like 20:00.")).toBe(true);
    expect(errorNodes.every((n) => n.getAttribute("role") === "alert"), "N1: the real setAttribute('role','alert') path ran").toBe(true);
  });

  test("B14: the time box accepts everything Start accepts and saves Start's normalised 24-hour value", async () => {
    rem.get = null;
    for (const input of ["9", "8:00", "20", "9:5", "21.30", "9h30", "9:30pm", "9pm", "12am", "at 9", " 7:15 "]) {
      const want = normalizeTime(input);
      expect(want, `precondition: Start accepts '${input}'`).not.toBeNull();
      rem.sets.length = 0;
      updates.length = 0;
      await openOn(evt(true));
      tick(true);
      el("ev-remind-time").value = input;
      await save();
      expect(updates, `'${input}' does not block the save`).toHaveLength(1);
      expect(rem.sets, `'${input}' is saved as ${want}`).toEqual([["evt-1", 0, want]]);
    }
  });

  test("B14: the time box follows the 24h / 12h setting: AM/PM toggle only in 12-hour mode", async () => {
    const toggle = new DomEl("button");
    toggle.classList.add("ampm-toggle");
    toggle.dataset.for = "ev-remind-time";
    el("event-dialog").appendChild(toggle);
    rem.get = { minutesBefore: 0, enabled: true, atTime: "21:30", count: 1 };
    rem.fmt = "24h";
    await openOn(evt(true));
    expect(toggle.hidden, "24h: no toggle").toBe(true);
    expect(el("ev-remind-time").value, "stored value is 24-hour").toBe("21:30");
    rem.fmt = "12h";
    await openOn(evt(true));
    expect(toggle.hidden, "12h: toggle shown for a whole-day reminder").toBe(false);
    expect(toggle.textContent).toBe("PM");
    expect(el("ev-remind-time").value, "stored value stays 24-hour").toBe("21:30");
    rem.fmt = "24h";
  });

  test("B14: the engine and the dialog use ONE default constant (20:00)", async () => {
    expect(DEFAULT_ALL_DAY_REMINDER_TIME).toBe("20:00");
    rem.get = null;
    await openOn(evt(true));
    tick(true);
    expect(el("ev-remind-time").value).toBe(DEFAULT_ALL_DAY_REMINDER_TIME);
    const src = readFileSync(join(import.meta.dirname, "..", "frontend", "dialog.ts"), "utf8");
    expect(src, "implemented in source: dialog imports the shared constant").toContain("DEFAULT_ALL_DAY_REMINDER_TIME");
    expect(src.includes('"20:00"'), "implemented in source: no second hard-coded copy in the dialog").toBe(false);
  });
});

describe("M2 (minutes list default): a stored minutes value that is not a list option shows the default 15 and saves 15", () => {
  const sel = (): SelectEl => el("ev-remind-minutes") as unknown as SelectEl;
  test("M2: whole-day reminder (stored minutes 0), reopened, Whole day unticked, reminder still ticked -> list shows 15; saving writes minutes 15", async () => {
    rem.get = { minutesBefore: 0, enabled: true, atTime: "21:30", count: 1 };
    await openOn(evt(true));
    expect(el("ev-remind-on").checked).toBe(true);
    await toggleWholeDay(false);
    el("ev-start-t").value = "09:00"; el("ev-end-t").value = "10:00"; // the event becomes a timed one
    expect(el("ev-remind-on").checked, "reminder still ticked").toBe(true);
    expect(sel().value, "the list shows its default, not an empty / zero choice").toBe("15");
    await save();
    expect(updates, "the save went through").toHaveLength(1);
    expect(rem.sets).toEqual([["evt-1", 15, undefined]]);
  });
  // CHANGED (DC-23 A.4.10): a stored value outside the list is shown as its own entry on a TIMED appointment, no longer as 15.
  // The part about a 0 left over from a WHOLE-DAY reminder stays (first test, DC-22 C.8).
  test("M2 / A.4.10: a stored value outside the list (45, 7, 0) is shown as itself on a timed appointment; a stored option (30, 1440, 5) is shown as is", async () => {
    for (const [stored, shown] of [[45, "45"], [7, "7"], [0, "0"], [30, "30"], [1440, "1440"], [5, "5"]] as const) {
      rem.get = { minutesBefore: stored, enabled: true, count: 1 };
      await openOn(evt(false));
      expect(sel().value, `stored ${stored}`).toBe(shown);
    }
  });
});

describe("B14 store call carries at_time", () => {
  test("B14: setReminder(id, 0, '21:30') invokes set_reminder with at_time; without a time the field is absent or null", async () => {
    // The REAL store (vi.importActual bypasses the partial mock above); only @tauri-apps/api/core is mocked.
    const realStore = (await vi.importActual("../frontend/store.ts")) as { setReminder: (id: string, m: number, at?: string | null) => Promise<void> };
    rem.invokes.length = 0;
    await realStore.setReminder("e1", 0, "21:30");
    await realStore.setReminder("e1", 15);
    const calls = rem.invokes.filter(([c]) => c === "set_reminder").map(([, a]) => a);
    expect(calls[0]).toEqual({ event_id: "e1", minutes_before: 0, enabled: true, at_time: "21:30" });
    expect(calls, "both calls reached the mocked invoke").toHaveLength(2);
    expect(calls[1]!.at_time ?? null, "timed save: no at_time (absent or null)").toBeNull();
    expect(calls[1]!.minutes_before).toBe(15);
  });
});

describe("B14 build artifact: the Rust command and the allow-list carry at_time (a dropped field is silent)", () => {
  const rs = readFileSync(join(import.meta.dirname, "..", "src-tauri", "src", "lib.rs"), "utf8");
  test("B14: #[tauri::command] set_reminder takes at_time: Option<String> and forwards it to the backend", () => {
    const m = /async fn set_reminder\(([\s\S]*?)\) -> Result<serde_json::Value, String> \{([\s\S]*?)\n\}\n/.exec(rs);
    expect(m, "set_reminder found").not.toBeNull();
    expect(m![1]).toMatch(/at_time:\s*Option<String>/);
    expect(m![2]).toMatch(/"at_time":\s*at_time/);
  });
  test("B14: regression guard: set_reminder stays in the sync_op allow-list and in the invoke handler", () => {
    expect(rs).toMatch(/"get_reminder",\s*\n\s*"set_reminder",\s*\n\s*"clear_reminder"/);
    expect(rs).toMatch(/get_reminder,\s*\n\s*set_reminder,\s*\n\s*clear_reminder,/);
  });
});

// ---------------------------------------------------------------------------------------------
describe("B15 schema version 13 (DC-07 amendment D)", () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "tide-stepb-b15-")); dirs.push(d); return d; };
  const cols = (db: Database.Database, t: string): string[] =>
    (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
  const tables = (db: Database.Database): string[] =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
  const version = (db: Database.Database): number => (db.prepare("SELECT version FROM schema_version").get() as { version: number }).version;
  const snapshot = (db: Database.Database): string => JSON.stringify({
    events: db.prepare("SELECT * FROM events ORDER BY event_id").all(),
    changes: db.prepare("SELECT * FROM changes ORDER BY change_id").all(),
    reminders: db.prepare("SELECT member_id, entity_id, collection_path, minutes_before, enabled, updated_hlc FROM reminders ORDER BY member_id").all(),
  });

  test("B15: a fresh database is version 13 with reminders.at_time and reminder_first_seen (columns per D.3)", () => {
    const db = openDatabase({ path: join(tmp(), "fresh.db") });
    expect(SCHEMA_VERSION).toBe(16); // batch C: direct-link unpair step
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(cols(db, "reminders")).toContain("at_time");
    expect(tables(db)).toContain("reminder_first_seen");
    expect(cols(db, "reminder_first_seen").sort()).toEqual(["ends_at_ms", "event_id", "first_seen_ms", "schedule_key"]);
    db.close();
  });

  function makeV12(p: string): void {
    let db = openDatabase({ path: p });
    db.prepare("INSERT OR IGNORE INTO calendars (calendar_id,title,created_hlc,updated_hlc) VALUES ('local','Home',1,1)").run();
    db.prepare("INSERT INTO events (event_id, calendar_id, title, description, all_day, start_date, end_date, created_hlc, updated_hlc) VALUES ('e-1','local','T','',1,'2027-03-02','2027-03-02',1,1)").run();
    db.prepare("INSERT INTO reminders (member_id, entity_id, collection_path, minutes_before, enabled, updated_hlc) VALUES ('rem-1','e-1','reminders',0,1,5)").run();
    db.exec("DROP TABLE IF EXISTS reminder_first_seen");
    db.exec("ALTER TABLE reminders DROP COLUMN at_time");
    db.prepare("UPDATE schema_version SET version = 12").run();
    db.close();
  }

  test("B15: a version 12 database lacking at_time and reminder_first_seen is repaired by ONE open, data-neutral", () => {
    const p = join(tmp(), "v12.db");
    makeV12(p);
    const raw = new Database(p);
    expect(version(raw)).toBe(12);
    expect(cols(raw, "reminders"), "precondition").not.toContain("at_time");
    const before = snapshot(raw);
    raw.close();
    const db = openDatabase({ path: p });
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(cols(db, "reminders")).toContain("at_time");
    expect(tables(db)).toContain("reminder_first_seen");
    expect(snapshot(db), "row counts and contents identical").toBe(before);
    expect((db.prepare("SELECT at_time FROM reminders WHERE member_id = 'rem-1'").get() as { at_time: string | null }).at_time, "no backfill (decision 2d)").toBeNull();
    db.close();
  });

  test("B15: a database already stamped 13 but missing the column and the table is repaired at open (idempotent repair branch)", () => {
    const p = join(tmp(), "v13drift.db");
    makeV12(p);
    const raw = new Database(p);
    raw.prepare("UPDATE schema_version SET version = 13").run();
    raw.close();
    const db = openDatabase({ path: p });
    expect(cols(db, "reminders")).toContain("at_time");
    expect(tables(db)).toContain("reminder_first_seen");
    db.close();
    const again = openDatabase({ path: p }); // idempotent
    expect(version(again)).toBe(SCHEMA_VERSION);
    again.close();
  });

  test("B15: reminder_first_seen is local-only: absent from a full-state copy", async () => {
    const { buildSnapshot, applySnapshot } = await import("../src/sync/full_state.ts");
    const { emptyKnowledge } = await import("../src/sync/knowledge_state.ts");
    const sender = openDatabase({ path: join(tmp(), "s.db") });
    sender.prepare("INSERT INTO reminder_first_seen (schedule_key, event_id, first_seen_ms, ends_at_ms) VALUES ('MKR-KEY|MKR-EVT|1','MKR-EVT',2,3)").run();
    const snaps: any[] = [];
    buildSnapshot(sender, (x: any) => snaps.push(x));
    expect(JSON.stringify(snaps)).not.toContain("MKR-KEY");
    const receiver = openDatabase({ path: join(tmp(), "r.db") });
    for (const x of snaps) applySnapshot(receiver, x, emptyKnowledge());
    expect((receiver.prepare("SELECT COUNT(*) n FROM reminder_first_seen").get() as any).n).toBe(0);
    sender.close(); receiver.close();
  });
});
