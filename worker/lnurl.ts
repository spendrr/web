// Pure LNURL-pay (LUD-06/16/12/21) logic for `name@spendrr.app`. No network,
// no Durable Object, no fetch — everything here is a plain function over its
// arguments so it can be unit-tested the same way NameRegistryCore is.
//
// Background: docs/ln-address-plan.md. The one real compatibility risk (a
// wallet that insists on `description_hash`) is out of scope for this file —
// it's a property of the invoice barkd returns, not of the request/response
// shapes here.

import type { LnPayer } from "../src/lib/names/receiptSeal";
import { payName } from "../src/tip/path";

// Beta limits (docs/ln-address-plan.md section 4.2). Msat because that's what
// LNURL callbacks speak; this app only ever deals in whole sats, enforced by
// requiring the amount to be a multiple of 1000 msat.
export const MIN_SENDABLE_MSAT = 100_000; // 100 sats
export const MAX_SENDABLE_MSAT = 7_000_000_000; // 7,000,000 sats, the Ark server's Lightning receive limit
export const MAX_COMMENT_CHARS = 140; // LUD-12
// LUD-18: the longest `payerdata` read at all, and what is kept of it.
export const MAX_PAYERDATA_CHARS = 2000;
export const MAX_PAYER_NAME_CHARS = 30;
export const MAX_PAYER_ID_CHARS = 100;

// Per-name and account-wide caps on simultaneously open (unsettled) invoices —
// each one is a live hold invoice on the Ark server plus a service-key index,
// so this is a cost/abuse bound, not a UX one.
//
// An "open" slot is an invoice issued within the last OPEN_SLOT_MS and not yet
// paid. It is deliberately shorter-lived than the invoice itself (the Ark
// server's hold invoice lasts far longer, 48h by captaind's default): the
// callback is public and free, so a slot that lived as long as the invoice
// would let anyone park 20 requests on a name and switch its Lightning address
// off for that whole time. Tracking the payment (LnLedger's p: index) keeps
// going until the invoice's own expiry regardless.
// Up to MAX_OPEN_PER_NAME anyone may open one. Past it, only a source holding no open invoice on the name gets one, up
// to MAX_OPEN_PER_NAME_HARD: a handful of networks filling the name must not turn away the next payer.
export const MAX_OPEN_PER_NAME = 20;
export const MAX_OPEN_PER_NAME_HARD = 100;
export const MAX_OPEN_GLOBAL = 2000;
export const OPEN_SLOT_MS = 10 * 60 * 1000;
// Per payer network (IPv4 address / IPv6 /64, bumpRateLimitKey) and name, so
// one source can't take a name's whole budget on its own. Not 1: a custodial
// wallet's users all arrive from its servers' few addresses.
export const MAX_OPEN_PER_SOURCE_PER_NAME = 10;
// Per payer network over all names (guardPrefix), so one source cannot fill MAX_OPEN_GLOBAL by walking names.
export const MAX_OPEN_PER_SOURCE = 50;

export interface PayRequest {
  tag: "payRequest";
  callback: string;
  minSendable: number;
  maxSendable: number;
  metadata: string;
  commentAllowed: number;
  payerData?: { name: { mandatory: false }; identifier: { mandatory: false } };
}

// The metadata array LUD-06 requires, serialized once so both the payRequest
// response and the invoice memo (same text) come from one place. Kept short
// and plain — it becomes the BOLT11 description, visible in every wallet's
// payment confirmation screen.
// What a payer's wallet shows for the payment, in every language: no word of
// one, just the app and the name (the payer's language is not known to the
// Worker when the invoice is made).
export function lnAddressText(name: string): string {
  return `\u26A1 Spendrr: @${name}`;
}

export function lnAddressMetadata(name: string, origin: string): [string, string][] {
  return [
    ["text/plain", lnAddressText(name)],
    ["text/identifier", `${name}${lnAddressDomain(origin)}`],
  ];
}

