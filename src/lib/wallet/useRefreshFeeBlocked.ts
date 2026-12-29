// For as long as the worker stops refreshes over their price (refreshFeeCeiling.ts): that it does, and how long until
// the first coin expires. There is no override, so the way out, if the price stays, is an emergency exit while the
// coins are still alive. Asks the wallet nothing while refreshes run.
import { useEffect, useState, useSyncExternalStore } from "react";
import { isRefreshFeeBlocked, subscribeRefreshFeeBlocked, type WalletClient } from "./bark";
import { TIMEOUT_MESSAGE, WALLET_CALL_TIMEOUT_MS, withTimeout } from "./walletCall";

// A block is ~10 minutes: reading the expiry again this often keeps the countdown honest.
const EXPIRY_POLL_MS = 10 * 60_000;

export function useRefreshFeeBlocked(wallet: WalletClient): { blocked: boolean; expiresInBlocks: number | null } {
  const blocked = useSyncExternalStore(subscribeRefreshFeeBlocked, isRefreshFeeBlocked);
  const [expiresInBlocks, setExpiresIn] = useState<number | null>(null);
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
  return { blocked, expiresInBlocks };
}
