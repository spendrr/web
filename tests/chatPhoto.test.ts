import { describe, expect, it } from "vitest";
import { encode } from "jpeg-js";
import {
  PHOTO_MAX_BYTES,
  assemblePhoto,
  jpegDimensions,
  partFits,
  PHOTO_PART_BYTES,
  PHOTO_TAG,
  fromB64,
  parsePhotoPart,
  photoPartTags,
  splitPhoto,
  toB64,
  viewPhoto,
} from "../src/lib/chat/photo";
import { decodePhoto, scaleDown } from "../src/lib/chat/photoDecode";
import { messageFromRumor } from "../src/lib/chat/messages";
import { KIND_CHAT, KIND_PHOTO_PART, giftWrap, makeRumor, publicKeyOf, unwrapGift } from "../src/lib/chat/nostr";
import { secp256k1 } from "@noble/curves/secp256k1.js";

const ID = "0123456789abcdef";

function fakeJpeg(len: number): Uint8Array {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = (i * 31 + 7) & 0xff;
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  return b;
}

function partsMap(parts: { i: number; data: string }[]): Map<number, string> {
  return new Map(parts.map((p) => [p.i, p.data]));
}

describe("photo parts", () => {
  it("splits and joins back to the same bytes", () => {
    const bytes = fakeJpeg(PHOTO_PART_BYTES * 2 + 123);
    const parts = splitPhoto(bytes, ID);
    expect(parts).toHaveLength(3);
    const view = viewPhoto(ID, 3, partsMap(parts));
    expect(view.complete).toBe(true);
    const data = assemblePhoto(3, partsMap(parts));
    expect(data).not.toBeNull();
    expect([...fromB64(data as string)]).toEqual([...bytes]);
  });

  it("reports progress until every part is here", () => {
    const parts = splitPhoto(fakeJpeg(PHOTO_PART_BYTES * 3), ID);
    const view = viewPhoto(ID, 3, partsMap(parts.slice(0, 2)));
    expect(view).toEqual({ id: ID, have: 2, n: 3 });
  });

  it("refuses what is not a JPEG or is too large", () => {
    expect(() => splitPhoto(new Uint8Array(100), ID)).toThrow();
    expect(() => splitPhoto(fakeJpeg(PHOTO_MAX_BYTES + 1), ID)).toThrow();
    expect(() => splitPhoto(fakeJpeg(100), "nope")).toThrow();
  });

  it("marks a complete set that is not a JPEG as bad", () => {
    const bytes = fakeJpeg(PHOTO_PART_BYTES + 10);
    bytes[0] = 0;
    const parts = [
      { i: 0, data: toB64(bytes.subarray(0, PHOTO_PART_BYTES)) },
      { i: 1, data: toB64(bytes.subarray(PHOTO_PART_BYTES)) },
    ];
    expect(assemblePhoto(2, partsMap(parts))).toBeNull();
  });

  it("marks a short middle part as bad, so one photo has one split", () => {
    const parts = splitPhoto(fakeJpeg(PHOTO_PART_BYTES * 2 + 5), ID);
    const short = [parts[0], { ...parts[1], data: toB64(fromB64(parts[1].data).subarray(0, 100)) }, parts[2]];
    expect(assemblePhoto(3, partsMap(short))).toBeNull();
  });
});

describe("photo tag parsing", () => {
  const good = () => photoPartTags(splitPhoto(fakeJpeg(500), ID)[0]);

  it("round-trips a tag", () => {
    const p = parsePhotoPart(good());
    expect(p).toMatchObject({ id: ID, i: 0, n: 1 });
  });

  it("rejects malformed tags", () => {
    const [t] = good();
    const bad = (mut: (x: string[]) => string[]) => parsePhotoPart([mut([...t])]);
    expect(bad((x) => [x[0], x[1], "ZZ", x[3], x[4], x[5]])).toBeNull();
    expect(bad((x) => [x[0], x[1], x[2], "1", "1", x[5]])).toBeNull();
    expect(bad((x) => [x[0], x[1], x[2], "0", "13", x[5]])).toBeNull();
    expect(bad((x) => [x[0], x[1], x[2], "0", "1", "not base64!"])).toBeNull();
    expect(bad((x) => [x[0], x[1], x[2], "0", "1", "A".repeat(12004)])).toBeNull();
    expect(bad((x) => [x[0], "2", ...x.slice(2)])).toBeNull();
    expect(bad((x) => [...x, "extra"])).toBeNull();
    expect(parsePhotoPart([[PHOTO_TAG, "1"]])).toBeNull();
  });
});

