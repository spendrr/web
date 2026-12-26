// The words of the expiry nudge, payment and chat pushes, in the app's language, left on the device for
// public/sw.js (same pattern as the exit hint, exitNudge.ts): the Worker sends
// only the stage and the price move, so it never needs to know the language.
// Keep the keys in step with sw.js and the stages in worker/mailboxShared.ts.
import { localeFor, getLang } from "./i18n";

const COPY_CACHE = "spendrr-expiry-copy";
const COPY_PATH = "/__expiry-copy";

export interface ExpiryCopy {
  lang: string;
  first: string;
  reminder: string;
  urgent: string;
  up: string;
  down: string;
  // The price when the app was last open (USD), so sw.js can tell how far Bitcoin
  // has moved since the user last looked, whatever the Worker holds.
  baselinePriceUsd?: number;
  // A payment push ("{sats}" is filled in by sw.js) and the words of a chat push
  // (public/sw-chat.js).
  payment: string;
  paymentNoAmount: string;
  // Beta: who paid, under it ("{from}" is filled in by sw.js). Absent: names stay out.
  paymentFrom?: string;
  chat: { message: string; payment: string; request: string; schedule: string; reply: string };
}

export function expiryCopy(t: (s: string) => string, locale: string, baselinePriceUsd?: number, payerNames = false): ExpiryCopy {
  return {
    lang: locale,
    ...(baselinePriceUsd !== undefined && baselinePriceUsd > 0 ? { baselinePriceUsd } : {}),
    first: t("Mince čekají na obnovu. Otevři Spendrr."),
    reminder: t("Obnova mincí pořád čeká. Otevři Spendrr."),
    urgent: t("Mince brzy vyprší. Otevři Spendrr hned."),
    up: t("BTC mezitím vyrostl o {pct} % 📈."),
    down: t("BTC mezitím spadl o {pct} % 📉."),
    payment: t("Přijatá platba {sats} sats"),
    paymentNoAmount: t("Přijatá platba"),
    ...(payerNames ? { paymentFrom: t("Od: {from}") } : {}),
    chat: {
      message: t("Nová zpráva"),
      payment: t("Platba"),
      request: t("Žádost"),
      schedule: t("Opakovaná platba"),
      reply: t("Odpověď na žádost"),
    },
  };
}

// Best-effort: without the Cache API the push keeps the Worker's Czech text.
export async function writeExpiryCopy(t: (s: string) => string, baselinePriceUsd?: number, payerNames = false): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    const cache = await caches.open(COPY_CACHE);
    await cache.put(
      COPY_PATH,
      new Response(JSON.stringify(expiryCopy(t, localeFor(getLang()), baselinePriceUsd, payerNames)), {
        headers: { "content-type": "application/json" },
      }),
    );
  } catch {
    // Ignored.
  }
}
