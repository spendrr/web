// Receive (v2): the Lightning address <name>@spendrr.app is the one thing on
// the screen, because every common wallet can pay it and the payer's wallet
// asks for the amount itself. Ark and on-chain sit in a quiet row at the
// bottom. Without a working address (none registered, switched off, or the
// service refusing invoices) Ark is the default.
//
// "+ Částka" on the default screen asks for an amount and shows a Lightning
// invoice for it instead, also while the address works: some payers
// (exchanges, merchants, wallets that cannot pay an address) need one.
//
// A payment to the address arrives as an Ark payment through the mailbox, so
// Dashboard's Ark watch sees it like any other and the screen dissolves the
// same way.
import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { LightningInvoice } from "@secondts/bark";
import type { WalletClient } from "../lib/wallet/bark";
import type { FiatCurrency } from "../lib/currency";
import { formatFiat, satsToFiat } from "../lib/price";
import { localeFor, useLang, useT } from "../lib/i18n";
import { NAME_DOMAIN } from "../lib/names/handle";
import { withTimeout } from "../lib/wallet/walletCall";
import { surfaceError } from "../lib/appErrors";
import { AmountField, useAmountEntry } from "./sheet/PaySheet";
import { TruncatedAddress } from "./TruncatedAddress";
import { OnchainIcon } from "./dashboard/icons";
import "./ActionMenu.css";
import "./ReceiveScreen.css";
import { Sats } from "./ui/Sats";

// "ln" is the Lightning address, "lightning" an invoice from this wallet.
export type ReceiveFormat = "ln" | "ark" | "lightning" | "onchain";

const NOTE_MAX = 140;
const INVOICE_TIMEOUT_MS = 20_000;

function useCopied(): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  return [
    copied,
    () => {
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    },
  ];
}

const ICON = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

function CopyIcon() {
  return (
    <svg {...ICON}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  );
}

function CopiedIcon() {
  return (
    <svg {...ICON}>
      <path d="m5.5 12.5 4 4 9-9.5" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg {...ICON}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg {...ICON}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

// Lightning and Ark in the format menu are Lucide's (ISC, https://lucide.dev)
// "zap" and "ship" from lucide-static 1.83.0, on its 24 grid with its 2 line.
// On-chain keeps the app's filled Bitcoin mark (dashboard/icons.tsx).
const LUCIDE = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

function LightningIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z" />
    </svg>
  );
}

function ArkIcon() {
  return (
    <svg {...LUCIDE}>
      <path d="M12 2v2" />
      <path d="M12 9.189V13" />
      <path d="M19 12V6a2 2 0 00-2-2H7a2 2 0 00-2 2v6" />
      <path d="M19.38 19A11.6 11.6 0 0021 13l-8.188-3.639a2 2 0 00-1.624 0L3 13.001a11.6 11.6 0 002.81 7.76" />
      <path d="M2 20c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1s1.2 1 2.5 1c2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1" />
    </svg>
  );
}

const FORMAT_ICON = { ln: <LightningIcon />, ark: <ArkIcon />, onchain: <OnchainIcon /> } as const;

function ChevronIcon() {
  return (
    <svg {...ICON}>
      <path d="m7 10 5 5 5-5" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg {...ICON}>
      <path d="M12 15V3M7 8l5-5 5 5" />
      <path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
    </svg>
  );
}

