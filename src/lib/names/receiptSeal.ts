// The envelope a Lightning address receipt is kept in (worker/lnLedger.ts): sealed by the Worker to the owner's
// receipt key (receiptKey.ts) when the invoice is issued, opened only in the owner's wallet worker. The Worker holds
// no key that opens it again.
//
//   envelope = 0x01 | ephemeral X25519 public key (32) | AES-256-GCM(padded JSON) , base64
//   key, iv  = HKDF-SHA256(ECDH, salt = ephemeral | recipient, SEAL_INFO), 32 + 12 bytes, used once
//   AAD      = "<mailbox id>|<part>", so an envelope is good for its mailbox and its part only
//
// The size says nothing about what is inside: the JSON is padded to a fixed step. A changed format needs a new version
// byte and a new SEAL_INFO; envelopes live for three months, so the old one must stay readable that long.
import { x25519 } from "@noble/curves/ed25519.js";
import { concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const VERSION = 1;
const SEAL_INFO = "spendrr-receipt-seal-v1";
const KEY_BYTES = 32;

// `note`: what was known when the invoice was issued. `paid`: when it was paid.
export type ReceiptPart = "note" | "paid";
const PAD_STEP: Record<ReceiptPart, number> = { note: 1024, paid: 32 };

// Who a payer says they are (LUD-18). Nothing proves either field: anybody can write anybody's name here, so whoever
// shows it must not present it as known.
export interface LnPayer {
  name?: string;
  // Their own Lightning address.
  identifier?: string;
}

export const RECEIPT_KEY_RE = /^[0-9a-f]{64}$/;

export interface SealedReceipt {
  note: string;
  // Absent while the invoice is not known to be paid.
  paid?: string;
}

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromB64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

// The JSON, a 0x80 and zeros up to the next step.
function pad(json: string, step: number): Uint8Array<ArrayBuffer> {
  const text = utf8ToBytes(json);
  const out = new Uint8Array(Math.ceil((text.length + 1) / step) * step);
  out.set(text);
  out[text.length] = 0x80;
  return out;
}

function unpad(bytes: Uint8Array): string {
  const end = bytes.lastIndexOf(0x80);
  if (end < 0) throw new Error("bad padding");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
}

async function envelopeKey(shared: Uint8Array, ephemeral: Uint8Array, recipient: Uint8Array, use: "encrypt" | "decrypt") {
  const material = await crypto.subtle.importKey("raw", shared as BufferSource, "HKDF", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: concatBytes(ephemeral, recipient) as BufferSource, info: utf8ToBytes(SEAL_INFO) as BufferSource },
      material,
      (KEY_BYTES + 12) * 8,
    ),
  );
  const key = await crypto.subtle.importKey("raw", bits.slice(0, KEY_BYTES), "AES-GCM", false, [use]);
  return { key, iv: bits.slice(KEY_BYTES) };
}

const aad = (mailboxId: string, part: ReceiptPart) => utf8ToBytes(`${mailboxId}|${part}`) as BufferSource;

// Throws on a key nothing can be sealed to (not a curve point of full order). Uses the runtime's own X25519, which
// workerd has; opening does not rely on it, not every browser does.
export async function sealReceipt(recipientHex: string, mailboxId: string, part: ReceiptPart, content: unknown): Promise<string> {
  const recipient = hexToBytes(recipientHex);
  const peer = await crypto.subtle.importKey("raw", recipient as BufferSource, { name: "X25519" }, false, []);
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ephemeral = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0], pair.privateKey, 256));
  if (shared.every((b) => b === 0)) throw new Error("bad receipt key");
  const { key, iv } = await envelopeKey(shared, ephemeral, recipient, "encrypt");
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(mailboxId, part) },
    key,
    pad(JSON.stringify(content), PAD_STEP[part]),
  );
  return toB64(concatBytes(new Uint8Array([VERSION]), ephemeral, new Uint8Array(sealed)));
}

// null for anything that is not an envelope of this mailbox and part sealed to this key.
export async function openReceipt(secret: Uint8Array, mailboxId: string, part: ReceiptPart, envelope: string): Promise<unknown> {
  try {
    const bytes = fromB64(envelope);
    if (bytes[0] !== VERSION || bytes.length < 1 + KEY_BYTES + 16) return null;
    const ephemeral = bytes.slice(1, 1 + KEY_BYTES);
    const shared = x25519.getSharedSecret(secret, ephemeral);
    const { key, iv } = await envelopeKey(shared, ephemeral, x25519.getPublicKey(secret), "decrypt");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad(mailboxId, part) }, key, bytes.slice(1 + KEY_BYTES));
    return JSON.parse(unpad(new Uint8Array(plain))) as unknown;
  } catch {
    return null;
  }
}
