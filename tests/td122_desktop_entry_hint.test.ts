// TD-122: Linux reminder notifications must carry a desktop-entry hint (the id of Tide's installed
// .desktop file, given by the shell in TIDE_DESKTOP_ENTRY) so KDE keeps them in its history.
// No env var (tests, plain runs) or an invalid value: no hint, as before.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { argsFor } from "../src/application/notification_delivery.ts";

describe("TD-122: desktop-entry hint", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.TIDE_DESKTOP_ENTRY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TIDE_DESKTOP_ENTRY;
    else process.env.TIDE_DESKTOP_ENTRY = saved;
    vi.restoreAllMocks();
  });

  test("notify-send gets --hint=string:desktop-entry:<id>", () => {
    process.env.TIDE_DESKTOP_ENTRY = "Tide";
    const a = argsFor("notify-send", false, "S", "B")!;
    expect(a).toContain("--hint=string:desktop-entry:Tide");
    expect(a.slice(-2)).toEqual(["S", "B"]);
  });

  test("gdbus gets the desktop-entry variant in the hints dict", () => {
    process.env.TIDE_DESKTOP_ENTRY = "com.tide.app";
    const a = argsFor("gdbus", false, "S", "B")!;
    expect(a).toContain("{'desktop-entry': <'com.tide.app'>}");
    expect(a).not.toContain("{}");
  });

  test("dbus-send gets dict:string:variant:desktop-entry,string:<id>", () => {
    process.env.TIDE_DESKTOP_ENTRY = "Tide";
    const a = argsFor("dbus-send", false, "S", "B")!;
    expect(a).toContain("dict:string:variant:desktop-entry,string:Tide");
  });

  test("no env var: no hint in any strategy (today's arguments)", () => {
    delete process.env.TIDE_DESKTOP_ENTRY;
    expect(argsFor("notify-send", false, "S", "B")!.join(" ")).not.toContain("desktop-entry");
    expect(argsFor("gdbus", false, "S", "B")).toContain("{}");
    expect(argsFor("dbus-send", false, "S", "B")).toContain("dict:string:variant:");
  });

  test("empty env var: no hint", () => {
    process.env.TIDE_DESKTOP_ENTRY = "";
    expect(argsFor("notify-send", false, "S", "B")!.join(" ")).not.toContain("desktop-entry");
    expect(argsFor("gdbus", false, "S", "B")).toContain("{}");
  });

  test("invalid id is ignored, logged to stderr, and never reaches an argument", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const bad of ["Ti de", "a';rm", "x<y>", "a,b", "é"]) {
      process.env.TIDE_DESKTOP_ENTRY = bad;
      for (const s of ["notify-send", "gdbus", "dbus-send"]) {
        const joined = argsFor(s, false, "S", "B")!.join("\u0000");
        expect(joined).not.toContain("desktop-entry");
        expect(joined).not.toContain(bad);
      }
    }
    expect(err).toHaveBeenCalled();
  });

  test("Windows strategies are unchanged by the variable", () => {
    process.env.TIDE_DESKTOP_ENTRY = "Tide";
    expect(argsFor("powershell-toast", false, "S", "B")!.join(" ")).not.toContain("desktop-entry");
  });
});