// The domain part of the LN address, "@spendrr.app" — derived from the
// request's own origin rather than hardcoded, so this keeps working under a
// preview/staging origin too.
function lnAddressDomain(origin: string): string {
  return `@${new URL(origin).hostname}`;
}

export function lnAddressMetadataString(name: string, origin: string): string {
  return JSON.stringify(lnAddressMetadata(name, origin));
}

export function buildPayRequest(name: string, origin: string, askPayer = false): PayRequest {
  return {
    tag: "payRequest",
    callback: `${origin}/api/lnurlp/${name}/cb`,
    minSendable: MIN_SENDABLE_MSAT,
    maxSendable: MAX_SENDABLE_MSAT,
    metadata: lnAddressMetadataString(name, origin),
    commentAllowed: MAX_COMMENT_CHARS,
    ...(askPayer ? { payerData: { name: { mandatory: false }, identifier: { mandatory: false } } } : {}),
  };
}

export type AmountProblem = "missing" | "not-a-number" | "not-whole-sats" | "too-small" | "too-large";

// LUD-06 callback amount: a decimal string of millisatoshis. Must resolve to
// a whole number of sats (this app, like the invoice it requests, only ever
// deals in sats) and sit within the beta bounds.
export function parseCallbackAmountMsat(raw: string | null): { ok: true; sats: number } | { ok: false; problem: AmountProblem } {
  if (raw === null || raw === "") return { ok: false, problem: "missing" };
  if (!/^[0-9]+$/.test(raw)) return { ok: false, problem: "not-a-number" };
  const msat = Number(raw);
  if (!Number.isSafeInteger(msat)) return { ok: false, problem: "not-a-number" };
  if (msat % 1000 !== 0) return { ok: false, problem: "not-whole-sats" };
  if (msat < MIN_SENDABLE_MSAT) return { ok: false, problem: "too-small" };
  if (msat > MAX_SENDABLE_MSAT) return { ok: false, problem: "too-large" };
  return { ok: true, sats: msat / 1000 };
}

// LUD-12: `comment` is optional and, if present, must fit commentAllowed. An
// over-length comment is a hard error (this app has no truncate-silently
// policy elsewhere), a missing one is just no comment.
export function parseCallbackComment(raw: string | null): { ok: true; comment: string | null } | { ok: false } {
  if (raw === null || raw === "") return { ok: true, comment: null };
  if (raw.length > MAX_COMMENT_CHARS) return { ok: false };
  // Control characters take six bytes each in JSON and could push the sealed note over its fixed size (receiptSeal.ts).
  return { ok: true, comment: raw.replace(/[^\P{Cc}\n\r\t]/gu, " ") };
}

// Whose payers are asked for their name: the LN_PAYER_NAMES var, a comma-separated list
// of names, "*" for everyone, empty for nobody; "donate" stands for whoever that page
// pays (src/tip/path.ts). A switch because it changes what every
// payer's wallet does: LUD-18 wanted the payer data hashed into the invoice until August
// 2023 (lnurl/luds 770b8b0a took it out), our invoices carry no hash, and a wallet that
// still checks for one would refuse them.
export function asksPayer(name: string, setting: string | undefined): boolean {
  const names = (setting ?? "").split(",").map((n) => n.trim().toLowerCase()).filter(Boolean).map(payName);
  return names.includes("*") || names.includes(name.toLowerCase());
}

