// Whether there is a line under the balance (HomeStatus.tsx). With none, the balance stands in the middle of the space
// above the main buttons. What the line says is read over the first seconds, so until then the answer is the one from
// the last time: the balance opens where it is going to stay.
import { useEffect, useState } from "react";

export const HOME_LINE_KEY = "btc-wallet-home-line";

export function homeLineShown(has: boolean, known: boolean, before: boolean): boolean {
  return has || (!known && before);
}

// Only a hint for the layout: a full or blocked storage must not take the wallet down with it.
export function readHomeLine(storage: () => Storage = () => localStorage): boolean {
  try {
    return storage().getItem(HOME_LINE_KEY) === "1";
  } catch {
    return false;
  }
}

export function rememberHomeLine(has: boolean, storage: () => Storage = () => localStorage): void {
  try {
    if (has) storage().setItem(HOME_LINE_KEY, "1");
    else storage().removeItem(HOME_LINE_KEY);
  } catch {
    // the next start opens without a line and moves once
  }
}

export function useHomeLine(has: boolean, known: boolean): boolean {
  const [before] = useState(() => readHomeLine());
  useEffect(() => {
    if (known) rememberHomeLine(has);
  }, [has, known]);
  return homeLineShown(has, known, before);
}
