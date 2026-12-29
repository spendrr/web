// "This @name belongs to this chat key and this address", signed by the name registry. Its owner gets one with the
// answer about their own name (worker/names.ts) and encloses it when they pay somebody (payerNotes.ts); the person paid
// checks the signature here. Without it they would have to ask the registry about the name, and the question alone
// tells it who paid whom.
//
// Shared with the Worker, so no imports and WebCrypto only.

export interface NameCert {
  name: string;
  address: string;
  chatPubkey: string;
  // Seconds. Rounded to a day, so it does not say when the owner last opened the app.
  exp: number;
  // ECDSA P-256 over certMessage, hex.
  sig: string;
}

// No longer than a released name is kept from others (NAME_QUARANTINE_MS): a statement about its old owner is dead
// before somebody else can have the name.
export const NAME_CERT_LIFETIME_S = 30 * 24 * 60 * 60;
const DAY_S = 24 * 60 * 60;
// An address is about 130 characters, a name at most 20 or so.
export const MAX_CERT_CHARS = 1000;

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNATURE = { name: "ECDSA", hash: "SHA-256" } as const;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const certExpiry = (nowMs: number): number => Math.floor(nowMs / 1000 / DAY_S) * DAY_S + NAME_CERT_LIFETIME_S;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function unhex(s: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(s.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

// One field a line: none of them can hold a line break (parseNameCert).
function certMessage(c: Omit<NameCert, "sig">): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(["spendrr-name-cert-v1", c.name, c.address, c.chatPubkey, String(c.exp)].join("\n"));
}

export async function newCertKey(): Promise<{ privateJwk: JsonWebKey; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  return { privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey, publicKey: hex(new Uint8Array(raw)) };
}

export const importCertKey = (jwk: JsonWebKey): Promise<CryptoKey> => crypto.subtle.importKey("jwk", jwk, ALGORITHM, false, ["sign"]);

export async function signNameCert(key: CryptoKey, c: Omit<NameCert, "sig">): Promise<NameCert> {
  return { ...c, sig: hex(new Uint8Array(await crypto.subtle.sign(SIGNATURE, key, certMessage(c)))) };
}

// Only its shape; verifyNameCert says whether it is true.
export function parseNameCert(v: unknown): NameCert | null {
  if (typeof v !== "object" || v === null) return null;
  const c = v as Record<string, unknown>;
  if (typeof c.name !== "string" || !NAME_RE.test(c.name)) return null;
  if (typeof c.address !== "string" || !/^t?ark1[a-z0-9]{20,400}$/.test(c.address)) return null;
  if (typeof c.chatPubkey !== "string" || !/^[0-9a-f]{64}$/.test(c.chatPubkey)) return null;
  if (typeof c.exp !== "number" || !Number.isSafeInteger(c.exp) || c.exp <= 0) return null;
  if (typeof c.sig !== "string" || !/^[0-9a-f]{128}$/.test(c.sig)) return null;
  return { name: c.name, address: c.address, chatPubkey: c.chatPubkey, exp: c.exp, sig: c.sig };
}

export const isCertKey = (v: unknown): v is string => typeof v === "string" && /^04[0-9a-f]{128}$/.test(v);

// The name in a payer's note, or null: signed by the registry, about the very key that wrote the note (`from`), valid
// when the payment was made, and not our own.
export async function nameInNote(note: { from: string; cert: string }, paidAtMs: number, keys: readonly string[], myPubkey: string): Promise<NameCert | null> {
  let cert: NameCert | null = null;
  try {
    cert = parseNameCert(JSON.parse(note.cert));
  } catch {
    return null;
  }
  if (!cert || cert.chatPubkey !== note.from || note.from === myPubkey || !(cert.exp * 1000 >= paidAtMs)) return null;
  for (const key of keys) if (await verifyNameCert(cert, key)) return cert;
  return null;
}

export async function verifyNameCert(cert: NameCert, publicKey: string): Promise<boolean> {
  if (!isCertKey(publicKey)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", unhex(publicKey), ALGORITHM, false, ["verify"]);
    return await crypto.subtle.verify(SIGNATURE, key, unhex(cert.sig), certMessage(cert));
  } catch {
    return false;
  }
}
