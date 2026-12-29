// The keys a signed name (nameCert.ts) is checked with: the one our own server gave with an answer about our name
// (ownCert.ts), and the public copy, which is the same for everybody and needs no @name.
//
// The copy is read when the app starts and once a day, never because a payment came in: a request at that moment would
// tell its server when somebody was paid.
import { isCertKey } from "./nameCert";
import { registryKey as keyFromOwnName } from "./ownCert";
import { PUBLIC_NAME_KEY_URL } from "../publicData";

export const PUBLIC_KEY_KEY = "btc-wallet-registry-key-public";
export const REFRESH_KEY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;

function stored(storage?: Storage): { key: string; at: number } | null {
  try {
    const v = JSON.parse((storage ?? localStorage).getItem(PUBLIC_KEY_KEY) ?? "null") as { key?: unknown; at?: unknown } | null;
    return v && isCertKey(v.key) && typeof v.at === "number" ? { key: v.key, at: v.at } : null;
  } catch {
    return null;
  }
}

export function registryKeys(storage?: Storage): string[] {
  return [...new Set([keyFromOwnName(storage), stored(storage)?.key])].filter((k): k is string => typeof k === "string");
}

// Whether the copy kept here is from today, after a request for it if it was not.
export async function refreshPublicKey(now = Date.now(), storage?: Storage): Promise<boolean> {
  const age = now - (stored(storage)?.at ?? -Infinity);
  if (age >= 0 && age < REFRESH_KEY_MS) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(PUBLIC_NAME_KEY_URL, { credentials: "omit", cache: "no-cache", signal: controller.signal });
    const key = res.ok ? ((await res.json()) as { key?: unknown } | null)?.key : undefined;
    if (!isCertKey(key)) return false;
    (storage ?? localStorage).setItem(PUBLIC_KEY_KEY, JSON.stringify({ key, at: now }));
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
