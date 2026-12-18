// DC-19 Appendix A wiring that the Rust unit tests cannot see: the Windows uninstall hook (R6),
// the options window controls, and the command registration.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// NOT RUN ON WINDOWS. This pins the hook structure against Tauri's NSIS template (cli 2.11.4,
// read at its tag): the template deletes HKCU Run "Tide" in every uninstall without /UPDATE, and a
// manual reinstall runs the old uninstaller without /UPDATE, so a reinstall only keeps the choice
// when the Run value is saved before the uninstall and written back after the install.
describe("R6 (A.5.6): Windows reinstall keeps the start-up choice, uninstall removes it (text only)", () => {
  const nsh = read("src-tauri/windows/uninstaller.nsh");
  const macro = (name: string): string => {
    const i = nsh.indexOf(`!macro ${name}`);
    expect(i, `${name} must exist`).toBeGreaterThanOrEqual(0);
    return nsh.slice(i, nsh.indexOf("!macroend", i));
  };
  const RUN = '"Software\\Microsoft\\Windows\\CurrentVersion\\Run" "Tide"';
  const APPROVED =
    'DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "Tide"';

  it("uses the hook names the template calls", () => {
    for (const n of ["NSIS_HOOK_PREUNINSTALL", "NSIS_HOOK_POSTINSTALL", "NSIS_HOOK_POSTUNINSTALL"]) {
      expect(nsh).toContain(`!macro ${n}`);
    }
  });

  it("the save in PREUNINSTALL and the restore in POSTINSTALL use the same backup key and value", () => {
    const pre = macro("NSIS_HOOK_PREUNINSTALL");
    const post = macro("NSIS_HOOK_POSTINSTALL");
    const save = pre.match(/WriteRegStr HKCU "([^"]+)" "([^"]+)" "\$0"/);
    const load = post.match(/ReadRegStr \$0 HKCU "([^"]+)" "([^"]+)"/);
    expect(save, "PREUNINSTALL saves").not.toBeNull();
    expect(load, "POSTINSTALL reads").not.toBeNull();
    expect([load![1], load![2]]).toEqual([save![1], save![2]]);
    // read from and restored to the Run value
    expect(pre).toContain(`ReadRegStr $0 HKCU ${RUN}`);
    expect(post).toContain(`WriteRegStr HKCU ${RUN} "$0"`);
    // the backup is removed after the restore
    expect(post).toContain("DeleteRegValue HKCU");
  });

  it("saves only when the installer started the uninstaller (it runs in place)", () => {
    const pre = macro("NSIS_HOOK_PREUNINSTALL");
    expect(pre.indexOf('"$EXEDIR" == "$INSTDIR"')).toBeGreaterThanOrEqual(0);
    expect(pre.indexOf("WriteRegStr")).toBeGreaterThan(pre.indexOf('"$EXEDIR" == "$INSTDIR"'));
  });

  it("a real uninstall deletes both values; an update or reinstall deletes neither", () => {
    const un = macro("NSIS_HOOK_POSTUNINSTALL");
    const guard = un.indexOf("${If} $UpdateMode <> 1");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(un.indexOf('${AndIf} "$EXEDIR" != "$INSTDIR"')).toBeGreaterThan(guard);
    const end = un.indexOf("${EndIf}", guard);
    const body = un.slice(guard, end);
    expect(body).toContain(`DeleteRegValue HKCU ${RUN}`);
    expect(body).toContain(APPROVED);
    expect(un.match(/DeleteRegValue/g)?.length).toBe(2);
  });

  it("the Rust side writes the same key and value name", () => {
    const rs = read("src-tauri/src/autostart.rs");
    expect(rs).toContain('r"Software\\Microsoft\\Windows\\CurrentVersion\\Run"');
    expect(rs).toContain(
      'r"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run"',
    );
    expect(rs).toContain('RUN_VALUE: &str = "Tide"');
  });
});

describe("options window and shell wiring (A.3.1, A.5.1)", () => {
  const html = read("frontend/options.html");
  const ts = read("frontend/options.ts");
  const lib = read("src-tauri/src/lib.rs");

  it("shows a window hidden while minimized: un-minimize before show (A.3, A.4)", () => {
    const body = lib.slice(lib.indexOf("fn show_main("), lib.indexOf("fn show_main(") + 600);
    expect(body.indexOf("win.unminimize()")).toBeGreaterThan(-1);
    expect(body.indexOf("win.unminimize()")).toBeLessThan(body.indexOf("win.show()"));
  });

  it("chooses XWayland on a Wayland desktop before GTK starts (A.3.3)", () => {
    expect(lib.indexOf("window_policy::xwayland_backend(")).toBeGreaterThan(-1);
    expect(lib.indexOf("window_policy::xwayland_backend(")).toBeLessThan(lib.indexOf("tauri::Builder::default()"));
  });

  it("has the minimize checkbox and the three start choices", () => {
    expect(html).toContain('id="opt-minimize-to-tray"');
    for (const v of ["off", "window", "hidden"]) {
      expect(html).toContain(`name="opt-autostart" value="${v}"`);
    }
    expect(html).toMatch(/Wayland/);
  });

  it("after a system switch-off, only a click on a choice lets Save write it again; saving other options does not (A.5.4)", () => {
    expect(ts).toContain("autostartSwitchedOff && autostartTouched && mode !== \"off\"");
    expect(ts).toContain("radio.onclick = () => { autostartTouched = true; }");
    expect(ts.match(/autostartTouched = true/g)?.length, "set only by the click handler").toBe(1);
  });

  it("sends the minimize setting under its dotted key", () => {
    expect(ts).toContain('general_minimize_to_tray: "general.minimize_to_tray"');
    expect(lib).toContain('rename = "general.minimize_to_tray"');
  });

  it("registers both commands with snake_case args and calls them with the same names", () => {
    expect(lib).toMatch(/#\[tauri::command\(rename_all = "snake_case"\)\]\s*fn set_autostart\(mode:/);
    expect(lib).toMatch(/generate_handler!\[[\s\S]*get_autostart,\s*set_autostart,/);
    expect(ts).toContain('invoke<AutostartInfo>("get_autostart")');
    expect(ts).toContain('invoke("set_autostart", { mode })');
  });

  it("starts with the main window hidden; the shell shows it", () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    expect(conf.app.windows[0].visible).toBe(false);
  });
});

describe("options.ts mapping of the new key", () => {
  it("round-trips general.minimize_to_tray", async () => {
    vi.stubGlobal("document", {
      getElementById: () => ({ value: "", dataset: {}, hidden: false, textContent: "", checked: false, addEventListener: () => {}, focus: () => {} }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {},
      documentElement: { dataset: {}, lang: "" },
    });
    const m = (await import("../frontend/options.ts")) as unknown as {
      settingsFromShell: (r: Record<string, unknown>) => Record<string, unknown>;
      settingsToShell: (s: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(m.settingsFromShell({ "general.minimize_to_tray": true }).general_minimize_to_tray).toBe(true);
    expect(m.settingsToShell({ general_minimize_to_tray: true })["general.minimize_to_tray"]).toBe(true);
    vi.unstubAllGlobals();
  });
});
