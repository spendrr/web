// Whether the people this wallet pays by @name see its own @name (payerNotes.ts). On unless turned off in Settings:
// "0" is the one stored value. Off also drops what still waits to be told; names this wallet learned stay.
import { useSyncExternalStore } from "react";
import { dropUntold } from "./payerNotes";

const KEY = "btc-wallet-tell-name";
const CHANGED = "btc-wallet-tell-name-change";

export function isTellNameOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export function setTellNameOn(on: boolean): void {
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "0");
  } catch {
    // storage blocked: the switch just does not stick across reloads
  }
  if (!on) dropUntold();
  window.dispatchEvent(new Event(CHANGED));
}

export function useTellNameOn(): boolean {
  return useSyncExternalStore((cb) => {
    window.addEventListener(CHANGED, cb);
    return () => window.removeEventListener(CHANGED, cb);
  }, isTellNameOn);
}
