// The one realm that talks to hosts a recipient or a website chose
// (public/_headers: connect-src https:). It holds no seed, no wallet and no
// storage, and lives for a single request (lnurlClient.ts).
import { parseLnurlAuthUrl, signedCallbackUrl } from "../auth/lnurlAuthRequest";
import { fetchLnurlInvoice, LnurlPayError } from "./pay";
import type { LnurlWorkerReply, LnurlWorkerRequest } from "./lnurlProtocol";

// LUD-06 metadata may carry an image, so not a tight cap.
const MAX_REPLY_CHARS = 1_000_000;

async function get(url: string): Promise<unknown> {
  let text: string;
  try {
    const res = await fetch(url, { redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(12_000) });
    text = await res.text();
  } catch {
    throw new LnurlPayError({ code: "unreachable" });
  }
  try {
    if (text.length <= MAX_REPLY_CHARS) return JSON.parse(text);
  } catch {
    // Not JSON: the same answer as an oversized one.
  }
  throw new LnurlPayError({ code: "bad-response" });
}

async function run(msg: LnurlWorkerRequest): Promise<LnurlWorkerReply> {
  if (msg.op === "invoice") return { ok: true, invoice: await fetchLnurlInvoice(msg.destination, msg.amountSats, get) };
  const req = parseLnurlAuthUrl(msg.url);
  if (req === null || !/^[0-9a-f]{2,150}$/.test(msg.sig) || !/^[0-9a-f]{66}$/.test(msg.key)) {
    return { ok: false, failure: { code: "bad-destination" } };
  }
  const body = (await get(signedCallbackUrl(req, msg.sig, msg.key))) as { status?: unknown; reason?: unknown } | null;
  if (body?.status === "OK") return { ok: true };
  return { ok: false, failure: { code: "refused", reason: typeof body?.reason === "string" ? body.reason.slice(0, 200) : "" } };
}

self.onmessage = (event: MessageEvent<LnurlWorkerRequest>) => {
  run(event.data)
    .catch((e): LnurlWorkerReply => ({ ok: false, failure: e instanceof LnurlPayError ? e.failure : { code: "bad-response" } }))
    .then((reply) => self.postMessage(reply));
};
