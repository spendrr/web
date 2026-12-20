// LNURL-pay (LUD-06, LUD-16) up to the invoice: where to ask, what came back,
// and whether the invoice is the one that was asked for. Pure apart from the
// `get` it is handed; it runs in the seedless lnurl worker, and the wallet
// worker only ever pays the resulting invoice.
import { sha256 } from "@noble/hashes/sha2.js";
import { BECH32_CHARSET, convertBits } from "../send/bitcoinAddress";
import { decodeLnurlUrl } from "../send/lnurl";

export type LnurlFailure =
  // "outdated" is the main thread's: the worker script is gone because a newer build is deployed (lnurlClient.ts).
  | { code: "bad-destination" | "unreachable" | "bad-response" | "bad-invoice" | "outdated" }
  | { code: "refused"; reason: string }
  | { code: "out-of-range"; minSats: number; maxSats: number };

export class LnurlPayError extends Error {
  readonly failure: LnurlFailure;
  constructor(failure: LnurlFailure) {
    super(failure.code);
    this.failure = failure;
  }
}

const fail = (failure: LnurlFailure): never => {
  throw new LnurlPayError(failure);
};

function httpsUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    // A host of one label is never a public service.
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.split(".").filter(Boolean).length >= 2 ? u : null;
  } catch {
    return null;
  }
}

// The first document to ask for a Lightning address or an `lnurl1…`.
export function lnurlPayUrl(destination: string): URL | null {
  const v = destination.trim();
  const at = v.lastIndexOf("@");
  if (at < 0) {
    const decoded = decodeLnurlUrl(v);
    return decoded === null ? null : httpsUrl(decoded);
  }
  const user = v.slice(0, at).toLowerCase();
  const domain = v.slice(at + 1).toLowerCase();
  if (!/^[a-z0-9._+-]+$/.test(user) || !/^[^/?#:@\\\s]+$/.test(domain)) return null;
  return httpsUrl(`https://${domain}/.well-known/lnurlp/${user}`);
}

// msat of the amount in an invoice's human readable part, exact.
function invoiceMsat(hrp: string): bigint | null {
  const m = /^ln(?:bc|tbs|tb|bcrt)(\d{1,19})([munp])?$/.exec(hrp);
  if (!m) return null;
  const n = BigInt(m[1]);
  if (m[2] === "p") return n % 10n === 0n ? n / 10n : null;
  const perUnit = { m: 100_000_000n, u: 100_000n, n: 100n } as const;
  return n * (m[2] ? perUnit[m[2] as keyof typeof perUnit] : 100_000_000_000n);
}

// The `h` field of a BOLT11 invoice: undefined when it has none, null when the
// invoice can't be read.
function descriptionHash(data: string): Uint8Array | null | undefined {
  // 7 characters of timestamp in front; 104 of signature and 6 of checksum behind.
  const body = data.slice(0, -110);
  const values = Array.from(body, (c) => BECH32_CHARSET.indexOf(c));
  if (values.length < 7 || values.includes(-1)) return null;
  const tag = BECH32_CHARSET.indexOf("h");
  for (let p = 7; p + 3 <= values.length; ) {
    const length = values[p + 1] * 32 + values[p + 2];
    const end = p + 3 + length;
    if (end > values.length) return null;
    if (values[p] === tag && length === 52) {
      const bytes = convertBits(values.slice(p + 3, end), 5, 8, true);
      return bytes ? Uint8Array.from(bytes.slice(0, 32)) : null;
    }
    p = end;
  }
  return undefined;
}

// The checks the SDK made when it did this itself: the amount asked for, to the
// msat, and a description hash, where there is one, of the metadata shown.
export function invoiceMatches(invoice: string, amountMsat: bigint, metadata: string): boolean {
  const v = invoice.toLowerCase();
  const sep = v.lastIndexOf("1");
  if (sep < 0 || invoiceMsat(v.slice(0, sep)) !== amountMsat) return false;
  const hash = descriptionHash(v.slice(sep + 1));
  if (hash === undefined) return true;
  if (hash === null) return false;
  const expected = sha256(new TextEncoder().encode(metadata));
  return expected.every((b, i) => b === hash[i]);
}

function readReply(reply: unknown): Record<string, unknown> {
  if (typeof reply !== "object" || reply === null) return fail({ code: "bad-response" });
  const body = reply as Record<string, unknown>;
  if (body.status === "ERROR") fail({ code: "refused", reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : "" });
  return body;
}

export async function fetchLnurlInvoice(
  destination: string,
  amountSats: number,
  get: (url: string) => Promise<unknown>,
): Promise<string> {
  const first = lnurlPayUrl(destination);
  if (first === null || !Number.isSafeInteger(amountSats) || amountSats <= 0) return fail({ code: "bad-destination" });
  const request = readReply(await get(first.toString()));
  const { tag, callback, metadata, minSendable, maxSendable } = request;
  const next = typeof callback === "string" ? httpsUrl(callback) : null;
  if (tag !== "payRequest" || next === null || typeof metadata !== "string") return fail({ code: "bad-response" });
  if (typeof minSendable !== "number" || typeof maxSendable !== "number") return fail({ code: "bad-response" });
  const msat = amountSats * 1000;
  if (!(msat >= minSendable && msat <= maxSendable)) {
    return fail({ code: "out-of-range", minSats: Math.ceil(minSendable / 1000), maxSats: Math.floor(maxSendable / 1000) });
  }
  next.searchParams.set("amount", String(msat));
  const { pr } = readReply(await get(next.toString()));
  if (typeof pr !== "string" || !invoiceMatches(pr, BigInt(msat), metadata)) return fail({ code: "bad-invoice" });
  return pr;
}
