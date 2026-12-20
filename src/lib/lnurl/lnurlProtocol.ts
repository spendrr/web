// Messages of the lnurl worker. It answers these two requests and nothing else:
// no request carries a URL to fetch as such.
import type { LnurlFailure } from "./pay";

export type LnurlWorkerRequest =
  | { op: "invoice"; destination: string; amountSats: number }
  | { op: "login"; url: string; sig: string; key: string };

export type LnurlWorkerReply = { ok: true; invoice?: string } | { ok: false; failure: LnurlFailure };