describe("photo in a message", () => {
  it("reads the part out of a photo rumor and keeps the text empty", () => {
    const [part] = splitPhoto(fakeJpeg(500), ID);
    const rumor = makeRumor("a".repeat(64), KIND_PHOTO_PART, "", photoPartTags(part));
    const msg = messageFromRumor(rumor);
    expect(msg?.photoPart).toMatchObject({ id: ID, n: 1 });
    expect(msg?.text).toBe("");
    expect(msg?.payload).toBeNull();
  });

  it("drops a photo rumor whose tag is not a valid part", () => {
    expect(messageFromRumor(makeRumor("a".repeat(64), KIND_PHOTO_PART, "", []))).toBeNull();
    expect(messageFromRumor(makeRumor("a".repeat(64), KIND_PHOTO_PART, "", [[PHOTO_TAG, "1", "bad", "0", "1", "AAAA"]]))).toBeNull();
  });

  it("a photo tag on an ordinary message is not a photo", () => {
    const [part] = splitPhoto(fakeJpeg(500), ID);
    const msg = messageFromRumor(makeRumor("a".repeat(64), KIND_CHAT, "hi", photoPartTags(part)));
    expect(msg?.photoPart).toBeUndefined();
    expect(msg?.text).toBe("hi");
  });

  it("one part fits a gift wrap relays accept (32 KiB, the smallest cap measured)", () => {
    const sk = secp256k1.utils.randomSecretKey();
    const rk = secp256k1.utils.randomSecretKey();
    const [part] = splitPhoto(fakeJpeg(PHOTO_PART_BYTES), ID);
    const tags = [["p", publicKeyOf(rk)], ...photoPartTags(part), ["spendrr-name", "x".repeat(20)]];
    const wrap = giftWrap(makeRumor(publicKeyOf(sk), KIND_PHOTO_PART, "", tags), sk, publicKeyOf(rk));
    expect(JSON.stringify(["EVENT", wrap]).length).toBeLessThan(32768);
    expect(unwrapGift(wrap, rk).tags.some((t) => t[0] === PHOTO_TAG)).toBe(true);
  });
});

describe("decoding", () => {
  it("decodes a real JPEG into pixels", () => {
    const w = 8;
    const h = 6;
    const data = new Uint8Array(w * h * 4).fill(200);
    const jpeg = encode({ data, width: w, height: h }, 80).data;
    const out = decodePhoto(toB64(new Uint8Array(jpeg)));
    expect(out).toMatchObject({ width: w, height: h });
    expect(out?.rgba.length).toBe(w * h * 4);
  });

  it("returns null for garbage instead of throwing", () => {
    expect(decodePhoto(toB64(fakeJpeg(300)))).toBeNull();
    expect(decodePhoto("not base64 at all")).toBeNull();
  });
});

describe("jpeg header", () => {
  function noisy(w: number, h: number): Uint8Array {
    const data = new Uint8Array(w * h * 4);
    let x = 12345;
    for (let i = 0; i < data.length; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      data[i] = x >> 16;
    }
    return new Uint8Array(encode({ data, width: w, height: h }, 90).data);
  }

  it("reads the size without decoding", () => {
    expect(jpegDimensions(noisy(8, 6))).toEqual({ w: 8, h: 6 });
    expect(jpegDimensions(noisy(300, 200))).toEqual({ w: 300, h: 200 });
  });

  it("returns null for anything else", () => {
    expect(jpegDimensions(new Uint8Array(50))).toBeNull();
    expect(jpegDimensions(fakeJpeg(40))).toBeNull();
    const bytes = noisy(8, 6);
    expect(jpegDimensions(bytes.subarray(0, 12))).toBeNull();
  });

  it("gives the placeholder its shape from the first part alone", () => {
    const jpeg = noisy(120, 80);
    expect(jpeg.length).toBeGreaterThan(PHOTO_PART_BYTES);
    const parts = splitPhoto(jpeg, ID);
    const first = viewPhoto(ID, parts.length, partsMap(parts.slice(0, 1)));
    expect(first).toMatchObject({ have: 1, w: 120, h: 80 });
    expect(first.complete).toBeUndefined();
    const later = viewPhoto(ID, parts.length, partsMap(parts.slice(1, 2)));
    expect(later.w).toBeUndefined();
    const all = viewPhoto(ID, parts.length, partsMap(parts));
    expect(all).toMatchObject({ w: 120, h: 80 });
    expect(all.complete).toBe(true);
    expect(assemblePhoto(parts.length, partsMap(parts))).not.toBeNull();
    expect(assemblePhoto(parts.length, partsMap(parts.slice(0, 1)))).toBeNull();
  });
});

