// DC-29 slice 6c, Conflicts on a phone (4.13): TR-13 and the Back rows of 4.19 that belong to it.
// Real index.html, real conflicts / phone_screens / back modules, 360 px wide.
import { afterEach, describe, expect, test, vi } from "vitest";
import { FEl, FEvent, installDom, settle, type PhoneEnv } from "./helpers/phone_dom.ts";

const calls: Array<{ op: string; args: unknown }> = [];
let details: Record<string, unknown> = {};
vi.mock("../frontend/devices.ts", () => ({
  syncOp: vi.fn(async (op: string, args?: Record<string, unknown>) => {
    calls.push({ op, args });
    if (op === "list_conflicts") {
      const ids = Object.keys(details);
      return { total_unresolved: ids.length, conflicts: ids.map((id) => ({ conflict_id: id, entity_id: "e-1", field_path: "title", status: "unresolved", participant_count: 2 })) };
    }
    if (op === "list_events") return [{ id: "e-1", startMs: Date.UTC(2026, 10, 15, 18) }];
    if (op === "conflict_detail") {
      const d = details[String(args?.conflict_id)];
      if (d === undefined) throw new Error("no conflict");
      return d;
    }
    if (op === "resolve_conflict") {
      delete details[String(args?.conflict_id)];
      return {};
    }
    return null;
  }),
}));

const detail = (id: string, remote: string) => ({
  conflict_id: id,
  entity_id: "e-1",
  entity_title: "Team lunch",
  field_path: "title",
  status: "unresolved",
  local_change_id: "c-local",
  candidates: [
    { change_id: "c-local", device_id: "d-self", device_name: "This device", deleted: false, value: "Team lunch", hlc_timestamp: 1 },
    { change_id: "c-remote", device_id: "d-other", device_name: "Laptop", deleted: false, value: remote, hlc_timestamp: 2 },
  ],
});