// LUD-18: only the two fields the payRequest asks for are read; an email or a
// key sent anyway is dropped here and stored nowhere. A stranger's text shown
// next to a payment: one short line, nothing invisible or reordering, and nothing
// that looks like a name this app vouches for (an @name, an address of its own).
export function parsePayerData(raw: string | null): LnPayer | null {
  if (raw === null || raw === "" || raw.length > MAX_PAYERDATA_CHARS) return null;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const { name, identifier } = body as Record<string, unknown>;
  // This app sends no name of its own, so nobody can come from here.
  const address = (v: string): string | undefined => {
    const id = v.trim().toLowerCase();
    return id.length <= MAX_PAYER_ID_CHARS && PAYER_ID_RE.test(id) && !OWN_DOMAIN_RE.test(id) ? id : undefined;
  };
  const payer: LnPayer = {};
  const id = typeof identifier === "string" ? address(identifier) : undefined;
  if (typeof name === "string") {
    // Some wallets put their address in the name.
    if (PAYER_ID_RE.test(name.trim().toLowerCase())) {
      const own = id ?? address(name);
      return own === undefined ? null : { identifier: own };
    }
    // Line breaks and other controls become a space. The rest of C (direction
    // overrides, joiners, private and unassigned characters) and what is ignorable
    // or blank by definition (Hangul fillers, the empty Braille cell) just goes, on
    // purpose with the joiner and the variation selector of emoji: a family falls
    // apart into its members, and nothing invisible is left to hide anything in.
    // Marks stacked on one letter would run over the lines around it.
    const clean = name
      .normalize("NFC")
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
      .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800@\uFE6B\uFF20]+/gu, "")
      .replace(/(\p{M}{2})\p{M}+/gu, "$1")
      .replace(/\s+/g, " ")
      .trim();
    const chars = [...clean];
    const short = chars.length > MAX_PAYER_NAME_CHARS ? `${chars.slice(0, MAX_PAYER_NAME_CHARS - 1).join("").trimEnd()}\u2026` : clean;
    if (/[\p{L}\p{N}\p{S}]/u.test(short)) payer.name = short;
  }
  if (id !== undefined) payer.identifier = id;
  return payer.name !== undefined || payer.identifier !== undefined ? payer : null;
}

// user@domain as LUD-16 writes it, ASCII only: a domain in another script comes
// as xn-- and is shown that way, so it cannot pass for the one it imitates.
const PAYER_ID_RE = /^[a-z0-9._+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

const OWN_DOMAIN_RE = /[@.]spendrr\.app$/;

// Every LNURL error is HTTP 200 with this body — wallets that implement the
// spec correctly read `status` before the HTTP status, and several real
// implementations treat a non-200 as "unreachable" rather than "declined".
export function lnurlError(reason: string): { status: "ERROR"; reason: string } {
  return { status: "ERROR", reason };
}

export function lnurlErrorResponse(reason: string): Response {
  return new Response(JSON.stringify(lnurlError(reason)), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

export function lnurlJsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

// LUD-21 verify shape. `preimage` is null until settled — never sent for a
// still-pending or expired invoice.
export interface VerifyResponse {
  status: "OK" | "ERROR";
  settled: boolean;
  preimage: string | null;
  pr: string;
}

export function buildVerifyResponse(input: { settled: boolean; preimage: string | null; pr: string }): VerifyResponse {
  return { status: "OK", settled: input.settled, preimage: input.preimage, pr: input.pr };
}

// A payment_hash as barkd/the Ark server hand it back: 64 lowercase hex chars.
export const PAYMENT_HASH_PATTERN = /^[0-9a-f]{64}$/;

export function isPlausiblePaymentHash(hash: string): boolean {
  return PAYMENT_HASH_PATTERN.test(hash);
}

// How a non-2xx answer from BARKD_URL reads, for health purposes. The request
// passes Cloudflare's edge, the tunnel, Access, Caddy and barkd, and only
// some of those failures mean "the node is down":
//   - "unreachable": Cloudflare's own origin/tunnel errors (502-504, 52x,
//     530) — nothing behind the tunnel answered.
//   - "denied": Cloudflare Access (a redirect to its login page, or 401/403)
//     or barkd refusing the bearer. The node may be up, but this Worker can't
//     use it, which for payers is the same as down; also what a rotated or
//     mistyped secret looks like.
//   - "http-error": anything else, i.e. barkd or Caddy answering with an
//     error for this one request. The node is up.
export type BarkdFailure = "unreachable" | "denied" | "http-error";

export function classifyBarkdStatus(status: number): BarkdFailure {
  if (status >= 300 && status < 400) return "denied";
  if (status === 401 || status === 403) return "denied";
  if (status === 502 || status === 503 || status === 504) return "unreachable";
  if (status >= 520 && status <= 530) return "unreachable";
  return "http-error";
}
