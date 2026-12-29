import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties } from "react";
import { QRCodeSVG } from "qrcode.react";
import Avatar from "../components/Avatar";
import { useCopyLink } from "../components/sheet/ShareLink";
import { BackGlyph } from "../components/ui/glyphs";
import type { FiatCurrency } from "../lib/currency";
import { currentLocale, getLang, tf, useLang, useT } from "../lib/i18n";
import { NAME_DOMAIN } from "../lib/names/handle";
import { payName } from "./path";
import { lookupName, type LookupOutcome } from "../lib/names/names";
import { fetchBtcRates, formatFiat, formatFiatParts, satsToFiat } from "../lib/price";
import { decodeBolt11Expiry } from "../lib/send/destination";
import { buildRequestUrl, generateRequestId } from "../lib/send/paymentRequest";
import {
  TIP_MAX_SATS,
  TIP_MIN_SATS,
  parseTipAmount,
  requestTipInvoice,
  satsForFiat,
  shouldAskVerify,
  tipPaidMarker,
  tipSettled,
  type TipInvoice,
} from "../lib/names/tipInvoice";

// Standalone page for sending a named Spendrr user a Lightning payment
// (spendrr.app/tip/<name>, /donate): one card with the recipient fixed on top,
// the amount in the payer's unit throughout, an optional message (LUD-12
// comment), the invoice action chosen by device and an expired-invoice state.
// It never touches a wallet or the SDK; the invoice comes from the same LNURL
// callback any Lightning wallet uses, so the Worker's limiters and ledger caps
// apply as for any payer. A browser that holds a Spendrr wallet is offered the
// app's own request page (/r#…) instead.

// Gaps between settlement checks: quick while a payer is most likely paying,
// then slower. A hidden tab does not ask at all and checks once on return.
// A check reads the paid marker on the CDN (no Worker request); when to also
// ask verify is shouldAskVerify's call (tipInvoice.ts). Checks stop at the
// invoice's own expiry, or after POLL_GIVE_UP_MS when it carries none.
const POLL_STEPS_MS = [2000, 2000, 3000, 3000, 5000];
const POLL_GIVE_UP_MS = 10 * 60 * 1000;
const MAX_NOTE = 140; // worker/lnurl.ts MAX_COMMENT_CHARS
const COUNTDOWN_FROM_MS = 2 * 60 * 1000;
const MAX_AMOUNT_CHARS = 7; // digits and the decimal separator, spaces not counted

type Unit = FiatCurrency | "sat";
const UNITS: Unit[] = ["czk", "eur", "usd", "sat"];
const START: Record<Unit, string> = { eur: "5", czk: "100", usd: "5", sat: "5000" };
const PRESETS: Record<Unit, string[]> = {
  eur: ["2", "5", "20"],
  czk: ["50", "100", "500"],
  usd: ["2", "5", "20"],
  sat: ["1000", "5000", "21000"],
};
const unitLabel = (u: Unit) => (u === "sat" ? "sats" : u.toUpperCase());

// A whole amount on a shortcut, the symbol where the language puts it: "€5", "5 €".
function shortAmount(n: number, unit: Unit): string {
  const num = n.toLocaleString(currentLocale());
  if (unit === "sat") return num;
  const { symbol, symbolFirst } = formatFiatParts(n, unit);
  if (!symbolFirst) return `${num}\u00a0${symbol}`;
  return /\p{L}$/u.test(symbol) ? `${symbol}\u00a0${num}` : `${symbol}${num}`;
}

const quoted = (note: string) => (getLang() === "cs" ? `„${note}“` : `“${note}”`);

// The payer's currency. A Spendrr user's own setting wins; otherwise the browser decides:
// Czech language or a Prague clock is CZK, an American clock is USD, the rest EUR.
// The clock, not "en-US": plenty of Europeans run an en-US browser.
function payerFiat(): FiatCurrency {
  const saved = localStorage.getItem("btc-wallet-currency"); // src/lib/currency.ts STORAGE_KEY
  if (saved === "eur" || saved === "usd" || saved === "czk") return saved;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  if (tz === "Europe/Prague" || langs.some((l) => l.toLowerCase().startsWith("cs"))) return "czk";
  if (tz.startsWith("America/")) return "usd";
  return "eur";
}

