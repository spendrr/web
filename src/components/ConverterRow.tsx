import { useEffect, useRef, useState } from "react";
import type { FiatCurrency } from "../lib/currency";
import { satsToFiat } from "../lib/price";
import { localeFor, tf, useLang, useT } from "../lib/i18n";
import { useAmountEntry } from "./sheet/PaySheet";
import "./ConverterRow.css";

// The price sheet's converter (sats <-> the chosen currency): the typed side, the swap button, the result.
export function ConverterRow({ rate, currency }: { rate: number; currency: FiatCurrency }) {
  const t = useT();
  const lang = useLang();
  const locale = localeFor(lang);
  const fmt = (n: number) => n.toLocaleString(locale);
  const entry = useAmountEntry(rate, currency, fmt);
  const inputRef = useRef<HTMLInputElement>(null);
  const fiatUnit = currency.toUpperCase();
  const shown = entry.unit === "fiat" ? groupFiatText(entry.text) : entry.shown;
  const fromUnit = entry.unit === "sats" ? "sats" : fiatUnit;
  const toUnit = entry.unit === "sats" ? fiatUnit : "sats";
  const toValue = entry.unit === "sats" ? fiatNumber(satsToFiat(entry.sats, rate), currency, locale) : fmt(entry.sats);
  const fromRef = useRef<HTMLLabelElement>(null);
  const toRef = useRef<HTMLDivElement>(null);
  // Half a turn per swap, always the same way.
  const [turns, setTurns] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    // Chrome: let the keyboard cover the page instead of scrolling it to the field, which the sheet then
    // fights. The sheet moves by env(keyboard-inset-height) instead (Dashboard.css).
    const vk = (navigator as { virtualKeyboard?: EventTarget & { overlaysContent: boolean; boundingRect: DOMRect } })
      .virtualKeyboard;
    if (vk) vk.overlaysContent = true;
    // The keyboard itself, not focus, folds the chart: it then moves together with the sheet, and it comes
    // back when Android hides the keyboard but leaves the field focused.
    const update = () => {
      const covered = (vk?.boundingRect.height ?? 0) > 80 || (!!vv && window.innerHeight - vv.height > 80);
      inputRef.current?.closest(".sht-sheet")?.toggleAttribute("data-typing", covered);
    };
    vv?.addEventListener("resize", update);
    vk?.addEventListener("geometrychange", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vk?.removeEventListener("geometrychange", update);
      if (vk) vk.overlaysContent = false;
    };
  }, []);
  // The two sides visibly trade places: each new value slides in from where it just was. Animated, not remounted,
  // which would drop the keyboard.
  const swap = () => {
    const typing = document.activeElement === inputRef.current;
    entry.switchUnit();
    setTurns((n) => n + 1);
    if (typing) inputRef.current?.focus();
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    for (const [el, from] of [[fromRef.current, 56], [toRef.current, -56]] as const) {
      el?.animate([{ transform: `translateX(${from}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], {
        duration: 280,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      });
    }
  };
  return (
    <div className="cvt-line">
      <label ref={fromRef} className="cvt-line-side">
        <input
          ref={inputRef}
          type="text"
          inputMode={entry.unit === "sats" ? "numeric" : "decimal"}
          autoComplete="off"
          aria-label={tf(t("Částka v {unit}"), { unit: fromUnit })}
          placeholder="0"
          value={shown}
          style={{ ["--chars" as string]: shown.length || 1 }}
          onChange={(e) => {
            // No further than the line can still show readably.
            const whole = e.target.value.split(/[.,]/)[0].replace(/\D/g, "");
            if (whole.length <= (entry.unit === "sats" ? 12 : 10)) entry.setText(e.target.value);
          }}
        />
        <span>{fromUnit}</span>
      </label>
      <button type="button" className="cvt-line-swap" onClick={swap} onMouseDown={keepFieldFocus} disabled={!entry.canSwitch} aria-label={t("Prohodit měny")}>
        <svg viewBox="0 0 24 24" aria-hidden="true" style={{ transform: `rotate(${turns * 180}deg)` }}>
          <path d="M4 8h15m-3.5-3.5L19 8l-3.5 3.5M20 16H5m3.5-3.5L5 16l3.5 3.5" />
        </svg>
      </button>
      <div ref={toRef} className="cvt-line-side cvt-line-result">
        <output style={{ ["--chars" as string]: toValue.length }}>{toValue}</output>
        <span>{toUnit}</span>
      </div>
    </div>
  );
}

// The converted fiat amount without its symbol (the unit sits above it).
function fiatNumber(amount: number, currency: FiatCurrency, locale: string): string {
  const digits = currency === "czk" ? 0 : 2;
  return amount.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// Keeps focus (and so an open keyboard) in the amount field when a swap
// control is pressed; without it the button takes focus before its click.
function keepFieldFocus(e: React.MouseEvent) {
  e.preventDefault();
}

// The fiat amount as typed ("12345,5"), grouped like the sats side
// ("12 345,5"). Always space-grouped: the entry uses a decimal comma in both
// languages, so an English "12,345" would read back as a decimal. setText
// strips the spaces again on the next keystroke.
function groupFiatText(text: string): string {
  if (!text) return "";
  const [whole, ...rest] = text.split(",");
  const grouped = whole ? Number(whole).toLocaleString("cs-CZ", { maximumFractionDigits: 0 }) : "";
  return rest.length ? `${grouped},${rest.join("")}` : grouped;
}
