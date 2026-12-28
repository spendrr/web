// How much of the page the on-screen keyboard covers. Only while a text field has the focus: without one there is no
// keyboard, yet an installed app on Android can go on reporting a shorter visible page, and a sheet lifted by that
// hangs in the air over nothing.
const NO_KEYBOARD = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

export interface FocusLike {
  tagName: string;
  type?: string;
  isContentEditable?: boolean;
}

export function takesText(el: FocusLike | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea" || el.isContentEditable === true) return true;
  return tag === "input" && !NO_KEYBOARD.has((el.type ?? "text").toLowerCase());
}

export function keyboardCover(pageHeight: number, visible: { height: number; offsetTop: number }, focused: FocusLike | null): number {
  return takesText(focused) ? Math.max(0, Math.round(pageHeight - visible.height - visible.offsetTop)) : 0;
}
