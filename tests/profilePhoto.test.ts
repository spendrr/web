import { describe, expect, it } from "vitest";
import { NameRegistryCore, PHOTO_MAX_CHANGES, type NameStorage } from "../worker/names";
import { PHOTO_MAX_BYTES, sanitizePhoto } from "../worker/profilePhoto";

const seg = (marker: number, data: number[]) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
const frame = (size: number, marker = 0xc0) => seg(marker, [8, size >> 8, size & 255, size >> 8, size & 255, 1, 1, 0x11, 0]);
const scan = [...seg(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0xff, 0x00, 0xff, 0xd0, 0x34];
const jpeg = (...middle: number[][]) => new Uint8Array([0xff, 0xd8, ...middle.flat(), 0xff, 0xd9]);

describe("sanitizePhoto", () => {
  const clean = jpeg(frame(256), scan);
  it("keeps a plain 256 px JPEG as it is", () => {
    expect(sanitizePhoto(clean)).toEqual(clean);
  });
  it("drops EXIF, comments and trailing bytes", () => {
    const dirty = new Uint8Array([...jpeg(seg(0xe1, [1, 2, 3]), frame(256), seg(0xfe, [4]), scan), 9, 9, 9]);
    expect(sanitizePhoto(dirty)).toEqual(clean);
  });
  it("refuses other sizes, formats, truncation and oversize", () => {
    expect(sanitizePhoto(jpeg(frame(512), scan))).toBeNull();
    expect(sanitizePhoto(jpeg(frame(256, 0xc3), scan))).toBeNull();
    expect(sanitizePhoto(jpeg(scan))).toBeNull();
    expect(sanitizePhoto(jpeg(frame(256)))).toBeNull();
    expect(sanitizePhoto(clean.slice(0, -2))).toBeNull();
    expect(sanitizePhoto(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(sanitizePhoto(new Uint8Array(PHOTO_MAX_BYTES + 1))).toBeNull();
  });
});

class MemoryStorage implements NameStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
  async list<T>({ prefix, limit }: { prefix: string; limit?: number }) {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
    return new Map(keys.map((k) => [k, this.data.get(k) as T]));
  }
}

const ADDRESS = "ark1" + "q".repeat(60);
const OWNER = "02" + "a".repeat(64);
const P1 = "1".repeat(32);
const P2 = "2".repeat(32);

async function setup() {
  const core = new NameRegistryCore(new MemoryStorage(), () => 1_000_000);
  await core.set({ name: "pavel", mailboxId: OWNER, address: ADDRESS });
  return core;
}

describe("registry photos", () => {
  it("needs a name", async () => {
    const core = await setup();
    expect(await core.setPhoto("02" + "b".repeat(64), P1)).toEqual({ ok: false, error: "no-name" });
  });
  it("shows in lookup, and replacing or removing hands back the old file", async () => {
    const core = await setup();
    await core.setPhoto(OWNER, P1);
    expect(await core.lookup("pavel")).toMatchObject({ photo: P1 });
    expect(await core.setPhoto(OWNER, P2)).toMatchObject({ droppedPhoto: P1 });
    expect(await core.setPhoto(OWNER, null)).toMatchObject({ droppedPhoto: P2 });
    expect(await core.lookup("pavel")).not.toHaveProperty("photo");
  });
  it("follows a rename and is dropped on release", async () => {
    const core = await setup();
    await core.setPhoto(OWNER, P1);
    await core.set({ name: "petr", mailboxId: OWNER, address: ADDRESS });
    expect(await core.lookup("petr")).toMatchObject({ photo: P1 });
    expect(await core.release(OWNER)).toMatchObject({ droppedPhoto: P1 });
  });
  it("limits uploads, also across a release, but never removal", async () => {
    const core = await setup();
    for (let i = 0; i < PHOTO_MAX_CHANGES; i++) await core.setPhoto(OWNER, P1);
    await core.release(OWNER);
    await core.set({ name: "pavel", mailboxId: OWNER, address: ADDRESS });
    expect(await core.setPhoto(OWNER, P2)).toEqual({ ok: false, error: "rate-limited" });
    expect(await core.setPhoto(OWNER, null)).toMatchObject({ ok: true });
  });
  it("counts upload attempts apart from name writes", async () => {
    const core = await setup();
    expect(await core.consumeProofWithCap("a".repeat(64), 1, "photo-try")).toEqual({ ok: true });
    expect(await core.consumeProofWithCap("b".repeat(64), 1, "photo-try")).toEqual({ ok: false, reason: "cap" });
    expect(await core.consumeProofWithCap("c".repeat(64), 1)).toEqual({ ok: true });
  });
  it("admin removal keeps the name and a ban blocks new uploads", async () => {
    const core = await setup();
    await core.setPhoto(OWNER, P1);
    expect(await core.adminRemovePhoto("pavel", { ban: true })).toEqual({ ok: true, droppedPhoto: P1 });
    expect(await core.lookup("pavel")).toMatchObject({ status: "taken" });
    expect(await core.setPhoto(OWNER, P2)).toEqual({ ok: false, error: "banned" });
    await core.adminUnbanPhoto(OWNER);
    expect(await core.setPhoto(OWNER, P2)).toMatchObject({ ok: true });
  });
});
