// The Send page: who first, then how much. Presentational only: every
// lookup, validation and the frozen SendPlan stay in SendPanel, which feeds
// these pieces. Styling in SendPage.css under the `snd-` prefix; rows reuse
// the home screen's history-item markup, the hero reuses Receive's rcv-ln.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DomainText } from "../DomainText";
import Avatar from "../Avatar";
import { AmountLine, CURRENCY_SYMBOLS, Collapse, otherUnitText } from "../sheet/PaySheet";
import { fiatToSats, satsToFiat } from "../../lib/price";
import type { FiatCurrency } from "../../lib/currency";
import { localeFor, useLang, useT } from "../../lib/i18n";
import { hapticTap } from "../../lib/ui/haptics";
// Receive's chip, address and button-row classes are reused here.
import "../ReceiveScreen.css";
import "./SendPage.css";
import { unitName } from "../../lib/ui/unitSymbol";

// Lucide (ISC, https://lucide.dev), lucide-static 1.83.0, 24 grid, 2 line. The
// icon says what the recipient is, not which network carries the payment.
const LUCIDE = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

// "wallet": an Ark or on-chain address (for now the same).
function WalletIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </svg>
  );
}

// "receipt-text": an invoice, offer or LNURL (plain "receipt" has a dollar sign).
function ReceiptIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="M13 16H8" />
      <path d="M14 8H8" />
      <path d="M16 12H8" />
      <path d="M4 3a1 1 0 0 1 1-1 1.3 1.3 0 0 1 .7.2l.933.6a1.3 1.3 0 0 0 1.4 0l.934-.6a1.3 1.3 0 0 1 1.4 0l.933.6a1.3 1.3 0 0 0 1.4 0l.933-.6a1.3 1.3 0 0 1 1.4 0l.934.6a1.3 1.3 0 0 0 1.4 0l.933-.6A1.3 1.3 0 0 1 19 2a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1 1.3 1.3 0 0 1-.7-.2l-.933-.6a1.3 1.3 0 0 0-1.4 0l-.934.6a1.3 1.3 0 0 1-1.4 0l-.933-.6a1.3 1.3 0 0 0-1.4 0l-.933.6a1.3 1.3 0 0 1-1.4 0l-.934-.6a1.3 1.3 0 0 0-1.4 0l-.933.6a1.3 1.3 0 0 1-.7.2 1 1 0 0 1-1-1z" />
    </svg>
  );
}

