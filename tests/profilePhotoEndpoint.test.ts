// POST /api/names/photo and the admin removal through the real Worker and the
// real NameRegistry, with R2, the edge cache and the Ark server stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { NAME_PROOF_LIFETIME_S, NameRegistry } from "../worker/names";

const ORIGIN = "https://spendrr.app";
const OWNER = "02" + "a".repeat(64);
const STRANGER = "02" + "b".repeat(64);
const ADDRESS = "ark1" + "q".repeat(60);
const ADMIN = "admin-token";

const seg = (marker: number, data: number[]) => [0xff, marker, 0, data.length + 2, ...data];
const JPEG = new Uint8Array([
  0xff, 0xd8,
  ...seg(0xe1, [1, 2, 3]),
  ...seg(0xc0, [8, 1, 0, 1, 0, 1, 1, 0x11, 0]),
  ...seg(0xda, [1, 1, 0, 0, 63, 0]),
  0x12, 0xff, 0xd9,
]);
const PHOTO = btoa(String.fromCharCode(...JPEG));

let signed = 0;
// A fresh, unused authorization of the right shape; the stubbed Ark server judges the signature.
function proof(mailboxId: string): string {
  let expiry = BigInt(Math.floor(Date.now() / 1000) + NAME_PROOF_LIFETIME_S);
  let hex = "";
  for (let i = 0; i < 8; i++, expiry >>= 8n) hex += Number(expiry & 255n).toString(16).padStart(2, "0");
  return mailboxId + hex + (++signed).toString(16).padStart(128, "0");
}

function setup(vars: Record<string, string> = { PHOTO_UPLOADS: "1" }) {
  const data = new Map<string, unknown>();
  const registry = new NameRegistry(
    {
      storage: {
        get: async <T>(k: string) => data.get(k) as T | undefined,
        put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)),
        delete: async (k: string) => data.delete(k),
        list: async <T>({ prefix, limit, startAfter }: { prefix: string; limit?: number; startAfter?: string }) =>
          new Map(
            [...data.keys()]
              .filter((k) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter))
              .sort()
              .slice(0, limit)
              .map((k) => [k, data.get(k) as T]),
          ),
      },
    },
    null,
  );
  const files = new Map<string, Uint8Array>();
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    NAME_REGISTRY: {
      idFromName: () => "global",
      get: () => ({ fetch: (url: string, init: RequestInit) => registry.fetch(new Request(url, init)) }),
    },
    NAME_WRITE_RATE_LIMITER: limiter,
    NAME_LOOKUP_RATE_LIMITER: limiter,
    NAMES_ADMIN_TOKEN: ADMIN,
    PROFILE_PHOTOS: {
      put: async (key: string, value: ArrayBuffer) => void files.set(key, new Uint8Array(value)),
      delete: async (key: string) => void files.delete(key),
    },
    ...vars,
  };
  const call = async (path: string, body?: unknown, headers: Record<string, string> = { Origin: ORIGIN }) => {
    const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers };
    const res = await worker.fetch(new Request(ORIGIN + path, init), env as never, { waitUntil() {} } as never);
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  };
  const as = (mailboxId: string, path: string, fields: object = {}) =>
    call(path, { mailboxId, mailboxAuthorization: proof(mailboxId), ...fields });
  const claim = () => as(OWNER, "/api/names/set", { name: "pavel", address: ADDRESS });
  const upload = (photo: unknown = PHOTO, mailboxId = OWNER) => as(mailboxId, "/api/names/photo", { photo });
  return { env, files, call, as, claim, upload };
}

