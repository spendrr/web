// Chrome's virtual keyboard laid over the page instead of pushing it. The browser then moves nothing on its own, says
// how tall the keyboard will be as it starts to slide (the visible page shrinks only once it is up, and once more for
// the password bar, which this mode does not show), and CSS can follow it with env(keyboard-inset-height).
// Measured in Chrome 133 on Android 16, 2026-12-28: told after 115 ms instead of 406 and 498.
export type VirtualKeyboard = EventTarget & { overlaysContent: boolean; boundingRect: { height: number } };

export const virtualKeyboard = (): VirtualKeyboard | undefined =>
  (navigator as Navigator & { virtualKeyboard?: VirtualKeyboard }).virtualKeyboard;

let holders = 0;
let before = false;

// On until every holder let go; then as it was, since a page under a sheet may want it for itself.
export function holdKeyboardOverlay(vk = virtualKeyboard()): () => void {
  if (!vk) return () => {};
  if (holders++ === 0) before = vk.overlaysContent;
  vk.overlaysContent = true;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holders === 0) vk.overlaysContent = before;
  };
}
