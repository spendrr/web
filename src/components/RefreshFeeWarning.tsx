import { useEffect, useState, useSyncExternalStore } from "react";
import { useLang, useT } from "../lib/i18n";
import { isRefreshFeeBlocked, subscribeRefreshFeeBlocked, type WalletClient } from "../lib/wallet/bark";
import { TIMEOUT_MESSAGE, WALLET_CALL_TIMEOUT_MS, withTimeout } from "../lib/wallet/walletCall";
import { refreshFeeWarningText } from "../lib/wallet/refreshFeeWarningText";

// A block is ~10 minutes: reading the expiry again this often keeps the countdown honest.
const EXPIRY_POLL_MS = 10 * 60_000;

// Shown for as long as the worker stops refreshes over their price (refreshFeeCeiling.ts). There is no override, so
// the way out, if the price stays, is an emergency exit while the coins are still alive: the line says how long that is.
export function RefreshFeeWarning({ wallet, onExit }: { wallet: WalletClient; onExit: () => void }) {
  const t = useT();
  const lang = useLang();
  const blocked = useSyncExternalStore(subscribeRefreshFeeBlocked, isRefreshFeeBlocked);
  const [expiresIn, setExpiresIn] = useState<number | null>(null);
  useEffect(() => {
    if (!blocked) return;
    let live = true;
    const read = () =>
      Promise.all([
        withTimeout(wallet.getFirstExpiringVtxoBlockheight(), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE),
        withTimeout(wallet.onchainWallet.tipHeight(), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE),
      ]).then(
        ([expiry, tip]) => live && setExpiresIn(typeof expiry === "number" && tip > 0 ? expiry - tip : null),
        // Unknown is shown as no time at all, never as a guess.
        () => live && setExpiresIn(null),
      );
    void read();
    const timer = setInterval(() => void read(), EXPIRY_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [blocked, wallet]);
  if (!blocked) return null;
  return (
    <div className="onchain-receive-toast" role="alert">
      <span>{refreshFeeWarningText(expiresIn, lang, t)}</span>
      <button type="button" className="small" onClick={onExit}>
        {t("Nouzový exit")}
      </button>
    </div>
  );
}
