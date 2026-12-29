// Main thread side of the lnurl worker. A failure here is before any payment
// call, so nothing has moved and the caller may say so plainly.
import { isStaleBuild } from "../connectivity/staleBuild";
import type { LnurlFailure } from "./pay";
import type { LnurlWorkerReply, LnurlWorkerRequest } from "./lnurlProtocol";
import { withUnit } from "../ui/unitSymbol";

// Two requests of 12 s each, and the worker's own start.
const TIMEOUT_MS = 30_000;

function ask(request: LnurlWorkerRequest): Promise<LnurlWorkerReply> {
  const worker = new Worker(new URL("./lnurl.worker.ts", import.meta.url), { type: "module" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<LnurlWorkerReply>((resolve) => {
    const unreachable: LnurlWorkerReply = { ok: false, failure: { code: "unreachable" } };
    timer = setTimeout(() => resolve(unreachable), TIMEOUT_MS);
    worker.onmessage = (e: MessageEvent<LnurlWorkerReply>) => resolve(e.data);
    // A script that did not load while online is usually a tab older than the last deploy. No reload here: it
    // would lock the wallet mid-payment.
    worker.onerror = () =>
      void isStaleBuild().then((stale) => resolve(stale ? { ok: false, failure: { code: "outdated" } } : unreachable));
    worker.postMessage(request);
  }).finally(() => {
    clearTimeout(timer);
    worker.terminate();
  });
}

export function lnurlFailureText(failure: LnurlFailure, t: (s: string) => string): string {
  switch (failure.code) {
    case "outdated":
      return t("Vyšla nová verze. Obnov stránku.");
    case "unreachable":
      return t("Příjemce neodpovídá.");
    case "refused":
      return `${t("Příjemce platbu odmítl.")}${failure.reason ? ` ${failure.reason}` : ""}`;
    case "out-of-range":
      return `${t("Částka je mimo limit příjemce.")} ${withUnit(`${failure.minSats} - ${failure.maxSats}`)}`;
    case "bad-invoice":
      return t("Faktura příjemce nesedí. Nic neodešlo.");
    default:
      return t("Neplatná odpověď příjemce.");
  }
}

export type LnurlInvoiceResult = { ok: true; invoice: string } | { ok: false; failure: LnurlFailure };

export async function requestLnurlInvoice(destination: string, amountSats: number): Promise<LnurlInvoiceResult> {
  const reply = await ask({ op: "invoice", destination, amountSats });
  if (!reply.ok) return reply;
  return reply.invoice ? { ok: true, invoice: reply.invoice } : { ok: false, failure: { code: "bad-response" } };
}

export async function sendLnurlLogin(url: string, sig: string, key: string): Promise<LnurlWorkerReply> {
  return ask({ op: "login", url, sig, key });
}
