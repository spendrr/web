// Room for two columns: the wallet on the left, the page that is open on the right (Dashboard.tsx, .is-wide).
import { useSyncExternalStore } from "react";

// The left column, the gap and a right one that is still a comfortable page. Keep in step with Dashboard.css.
const query = window.matchMedia?.("(min-width: 1040px)");

export function isWide(): boolean {
  return query?.matches ?? false;
}

function subscribe(cb: () => void): () => void {
  query?.addEventListener?.("change", cb);
  return () => query?.removeEventListener?.("change", cb);
}

export function useWide(): boolean {
  return useSyncExternalStore(subscribe, isWide);
}
