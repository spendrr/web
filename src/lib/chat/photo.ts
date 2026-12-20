// A photo in the money chat: a JPEG split over several KIND_PHOTO_PART rumors, one
// ["spendrr-img", "1", id, index, count, base64] tag each. Pure (no network, no
// storage, no image decoding), so it runs anywhere and in unit tests.
//
// Why parts: relays cap a gift wrap far below a photo (measured: 32 KiB on
// some, 64 KiB on others), and every part pays NIP-44 padding twice. A part of
// PHOTO_PART_BYTES stays under the smallest cap with room for the other tags.
// Anything that fails validation here is dropped, never shown half-built.
export const PHOTO_TAG = "spendrr-img";
export const PHOTO_VERSION = "1";
export const PHOTO_PART_BYTES = 9000;
export const PHOTO_MAX_PARTS = 12;
export const PHOTO_MAX_BYTES = PHOTO_PART_BYTES * PHOTO_MAX_PARTS;

const PHOTO_ID = /^[0-9a-f]{16}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PART_CHARS = Math.ceil(PHOTO_PART_BYTES / 3) * 4;

export interface PhotoPart {
  id: string;
  i: number;
  n: number;
  // base64 of up to PHOTO_PART_BYTES bytes
  data: string;
}

// What the screen needs to draw one photo, whatever state its parts are in.
export interface PhotoView {
  id: string;
  have: number;
  n: number;
  // Pixel size read from the JPEG header in the first part, once that part is
  // here: the placeholder gets the photo's shape before the pixels exist.
  w?: number;
  h?: number;
  // Every part is here. Whether they form a photo we accept is only found out
  // when the bytes are joined (assemblePhoto), so a long conversation does not
  // hold every photo in memory twice.
  complete?: true;
}

export function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

// Width and height from the first start-of-frame marker. Reads numbers out of
// the header only and walks a bounded number of segments; the picture itself is
// never decoded here.
export function jpegDimensions(bytes: Uint8Array): { w: number; h: number } | null {
  if (!isJpeg(bytes)) return null;
  let i = 2;
  for (let step = 0; step < 64 && i + 9 < bytes.length; step++) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      const h = (bytes[i + 5] << 8) | bytes[i + 6];
      const w = (bytes[i + 7] << 8) | bytes[i + 8];
      return w > 0 && h > 0 && w <= 16384 && h <= 16384 ? { w, h } : null;
    }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

export function newPhotoId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function splitPhoto(bytes: Uint8Array, id: string): PhotoPart[] {
  if (!PHOTO_ID.test(id)) throw new Error("photo: bad id");
  if (!isJpeg(bytes) || bytes.length > PHOTO_MAX_BYTES) throw new Error("photo: not a JPEG within the limit");
  const n = Math.ceil(bytes.length / PHOTO_PART_BYTES);
  const parts: PhotoPart[] = [];
  for (let i = 0; i < n; i++) {
    parts.push({ id, i, n, data: toB64(bytes.subarray(i * PHOTO_PART_BYTES, (i + 1) * PHOTO_PART_BYTES)) });
  }
  return parts;
}

export function photoPartTags(p: PhotoPart): string[][] {
  return [[PHOTO_TAG, PHOTO_VERSION, p.id, String(p.i), String(p.n), p.data]];
}

// Whether `part` belongs with the parts already held for its photo: the same
// count, and an index not taken. A part that does not fit is dropped before it
// is stored, so one photo has one set of parts (live and after a reload) and a
// sender cannot park parts that never show.
export function partFits(held: { n: number; has: (i: number) => boolean } | null, part: { i: number; n: number }): boolean {
  return !held || (held.n === part.n && !held.has(part.i));
}

export function parsePhotoPart(tags: string[][]): PhotoPart | null {
  const t = tags.find((x) => x[0] === PHOTO_TAG && x[1] === PHOTO_VERSION);
  if (!t || t.length !== 6) return null;
  const [, , id, iRaw, nRaw, data] = t;
  if (!PHOTO_ID.test(id)) return null;
  // Number("") is 0 and Number(" 1") is 1: only plain digits are an index.
  if (!/^\d{1,2}$/.test(iRaw) || !/^\d{1,2}$/.test(nRaw)) return null;
  const i = Number(iRaw);
  const n = Number(nRaw);
  if (!Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > PHOTO_MAX_PARTS || i < 0 || i >= n) return null;
  if (data.length === 0 || data.length > MAX_PART_CHARS || data.length % 4 !== 0 || !BASE64.test(data)) return null;
  return { id, i, n, data };
}

// The view of one photo from the parts held so far. `parts` maps index to data.
function dimensionsOf(first: string | undefined): { w: number; h: number } | null {
  if (first === undefined) return null;
  try {
    return jpegDimensions(fromB64(first));
  } catch {
    return null;
  }
}

// The light view of one photo from the parts held so far (`parts` maps index to
// data): how many are here and its shape. Cheap enough to redo for every part
// that arrives and for every photo at load; the bytes are joined only when a
// bubble is about to be drawn (assemblePhoto).
// `dims` is given when the data is not held (the parts are read back from the
// store only when a bubble is drawn): then `parts` only says which indices exist.
export function viewPhoto(
  id: string,
  n: number,
  parts: ReadonlyMap<number, string>,
  dims?: { w: number; h: number } | null,
): PhotoView {
  const have = parts.size;
  const size = dims === undefined ? dimensionsOf(parts.get(0)) : dims;
  return { id, have, n, ...(size ?? {}), ...(have >= n ? { complete: true as const } : {}) };
}

// All the JPEG bytes as base64, or null when the parts do not form a photo we
// accept: a part missing, a part short (so one photo has one split), not a
// JPEG, too large.
export function assemblePhoto(n: number, parts: ReadonlyMap<number, string>): string | null {
  try {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < n; i++) {
      const d = parts.get(i);
      if (d === undefined) return null;
      const bytes = fromB64(d);
      if (i < n - 1 && bytes.length !== PHOTO_PART_BYTES) return null;
      chunks.push(bytes);
    }
    const joined = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      joined.set(c, at);
      at += c.length;
    }
    return isJpeg(joined) && joined.length <= PHOTO_MAX_BYTES ? toB64(joined) : null;
  } catch {
    return null;
  }
}

// The long side a bubble decodes to, so the picture has a pixel for every device pixel it covers. 0 = keep the full
// picture: also when the bubble needs most of it, because shrinking by a small factor only softens it. `maxRatio` is
// the clamp the frame puts on its own shape; the picture sits inside it.
export function photoBubbleEdge(frameWidth: number, dpr: number, w: number, h: number, maxRatio: number): number {
  if (!(frameWidth > 0) || !(w > 0) || !(h > 0)) return 0;
  const ratio = Math.min(maxRatio, Math.max(1 / maxRatio, w / h));
  const shown = Math.max(w, h) * Math.min(frameWidth / w, frameWidth / ratio / h);
  const edge = Math.ceil(shown * Math.min(3, Math.max(1, dpr || 1)));
  return edge > Math.max(w, h) * 0.75 ? 0 : edge;
}
