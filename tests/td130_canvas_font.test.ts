import { describe, it, expect } from "vitest";
import { canvasFont } from "../frontend/dialog";

// TD-130: WebKitGTK returns "" for getComputedStyle().font, so the canvas font must come from the longhands.
describe("canvasFont", () => {
  it("builds a full font string from longhands even when the font shorthand is empty", () => {
    const style = { font: "", fontStyle: "normal", fontWeight: "400", fontSize: "14px", fontFamily: "Noto Sans" };
    expect(canvasFont(style)).toBe("normal 400 14px Noto Sans");
  });
});
