import { getLang, localeFor } from "../i18n";

// A percentage the way the language writes it: "7,5 %" in Czech, "7.5%" in English. The sign is the caller's.
export function percentText(value: number, digits = 1): string {
  return new Intl.NumberFormat(localeFor(getLang()), { style: "percent", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(value) / 100);
}
