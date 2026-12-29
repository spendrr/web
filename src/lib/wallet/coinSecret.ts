// What a payer and the person they paid both know about an Ark payment, and nobody watching a relay does: how the
// spent coin came to be. A coin is serialized with its whole chain of transactions ("genesis"), signatures included,
// and a coin made by a payment carries the chain of the coin that paid for it, plus one to three steps of its own.
// So the payer reads the chain of the coin they spent, the recipient the same bytes at the start of the coin they got.
//
// The Ark server knows it too, and so does whoever paid the spent coin to the payer: good for a mailbox label nobody
// else can guess, never as proof on its own or as the only key of anything readable.
//
// Layout: bark `lib/src/vtxo/mod.rs` (vtxo_encode_inner), checked against its test vectors and, on an SDK bump,
// against a real wallet (tests/coinSecret.test.ts, scripts/dev/coin-secret-wasm-check.mjs). Anything unexpected reads
// as "no secret", which costs a name in the history and nothing else.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const VERSION = 2;
// version 2, amount 8, expiry 4, server key 33, exit delta 2, anchor 36
const ANCHOR_AT = 49;
const ITEMS_AT = ANCHOR_AT + 36;
const MAX_ITEMS = 1000;
// Checkpoint and payment, and with a dust amount one more step between them.
const OWN_STEPS = [1, 2, 3];
const LABEL = utf8ToBytes("spendrr/coin-secret/v1");

class Reader {
  at: number;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array, at: number) {
    this.bytes = bytes;
    this.at = at;
  }
  skip(n: number): void {
    if (this.at + n > this.bytes.length) throw new Error("coin: short");
    this.at += n;
  }
  u8(): number {
    this.skip(1);
    return this.bytes[this.at - 1];
  }
  // Bitcoin's compact size; nothing here is ever near 2^32.
  size(): number {
    const first = this.u8();
    if (first < 0xfd) return first;
    if (first !== 0xfd) throw new Error("coin: size");
    const lo = this.u8();
    return lo | (this.u8() << 8);
  }
  // An optional signature is 64 bytes, all zero when absent.
  signature(): void {
    this.skip(64);
  }
}

function skipItem(r: Reader): void {
  switch (r.u8()) {
    case 1: // cosigned
      r.skip(33 * r.size());
      r.signature();
      break;
    case 2: // payment
      r.skip(33 * r.size());
      r.skip(32);
      r.signature();
      break;
    case 3: // round, hash locked, both versions
    case 4:
      r.skip(33);
      r.signature();
      r.skip(1 + 32);
      break;
    default:
      throw new Error("coin: step");
  }
  const outputs = r.u8();
  if (r.u8() >= outputs) throw new Error("coin: output");
  for (let i = 1; i < outputs; i++) {
    r.skip(8);
    r.skip(r.size());
  }
  r.skip(8);
}

// Where each step of the chain ends; the first entry is where the first one starts.
function steps(bytes: Uint8Array): number[] {
  if (bytes.length < ITEMS_AT || (bytes[0] | (bytes[1] << 8)) !== VERSION) throw new Error("coin: version");
  const r = new Reader(bytes, ITEMS_AT);
  const count = r.size();
  if (count > MAX_ITEMS) throw new Error("coin: steps");
  const ends = [r.at];
  for (let i = 0; i < count; i++) {
    skipItem(r);
    ends.push(r.at);
  }
  // The rest is who may spend it and the coin's own id (36).
  if (bytes.length - r.at < 34 + 36) throw new Error("coin: tail");
  return ends;
}

function secret(bytes: Uint8Array, from: number, to: number): string {
  const h = sha256.create().update(LABEL).update(bytes.subarray(ANCHOR_AT, ITEMS_AT)).update(bytes.subarray(from, to));
  return bytesToHex(h.digest());
}

// The payer's side: the secret of a coin they spent. null when it cannot be read.
export function spentCoinSecret(encodedHex: string): string | null {
  try {
    const bytes = hexToBytes(encodedHex);
    const ends = steps(bytes);
    return ends.length < 2 ? null : secret(bytes, ends[0], ends[ends.length - 1]);
  } catch {
    return null;
  }
}

// The recipient's side: what the secret of the coin that paid for this one can be, one entry for each number of steps
// a payment can add. Only one of them is anybody's secret; the others match nothing.
export function paidWithSecrets(encodedHex: string): string[] {
  try {
    const bytes = hexToBytes(encodedHex);
    const ends = steps(bytes);
    return OWN_STEPS.map((n) => ends.length - 1 - n)
      .filter((i) => i >= 1)
      .map((i) => secret(bytes, ends[0], ends[i]));
  } catch {
    return [];
  }
}
