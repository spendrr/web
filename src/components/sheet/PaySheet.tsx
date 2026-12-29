// The shared bottom-sheet vocabulary behind tap-to-pay (BumpOverlay), the
// gift-link composer and the payment-request composer.
//
// It grew out of BumpOverlay, which had all of this inline; the gift flow
// was a plain centered modal that looked like a different app. Rather than
// restyle the gift modal to *resemble* the tap-to-pay sheet, the primitives
// moved here and all three now render the literally same sheet, amount
// field, status mark and motion curves. Bump-specific pieces (the paired
// phones hero, the emoji reels, the Platím/Přijímám choice, the quiet
// bubble) deliberately stayed in BumpOverlay — they are that flow's, not
// the design system's.
//
// Styling lives in PaySheet.css under the `sht-` prefix.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { fiatToSats, formatFiat, satsToFiat } from "../../lib/price";
import type { FiatCurrency } from "../../lib/currency";
import { keyboardCover, takesText } from "../../lib/ui/keyboardCover";
import { holdKeyboardOverlay, virtualKeyboard } from "../../lib/ui/keyboardOverlay";
import { hapticTap } from "../../lib/ui/haptics";
import { useBackLayer } from "../../lib/ui/backLayers";
import { getDesignVersion } from "../../lib/ui/designVersion";
import { loadAmountUnit, saveAmountUnit } from "../../lib/ui/amountUnitPref";
import { useT } from "../../lib/i18n";
import { useSheetSpring, whenSheetLanded } from "./useSheetSpring";
import { springEasingSupported } from "../../lib/ui/spring";
import "./PaySheet.css";
import { unitName, withUnit } from "../../lib/ui/unitSymbol";
import { Sats } from "../ui/Sats";

export const CURRENCY_SYMBOLS: Record<FiatCurrency, string> = { czk: "Kč", eur: "€", usd: "$" };

// How long the sheet's exit animation runs (must match PaySheet.css's
// sht-sheet-out) — closeThen waits this long before handing control back.
export const SHEET_EXIT_MS = 260;

// How long the sheet's entrance animation runs (must match PaySheet.css's
// sht-sheet-in). Autofocusing an amount field on the sheet's very first
// screen fires the second the input mounts — before the sheet has even
// started sliding in — so the keyboard's own open animation and the sheet's
// slide-in race each other, and the keyboard usually wins the race and
// finishes second: it visibly shoves the already-settled sheet up a beat
// after it looked done, reading as one extra stutter tacked onto the end of
// the entrance. Waiting this long to actually call .focus() lets the sheet
// finish landing first, so the keyboard's opening becomes the sheet's only
// remaining motion instead of a second one on top of it.
export const SHEET_ENTER_MS = 520;

// --- Sheet shell -------------------------------------------------------------

// Locks the background page in place while a sheet is up. Needed because
// none of these sheets are scrollable-body-relative — they're a fixed
// overlay over ordinary in-flow page content, and on mobile, focusing the
// autoFocus amount field opens the keyboard and the browser scrolls the
// *document* to keep that input visible, fixed positioning notwithstanding.
// Nothing ever undid that scroll, so closing the sheet left the home screen
// wherever the keyboard-open scroll had shoved it, sometimes off the top of
// the visible page entirely. `position: fixed` on the body (with `top` set
// to the negative of its current scroll) is the standard cross-browser way
// to freeze it in place; restoring `scrollTo` on cleanup puts the page back
// exactly where it was, every time, regardless of what the keyboard did.
// `scrollY` is read by the caller during render: by the time this effect
// runs, the page blur has already pinned #root, the document has collapsed
// and the browser has clamped window.scrollY to 0 (closing a sheet over a
// scrolled History jumped to the top).
export function useBodyScrollLock(scrollY: number): void {
  useLayoutEffect(() => {
    const { body } = document;
    const prev = { position: body.style.position, top: body.style.top, left: body.style.left, right: body.style.right, width: body.style.width };
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.left = "0";
    body.style.right = "0";
    body.style.width = "100%";
    return () => {
      body.style.position = prev.position;
      body.style.top = prev.top;
      body.style.left = prev.left;
      body.style.right = prev.right;
      body.style.width = prev.width;
      window.scrollTo(0, scrollY);
    };
  }, [scrollY]);
}

