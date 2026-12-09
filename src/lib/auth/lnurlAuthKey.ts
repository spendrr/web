// LNURL-auth linking keys (LUD-05), derived from the wallet seed so a login
// comes back with a restore and is the same in any LUD-05 wallet holding this
// seed. Runs only in the wallet worker.
//
// The seed is gone from JS once the wallet is open, so prepareSession keeps
// just the m/138' extended key (hardened, so a leak of it says nothing about
// any other branch of the seed). Every per-site key is derived from that:
//   hashingKey  = m/138'/0
//   path        = first 16 bytes of HMAC-SHA256(hashingKey, domain) as 4 uint32 BE
//   linkingKey  = m/138'/<a>/<b>/<c>/<d>
// A different key per domain, so two services cannot link the same user.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export type ExtendedKey = { key: Uint8Array; chain: Uint8Array };

const N = secp256k1.Point.Fn.ORDER;
const HARDENED = 0x80000000;
const LUD05_PURPOSE = 138 + HARDENED;

function toBig(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function to32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function ser32(i: number): Uint8Array {
  return new Uint8Array([(i >>> 24) & 0xff, (i >>> 16) & 0xff, (i >>> 8) & 0xff, i & 0xff]);
}

// BIP32 master key. `seed` is the BIP39 seed; the caller owns it.
export function masterKey(seed: Uint8Array): ExtendedKey {
  const I = hmac(sha512, new TextEncoder().encode("Bitcoin seed"), seed);
  const k = toBig(I.subarray(0, 32));
  if (k === 0n || k >= N) throw new Error("invalid master key");
  return { key: I.slice(0, 32), chain: I.slice(32) };
}

// BIP32 CKDpriv. Index >= 2^31 is hardened, as in BIP32's own ser32(i).
export function childKey(parent: ExtendedKey, index: number): ExtendedKey {
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new Error("bad index");
  const data = new Uint8Array(37);
  if (index >= HARDENED) {
    data.set(parent.key, 1);
  } else {
    data.set(secp256k1.getPublicKey(parent.key, true), 0);
  }
  data.set(ser32(index), 33);
  const I = hmac(sha512, parent.chain, data);
  const il = toBig(I.subarray(0, 32));
  const k = (il + toBig(parent.key)) % N;
  // Probability ~2^-127; BIP32 says skip to the next index, which no LUD-05 wallet does. Fail instead.
  if (il >= N || k === 0n) throw new Error("invalid child key");
  return { key: to32(k), chain: I.slice(32) };
}

// m/138', the root every linking key is derived from.
export function deriveAuthRoot(seed: Uint8Array): ExtendedKey {
  const m = masterKey(seed);
  try {
    return childKey(m, LUD05_PURPOSE);
  } finally {
    m.key.fill(0);
  }
}

export function linkingKey(root: ExtendedKey, domain: string): Uint8Array {
  const hashing = childKey(root, 0);
  const material = hmac(sha256, hashing.key, new TextEncoder().encode(domain));
  hashing.key.fill(0);
  let k = root;
  for (let i = 0; i < 4; i++) {
    const idx = ((material[i * 4] << 24) | (material[i * 4 + 1] << 16) | (material[i * 4 + 2] << 8) | material[i * 4 + 3]) >>> 0;
    const next = childKey(k, idx);
    if (k !== root) k.key.fill(0);
    k = next;
  }
  return k.key;
}

// LUD-04: DER ECDSA over k1 itself (it already is the 32-byte digest), and the compressed public key.
export function signLogin(root: ExtendedKey, domain: string, k1Hex: string): { sig: string; key: string } {
  const priv = linkingKey(root, domain);
  try {
    const sig = secp256k1.sign(hexToBytes(k1Hex), priv, { prehash: false, format: "der" });
    return { sig: bytesToHex(sig), key: bytesToHex(secp256k1.getPublicKey(priv, true)) };
  } finally {
    priv.fill(0);
  }
}
