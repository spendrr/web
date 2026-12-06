// Spring motion and drag-to-dismiss for the shared bottom sheet.
//
// - Opens and closes on a spring (src/lib/ui/spring.ts) played through the Web Animations
//   API, so it runs on the compositor. The open starts with some speed of its own; a
//   spring released from rest starts sluggishly.
// - Follows the finger 1:1 when dragged down, rubber-bands when pulled up. A flick or a long
//   enough drag dismisses through `onDismiss` (the same path as a backdrop tap), keeping the
//   finger's speed; otherwise it springs back.
// - Can be caught mid-flight: touching it while it opens freezes it where it is; letting go
//   continues from there with the speed it had.
//
// A touch that starts in a scrolled inner list scrolls the list; only once that list is at
// its top does a downward drag move the sheet (touchmove is cancelled only for a drag the
// sheet claims). Outside inner lists the sheet has touch-action: none unless it overflows
// itself, so the browser never waits on a touch it could not have used. Text fields and
// range inputs never start a drag.
//
// The dim is its own element with a plain opacity (not a custom property, which every
// descendant inherits and so would restyle the whole sheet on each finger move).
//
// The exit is cut to SHEET_EXIT_MS: callers unmount the sheet that long after `closing`
// turns on (useSheetClose), so the close spring is fast enough to be nearly done by then.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { rubberBand, sampleSpring, spring, springEasing, VelocityTracker, type SpringConfig, type SpringRun } from "../../lib/ui/spring";

// A calm landing with a small overshoot (about 1 % of the travel, ~5 px on a phone sheet).
const OPEN: SpringConfig = { response: 0.55, damping: 0.82 };
// Opening speed in sheet heights per second. A spring released from rest starts sluggishly;
// this gives it a gentle push (V1's curve starts at about 4.3).
const OPEN_KICK = 2.5;
const DIM_IN_MS = 320;
const DIM_OUT_MS = 240;
const CLOSE: SpringConfig = { response: 0.22, damping: 1 };
// Left of SHEET_EXIT_MS for the render that applies `closing`.
const EXIT_PLAY_MS = 240;
const SLOP_PX = 5;
const DISMISS_SPEED = 900; // px/s downward
const DISMISS_FRACTION = 0.45; // of the sheet's height, after coasting
const COAST_S = 0.2;
const RUBBER_PX = 140;
// Where a dismiss that the caller did not act on turns back.
const DISMISS_GRACE_MS = 120;
const NO_DRAG = 'input, textarea, select, [contenteditable="true"], [data-sheet-no-drag]';

const LANDED_EVENT = "sht-landed";

/**
 * Runs `then` once the sheet holding `el` has landed: when its open spring settles, or after
 * `fallbackMs` for a sheet without the spring (reduced motion) or one already landed.
 * Returns a cleanup. For work that must not race the entrance, like opening the keyboard.
 */
export function whenSheetLanded(el: Element | null, fallbackMs: number, then: () => void): () => void {
  const sheet = el?.closest<HTMLElement>(".sht-sheet.is-spring");
  if (!sheet || sheet.dataset.landed) {
    const t = window.setTimeout(then, fallbackMs);
    return () => window.clearTimeout(t);
  }
  const on = () => then();
  sheet.addEventListener(LANDED_EVENT, on, { once: true });
  return () => sheet.removeEventListener(LANDED_EVENT, on);
}

interface Run {
  spring: SpringRun;
  anim: Animation;
  target: "open" | "closed";
}

export function useSheetSpring(
  enabled: boolean,
  sheetRef: RefObject<HTMLDivElement | null>,
  dimRef: RefObject<HTMLDivElement | null>,
  closing: boolean,
  onDismiss: (() => void) | undefined,
): void {
  const closingRef = useRef(closing);
  const dismissRef = useRef(onDismiss);
  const ctl = useRef<ReturnType<typeof controller> | null>(null);
  // Before the open effect below and before any event can read them.
  useLayoutEffect(() => {
    closingRef.current = closing;
    dismissRef.current = onDismiss;
  });

  // Before first paint, so the sheet is never seen at rest before it rises.
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    const dim = dimRef.current;
    if (!enabled || !sheet || !dim) return;
    const c = controller(sheet, dim, closingRef, dismissRef);
    ctl.current = c;
    c.open();
    return () => {
      c.dispose();
      ctl.current = null;
    };
  }, [enabled, sheetRef, dimRef]);

  useEffect(() => {
    if (closing) ctl.current?.close();
  }, [closing]);
}

