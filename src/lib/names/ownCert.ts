// What the registry last signed about this wallet's own @name (nameCert.ts), and the key it signs with. Both come with
// every answer about the own name, so nothing asks for them separately; the weekly check (nameTouch.ts) keeps them fresh.
import { isCertKey, parseNameCert, type NameCert } from "./nameCert";

export const OWN_CERT_KEY = "btc-wallet-name-cert";
export const REGISTRY_KEY = "btc-wallet-registry-key";

let cleared = 0;

// Taken before the registry is asked and given to storeOwnCert with the answer: one from before the name changed, was
// given up or the wallet was erased must not bring the old name back.
export function ownCertEra(): number {
  return cleared;
}

// The registry's answer, or null when the wallet has no name.
export function storeOwnCert(answer: unknown, era: number, storage?: Storage): void {
  if (era !== cleared) return;
  try {
    const s = storage ?? localStorage;
    const a = answer as { cert?: unknown; certKey?: unknown } | null;
    const cert = parseNameCert(a?.cert);
    if (cert) s.setItem(OWN_CERT_KEY, JSON.stringify(cert));
    else s.removeItem(OWN_CERT_KEY);
    if (isCertKey(a?.certKey)) s.setItem(REGISTRY_KEY, a.certKey);
  } catch {
    // storage blocked: payments go out without a name
  }
}

// Usable for a payment made now: about the name and key in use, and not about to run out on its way.
export function ownCert(chatPubkey: string, nowMs: number, storage?: Storage): NameCert | null {
  try {
    const cert = parseNameCert(JSON.parse((storage ?? localStorage).getItem(OWN_CERT_KEY) ?? "null"));
    return cert && cert.chatPubkey === chatPubkey && cert.exp * 1000 > nowMs + 24 * 60 * 60 * 1000 ? cert : null;
  } catch {
    return null;
  }
}

export function registryKey(storage?: Storage): string | null {
  try {
    const key = (storage ?? localStorage).getItem(REGISTRY_KEY);
    return isCertKey(key) ? key : null;
  } catch {
    return null;
  }
}

export function clearOwnCert(storage?: Storage): void {
  cleared++;
  try {
    (storage ?? localStorage).removeItem(OWN_CERT_KEY);
  } catch {
    // nothing was kept then
  }
}
