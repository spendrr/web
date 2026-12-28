import { getLang, localeFor } from "../i18n";

// A percentage the way the language writes it: "7,5 %" in Czech, "7.5%" in English. The sign is the caller's.
export function percentText(value: number): string {
  return new Intl.NumberFormat(localeFor(getLang()), { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(value) / 100);
}