export default function ReceiveScreen({
  wallet,
  format,
  onFormatChange,
  lnName,
  lnServiceOk,
  onSetupAddress,
  address,
  addressError,
  onchainAddress,
  onRequestOnchainAddress,
  invoice,
  onInvoiceCreated,
  onCancelInvoice,
  rates,
  currency,
  onQrCopied,
  dissolving,
  formatPicker = "menu",
}: {
  wallet: WalletClient;
  format: ReceiveFormat;
  onFormatChange: (format: ReceiveFormat) => void;
  // The registered name, only while its Lightning address is switched on.
  lnName: string | null;
  lnServiceOk: boolean;
  onSetupAddress: () => void;
  address: string | null;
  addressError: string | null;
  onchainAddress: string | null;
  onRequestOnchainAddress: () => void;
  invoice: { invoice: LightningInvoice; status: "waiting" | "paid" } | null;
  onInvoiceCreated: (invoice: LightningInvoice) => void;
  onCancelInvoice: () => void;
  rates: Record<FiatCurrency, number> | null;
  currency: FiatCurrency;
  onQrCopied: () => void;
  dissolving: boolean;
  // Lab only while the two are compared: a segmented switch, or one quiet
  // button that opens a small menu.
  formatPicker?: "switch" | "menu";
}) {
  const t = useT();
  const lang = useLang();
  const fmt = (n: number) => n.toLocaleString(localeFor(lang));
  const rate = rates ? rates[currency] : null;

  const lnUsable = lnName !== null && lnServiceOk;
  // The address is the default; without a usable one Ark stands in for it.
  const shown: ReceiveFormat = format === "ln" && !lnUsable ? "ark" : format;

  useEffect(() => {
    if (shown === "onchain" && !onchainAddress) onRequestOnchainAddress();
  }, [shown, onchainAddress, onRequestOnchainAddress]);

  const [copied, markCopied] = useCopied();
  const [pulsing, setPulsing] = useState(false);
  const pulseTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
    },
    [],
  );

  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const amount = useAmountEntry(rate, currency, fmt, () => setInvoiceError(null), { rememberUnit: true });
  const [note, setNote] = useState("");
  // The note is not part of LightningInvoice; kept here for the invoice it was
  // typed for, so it can be shown beside the amount.
  const [noteFor, setNoteFor] = useState<{ hash: string; note: string } | null>(null);
  const [creating, setCreating] = useState(false);

  const lnAddress = lnName ? `${lnName}@${NAME_DOMAIN}` : "";
  const value =
    shown === "ln"
      ? lnAddress
      : shown === "lightning"
        ? (invoice?.invoice.invoice ?? null)
        : shown === "ark"
          ? address
          : onchainAddress;
  // The scheme tells a phone's camera app what the code is; wallets read the
  // bare value too. An invoice goes in upper case: bech32 allows it and the
  // QR's alphanumeric mode makes the code noticeably less dense (our own
  // scanner lower-cases it again, normalizeDestination).
  const qrValue =
    value === null
      ? null
      : shown === "ln"
        ? `lightning:${value}`
        : shown === "lightning"
          ? `LIGHTNING:${value.toUpperCase()}`
          : shown === "onchain"
            ? `bitcoin:${value}`
            : value;

  const copy = (then?: () => void) => {
    if (!value) return;
    // Only a write that went through reads as copied.
    void navigator.clipboard?.writeText(value).then(
      () => {
        markCopied();
        then?.();
      },
      () => {},
    );
  };
  const share = async () => {
    if (!value) return;
    try {
      if (navigator.share) {
        await navigator.share({ text: value });
        return;
      }
    } catch {
      // The share sheet was dismissed; nothing else to do.
      return;
    }
    copy();
  };

  const createInvoice = async () => {
    if (amount.sats <= 0) {
      setInvoiceError(t("Zadej částku."));
      amount.shake();
      return;
    }
    setCreating(true);
    setInvoiceError(null);
    try {
      const trimmed = note.trim();
      const created = await withTimeout(
        wallet.bolt11Invoice({ amountSats: amount.sats, description: trimmed || undefined }),
        INVOICE_TIMEOUT_MS,
        t("Vytvoření Lightning faktury trvalo příliš dlouho."),
      );
      setNoteFor(trimmed ? { hash: created.paymentHash, note: trimmed } : null);
      onInvoiceCreated(created);
    } catch (e) {
      surfaceError(e, setInvoiceError);
    } finally {
      setCreating(false);
    }
  };
  const newInvoice = () => {
    onCancelInvoice();
    amount.reset();
    setNote("");
    setInvoiceError(null);
  };

  // The amount is not a format: it belongs to the main screen (the address,
  // or Ark without one) and turns its QR into an invoice for that amount. The
  // bottom row only ever lists where to pay, never "how much".
  const home: ReceiveFormat = lnUsable ? "ln" : "ark";
  const composing = shown === "lightning" && !invoice;
  const paid = shown === "lightning" && invoice?.status === "paid" && !dissolving;
  const withoutAmount = () => {
    onCancelInvoice();
    amount.reset();
    setNote("");
    setInvoiceError(null);
    onFormatChange(home);
  };
  // Every format a payer can use from here, the current one included, so the
  // switch also says where you are. The amount step and the invoice belong
  // to the default format.
  const formats = (
    [
      { key: "ln", label: "Lightning", hint: t("Většina peněženek") },
      { key: "ark", label: "Ark", hint: t("Jen Spendrr a Ark peněženky") },
      { key: "onchain", label: "On-chain", hint: t("Z burzy, pomalejší") },
    ] as const
  ).filter((o) => o.key !== "ln" || lnUsable);
  const pickFormat = (key: ReceiveFormat) => {
    if (key === selected && shown !== "lightning") return;
    if (key === home && shown === "lightning") withoutAmount();
    else onFormatChange(key);
  };
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);
  const selected: ReceiveFormat = shown === "lightning" ? home : shown;

  // Adds or removes the amount; sits first in the bottom row, before the
  // format menu, since both change what the QR is.
  const amountToggle =
    shown === home ? (
      <button type="button" className="rcv-chip" onClick={() => onFormatChange("lightning")}>
        <PlusIcon />
        {t("Částka")}
      </button>
    ) : paid ? (
      <button type="button" className="rcv-chip" onClick={newInvoice}>
        <PlusIcon />
        {t("Další částka")}
      </button>
    ) : shown === "lightning" && invoice ? (
      <button type="button" className="rcv-chip" onClick={withoutAmount}>
        <CloseIcon />
        {t("Bez částky")}
      </button>
    ) : null;

  const subline =
    shown === "ark" && lnUsable
      ? t("Jen z Ark peněženky")
      : shown === "onchain"
        ? t("Připíše se po ručním přijetí")
        : shown === "ark" && lnName !== null && !lnServiceOk
          ? t("Lightning adresa teď nejde")
          : null;

  const actions = (
    <div className="sht-actions rcv-actions">
      <button type="button" className="secondary" onClick={() => copy()} disabled={!value}>
        {copied ? <CopiedIcon /> : <CopyIcon />}
        {copied ? t("Zkopírováno") : t("Kopírovat")}
      </button>
      <button type="button" className="primary" onClick={() => void share()} disabled={!value}>
        <ShareIcon />
        {t("Sdílet")}
      </button>
    </div>
  );

  const qr =
    qrValue === null ? (
      // The QR's own frame, so the screen keeps its shape while the address
      // is derived.
      <div className="qr-wrap qr-wrap-placeholder" role="status">
        <div className="qr-placeholder-inner">{addressError && shown === "ark" ? addressError : t("Generuji adresu…")}</div>
      </div>
    ) : (
      <button
        type="button"
        className={`qr-wrap qr-wrap-button${pulsing ? " qr-pulse" : ""}`}
        onClick={() => {
          copy(onQrCopied);
          if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
          setPulsing(true);
          pulseTimer.current = window.setTimeout(() => setPulsing(false), 280);
        }}
        aria-label={shown === "lightning" ? t("Kopírovat fakturu") : t("Kopírovat adresu")}
      >
        <QRCodeSVG value={qrValue} size={240} />
      </button>
    );

  let body;
  if (composing) {
    body = (
      <form
        className="rcv-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void createInvoice();
        }}
      >
        <AmountField entry={amount} currency={currency} autoFocus label={t("Částka")} />
        <input
          className="sht-field rcv-field"
          placeholder={t("Za co? (nepovinné)")}
          value={note}
          maxLength={NOTE_MAX}
          onChange={(e) => setNote(e.target.value)}
          enterKeyHint="done"
        />
        {invoiceError && <p className="sht-error">{invoiceError}</p>}
        <button type="submit" className="primary rcv-create" disabled={creating}>
          {creating ? t("Vytvářím…") : t("Vytvořit QR")}
        </button>
      </form>
    );
  } else if (shown === "lightning" && invoice) {
    const sats = invoice.invoice.amountSats;
    const invoiceNote = noteFor?.hash === invoice.invoice.paymentHash ? noteFor.note : null;
    const sub = [rate ? `≈ ${formatFiat(satsToFiat(sats, rate), currency)}` : null, invoiceNote].filter(Boolean).join(" · ");
    body = paid ? (
      <>
        <p className="rcv-paid">{t("Zaplaceno")}</p>
      </>
    ) : (
      <>
        {qr}
        {/* The amount takes the address's place; tapping it goes back to the
            amount step with the same amount and note. */}
        <button type="button" className="sht-bigamount rcv-amount" onClick={onCancelInvoice} title={t("Změnit částku")}>
          <span className="sht-bigamount-sats">
            <Sats text={fmt(sats)} unitClass="sht-bigamount-unit" />
          </span>
          {sub && <span className="rcv-invoice-sub">{sub}</span>}
        </button>
        {actions}
      </>
    );
  } else {
    body = (
      <>
        {qr}
        {shown === "ln" ? (
          <button type="button" className="rcv-ln" onClick={() => copy()} title={t("Kopírovat")}>
            <span className="rcv-ln-name">{lnName}</span>
            <span className="rcv-ln-domain">@{NAME_DOMAIN}</span>
          </button>
        ) : value ? (
          <button type="button" className="rcv-addr address" onClick={() => copy()} title={t("Kopírovat")}>
            <TruncatedAddress value={value} />
          </button>
        ) : null}
        {subline && <p className="rcv-note">{subline}</p>}
        {actions}
        {lnName === null && shown === "ark" && (
          <button type="button" className="rcv-setup" onClick={onSetupAddress}>
            <span>
              {t("Adresa")}{" "}
              <span className="rcv-setup-addr">
                {t("jmeno")}
                <span className="rcv-ln-domain">@{NAME_DOMAIN}</span>
              </span>
            </span>
            <span className="rcv-setup-cta">{t("Nastavit")}</span>
          </button>
        )}
      </>
    );
  }

  return (
    <div className="panel rcv">
      <div key={`${shown}:${invoice ? invoice.invoice.paymentHash : ""}`} className="rcv-body">
        {body}
      </div>
      {composing ? (
        <div className="rcv-formats rcv-formats-row">
          <button type="button" className="rcv-chip" onClick={withoutAmount}>
            <CloseIcon />
            {t("Bez částky")}
          </button>
        </div>
      ) : (
        formatPicker === "switch" ? (
          <div className="rcv-formats rcv-formats-stack">
            {amountToggle}
            <div className="mode-toggle rcv-switch" role="tablist" aria-label={t("Formát")}>
              {formats.map((o) => (
                <button
                  key={o.key}
                  type="button"
                  role="tab"
                  aria-selected={o.key === selected}
                  className={o.key === selected ? "active" : undefined}
                  onClick={() => pickFormat(o.key)}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="rcv-formats rcv-formats-row">
            {amountToggle}
            <div className="amenu-host rcv-menu-host">
              <button
                type="button"
                className={`rcv-chip rcv-more${menuOpen ? " is-open" : ""}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                {t("Jiný formát")}
                <ChevronIcon />
              </button>
              {menuOpen && (
                <>
                  <div className="amenu-scrim" onClick={() => setMenuOpen(false)} />
                  <div className="amenu rcv-menu" role="menu">
                    {formats.map((o) => (
                      <button
                        key={o.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={o.key === selected}
                        className={`amenu-item${o.key === selected ? " is-current" : ""}`}
                        onClick={() => {
                          setMenuOpen(false);
                          pickFormat(o.key);
                        }}
                      >
                        <span className="amenu-item-icon">{FORMAT_ICON[o.key]}</span>
                        <span className="amenu-item-text">
                          <span className="amenu-item-label">{o.label}</span>
                          <span className="amenu-item-hint">{o.hint}</span>
                        </span>
                        {o.key === selected && (
                          <span className="rcv-menu-check">
                            <CopiedIcon />
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )
      )}
    </div>
  );
}
