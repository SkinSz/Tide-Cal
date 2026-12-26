// The pairing code as a QR code, and the reverse. Encoding: Project Nayuki's generator (vendor/), decoding: jsQR.
// ECC level Low: the code is ~270 characters, which is QR version 10 (57x57 modules); Medium would be version 12.
// The picture is shown on a screen, so no damage correction is needed, and fewer modules are easier to scan.
import jsQR from "jsqr";
import { qrcodegen } from "./vendor/qrcodegen.ts";

const QUIET = 4; // quiet zone in modules, as the QR standard asks

export interface QrModules {
  size: number;
  dark: (x: number, y: number) => boolean;
}

export function qrModules(text: string): QrModules {
  const q = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.LOW);
  return { size: q.size, dark: (x, y) => q.getModule(x, y) };
}

/** Whole pixels per module, so the picture is crisp: as large as fits in maxPx (at most 6, at least 2). */
export function pixelsPerModule(size: number, maxPx: number): number {
  return Math.max(2, Math.min(6, Math.floor(maxPx / (size + 2 * QUIET))));
}

/** SVG text: white background, black modules, one path. `scale` = pixels per module. */
export function qrSvg(text: string, scale: number): string {
  const { size, dark } = qrModules(text);
  const full = size + 2 * QUIET;
  let d = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (dark(x, y)) d += `M${x + QUIET},${y + QUIET}h1v1h-1z`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="${full * scale}" height="${full * scale}" shape-rendering="crispEdges">` +
    `<rect width="${full}" height="${full}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
  );
}

/** The picture for an <img>, as large as fits in maxPx with whole pixels per module. */
export const qrDataUrl = (text: string, maxPx: number): string =>
  "data:image/svg+xml;base64," + btoa(qrSvg(text, pixelsPerModule(qrModules(text).size, maxPx)));

/** The text of the QR code in an RGBA picture, or null when there is none. */
export function decodeQrPixels(data: Uint8ClampedArray, width: number, height: number): string | null {
  return jsQR(data, width, height)?.data ?? null;
}

/**
 * Does the text have the shape of a Tide pairing code (v2: exactly these keys, in this order, as the core writes it)?
 * A Wi-Fi or web-address QR code does not, and is never sent to the core. The core still validates everything that passes.
 */
export function looksLikePairingCode(text: string): boolean {
  try {
    const o: unknown = JSON.parse(text);
    return (
      typeof o === "object" && o !== null && !Array.isArray(o) &&
      Object.keys(o).join(",") === "v,device_id,public_key,nonce,secret,connect" &&
      (o as { v?: unknown }).v === 2
    );
  } catch {
    return false;
  }
}