// Same origin as the app: a stored vault means this browser has a Spendrr wallet.
// Presence only, never read (keys from src/lib/vault/crypto.ts and deviceVault.ts).
function browserHasWallet(): boolean {
  return !!(localStorage.getItem("btc-wallet-vault") || localStorage.getItem("btc-wallet-device-vault"));
}

// alt: the amount in the other unit ("≈ 5 263 sats", or the fiat value when paying in sat).
type Shown = { value: string; unit: Unit; sats: number; note: string; alt: string | null };
type Live = { invoice: TipInvoice; expiresAt: number | null };
type Step = { kind: "pick" } | { kind: "loading" } | { kind: "invoice"; shown: Shown; live: Live; paid: boolean };

// Thousands grouped; the state keeps the bare digits. A comma only where it cannot be a decimal one, so in sats and
// not in Czech: whoever types "0,5" in English means a half, and money keeps the space.
function groupAmount(raw: string, wholeOnly: boolean): string {
  const i = raw.search(/[.,]/);
  const whole = i === -1 ? raw : raw.slice(0, i);
  const separator = wholeOnly && getLang() !== "cs" ? "," : "\u00a0";
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, separator) + (i === -1 ? "" : raw.slice(i));
}

// What of the field's text is the amount itself, not the grouping.
const amountChars = (text: string, wholeOnly: boolean) => (text.match(wholeOnly ? /[0-9]/g : /[0-9.,]/g) ?? []).length;

// Caret position in the grouped text after `kept` digits or separators.
function caretAfter(grouped: string, kept: number, wholeOnly: boolean): number {
  for (let i = 0; i < grouped.length; i++) if (amountChars(grouped.slice(0, i), wholeOnly) === kept) return i;
  return grouped.length;
}

// Digits only, plus one decimal separator for money. No leading zeros ("007" is 7),
// but a lone "0" and "0,5" stay.
function cleanAmount(raw: string, wholeOnly: boolean): string {
  const kept = raw.replace(wholeOnly ? /[^0-9]/g : /[^0-9.,]/g, "").replace(/^0+(?=\d)/, "");
  if (wholeOnly) return kept;
  const i = kept.search(/[.,]/);
  return i === -1 ? kept : kept.slice(0, i + 1) + kept.slice(i + 1).replace(/[.,]/g, "");
}

// A typed "5,0" still selects the "5" preset.
function sameAmount(typed: string, preset: string): boolean {
  const n = Number(typed.replace(",", "."));
  return typed !== "" && Number.isFinite(n) && n === Number(preset);
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={open ? "is-open" : ""}>
      <path d="M7 10l5 5 5-5" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function HeartIcon() {
  return (
    <svg viewBox="1 3 22 19" aria-hidden="true">
      <path d="M12 20.5s-7.5-4.6-9.3-9.2C1.5 8 3.4 5 6.6 5c2 0 3.6 1.1 5.4 3.1C13.8 6.1 15.4 5 17.4 5c3.2 0 5.1 3 3.9 6.3-1.8 4.6-9.3 9.2-9.3 9.2z" />
    </svg>
  );
}

function Primary(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...props} className={`tn-cta${props.className ? ` ${props.className}` : ""}`} />;
}

// The app's mark of a payment that arrived (StatusMark in sheet/PaySheet.tsx, which would bring the whole sheet here).
function PaidMark() {
  return (
    <svg className="tn-mark" viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="28" pathLength="1" />
      <path d="M20 33.5l8 8 16-17" pathLength="1" />
    </svg>
  );
}

