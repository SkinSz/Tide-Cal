// Scan the pairing QR code of another device with the phone's camera (DC-29 4.14, TD-149 WP 13). The camera picture
// goes through the same reader as "Load QR image" (pairing_qr.ts): nothing is stored, nothing leaves the phone, and no
// Google component or internet is needed. The camera runs only while the scan screen is open and visible.
import { decodeQrPixels, looksLikePairingCode } from "./pairing_qr.ts";

export const CAMERA_OFF_TEXT = "Camera access is off. Paste the code instead, or allow the camera in Android settings.";
export const NOT_TIDE_TEXT = "That is not a Tide pairing code.";
export const SCAN_EVERY_MS = 150;
const MAX_SIDE = 800; // enough for the 57 modules of a pairing code, small enough to read several pictures a second

/** A code, "cancelled" (Back, or the app left the screen), "enter" (the user wants the text box) or "off" (no camera). */
export type ScanResult = { code: string } | "cancelled" | "enter" | "off";

const $ = (id: string): HTMLElement | null => document.getElementById(id);

/** The desktop has no scan (owner spec: paste or a picture there). */
export const scanAvailable = (): boolean =>
  /Android/.test(globalThis.navigator?.userAgent ?? "") && typeof globalThis.navigator?.mediaDevices?.getUserMedia === "function";

/** The middle square of the camera picture: that is where the user points. Null until the first picture is there. */
function grab(video: HTMLVideoElement, canvas: HTMLCanvasElement): string | null {
  const side = Math.min(video.videoWidth, video.videoHeight);
  if (!side) return null;
  const out = Math.min(side, MAX_SIDE);
  if (canvas.width !== out) canvas.width = canvas.height = out;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, out, out);
  return decodeQrPixels(ctx.getImageData(0, 0, out, out).data, out, out);
}

/** Opens the scan screen and resolves once: with a Tide pairing code, or with the reason there is none. */
export function scanPairingCode(): Promise<ScanResult> {
  const dlg = $("scan-dialog") as HTMLDialogElement;
  const video = $("scan-video") as HTMLVideoElement;
  const message = $("scan-message")!;
  const enter = $("scan-enter")!;
  const canvas = document.createElement("canvas");
  message.textContent = "";
  return new Promise((resolve) => {
    let over = false;
    let stream: MediaStream | null = null;
    let waiting = false; // the camera came while Tide was hidden: ask again once it is visible
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: ScanResult): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      canvas.width = canvas.height = 0; // the last picture does not stay in memory
      dlg.removeEventListener("close", onClose);
      enter.removeEventListener("click", onEnter);
      document.removeEventListener("visibilitychange", onHide);
      if (dlg.open) dlg.close();
      resolve(r);
    };
    const onClose = (): void => finish("cancelled");
    const onEnter = (): void => finish("enter");
    // Another app is in front: the camera goes off. While the system still asks for the permission there is no stream yet.
    const onHide = (): void => {
      if (document.visibilityState === "hidden") {
        if (stream) finish("cancelled");
      } else if (waiting) {
        waiting = false;
        start();
      }
    };
    const look = (): void => {
      let text: string | null = null;
      try {
        text = grab(video, canvas);
      } catch {
        /* one unreadable picture: the next one follows */
      }
      const code = text?.trim();
      if (code && looksLikePairingCode(code)) return finish({ code });
      if (code) message.textContent = NOT_TIDE_TEXT;
      timer = setTimeout(look, SCAN_EVERY_MS);
    };
    const start = (): void => {
      navigator.mediaDevices
        .getUserMedia({ audio: false, video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } })
        .then(async (s) => {
          waiting = document.visibilityState === "hidden";
          if (over || waiting) return s.getTracks().forEach((t) => t.stop()); // left meanwhile, or another app is in front
          stream = s;
          video.srcObject = s;
          await video.play();
          if (!over) look();
        })
        .catch((err) => {
          console.warn("[tide] camera unavailable:", err);
          finish("off");
        });
    };
    dlg.addEventListener("close", onClose);
    enter.addEventListener("click", onEnter);
    document.addEventListener("visibilitychange", onHide);
    dlg.showModal();
    start();
  });
}
