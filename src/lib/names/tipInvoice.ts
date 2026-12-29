// The browser side of tipping a Lightning address: the same two same-origin
// calls any LNURL wallet makes (callback, then LUD-21 verify), driven from the
// public profile page so a visitor without a Lightning wallet at hand can still
// get an invoice for a chosen amount. Nothing here spends anything.
//
// Watching for the payment reads the invoice's paid marker on the CDN
// (worker/lnPaid.ts), which costs no Worker request; verify is only the slow
// fallback.
import { PUBLIC_DATA_ORIGIN } from "../publicData";

export const TIP_MIN_SATS = 100; // mirrors MIN_SENDABLE_MSAT in worker/lnurl.ts
export const TIP_MAX_SATS = 7_000_000; // mirrors MAX_SENDABLE_MSAT

export type TipInvoice = { pr: string; verify: string | null };
export type TipResult = { ok: true; invoice: TipInvoice } | { ok: false; reason: string | null };

/** A whole number of sats within what the callback accepts, else null. */
export function parseTipAmount(raw: string): number | null {
  const digits = raw.replace(/[\s ]/g, "");
  if (!/^[0-9]{1,7}$/.test(digits)) return null;
  const sats = Number(digits);
  return sats >= TIP_MIN_SATS && sats <= TIP_MAX_SATS ? sats : null;
}

/** Sats for a typed fiat amount ("5", "2,50") at a BTC price, or null when it is not a plain amount or lands outside the bounds. */
export function satsForFiat(raw: string, btcRate: number): number | null {
  const text = raw.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!/^[0-9]{1,6}(\.[0-9]{1,2})?$/.test(text) || !(btcRate > 0)) return null;
  const sats = Math.round((Number(text) / btcRate) * 100_000_000);
  return sats >= TIP_MIN_SATS && sats <= TIP_MAX_SATS ? sats : null;
}

// The Worker words its LNURL errors in English (any wallet may show them). Our own pages show them in the UI
// language: these are the Czech i18n keys of the reasons the Worker sends. Anything else is not shown.
const REASON_KEYS: Record<string, string> = {
  "Too many requests.": "Příliš mnoho požadavků.",
  "This Lightning address is unavailable.": "Tato Lightning adresa není dostupná.",
  "Invalid amount.": "Neplatná částka.",
  "The comment is too long.": "Komentář je příliš dlouhý.",
  "Temporarily unavailable.": "Dočasně nedostupné.",
  "Too many open invoices.": "Příliš mnoho otevřených faktur.",
  "Invalid name.": "Neplatné jméno.",
  "Invalid identifier.": "Neplatný identifikátor.",
  "Invoice not found.": "Faktura nenalezena.",
};

// The callback answers 200 with either {pr, verify} or {status:"ERROR", reason}.
// `reason` is returned as a Czech i18n key when it is one of the Worker's own; anything else is null.
export function readTipResponse(json: unknown, origin: string): TipResult {
  if (typeof json !== "object" || json === null) return { ok: false, reason: null };
  const body = json as Record<string, unknown>;
  if (body.status === "ERROR") {
    return { ok: false, reason: typeof body.reason === "string" ? (REASON_KEYS[body.reason] ?? null) : null };
  }
  const pr = body.pr;
  if (typeof pr !== "string" || !/^ln(bc|tb|bcrt)[0-9a-z]+$/i.test(pr)) return { ok: false, reason: null };
  // The verify URL is followed by polling, so only our own origin is accepted.
  let verify: string | null = null;
  if (typeof body.verify === "string") {
    try {
      const u = new URL(body.verify);
      if (u.origin === origin && u.pathname.startsWith("/api/lnurlp/verify/")) verify = u.toString();
    } catch {
      verify = null;
    }
  }
  return { ok: true, invoice: { pr, verify } };
}

// comment: the payer's message (LUD-12), at most MAX_COMMENT_CHARS in worker/lnurl.ts.
export async function requestTipInvoice(
  name: string,
  sats: number,
  signal?: AbortSignal,
  comment?: string,
): Promise<TipResult> {
  try {
    const params = new URLSearchParams({ amount: String(sats * 1000) });
    if (comment) params.set("comment", comment);
    const res = await fetch(`/api/lnurlp/${encodeURIComponent(name)}/cb?${params}`, { signal });
    return readTipResponse(await res.json(), window.location.origin);
  } catch {
    return { ok: false, reason: null };
  }
}

/** true = settled, false = not yet or unknown (a failed poll is just "not yet"). */
export async function tipSettled(verify: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(verify, { signal });
    const json = (await res.json()) as { settled?: unknown };
    return json.settled === true;
  } catch {
    return false;
  }
}

// The payment hash at the end of our own verify URL (readTipResponse accepts no other).
export function paidMarkerUrl(verify: string): string | null {
  const m = /\/api\/lnurlp\/verify\/([0-9a-f]{64})$/.exec(verify);
  return m ? `${PUBLIC_DATA_ORIGIN}/paid/${m[1]}` : null;
}

export type PaidMarker = "paid" | "unpaid" | "unreadable";

/**
 * "paid" once the invoice's paid marker exists, "unpaid" on a 404, and
 * "unreadable" for anything else (a CORS or network failure, another status):
 * the page then cannot see the marker at all and must lean on verify.
 */
export async function tipPaidMarker(verify: string, signal?: AbortSignal): Promise<PaidMarker> {
  const url = paidMarkerUrl(verify);
  if (!url) return "unreadable";
  try {
    // no-store: a remembered 404 would hide the marker once it appears.
    const res = await fetch(url, { signal, cache: "no-store" });
    if (res.ok) return "paid";
    return res.status === 404 ? "unpaid" : "unreadable";
  } catch {
    return "unreadable";
  }
}

// Verify is a Worker request. While the marker reads fine it is only the slow
// fallback for a failed marker write; while the marker cannot be read it is the
// page's only signal, at the pace the page polled before markers existed.
export const VERIFY_FALLBACK_MS = 60_000;
export const VERIFY_UNREADABLE_MS = 3000;

export function shouldAskVerify(marker: PaidMarker, nowMs: number, lastVerifyMs: number): boolean {
  if (marker === "paid") return false;
  const gap = marker === "unreadable" ? VERIFY_UNREADABLE_MS : VERIFY_FALLBACK_MS;
  return nowMs - lastVerifyMs >= gap;
}