export default function TipPage({ name }: { name: string }) {
  const t = useT();
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t("Spendrr: poslat bitcoin");
  }, [lang, t]);
  // Set by the flow while an invoice is open: the card then offers a way back.
  // A function passed straight to setState would be run as an updater, so it is wrapped.
  const [back, setBack] = useState<(() => void) | null>(null);
  const offerBack = useCallback((fn: (() => void) | null) => setBack(() => fn), []);
  const [result, setResult] = useState<LookupOutcome | null>(null);
  const [why, setWhy] = useState(false);
  const [paid, setPaid] = useState(false);

  // The name the invoice is asked from; differs from `name` only for an alias (see path.ts).
  const payAs = payName(name);
  useEffect(() => {
    if (!payAs) return;
    let cancelled = false;
    lookupName(payAs).then((r) => {
      if (!cancelled) setResult(r);
    });
    return () => {
      cancelled = true;
    };
  }, [payAs]);

  const ready = result?.kind === "found" && result.lnAddress ? result : null;
  // An alias (/donate) is not a person: a heart instead of the holder's avatar.
  const isAlias = payAs !== name;

  return (
    <div className="tn">
      <header className="tn-top">
        <a className="tn-brand" href="/learn" aria-label="Spendrr">
          Spend<span className="tn-r tn-r1">r</span>
          <span className="tn-r tn-r2">r</span>
        </a>
        <a className="tn-toplink" href="/learn">
          {t("Co je Spendrr?")}
        </a>
      </header>

      <main className="tn-main">
        <section className="tn-card">
          {back && (
            <button type="button" className="tn-back" onClick={back} aria-label={t("Jiná částka")}>
              <BackGlyph />
            </button>
          )}

          <div className="tn-who">
            {(isAlias || ready) && (
              <span className={`tn-avatar${isAlias ? " is-heart" : ""}`}>
                {isAlias ? <HeartIcon /> : <Avatar seed={ready!.address} photo={ready!.photo} size={64} />}
              </span>
            )}
            <h1 className="tn-name">
              {name || t("Poslat bitcoin")}
              {name && <span className="tn-domain">@{NAME_DOMAIN}</span>}
            </h1>
          </div>

          {ready ? (
            <>
              <Flow payAs={ready.name} address={ready.address} onBackChange={offerBack} onPaidChange={setPaid} />
              {/* A note on trust before paying; after it, noise. */}
              {!paid && (
                <p className="tn-foot">
                  {t("Spendrr platbu jen přepošle a nedrží ji.")}{" "}
                  {why ? (
                    <span className="tn-foot-more">{t("Vidí ale částku a vzkaz.")}</span>
                  ) : (
                    <button type="button" className="tn-foot-why" onClick={() => setWhy(true)}>
                      {t("Víc")}
                    </button>
                  )}
                </p>
              )}
            </>
          ) : (
            // A name nobody holds is most likely a typo in the link; a name without Lightning is a real name that cannot be paid here.
            <p className="tn-note">
              {!name || result?.kind === "absent"
                ? t("Takové jméno nikdo nemá. Zkontroluj překlepy.")
                : result === null
                  ? t("Načítám…")
                  : result.kind === "error"
                    ? t("Jméno se nepodařilo načíst.")
                    : t("Tahle adresa nepřijímá Lightning platby.")}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}

function Flow({
  payAs,
  address,
  onBackChange,
  onPaidChange,
}: {
  payAs: string;
  address: string;
  onBackChange: (back: (() => void) | null) => void;
  onPaidChange: (paid: boolean) => void;
}) {
  const t = useT();
  const [startFiat] = useState(payerFiat);
  const [hasWallet] = useState(browserHasWallet);
  const [step, setStep] = useState<Step>({ kind: "pick" });
  const [unit, setUnit] = useState<Unit>(startFiat);
  const [amount, setAmount] = useState(START[startFiat]);
  // The fiat a sat amount is shown in: the last one the payer picked.
  const [lastFiat, setLastFiat] = useState<FiatCurrency>(startFiat);
  const [note, setNote] = useState("");
  const [pickingUnit, setPickingUnit] = useState(false);
  const [rates, setRates] = useState<Awaited<ReturnType<typeof fetchBtcRates>> | null>(null);
  const [ratesFailed, setRatesFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Regrouping rewrites the field; put the caret back after the same digit.
  const pendingCaret = useRef<{ kept: number; wholeOnly: boolean } | null>(null);
  // A long amount ("1 000 000 sats") shrinks to fit the row instead of being clipped.
  const amountRow = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState(1);
  const fitRef = useRef(1);
  const refit = useCallback(() => {
    const row = amountRow.current;
    const num = ghost.current;
    const unitEl = row?.querySelector(".tn-unit");
    if (!row || !num || !row.parentElement) return;
    // The text's own width (a Range), not the box: the box is already squeezed to the row.
    const text = document.createRange();
    text.selectNodeContents(num);
    const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
    // 12 px spare: the caret and the field's own edge need a little air.
    const room = row.parentElement.clientWidth - (unitEl ? unitEl.getBoundingClientRect().width + gap : 0) - 12;
    const natural = text.getBoundingClientRect().width / fitRef.current;
    const next = Math.min(1, Math.max(0.5, room / natural));
    if (Math.abs(next - fitRef.current) > 0.01) {
      fitRef.current = next;
      setFit(next);
    }
  }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (pendingCaret.current === null || !el) return;
    const at = caretAfter(el.value, pendingCaret.current.kept, pendingCaret.current.wholeOnly);
    pendingCaret.current = null;
    el.setSelectionRange(at, at);
  }, [amount]);
  useLayoutEffect(refit, [amount, unit, step.kind, refit]);
  useEffect(() => {
    addEventListener("resize", refit);
    return () => removeEventListener("resize", refit);
  }, [refit]);

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    let cancelled = false;
    fetchBtcRates().then(
      (r) => !cancelled && setRates(r),
      () => !cancelled && setRatesFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Without a price the page still works in sats; the fiat units just step aside.
  const units = ratesFailed ? (["sat"] as Unit[]) : UNITS;
  const activeUnit: Unit = ratesFailed ? "sat" : unit;
  const wholeOnly = activeUnit === "sat";
  const sats = activeUnit === "sat" ? parseTipAmount(amount) : rates ? satsForFiat(amount, rates[activeUnit]) : null;
  const alt =
    sats === null
      ? null
      : activeUnit !== "sat"
        ? `≈ ${sats.toLocaleString(currentLocale())} sats`
        : rates
          ? `≈ ${formatFiat(satsToFiat(sats, rates[lastFiat]), lastFiat)}`
          : null;

  // Paid has its own "Poslat znovu", so the corner back is only for an open invoice.
  const invoiceOpen = step.kind === "invoice" && !step.paid;
  useEffect(() => {
    onBackChange(invoiceOpen ? () => setStep({ kind: "pick" }) : null);
    return () => onBackChange(null);
  }, [invoiceOpen, onBackChange]);
  const isPaid = step.kind === "invoice" && step.paid;
  useEffect(() => onPaidChange(isPaid), [isPaid, onPaidChange]);

  const create = async (shown: Shown) => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setError(null);
    setStep({ kind: "loading" });
    const r = await requestTipInvoice(payAs, shown.sats, ctl.signal, shown.note || undefined);
    if (ctl.signal.aborted) return;
    if (!r.ok) {
      setError(t(r.reason ?? "Fakturu se nepodařilo vytvořit."));
      setStep({ kind: "pick" });
      return;
    }
    const live = { invoice: r.invoice, expiresAt: decodeBolt11Expiry(r.invoice.pr) };
    setStep({ kind: "invoice", shown, live, paid: false });
  };

  if (step.kind === "invoice") {
    return (
      <InvoiceView
        shown={step.shown}
        live={step.live}
        paid={step.paid}
        onPaid={() => setStep({ ...step, paid: true })}
        onRenew={() => void create(step.shown)}
        onAgain={() => setStep({ kind: "pick" })}
      />
    );
  }

  const busy = step.kind === "loading";
  const outOfRange = amount !== "" && sats === null && (activeUnit === "sat" || rates !== null);
  // The allowed range in the unit the visitor is typing, not always in sats.
  const rangeText =
    activeUnit === "sat" || !rates
      ? `${TIP_MIN_SATS.toLocaleString(currentLocale())} ${t("až")} ${TIP_MAX_SATS.toLocaleString(currentLocale())} sats`
      : `${formatFiat(satsToFiat(TIP_MIN_SATS, rates[activeUnit]), activeUnit)} ${t("až")} ${formatFiat(
          satsToFiat(TIP_MAX_SATS, rates[activeUnit]),
          activeUnit,
        )}`;
  const shown: Shown | null = sats === null ? null : { value: amount, unit: activeUnit, sats, note: note.trim(), alt };
  // Pays the holder's Ark address through the app's own request page (/r#…), which unlocks and pays.
  const spendrrHref = shown
    ? buildRequestUrl(location.origin, {
        address,
        amountSats: shown.sats,
        note: shown.note || undefined,
        id: generateRequestId(),
      })
    : undefined;

  return (
    <form
      className="tn-body"
      onSubmit={(e) => {
        e.preventDefault();
        if (shown && !hasWallet) void create(shown);
      }}
    >
      <div
        ref={amountRow}
        className="tn-amount"
        style={{ "--amt-fit": fit } as CSSProperties}
        onClick={() => input.current?.focus()}
      >
        <span className="tn-amount-field">
          <span ref={ghost} className="tn-amount-ghost" aria-hidden="true">
            {groupAmount(amount, wholeOnly) || "0"}
          </span>
          <input
            ref={input}
            className="tn-amount-input"
            type="text"
            inputMode={activeUnit === "sat" ? "numeric" : "decimal"}
            autoComplete="off"
            spellCheck={false}
            value={groupAmount(amount, wholeOnly)}
            placeholder="0"
            onChange={(e) => {
              const el = e.target;
              const kept = amountChars(el.value.slice(0, el.selectionStart ?? el.value.length), wholeOnly);
              const next = cleanAmount(el.value, wholeOnly).slice(0, MAX_AMOUNT_CHARS);
              pendingCaret.current = { kept: Math.min(kept, next.length), wholeOnly };
              setAmount(next);
              setError(null);
            }}
            aria-label={t("Částka")}
            disabled={busy}
          />
        </span>
        {units.length > 1 ? (
          <button
            type="button"
            className="tn-unit"
            aria-expanded={pickingUnit}
            aria-label={t("Měna")}
            onClick={(e) => {
              e.stopPropagation();
              setPickingUnit((v) => !v);
            }}
            disabled={busy}
          >
            {unitLabel(activeUnit)}
            <Chevron open={pickingUnit} />
          </button>
        ) : (
          <span className="tn-unit is-fixed">{unitLabel("sat")}</span>
        )}
      </div>

      <p className={`tn-sub${outOfRange ? " is-warn" : ""}`}>{alt !== null ? alt : outOfRange ? rangeText : " "}</p>

      {/* One row: amount shortcuts, or the units while the unit is being picked. */}
      <div className="tn-presets" role={pickingUnit ? "group" : undefined}>
        {pickingUnit
          ? units.map((u) => (
              <button
                key={u}
                type="button"
                className={`tn-chip${u === activeUnit ? " is-on" : ""}`}
                aria-pressed={u === activeUnit}
                onClick={() => {
                  if (u !== activeUnit) {
                    setUnit(u);
                    if (u !== "sat") setLastFiat(u);
                    setAmount(START[u]);
                  }
                  setPickingUnit(false);
                  setError(null);
                }}
              >
                {unitLabel(u)}
              </button>
            ))
          : PRESETS[activeUnit].map((p) => (
              <button
                key={p}
                type="button"
                className={`tn-chip${sameAmount(amount, p) ? " is-on" : ""}`}
                aria-pressed={sameAmount(amount, p)}
                disabled={busy}
                onClick={() => {
                  setAmount(p);
                  setError(null);
                }}
              >
                {shortAmount(Number(p), activeUnit)}
              </button>
            ))}
      </div>

      <label className={`tn-msg${note.length > MAX_NOTE - 30 ? " has-count" : ""}`}>
        <input
          className="tn-msg-input"
          type="text"
          value={note}
          maxLength={MAX_NOTE}
          placeholder={t("Vzkaz (nepovinné)")}
          onChange={(e) => setNote(e.target.value)}
          disabled={busy}
          aria-label={t("Vzkaz")}
        />
        {note.length > MAX_NOTE - 30 && <span className="tn-msg-count">{MAX_NOTE - note.length}</span>}
      </label>

      {error && <p className="tn-error">{error}</p>}

      {hasWallet ? (
        <>
          <a
            className={`tn-cta${shown ? "" : " is-disabled"}`}
            href={spendrrHref}
            aria-disabled={!shown}
          >
            {t("Zaplatit ve Spendrru")}
          </a>
          <button type="button" className="tn-textlink" disabled={busy || !shown} onClick={() => shown && void create(shown)}>
            {busy ? t("Načítám…") : t("Jinou peněženkou")}
          </button>
        </>
      ) : (
        <Primary type="submit" disabled={busy || !shown}>
          {busy ? t("Načítám…") : t("Poslat")}
        </Primary>
      )}
    </form>
  );
}

// A typed fiat amount as shown: the Czech comma only in Czech.
function shownDecimal(value: string): string {
  return getLang() === "cs" ? value.replace(".", ",") : value;
}

function ShownAmount({ shown }: { shown: Shown }) {
  const value = shown.unit !== "sat" ? shownDecimal(shown.value) : shown.sats.toLocaleString(currentLocale());
  return (
    <div className="tn-shown">
      <p className="tn-shown-main">
        {value}
        <span className="tn-shown-unit">{unitLabel(shown.unit)}</span>
      </p>
      {shown.alt && <p className="tn-sats">{shown.alt}</p>}
    </div>
  );
}

// Paid and expired end the same way: a headline, then one quiet line with the
// amount and its other unit, then the message.
function EndDetails({ shown }: { shown: Shown }) {
  return (
    <>
      <p className="tn-end-amount">
        {shown.unit === "sat" ? shown.sats.toLocaleString(currentLocale()) : shownDecimal(shown.value)} {unitLabel(shown.unit)}
        {shown.alt && <span className="tn-end-alt">{shown.alt}</span>}
      </p>
      {shown.note && <p className="tn-quote">{quoted(shown.note)}</p>}
    </>
  );
}

// The payer's message under the amount, so they see it goes with the payment.
function NoteLine({ note }: { note: string }) {
  return note ? <p className="tn-note-line">{quoted(note)}</p> : null;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function InvoiceView({
  shown,
  live,
  paid,
  onPaid,
  onRenew,
  onAgain,
}: {
  shown: Shown;
  live: Live;
  paid: boolean;
  onPaid: () => void;
  onRenew: () => void;
  onAgain: () => void;
}) {
  const t = useT();
  const { invoice, expiresAt } = live;
  const { copied, copy } = useCopyLink(invoice.pr);
  // Phone: the wallet is on this device. Computer: the wallet is on a phone.
  const [isPhone] = useState(() => matchMedia("(pointer: coarse)").matches);
  const now = useNow(!paid && expiresAt !== null);
  const left = expiresAt === null ? null : expiresAt - now;
  const expired = !paid && left !== null && left <= 0;
  const onPaidRef = useRef(onPaid);
  useEffect(() => {
    onPaidRef.current = onPaid;
  }, [onPaid]);

  useEffect(() => {
    if (paid || expired || !invoice.verify) return;
    const verify = invoice.verify;
    const ctl = new AbortController();
    const started = Date.now();
    const stopAt = expiresAt ?? started + POLL_GIVE_UP_MS;
    let step = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let inFlight = false;
    let lastVerify = started;
    const schedule = () => {
      timer = setTimeout(() => void check(), POLL_STEPS_MS[Math.min(step, POLL_STEPS_MS.length - 1)]);
      step += 1;
    };
    const check = async () => {
      if (done) return;
      if (Date.now() > stopAt) return;
      if (document.hidden || inFlight) return; // visibilitychange resumes
      inFlight = true;
      const settled = await (async () => {
        const marker = await tipPaidMarker(verify, ctl.signal);
        if (marker === "paid") return true;
        if (!shouldAskVerify(marker, Date.now(), lastVerify)) return false;
        lastVerify = Date.now();
        return tipSettled(verify, ctl.signal);
      })().finally(() => {
        inFlight = false;
      });
      if (done || ctl.signal.aborted) return;
      if (settled) {
        done = true;
        onPaidRef.current();
        return;
      }
      schedule();
    };
    const onVisible = () => {
      if (document.hidden || done) return;
      clearTimeout(timer);
      void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    schedule();
    return () => {
      done = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      ctl.abort();
    };
  }, [invoice.verify, expiresAt, paid, expired]);

  if (paid) {
    return (
      <div className="tn-body tn-end">
        <PaidMark />
        <p className="tn-end-title">{t("Zaplaceno")}</p>
        <EndDetails shown={shown} />
        <button type="button" className="tn-textlink tn-end-again" onClick={onAgain}>
          {t("Poslat znovu")}
        </button>
      </div>
    );
  }

  if (expired) {
    return (
      <div className="tn-body tn-end">
        <p className="tn-end-title">{t("Faktura vypršela.")}</p>
        <EndDetails shown={shown} />
        <Primary onClick={onRenew} className="tn-end-again">
          {t("Vytvořit novou")}
        </Primary>
      </div>
    );
  }

  const mmss =
    left !== null && left < COUNTDOWN_FROM_MS
      ? `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}`
      : null;
  // No "waiting" line: the card turns to "Zaplaceno" by itself. Only the last minutes are worth saying.
  const status = mmss && <p className="tn-wait">{tf(t("Platí ještě {t}"), { t: mmss })}</p>;
  const qr = (
    <div className={`tn-qr${isPhone ? " is-small" : ""}`}>
      <QRCodeSVG value={`lightning:${invoice.pr.toUpperCase()}`} size={256} />
    </div>
  );

  // Phone: opening the wallet is the action and the QR is the fallback.
  // Computer: the QR is the action and the links are the fallback.
  return isPhone ? (
    <div className="tn-body">
      <ShownAmount shown={shown} />
      <NoteLine note={shown.note} />
      <a className="tn-cta" href={`lightning:${invoice.pr}`}>
        {t("Otevřít v peněžence")}
      </a>
      {status}
      <p className="tn-or">{t("nebo naskenuj z jiného telefonu")}</p>
      {qr}
      <button type="button" className="tn-textlink" onClick={copy}>
        {copied ? t("Zkopírováno") : t("Kopírovat fakturu")}
      </button>
    </div>
  ) : (
    <div className="tn-body">
      <ShownAmount shown={shown} />
      <NoteLine note={shown.note} />
      {qr}
      <p className="tn-scan">{t("Naskenuj v Lightning peněžence")}</p>
      {status}
      <div className="tn-links">
        <button type="button" className="tn-textlink" onClick={copy}>
          {copied ? t("Zkopírováno") : t("Kopírovat fakturu")}
        </button>
        <a className="tn-textlink" href={`lightning:${invoice.pr}`}>
          {t("Otevřít v peněžence")}
        </a>
      </div>
    </div>
  );
}
