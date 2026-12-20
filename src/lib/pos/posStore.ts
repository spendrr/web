// What the till page keeps over a reload (a tablet drops the tab, somebody pulls to refresh): the receipt, the sale
// behind a shown invoice, and the invoice itself, so a payment made meanwhile still shows. Only the till page: inside
// the wallet a reload locks it, and the till stays in memory there. "Paid" is never stored, only asked again.
import type { FiatCurrency } from "../currency";
import type { PosDraft } from "./posSale";

export interface StoredSale {
  paymentHash: string;
  total: number;
  currency: FiatCurrency;
  sats: number;
  summary: string;
  tip: number;
}

export interface StoredInvoice {
  invoice: string;
  paymentHash: string;
  amountSats: number;
  verify: string | null;
  // When the till page stops showing it (ms).
  expiresAt: number;
}

const RECEIPT_KEY = "spendrr-pos-receipt";
const INVOICE_KEY = "spendrr-pos-invoice";
// Older than a working day is not a customer still standing at the counter.
export const STORED_MAX_AGE_MS = 12 * 60 * 60_000;

function read(key: string, now: number, storage: Storage): Record<string, unknown> | null {
  try {
    const v = JSON.parse(storage.getItem(key) ?? "null") as { at?: unknown } | null;
    if (!v || typeof v.at !== "number" || now - v.at > STORED_MAX_AGE_MS) return null;
    return v as Record<string, unknown>;
  } catch {
    return null;
  }
}

function write(key: string, value: object | null, now: number, storage: Storage): void {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ ...value, at: now }));
  } catch {
    // Storage full or blocked: the till still works, it just forgets on reload.
  }
}

const isDraft = (d: unknown): d is PosDraft => {
  const v = d as PosDraft | null;
  return !!v && typeof v.entry === "string" && Array.isArray(v.custom) && typeof v.cart === "object" && v.cart !== null;
};

const isSale = (s: unknown): s is StoredSale => {
  const v = s as StoredSale | null;
  return !!v && typeof v.paymentHash === "string" && Number.isFinite(v.total) && Number.isFinite(v.sats) && Number.isFinite(v.tip) && typeof v.summary === "string" && ["czk", "eur", "usd"].includes(v.currency);
};

export function loadReceipt(now = Date.now(), storage: Storage = localStorage): { draft: PosDraft; sale: StoredSale | null } | null {
  const v = read(RECEIPT_KEY, now, storage);
  if (!v || !isDraft(v.draft)) return null;
  return { draft: v.draft, sale: isSale(v.sale) ? v.sale : null };
}

export function saveReceipt(draft: PosDraft, sale: StoredSale | null, now = Date.now(), storage: Storage = localStorage): void {
  write(RECEIPT_KEY, { draft, sale }, now, storage);
}

export function loadInvoice(origin: string, now = Date.now(), storage: Storage = localStorage): StoredInvoice | null {
  const v = read(INVOICE_KEY, now, storage) as (StoredInvoice & Record<string, unknown>) | null;
  if (!v || typeof v.invoice !== "string" || typeof v.paymentHash !== "string" || !Number.isFinite(v.amountSats) || !Number.isFinite(v.expiresAt)) return null;
  // The verify URL is followed by polling, so only our own (as readTipResponse does).
  const verify = typeof v.verify === "string" && v.verify.startsWith(`${origin}/api/lnurlp/verify/`) ? v.verify : null;
  return { invoice: v.invoice, paymentHash: v.paymentHash, amountSats: v.amountSats, verify, expiresAt: v.expiresAt };
}

export function saveInvoice(invoice: StoredInvoice | null, now = Date.now(), storage: Storage = localStorage): void {
  write(INVOICE_KEY, invoice, now, storage);
}

export function forgetTill(storage: Storage = localStorage): void {
  write(RECEIPT_KEY, null, 0, storage);
  write(INVOICE_KEY, null, 0, storage);
}
