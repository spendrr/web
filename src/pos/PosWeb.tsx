import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import type { LightningInvoice } from "@secondts/bark";
import { words } from "../components/headlineWords";
import PosPanel from "../components/PosPanel";
import type { PendingReceive } from "../components/Dashboard";
import { describeError, onErrorToast } from "../lib/appErrors";
import { getThemePreference, setThemePreference, type ThemePreference } from "../lib/ui/theme";
import { getFiatCurrency, setFiatCurrency, type FiatCurrency } from "../lib/currency";
import { getLang, setLang, useLang, useT, type Lang } from "../lib/i18n";
import { NAME_DOMAIN } from "../lib/names/handle";
import { lookupName } from "../lib/names/names";
import { requestTipInvoice, shouldAskVerify, tipPaidMarker, tipSettled, TIP_MAX_SATS, TIP_MIN_SATS } from "../lib/names/tipInvoice";
import { usePosWideLayout } from "../lib/pos/posLayout";
import { parsePosName } from "../lib/pos/posName";
import { ownerChanged } from "../lib/pos/posOwner";
import { forgetTill, loadInvoice, saveInvoice } from "../lib/pos/posStore";
import { fetchBtcRates } from "../lib/price";
import type { WalletClient } from "../lib/wallet/bark";

// The till as its own page with no wallet. The merchant names a @handle, every sale asks that Lightning
// address for an invoice (as the tip page does) and watches for its paid marker. PosPanel is the app's own,
// unchanged: it only ever calls wallet.bolt11Invoice().

const NAME_KEY = "spendrr-pos-name";
// The address the name pointed at when the merchant confirmed it (posOwner.ts).
const ADDRESS_KEY = "spendrr-pos-address";
// A price older than this is not charged by.
const RATE_MAX_AGE_MS = 10 * 60_000;
// A sale's price is that of the moment it was charged, so the QR is not left up for long.
const INVOICE_SHOWN_MS = 15 * 60_000;
const CHANGED = "Jméno se změnilo. Ověř ho znovu.";
const CURRENCIES: FiatCurrency[] = ["czk", "eur", "usd"];
const LANGS: [Lang, string][] = [
  ["en", "English"],
  ["cs", "Čeština"],
];
const THEMES: [ThemePreference, string][] = [
  ["system", "Systém"],
  ["light", "Světlý"],
  ["dark", "Tmavý"],
];
// The dev server is a demo unless asked for ?live: no network, the invoice is fake and a button pays it, so trying
// the till out never makes a real invoice. Never in a build, where a demo would show a merchant "paid" for money
// that never came.
const DEMO = import.meta.env.DEV && !new URLSearchParams(location.search).has("live");
// "neutral": something the merchant did on purpose, not an error.
const TOAST_ICONS = {
  success: "M5 12.5l4.5 4.5L19 7.5",
  danger: "M12 6.5v7M12 17.5v.01",
  neutral: "M7 7l10 10M17 7L7 17",
};
// A request that hangs would stop the watch for good.
const POLL_TIMEOUT_MS = 10_000;

// The till's own first currency follows the language; the wallet's default stays EUR (currency.ts).
function initialCurrency(): FiatCurrency {
  if (localStorage.getItem("btc-wallet-currency") === null && getLang() === "cs") setFiatCurrency("czk");
  return getFiatCurrency();
}

type Invoice = LightningInvoice & { verify: string | null; expiresAt: number };

