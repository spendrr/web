// Draws a received photo. The JPEG is decoded by jpeg-js (pure JavaScript), not
// by the browser's native decoder: native image decoders are written in C or C++
// and a crafted file from a stranger has crashed or taken over them. A JS
// decoder cannot corrupt memory outside its own typed arrays, so the worst a
// malformed file does here is throw or hit the size limits below.
import { decode } from "jpeg-js";
import { fromB64 } from "./photo";

// What a sender here produces is at most 1280 px on the long side; this leaves
// room and still rejects a decompression bomb before it allocates.
const MAX_MEGAPIXELS = 4;
const MAX_MEMORY_MB = 64;

export interface DecodedPhoto {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  // The picture's own size when `rgba` was scaled down to `maxEdge`.
  fullWidth: number;
  fullHeight: number;
}

// Area average down to `maxEdge` on the long side (never up). A bubble shows a
// small picture, and holding 1280 px of pixels for every photo near the screen
// is what runs a phone out of canvas memory.
export function scaleDown(img: { width: number; height: number; rgba: Uint8ClampedArray }, maxEdge: number): { width: number; height: number; rgba: Uint8ClampedArray } {
  const longest = Math.max(img.width, img.height);
  if (!(maxEdge >= 1) || longest <= maxEdge) return img;
  const k = maxEdge / longest;
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  const out = new Uint8ClampedArray(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.ceil((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.ceil((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          r += img.rgba[i];
          g += img.rgba[i + 1];
          b += img.rgba[i + 2];
          a += img.rgba[i + 3];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, rgba: out };
}

export function decodePhoto(base64: string, maxEdge = 0): DecodedPhoto | null {
  try {
    const raw = decode(fromB64(base64), {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: MAX_MEGAPIXELS,
      maxMemoryUsageInMB: MAX_MEMORY_MB,
    });
    if (!raw.width || !raw.height || raw.data.length !== raw.width * raw.height * 4) return null;
    const full = { width: raw.width, height: raw.height, rgba: new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.length) };
    return { ...scaleDown(full, maxEdge), fullWidth: raw.width, fullHeight: raw.height };
  } catch {
    return null;
  }
}
