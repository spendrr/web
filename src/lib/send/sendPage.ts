import { getDesignVersion, useDesignVersion } from "../ui/designVersion";

// The Send page (who first, then how much) for everyone. false brings back the
// old one-screen form for V1, the page staying in the V2 beta.
export const SEND_PAGE_FOR_ALL = true;

export function useSendPage(): boolean {
  const v2 = useDesignVersion() === "v2";
  return SEND_PAGE_FOR_ALL || v2;
}

// Outside render (state initialisers, callbacks).
export function sendPageOn(): boolean {
  return SEND_PAGE_FOR_ALL || getDesignVersion() === "v2";
}
