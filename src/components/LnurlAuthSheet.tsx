import { useState } from "react";
import { tf, useT } from "../lib/i18n";
import type { LnurlAuthAction, LnurlAuthRequest } from "../lib/auth/lnurlAuthRequest";
import { lnurlAuthLogin } from "../lib/wallet/bark";
import { LNURL_AUTH_OUTDATED, LNURL_AUTH_REFUSED, LNURL_AUTH_UNREACHABLE } from "../lib/wallet/walletSession";
import { hapticError, hapticSuccess } from "../lib/ui/haptics";
import { Screen, Sheet, WaitingDots, useSheetClose } from "./sheet/PaySheet";

// LUD-04 asks the wallet to say which of the four the site wants.
const TITLES: Record<LnurlAuthAction, string> = {
  register: "Registrovat se?",
  login: "Přihlásit se?",
  link: "Propojit účet?",
  auth: "Ověřit se?",
};

// LNURL-auth: one step, the site and a button. The wallet worker signs, the lnurl worker calls the site; a success closes
// the sheet and is said by the island toast, a refusal stays here with the site's own reason.
export function LnurlAuthSheet({
  req,
  onClose,
  onDone,
}: {
  req: LnurlAuthRequest;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { closing, closeThen } = useSheetClose();

  const login = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await lnurlAuthLogin(req.url);
      hapticSuccess();
      closeThen(() => onDone(tf(t("Přihlášeno na {domain}"), { domain: req.domain })));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      hapticError();
      if (msg.startsWith(LNURL_AUTH_REFUSED)) {
        const reason = msg.slice(LNURL_AUTH_REFUSED.length).replace(/^: /, "");
        setError(reason ? `${t("Web přihlášení odmítl")}: ${reason}` : t("Web přihlášení odmítl"));
      } else if (msg === LNURL_AUTH_OUTDATED) {
        setError(t("Vyšla nová verze. Obnov stránku."));
      } else if (msg === LNURL_AUTH_UNREACHABLE) {
        setError(t("Web nedostupný"));
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet closing={closing} onBackdrop={busy ? undefined : () => closeThen(onClose)} screenKey="lnurl-auth">
      <Screen>
        <SignInMark />
        <h2 className="sht-title">{t(TITLES[req.action ?? "login"])}</h2>
        <p className="sht-sub">{req.domain}</p>
        {/* Always mounted, so a reader hears the progress and the refusal; off screen, the
            button and the line below show them. */}
        <span className="lnurl-auth-live" role="status">
          {busy ? t("Přihlašuji") : (error ?? "")}
        </span>
        {error && <p className="sht-sub lnurl-auth-error">{error}</p>}
        <div className="sht-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => closeThen(onClose)}>
            {t("Zrušit")}
          </button>
          <button type="button" className="primary" disabled={busy || closing} onClick={() => void login()}>
            {busy ? (
              <span className="sht-waiting">
                {t("Přihlašuji")}
                <WaitingDots />
              </span>
            ) : (
              t("Přihlásit")
            )}
          </button>
        </div>
      </Screen>
    </Sheet>
  );
}

// Same frame as the scan sheet's mark (QrSourceSheet.tsx): gray strokes, no ring. A door and an arrow going in.
function SignInMark() {
  return (
    <div className="sht-mark qrs-mark" aria-hidden="true">
      <svg viewBox="13 13 38 38">
        <path className="sht-mark-glyph" d="M36 17h6a5 5 0 0 1 5 5v20a5 5 0 0 1-5 5h-6" />
        <path className="sht-mark-glyph" d="M17 32h20M30 25l7 7-7 7" />
      </svg>
    </div>
  );
}
