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
  // An island already there flies in its own layer above the avatar (motion.css). One that comes during the flight can get
  // no layer any more and would pass under it: it waits for the end (UnlockScreen.css).
  transition.ready
    .then(() => {
      for (const el of document.querySelectorAll<HTMLElement>(".toast-island-wrap")) el.dataset.layered = "1";
      if (last === transition) root.dataset.unlockFlight = "ready";
    })
    .catch(() => {});
  // A lock during the flight in starts the next one: only the last one tidies up.
  transition.finished
    .catch(() => {})
    .finally(() => {
      if (last === transition) delete root.dataset.unlockFlight;
    });
  return transition;
}
