import { useRef, useState } from "react";
import { deriveGiftFundingAddress, generateMnemonic, type WalletClient } from "../lib/wallet/bark";
import { buildGiftUrl, generateGiftId, type GiftLinkParams } from "../lib/gift/giftLink";
import { deleteGift, encryptGiftMnemonic, putGift, type OutgoingGift } from "../lib/gift/giftStore";
import { reclaimGift } from "../lib/gift/giftReclaim";
import { getNoPasswordSats } from "../lib/wallet/spendLimitsClient";
import { getFiatCurrency, type FiatCurrency } from "../lib/currency";
import { localeFor, tf, useLang, useT } from "../lib/i18n";
import { pay, paymentErrorText, paymentUnknownText } from "../lib/send/pay";
import {
  AmountField,
  BigAmount,
  Collapse,
  Screen,
  Sheet,
  StatusMark,
  useAmountEntry,
  useSheetClose,
} from "./sheet/PaySheet";
import { ShareLinkResult } from "./sheet/ShareLink";
import { GiftCardResult } from "./GiftCardResult";
import { GiftDoneRow } from "./GiftReadySheet";
import { useDesignVersion } from "../lib/ui/designVersion";
import { surfaceError } from "../lib/appErrors";

// "Poslat dárkem" — send bitcoin as a link. Rebuilt on the shared sheet
// (sheet/PaySheet.tsx) that tap-to-pay uses, so entering an amount here is
// the same big field, the same sats/fiat toggle and the same step-to-step
// motion rather than a separate, plainer modal.
//
// The flow itself is unchanged: compose -> confirm -> the funding payment ->
// the link. See create()'s own comments for why the timeout case is its own
// terminal screen.

const GIFT_MAX_SATS = 100_000;
const MESSAGE_MAX = 140;
const EXPIRY_DAYS = 7;

type Phase = "compose" | "confirm" | "sending" | "result" | "save-failed" | "error" | "indeterminate" | "cancelled" | "taken";

