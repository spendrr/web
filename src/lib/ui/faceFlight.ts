// A person's avatar travels between their history row and the payment it opens, and back when the sheet closes: the
// thing you tapped is the thing you get (the chat's photo viewer does the same with its bubble). Navigation only,
// nothing here says whether a payment worked.
//
// A copy flies over the page on the same kind of spring as the sheet while both ends are hidden. Anything that would
// make it wrong (reduced motion, a browser without linear() easing, a row that is gone or scrolled away) means no
// flight at all, and both ends simply show.
import { spring, springEasing } from "./spring";

const FLIGHT = { response: 0.5, damping: 0.86 };
const BACK_MS = 300;
// Not the waiting ring around it, which is drawn first.
const FACE = "svg:not(.history-icon-ring-g), img";

let source: HTMLElement | null = null;

// The tapped row's avatar box; the sheet that mounts next picks it up.
export function flyFrom(el: Element | null): void {
  source = el instanceof HTMLElement ? el : null;
}

const calm = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

function onScreen(el: Element): boolean {
  if (!el.isConnected) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
}

function copyOf(face: Element, box: DOMRect): HTMLElement {
  const c = document.createElement("div");
  c.className = "face-flight";
  c.setAttribute("aria-hidden", "true");
  // Over the sheet (600), under the toast (700).
  c.style.cssText = `position:fixed;z-index:650;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;pointer-events:none;transform-origin:0 0;border-radius:50%;overflow:hidden`;
  const copy = face.cloneNode(true) as HTMLElement | SVGElement;
  copy.removeAttribute("class");
  copy.style.width = "100%";
  copy.style.height = "100%";
  copy.style.visibility = "visible";
  c.append(copy);
  document.body.append(c);
  return c;
}

const between = (a: DOMRect, b: DOMRect) => `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width})`;

// Where an element of the sheet will rest. From layout, not from rects: the sheet and its rows are still moving and
// scaling in.
function restingRect(target: HTMLElement, sheet: HTMLElement | null): DOMRect {
  if (!sheet) return target.getBoundingClientRect();
  const offset = (el: HTMLElement) => {
    let x = 0;
    let y = 0;
    for (let e: HTMLElement | null = el; e; e = e.offsetParent as HTMLElement | null) {
      x += e.offsetLeft + (e === el ? 0 : e.clientLeft);
      y += e.offsetTop + (e === el ? 0 : e.clientTop);
    }
    return { x, y };
  };
  const s = sheet.getBoundingClientRect();
  const t = offset(target);
  const o = offset(sheet);
  const lift = new DOMMatrixReadOnly(getComputedStyle(sheet).transform).m42;
  return new DOMRect(s.left + t.x - o.x, s.top - lift + t.y - o.y, target.offsetWidth, target.offsetHeight);
}

export interface FaceFlight {
  // The sheet starts closing: fly home from wherever the avatar is now.
  back: () => void;
  // The sheet is gone some other way: just show the row again.
  drop: () => void;
}

// Called by the sheet before its first paint, with its own avatar box.
export function flyInto(target: HTMLElement): FaceFlight | null {
  const from = source;
  source = null;
  const face = target.querySelector(FACE);
  const start = from?.querySelector<HTMLElement | SVGElement>(FACE) ?? null;
  if (!from || !face || !start || calm() || !onScreen(start)) return null;

  let flying: { box: HTMLElement; anim: Animation } | null = null;
  const land = () => {
    const f = flying;
    flying = null;
    if (!f) return;
    // Its own landing must not run again for a flight that was cut short.
    f.anim.onfinish = null;
    f.anim.oncancel = null;
    f.anim.cancel();
    f.box.remove();
  };
  const fly = (box: HTMLElement, a: DOMRect, b: DOMRect, timing: KeyframeAnimationOptions, then: () => void): boolean => {
    try {
      const anim = box.animate([{ transform: between(a, b) }, { transform: "none" }], timing);
      const end = () => {
        land();
        then();
      };
      anim.onfinish = end;
      anim.oncancel = end;
      flying = { box, anim };
      return true;
    } catch {
      // No linear() easing here (older Safari).
      box.remove();
      return false;
    }
  };
  const showBoth = () => {
    target.style.visibility = "";
    start.style.visibility = "";
  };

  const a = start.getBoundingClientRect();
  const sheet = target.closest<HTMLElement>(".sht-sheet");
  const b = restingRect(target, sheet);
  const run = spring(FLIGHT, 0, 1000);
  const box = copyOf(face, b);
  const opened = fly(box, a, b, { duration: run.duration, easing: springEasing(run) }, () => {
    target.style.visibility = "";
  });
  if (!opened) return null;
  target.style.visibility = "hidden";
  start.style.visibility = "hidden";
  // The place it flies to can still move: a row loads in and the sheet grows, the keyboard lifts it.
  const follow = () => {
    if (flying?.box !== box) return;
    const now = restingRect(target, sheet);
    box.style.left = `${now.left}px`;
    box.style.top = `${now.top}px`;
    requestAnimationFrame(follow);
  };
  requestAnimationFrame(follow);
  // A finger on the sheet stops it or takes it along, and the avatar with it.
  const caught = () => {
    if (flying?.box !== box) return;
    land();
    target.style.visibility = "";
  };
  sheet?.addEventListener("touchstart", caught, { passive: true, once: true });
  sheet?.addEventListener("pointerdown", caught, { once: true });

  return {
    back: () => {
      // Mid-air the copy is where the eye is, not the avatar under it.
      const now = (flying ? flying.box : face).getBoundingClientRect();
      land();
      if (!onScreen(start)) {
        showBoth();
        return;
      }
      const home = start.getBoundingClientRect();
      const ok = fly(copyOf(face, home), now, home, { duration: BACK_MS, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }, showBoth);
      if (ok) target.style.visibility = "hidden";
      else showBoth();
    },
    drop: () => {
      land();
      showBoth();
    },
  };
}
