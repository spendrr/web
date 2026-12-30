// What the island says for Lightning verdicts that arrive after their screen let go.
import type { LightningAnnouncement } from "../../lib/send/lightningTracker";
import { lightningFailedText } from "../../lib/send/pay";
import { localeFor, tf, type Lang } from "../../lib/i18n";
import type { ToastDetail } from "./toastIsland";

// In the order to show them: there is one island, so a failure goes last and a success read with it cannot cover it.
export function lightningIslands(
  events: LightningAnnouncement[],
  t: (cs: string) => string,
  lang: Lang,
): { message: string; detail?: ToastDetail }[] {
  return [...events]
    .sort((a, b) => Number(a.kind === "failed") - Number(b.kind === "failed"))
    .map((event) =>
      event.kind === "failed"
        ? { message: lightningFailedText(event.returned, t) }
        : {
            message: tf(t("Platba odeslána: -{amount} sats"), { amount: event.amountSats.toLocaleString(localeFor(lang)) }),
            detail: { title: t("Platba odeslána"), amountSats: event.amountSats, direction: "out" },
          },
    );
}
