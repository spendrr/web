// The key Lightning address receipts are sealed to (receiptSeal.ts), derived from the wallet seed so a restore opens
// them too. Runs only in the wallet worker; the secret never leaves it, our server gets the public half.
//
// A key of its own and not the chat key: not everybody with a Lightning address has one, and a key should do one
// thing. The info string must never change in place: receipts already sealed could not be opened any more. A new
// derivation = a new versioned string, with the old key kept for as long as receipts live (three months).
import { x25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const RECEIPT_KEY_INFO = "spendrr-receipt-key-v1";

// `seed` is the BIP39 seed; the caller owns (and zeroes) it.
export async function deriveReceiptKeyFromSeed(seed: Uint8Array): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", seed as BufferSource, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(RECEIPT_KEY_INFO) },
    material,
    256,
  );
  return new Uint8Array(bits);
}

export function receiptPublicKey(secret: Uint8Array): string {
  return bytesToHex(x25519.getPublicKey(secret));
}
