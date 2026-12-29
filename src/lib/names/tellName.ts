// Whether the people this wallet pays by @name see its own @name (payerNotes.ts). On unless turned off in Settings:
// "0" is the one stored value. Off also drops what still waits to be told; names this wallet learned stay.
import { useSyncExternalStore } from "react";
import { dropUntold } from "./payerNotes";

const KEY = "btc-wallet-tell-name";
const CHANGED = "btc-wallet-tell-name-change";

// The choice when it could not be written: holds until the app is closed.
let unwritten: boolean | null = null;

export function isTellNameOn(): boolean {
  if (unwritten !== null) return unwritten;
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
    unwritten = null;
  } catch {
    unwritten = on;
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
