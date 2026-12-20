// The last prices fetched, for the small line under the balance when there is none (an offline start). Only that
// line: an amount typed in fiat is never converted with these.
import type { FiatCurrency } from "../currency";

const KEY = "btc-wallet:last-rates";
export const LAST_RATES_MAX_AGE_MS = 24 * 60 * 60_000;

type Rates = Record<FiatCurrency, number>;

export function storeLastRates(rates: Rates, now = Date.now()): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ at: now, rates }));
  } catch {
    // storage unavailable: nothing to show offline
  }
}

export function readLastRates(now = Date.now()): Rates | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as { at: number; rates: Rates } | null;
    if (!s || !(now - s.at >= 0 && now - s.at < LAST_RATES_MAX_AGE_MS)) return null;
    const { czk, eur, usd } = s.rates;
    return [czk, eur, usd].every((v) => Number.isFinite(v) && v > 0) ? { czk, eur, usd } : null;
  } catch {
    return null;
  }
}
