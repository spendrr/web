import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import Avatar from "./Avatar";
import { Screen, Sheet, useSheetClose } from "./sheet/PaySheet";
import { useCopyLink } from "./sheet/ShareLink";
import { useLang, useT } from "../lib/i18n";
import { NAME_DOMAIN } from "../lib/names/handle";
import { encodeLnurl } from "../lib/send/lnurl";
import { lookupName, type LookupOutcome } from "../lib/names/names";
import "./ProfileSheet.css";
import "./ProfilePage.css";

// What someone sees when they open spendrr.app/@name, typically by scanning a
// profile QR: the public face of a handle, and the paying side of it.
//
// One code, one action. With Spendrr on the device: the Ark QR and "Zaplatit".
// Anyone else: the Lightning code and "Zvolit částku" when the owner turned the
// address on, and only otherwise the Ark address, the one way to pay then.
// The title is the address itself and copies on tap.
//
// Nothing on this screen is a secret and nothing here spends anything; the
// payment itself always happens in the send flow, behind its own review.

function ReportPhotoLink() {
  const t = useT();
  const lang = useLang();
  return (
    <a className="sht-link" href={lang === "en" ? "/learn/en#nahlasit" : "/learn#nahlasit"} target="_blank" rel="noopener">
      {t("Nahlásit fotku")}
    </a>
  );
}

export default function ProfilePage({
  name,
  hasWallet,
  walletReady,
  onPay,
  onDismiss,
}: {
  name: string;
  /** A vault exists on this device, so Spendrr is installed here. */
  hasWallet: boolean;
  /** A wallet session is open right now, so paying is one tap away. */
  walletReady: boolean;
  /** Hands the destination (a @name or an address) to the send flow. */
  onPay: (destination: string) => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<LookupOutcome | null>(null);

  useEffect(() => {
    let cancelled = false;
    lookupName(name).then((r) => {
      if (!cancelled) setResult(r);
    });
    return () => {
      cancelled = true;
    };
  }, [name, attempt]);

  const address = result?.kind === "found" ? result.address : null;
  // What a tap on the title or the chip copies: the Lightning address when there is one.
  const lnAddress = result?.kind === "found" && result.lnAddress ? `${result.name}@${NAME_DOMAIN}` : null;
  const { copied, copy, error: copyError } = useCopyLink(lnAddress ?? address);

  let body;
  let screenKey = "loading";
  if (result === null) {
    body = (
      <Screen>
        <h2 className="sht-title">@{name}</h2>
        <p className="sht-sub">{t("Načítám…")}</p>
      </Screen>
    );
  } else if (result.kind === "found") {
    screenKey = "found";
    const lightningPayer = !hasWallet && lnAddress !== null;
    const arkPayer = !hasWallet && lnAddress === null;
    body = (
      <Screen>
        <div className="prf-body pfp">
          <button type="button" className="prf-close" onClick={() => closeThen(onDismiss)} aria-label={t("Zavřít")}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          <Avatar seed={result.address} photo={result.photo} size={88} className="pfp-avatar" />
          <h2 className="sht-title pfp-name">
            {lnAddress ? (
              <button type="button" className="pfp-name-copy" onClick={copy} aria-label={t("Kopírovat adresu")}>
                {result.name}
                <span className="pfp-name-domain">@{NAME_DOMAIN}</span>
                <span className="pfp-name-icon" aria-hidden="true">
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </span>
              </button>
            ) : (
              `@${result.name}`
            )}
          </h2>
          <div className="pfp-qr">
            <QRCodeSVG
              value={
                lightningPayer
                  ? `lightning:${encodeLnurl(`${window.location.origin}/.well-known/lnurlp/${result.name}`)}`
                  : result.address
              }
              size={220}
            />
          </div>
          {arkPayer && (
            <button
              type="button"
              className="pfp-chip"
              onClick={copy}
              aria-label={copied ? t("Zkopírováno") : t("Kopírovat adresu")}
              title={result.address}
            >
              {result.address.slice(0, 10)}...{result.address.slice(-6)}
              <span className="pfp-name-icon" aria-hidden="true">
                {copied ? <CheckIcon /> : <CopyIcon />}
              </span>
            </button>
          )}
          {copyError && (
            <>
              <p className="sht-sub pfp-note">{t("Kopírování selhalo. Označ adresu a zkopíruj ji ručně.")}</p>
              <div className="pfp-full">{lnAddress ?? result.address}</div>
            </>
          )}
          {hasWallet && (
            <button type="button" className="primary sht-wide" onClick={() => closeThen(() => onPay(`@${result.name}`))}>
              {walletReady ? t("Zaplatit") : t("Odemknout a zaplatit")}
            </button>
          )}
          {lightningPayer && (
            // The standalone page (src/tip/): pick an amount and get an invoice.
            <button
              type="button"
              className="primary sht-wide"
              onClick={() => window.location.assign(`/tip/${encodeURIComponent(result.name)}`)}
            >
              {t("Zvolit částku")}
            </button>
          )}
          {hasWallet && !walletReady && (
            <p className="pfp-foot">{t("Nejdřív odemkni peněženku, pak se platba předvyplní sama.")}</p>
          )}
          {lightningPayer && <p className="pfp-foot">{t("Platba jde přes Spendrr, ten vidí výši.")}</p>}
          {arkPayer && <p className="pfp-foot">{t("Zaplatíš jen z Ark peněženky, Lightning tahle adresa neumí.")}</p>}
          {result.photo && <ReportPhotoLink />}
        </div>
      </Screen>
    );
  } else if (result.kind === "absent") {
    screenKey = "absent";
    body = (
      <Screen>
        <h2 className="sht-title">@{name}</h2>
        <p className="sht-sub">
          {result.status === "quarantined"
            ? t("Tohle jméno se teď nedá použít.")
            : result.status === "free"
              ? t("Takové jméno nikdo nemá. Zkontroluj překlepy.")
              : t("Neplatné jméno.")}
        </p>
        <button type="button" className="secondary sht-wide" onClick={() => closeThen(onDismiss)}>
          {t("Zavřít")}
        </button>
      </Screen>
    );
  } else {
    screenKey = "error";
    body = (
      <Screen>
        <h2 className="sht-title">@{name}</h2>
        <p className="sht-sub">{t("Jméno se nepodařilo načíst. Zkontroluj připojení a zkus to znovu.")}</p>
        <div className="sht-actions">
          <button type="button" className="secondary" onClick={() => closeThen(onDismiss)}>
            {t("Zavřít")}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setResult(null);
              setAttempt((n) => n + 1);
            }}
          >
            {t("Zkusit znovu")}
          </button>
        </div>
      </Screen>
    );
  }

  return (
    <Sheet closing={closing} onBackdrop={() => closeThen(onDismiss)} screenKey={screenKey}>
      {body}
    </Sheet>
  );
}

function CopyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none">
      <rect x="8" y="8" width="12" height="12" rx="2.5" stroke="currentColor" strokeWidth="2" />
      <path
        d="M16 8V6.5a2.5 2.5 0 0 0-2.5-2.5h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none">
      <path d="M5 13l4 4 10-10" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
