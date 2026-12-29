import { useRef, useState } from "react";
import { offerPasswordToManager } from "../lib/vault/credentialStore";
import { useT } from "../lib/i18n";
import { PasswordMark } from "./PasswordMark";
import { Screen, Sheet, useSheetClose } from "./sheet/PaySheet";
import "./GiftPasswordModal.css";

// Shown a few seconds after a gift-link recipient's brand-new wallet opens.
// The vault password was generated for them and never typed; this is the one
// chance to put it somewhere they control. Not dismissible except by
// confirming — a lost password here means a wallet (and its seed phrase)
// that can't be opened on any other device.
export default function GiftPasswordModal({ password, onDone }: { password: string; onDone: () => void }) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const markRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  // The password sits in a real login-shaped form and "save" submits it,
  // which is what makes iOS Safari / Chrome offer to store it in their
  // password manager (navigator.credentials.store alone, the old path, only
  // does anything in Chromium). The form is never really sent anywhere:
  // onSubmit cancels the navigation, exactly like a single-page app's login,
  // so the CSP's form-action 'none' is not involved. Nothing tells us whether
  // the user accepted the browser's offer, so the buttons stay either way.
  const [revealed, setRevealed] = useState(false);
  const [offered, setOffered] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
    } catch {
      /* clipboard blocked — the value is on screen to type */
    }
  };

  const submitToManager = (e: React.FormEvent) => {
    e.preventDefault();
    setOffered(true);
    // Chromium's own credential API on top, harmless where it is missing.
    void offerPasswordToManager("Spendrr", password);
  };

  return (
    <Sheet closing={closing} screenKey="gift-password">
      <Screen>
        <PasswordMark level={3} bad={false} done={false} markRef={markRef} />
        <h2 className="sht-title">{t("Ulož si heslo k peněžence")}</h2>
        <p className="sht-sub">{t("Vytvořili jsme ti ho k dárku. Bez něj peněženku jinde neotevřeš ani nezobrazíš seed frázi.")}</p>

        <form onSubmit={submitToManager} className="gpw-form">
          {/* Off-screen rather than display:none: managers skip hidden
              fields, and the pair (username + new-password) is what marks
              this as an account they should offer to remember. */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            value="Spendrr"
            readOnly
            tabIndex={-1}
            aria-hidden="true"
            className="gpw-offscreen"
          />
          <input
            type={revealed ? "text" : "password"}
            name="password"
            autoComplete="new-password"
            value={password}
            readOnly
            aria-label={t("Heslo k peněžence")}
            className="sht-field gpw-value"
          />
          <div className="gpw-links">
            <button type="button" className="sht-link" onClick={() => setRevealed((r) => !r)}>
              {revealed ? t("Skrýt") : t("Zobrazit")}
            </button>
            <button type="button" className="sht-link" onClick={() => void copy()}>
              {copied ? t("Zkopírováno") : t("Kopírovat")}
            </button>
          </div>
          <p className="gpw-hint">
            {offered
              ? t("Pokud prohlížeč nabídl uložení hesla, potvrď ho. Jinak si heslo zkopíruj.")
              : t("Heslo zadávej přesně i s pomlčkami.")}
          </p>
          <button type="submit" className="primary sht-wide">
            {t("Uložit do správce hesel")}
          </button>
          <button type="button" className="secondary sht-wide" onClick={() => closeThen(onDone)}>
            {t("Uložil/a jsem si ho")}
          </button>
        </form>
      </Screen>
    </Sheet>
  );
}
