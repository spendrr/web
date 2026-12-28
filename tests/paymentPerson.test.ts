import { beforeEach, describe, expect, it } from "vitest";
import type { Contact } from "../src/lib/chat/chatClient";
import { isOutgoing, paymentPerson } from "../src/lib/names/paymentPerson";
import { logNamedPayment, pinName } from "../src/lib/names/namePins";

const HAL = "ark1halhalhal";
const OTHER = "ark1otherother";
const PK = "b".repeat(64);

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as Storage;
}

const hal: Contact = { pubkey: PK, name: "hal", address: HAL, accepted: true };
const move = (sats: number, to: string[] = [], status = "successful") => ({
  effectiveBalanceSats: status === "failed" ? 0 : sats,
  intendedBalanceSats: sats,
  sentToAddresses: to,
  createdAt: new Date().toISOString(),
  status,
});

describe("paymentPerson", () => {
  let store: Storage;
  beforeEach(() => {
    store = memory();
    pinName("hal", HAL, store);
  });

  it("names whom the money went to, with the avatar of that address", () => {
    expect(paymentPerson(move(-500, [HAL]), undefined, {}, store)).toEqual({
      title: "@hal",
      handle: "hal",
      seed: HAL,
      peer: undefined,
      payTo: "@hal",
    });
  });

  it("opens their conversation only for the contact at that very address", () => {
    expect(paymentPerson(move(-500, [HAL]), undefined, { [PK]: hal }, store)?.peer).toBe(PK);
    // The name has moved to somebody else since: the payment is not theirs.
    expect(paymentPerson(move(-500, [HAL]), undefined, { [PK]: { ...hal, address: OTHER } }, store)?.peer).toBeUndefined();
    expect(paymentPerson(move(-500, [HAL]), undefined, { [PK]: { ...hal, blocked: true } }, store)?.peer).toBeUndefined();
  });

  it("draws no avatar for money that went out to an address the record does not give", () => {
    const p = paymentPerson(move(-500), { peer: PK, name: "hal" }, { [PK]: hal }, store);
    expect(p?.title).toBe("@hal");
    expect(p?.seed).toBeUndefined();
  });

  it("knows a sender only from their note", () => {
    expect(paymentPerson(move(500), undefined, { [PK]: hal }, store)).toBeNull();
    expect(paymentPerson(move(500), { peer: PK, name: "hal" }, { [PK]: hal }, store)).toMatchObject({ title: "@hal", seed: HAL, peer: PK });
  });

  it("uses the user's own name for them, and keeps the registered one beside it", () => {
    const named = { [PK]: { ...hal, nickname: "Honza" } };
    expect(paymentPerson(move(-500, [HAL]), undefined, named, store)).toMatchObject({ title: "Honza", handle: "hal" });
    expect(paymentPerson(move(500), { peer: PK, name: "hal" }, named, store)).toMatchObject({ title: "Honza", handle: "hal" });
  });

  it("offers to pay again only a name this wallet has paid, where a moved name still warns", () => {
    // They paid us: @hal may be somebody else's by now, and nothing here has paid it, so nothing would warn.
    expect(paymentPerson(move(500), { peer: PK, name: "hal" }, { [PK]: hal }, store)?.payTo).toBeUndefined();
    // Known from the chat alone, never paid by its name.
    expect(paymentPerson(move(-500, [OTHER]), { peer: PK, name: "eva" }, { [PK]: { ...hal, name: "eva", address: OTHER } }, store)).toMatchObject({
      title: "@eva",
      payTo: undefined,
    });
  });

  it("offers no repeat when only the amount and the time say who it was", () => {
    // The record names no destination, and @hal has been paid at another address since.
    logNamedPayment("hal", 500, Date.now(), store);
    pinName("hal", OTHER, store);
    expect(paymentPerson(move(-500, ["opaque"]), undefined, {}, store)).toMatchObject({ title: "@hal", payTo: undefined });
  });

  it("with two names at one address, opens the conversation of the one that was paid", () => {
    const ALICE = "a".repeat(64);
    const both = { [ALICE]: { ...hal, pubkey: ALICE, name: "alice", nickname: "Alice" }, [PK]: hal };
    expect(paymentPerson(move(-500, [HAL]), undefined, both, store)).toMatchObject({ title: "@hal", peer: PK });
    // Neither is the paid one: the name stays, the conversation is nobody's.
    const others = { [ALICE]: both[ALICE], [PK]: { ...hal, name: "eva" } };
    expect(paymentPerson(move(-500, [HAL]), undefined, others, store)).toMatchObject({ title: "@hal", peer: undefined });
  });

  it("never shows a name the other side can write", () => {
    const stranger = { [PK]: { pubkey: PK, accepted: true, profileName: "hal@spendrr.app" } };
    expect(paymentPerson(move(500), { peer: PK }, stranger, store)).toBeNull();
    expect(paymentPerson(move(-500, [OTHER]), { peer: PK }, stranger, store)).toBeNull();
    // The user's own word for them is fine.
    expect(paymentPerson(move(500), { peer: PK }, { [PK]: { ...stranger[PK], nickname: "Honza" } }, store)).toMatchObject({
      title: "Honza",
      seed: `nostr:${PK}`,
    });
  });

  it("has nobody for a plain payment", () => {
    expect(paymentPerson(move(-500, [OTHER]), undefined, { [PK]: hal }, store)).toBeNull();
  });
});

describe("isOutgoing", () => {
  it("takes a failed payment's direction from what was attempted", () => {
    expect(isOutgoing(move(-500, [], "failed"))).toBe(true);
    expect(isOutgoing(move(500, [], "failed"))).toBe(false);
    expect(isOutgoing(move(-500))).toBe(true);
  });
});
