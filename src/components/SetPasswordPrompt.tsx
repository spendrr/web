import { useT } from "../lib/i18n";
import { requestPasswordSetup } from "../lib/vault/vaultAccess";

// Stands in for a password field on a wallet that has none yet; opens the same setup sheet as everywhere else.
export function SetPasswordPrompt({ className = "secondary" }: { className?: string }) {
  const t = useT();
  return (
    <>
      <p className="muted">{t("Peněženka nemá heslo.")}</p>
      <button type="button" className={className} onClick={() => requestPasswordSetup("settings")}>
        {t("Nastavit heslo")}
      </button>
    </>
  );
}