// Backdrop + sheet + height-easing + the keyed screen wrapper that gives
// each step its own enter animation. `screenKey` IS the animation trigger:
// change it and the current step cross-fades out to the next one.
export function Sheet({
  closing,
  onBackdrop,
  screenKey,
  className,
  children,
}: {
  closing?: boolean;
  onBackdrop?: () => void;
  screenKey: string;
  // Extra class on the sheet itself, for a sheet that restyles the frame.
  className?: string;
  children: ReactNode;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const { up: keyboardUp, inset: keyboardInset } = useSheetKeyboard(backdropRef);
  // System back dismisses like the backdrop; no backdrop action (mid-send)
  // means back does nothing. Released once the exit animation starts.
  useBackLayer(!closing, onBackdrop, true);
  // Where the page was scrolled, read before either hook changes it.
  const [scrollY] = useState(() => window.scrollY);
  useBodyScrollLock(scrollY);
  // Spring motion and drag-to-dismiss; reduced motion keeps the plain fade below.
  const [reducedMotion] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  // Element.animate() throws on an easing the browser cannot parse; linear() needs Safari 17.2 / Chrome 113.
  const spring = !reducedMotion && springEasingSupported();
  const dimRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  useSheetSpring(spring, sheetRef, dimRef, !!closing, onBackdrop);
  const sheet = (
    <div
      ref={backdropRef}
      className={`sht-backdrop${spring ? " is-spring" : ""}${closing ? " is-closing" : ""}${keyboardUp ? " has-keyboard" : ""}`}
      style={{ ["--kb" as string]: `${keyboardInset}px` }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onBackdrop?.();
      }}
    >
      {spring && <div ref={dimRef} className="sht-dim" aria-hidden="true" />}
      <div
        ref={sheetRef}
        className={`sht-sheet${spring ? " is-spring" : ""}${closing ? " is-closing" : ""}${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
      >
        <AutoHeight>
          <div className="sht-screen" key={screenKey}>
            {children}
          </div>
        </AutoHeight>
      </div>
    </div>
  );
  return sheet;
}

// The vertical stack every screen's content sits in.
export function Screen({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `sht-stack ${className}` : "sht-stack"}>{children}</div>;
}

// Plays the sheet's exit animation before running `then`. Returned `closing`
// goes on the Sheet.
export function useSheetClose(): { closing: boolean; closeThen: (then: () => void) => void } {
  const [closing, setClosing] = useState(false);
  const closeThen = useCallback((then: () => void) => {
    setClosing(true);
    // Reset before `then` runs, not after: every current caller's `then`
    // unmounts the sheet, so this is currently a no-op, but leaving it
    // unreset would strand a future caller that reuses the same mounted
    // sheet (BumpOverlay's own hand-rolled version this replaced always did
    // this) — its next open would render permanently mid-exit.
    setTimeout(() => {
      setClosing(false);
      then();
    }, SHEET_EXIT_MS);
  }, []);
  return { closing, closeThen };
}

// Eases the sheet's height to whatever the current step needs, instead of
// the sheet snapping between sizes as steps swap. ResizeObserver-driven so
// it also follows in-step changes (a password field sliding in).
export function AutoHeight({ children }: { children: ReactNode }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    setHeight(el.offsetHeight);
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="sht-autoheight" style={{ height }}>
      <div ref={innerRef}>{children}</div>
    </div>
  );
}

export function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={`sht-collapse${open ? " is-open" : ""}`} aria-hidden={!open}>
      <div className="sht-collapse-inner">{children}</div>
    </div>
  );
}

const FOCUS_LEFT_MS = 300;

// How much of the layout viewport the on-screen keyboard currently covers.
// Android Chrome's default (interactive-widget=resizes-visual) and iOS
// Safari both overlay the keyboard on the page instead of shrinking it, so
// a bottom-anchored sheet ends up with its action button under the keys.
// visualViewport shows what's actually visible; the sheet is lifted by the
// difference. Kept local to the sheet rather than changing the app-wide
// viewport meta, which would reflow every other screen.
// Nothing while no text field has the focus (keyboardCover.ts).
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let timer: number | undefined;
    // What the browser reports with no keyboard up. Not always 0 (keyboardCover.ts), and still there for a moment
    // after the tap on a field: that is no keyboard yet.
    let idle = 0;
    const update = () => {
      const missing = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      if (!takesText(document.activeElement)) idle = missing;
      setInset(missing === idle ? 0 : keyboardCover(window.innerHeight, vv, document.activeElement));
    };
    // After the tap that took the focus away has done its work: the page must not move from under it. The tapped button
    // gets the focus before the finger's click arrives, so that counts as leaving too, not as a new field.
    const left = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(update, FOCUS_LEFT_MS);
    };
    const entered = () => (takesText(document.activeElement) ? update() : left());
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    document.addEventListener("focusin", entered);
    document.addEventListener("focusout", left);
    return () => {
      window.clearTimeout(timer);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      document.removeEventListener("focusin", entered);
      document.removeEventListener("focusout", left);
    };
  }, []);
  return inset;
}

// A little over the sheet's own move with the keyboard (PaySheet.css).
const KEYBOARD_MOVE_MS = 400;

// The sheet and the keyboard as one motion. Chrome: the keyboard lies over the page (keyboardOverlay.ts) and the sheet
// follows it in CSS, `inset` stays 0. Elsewhere the page says how much of it is covered. While the sheet moves,
// AutoHeight steps aside: it measures a frame late and would run a second animation against this one.
function useSheetKeyboard(backdrop: RefObject<HTMLDivElement | null>): { up: boolean; inset: number } {
  const covered = useKeyboardInset();
  const [overlaid, setOverlaid] = useState(false);
  const [vk] = useState(virtualKeyboard);
  useLayoutEffect(() => {
    if (!vk) return;
    const release = holdKeyboardOverlay(vk);
    const update = () => setOverlaid(vk.boundingRect.height > 80);
    vk.addEventListener("geometrychange", update);
    return () => {
      vk.removeEventListener("geometrychange", update);
      // The keyboard may still be on its way down.
      window.setTimeout(release, KEYBOARD_MOVE_MS);
    };
  }, [vk]);
  const up = vk ? overlaid : covered > 80;

  const wasUp = useRef(up);
  useLayoutEffect(() => {
    const el = backdrop.current;
    if (wasUp.current === up || !el) return;
    wasUp.current = up;
    el.dataset.kbMoving = "";
    // A sheet taller than what is left scrolls inside; the browser does not bring the field up by itself here.
    const show = () => {
      const field = document.activeElement;
      if (field && el.contains(field) && takesText(field as HTMLElement)) field.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    const timer = window.setTimeout(() => {
      delete el.dataset.kbMoving;
      if (up) show();
    }, KEYBOARD_MOVE_MS);
    if (up) el.addEventListener("focusin", show);
    return () => {
      window.clearTimeout(timer);
      delete el.dataset.kbMoving;
      el.removeEventListener("focusin", show);
    };
  }, [up, backdrop]);

  return { up, inset: vk ? 0 : covered };
}

// --- Amount entry ------------------------------------------------------------

export type AmountUnit = "sats" | "fiat";

export interface AmountEntry {
  text: string;
  unit: AmountUnit;
  sats: number;
  /** What the input should display (sats grouped, fiat as typed). */
  shown: string;
  /** The switch's text: "≈ 118 Kč", or at zero just the other unit ("Kč"); null without a rate. */
  other: string | null;
  setText: (raw: string) => void;
  switchUnit: () => void;
  reset: () => void;
  /** Goes on the AmountField so a refused amount can shake. */
  ref: RefObject<HTMLDivElement | null>;
  shake: () => void;
  canSwitch: boolean;
}

// One definition of "the big amount field's behaviour": digits-only in sats
// mode, up to two decimals in fiat mode, a unit toggle that converts what's
// already typed, and an iOS-passcode-style shake for a refused amount.
export function useAmountEntry(
  rate: number | null,
  currency: FiatCurrency,
  fmt: (n: number) => string,
  onChange?: () => void,
  // V2: open in the unit last used, and remember a switch.
  opts?: { rememberUnit?: boolean },
): AmountEntry {
  const remember = !!opts?.rememberUnit && getDesignVersion() === "v2";
  const [unit, setUnit] = useState<AmountUnit>(() => (remember && rate ? loadAmountUnit() : "sats"));
  // reset() must keep one identity: callers key effects on it (BumpOverlay
  // restarts its whole session when it changes), and the rate ticks every minute.
  const resetUnitRef = useRef<() => AmountUnit>(() => "sats");
  useEffect(() => {
    resetUnitRef.current = () => (remember && rate ? loadAmountUnit() : "sats");
  });
  const [text, setTextRaw] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  const sats = (() => {
    if (unit === "sats") return text ? Number(text) : 0;
    const n = Number(text.replace(",", "."));
    return rate && n > 0 ? fiatToSats(n, rate) : 0;
  })();

  const setText = (raw: string) => {
    onChange?.();
    if (unit === "sats") {
      setTextRaw(raw.replace(/\D/g, "").replace(/^0+/, "").slice(0, 15));
      return;
    }
    const cleaned = raw.replace(/[^\d.,]/g, "").replace(".", ",");
    const [whole, ...rest] = cleaned.split(",");
    const decimals = rest.join("").slice(0, 2);
    setTextRaw(
      rest.length ? `${whole.replace(/^0+(?=\d)/, "")},${decimals}` : whole.replace(/^0+(?=\d)/, "").slice(0, 12),
    );
  };

  const switchUnit = () => {
    if (!rate) return;
    hapticTap();
    if (unit === "sats") {
      setUnit("fiat");
      setTextRaw(sats > 0 ? formatFiatPlain(satsToFiat(sats, rate), currency) : "");
      if (remember) saveAmountUnit("fiat");
    } else {
      setUnit("sats");
      setTextRaw(sats > 0 ? String(sats) : "");
      if (remember) saveAmountUnit("sats");
    }
  };

  const reset = useCallback(() => {
    setUnit(resetUnitRef.current());
    setTextRaw("");
  }, []);

  // Web Animations rather than a remount, which would drop the keyboard.
  const shake = () => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    ref.current?.animate(
      [
        { transform: "translateX(0)" },
        { transform: "translateX(-10px)" },
        { transform: "translateX(8px)" },
        { transform: "translateX(-5px)" },
        { transform: "translateX(3px)" },
        { transform: "translateX(0)" },
      ],
      { duration: 420, easing: "ease-out" },
    );
  };

  const shown = unit === "sats" ? (text ? fmt(Number(text)) : "") : text;
  const other = rate ? otherUnitText(unit, sats, rate, currency, fmt) : null;

  return { text, unit, sats, shown, other, setText, switchUnit, reset, ref, shake, canSwitch: !!rate };
}

export function AmountField({
  entry,
  currency,
  over,
  autoFocus,
  deferFocus,
  label,
}: {
  entry: AmountEntry;
  currency: FiatCurrency;
  /** Renders the amount in the danger color (over balance, over a cap). */
  over?: boolean;
  autoFocus?: boolean;
  /** Wait until the sheet's own entrance animation has landed before
   * actually focusing (whenSheetLanded: the spring's settle, else
   * SHEET_ENTER_MS) — only correct when this field is the sheet's first
   * screen; a later step has nothing left to race. */
  deferFocus?: boolean;
  label: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!autoFocus || !deferFocus) return;
    return whenSheetLanded(inputRef.current, SHEET_ENTER_MS, () => inputRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <AmountLine
      shown={entry.shown}
      unitLabel={entry.unit === "sats" ? unitName() : CURRENCY_SYMBOLS[currency]}
      other={entry.other}
      onSwitch={entry.canSwitch ? entry.switchUnit : undefined}
      onText={entry.setText}
      inputMode={entry.unit === "sats" ? "numeric" : "decimal"}
      over={over}
      label={label}
      boxRef={entry.ref}
      inputRef={inputRef}
      autoFocus={autoFocus && !deferFocus}
    />
  );
}

// The amount everywhere one is typed: the unit right after the number (like the balance on Home), and
// under it the same amount in the other unit, always shown, as the switch.
export function AmountLine({
  shown,
  unitLabel,
  other,
  onSwitch,
  onText,
  inputMode,
  over,
  label,
  boxRef,
  inputRef,
  autoFocus,
  onEnter,
  enterKeyHint,
}: {
  shown: string;
  unitLabel: string;
  /** The switch's text (otherUnitText); null hides the switch. */
  other: string | null;
  onSwitch?: () => void;
  onText: (raw: string) => void;
  inputMode: "numeric" | "decimal";
  over?: boolean;
  label: string;
  boxRef: RefObject<HTMLDivElement | null>;
  inputRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
  onEnter?: () => void;
  enterKeyHint?: "done" | "go" | "next";
}) {
  const t = useT();
  // A switch of unit trades the two lines' places: the new amount rises into
  // the big line, the old one settles into the switch below. Animated in place
  // (no remount), so the field keeps its focus and the keyboard stays up.
  const lineRef = useRef<HTMLDivElement>(null);
  const swapRef = useRef<HTMLButtonElement>(null);
  const lastUnit = useRef(unitLabel);
  useLayoutEffect(() => {
    if (lastUnit.current === unitLabel) return;
    lastUnit.current = unitLabel;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const ease = "cubic-bezier(0.16, 1, 0.3, 1)";
    lineRef.current?.animate(
      [
        { opacity: 0, transform: "translateY(14px) scale(0.92)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 340, easing: ease },
    );
    swapRef.current?.animate(
      [
        { opacity: 0, transform: "translateY(-10px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 300, delay: 40, easing: ease, fill: "backwards" },
    );
  }, [unitLabel]);
  return (
    <div className={`sht-amount sht-amount--line${over ? " is-over" : ""}`} ref={boxRef}>
      <div className="sht-amount-line" ref={lineRef} style={{ fontSize: amountFontSize(shown.length) }}>
        {/* The hidden copy sizes the field to its digits, so the unit sits right after them. */}
        {unitLabel === "₿" && <span className={`sht-amount-symbol${shown ? "" : " is-empty"}`}>₿</span>}
        <span className="sht-amount-fit">
          <span className="sht-amount-sizer" aria-hidden="true">
            {shown || "0"}
          </span>
          <input
            ref={inputRef}
            className="sht-amount-input"
            type="text"
            // Its own default width (size 20) would size the cell instead of the digits.
            size={1}
            inputMode={inputMode}
            autoComplete="off"
            aria-label={label}
            placeholder="0"
            value={shown}
            onChange={(e) => onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onEnter?.();
            }}
            enterKeyHint={enterKeyHint ?? "done"}
            autoFocus={autoFocus}
          />
        </span>
        {unitLabel !== "₿" && <span className="sht-amount-unitlabel">{unitLabel}</span>}
      </div>
      {other !== null && onSwitch ? (
        <button
          type="button"
          ref={swapRef}
          className="sht-swap"
          // Not taking the focus from the amount field: the keyboard stays up.
          onPointerDown={(e) => e.preventDefault()}
          onClick={onSwitch}
          aria-label={t("Přepnout jednotku")}
        >
          {other}
          <SwapGlyph />
        </button>
      ) : (
        <p className="sht-swap is-static">{other ?? " "}</p>
      )}
    </div>
  );
}

// The switch under a V2 amount: the amount in the other unit, or at zero only
// that unit's name ("≈ 0 sats" says nothing).
export function otherUnitText(
  unit: AmountUnit,
  sats: number,
  rate: number,
  currency: FiatCurrency,
  fmt: (n: number) => string,
): string {
  if (sats <= 0) return unit === "sats" ? CURRENCY_SYMBOLS[currency] : unitName();
  return unit === "sats" ? `≈ ${formatFiat(satsToFiat(sats, rate), currency)}` : withUnit(`≈ ${fmt(sats)}`);
}

export function formatFiatPlain(amount: number, currency: FiatCurrency): string {
  const digits = currency === "czk" ? 0 : 2;
  return amount.toFixed(digits).replace(".", ",");
}

function amountFontSize(length: number): string {
  if (length <= 6) return "56px";
  if (length <= 9) return "44px";
  return "34px";
}

// --- Display blocks ----------------------------------------------------------

export function Pill({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="sht-pill">
      <span>{label}</span>
      {children}
    </div>
  );
}

// progress: spinning arc. success: the arc closes into a ring and a
// checkmark draws itself. incoming: a softly pulsing ring. warn / neutral:
// a static glyph that pops in. refresh: two arrows turning in a circle, no
// ring (VTXO refresh info card).
export function StatusMark({
  state,
}: {
  state: "progress" | "sent" | "success" | "incoming" | "warn" | "neutral" | "refresh";
}) {
  if (state === "refresh") {
    return (
      <div className="sht-mark sht-mark--refresh" aria-hidden="true">
        <svg viewBox="0 0 64 64">
          <g className="sht-mark-arrows">
            <path d="M52.67 39.52A22 22 0 0 1 12.95 43" />
            <path d="M11.4 51.6L12.95 43 20.7 45.5" />
            <path d="M11.33 24.48A22 22 0 0 1 51.05 21" />
            <path d="M52.6 12.4L51.05 21 43.3 18.5" />
          </g>
        </svg>
      </div>
    );
  }
  return (
    <div className={`sht-mark sht-mark--${state}`} aria-hidden="true">
      <svg viewBox="0 0 64 64">
        <circle className="sht-mark-track" cx="32" cy="32" r="28" />
        <circle className="sht-mark-ring" cx="32" cy="32" r="28" />
        {(state === "success" || state === "sent") && <path className="sht-mark-check" d="M20 33.5l8 8 16-17" />}
        {state === "warn" && (
          <>
            <path className="sht-mark-glyph" d="M32 19v17" />
            <path className="sht-mark-glyph" d="M32 44.5v.5" />
          </>
        )}
        {state === "neutral" && <path className="sht-mark-glyph" d="M22 32h20" />}
        {state === "incoming" && <path className="sht-mark-glyph sht-mark-arrow" d="M32 20v22M23 34l9 9 9-9" />}
      </svg>
    </div>
  );
}

export function BigAmount({
  sats,
  rate,
  currency,
  fmt,
  countUp = false,
}: {
  sats: number;
  // Without them there is no second line.
  rate?: number | null;
  currency?: FiatCurrency;
  fmt: (n: number) => string;
  countUp?: boolean;
}) {
  const shown = useCountUp(sats, countUp);
  return (
    <div className="sht-bigamount">
      <div className={`sht-bigamount-sats${shown === sats ? "" : " is-counting"}`}>
        <Sats text={fmt(shown)} unitClass="sht-bigamount-unit" />
      </div>
      {rate && currency && sats > 0 && <div className="sht-bigamount-fiat">≈ {formatFiat(satsToFiat(sats, rate), currency)}</div>}
    </div>
  );
}

// Eases a number from 0 up to `target` (ease-out cubic, ~0.8s). Off under
// prefers-reduced-motion, or when not asked for.
export function useCountUp(target: number, enabled: boolean): number {
  const [value, setValue] = useState(enabled ? 0 : target);
  useEffect(() => {
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!enabled || reduced) {
      setValue(target);
      return;
    }
    const start = performance.now();
    const duration = 800;
    let frame = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      setValue(Math.round(target * (1 - (1 - p) ** 3)));
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, enabled]);
  return value;
}

export function WaitingDots() {
  return (
    <span className="sht-dots" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

export function SwapGlyph() {
  return (
    <svg className="sht-unit-glyph" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5 3v10M2.5 10.5L5 13l2.5-2.5M11 13V3M8.5 5.5L11 3l2.5 2.5" />
    </svg>
  );
}
