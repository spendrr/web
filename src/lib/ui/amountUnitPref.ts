// The unit an amount was last typed in (sats or the fiat currency), so the
// next amount field opens in it. Per browser, V2 only (callers check).
export type AmountUnitPref = "sats" | "fiat";

const KEY = "btc-wallet-amount-unit";

export function loadAmountUnit(): AmountUnitPref {
  try {
    return localStorage.getItem(KEY) === "fiat" ? "fiat" : "sats";
  } catch {
    return "sats";
  }
}

export function saveAmountUnit(unit: AmountUnitPref): void {
  try {
    if (unit === "fiat") localStorage.setItem(KEY, "fiat");
    else localStorage.removeItem(KEY);
  } catch {
    // storage blocked: the next field just opens in sats
  }
}
