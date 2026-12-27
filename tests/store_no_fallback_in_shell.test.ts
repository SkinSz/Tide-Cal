// F1 (TD-149 WP 3a review): inside the Tide shell a backend error must reach the caller; the session must never
// switch to the localStorage copy (events shown by the UI would never reach the database). A plain browser keeps
// its fallback.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const INPUT = { title: "Dentist", description: "", startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, allDay: false };

function stubLocalStorage(): Map<string, string> {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
  return m;
}

beforeEach(() => {
  vi.resetModules(); // the fallback flag is module state
  invoke.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (globalThis as { localStorage?: unknown }).localStorage;
  vi.restoreAllMocks();
});

describe("store fallback", () => {
  test("in the shell a failed create is rejected and the next list does not come from localStorage", async () => {
    const ls = stubLocalStorage();
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invoke.mockRejectedValueOnce(new Error("Background service not responding"));
    invoke.mockResolvedValueOnce([]);
    const store = await import("../frontend/store.ts");
    await expect(store.createEvent(INPUT)).rejects.toThrow("Background service not responding");
    expect(ls.size).toBe(0); // nothing was written to the local copy
    expect(await store.listEvents()).toEqual([]);
    expect(invoke).toHaveBeenLastCalledWith("list_events", expect.anything());
  });

  test("in the shell a failed list is rejected too, and later calls still go to the backend", async () => {
    stubLocalStorage();
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invoke.mockRejectedValueOnce(new Error("down"));
    invoke.mockResolvedValueOnce({ id: "e1", ...INPUT });
    const store = await import("../frontend/store.ts");
    await expect(store.listEvents()).rejects.toThrow("down");
    const made = await store.createEvent(INPUT);
    expect(made.id).toBe("e1");
    expect(invoke).toHaveBeenLastCalledWith("create_event", { input: INPUT });
  });

  test("in the shell a failed series lookup shows no series, not the local copy", async () => {
    const ls = stubLocalStorage();
    ls.set("tide.series.v1", JSON.stringify([{ seriesId: "s1", baseEventId: "e1", recurrenceRule: "FREQ=DAILY" }]));
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invoke.mockRejectedValueOnce(new Error("down"));
    const store = await import("../frontend/store.ts");
    expect(await store.listSeries()).toEqual([]);
  });

  test("in a plain browser the fallback still works", async () => {
    const ls = stubLocalStorage();
    invoke.mockRejectedValue(new Error("no tauri"));
    const store = await import("../frontend/store.ts");
    const made = await store.createEvent(INPUT);
    expect(ls.size).toBe(1);
    const listed = await store.listEvents();
    expect(listed.map((e) => e.id)).toEqual([made.id]);
  });
});
