// The pairing code as a QR code and back: encoder (Nayuki) and decoder (jsQR) must agree on a real-length code.
import { describe, expect, test } from "vitest";
import jsQR from "jsqr";
import { randomBytes } from "node:crypto";
import { encodePairingCode } from "../src/security/pairing.ts";
import { decodeQrPixels, pixelsPerModule, qrModules, qrSvg } from "../frontend/pairing_qr.ts";

const realCode = (): string =>
  encodePairingCode({
    v: 2,
    device_id: "d-" + randomBytes(32).toString("hex"),
    public_key: randomBytes(32).toString("base64"),
    nonce: randomBytes(16).toString("base64"),
    secret: randomBytes(16).toString("base64"),
    connect: { ip: "192.168.100.123", port: 47471 },
  } as never);

function paint(m: ReturnType<typeof qrModules>, scale: number) {
  const full = (m.size + 8) * scale;
  const data = new Uint8ClampedArray(full * full * 4).fill(255);
  for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) if (m.dark(x, y))
    for (let j = 0; j < scale; j++) for (let i = 0; i < scale; i++) {
      const k = (((y + 4) * scale + j) * full + (x + 4) * scale + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = 0;
    }
  return { data, full };
}

describe("pairing QR code", () => {
  test("a real-length code (about 270 characters) is QR version 10, 57 modules, and decodes to the exact text", () => {
    const code = realCode();
    expect(code.length).toBeGreaterThan(250);
    const m = qrModules(code);
    expect(m.size).toBe(57);
    const { data, full } = paint(m, 4);
    expect(decodeQrPixels(data, full, full)).toBe(code);
  });

  test("the SVG that is shown holds the same modules: its dark squares decode to the exact code", () => {
    const code = realCode();
    const svg = qrSvg(code, 4);
    const m = qrModules(code);
    const dark = new Set([...svg.matchAll(/M(\d+),(\d+)h1v1h-1z/g)].map((x) => `${Number(x[1]) - 4},${Number(x[2]) - 4}`));
    for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) expect(dark.has(`${x},${y}`)).toBe(m.dark(x, y));
    expect(svg).toContain('fill="#fff"'); // white background in both themes
  });

  test("whole pixels per module, and the picture fits a 320 px phone", () => {
    expect(pixelsPerModule(57, 256)).toBe(3);
    expect(pixelsPerModule(57, 320)).toBe(4);
    expect(pixelsPerModule(57, 10)).toBe(2);
  });

  test("a blank picture holds no QR code", () => {
    expect(decodeQrPixels(new Uint8ClampedArray(100 * 100 * 4).fill(255), 100, 100)).toBeNull();
    expect(jsQR).toBeTypeOf("function");
  });
});
