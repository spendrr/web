// Profile photo of a @handle: where it is served and how the app prepares one.
// The Worker checks it again (worker/profilePhoto.ts): square JPEG of this
// size, within the byte limit. Re-encoding here already drops the metadata.
export const PHOTO_ORIGIN = "https://photos.spendrr.app";
const SIZE_PX = 256;
const MAX_BYTES = 50_000;

export const isPhotoId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);

export const photoUrl = (id: string) => `${PHOTO_ORIGIN}/photo/${id}.jpg`;

// Photos this browser has already shown. The HTTP cache answers from disk, which is async: a freshly
// mounted <img> is not `complete` on the first frame after a reload, so without this record the
// avatar would fade in from empty every time the app opens.
const SHOWN_KEY = "spendrr-photos-seen";
const SHOWN_MAX = 24;

function readShown(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SHOWN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter(isPhotoId) : [];
  } catch {
    return [];
  }
}

export const wasPhotoSeen = (id: string) => readShown().includes(id);

export function rememberPhotoSeen(id: string): void {
  try {
    const seen = readShown();
    if (seen.includes(id)) return;
    localStorage.setItem(SHOWN_KEY, JSON.stringify([...seen, id].slice(-SHOWN_MAX)));
  } catch {
    // storage blocked: the photo just fades in again next time
  }
}

// Called once at startup: loading the own photo into the in-memory image cache before the header
// mounts makes its <img> complete on the first frame. Key and shape are nameTouch.ts's cached name.
export function warmOwnPhoto(): void {
  try {
    const id = (JSON.parse(localStorage.getItem("btc-wallet-my-name") ?? "null") as { photo?: unknown } | null)?.photo;
    if (isPhotoId(id)) new Image().src = photoUrl(id);
  } catch {
    // best effort
  }
}

// Photos are a V2 beta, but whoever has had one keeps the editor (pencil, choose) in V1 too: removing
// the photo must not take away the way to set another.
const HAD_PHOTO_KEY = "spendrr-had-photo";
export function hadPhoto(): boolean {
  try {
    return localStorage.getItem(HAD_PHOTO_KEY) === "1";
  } catch {
    return false;
  }
}
export function markHadPhoto(): void {
  try {
    localStorage.setItem(HAD_PHOTO_KEY, "1");
  } catch {
    // storage blocked: the pencil follows the current photo only
  }
}

// The centre square of the picked image, as a data: URL (the CSP allows data:
// images, not blob:). Throws when the file is not a readable image.
export async function prepareProfilePhoto(file: Blob): Promise<string> {
  const source = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = source;
  await image.decode();
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) throw new Error("empty image");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE_PX;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas");
  // JPEG has no transparency.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, SIZE_PX, SIZE_PX);
  ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, SIZE_PX, SIZE_PX);
  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    const url = canvas.toDataURL("image/jpeg", quality);
    if (((url.length - url.indexOf(",") - 1) * 3) / 4 <= MAX_BYTES) return url;
  }
  throw new Error("photo too large");
}

// The photo each looked-up name last had, so lists of earlier recipients can
// show it without a request per row. Kept with the address it came with: a name
// that now points elsewhere must not lend its picture to the old entry. A
// replaced photo's file is gone, so a stale id falls back to the drawing.
const SEEN_KEY = "btc-wallet-name-photos";
const SEEN_MAX = 200;
type Seen = Record<string, [address: string, photo: string]>;

function readSeen(storage: Storage): Seen {
  try {
    const v: unknown = JSON.parse(storage.getItem(SEEN_KEY) ?? "{}");
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Seen) : {};
  } catch {
    return {};
  }
}

export function rememberPhoto(name: string, address: string, photo: string | undefined, storage?: Storage): void {
  try {
    const store = storage ?? localStorage;
    const seen = readSeen(store);
    const had = Object.hasOwn(seen, name);
    if (!photo && !had) return;
    if (photo && had && seen[name][0] === address && seen[name][1] === photo) return;
    delete seen[name];
    if (photo) seen[name] = [address, photo];
    store.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(Object.entries(seen).slice(-SEEN_MAX))));
  } catch {
    // storage blocked or absent: the lists show the drawing
  }
}

export function rememberedPhoto(name: string, address: string, storage?: Storage): string | undefined {
  try {
    const seen = readSeen(storage ?? localStorage);
    if (!Object.hasOwn(seen, name)) return undefined;
    const [at, photo] = seen[name];
    return at === address && isPhotoId(photo) ? photo : undefined;
  } catch {
    return undefined;
  }
}

// The most recently seen photo ids of the names this device has looked up,
// newest last in storage, newest first here.
export function recentPhotoIds(max: number, storage?: Storage): string[] {
  try {
    const seen = readSeen(storage ?? localStorage);
    const ids: string[] = [];
    for (const [, [, photo]] of Object.entries(seen).reverse()) {
      if (isPhotoId(photo) && !ids.includes(photo)) ids.push(photo);
      if (ids.length >= max) break;
    }
    return ids;
  } catch {
    return [];
  }
}

// Photos load from their own host, whose connection (DNS, TLS) is cold the first
// time. Fetching the photos of the names seen last while the device is idle opens
// that connection and fills the cache, so the Send page's Recent rows and the
// first found name paint with the rest of the screen. Egress from the bucket is
// free; the files are cached for a day, so a photo already warmed costs nothing
// again. Plain images only: public/fetch-guard.js refuses preconnect and the
// like on purpose (they leak the host with no CSP directive covering them).
const WARM_MAX = 12;
const warmed = new Set<string>();

export function warmPhotos(storage?: Storage): void {
  if (typeof document === "undefined") return;
  // A metered connection is not spent on photos nobody asked for yet.
  const conn = (navigator as { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;
  const ids = recentPhotoIds(WARM_MAX, storage).filter((id) => !warmed.has(id));
  if (ids.length === 0) return;
  const run = () => {
    for (const id of ids) {
      warmed.add(id);
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      img.decoding = "async";
      img.src = photoUrl(id);
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 3000 });
  else setTimeout(run, 500);
}
