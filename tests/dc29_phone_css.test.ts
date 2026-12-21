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

  test("the desktop rules are the ones from before DC-29 (only hover wrapping differs)", () => {
    expect(sha(unwrapHover(desktopCss))).toBe("45ce7556c01cdcbe44eb957755344efc76ad3e495c7562ecbaa1fdb1406d4837");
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
