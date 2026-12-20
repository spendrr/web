import { useSyncExternalStore } from "react";
import { useT } from "../lib/i18n";
import { isRefreshFeeBlocked, subscribeRefreshFeeBlocked } from "../lib/wallet/bark";

// Shown for as long as the worker stops refreshes over their price (refreshFeeCeiling.ts). There is no override, so
// the way out, if the price stays, is an emergency exit while the coins are still alive.
export function RefreshFeeWarning({ onExit }: { onExit: () => void }) {
  const t = useT();
  const blocked = useSyncExternalStore(subscribeRefreshFeeBlocked, isRefreshFeeBlocked);
  if (!blocked) return null;
  return (
    <div className="onchain-receive-toast" role="alert">
      <span>{t("Obnova je drahá")}</span>
      <button type="button" className="small" onClick={onExit}>
        {t("Nouzový exit")}
      </button>
    </div>
  );
}
