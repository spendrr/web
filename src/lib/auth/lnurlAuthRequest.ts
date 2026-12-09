// LNURL-auth (LUD-04) login requests: recognising one and reading what it asks
// for. Pure and network-free, so the main thread (the Send field) and the
// wallet worker (which signs) parse the same string the same way. The worker
// re-parses on its side and never trusts the main thread's reading.
import { decodeLnurlUrl } from "../send/lnurl";
import { normalizeDestination } from "../send/destination";

export type LnurlAuthAction = "register" | "login" | "link" | "auth";

export type LnurlAuthRequest = {
  // The full callback URL, tag and k1 included; sig and key are appended to it.
  url: string;
  // What the linking key is derived from (LUD-05): the host name, no port, no trailing dot.
  domain: string;
  // 32-byte challenge, lower-case hex.
  k1: string;
  action: LnurlAuthAction | null;
};

const K1_RE = /^[0-9a-f]{64}$/;
const ACTIONS: readonly LnurlAuthAction[] = ["register", "login", "link", "auth"];

// A decoded callback URL, or null when it is not a well-formed login request.
// https only: a plain http callback would hand the signed challenge to anyone
// on the path, and .onion is out of this wallet's reach anyway.
export function parseLnurlAuthUrl(raw: string): LnurlAuthRequest | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return null;
  if (u.searchParams.getAll("tag").length !== 1 || u.searchParams.get("tag") !== "login") return null;
  const k1s = u.searchParams.getAll("k1");
  if (k1s.length !== 1) return null;
  const k1 = k1s[0].toLowerCase();
  if (!K1_RE.test(k1)) return null;
  // The wallet adds these two; a URL that already carries them is not one to sign.
  if (u.searchParams.has("sig") || u.searchParams.has("key")) return null;
  const a = u.searchParams.get("action");
  const action = a !== null && (ACTIONS as readonly string[]).includes(a) ? (a as LnurlAuthAction) : null;
  // "site.com." is the same site as "site.com" and must give the same key; the URL keeps it.
  const domain = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!domain) return null;
  return { url: u.toString(), domain, k1, action };
}

// What was typed, pasted or scanned: an `lnurl1…` (optionally behind
// "lightning:") or a LUD-17 `keyauth://` link. null for anything else,
// including an LNURL that is a payment rather than a login.
export function parseLnurlAuth(input: string): LnurlAuthRequest | null {
  const v = normalizeDestination(input);
  if (/^keyauth:\/\//i.test(v)) return parseLnurlAuthUrl(`https://${v.slice("keyauth://".length)}`);
  if (!v.toLowerCase().startsWith("lnurl1")) return null;
  const url = decodeLnurlUrl(v);
  return url === null ? null : parseLnurlAuthUrl(url);
}

// The URL the wallet calls: the request plus its signature and public key.
export function signedCallbackUrl(req: LnurlAuthRequest, sigHex: string, keyHex: string): string {
  const u = new URL(req.url);
  u.searchParams.set("sig", sigHex);
  u.searchParams.set("key", keyHex);
  return u.toString();
}
