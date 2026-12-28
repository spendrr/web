import { describe, expect, it } from "vitest";
import { homeLineShown, readHomeLine, rememberHomeLine } from "../src/lib/home/homeLine";

describe("the line under the balance", () => {
  it("counts as soon as there is something to say", () => {
    expect(homeLineShown(true, false, false)).toBe(true);
    expect(homeLineShown(true, true, false)).toBe(true);
  });

  it("is what it was the last time until everything is read", () => {
    expect(homeLineShown(false, false, true)).toBe(true);
    expect(homeLineShown(false, false, false)).toBe(false);
  });

  it("only ever hints: a full or blocked storage does not throw", () => {
    const m = new Map<string, string>();
    const works = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as Storage;
    rememberHomeLine(true, () => works);
    expect(readHomeLine(() => works)).toBe(true);
    const blocked = (): Storage => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(() => rememberHomeLine(true, blocked)).not.toThrow();
    expect(readHomeLine(blocked)).toBe(false);
  });

  it("is gone once everything is read and there is nothing to say", () => {
    expect(homeLineShown(false, true, true)).toBe(false);
  });
});
