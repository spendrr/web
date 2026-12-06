import { describe, expect, it } from "vitest";
import { recentPhotoIds, rememberPhoto } from "../src/lib/names/photo";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, v),
  };
}

const id = (n: number) => n.toString(16).padStart(32, "0");

describe("recentPhotoIds", () => {
  it("returns the newest first, without repeats, up to the limit", () => {
    const s = memoryStorage();
    rememberPhoto("anna", "ark1a", id(1), s);
    rememberPhoto("bob", "ark1b", id(2), s);
    rememberPhoto("cyril", "ark1c", id(2), s);
    rememberPhoto("dana", "ark1d", id(3), s);
    expect(recentPhotoIds(10, s)).toEqual([id(3), id(2), id(1)]);
    expect(recentPhotoIds(2, s)).toEqual([id(3), id(2)]);
  });

  it("ignores anything that is not a photo id", () => {
    const s = memoryStorage();
    s.setItem("btc-wallet-name-photos", JSON.stringify({ anna: ["a", "../x"], bob: ["b", id(5)] }));
    expect(recentPhotoIds(10, s)).toEqual([id(5)]);
  });

  it("is empty with nothing stored or unreadable storage", () => {
    expect(recentPhotoIds(10, memoryStorage())).toEqual([]);
    const s = memoryStorage();
    s.setItem("btc-wallet-name-photos", "not json");
    expect(recentPhotoIds(10, s)).toEqual([]);
  });
});
