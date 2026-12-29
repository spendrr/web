// "Paid" markers for Lightning address invoices: a tiny public file per settled
// invoice, data.spendrr.app/paid/<payment hash>, so the tip page can watch for
// its payment on the CDN instead of polling /api/lnurlp/verify (one Worker
// request plus, mostly, one Durable Object request per poll).
//
// A marker is written wherever an invoice is seen settling: the verify fast
// path, the minute cron sweep, and the node's poke (POST /api/lnurlp/hook,
// scripts/ln-watch/), which tells the Worker within seconds which invoices just
// got a finished receive. The poke only names hashes; the Worker checks each one
// against the node itself before settling, so a forged or replayed poke costs
// a lookup, never a false "paid".
//
// The marker says nothing but that the invoice is settled: no amount, no name,
// no preimage. The hash is 256 bits and only the payer and the recipient have
// it. LUD-21 verify stays for every other wallet.
import { errText } from "./log";
import { hookSignature, sameText } from "./pushRelay";

export const PAID_MARKER_PREFIX = "paid/";
// Settled is final, so the file never changes. A day of edge caching is plenty
// for a page that stops asking once it sees it; the bucket's lifecycle rule
// removes markers after a few days (docs/ln-paid-marker.md).
const PAID_MARKER_CACHE_CONTROL = "public, max-age=86400, immutable";
const HASH_64 = /^[0-9a-f]{64}$/;

export const LN_HOOK_MAX_SKEW_S = 60;
// Each hash costs up to four subrequests (ledger status, node history, ledger
// settle, bucket write) against the Worker's 50 per invocation.
export const LN_HOOK_MAX_HASHES = 10;
export const LN_HOOK_MAX_BODY_BYTES = 2048;

type PublicBucket = { put(key: string, value: string, options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown> };

export function paidMarkerKey(hash: string): string | null {
  return HASH_64.test(hash) ? PAID_MARKER_PREFIX + hash : null;
}

// Best-effort: a failed write leaves the page on its verify fallback.
export async function publishPaidMarker(bucket: PublicBucket | undefined, hash: string): Promise<void> {
  const key = paidMarkerKey(hash);
  if (!bucket || !key) return;
  try {
    await bucket.put(key, JSON.stringify({ settled: true }), {
      httpMetadata: { contentType: "application/json", cacheControl: PAID_MARKER_CACHE_CONTROL },
    });
  } catch (e) {
    console.error("paid marker write failed", errText(e));
  }
}

// A genuine poke's payment hashes (deduplicated), or null. Body {hashes: [...]},
// signed over "<unix seconds>.<body>" with LN_WATCH_HOOK_SECRET, at most
// LN_HOOK_MAX_SKEW_S old. Same scheme as the push relay's hook.
export async function verifyLnHook(
  secret: string | undefined,
  timestamp: string | null,
  signature: string | null,
  body: string,
  nowS = Math.floor(Date.now() / 1000),
): Promise<string[] | null> {
  if (!secret || !timestamp || !signature || !/^\d{10}$/.test(timestamp)) return null;
  if (Math.abs(nowS - Number(timestamp)) > LN_HOOK_MAX_SKEW_S) return null;
  if (!sameText(await hookSignature(secret, timestamp, body), signature)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const hashes = (parsed as { hashes?: unknown } | null)?.hashes;
  if (!Array.isArray(hashes) || hashes.length === 0 || hashes.length > LN_HOOK_MAX_HASHES) return null;
  if (!hashes.every((h) => typeof h === "string" && HASH_64.test(h))) return null;
  return [...new Set(hashes as string[])];
}
