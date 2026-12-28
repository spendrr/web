import { flushSync } from "react-dom";

// Between the unlock screen and the wallet, both ways: one crossfade in which the
// user's avatar flies between the middle and the header (UnlockScreen.css).
let last: ViewTransition | null = null;

export function withUnlockFlight(enter: () => void): ViewTransition {
  const root = document.documentElement;
  root.dataset.unlockFlight = "1";
  const transition = document.startViewTransition(() => flushSync(enter));
  last = transition;
  // The browser skips the animation (rejecting these) e.g. when the tab goes
  // hidden mid-transition; the swap itself still happens.
  transition.ready.catch(() => {});
  // A lock during the flight in starts the next one: only the last one tidies up.
  transition.finished
    .catch(() => {})
    .finally(() => {
      if (last === transition) delete root.dataset.unlockFlight;
    });
  return transition;
}
