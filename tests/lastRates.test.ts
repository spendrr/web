import { afterEach, describe, expect, it, vi } from "vitest";
import { LAST_RATES_MAX_AGE_MS, readLastRates, storeLastRates } from "../src/lib/ui/lastRates";

const RATES = { czk: 2_000_000, eur: 80_000, usd: 90_000 };

function stubStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  });
  return map;
}

afterEach(() => vi.unstubAllGlobals());

describe("last rates", () => {
  it("returns what was stored, for a day", () => {
    stubStorage();
    storeLastRates(RATES, 1000);
    expect(readLastRates(1000 + LAST_RATES_MAX_AGE_MS - 1)).toEqual(RATES);
    expect(readLastRates(1000 + LAST_RATES_MAX_AGE_MS)).toBeNull();
  });

  it("refuses a time in the future and broken values", () => {
    const map = stubStorage();
    storeLastRates(RATES, 5000);
    expect(readLastRates(1000)).toBeNull();
    map.set("btc-wallet:last-rates", JSON.stringify({ at: 1000, rates: { czk: 0, eur: 1, usd: 1 } }));
    expect(readLastRates(1000)).toBeNull();
    map.set("btc-wallet:last-rates", "nonsense");
    expect(readLastRates(1000)).toBeNull();
  });
});
