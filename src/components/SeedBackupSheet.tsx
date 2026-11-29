// "Zálohovat" (dashboard banner, setup sheet): show the 12 words. A wallet with a password asks for it first. A
// passwordless one (device vault) shows them straight away: the device already opens the wallet without a password,
// so asking for one here would protect nothing, and setting a password is its own step. The device vault is read on
// the main thread the same way PasswordSetupSheet's "Přeskočit heslo" path reads it; the bytes are zeroed at once.
import { useEffect, useState } from "react";
import { clearNeedsSeedBackup, clearPendingGiftPassword } from "../lib/gift/giftStore";
import { useT } from "../lib/i18n";
import { decryptMnemonic, loadVault, zeroBytes } from "../lib/vault/crypto";
import { decryptDeviceVaultBytes, hasDeviceVault } from "../lib/vault/deviceVault";
import MnemonicGrid from "./MnemonicGrid";
import { QuillMark } from "./QuillMark";
import { Screen, Sheet, StatusMark, useSheetClose } from "./sheet/PaySheet";

// The words, the "I wrote them down" box and the way out. Shared with PasswordSetupSheet so both ways to the
// backup end on one screen. Clearing the flag is what makes the dashboard banner go away.
export function SeedWordsScreen({ words, onDone }: { words: string[]; onDone: () => void }) {
  const t = useT();
  // Three words per tap, as in onboarding: a passwordless wallet shows them with no password in front, so a glance
  // or an early screenshot takes only a few. The same button turns into "written down" after the last three.
  return (
    <Screen>
      <QuillMark />
      <h2 className="sht-title">{t("Zapiš si seed")}</h2>
      <p className="sht-sub">{t("Na papír, v tomhle pořadí. Bez něj o peníze přijdeš.")}</p>
      <MnemonicGrid
        tiles
        words={words}
        continueLabel={t("Zapsal/a jsem si ho")}
        onContinue={() => {
          clearNeedsSeedBackup();
          onDone();
        }}
      />
    </Screen>
  );
}

export default function SeedBackupSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const [words, setWords] = useState<string[] | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Decided once on open: a password set meanwhile does not switch the sheet under the user.
  const [passwordless] = useState(() => loadVault() === null && hasDeviceVault());
  const [deviceFailed, setDeviceFailed] = useState(false);

  useEffect(() => {
    if (!passwordless) return;
    let cancelled = false;
    void (async () => {
      try {
        const bytes = await decryptDeviceVaultBytes();
        try {
          if (!cancelled) setWords(new TextDecoder().decode(bytes).trim().split(/\s+/));
        } finally {
          zeroBytes(bytes);
        }
      } catch (e) {
        console.error("[seed backup]", e);
        if (!cancelled) setDeviceFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [passwordless]);

  const reveal = async () => {
    const vault = loadVault();
    if (!vault || !password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const m = await decryptMnemonic(vault, password);
      // The password was right and the seed is about to be on screen, so a plaintext copy kept for a gift
      // recipient has nothing left to protect against.
      clearPendingGiftPassword();
      setPassword("");
      setWords(m.split(" "));
    } catch {
      setError(t("Nesprávné heslo."));
    } finally {
      setBusy(false);
    }
  };

  const close = () => closeThen(onClose);

  if (passwordless && !words) {
    return (
      <Sheet closing={closing} onBackdrop={close} screenKey={deviceFailed ? "failed" : "loading"}>
        <Screen>
          {deviceFailed ? (
            <>
              <StatusMark state="warn" />
              <h2 className="sht-title">{t("Seed se nepodařilo načíst")}</h2>
              <button type="button" className="secondary sht-wide" onClick={close}>
                {t("Zavřít")}
              </button>
            </>
          ) : (
            <StatusMark state="progress" />
          )}
        </Screen>
      </Sheet>
    );
  }

  return (
    <Sheet closing={closing} onBackdrop={close} screenKey={words ? "words" : "password"}>
      {words ? (
        <SeedWordsScreen
          words={words}
          onDone={() => {
            setWords(null);
            close();
          }}
        />
      ) : (
        <Screen>
          <StatusMark state="neutral" />
          <h2 className="sht-title">{t("Potvrď heslo")}</h2>
          <p className="sht-sub">{t("Pro zobrazení seed phrase potvrď své heslo.")}</p>
          <input
            className="sht-field"
            type="password"
            placeholder={t("Heslo")}
            value={password}
            autoFocus
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void reveal();
            }}
          />
          {error && <p className="sht-error">{error}</p>}
          <button type="button" className="primary sht-wide" disabled={!password || busy} onClick={() => void reveal()}>
            {busy ? t("Ověřuji…") : t("Zobrazit")}
          </button>
        </Screen>
      )}
    </Sheet>
  );
}
