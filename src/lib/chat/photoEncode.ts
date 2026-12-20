// Turns a picked picture into the JPEG that goes out (photo.ts). Decoding the
// user's own file with the browser is fine: it is their choice, not a
// stranger's. Re-encoding through a canvas also drops EXIF (position, camera).
import { PHOTO_MAX_BYTES, isJpeg } from "./photo";

const EDGES = [1280, 1024, 800, 640, 480];
const QUALITIES = [0.8, 0.68, 0.56, 0.44];

function toBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

// Throws when the file is not a picture the browser can read, or nothing small
// enough comes out.
export async function encodePhoto(file: Blob): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(file);
  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (!longest) throw new Error("photo: empty picture");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("photo: no canvas");
    // The default is "low": a big photo shrunk to 1280 px would alias.
    ctx.imageSmoothingQuality = "high";
    for (const edge of EDGES) {
      const scale = Math.min(1, edge / longest);
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      // JPEG has no transparency: a transparent PNG would turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const q of QUALITIES) {
        const blob = await toBlob(canvas, q);
        if (!blob || blob.type !== "image/jpeg") throw new Error("photo: no JPEG encoder");
        if (blob.size > PHOTO_MAX_BYTES) continue;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!isJpeg(bytes)) throw new Error("photo: not a JPEG");
        return bytes;
      }
    }
    throw new Error("photo: too large");
  } finally {
    bitmap.close();
  }
}
