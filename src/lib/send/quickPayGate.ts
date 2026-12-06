import { useDesignVersion } from "../ui/designVersion";

// Spend limits and quick pay (quickPay.ts) for everyone. false brings back the
// old V1 rule (typed amounts up to 1000 sats without the confirm sheet, no
// limits settings), the two staying in the V2 beta.
export const QUICK_PAY_FOR_ALL = true;

export function useQuickPay(): boolean {
  const v2 = useDesignVersion() === "v2";
  return QUICK_PAY_FOR_ALL || v2;
}