function tillWallet(name: string, address: string, onChanged: () => void): WalletClient {
  const bolt11Invoice = async ({ amountSats, description }: { amountSats: number; description?: string }) => {
    // Fixed sentences, so they are translation keys.
    if (amountSats < TIP_MIN_SATS) throw new Error("Nejméně 100 sats.");
    if (amountSats > TIP_MAX_SATS) throw new Error("Nejvýše 7 000 000 sats.");
    if (DEMO) {
      const paymentHash = crypto.randomUUID().replaceAll("-", "");
      return { invoice: `lnbc1demo${paymentHash}`, paymentHash, amountSats, verify: null, expiresAt: Date.now() + INVOICE_SHOWN_MS };
    }
    if (ownerChanged(await lookupName(name), address)) {
      onChanged();
      throw new Error(CHANGED);
    }
    const r = await requestTipInvoice(name, amountSats, undefined, description?.slice(0, 140));
    if (!r.ok) throw new Error(r.reason ?? "Fakturu se nepodařilo vytvořit.");
    const paymentHash = r.invoice.verify?.split("/").pop() ?? r.invoice.pr;
    // A QR the till cannot watch would be paid and never turn to "paid".
    if (!r.invoice.verify) throw new Error("Fakturu se nepodařilo vytvořit.");
    return { invoice: r.invoice.pr, paymentHash, amountSats, verify: r.invoice.verify, expiresAt: Date.now() + INVOICE_SHOWN_MS };
  };
  return { bolt11Invoice } as unknown as WalletClient;
}

export default function PosWeb() {
  const [till, setTill] = useState(() => {
    const name = localStorage.getItem(NAME_KEY);
    const address = localStorage.getItem(ADDRESS_KEY);
    return name && (address || DEMO) ? { name, address: address ?? "" } : null;
  });
  const [changed, setChanged] = useState(false);
  const t = useT();
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t("Spendrr: pokladna");
  }, [lang, t]);
  const forget = useCallback(() => {
    localStorage.removeItem(NAME_KEY);
    localStorage.removeItem(ADDRESS_KEY);
    forgetTill();
    setTill(null);
  }, []);
  // The receipt stays: the same merchant confirms the name again and charges it.
  const onChanged = useCallback(() => {
    // An invoice already shown pays the old owner.
    saveInvoice(null);
    setChanged(true);
    setTill(null);
  }, []);
  if (!till) {
    return (
      <NameForm
        notice={changed ? CHANGED : null}
        onDone={(name, address) => {
          localStorage.setItem(NAME_KEY, name);
          localStorage.setItem(ADDRESS_KEY, address);
          setChanged(false);
          setTill({ name, address });
        }}
      />
    );
  }
  return <Till name={till.name} address={till.address} onForget={forget} onChanged={onChanged} />;
}

function NameForm({ notice, onDone }: { notice: string | null; onDone: (name: string, address: string) => void }) {
  const t = useT();
  const [value, setValue] = useState("");
  const lang = useLang();
  const line1 = t("Přijímej bitcoin");
  const line2 = t("ve svém podniku.");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(notice);
  // A registered name waiting for the merchant to confirm it is theirs.
  const [confirm, setConfirm] = useState<{ name: string; address: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (confirm) return onDone(confirm.name, confirm.address);
    const parsed = parsePosName(value);
    if (!parsed.ok) {
      if (parsed.problem === "foreign") setError("Jen adresy @spendrr.app.");
      return;
    }
    const { name } = parsed;
    if (DEMO) return setConfirm({ name, address: "" });
    setBusy(true);
    const found = await lookupName(name);
    setBusy(false);
    if (found.kind === "found" && found.lnAddress) return setConfirm({ name, address: found.address });
    setError(
      found.kind === "error"
        ? "Nepodařilo se ověřit. Zkus znovu."
        : found.kind === "found"
          ? "Jméno nemá Lightning adresu."
          : "Takové jméno není.",
    );
  };
  return (
    <form className={`wl posw-start${lang === "en" ? " is-en" : ""}`} onSubmit={(e) => void submit(e)}>
      <div className="wl-top">
        <span className="posw-logo">
          <span className="wordmark wl-mark">
            Spend
            <span className="accent-r r1">r</span>
            <span className="accent-r r2">r</span>
          </span>
          <span className="posw-logo-rule" aria-hidden="true" />
          <span className="posw-logo-pos">POS</span>
        </span>
      </div>

      <div className="wl-main">
        <h1 className="wl-title">
          <span className="wl-line">{words(line1, 0)}</span>
          <span className="wl-line wl-accent">
            <span className="wl-rule">{words(line2, line1.split(" ").length)}</span>
          </span>
        </h1>
      </div>

      <div className="posw-entry">
        {/* Keyed: without it React turns the Back button into the submit button under the finger, and the same
            click sends the form and comes straight back here. */}
        {confirm ? (
          <Fragment key="confirm">
            <span className="posw-confirm-label">{t("Peníze budou chodit na")}</span>
            <strong className="posw-confirm-name">
              {confirm.name}@{NAME_DOMAIN}
            </strong>
            <button type="submit" className="primary">
              {t("Potvrdit")}
            </button>
            <button type="button" className="secondary" onClick={() => setConfirm(null)}>
              {t("Zpět")}
            </button>
          </Fragment>
        ) : (
          <Fragment key="name">
            <label htmlFor="posw-name">{t("Kam mají chodit peníze")}</label>
            <div className="posw-field">
              <input
                id="posw-name"
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
                placeholder={t("jméno")}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
              />
              <span aria-hidden="true">@{NAME_DOMAIN}</span>
            </div>
            {error && <p className="posw-error">{t(error)}</p>}
            <button type="submit" className="primary" disabled={busy || !value.trim()}>
              {t("Pokračovat")}
            </button>
          </Fragment>
        )}
      </div>
    </form>
  );
}

