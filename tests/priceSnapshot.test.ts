import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPriceSnapshot, storePrice, storePriceHistory } from "../src/lib/ui/priceSnapshot";

const history = [
  { t: 1, v: 10 },
  { t: 2, v: 11 },
];

beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
  });
});
afterEach(() => vi.unstubAllGlobals());

const NONE = { price: null, history: null };

describe("price card snapshot", () => {
  it("returns what was stored, per currency", () => {
    storePrice("eur", 100, 1_000);
    storePriceHistory("eur", history, 1_000);
    expect(readPriceSnapshot("eur", 2_000)).toEqual({ price: 100, history });
    expect(readPriceSnapshot("czk", 2_000)).toEqual(NONE);
  });

  it("drops a part a day old, whatever the age of the other", () => {
    storePriceHistory("eur", history, 1_000);
    storePrice("eur", 100, 20 * 3_600_000);
    expect(readPriceSnapshot("eur", 25 * 3_600_000)).toEqual({ price: 100, history: null });
  });

  it("ignores a broken value", () => {
    localStorage.setItem("btc-wallet:price-card:eur:price", "{nope");
    storePriceHistory("eur", [{ t: 1, v: 0 }], 1_000);
    expect(readPriceSnapshot("eur", 2_000)).toEqual(NONE);
  });
});
