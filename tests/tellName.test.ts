import { afterEach, beforeEach, expect, it, vi } from "vitest";

const data = new Map<string, string>();
let full = false;

beforeEach(() => {
  data.clear();
  full = false;
  vi.resetModules();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new Error("QuotaExceededError");
      data.set(k, v);
    },
    removeItem: (k: string) => void data.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("is on until switched off, and the choice is kept", async () => {
  const { isTellNameOn, setTellNameOn } = await import("../src/lib/names/tellName");
  expect(isTellNameOn()).toBe(true);
  setTellNameOn(false);
  expect(isTellNameOn()).toBe(false);
  vi.resetModules();
  expect((await import("../src/lib/names/tellName")).isTellNameOn()).toBe(false);
});

it("goes off with a full storage too", async () => {
  const { isTellNameOn, setTellNameOn } = await import("../src/lib/names/tellName");
  full = true;
  setTellNameOn(false);
  expect(isTellNameOn()).toBe(false);
  setTellNameOn(true);
  expect(isTellNameOn()).toBe(true);
});