// "at-sign": a Lightning address or a BIP 353 name.
function AtSignIcon() {
  return (
    <svg {...LUCIDE}>
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}


// "clipboard-paste". Scan keeps the app's own icon, the one on the home screen.
function PasteIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="M12 14h8" />
      <path d="M16 4h2a2 2 0 012 2v2.37" />
      <path d="m17 17 3-3-3-3" />
      <path d="M8 4H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2v-.37" />
      <rect x="8" y="2" width="8" height="4" rx="1" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="m21 21-4.34-4.34" />
      <circle cx="11" cy="11" r="8" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg {...LUCIDE} className="snd-chev">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

export type RecipientLook =
  | { kind: "name"; seed: string; photo?: string }
  | { kind: "mono"; seed: string; label: string }
  | { kind: "invoice" | "address" | "ark" | "onchain" };

// Soft hues that sit on both the cream page and the dark one, picked by the
// recipient so the same address always gets the same colour.
const MONO_HUES = [20, 55, 95, 140, 175, 205, 240, 275, 310, 345];
function monoHue(seed: string): number {
  let h = 0;
  // The same recipient however it was typed or stored (case, the BIP 353 sign).
  for (const c of seed.toLowerCase().replace(/^\u20bf/, "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return MONO_HUES[h % MONO_HUES.length];
}
// First letter or digit of the label; a recipient with no human name gets the bitcoin sign.
function monoLetter(label: string): string {
  const first = [...label.trim()][0] ?? "";
  return /[\p{L}\p{N}]/u.test(first) ? first.toLocaleUpperCase() : "\u20bf";
}

function Mark({ look, size }: { look: RecipientLook; size: number }) {
  if (look.kind === "name") return <Avatar seed={look.seed} photo={look.photo} size={size} />;
  if (look.kind === "mono")
    return (
      <span className="snd-mono" style={{ ["--h" as string]: monoHue(look.seed) }} aria-hidden="true">
        {monoLetter(look.label)}
      </span>
    );
  if (look.kind === "invoice") return <ReceiptIcon />;
  if (look.kind === "address") return <AtSignIcon />;
  return <WalletIcon />;
}

// One row in the home screen's "Nedávná aktivita" vocabulary.
export function PersonRow({
  look,
  title,
  sub,
  go,
  onPick,
  onRemove,
}: {
  look: RecipientLook;
  title: string;
  sub?: string;
  go?: boolean;
  onPick: () => void;
  // Recent only: a swipe to the left (touch) or the × on hover (mouse).
  onRemove?: () => void;
}) {
  const row = (
    <>
      <span className="history-icon snd-person-icon">
        <Mark look={look} size={40} />
      </span>
      <span className="history-info">
        <span className={`history-kind history-kind--home${title.includes("@") ? " snd-person-addr" : ""}`}>{title}</span>
        {sub && <span className="muted small history-sub history-sub--home">{sub}</span>}
      </span>
      {go && <ChevronIcon />}
    </>
  );
  if (!onRemove) {
    return (
      <button type="button" className="history-item snd-person" onClick={onPick}>
        {row}
      </button>
    );
  }
  return <SwipeRow title={title} onPick={onPick} onRemove={onRemove}>{row}</SwipeRow>;
}

// How far a swiped row opens: the width of the remove button behind it.
const SWIPE_ACTION = 92;

// A row that slides left on touch to show "Odebrat". The swipe only opens it;
// removing is the tap on the button, so a sideways slip while scrolling the
// list removes nothing. Vertical scrolling stays the browser's (touch-action:
// pan-y), and a row that was dragged does not also count as a tap.
function SwipeRow({
  title,
  onPick,
  onRemove,
  children,
}: {
  title: string;
  onPick: () => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number; base: number; mode: "h" | "v" | null } | null>(null);
  const dragAt = useRef(0);
  const swallowClick = useRef(false);

  // An open row closes when anything else is touched.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const end = () => {
    const s = start.current;
    start.current = null;
    if (s?.mode !== "h") return;
    const next = dragAt.current < -SWIPE_ACTION / 2;
    if (next && !open) hapticTap();
    setOpen(next);
    setDrag(null);
    swallowClick.current = true;
    window.setTimeout(() => (swallowClick.current = false), 0);
  };

  const x = drag ?? (open ? -SWIPE_ACTION : 0);
  return (
    <div ref={boxRef} className={`snd-swipe${open ? " is-open" : ""}${drag !== null ? " is-dragging" : ""}`}>
      <button
        type="button"
        className="snd-swipe-act"
        tabIndex={open ? 0 : -1}
        aria-hidden={!open}
        onClick={onRemove}
      >
        {t("Odebrat")}
      </button>
      <button
        type="button"
        className="history-item snd-person"
        style={x ? { transform: `translateX(${x}px)` } : undefined}
        onPointerDown={(e) => {
          if (e.pointerType !== "touch") return;
          start.current = { x: e.clientX, y: e.clientY, base: open ? -SWIPE_ACTION : 0, mode: null };
        }}
        onPointerMove={(e) => {
          const s = start.current;
          if (!s) return;
          const dx = e.clientX - s.x;
          const dy = e.clientY - s.y;
          if (s.mode === null) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            s.mode = Math.abs(dx) > Math.abs(dy) * 1.2 ? "h" : "v";
            if (s.mode === "h") e.currentTarget.setPointerCapture(e.pointerId);
          }
          if (s.mode !== "h") return;
          dragAt.current = Math.max(-SWIPE_ACTION * 1.3, Math.min(0, s.base + dx));
          setDrag(dragAt.current);
        }}
        onPointerUp={end}
        onPointerCancel={() => {
          if (start.current?.mode === "h") end();
          else start.current = null;
        }}
        onClick={() => {
          if (swallowClick.current) return;
          if (open) setOpen(false);
          else onPick();
        }}
      >
        {children}
      </button>
      <button
        type="button"
        className="snd-row-x"
        onClick={onRemove}
        aria-label={`${t("Odebrat z Nedávných")}: ${title}`}
        title={t("Odebrat z Nedávných")}
      >
        <svg {...LUCIDE}>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      </button>
    </div>
  );
}

export function PeopleList({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="recent-activity snd-people">
      <div className="recent-activity-header">
        <h2>{title}</h2>
      </div>
      <div className="panel history-list">
        <div className="history-home-bundle">{children}</div>
      </div>
    </div>
  );
}

export function LookupStatus({ problem, children }: { problem?: boolean; children: ReactNode }) {
  return <p className={`snd-status${problem ? " is-problem" : ""}`}>{children}</p>;
}

export { WaitingDots } from "../sheet/PaySheet";

// The search field and the two ways in. At rest they sit at the bottom for the
// thumb. Searching (field focused or holding text) moves the field up under the
// back link: a mobile keyboard opens at once and reports its height only once it
// is up, so a field riding on top of it can only jump. Up top it never has to
// move with the keyboard, and the move itself is ours to animate.
export function PickerDock({
  value,
  searching,
  onChange,
  onEnter,
  onFocus,
  onBlur,
  onCancel,
  onPaste,
  onScan,
  inputRef,
}: {
  value: string;
  searching: boolean;
  onChange: (v: string) => void;
  onEnter: () => void;
  onFocus: () => void;
  onBlur: () => void;
  onCancel: () => void;
  onPaste: () => void;
  onScan: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
}) {
  const t = useT();
  const typing = value.trim() !== "";
  const boxRef = useRef<HTMLDivElement>(null);
  const lastTop = useRef<number | null>(null);
  // Layout position, without a glide still running (its transform shows in the rect).
  const restTop = (el: HTMLElement) => {
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform);
    return el.getBoundingClientRect().top - m.m42;
  };
  // FLIP: the field glides from where it was to where the new layout put it.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const from = lastTop.current;
    if (searching) window.scrollTo(0, 0);
    const now = restTop(el);
    if (from !== null && from !== now && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      el.animate([{ transform: `translateY(${from - now}px)` }, { transform: "none" }], {
        duration: 320,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching]);
  // Where the field is right now, for the next switch (layout settles between).
  useLayoutEffect(() => {
    if (boxRef.current) lastTop.current = restTop(boxRef.current);
  });
  return (
    <div ref={boxRef} className={`snd-dock${searching ? " is-searching" : ""}`}>
      <div className="snd-search-row">
        <label className="snd-search">
          <SearchIcon />
          <input
            ref={inputRef}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onEnter();
              if (e.key === "Escape") onCancel();
            }}
            onFocus={onFocus}
            onBlur={onBlur}
            placeholder={t("Jméno, adresa nebo faktura")}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            enterKeyHint="go"
          />
          {typing && (
            <button
              type="button"
              className="snd-clear"
              // Not taking the focus: the field stays in search mode and the keyboard stays up.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => onChange("")}
              aria-label={t("Smazat")}
            >
              <svg {...LUCIDE}>
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          )}
        </label>
      </div>
      <Collapse open={!searching}>
        <div className="sht-actions rcv-actions snd-actions">
          <button type="button" className="secondary" onClick={onPaste}>
            <PasteIcon />
            {t("Vložit")}
          </button>
          <button type="button" className="secondary" onClick={onScan} aria-label={t("Naskenovat QR kód")}>
            <ScanGlyph />
            {t("Skenovat")}
          </button>
        </div>
      </Collapse>
    </div>
  );
}

function ScanGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 8V6a2 2 0 0 1 2-2h2M20 8V6a2 2 0 0 0-2-2h-2M4 16v2a2 2 0 0 0 2 2h2M20 16v2a2 2 0 0 1-2 2h-2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="9" y="9" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

// Who the payment is for, centred like the address on Receive. A tap goes back.
export function RecipientHero({
  look,
  name,
  domain,
  sub,
  onChange,
  boxRef,
}: {
  boxRef?: React.RefObject<HTMLButtonElement | null>;
  look: RecipientLook;
  name: string;
  domain?: string;
  sub?: string;
  onChange: () => void;
}) {
  const t = useT();
  return (
    <button type="button" ref={boxRef} className="snd-hero" onClick={onChange} title={t("Změnit příjemce")}>
      <span className="snd-hero-mark">
        <Mark look={look} size={72} />
      </span>
      <span className="rcv-ln snd-hero-name">
        <span className="rcv-ln-name">{name}</span>
        {domain && (
          <span className="rcv-ln-domain">
            <DomainText value={domain} />
          </span>
        )}
      </span>
      {sub && <span className="snd-hero-sub">{sub}</span>}
    </button>
  );
}

// The sheets' V2 amount (AmountLine), controlled by sats as a string like the
// form's own state. The fiat text is a local view onto it.
export function BigAmountInput({
  sats,
  onSatsChange,
  unit,
  onUnitChange,
  rate,
  currency,
  over,
  label,
  amountRef,
  onSubmit,
}: {
  sats: string;
  onSatsChange: (v: string) => void;
  unit: "sats" | "fiat";
  onUnitChange: (u: "sats" | "fiat") => void;
  rate: number | null;
  currency: FiatCurrency;
  over: boolean;
  label: string;
  amountRef: React.RefObject<HTMLDivElement | null>;
  // The keyboard's own enter key: Continue stays reachable while the keyboard
  // covers the button at the bottom.
  onSubmit: () => void;
}) {
  const lang = useLang();
  const fmt = (n: number) => n.toLocaleString(localeFor(lang));
  const [fiatText, setFiatText] = useState("");
  // What this field last emitted, so an outside change (Vše, an invoice) is
  // told apart from the user's own typing and mirrored into the fiat text.
  const lastEmitted = useRef<string | null>(null);
  useEffect(() => {
    if (unit !== "fiat" || !rate || sats === lastEmitted.current) return;
    const n = Number(sats);
    setFiatText(n > 0 ? plainFiat(satsToFiat(n, rate), currency) : "");
  }, [sats, unit, rate, currency]);
  // A rate tick while the user's own fiat amount stands: the fiat text is what
  // they meant (as in the sheets), so the sats follow it at the new rate.
  useEffect(() => {
    if (unit !== "fiat" || !rate || !fiatText || sats !== lastEmitted.current) return;
    const n = Number(fiatText.replace(",", "."));
    const v = n > 0 ? String(fiatToSats(n, rate)) : "";
    if (v === sats) return;
    lastEmitted.current = v;
    onSatsChange(v);
    // Only the rate starts this; typing goes through setText.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rate]);

  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // After the step's own slide-in, so the keyboard is the last thing to move.
    const timer = window.setTimeout(() => inputRef.current?.focus(), 280);
    return () => window.clearTimeout(timer);
  }, []);

  const setText = (raw: string) => {
    if (unit === "sats") {
      const v = raw.replace(/\D/g, "").replace(/^0+/, "").slice(0, 15);
      lastEmitted.current = v;
      onSatsChange(v);
      return;
    }
    const cleaned = raw.replace(/[^\d.,]/g, "").replace(".", ",");
    const [whole, ...rest] = cleaned.split(",");
    const text = rest.length
      ? `${whole.replace(/^0+(?=\d)/, "")},${rest.join("").slice(0, 2)}`
      : whole.replace(/^0+(?=\d)/, "").slice(0, 12);
    setFiatText(text);
    const n = Number(text.replace(",", "."));
    const v = rate && n > 0 ? String(fiatToSats(n, rate)) : "";
    lastEmitted.current = v;
    onSatsChange(v);
  };

  const switchUnit = () => {
    if (!rate) return;
    hapticTap();
    if (unit === "sats") {
      const n = Number(sats);
      setFiatText(n > 0 ? plainFiat(satsToFiat(n, rate), currency) : "");
      // The sats were typed, the fiat text is only their rounded view: a rate
      // tick re-derives the text and never the sats.
      lastEmitted.current = null;
      onUnitChange("fiat");
    } else {
      onUnitChange("sats");
    }
  };

  const satsNum = Number(sats) || 0;
  const shown = unit === "sats" ? (sats ? fmt(satsNum) : "") : fiatText;
  const other = rate ? otherUnitText(unit, satsNum, rate, currency, fmt) : null;
  return (
    <AmountLine
      shown={shown}
      unitLabel={unit === "sats" ? unitName() : CURRENCY_SYMBOLS[currency]}
      other={other}
      onSwitch={rate ? switchUnit : undefined}
      onText={setText}
      inputMode={unit === "sats" ? "numeric" : "decimal"}
      over={over}
      label={label}
      boxRef={amountRef}
      inputRef={inputRef}
      onEnter={onSubmit}
      enterKeyHint="go"
    />
  );
}

function plainFiat(amount: number, currency: FiatCurrency): string {
  return amount.toFixed(currency === "czk" ? 0 : 2).replace(".", ",");
}

// "dnes", "včera", a weekday within the week, else the date.
export function shortDay(at: number, lang: "cs" | "en", t: (cs: string) => string, now: number = Date.now()): string {
  const day = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days <= 0) return t("dnes");
  if (days === 1) return t("včera");
  const locale = localeFor(lang);
  if (days < 7) return new Date(at).toLocaleDateString(locale, { weekday: "short" });
  return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "numeric" });
}

// Middle-truncated address for a sub line.
export function shortAddress(value: string): string {
  return value.length <= 16 ? value : `${value.slice(0, 8)}…${value.slice(-6)}`;
}
