// What a log line may carry. A line says what failed and how, never for whom: no mailbox id, @name, address, invoice,
// network or amount. tests/logLines.test.ts goes through every console call and fails on a value it does not know.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";

let salt: { day: string; bytes: Uint8Array } | null = null;

// Stands in for an id, so one mailbox failing a hundred times can be told from a hundred failing once. The salt is
// random, new every UTC day and only ever in this isolate's memory: a tag leads back to an id for nobody, us included.
export function logTag(id: string, now = Date.now()): string {
  const day = new Date(now).toISOString().slice(0, 10);
  if (salt?.day !== day) salt = { day, bytes: crypto.getRandomValues(new Uint8Array(16)) };
  return `~${bytesToHex(sha256(concatBytes(salt.bytes, utf8ToBytes(id)))).slice(0, 8)}`;
}

const MAX_TEXT = 200;

// Text somebody else wrote (an error message, an answer from outside) with everything that could be a person's masked.
export function maskText(text: string): string {
  return text
    .replace(/\bhttps?:\/\/([^\s/"'?#]+)[^\s"']*/gi, "$1/…")
    .replace(/[\w.+-]*@[\w.-]+/g, "@…")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "ip…")
    .replace(/(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}/gi, "ip…")
    // Ids, addresses, invoices, tokens: long and with a digit in them, which our own identifiers are not.
    .replace(/[A-Za-z0-9+/_=-]{12,}/g, (m) => (/\d/.test(m) ? "…" : m))
    .slice(0, MAX_TEXT);
}

// An error for a log line. A SyntaxError keeps only its name: JSON.parse quotes the text it could not read. `withStack`
// adds where it was thrown (function and position, nothing else).
export function errText(e: unknown, withStack = false): string {
  if (!(e instanceof Error)) return typeof e === "string" ? maskText(e) : `thrown ${typeof e}`;
  const head = e instanceof SyntaxError ? e.name : `${e.name}: ${maskText(e.message)}`;
  if (!withStack) return head;
  // The stack starts with the message, and a line of the message can look like a frame: only what follows it is read.
  const stack = e.stack ?? "";
  const at = stack.indexOf(e.message);
  const frames = (at < 0 ? "" : stack.slice(at + e.message.length)).split("\n").filter((line) => /^\s*at \S/.test(line));
  return [head, ...frames.slice(0, 6).map((line) => line.trim())].join("\n  ");
}

// The host of a push endpoint ("fcm:" for the Android app). The rest of the URL is the device's own delivery address.
export function hostText(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return (url.host || url.protocol).slice(0, 80);
  } catch {
    return "not a URL";
  }
}

// Routes with nothing of a person's in them, printed whole. tests/logLines.test.ts compares them with the router.
const WHOLE = new Set([
  ...["put", "upload-tmp", "commit", "fetch", "fetch-tmp", "meta"].map((r) => `/api/backup/${r}`),
  ...["sync", "stats", "tap", "status", "choose", "progress", "reveal", "lab/upload", "lab/list", "lab/get"].map((r) => `/api/bump/${r}`),
  ...["push/tokens", "poke"].map((r) => `/api/chat/${r}`),
  ...["recommended", "tip"].map((r) => `/api/fees/${r}`),
  ...["simple", "history"].map((r) => `/api/price/${r}`),
  ...["subscribe", "height", "remind", "unsubscribe", "hook"].map((r) => `/api/push/${r}`),
]);
// Every other path of ours is cut to its group: what follows may be a @name, an address or a payment hash.
const GROUPS = [
  ...["avatar", "backup", "bip353", "bump", "chat", "fees", "lnaddr", "lnurlp", "names", "price", "push"].map((g) => `/api/${g}`),
  ...["lnurlp", "nostr.json", "assetlinks.json"].map((g) => `/.well-known/${g}`),
  "/app",
];

// The route of a request, in our own words only: nothing the asker typed is ever printed.
export function routeLabel(pathname: string): string {
  if (WHOLE.has(pathname)) return pathname;
  if (/^\/(?:@|%40)/i.test(pathname)) return "/@";
  return GROUPS.find((g) => pathname === g || pathname.startsWith(`${g}/`)) ?? "other";
}
