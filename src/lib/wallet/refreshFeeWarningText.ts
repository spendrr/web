// The line the fee warning shows (RefreshFeeWarning.tsx): that refreshes are stopped and, when known, how long until
// the first coin expires, which is how long an emergency exit has. Pure, so it can be tested without React.
import type { Lang } from "../i18n";
import { tf } from "../i18n";
import { blocksToApproxDuration } from "../ui/blocks";

export function refreshFeeWarningText(expiresInBlocks: number | null, lang: Lang, t: (cs: string) => string): string {
  if (expiresInBlocks === null) return t("Obnova je drahá");
  if (expiresInBlocks <= 0) return t("Obnova je drahá, mince vypršely");
  return tf(t("Obnova je drahá, mince vyprší za {when}"), { when: blocksToApproxDuration(expiresInBlocks, lang) });
}