describe("decoder on hostile input", () => {
  function sample(): Uint8Array {
    const w = 64;
    const h = 48;
    const data = new Uint8Array(w * h * 4);
    let x = 7;
    for (let i = 0; i < data.length; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      data[i] = x >> 16;
    }
    return new Uint8Array(encode({ data, width: w, height: h }, 85).data);
  }

  // Seeded, so a failure repeats.
  function rng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  it("never throws and stays fast on mutated, truncated and random files", () => {
    const base = sample();
    const rand = rng(42);
    const started = Date.now();
    for (let n = 0; n < 400; n++) {
      const b = base.slice();
      const flips = 1 + Math.floor(rand() * 12);
      for (let f = 0; f < flips; f++) b[Math.floor(rand() * b.length)] = Math.floor(rand() * 256);
      const cut = rand() < 0.3 ? b.subarray(0, Math.floor(rand() * b.length)) : b;
      const out = decodePhoto(toB64(cut));
      if (out) expect(out.rgba.length).toBe(out.width * out.height * 4);
    }
    for (let n = 0; n < 100; n++) {
      const b = new Uint8Array(200 + Math.floor(rand() * 2000));
      for (let i = 0; i < b.length; i++) b[i] = Math.floor(rand() * 256);
      b[0] = 0xff;
      b[1] = 0xd8;
      b[2] = 0xff;
      expect(() => decodePhoto(toB64(b))).not.toThrow();
    }
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("refuses a header that claims a huge picture before allocating", () => {
    const b = sample().slice();
    // The frame header: height and width are the two 16-bit fields after the precision byte.
    let i = 2;
    while (i + 9 < b.length && !(b[i] === 0xff && b[i + 1] === 0xc0)) i += b[i] === 0xff ? 2 + ((b[i + 2] << 8) | b[i + 3]) : 1;
    expect(b[i + 1]).toBe(0xc0);
    b[i + 5] = 0xff;
    b[i + 6] = 0xff;
    b[i + 7] = 0xff;
    b[i + 8] = 0xff;
    const started = Date.now();
    expect(decodePhoto(toB64(b))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("part admission", () => {
  it("accepts the first part and a new index with the same count", () => {
    expect(partFits(null, { i: 0, n: 3 })).toBe(true);
    const held = { n: 3, has: (i: number) => i === 0 };
    expect(partFits(held, { i: 1, n: 3 })).toBe(true);
  });

  it("rejects a repeated index and a different count", () => {
    const held = { n: 3, has: (i: number) => i === 0 };
    expect(partFits(held, { i: 0, n: 3 })).toBe(false);
    expect(partFits(held, { i: 1, n: 4 })).toBe(false);
  });

  it("only plain digits are an index or a count", () => {
    const ok = splitPhoto(fakeJpeg(PHOTO_PART_BYTES + 5), ID);
    const tags = photoPartTags(ok[0]);
    const withIndex = (i: string) => tags.map((t) => (t[0] === PHOTO_TAG ? [t[0], t[1], t[2], i, t[4], t[5]] : t));
    expect(parsePhotoPart(withIndex("0"))).not.toBeNull();
    for (const bad of ["", " 1", "1 ", "+1", "1e0", "0x1", "01x", "-0", "001"]) {
      expect(parsePhotoPart(withIndex(bad)), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("bubble pixels", () => {
  function flat(w: number, h: number, v: number) {
    return { width: w, height: h, rgba: new Uint8ClampedArray(w * h * 4).fill(v) };
  }

  it("scales the long side down to the limit and keeps the shape", () => {
    const out = scaleDown(flat(1280, 960, 200), 720);
    expect(out).toMatchObject({ width: 720, height: 540 });
    expect(out.rgba.length).toBe(720 * 540 * 4);
    expect(out.rgba.every((v) => v === 200)).toBe(true);
    const tall = scaleDown(flat(300, 2000, 90), 720);
    expect(tall).toMatchObject({ height: 720 });
    expect(tall.width).toBe(Math.round(300 * (720 / 2000)));
  });

  it("never scales up and ignores a missing limit", () => {
    const small = flat(100, 80, 5);
    expect(scaleDown(small, 720)).toBe(small);
    expect(scaleDown(small, 0)).toBe(small);
  });

  it("averages a checkerboard instead of picking a pixel", () => {
    const img = flat(8, 8, 0);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if ((x + y) % 2 === 0) img.rgba.fill(255, (y * 8 + x) * 4, (y * 8 + x) * 4 + 3);
    const out = scaleDown(img, 4);
    expect(out.width).toBe(4);
    expect(out.rgba[0]).toBeGreaterThan(100);
    expect(out.rgba[0]).toBeLessThan(160);
  });

  it("gives the view its shape from given dims without any data", () => {
    const view = viewPhoto(ID, 2, new Map([[0, ""], [1, ""]]), { w: 640, h: 480 });
    expect(view).toMatchObject({ have: 2, w: 640, h: 480, complete: true });
    expect(viewPhoto(ID, 2, new Map([[0, ""]]), null).w).toBeUndefined();
  });
});