let arkAccepts = true;
beforeEach(() => {
  arkAccepts = true;
  const cache = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: async (r: Request) => cache.get(r.url)?.clone(),
      put: async (r: Request, res: Response) => void cache.set(r.url, res),
      delete: async (r: Request) => cache.delete(r.url),
    },
  });
  vi.stubGlobal("fetch", async () =>
    new Response(null, { headers: { "content-type": "application/grpc", "grpc-status": arkAccepts ? "0" : "16" } }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("POST /api/names/photo", () => {
  it("stores a cleaned file and names it in lookup and mine", async () => {
    const t = setup();
    await t.claim();
    const res = await t.upload();
    expect(res.status).toBe(200);
    const id = res.body?.photo as string;
    const stored = t.files.get(`photo/${id}.jpg`);
    expect(stored).toBeDefined();
    expect(stored).toHaveLength(JPEG.length - 7); // the EXIF segment is gone
    expect((await t.call("/api/names/pavel")).body).toMatchObject({ photo: id });
    expect((await t.as(OWNER, "/api/names/mine")).body).toMatchObject({ photo: id });
  });

  it("replaces and removes without leaving files behind", async () => {
    const t = setup();
    await t.claim();
    await t.upload();
    const second = (await t.upload()).body?.photo as string;
    expect([...t.files.keys()]).toEqual([`photo/${second}.jpg`]);
    expect((await t.upload(null)).status).toBe(200);
    expect(t.files.size).toBe(0);
    expect((await t.call("/api/names/pavel")).body).not.toHaveProperty("photo");
  });

  it("writes nothing for a stranger, a bad proof, a bad image or another origin", async () => {
    const t = setup();
    await t.claim();
    expect((await t.upload(PHOTO, STRANGER)).status).toBe(404);
    expect((await t.upload("aGVsbG8=")).status).toBe(400);
    expect((await t.upload(123)).status).toBe(400);
    const cross = await t.call(
      "/api/names/photo",
      { mailboxId: OWNER, mailboxAuthorization: proof(OWNER), photo: PHOTO },
      { Origin: "https://example.com" },
    );
    expect(cross.status).toBe(403);
    arkAccepts = false;
    expect((await t.upload()).status).toBe(403);
    expect(t.files.size).toBe(0);
  });

  it("refuses a reused authorization", async () => {
    const t = setup();
    await t.claim();
    const body = { mailboxId: OWNER, mailboxAuthorization: proof(OWNER), photo: PHOTO };
    expect((await t.call("/api/names/photo", body)).status).toBe(200);
    expect((await t.call("/api/names/photo", body)).status).toBe(403);
    expect(t.files.size).toBe(1);
  });

  it("with uploads off refuses new photos but still removes", async () => {
    const t = setup();
    await t.claim();
    await t.upload();
    t.env.PHOTO_UPLOADS = "0";
    expect((await t.upload()).status).toBe(503);
    expect((await t.upload(null)).status).toBe(200);
    expect(t.files.size).toBe(0);
  });

  it("hides photos from lookup and mine when switched to hidden", async () => {
    const t = setup({ PHOTO_UPLOADS: "1", PHOTOS_HIDDEN: "1" });
    await t.claim();
    await t.upload();
    expect((await t.call("/api/names/pavel")).body).not.toHaveProperty("photo");
    expect((await t.as(OWNER, "/api/names/mine")).body).not.toHaveProperty("photo");
  });

  it("deletes the file when the name is released", async () => {
    const t = setup();
    await t.claim();
    await t.upload();
    expect((await t.as(OWNER, "/api/names/release")).status).toBe(204);
    expect(t.files.size).toBe(0);
  });
});

describe("admin removal", () => {
  const admin = (t: ReturnType<typeof setup>, action: string, body: object, token = ADMIN) =>
    t.call(`/api/names/admin/${action}`, body, { Authorization: `Bearer ${token}` });

  it("photo-remove deletes the file, keeps the name and can ban uploads", async () => {
    const t = setup();
    await t.claim();
    await t.upload();
    expect((await admin(t, "photo-remove", { name: "pavel" }, "wrong")).status).toBe(403);
    expect(t.files.size).toBe(1);
    expect((await admin(t, "photo-remove", { name: "pavel", ban: true })).status).toBe(200);
    expect(t.files.size).toBe(0);
    expect((await t.call("/api/names/pavel")).body).toMatchObject({ name: "pavel" });
    expect((await t.upload()).status).toBe(403);
    expect(t.files.size).toBe(0);
  });

  it("removing the name deletes the file too", async () => {
    const t = setup();
    await t.claim();
    await t.upload();
    expect((await admin(t, "remove", { name: "pavel" })).status).toBe(200);
    expect(t.files.size).toBe(0);
  });
});
