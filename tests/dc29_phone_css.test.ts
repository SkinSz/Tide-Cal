// DC-29 slice 6a: the css rules of the phone form (TR-1, TR-17, and the css half of TR-26).
// A DOM test has no layout engine, so these read the css text.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { PHONE_MQ } from "../frontend/phone.ts";

const read = (f: string): string => readFileSync(join(import.meta.dirname, "../frontend", f), "utf8");
const desktopCss = read("style.css");
const optionsCss = read("options.css");
const phoneCss = read("phone.css");

/** The desktop files as they were before DC-29: hover rules sit alone inside `@media (hover: hover)`. */
const unwrapHover = (css: string): string => css.replace(/@media \(hover: hover\) \{\n(.*)\n\}\n/g, "$1\n");
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Rules inside the phone media block: [selector, declarations]. */
function phoneRules(): Array<[string, string]> {
  const css = phoneCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const open = css.indexOf("{");
  const body = css.slice(open + 1, css.lastIndexOf("}"));
  return [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1]!.trim().replace(/\s+/g, " "), m[2]!.replace(/\s+/g, " ").trim()]);
}

describe("TR-1: one breakpoint, desktop rules unchanged", () => {
  test("phone.css has exactly one @media rule and it is the PHONE_MQ of phone.ts", () => {
    const queries = [...phoneCss.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@media([^{]*)\{/g)].map((m) => m[1]!.trim());
    expect(queries).toEqual([PHONE_MQ]);
    expect(PHONE_MQ).toBe("(max-width: 599px), (pointer: coarse) and (max-height: 499px)");
  });

  test("nothing in phone.css sits outside the phone query", () => {
    const outside = phoneCss.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{[\s\S]*\}\s*$/, "").trim();
    expect(outside).toBe("");
  });

  test("no other width breakpoint in any stylesheet", () => {
    for (const css of [desktopCss, optionsCss]) expect(css).not.toMatch(/@media[^{]*(min|max)-width/);
  });

  test("the desktop rules are the ones from before DC-29, plus the QR pairing rules of 2026-12-25 the scan screen and the month list of 2026-12-27 (only hover wrapping differs)", () => {
    expect(sha(unwrapHover(desktopCss))).toBe("0421b3deb0649c65e73bce6f2fd39cd4b49e5d536df96d500af13b0dbae07d43");
    expect(sha(unwrapHover(optionsCss))).toBe("a49ec44061bbe88ebb82fc1c612314a522b78208b6c88bb4823190ce9bac47a8");
  });

  test("every hover effect sits inside @media (hover: hover); only the 'stay calm when disabled' rules are exempt", () => {
    for (const css of [desktopCss, optionsCss]) {
      const lines = css.split("\n");
      lines.forEach((l, i) => {
        if (!l.includes(":hover") || l.includes(":disabled:hover")) return;
        expect(lines[i - 1], l).toBe("@media (hover: hover) {");
      });
    }
  });
});

describe("TR-17: touch size and type by css text", () => {
  test("the touch-target rule gives every control class 48 x 48 px and touch-action: manipulation", () => {
    const rule = phoneRules().find(([sel]) => sel.split(",").map((s) => s.trim()).includes("button"));
    expect(rule, "a rule for button").toBeDefined();
    const [sel, decl] = rule!;
    for (const s of ["[role=\"button\"]", "select", "input:not([type=\"text\"]):not([type=\"hidden\"])", ".day-row"]) expect(sel).toContain(s);
    expect(decl).toMatch(/min-height:\s*48px/);
    expect(decl).toMatch(/min-width:\s*48px/);
    expect(decl).toMatch(/touch-action:\s*manipulation/);
  });

  test("exempt table: a day cell is a seventh of the width, 48 px from 348 px of screen upwards", () => {
    const cell = phoneRules().find(([sel]) => sel === ".pday" && /min-width/.test(_decl(sel)))!;
    expect(cell[1]).toMatch(/min-width:\s*min\(48px, calc\(\(100vw - 12px\) \/ 7\)\)/);
    function _decl(sel: string): string {
      return phoneRules().filter(([s]) => s === sel).map(([, d]) => d).join(" ");
    }
  });

  test("no phone rule sets a px font size; root font size is 100 %", () => {
    for (const [sel, decl] of phoneRules()) expect(decl, sel).not.toMatch(/font-size:\s*[\d.]+px/);
    const root = phoneRules().find(([sel]) => sel === "html")!;
    expect(root[1]).toMatch(/font-size:\s*100%/);
  });

  test("lists and the grid cannot be selected by long press; fields stay selectable", () => {
    const touchCallout = phoneRules().find(([sel]) => sel === ".day-row, .pday")!;
    expect(touchCallout[1]).toMatch(/-webkit-touch-callout:\s*none/);
    expect(phoneRules().find(([sel]) => sel === "input, textarea")![1]).toMatch(/user-select:\s*text/);
  });
});

describe("TR-26 (css half): the view choice is in the drawer, not on the calendar screen", () => {
  test("the Month/Week segment of the toolbar is not displayed in phone mode", () => {
    const rule = phoneRules().find(([sel]) => sel.includes("#toolbar .seg"))!;
    expect(rule[1]).toMatch(/display:\s*none/);
  });
});

describe("review M1: the period label may shrink", () => {
  test("the phone label rule overrides the desktop 170 px minimum width", () => {
    const rule = phoneRules().find(([sel]) => sel === "#toolbar #cal-label");
    expect(rule).toBeDefined();
    expect(rule![1]).toMatch(/min-width: (0|min-content)\b/);
  });
});

describe("slice 6b: sheets by css text (TR-17 for the sheets, 4.2e, 3)", () => {
  const rule = (sel: string): string => phoneRules().filter(([s]) => s === sel).map(([, d]) => d).join(" ");
  const withSel = (part: string): string => phoneRules().filter(([s]) => s.split(",").map((x) => x.trim()).includes(part)).map(([, d]) => d).join(" ");

  test("TR-17 sheets: weekday toggles, time arrows and AM/PM toggles are 48 x 48 and the time list items are 48 high", () => {
    for (const sel of [".byday-toggle", ".time-option"]) expect(rule(sel), sel).toMatch(/min-height:\s*48px/);
    expect(rule(".byday-toggle")).toMatch(/min-width:\s*48px/);
    expect(withSel(".time-arrow")).toMatch(/min-width:\s*48px/);
    expect(withSel(".time-arrow")).toMatch(/min-height:\s*48px/);
    expect(withSel(".ampm-toggle")).toMatch(/min-height:\s*48px/);
  });
  test("TR-17 sheets: fields and switch rows are at least 48 high", () => {
    expect(rule('#event-dialog input:not([type="checkbox"]):not([type="hidden"]), #event-dialog textarea, #event-dialog select')).toMatch(/min-height:\s*48px/);
    expect(rule("#event-dialog label.check")).toMatch(/min-height:\s*48px/);
  });
  test("TR-17 the switch's own box is 48 high and at least 48 wide (the system reports that box as the target)", () => {
    const r = rule('#event-dialog input[type="checkbox"]');
    expect(r).toMatch(/min-height:\s*48px/);
    expect(r).toMatch(/min-width:\s*(4[89]|5\d)px/);
  });
  test("4.2e the editor's scrolling area is padded by the keyboard height and the bottom inset; the time list too", () => {
    expect(rule("#event-dialog .dlg-body")).toMatch(/padding:[^;]*var\(--inset-ime\)/);
    expect(rule("#event-dialog .dlg-body")).toMatch(/var\(--safe-bottom\)/);
    expect(rule("#time-menu")).toMatch(/var\(--inset-ime\)/);
  });
  test("3 bottom sheets: at most 85 % of the height, rounded top corners (12 px), anchored to the bottom, handle 32 x 4 in a 48 high strip", () => {
    const d = rule("#details-dialog, #scope-dialog");
    expect(d).toMatch(/max-height:\s*85dvh/);
    expect(d).toMatch(/border-radius:\s*12px 12px 0 0/);
    expect(rule("#event-dialog, #details-dialog, #scope-dialog")).toMatch(/inset:\s*auto 0 0 0/);
    expect(rule(".sheet-handle")).toMatch(/height:\s*48px/);
    expect(rule(".sheet-grip")).toMatch(/width:\s*32px/);
    expect(rule(".sheet-grip")).toMatch(/height:\s*4px/);
  });
  test("3 the editor is a full sheet: the whole screen, no rounded corners", () => {
    const d = rule("#event-dialog[open]");
    expect(d).toMatch(/inset:\s*0/);
    expect(d).toMatch(/height:\s*100dvh/);
    expect(d).toMatch(/border-radius:\s*0/);
  });
  test("V6 no sheet animation or transition in phone mode", () => {
    expect(phoneCss).not.toMatch(/(animation|transition)\s*:/);
  });
  test("6c the stopgap that squeezed the desktop dialogs is gone: every screen has its own full-sheet rule", () => {
    expect(phoneRules().some(([s]) => s.startsWith("dialog:not(") || s === "dialog")).toBe(false);
    const screens = ["conflict", "devices", "sync-errors", "paired-devices", "options"].map((n) => `#${n}-dialog[open]`);
    const rule = phoneRules().find(([s]) => screens.every((id) => s.split(",").map((x) => x.trim()).includes(id)));
    expect(rule).toBeDefined();
    expect(rule![1]).toMatch(/inset:\s*0/);
    expect(rule![1]).toMatch(/height:\s*100dvh/);
    expect(rule![1]).toMatch(/border-radius:\s*0/);
  });
  test("6c TR-13 TR-14 TR-15 stacked layouts: conflict candidates and actions, pairing cards, unpair buttons, sync error buttons are columns", () => {
    for (const sel of [".conflict-sides", ".conflict-actions", ".pairing-grid", ".unpair-panel-actions", ".sync-error-actions"]) {
      expect(rule(sel), sel).toMatch(/flex-direction:\s*column/);
    }
    expect(rule(".conflict-actions button, .conflict-show-all")).toMatch(/width:\s*100%/);
    expect(rule("#conflict-dialog[data-pane=\"detail\"] #conflict-list, #conflict-dialog:not([data-pane=\"detail\"]) #conflict-detail")).toMatch(/display:\s*none/);
  });
  test("6c the footer with Close is the desktop's: hidden on every screen; Back is in the app bar", () => {
    const sel = ["conflict", "devices", "sync-errors", "paired-devices", "options"].map((n) => `#${n}-dialog menu`).join(", ");
    expect(rule(sel)).toMatch(/display:\s*none/);
  });
});
