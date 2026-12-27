// TD-009 regression test: the Cancel button for a pending pairing offer in
// the Devices dialog. Uses the same minimal in-file DOM stub pattern as
// month_view_clicks.test.ts, plus a mocked @tauri-apps/api/core so the real
// frontend/devices.ts code runs end to end:
//   * create code (pairing_offer resolves)  -> cancel button visible
//   * supersede (create a second offer)     -> cancel button still visible
//   * cancel click                          -> syncOp("cancel_pairing_offer"),
//                                              button hidden, "Pairing offer
//                                              cancelled" in devices-log
//   * cancel click with backend error       -> button stays visible, inline
//                                              error logged
//   * dialog close event                    -> button hidden
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

type Listener = (e: unknown) => void;

const byId = new Map<string, DomEl>();

class DomEl {
  hidden = false;
  value = "";
  textContent = "";
  children: DomEl[] = [];
  listeners = new Map<string, Set<Listener>>();
  appendChild(child: DomEl): DomEl {
    this.children.push(child);
    return child;
  }
  prepend(child: DomEl): void {
    this.children.unshift(child);
  }
  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ target: this });
  }
  querySelector(sel: string): DomEl {
    const id = sel.replace(/^#/, "");
    if (!byId.has(id)) byId.set(id, new DomEl());
    return byId.get(id)!;
  }
  open = false;
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.dispatch("close");
  }
}

function installDom(): void {
  byId.clear();
  (globalThis as { document?: unknown }).document = {
    createElement: () => new DomEl(),
    getElementById: (id: string) => {
      if (!byId.has(id)) byId.set(id, new DomEl());
      return byId.get(id)!;
    },
  };
}

const { invoke } = await import("@tauri-apps/api/core");
const mockInvoke = vi.mocked(invoke);

const prevDoc = (globalThis as { document?: unknown }).document;

beforeEach(() => {
  installDom();
  (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  mockInvoke.mockReset();
});

afterEach(() => {
  (globalThis as { document?: unknown }).document = prevDoc;
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

async function openScreen(): Promise<void> {
  const { initDevices } = await import("../frontend/devices.ts");
  initDevices();
  mockInvoke.mockResolvedValue({ qr_text: "PAIR-CODE" });
  byId.get("btn-devices")!.dispatch("click"); // opening the screen creates the offer by itself
  await vi.waitFor(() => expect(byId.get("pairing-code-out")!.value).toBe("PAIR-CODE"));
}

const opCalls = (op: string) => mockInvoke.mock.calls.filter((c) => (c[1] as { op?: string } | undefined)?.op === op).length;

describe("TD-009 (reworked 2026-12-25): leaving the screen cancels the offer", () => {
  test("opening the screen creates exactly one offer and there is no Cancel offer button in the page", async () => {
    await openScreen();
    expect(opCalls("pairing_offer")).toBe(1);
    expect(opCalls("cancel_pairing_offer")).toBe(0);
    const html = (await import("node:fs")).readFileSync(new URL("../frontend/index.html", import.meta.url), "utf8");
    expect(html).not.toContain("btn-pairing-cancel");
    expect(html).not.toContain("btn-pairing-show");
  });

  test("closing the dialog sends cancel_pairing_offer exactly once and clears the code", async () => {
    await openScreen();
    byId.get("devices-dialog")!.close();
    await vi.waitFor(() => expect(opCalls("cancel_pairing_offer")).toBe(1));
    expect(byId.get("pairing-code-out")!.value).toBe("");
    byId.get("devices-dialog")!.close(); // a second close event sends nothing more
    await new Promise((r) => setTimeout(r, 20));
    expect(opCalls("cancel_pairing_offer")).toBe(1);
  });

  test("a backend error while cancelling does not keep the code on screen", async () => {
    await openScreen();
    mockInvoke.mockRejectedValue(new Error("sidecar gone"));
    byId.get("devices-dialog")!.close();
    await vi.waitFor(() => expect(opCalls("cancel_pairing_offer")).toBe(1));
    expect(byId.get("pairing-code-out")!.value).toBe("");
  });

  test("leaving while the offer is still being created cancels it as soon as it exists", async () => {
    const { initDevices } = await import("../frontend/devices.ts");
    initDevices();
    let release!: () => void;
    mockInvoke.mockImplementation(async (_c: string, a?: unknown) => {
      if ((a as { op: string }).op === "pairing_offer") await new Promise<void>((r) => (release = r));
      return { qr_text: "LATE" };
    });
    byId.get("btn-devices")!.dispatch("click");
    await vi.waitFor(() => expect(opCalls("pairing_offer")).toBe(1));
    byId.get("devices-dialog")!.close();
    release();
    await vi.waitFor(() => expect(opCalls("cancel_pairing_offer")).toBe(1));
    expect(byId.get("pairing-code-out")!.value).toBe("");
  });
});