function Till({
  name,
  address,
  onForget,
  onChanged,
}: {
  name: string;
  address: string;
  onForget: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const wallet = useMemo(() => tillWallet(name, address, onChanged), [name, address, onChanged]);
  useEffect(() => {
    if (DEMO) return;
    void lookupName(name).then((found) => {
      if (ownerChanged(found, address)) onChanged();
    });
  }, [name, address, onChanged]);
  const wide = usePosWideLayout();
  const [rates, setRates] = useState<Record<FiatCurrency, number> | null>(null);
  const [pending, setPending] = useState<PendingReceive | null>(() => {
    const invoice = loadInvoice(window.location.origin);
    return invoice ? { kind: "lightning", invoice, status: "waiting" } : null;
  });
  useEffect(() => {
    saveInvoice(pending?.kind === "lightning" ? (pending.invoice as Invoice) : null);
  }, [pending]);
  const [managing, setManaging] = useState(false);
  const [currency, setCurrency] = useState<FiatCurrency>(initialCurrency);
  const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
  const [toast, setToast] = useState<{ text: string; tone: keyof typeof TOAST_ICONS } | null>(null);

  // A confirmation only answers a tap; an error has to be read.
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), toast.tone === "danger" ? 6000 : 1800);
    return () => window.clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    let at = 0;
    const dropStale = () => {
      if (Date.now() - at > RATE_MAX_AGE_MS) setRates(null);
    };
    const load = () =>
      void fetchBtcRates().then((r) => {
        at = Date.now();
        setRates(r);
      }, dropStale);
    // A tablet that slept holds an old price until the next answer.
    const wake = () => {
      if (document.hidden) return;
      dropStale();
      load();
    };
    load();
    const id = window.setInterval(load, 60_000);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);

  useEffect(
    () =>
      onErrorToast((e) => {
        if (e.type === "dismiss") setToast(null);
        else if (e.type === "notice") setToast({ text: e.text, tone: "success" });
        else setToast({ text: describeError(e.error, t, lang).text, tone: "danger" });
      }),
    [t, lang],
  );

  const markPaid = useCallback(() => {
    setPending((p) => (p?.kind === "lightning" ? { ...p, status: "paid" } : p));
  }, []);

  const [expired, setExpired] = useState<string | null>(null);

  // Marker on the CDN first, verify only as shouldAskVerify allows. Runs until paid or cancelled.
  const waiting = pending?.kind === "lightning" && pending.status === "waiting" ? (pending.invoice as Invoice) : null;
  useEffect(() => {
    const verify = waiting?.verify;
    if (!verify) return;
    const ctl = new AbortController();
    let timer = 0;
    let lastVerify = Date.now();
    const check = async () => {
      const round = new AbortController();
      const stop = () => round.abort();
      ctl.signal.addEventListener("abort", stop);
      const limit = window.setTimeout(stop, POLL_TIMEOUT_MS);
      const marker = await tipPaidMarker(verify, round.signal);
      let paid = marker === "paid";
      if (shouldAskVerify(marker, Date.now(), lastVerify)) {
        lastVerify = Date.now();
        paid = await tipSettled(verify, round.signal);
      }
      if (ctl.signal.aborted) return;
      // Past its time the invoice gets one last direct question, so that a payment just made is not thrown away.
      // No answer is not "unpaid": keep waiting until there is one.
      let gone = false;
      if (!paid && Date.now() >= waiting.expiresAt) {
        const answer = await fetch(verify, { signal: round.signal }).then(
          (r) => r.json() as Promise<{ settled?: unknown }>,
          () => null,
        ).catch(() => null);
        if (ctl.signal.aborted) return;
        paid = answer?.settled === true;
        gone = answer !== null && !paid;
      }
      window.clearTimeout(limit);
      ctl.signal.removeEventListener("abort", stop);
      if (paid) markPaid();
      else if (gone) setExpired(waiting.paymentHash);
      else timer = window.setTimeout(() => void check(), 2500);
    };
    void check();
    return () => {
      ctl.abort();
      window.clearTimeout(timer);
    };
  }, [waiting, markPaid]);

  return (
    <div className={`utility-hub-page utility-hub-page--pos posw-root${wide ? " utility-hub-page--pos-wide" : ""}`}>
      <PosPanel
        wallet={wallet}
        rates={rates}
        currency={currency}
        pendingReceive={pending}
        onInvoiceCreated={(invoice) => setPending({ kind: "lightning", invoice, status: "waiting" })}
        onCancelLightningWatch={() => setPending(null)}
        onInvoiceCopied={() => setToast({ text: t("Zkopírováno"), tone: "success" })}
        managing={managing}
        onManagingChange={setManaging}
        onCheckoutChange={() => {}}
        wide={wide}
        standalone={{
          owner: `@${name}`,
          expired,
          onCancelled: () => setToast({ text: t("Platba zrušena"), tone: "neutral" }),
          settings: (
            <>
              <div className="settings-row settings-row--inline">
                <div className="settings-row-label">{t("Měna")}</div>
                <div className="pill-toggle posw-toggle" role="group" aria-label={t("Měna")}>
                  {CURRENCIES.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={c === currency ? "active" : ""}
                      onClick={() => {
                        setFiatCurrency(c);
                        setCurrency(c);
                      }}
                    >
                      {c.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row settings-row--inline">
                <div className="settings-row-label">{t("Jazyk")}</div>
                <div className="pill-toggle posw-toggle" role="group" aria-label={t("Jazyk")}>
                  {LANGS.map(([value, label]) => (
                    <button key={value} type="button" className={value === lang ? "active" : ""} onClick={() => setLang(value)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row settings-row--inline">
                <div className="settings-row-label">{t("Vzhled")}</div>
                <div className="pill-toggle posw-toggle" role="group" aria-label={t("Vzhled")}>
                  {THEMES.map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={value === theme ? "active" : ""}
                      onClick={() => {
                        setThemePreference(value, { crossfade: false });
                        setTheme(value);
                      }}
                    >
                      {t(label)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row settings-row--inline">
                <div className="settings-item-text">
                  <span className="settings-row-label">{t("Peníze chodí na")}</span>
                  <span className="settings-item-sub">@{name}</span>
                </div>
                <button type="button" className="pos-pill" onClick={onForget}>
                  {t("Změnit")}
                </button>
              </div>
            </>
          ),
        }}
      />
      {DEMO && waiting && (
        <button type="button" className="posw-demo" onClick={markPaid}>
          DEMO: zaplatit
        </button>
      )}
      {/* The app's island toast (Dashboard.css), without its payment variants. */}
      {toast && (
        <div className="toast-island-wrap">
          <div className={`toast-island toast-island--${toast.tone}`} role="status" onClick={() => setToast(null)}>
            <span className="toast-island-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                <path d={TOAST_ICONS[toast.tone]} />
              </svg>
            </span>
            <span className="toast-island-message">{toast.text}</span>
          </div>
        </div>
      )}
    </div>
  );
}
