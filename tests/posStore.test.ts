import { describe, expect, it } from "vitest";
import { ownerChanged } from "../src/lib/pos/posOwner";
import { forgetTill, loadInvoice, loadReceipt, saveInvoice, saveReceipt, STORED_MAX_AGE_MS } from "../src/lib/pos/posStore";

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  } as Storage;
}

const origin = "https://pos.spendrr.app";
const draft = { cart: { a: 2 }, custom: [], entry: "5" };
const sale = { paymentHash: "h", total: 10, currency: "eur" as const, sats: 500, summary: "Coffee", tip: 0 };
const invoice = { invoice: "lnbc1", paymentHash: "h", amountSats: 500, verify: `${origin}/api/lnurlp/verify/ab`, expiresAt: 5000 };

describe("posStore", () => {
  it("brings the receipt and the invoice back", () => {
    const s = memory();
    saveReceipt(draft, sale, 1000, s);
    saveInvoice(invoice, 1000, s);
    expect(loadReceipt(2000, s)).toEqual({ draft, sale });
    expect(loadInvoice(origin, 2000, s)).toEqual(invoice);
  });

  it("drops what is old, broken or forgotten", () => {
    const s = memory();
    saveReceipt(draft, sale, 1000, s);
    saveInvoice(invoice, 1000, s);
    expect(loadReceipt(1001 + STORED_MAX_AGE_MS, s)).toBeNull();
    expect(loadInvoice(origin, 1001 + STORED_MAX_AGE_MS, s)).toBeNull();
    forgetTill(s);
    expect(loadReceipt(2000, s)).toBeNull();
    s.setItem("spendrr-pos-receipt", "{");
    expect(loadReceipt(2000, s)).toBeNull();
  });

  it("never follows a verify URL of another origin", () => {
    const s = memory();
    saveInvoice({ ...invoice, verify: "https://evil.example/api/lnurlp/verify/ab" }, 1000, s);
    expect(loadInvoice(origin, 2000, s)?.verify).toBeNull();
  });
});

describe("ownerChanged", () => {
  const found = { kind: "found" as const, name: "anna", address: "ark1a", lnAddress: true };
  it("is false for the same address and for no answer", () => {
    expect(ownerChanged(found, "ark1a")).toBe(false);
    expect(ownerChanged({ kind: "error" }, "ark1a")).toBe(false);
  });
  it("is true for another address, a released name or a switched off Lightning address", () => {
    expect(ownerChanged({ ...found, address: "ark1b" }, "ark1a")).toBe(true);
    expect(ownerChanged({ kind: "absent", status: "free" }, "ark1a")).toBe(true);
    expect(ownerChanged({ ...found, lnAddress: false }, "ark1a")).toBe(true);
  });
});