let env: PhoneEnv;
const $ = (id: string): FEl => env.doc.getElementById(id)!;
const flush = async () => {
  for (let i = 0; i < 12; i++) await settle();
};
const text = (e: FEl | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();

async function boot(width = 360) {
  vi.resetModules();
  calls.length = 0;
  env = installDom(width);
  const conflicts = await import("../frontend/conflicts.ts");
  const sheets = await import("../frontend/phone_sheets.ts");
  const screens = await import("../frontend/phone_screens.ts");
  const back = await import("../frontend/back.ts");
  sheets.initSheets();
  screens.initScreens();
  back.initBack();
  conflicts.initConflicts();
  return { conflicts, back };
}
afterEach(async () => {
  await flush();
  env?.restore();
});

describe("TR-13: Conflicts, list then detail by attribute", () => {
  test("TR-13 the list pane shows first; choosing a row switches the pane attribute to detail; the app bar says Conflict", async () => {
    details = { a: detail("a", "Team lunch at the harbour"), b: detail("b", "Dinner") };
    const { conflicts } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    const dlg = $("conflict-dialog");
    expect(dlg.getAttribute("data-pane")).toBe("list");
    expect(text($("conflict-title"))).toBe("Conflicts");
    env.doc.querySelectorAll(".conflict-row")[0]!.click();
    await flush();
    expect(dlg.getAttribute("data-pane")).toBe("detail");
    expect(text($("conflict-title"))).toBe("Conflict");
  });

  test("TR-13 the two Keep buttons have the same class and neither has autofocus (DC-14 4.2)", async () => {
    details = { a: detail("a", "Team lunch at the harbour") };
    const { conflicts } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    env.doc.querySelectorAll(".conflict-row")[0]!.click();
    await flush();
    const keeps = $("conflict-detail").querySelectorAll(".conflict-actions button").filter((b) => text(b).startsWith("Keep"));
    expect(keeps.map((b) => text(b))).toEqual(["Keep this device's", "Keep Laptop's"]);
    expect(new Set(keeps.map((b) => b.className)).size).toBe(1);
    expect(keeps.every((b) => !b.hasAttribute("autofocus"))).toBe(true);
    // 4.13b order: the two Keep, then Decide later
    expect($("conflict-detail").querySelectorAll(".conflict-actions button").map((b) => text(b))).toEqual(["Keep this device's", "Keep Laptop's", "Decide later"]);
  });

  test("TR-13 after Keep the next conflict opens in detail; with none left the list shows the empty text", async () => {
    details = { a: detail("a", "Lunch one"), b: detail("b", "Lunch two") };
    const { conflicts } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    env.doc.querySelectorAll(".conflict-row")[0]!.click();
    await flush();
    const keep = () => $("conflict-detail").querySelectorAll(".conflict-actions button").find((b) => text(b) === "Keep this device's")!;
    keep().click();
    await flush();
    expect(calls.filter((c) => c.op === "resolve_conflict").map((c) => (c.args as { conflict_id: string }).conflict_id)).toEqual(["a"]);
    expect($("conflict-dialog").getAttribute("data-pane")).toBe("detail"); // b opened by itself
    expect(env.doc.querySelectorAll(".conflict-row").length).toBe(1);
    keep().click();
    await flush();
    expect($("conflict-dialog").getAttribute("data-pane")).toBe("list");
    expect(text($("conflict-list"))).toBe("No unresolved conflicts.");
    expect(calls.filter((c) => c.op === "resolve_conflict").length).toBe(2);
  });

  test("TR-13 a conflict is marked by the word Conflict and a warning glyph on a phone (4.13e), and only there", async () => {
    details = { a: detail("a", "Lunch one") };
    const { conflicts } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    expect(env.doc.querySelectorAll(".conflict-row .conflict-mark").map((m) => text(m))).toEqual(["⚠ Conflict"]);
    await env.restore();
    env = installDom(900);
    vi.resetModules();
    const wide = await import("../frontend/conflicts.ts");
    wide.openConflictsDialog();
    await flush();
    expect(env.doc.querySelectorAll(".conflict-mark").length).toBe(0);
    expect($("conflict-dialog").getAttribute("data-pane")).toBe("list"); // harmless attribute; desktop css ignores it
  });
});

describe("TR-12 rows: Back in Conflicts", () => {
  test("TR-12 Back in DETAIL shows LIST and resolves nothing; Back in LIST closes the screen; Escape does the same through the one function", async () => {
    details = { a: detail("a", "Lunch one") };
    const { conflicts, back } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    env.doc.querySelectorAll(".conflict-row")[0]!.click();
    await flush();
    expect(text($("conflict-title"))).toBe("Conflict");
    expect(back.handleBack()).toBe(true);
    expect($("conflict-dialog").getAttribute("data-pane")).toBe("list");
    expect(text($("conflict-title"))).toBe("Conflicts"); // the app bar names the pane again after Back
    expect($("conflict-dialog").open).toBe(true);
    expect(calls.some((c) => c.op === "resolve_conflict" || c.op === "skip_conflict")).toBe(false);
    // Escape in the detail pane: same outcome
    env.doc.querySelectorAll(".conflict-row")[0]!.click();
    await flush();
    $("conflict-dialog").dispatchEvent(new FEvent("keydown", { key: "Escape", cancelable: true }));
    expect($("conflict-dialog").getAttribute("data-pane")).toBe("list");
    expect(back.handleBack()).toBe(true);
    await flush();
    expect($("conflict-dialog").open).toBe(false);
    expect(back.handleBack()).toBe(false); // bare calendar: the shell leaves the app
  });

  test("4.19 the app bar of the screen has a Back button with a name, and the title is the dialog's label", async () => {
    details = {};
    const { conflicts } = await boot();
    conflicts.openConflictsDialog();
    await flush();
    const bar = $("conflict-dialog-bar");
    expect(bar.querySelector("button")!.getAttribute("aria-label")).toBe("Back");
    expect($("conflict-dialog").getAttribute("aria-labelledby")).toBe("conflict-title");
    expect(bar.contains($("conflict-title"))).toBe(true);
  });
});
