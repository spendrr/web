import { describe, expect, it } from "vitest";
import { rememberPhoto, rememberedPhoto } from "../src/lib/names/photo";

function storage(): Storage {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } as Storage;
}
const ID = "1".repeat(32);

describe("remembered recipient photos", () => {
  it("returns the photo only for the address it was seen with", () => {
    const s = storage();
    rememberPhoto("pavel", "ark1a", ID, s);
    expect(rememberedPhoto("pavel", "ark1a", s)).toBe(ID);
    expect(rememberedPhoto("pavel", "ark1b", s)).toBeUndefined();
    expect(rememberedPhoto("constructor", "ark1a", s)).toBeUndefined();
  });
  it("forgets a removed photo", () => {
    const s = storage();
    rememberPhoto("pavel", "ark1a", ID, s);
    rememberPhoto("pavel", "ark1a", undefined, s);
    expect(rememberedPhoto("pavel", "ark1a", s)).toBeUndefined();
  });
  it("keeps only the latest 200 names", () => {
    const s = storage();
    for (let i = 0; i <= 200; i++) rememberPhoto(`n${i}x`, "ark1a", ID, s);
    expect(rememberedPhoto("n0x", "ark1a", s)).toBeUndefined();
    expect(rememberedPhoto("n200x", "ark1a", s)).toBe(ID);
  });
});
