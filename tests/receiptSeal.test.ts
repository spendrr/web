// The envelope of a Lightning address receipt: sealed by the Worker, opened only by the wallet it is for.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { bip39Seed } from "../src/lib/backup/backupCrypto";
import { deriveChatKey } from "../src/lib/chat/chatKey";
import { deriveReceiptKeyFromSeed, receiptPublicKey } from "../src/lib/names/receiptKey";
import { openReceipt, sealReceipt } from "../src/lib/names/receiptSeal";
import { MAX_COMMENT_CHARS } from "../worker/lnurl";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const MAILBOX = "02" + "ab".repeat(32);
const secret = await deriveReceiptKeyFromSeed(await bip39Seed(PHRASE));
const key = receiptPublicKey(secret);
const size = (envelope: string) => atob(envelope).length;

describe("the receipt key", () => {
  // A changed derivation orphans every receipt already sealed.
  it("is pinned", () => {
    expect(key).toBe("3372fc9c16374d19dc7da8056b19fa861ee54da3c9c0933fa2669f20c5a84946");
  });

  it("is not the chat key and differs between wallets", async () => {
    expect(await deriveChatKey(PHRASE)).not.toEqual(secret);
    expect(await deriveReceiptKeyFromSeed(await bip39Seed(PHRASE.replace("about", "above")))).not.toEqual(secret);
  });
});

describe("sealing and opening", () => {
  it("any message a payer may send comes back as it was", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "binary", maxLength: MAX_COMMENT_CHARS }), fc.integer({ min: 1, max: 1e9 }), async (comment, sats) => {
        const note = { sats, at: 1_800_000_000_000, comment };
        expect(await openReceipt(secret, MAILBOX, "note", await sealReceipt(key, MAILBOX, "note", note))).toEqual(note);
      }),
      { numRuns: 60 },
    );
  });

  it("has one size whatever is inside, and never looks the same twice", async () => {
    const note = (comment: string | null, sats: number) => sealReceipt(key, MAILBOX, "note", { sats, at: 1_800_000_000_000, comment });
    const all = [await note(null, 1), await note("díky", 21_000_000), await note("ř".repeat(MAX_COMMENT_CHARS), 5), await note("👋".repeat(MAX_COMMENT_CHARS / 2), 5)];
    expect(new Set(all.map(size)).size).toBe(1);
    expect(await note("díky", 5)).not.toBe(await note("díky", 5));
    const paid = [await sealReceipt(key, MAILBOX, "paid", { at: 1 }), await sealReceipt(key, MAILBOX, "paid", { at: 1_800_000_000_000 })];
    expect(new Set(paid.map(size)).size).toBe(1);
  });

  it("opens for nobody else, for no other mailbox and not as the other part", async () => {
    const envelope = await sealReceipt(key, MAILBOX, "note", { comment: "díky" });
    const other = await deriveReceiptKeyFromSeed(await bip39Seed(PHRASE.replace("about", "above")));
    expect(await openReceipt(other, MAILBOX, "note", envelope)).toBeNull();
    expect(await openReceipt(secret, "03" + MAILBOX.slice(2), "note", envelope)).toBeNull();
    expect(await openReceipt(secret, MAILBOX, "paid", envelope)).toBeNull();
    expect(await openReceipt(secret, MAILBOX, "note", envelope)).toEqual({ comment: "díky" });
  });

  it("a changed, cut or made-up envelope opens to nothing, never to an exception", async () => {
    const envelope = await sealReceipt(key, MAILBOX, "note", { comment: "díky" });
    const bytes = Uint8Array.from(atob(envelope), (c) => c.charCodeAt(0));
    for (const at of [0, 1, 40, bytes.length - 1]) {
      const changed = bytes.slice();
      changed[at] ^= 1;
      expect(await openReceipt(secret, MAILBOX, "note", btoa(String.fromCharCode(...changed)))).toBeNull();
    }
    for (const junk of ["", "x", "not base64!", envelope.slice(0, 40), "AQ=="]) expect(await openReceipt(secret, MAILBOX, "note", junk)).toBeNull();
  });

  it("refuses a key that hides nothing", async () => {
    for (const bad of ["00".repeat(32), "01" + "00".repeat(31)]) await expect(sealReceipt(bad, MAILBOX, "note", {})).rejects.toThrow();
  });
});
