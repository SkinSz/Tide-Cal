// Pairing area layout (owner spec 2026-12-25), the same on desktop and phone: ONE area, ONE toggle.
// QR mode (default): this device's QR code and "Load QR image". Text mode: this device's code (with Copy), the box
// for the other device's code and "Pair device". Never the QR code and the code text together. The state is read from
// the page (the code in #pairing-code-out, the note), so a desktop/phone switch cannot lose it.
import { qrDataUrl } from "./pairing_qr.ts";
import { scanAvailable } from "./scan.ts";

export const USE_CODE = "Use a pairing code instead";
export const USE_QR = "Use a QR code instead";
export const LINE_QR = "Show this code to your other device, or load a picture of its code.";
export const LINE_QR_SCAN = "Show this code to your other device, or scan its code.";
export const LINE_TEXT = "Copy this code to your other device, or paste the code of the other device.";
export const LINE_LOAD = "Load a picture of the code of your other device.";
export const LINE_LOAD_SCAN = "Scan the code of your other device, or load a picture of it.";
export const LINE_PASTE = "Paste the code of your other device.";

const $ = (id: string): HTMLElement | null => document.getElementById(id);
const hide = (id: string, h: boolean): void => {
  const e = $(id);
  if (e) e.hidden = h;
};
let textMode = false;

export function paint(): void {
  const out = $("pairing-code-out") as HTMLTextAreaElement | null;
  const code = out?.value ?? "";
  const note = $("pairing-offer-note");
  hide("pairing-qr-slot", textMode || code === "");
  hide("btn-pairing-load-qr", textMode);
  const scan = scanAvailable();
  hide("btn-pairing-scan", textMode || !scan);
  hide("pairing-code-entry", !textMode);
  hide("pairing-step-show", code === "");
  hide("btn-pairing-retry", !(note && note.dataset.retry === "1"));
  const line = $("pairing-line");
  if (line) line.textContent = code === "" ? (textMode ? LINE_PASTE : scan ? LINE_LOAD_SCAN : LINE_LOAD) : textMode ? LINE_TEXT : scan ? LINE_QR_SCAN : LINE_QR; // never "show this code" without a code
  const t = $("btn-pairing-input-toggle");
  if (t) {
    t.setAttribute("aria-expanded", String(textMode));
    t.textContent = textMode ? USE_QR : USE_CODE;
  }
  const img = $("pairing-qr");
  if (img) {
    if (!textMode && code !== "") {
      const room = Math.min(320, (globalThis.innerWidth || 360) - 48); // fits a 320 px phone with its padding
      img.setAttribute("src", qrDataUrl(code, room));
    } else img.removeAttribute("src"); // the one-time secret does not stay in the page
  }
}

/** The offer is live (code text known) or gone (""). */
export function setOfferCode(code: string): void {
  const out = $("pairing-code-out") as HTMLTextAreaElement | null;
  if (out) out.value = code;
  paint();
}

/** A plain line in place of the QR code / the code text; `retry` adds "Try again". Empty text clears it. */
export function setOfferNote(text: string, retry = false): void {
  const note = $("pairing-offer-note");
  if (note) {
    note.textContent = text;
    note.hidden = text === "";
    note.dataset.retry = retry ? "1" : "0";
  }
  paint();
}

export function toggleMode(): void {
  textMode = !textMode;
  paint();
}

/** The text mode, wherever the screen is now (the camera cannot be used, or the user wants the box). */
export function showTextMode(): void {
  textMode = true;
  paint();
}

/** A screen that opens shows the QR mode first. */
export function resetMode(): void {
  textMode = false;
  paint();
}

/** A plain message of the last pairing step (no QR found, a refused code, ...), shown inline in the pairing area. */
export function setPairingMessage(text: string): void {
  const m = $("pairing-message");
  if (!m) return;
  m.textContent = text;
  m.hidden = text === "";
}
