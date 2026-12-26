// Browser-only: a picture file to RGBA pixels (kept apart so tests can swap it; the QR reading itself is pairing_qr.ts).
const MAX_SIDE = 1600; // a phone photo is larger; QR reading does not need it

export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Null when the file is not a picture the browser can open. */
export async function readImagePixels(file: Blob): Promise<Pixels | null> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return null;
  }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const width = Math.max(1, Math.round(bmp.width * k));
  const height = Math.max(1, Math.round(bmp.height * k));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.fillStyle = "#fff"; // a transparent picture reads as white, not black
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bmp, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return { data, width, height };
  } catch {
    return null; // too large for a canvas, or the browser refuses to read it back
  } finally {
    bmp.close?.();
  }
}
