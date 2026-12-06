// A change that restyles or rewrites the whole screen at once (theme, language)
// crossfades as one view transition. The browser snapshots the
// page before and after `update` and fades between the two images on the compositor, so the
// cost does not grow with the page. `update` must leave the DOM in its final state when it
// returns (wrap React state in flushSync).
//
// Returns false when it did nothing (reduced motion, no support, hidden tab): the caller
// then applies the change its own way. :root[data-xfade] in App.css sets the timing.
const ATTR = "data-xfade";

export function crossfadeScreen(update: () => void): boolean {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
  if (!doc.startViewTransition || document.hidden) return false;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  const root = document.documentElement;
  root.setAttribute(ATTR, "");
  try {
    doc.startViewTransition(update).finished.finally(() => root.removeAttribute(ATTR));
  } catch {
    root.removeAttribute(ATTR);
    return false;
  }
  return true;
}
