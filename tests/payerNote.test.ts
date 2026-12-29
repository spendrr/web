import { describe, expect, it } from "vitest";
import { CHAT_EXTRA_RELAYS, CHAT_INDEX_RELAYS, CHAT_RELAYS } from "../src/lib/chat/relays";
import { conversationKey, KIND_CHAT, KIND_GIFT_WRAP, giftWrap, makeRumor, nip44Decrypt, publicKeyOf, unwrapGift, verifyEvent } from "../src/lib/chat/nostr";
import { openPayerNote, payerLabel, PAYER_RELAYS, sealPayerNote } from "../src/lib/chat/payerNote";

const key = (n: number) => new Uint8Array(32).fill(n);
const [alice, bob, eve] = [key(1), key(2), key(3)];
const [A, B] = [publicKeyOf(alice), publicKeyOf(bob)];
const COIN = "5a".repeat(32);
const CERT = JSON.stringify({ name: "alice", sig: "00" });

describe("payer envelope", () => {
  it("reaches the person paid, signed by the payer", () => {
    const e = sealPayerNote(COIN, B, CERT, alice);
    expect(verifyEvent(e)).toBe(true);
    expect(openPayerNote(e, payerLabel(COIN, B), bob)).toEqual({ from: A, cert: CERT });
  });

  it("shows a relay neither side, nor a name, an amount or a time", () => {
    const e = sealPayerNote(COIN, B, CERT, alice);
    const seen = JSON.stringify(e);
    for (const secret of [A, B, COIN, "alice"]) expect(seen).not.toContain(secret);
    expect(e.kind).toBe(KIND_GIFT_WRAP);
    expect(e.tags.map((t) => t[0]).sort()).toEqual(["expiration", "p"]);
    expect(Number(e.tags.find((t) => t[0] === "expiration")![1]) % 86400).toBe(0);
  });

  it("is the same size whatever the name", () => {
    const size = (cert: string) => sealPayerNote(COIN, B, cert, alice).content.length;
    expect(size("x")).toBe(size("y".repeat(1000)));
    expect(() => size("y".repeat(1001))).toThrow();
  });

  it("has another label for another coin or another recipient", () => {
    expect(payerLabel(COIN, B)).toBe(payerLabel(COIN, B));
    expect(new Set([payerLabel(COIN, B), payerLabel(COIN, A), payerLabel("5b".repeat(32), B)]).size).toBe(3);
    expect(() => payerLabel("short", B)).toThrow();
  });

  it("cannot be read by whoever else knows the coin", () => {
    const e = sealPayerNote(COIN, B, CERT, alice);
    expect(openPayerNote(e, payerLabel(COIN, B), eve)).toBeNull();
    // Not even the label's own key opens it: it is only an address.
    expect(() => nip44Decrypt(e.content, conversationKey(eve, e.pubkey))).toThrow();
  });

  it("does not stand for another payment", () => {
    const other = payerLabel("5b".repeat(32), B);
    const e = sealPayerNote(COIN, B, CERT, alice);
    expect(openPayerNote(e, other, bob)).toBeNull();
    // Bob's own copy of what Alice wrote, wrapped again under another payment's label.
    const inner = unwrapGift(e, bob);
    // Under Eve's seal it is not from Alice at all; under Alice's own, only the label inside gives it away.
    for (const seal of [eve, alice]) {
      const moved = giftWrap(inner, seal, B, KIND_GIFT_WRAP, { label: other });
      expect(openPayerNote(moved, other, bob)).toBeNull();
    }
    expect(openPayerNote(giftWrap(inner, alice, B, KIND_GIFT_WRAP, { label: payerLabel(COIN, B) }), payerLabel(COIN, B), bob)?.from).toBe(A);
  });

  it("is not a chat message, and a chat message is not one", () => {
    const label = payerLabel(COIN, B);
    const chat = giftWrap(makeRumor(A, KIND_CHAT, CERT, [["p", label]]), alice, B, KIND_GIFT_WRAP, { label });
    expect(openPayerNote(chat, label, bob)).toBeNull();
    expect(openPayerNote({ ...sealPayerNote(COIN, B, CERT, alice), sig: "00".repeat(64) }, label, bob)).toBeNull();
    expect(openPayerNote(null, label, bob)).toBeNull();
  });

  it("goes over relays the chat worker may reach, none of which knows this wallet's chat key", () => {
    for (const r of PAYER_RELAYS) {
      expect(CHAT_EXTRA_RELAYS).toContain(r);
      expect(CHAT_RELAYS).not.toContain(r);
    }
    expect(PAYER_RELAYS.length).toBeGreaterThan(1);
    expect(PAYER_RELAYS.filter((r) => CHAT_INDEX_RELAYS.includes(r))).toEqual([]);
  });

  it("leaves an ordinary message as it was", () => {
    const e = giftWrap(makeRumor(A, KIND_CHAT, "hi", [["p", B]]), alice, B);
    expect(e.tags).toEqual([["p", B]]);
  });
});
