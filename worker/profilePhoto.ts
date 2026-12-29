// Opt-in profile photos of @handle owners (R2 bucket PROFILE_PHOTOS, public).
// Every upload gets a new random key, so a replaced photo needs no cache purge
// and removing one person's file can never remove another's.
import { errText } from "./log";

export const PHOTO_SIZE_PX = 256;
export const PHOTO_MAX_BYTES = 50_000;
// A removed photo may live on in caches for this long.
const PHOTO_CACHE_CONTROL = "public, max-age=86400";

export interface PhotoBucket {
  put(key: string, value: ArrayBuffer, options: { httpMetadata: { contentType: string; cacheControl: string } }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export const photoObjectKey = (id: string) => `photo/${id}.jpg`;

export function newPhotoId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A square JPEG of PHOTO_SIZE_PX, rebuilt without metadata (APPn other than
// JFIF, comments: EXIF carries GPS) and without anything after the end marker.
// null for everything else. Only the structure is checked, nothing is decoded.
export function sanitizePhoto(input: Uint8Array): Uint8Array | null {
  if (input.length > PHOTO_MAX_BYTES || input[0] !== 0xff || input[1] !== 0xd8) return null;
  const parts: Uint8Array[] = [input.subarray(0, 2)];
  let i = 2;
  let sized = false;
  let scanned = false;
  while (i + 1 < input.length) {
    if (input[i] !== 0xff) return null;
    const marker = input[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd9) {
      if (!sized || !scanned) return null;
      parts.push(input.subarray(i, i + 2));
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    }
    // Markers without a length have no place between segments.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    const length = (input[i + 2] << 8) | input[i + 3];
    let end = i + 2 + length;
    if (!(length >= 2) || end > input.length) return null;
    // Baseline, extended and progressive frames only.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
      if (marker > 0xc2 || sized || length < 8) return null;
      const height = (input[i + 5] << 8) | input[i + 6];
      const width = (input[i + 7] << 8) | input[i + 8];
      if (width !== PHOTO_SIZE_PX || height !== PHOTO_SIZE_PX) return null;
      sized = true;
    }
    if (marker === 0xda) {
      // Entropy-coded data runs to the next marker that is not a stuffed byte or a restart.
      while (end + 1 < input.length && !(input[end] === 0xff && input[end + 1] !== 0 && (input[end + 1] < 0xd0 || input[end + 1] > 0xd7))) end++;
      scanned = true;
    }
    const metadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!metadata) parts.push(input.subarray(i, end));
    i = end;
  }
  return null;
}

export async function putPhoto(bucket: PhotoBucket, id: string, jpeg: Uint8Array): Promise<void> {
  await bucket.put(photoObjectKey(id), jpeg.slice().buffer as ArrayBuffer, {
    httpMetadata: { contentType: "image/jpeg", cacheControl: PHOTO_CACHE_CONTROL },
  });
}

// Never throws: the registry no longer points at the file, so a failure leaves
// an orphan to be removed by hand. The one id a log line carries, on purpose:
// somebody asked for this photo to go, and without its name nobody could finish that.
export async function deletePhoto(bucket: PhotoBucket | undefined, id: string | undefined): Promise<void> {
  if (!bucket || !id) return;
  try {
    await bucket.delete(photoObjectKey(id));
  } catch (e) {
    console.error("photo delete failed", photoObjectKey(id), errText(e));
  }
}
