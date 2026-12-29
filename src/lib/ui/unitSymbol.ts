// BIP 177: the smallest unit shown as "₿1,234" instead of "1,234 sats". Display
// only, the numbers are the same. Off until chosen, per browser, like the other
// display preferences.
import { useSyncExternalStore } from "react";

const KEY = "btc-wallet-unit-symbol";
const CHANGE_EVENT = "unit-symbol-change";

export function loadBtcSymbol(): boolean {
  try {
    return localStorage.getItem(KEY) === "btc";
  } catch {
    return false;
  }
}

export function saveBtcSymbol(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "btc");
    else localStorage.removeItem(KEY);
  } catch {
    // storage blocked: amounts stay in sats
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function btcSymbolOn(): boolean {
  // No window: tests and workers that format a message get the default.
  if (typeof window === "undefined") return false;
  return loadBtcSymbol();
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

export function useBtcSymbol(): boolean {
  return useSyncExternalStore(subscribe, btcSymbolOn, () => false);
}

// The unit alone, for a label or a switch.
export function unitName(on: boolean = btcSymbolOn()): string {
  return on ? "₿" : "sats";
}

// An already formatted number with its unit, as one string.
export function withUnit(num: string, on: boolean = btcSymbolOn()): string {
  if (!on) return `${num} sats`;
  // The sign or "≈" stays in front of the symbol: -₿500, ≈₿500.
  const m = /^([+\-−≈~]\s?)?(.*)$/.exec(num)!;
  return `${m[1] ?? ""}₿${m[2]}`;
}

// The same for text where the amount is already inside a sentence, in either
// language: a number or its {placeholder}, a range ("10 - 20 sats") or "(sats)".
// Only for the app's own copy (translations), never for text somebody typed.
const NUM = String.raw`(?:\{\w+\}|\d(?:[\d.,\u00a0\u202f ]*\d)?\+?)`;
const IN_TEXT = new RegExp(String.raw`([+\-−]?)(${NUM}(?: - ${NUM})?)[ \u00a0]sats\b`, "g");

export function unitsInText(text: string, on: boolean = btcSymbolOn()): string {
  return on ? text.replace(IN_TEXT, "$1₿$2").replace(/\(sats\)/g, "(₿)") : text;
}