function controller(
  sheet: HTMLDivElement,
  dim: HTMLDivElement,
  closingRef: { current: boolean },
  dismissRef: { current: (() => void) | undefined },
) {
  let y = 0;
  let run: Run | null = null;
  let graceTimer = 0;

  const restY = () => sheet.getBoundingClientRect().top - y;
  // Fully below the screen edge, wherever the sheet rests (keyboard, step height).
  const closedY = () => window.innerHeight - restY() + 24;

  const dimFor = (offset: number) => Math.max(0, Math.min(1, 1 - offset / Math.max(1, closedY())));
  // A Web Animation, not a CSS transition: a transition does not start on an element
  // inserted in this same frame, so the dim would pop in.
  let dimAnim: Animation | null = null;
  const fadeDim = (to: number, ms: number, easing: string) => {
    const from = Number(getComputedStyle(dim).opacity);
    dimAnim?.cancel();
    dim.style.opacity = String(to);
    dimAnim = Math.abs(from - to) < 0.01 ? null : dim.animate([{ opacity: from }, { opacity: to }], { duration: ms, easing });
  };
  const holdDim = (offset: number) => {
    dimAnim?.cancel();
    dimAnim = null;
    dim.style.opacity = dimFor(offset).toFixed(3);
  };

  const place = (offset: number) => {
    y = offset;
    sheet.style.transform = offset === 0 ? "" : `translateY(${offset}px)`;
  };

  /** Freezes a running spring where it is now; returns its velocity, px/s. */
  const halt = (): number => {
    if (!run) return 0;
    const s = sampleSpring(run.spring, Number(run.anim.currentTime ?? 0));
    run.anim.cancel();
    run = null;
    place(s.y);
    return s.v;
  };

  const animate = (target: "open" | "closed", velocity: number, cutMs?: number) => {
    halt();
    const to = target === "open" ? 0 : closedY();
    const s = spring(target === "open" ? OPEN : CLOSE, y, to, velocity);
    const playMs = cutMs === undefined ? s.duration : Math.min(cutMs, s.duration);
    const end = sampleSpring(s, playMs).y;
    const anim = sheet.animate([{ transform: `translateY(${y}px)` }, { transform: `translateY(${end}px)` }], {
      duration: playMs,
      easing: springEasing(s, playMs),
      fill: "forwards",
    });
    const mine: Run = { spring: s, anim, target };
    run = mine;
    if (!closingRef.current) fadeDim(dimFor(to), DIM_IN_MS, "ease-out");
    anim.finished.then(
      () => {
        if (run !== mine) return;
        run = null;
        place(end);
        anim.cancel();
        if (target === "open" && !sheet.dataset.landed) {
          sheet.dataset.landed = "1";
          sheet.dispatchEvent(new Event(LANDED_EVENT));
        }
      },
      () => {}, // cancelled by halt(): whoever halted owns the next move
    );
  };

  // ---- gesture ----

  type Drag = { x0: number; y0: number; base: number; scroller: Element | null; state: "pending" | "drag" | "native"; resume: Run["target"] | null; resumeV: number };
  let drag: Drag | null = null;
  const tracker = new VelocityTracker();
  let swallowClick = false;

  // Nearest scrollable ancestor of the touch, up to and including the sheet.
  const scrollerOf = (target: Element): Element | null => {
    for (let el: Element | null = target; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1) {
        const o = getComputedStyle(el).overflowY;
        if (o === "auto" || o === "scroll") return el;
      }
      if (el === sheet) break;
    }
    return null;
  };

  const start = (target: EventTarget | null, x: number, py: number, t: number) => {
    if (closingRef.current || !(target instanceof Element) || target.closest(NO_DRAG)) return;
    const resume = run?.target ?? null;
    const resumeV = halt();
    window.clearTimeout(graceTimer);
    drag = { x0: x, y0: py, base: y, scroller: scrollerOf(target), state: "pending", resume, resumeV };
    tracker.reset();
    tracker.add(t, y);
  };

  /** Returns true when the sheet owns this move (the caller cancels the native one). */
  const move = (x: number, py: number, t: number): boolean => {
    const d = drag;
    if (!d || d.state === "native") return false;
    const dy = py - d.y0;
    if (d.state === "pending") {
      const dx = x - d.x0;
      // Not cancelled yet: Chrome blocks the whole scroll if the first touchmove is.
      if (Math.abs(dy) < SLOP_PX && Math.abs(dx) < SLOP_PX) return false;
      const vertical = Math.abs(dy) > Math.abs(dx);
      const atTop = !d.scroller || d.scroller.scrollTop <= 0;
      // Down from a list's top, any vertical move with nothing to scroll (up rubber-bands),
      // or a sheet caught away from rest.
      const claim = vertical && ((dy > 0 && atTop) || !d.scroller || d.base !== 0);
      if (!claim) {
        d.state = "native";
        if (d.resume) animate(d.resume, d.resumeV);
        return false;
      }
      d.state = "drag";
      d.y0 = py; // no jump by the slop distance
    }
    const raw = d.base + (py - d.y0);
    place(raw < 0 ? -rubberBand(-raw, RUBBER_PX) : raw);
    holdDim(y);
    tracker.add(t, raw);
    return true;
  };

  const end = (t: number, cancelled: boolean) => {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.state !== "drag") {
      // A tap that caught the sheet mid-flight: carry on as before.
      if (d.state === "pending" && d.resume) animate(d.resume, d.resumeV);
      return;
    }
    swallowClick = true;
    window.setTimeout(() => (swallowClick = false), 0);
    const v = cancelled ? 0 : tracker.velocity(t);
    const height = sheet.offsetHeight;
    const dismiss = dismissRef.current;
    if (dismiss && !cancelled && (v > DISMISS_SPEED || y + v * COAST_S > height * DISMISS_FRACTION)) {
      // Head off screen at once; `closing` takes over with the exit cut. A caller that does
      // not close (its backdrop action asks first) gets the sheet back.
      animate("closed", v);
      dismiss();
      graceTimer = window.setTimeout(() => {
        if (!closingRef.current && run?.target === "closed") animate("open", sampleSpring(run.spring, Number(run.anim.currentTime ?? 0)).v);
      }, DISMISS_GRACE_MS);
    } else {
      animate("open", v);
    }
  };

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      if (drag) end(e.timeStamp, true);
      return;
    }
    const p = e.touches[0];
    start(e.target, p.clientX, p.clientY, e.timeStamp);
  };
  const onTouchMove = (e: TouchEvent) => {
    const p = e.touches[0];
    if (p && move(p.clientX, p.clientY, e.timeStamp) && e.cancelable) e.preventDefault();
  };
  const onTouchEnd = (e: TouchEvent) => end(e.timeStamp, e.type === "touchcancel");

  // Mouse, for desktop. Touch goes through the touch events above (they can be cancelled to
  // stop a scroll; pointer events cannot).
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    start(e.target, e.clientX, e.clientY, e.timeStamp);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || !drag) return;
    const wasDragging = drag.state === "drag";
    if (move(e.clientX, e.clientY, e.timeStamp) && drag?.state === "drag") {
      if (!wasDragging) sheet.setPointerCapture(e.pointerId);
      e.preventDefault();
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    if (e.pointerType === "mouse") end(e.timeStamp, e.type === "pointercancel");
  };
  const onClickCapture = (e: MouseEvent) => {
    if (!swallowClick) return;
    e.stopPropagation();
    e.preventDefault();
  };

  sheet.addEventListener("touchstart", onTouchStart, { passive: true });
  sheet.addEventListener("touchmove", onTouchMove, { passive: false });
  sheet.addEventListener("touchend", onTouchEnd);
  sheet.addEventListener("touchcancel", onTouchEnd);
  sheet.addEventListener("pointerdown", onPointerDown);
  sheet.addEventListener("pointermove", onPointerMove);
  sheet.addEventListener("pointerup", onPointerUp);
  sheet.addEventListener("pointercancel", onPointerUp);
  sheet.addEventListener("click", onClickCapture, true);

  // touch-action: none only while the sheet has nothing of its own to scroll (keyboard up,
  // a tall step): then it must stay pannable.
  const fit = () => sheet.classList.toggle("is-overflowing", sheet.scrollHeight > sheet.clientHeight + 1);
  const ro = new ResizeObserver(fit);
  ro.observe(sheet);
  if (sheet.firstElementChild) ro.observe(sheet.firstElementChild);
  fit();

  return {
    open() {
      dim.style.opacity = "0"; // animate() fades it in
      const from = closedY();
      place(from);
      animate("open", -OPEN_KICK * from);
    },
    close() {
      window.clearTimeout(graceTimer);
      drag = null;
      fadeDim(0, DIM_OUT_MS, "ease-in");
      const v = run ? sampleSpring(run.spring, Number(run.anim.currentTime ?? 0)).v : 0;
      animate("closed", Math.max(0, v), EXIT_PLAY_MS);
    },
    dispose() {
      window.clearTimeout(graceTimer);
      run?.anim.cancel();
      run = null;
      dimAnim?.cancel();
      sheet.removeEventListener("touchstart", onTouchStart);
      sheet.removeEventListener("touchmove", onTouchMove);
      sheet.removeEventListener("touchend", onTouchEnd);
      sheet.removeEventListener("touchcancel", onTouchEnd);
      sheet.removeEventListener("pointerdown", onPointerDown);
      sheet.removeEventListener("pointermove", onPointerMove);
      sheet.removeEventListener("pointerup", onPointerUp);
      sheet.removeEventListener("pointercancel", onPointerUp);
      sheet.removeEventListener("click", onClickCapture, true);
      ro.disconnect();
      sheet.style.transform = "";
      sheet.classList.remove("is-overflowing");
      delete sheet.dataset.landed;
    },
  };
}
