// The last price and 30 day curve the Settings card showed, so it can paint at once and refresh behind that.
// Older than a day is not shown: it would read as the current price.
import type { FiatCurrency } from "../currency";
import type { PricePoint } from "../price";

const KEY_PREFIX = "btc-wallet:price-card:";
const MAX_AGE_MS = 24 * 60 * 60_000;

export interface PriceSnapshot {
  price: number | null;
  history: PricePoint[] | null;
}

// Each part carries its own time: a price that keeps refreshing must not keep an old curve alive.
function read(key: string, now: number): unknown {
  try {
    const s = JSON.parse(localStorage.getItem(KEY_PREFIX + key) ?? "null") as { at: number; v: unknown } | null;
    return s && now - s.at < MAX_AGE_MS ? s.v : null;
  } catch {
    return null;
  }
}

function write(key: string, v: unknown, now: number): void {
  try {
    localStorage.setItem(KEY_PREFIX + key, JSON.stringify({ at: now, v }));
  } catch {
    // storage unavailable: the card waits for the network next time
  }
}

export function readPriceSnapshot(currency: FiatCurrency, now = Date.now()): PriceSnapshot {
  const price = read(`${currency}:price`, now);
  const history = read(`${currency}:history`, now) as PricePoint[] | null;
  return {
    price: typeof price === "number" && price > 0 ? price : null,
    history:
      Array.isArray(history) && history.length > 1 && history.every((p) => Number.isFinite(p?.t) && p.v > 0)
        ? history
        : null,
  };
}

export function storePrice(currency: FiatCurrency, price: number, now = Date.now()): void {
  write(`${currency}:price`, price, now);
}

export function storePriceHistory(currency: FiatCurrency, history: PricePoint[], now = Date.now()): void {
  write(`${currency}:history`, history, now);
}