export default function GiftComposeModal({
  wallet,
  spendable,
  encryptionKey,
  rates,
  onClose,
  onCriticalOpChange,
}: {
  wallet: WalletClient;
  spendable: number | undefined;
  encryptionKey: CryptoKey;
  rates: Record<FiatCurrency, number> | null;
  onClose: () => void;
  onCriticalOpChange?: (active: boolean) => void;
}) {
  const t = useT();
  const lang = useLang();
  const fmt = (n: number) => n.toLocaleString(localeFor(lang));
  const cur = getFiatCurrency();
  const rate = rates ? rates[cur] : null;

  const { closing, closeThen } = useSheetClose();
  const [phase, setPhase] = useState<Phase>("compose");
  const payingRef = useRef(false);
  const [message, setMessage] = useState("");
  const [password, setPassword] = useState("");
  // The worker asked for the password on an amount under the threshold: the
  // rolling cap on password-less sends is used up (SPEND_LIMIT_EXCEEDED). Kept
  // for the rest of this sheet, since the cap won't have refilled by the retry.
  const [forcePassword, setForcePassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  // The record of the gift just made, for "Zrušit dárek" (reclaimGift wants it).
  const [made, setMade] = useState<OutgoingGift | null>(null);

  const amount = useAmountEntry(rate, cur, fmt, () => setErrorMsg(null), { rememberUnit: true });
  const amountSats = amount.sats;
  const overCap = amountSats > GIFT_MAX_SATS;
  const overBalance = spendable !== undefined && amountSats > spendable;
  const validAmount = amountSats > 0 && !overCap && !overBalance;
  const needsPassword = amountSats >= getNoPasswordSats() || forcePassword;

  const close = () => closeThen(onClose);
  // Beta: the result as a card with gallery and print export.
  const cardOn = useDesignVersion() === "v2";

  // Takes the gift back right here. The link stops working the moment the funds are ours again, so it asks once.
  const cancelGift = async () => {
    if (!made) return;
    setErrorMsg(null);
    try {
      const outcome = await reclaimGift(wallet, encryptionKey, made, { terminalWhenEmpty: true });
      setPhase(outcome === "reclaimed" ? "cancelled" : "taken");
    } catch (e) {
      surfaceError(e, setErrorMsg);
    }
  };

  const create = async () => {
    if (payingRef.current) return;
    payingRef.current = true;
    setErrorMsg(null);
    setPhase("sending");
    const id = generateGiftId();
    const now = Date.now();
    const trimmedMessage = message.trim() || undefined;
    let recordWritten = false;
    let giftMnemonic = "";
    let mnemonicCipher: OutgoingGift["mnemonicCipher"] | null = null;

    try {
      const result = await pay(
        wallet,
        async () => {
          giftMnemonic = await generateMnemonic();
          const fundingAddress = await deriveGiftFundingAddress(giftMnemonic, id);
          // Persist the reclaim seed before funds move so a crash leaves a recoverable record.
          mnemonicCipher = await encryptGiftMnemonic(encryptionKey, giftMnemonic);
          await putGift({
            id,
            createdAt: now,
            expiresAt: now + EXPIRY_DAYS * 86_400_000,
            amountSats,
            message: trimmedMessage,
            state: "creating",
            mnemonicCipher,
          });
          recordWritten = true;
          return { kind: "ark", address: fundingAddress, amountSats };
        },
        { password: needsPassword ? password : undefined, onCritical: onCriticalOpChange },
      );

      switch (result.kind) {
        case "sent": {
          const unclaimed: OutgoingGift = {
            id,
            createdAt: now,
            expiresAt: now + EXPIRY_DAYS * 86_400_000,
            amountSats,
            message: trimmedMessage,
            state: "unclaimed",
            mnemonicCipher: mnemonicCipher!,
          };
          // giftReclaim assumes a "creating" record was never handed out, so only show
          // the link after the record is persisted as "unclaimed".
          let saved = false;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await putGift(unclaimed);
              saved = true;
              break;
            } catch (e) {
              console.error("[gift] failed to mark gift unclaimed", e);
            }
          }
          if (!saved) {
            setPhase("save-failed");
            return;
          }
          setMade(unclaimed);
          const params: GiftLinkParams = {
            mnemonic: giftMnemonic,
            amountSats,
            message: trimmedMessage,
            id,
            // The recipient's new wallet starts without a password (deviceVault.ts).
            passwordless: true,
          };
          setLink(buildGiftUrl(window.location.origin, params));
          setPhase("result");
          return;
        }
        // A gift is funded over Ark, where "processing", "same-payment" and "lightning-failed" cannot happen.
        case "processing":
        case "unknown":
          setErrorMsg(paymentUnknownText(t));
          setPhase("indeterminate");
          return;
        case "not-sent": {
          // Delete the creating record only when the SDK was never called.
          if (result.beforeStart && recordWritten) {
            await deleteGift(id).catch(() => {});
          }
          setErrorMsg(paymentErrorText(result.reason, t, lang));
          switch (result.reason.kind) {
            case "in-progress":
            case "offline":
            case "busy":
            case "same-payment":
              setPhase("confirm");
              return;
            case "wrong-password":
              setPassword("");
              setPhase("confirm");
              return;
            case "needs-password":
            case "no-password-limit":
              setForcePassword(true);
              setPassword("");
              setPhase("confirm");
              return;
            case "daily-limit":
            case "no-vault":
            case "insufficient":
            case "coins-refreshing":
            case "rejected":
            case "prepare-failed":
            case "locked":
            case "lightning-failed":
            case "other":
              setPhase("error");
              return;
            default: {
              const _exhaustive: never = result.reason;
              return _exhaustive;
            }
          }
        }
        default: {
          const _exhaustive: never = result;
          return _exhaustive;
        }
      }
    } catch (e) {
      console.error("[gift] post-send error", e);
      setPhase("save-failed");
    } finally {
      payingRef.current = false;
    }
  };

  const amountProblem = overCap
    ? t("Maximum je 100 000 sats.")
    : overBalance
      ? t("Víc, než máš k dispozici.")
      : null;

  let body;
  if (phase === "compose") {
    body = (
      <Screen>
        <h2 className="sht-title">{t("Poslat dárkem")}</h2>
        <AmountField
          entry={amount}
          currency={cur}
          over={overCap || overBalance}
          autoFocus
          deferFocus
          label={t("Částka")}
        />
        <p className={`sht-balance${overCap || overBalance ? " is-over" : ""}`}>
          {amountProblem ??
            (spendable !== undefined ? tf(t("Zůstatek {amount} sats"), { amount: fmt(spendable) }) : " ")}
        </p>
        <input
          className="sht-field"
          placeholder={t("Vzkaz (nepovinné)")}
          value={message}
          maxLength={MESSAGE_MAX}
          onChange={(e) => setMessage(e.target.value)}
        />
        {errorMsg && <p className="sht-error">{errorMsg}</p>}
        <div className="sht-actions">
          <button type="button" className="secondary" onClick={close}>
            {t("Zrušit")}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              // Never disabled — an empty or refused amount is answered on
              // tap (a shake plus the reason) rather than by a dead button
              // with no explanation of what is missing.
              if (!validAmount) {
                setErrorMsg(amountProblem ?? t("Zadej částku."));
                amount.shake();
                return;
              }
              setPhase("confirm");
            }}
          >
            {t("Vytvořit odkaz")}
          </button>
        </div>
      </Screen>
    );
  } else if (phase === "confirm") {
    body = (
      <Screen>
        <h2 className="sht-title">{t("Poslat dárkem")}</h2>
        <BigAmount sats={amountSats} rate={rate} currency={cur} fmt={fmt} />
        <p className="sht-sub">
          {t("Částka teď opustí tvůj zůstatek. Nevyzvednutý dárek se ti vrátí po 7 dnech, až appku otevřeš.")}
        </p>
        <Collapse open={needsPassword}>
          <input
            className="sht-field"
            type="password"
            placeholder={t("Heslo")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </Collapse>
        {errorMsg && <p className="sht-error">{errorMsg}</p>}
        <div className="sht-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setErrorMsg(null);
              setPhase("compose");
            }}
          >
            {t("Zpět")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={needsPassword && !password}
            onClick={() => void create()}
          >
            {t("Potvrdit")}
          </button>
        </div>
      </Screen>
    );
  } else if (phase === "sending") {
    body = (
      <Screen>
        <StatusMark state="progress" />
        <h2 className="sht-title">{t("Vytvářím odkaz…")}</h2>
        <BigAmount sats={amountSats} rate={rate} currency={cur} fmt={fmt} />
      </Screen>
    );
  } else if (phase === "result" && link) {
    body = (
      <Screen>
        <StatusMark state="sent" />
        <h2 className="sht-title">{t("Dárek je připravený")}</h2>
        {cardOn && made ? (
          <GiftCardResult
            link={link}
            amountSats={amountSats}
            message={made.message}
            expiresAt={made.expiresAt}
            shareText={t("Poslal jsem ti bitcoin 🎁")}
          />
        ) : (
          <ShareLinkResult link={link} shareText={t("Poslal jsem ti bitcoin 🎁")} compact>
            <BigAmount sats={amountSats} rate={rate} currency={cur} fmt={fmt} />
            <p className="sht-sub">{t("Kdo odkaz otevře, ten si dárek vyzvedne. Posílej ho jen komu věříš.")}</p>
          </ShareLinkResult>
        )}
        {errorMsg && <p className="sht-error">{errorMsg}</p>}
        <GiftDoneRow onDone={close} onCancelGift={cancelGift} />
      </Screen>
    );
  } else if (phase === "save-failed") {
    body = (
      <Screen>
        <StatusMark state="warn" />
        <h2 className="sht-title">{t("Odkaz se nepodařilo uložit")}</h2>
        <p className="sht-sub">{t("Peníze se ti samy vrátí.")}</p>
        <button type="button" className="primary sht-wide" onClick={close}>
          {t("Zavřít")}
        </button>
      </Screen>
    );
  } else if (phase === "cancelled") {
    body = (
      <Screen>
        <StatusMark state="sent" />
        <h2 className="sht-title">{t("Dárek je zpět")}</h2>
        <BigAmount sats={amountSats} rate={rate} currency={cur} fmt={fmt} />
        <button type="button" className="secondary sht-wide" onClick={close}>
          {t("Hotovo")}
        </button>
      </Screen>
    );
  } else if (phase === "taken") {
    body = (
      <Screen>
        <StatusMark state="warn" />
        <h2 className="sht-title">{t("Tenhle dárek už je vyzvednutý")}</h2>
        <button type="button" className="secondary sht-wide" onClick={close}>
          {t("Zavřít")}
        </button>
      </Screen>
    );
  } else if (phase === "indeterminate") {
    body = (
      <Screen>
        <StatusMark state="warn" />
        <h2 className="sht-title">{t("Nevíme jistě, jestli platba prošla")}</h2>
        {errorMsg && <p className="sht-sub">{errorMsg}</p>}
        {/* Deliberately no "Zpět" here — see create()'s catch above.
            Closing is the only way out, so re-sending needs a fresh,
            deliberate reopen of this sheet rather than one more tap on the
            same still-filled form. */}
        <button type="button" className="primary sht-wide" onClick={close}>
          {t("Zavřít")}
        </button>
      </Screen>
    );
  } else {
    body = (
      <Screen>
        <StatusMark state="warn" />
        <h2 className="sht-title">{t("Dárek se nepodařilo vytvořit")}</h2>
        {errorMsg && <p className="sht-sub">{errorMsg}</p>}
        <div className="sht-actions">
          <button type="button" className="secondary" onClick={close}>
            {t("Zavřít")}
          </button>
          <button type="button" className="primary" onClick={() => setPhase("compose")}>
            {t("Zpět")}
          </button>
        </div>
      </Screen>
    );
  }

  return (
    <Sheet
      closing={closing}
      // A stray tap outside must never dismiss a screen carrying an
      // uncertain outcome, a running payment, or a link that has not been
      // copied anywhere yet.
      onBackdrop={phase === "compose" ? close : undefined}
      screenKey={phase}
    >
      {body}
    </Sheet>
  );
}
