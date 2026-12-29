// The envelope a payer leaves for the person they paid: "this payment is from @me". Inside, an ordinary NIP-17
// message to the recipient's chat key, so only they can read it and only the payer can have written it. Outside, no
// recipient: relays see a label made from the coin that was spent (wallet/coinSecret.ts), which only the two of them can
// work out, and a throwaway author. Not a chat message: it opens no conversation and is kept nowhere but as a name in
// the history.
//
// Who learns what: our server nothing. A relay two IP addresses and that one fetched what the other left. The Ark
// server, which knows the coins, could find the envelope but not read it.
import { extract, expand } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  giftWrap,
  isPublicKeyHex,
  KIND_GIFT_WRAP,
  KIND_PAYER_NOTE,
  makeRumor,
  publicKeyOf,
  unwrapGift,
  verifyEvent,
  type NostrEvent,
} from "./nostr";

// Relays that take and hand back a message for an unknown key without a login (measured 2026-12-27). None of them is
// one of CHAT_RELAYS: there this wallet is connected under its own chat key, and one relay seeing both would know who
// paid whom. Nor one of CHAT_INDEX_RELAYS, which get this wallet's own relay list, and the chat never logs in to one
// (chatWorkerImpl.ts, authenticate). All are in CHAT_EXTRA_RELAYS, so the worker's guard and its CSP already allow them.
export const PAYER_RELAYS: readonly string[] = ["wss://relay.satlantis.io", "wss://offchain.pub", "wss://relay.snort.social"];

const DAY_S = 24 * 60 * 60;
// How long relays are asked to keep one: the recipient may not open the app for weeks.
const KEPT_DAYS = 30;
// Every envelope is the same size, whatever the length of the name in it.
const CONTENT_CHARS = 1000;
const INFO = "spendrr/payer-note/v1/";

// What stands where the recipient would: a key made from the spent coin's secret and the recipient, so whoever once
// held that coin cannot look for it without guessing whom it went to. A real public key, as relays expect one.
export function payerLabel(coinSecret: string, recipientPubkey: string): string {
  if (!/^[0-9a-f]{64}$/.test(coinSecret) || !isPublicKeyHex(recipientPubkey)) throw new Error("payer note: bad input");
  const key = expand(sha256, extract(sha256, hexToBytes(coinSecret)), utf8ToBytes(INFO + recipientPubkey), 32);
  return publicKeyOf(key);
}

export function sealPayerNote(coinSecret: string, recipientPubkey: string, cert: string, mySecret: Uint8Array, nowMs = Date.now()): NostrEvent {
  if (cert.length > CONTENT_CHARS) throw new Error("payer note: too long");
  const label = payerLabel(coinSecret, recipientPubkey);
  const rumor = makeRumor(publicKeyOf(mySecret), KIND_PAYER_NOTE, cert.padEnd(CONTENT_CHARS), [["p", label]]);
  // To the day, so the date does not say when it was written.
  const expires = (Math.floor(nowMs / 1000 / DAY_S) + KEPT_DAYS) * DAY_S;
  return giftWrap(rumor, mySecret, recipientPubkey, KIND_GIFT_WRAP, { label, expires });
}

// Null for anything that is not a payer note under exactly this label: the label inside is under the payer's
// signature, so an envelope for one payment cannot be passed off as one for another.
export function openPayerNote(event: unknown, label: string, mySecret: Uint8Array): { from: string; cert: string } | null {
  if (!verifyEvent(event) || event.kind !== KIND_GIFT_WRAP) return null;
  if (event.tags.find((t) => t[0] === "p")?.[1] !== label || event.content.length > 20_000) return null;
  try {
    const rumor = unwrapGift(event, mySecret);
    if (rumor.kind !== KIND_PAYER_NOTE || rumor.tags.find((t) => t[0] === "p")?.[1] !== label) return null;
    return { from: rumor.pubkey, cert: rumor.content.trimEnd() };
  } catch {
    return null;
  }
}
