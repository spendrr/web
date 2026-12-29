// The key signed names are checked with (src/lib/names/registryKey.ts): read by the clock, never twice a day.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newCertKey } from "../src/lib/names/nameCert";
import { ownCertEra, storeOwnCert } from "../src/lib/names/ownCert";
import { PUBLIC_KEY_KEY, REFRESH_KEY_MS, refreshPublicKey, registryKeys } from "../src/lib/names/registryKey";

const NOW = 1_800_000_000_000;
let storage: Storage;
beforeEach(() => {
  const m = new Map<string, string>();
  storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage;
});
afterEach(() => vi.unstubAllGlobals());

const answers = (body: unknown, ok = true) => {
  const f = vi.fn(async () => ({ ok, json: async () => body }));
  vi.stubGlobal("fetch", f);
  return f;
};

describe("the registry's public key", () => {
  it("is read once a day, for a wallet without a @name too", async () => {
    const { publicKey } = await newCertKey();
    const f = answers({ key: publicKey });
    expect(registryKeys(storage)).toEqual([]);
    expect(await refreshPublicKey(NOW, storage)).toBe(true);
    expect(await refreshPublicKey(NOW + REFRESH_KEY_MS - 1, storage)).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]).toMatchObject(["https://data.spendrr.app/name-key.json", { credentials: "omit" }]);
    expect(registryKeys(storage)).toEqual([publicKey]);
    await refreshPublicKey(NOW + REFRESH_KEY_MS, storage);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("stands next to the one that came with our own name", async () => {
    const [own, open] = [(await newCertKey()).publicKey, (await newCertKey()).publicKey];
    storeOwnCert({ certKey: own }, ownCertEra(), storage);
    answers({ key: open });
    await refreshPublicKey(NOW, storage);
    expect(registryKeys(storage)).toEqual([own, open]);
    answers({ key: own });
    await refreshPublicKey(NOW + REFRESH_KEY_MS, storage);
    expect(registryKeys(storage)).toEqual([own]);
  });

  it("a bad answer or none keeps the last one", async () => {
    const { publicKey } = await newCertKey();
    answers({ key: publicKey });
    await refreshPublicKey(NOW, storage);
    for (const [body, ok] of [[{ key: "04" }, true], [null, true], [{ key: publicKey }, false]] as const) {
      answers(body, ok);
      expect(await refreshPublicKey(NOW + REFRESH_KEY_MS, storage)).toBe(false);
    }
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect(await refreshPublicKey(NOW + REFRESH_KEY_MS, storage)).toBe(false);
    expect(registryKeys(storage)).toEqual([publicKey]);
    storage.setItem(PUBLIC_KEY_KEY, "{");
    expect(registryKeys(storage)).toEqual([]);
  });
});
