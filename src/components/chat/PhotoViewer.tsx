// A photo full screen: double tap or double click zooms in and back, a pinch or
// the wheel zooms freely, a drag pans while zoomed, a tap beside the picture,
// Escape and the system back close it. The bubble holds only a small picture, so
// it shows at once (scaled up) while the full one is decoded, by jpeg-js in its
// worker (photoDecode.ts), and replaces it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PhotoDecodeResult } from "../../lib/chat/photoDecodeClient";
import { createPortal } from "react-dom";
import { useT } from "../../lib/i18n";
import { useBackLayer } from "../../lib/ui/backLayers";
import { EASE, isMotionOn } from "../../lib/ui/motion";

const MAX_ZOOM = 6;
const DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 320;
const TAP_SLOP_PX = 10;
const DOUBLE_TAP_SLOP_PX = 32;

interface View {
  s: number;
  x: number;
  y: number;
}

interface Pt {
  x: number;
  y: number;
}

// What is saved is the picture this page decoded, written out again by the
// browser's own encoder: not the sender's bytes, which carry whatever they like
// (metadata, data after the end of the file) and which the system's preview
// would hand to a native decoder. Where the file goes: the share sheet on a
// phone (it offers "Save image"), a plain download elsewhere. An installed PWA
// on iOS ignores `download`.
async function savePhoto(from: HTMLCanvasElement, id: string): Promise<void> {
  const blob = await new Promise<Blob | null>((resolve) => from.toBlob(resolve, "image/jpeg", 0.92));
  if (!blob) return;
  const file = new File([blob], `spendrr-${id.slice(0, 8)}.jpg`, { type: "image/jpeg" });
  if (window.matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function SaveGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </svg>
  );
}

function CloseMark() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

// The viewer is rendered inside the message bubble's React tree, and React
// events bubble through a portal. Without this a pan or tap in the viewer
// reaches the bubble's swipe-to-reply, long press and click handlers (a swipe
// right replied and opened the keyboard).
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const keepInside = {
  onPointerDown: stop,
  onPointerMove: stop,
  onPointerUp: stop,
  onPointerCancel: stop,
  onTouchStart: stop,
  onTouchMove: stop,
  onTouchEnd: stop,
  onMouseDown: stop,
  onClick: stop,
  onDoubleClick: stop,
  onContextMenu: stop,
};

// The part of the bubble's picture that the message list cuts off (scrolled under the header or the message field),
// as a clip of the flying picture: it lands the way the bubble shows it instead of over the field. In percent, so the
// clip scales with the flight.
function bubbleClip(source: HTMLCanvasElement | null, size: { w: number; h: number }): string {
  const from = source?.getBoundingClientRect();
  const list = source?.closest(".cht-messages")?.getBoundingClientRect();
  if (!from || !list || from.width < 4) return "inset(0% 0% 0% 0%)";
  const height = (from.width * size.h) / size.w;
  const top = from.top + from.height / 2 - height / 2;
  const cut = (hidden: number) => Math.min(100, Math.max(0, (hidden / height) * 100));
  return `inset(${cut(list.top - top)}% 0% ${cut(top + height - list.bottom)}% 0%)`;
}

export default function PhotoViewer({
  source,
  size,
  id,
  load,
  onClose: onClosed,
}: {
  source: { current: HTMLCanvasElement | null };
  size: { w: number; h: number };
  id: string;
  load: (signal: AbortSignal) => Promise<PhotoDecodeResult>;
  onClose: () => void;
}) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  const [animate, setAnimate] = useState(false);
  const viewRef = useRef(view);
  const vpRef = useRef(vp);
  const pointers = useRef(new Map<number, Pt>());
  const pinch = useRef<{ dist: number; s: number } | null>(null);
  const tap = useRef<{ at: number; x: number; y: number; moved: boolean; downAt: number; onImage: boolean } | null>(null);
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const saving = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const closeOnClick = useRef(false);

  const bar = useRef<HTMLDivElement>(null);
  const closing = useRef(false);

  // Where the bubble's picture is, as the transform that puts the viewer's
  // picture exactly over it: the viewer opens out of the bubble and closes back
  // into it.
  const overBubble = useCallback((): string | null => {
    const from = source.current?.getBoundingClientRect();
    const { w, h } = vpRef.current;
    const fitScale = Math.min(w / size.w, h / size.h, 2);
    const shown = size.w * fitScale;
    if (!from || from.width < 4 || from.height < 4) return null;
    const dx = from.left + from.width / 2 - w / 2;
    const dy = from.top + from.height / 2 - h / 2;
    return `translate(${dx}px, ${dy}px) scale(${from.width / shown})`;
  }, [source, size.w, size.h]);

  // Closes after the picture has flown back; at once without motion.
  const onClose = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const el = canvas.current;
    const root = dialog.current;
    const target = overBubble();
    if (!isMotionOn() || !el || !root) {
      onClosed();
      return;
    }
    const total = 260;
    // The backdrop stays until the picture is nearly home: fading it first would
    // show the chat (names, bubbles) under a picture still in flight.
    root.animate([{ backgroundColor: "rgb(0 0 0 / 0.94)" }, { backgroundColor: "rgb(0 0 0 / 0)" }], {
      duration: 110,
      delay: 150,
      easing: "linear",
      fill: "both",
    });
    bar.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" });
    // Ease in and out: the long slow tail the opening curve ends with would
    // read as the picture hanging above its bubble.
    const current = getComputedStyle(el).transform;
    const clip = target ? bubbleClip(source.current, size) : "inset(0% 0% 0% 0%)";
    el.animate(
      [
        { transform: current === "none" ? "none" : current, clipPath: "inset(0% 0% 0% 0%)" },
        { transform: target ?? "scale(0.92)", clipPath: clip },
      ],
      { duration: total, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
    );
    // The bubble's own picture comes back under the landing one, which then
    // fades off it: any difference in size or edge never shows as a jump. Only
    // once the backdrop is gone: earlier it shows the bubble still darkened
    // through the fading copy, and the picture blinks.
    const fade = el.animate([{ opacity: 1 }, { opacity: 0 }], { delay: total, duration: 90, easing: "linear", fill: "forwards" });
    window.setTimeout(() => {
      if (source.current) source.current.style.visibility = "";
    }, total * 0.65);
    fade.finished.then(onClosed, onClosed);
  }, [onClosed, overBubble, source, size]);

  useBackLayer(true, onClose);

  // The bubble's own picture is out of sight while the viewer shows it: no second
  // copy under the one in flight.
  useLayoutEffect(() => {
    const from = source.current;
    if (from) from.style.visibility = "hidden";
    return () => {
      if (from) from.style.visibility = "";
    };
  }, [source]);

  // Opens out of the bubble.
  useLayoutEffect(() => {
    if (!isMotionOn()) return;
    const el = canvas.current;
    const root = dialog.current;
    const from = overBubble();
    if (!el || !root) return;
    const timing = { duration: 300, easing: EASE.morph };
    // Dark almost at once, so the chat does not show through the picture on its way.
    root.animate([{ backgroundColor: "rgb(0 0 0 / 0)" }, { backgroundColor: "rgb(0 0 0 / 0.94)" }], {
      duration: 110,
      easing: "linear",
      fill: "backwards",
    });
    bar.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, delay: 120, fill: "backwards" });
    const whole = "inset(0% 0% 0% 0%)";
    el.animate(from ? [{ transform: from, clipPath: bubbleClip(source.current, size) }, { transform: "translate(0px, 0px) scale(1)", clipPath: whole }] : [{ opacity: 0, transform: "scale(0.94)" }, { opacity: 1, transform: "scale(1)" }], timing);
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handlers read the latest values through refs, so a fast gesture does not
  // act on the render before.
  useLayoutEffect(() => {
    viewRef.current = view;
    vpRef.current = vp;
  });

  // The picture fits the screen at 1x.
  const fit = Math.min(vp.w / size.w, vp.h / size.h, 2);
  const dw = size.w * fit;
  const dh = size.h * fit;

  useLayoutEffect(() => {
    const el = canvas.current;
    const from = source.current;
    if (!el) return;
    el.width = size.w;
    el.height = size.h;
    if (from && from.width > 0) el.getContext("2d")?.drawImage(from, 0, 0, size.w, size.h);
  }, [source, size]);

  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal).then((img) => {
      const el = canvas.current;
      if (abort.signal.aborted || !img || img === "timeout" || !el) return;
      el.width = img.width;
      el.height = img.height;
      el.getContext("2d")?.putImageData(new ImageData(img.rgba as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
      setFull(true);
    });
    return () => abort.abort();
    // The picture is fixed for the life of the viewer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A keyboard left open by the message field would stay over the picture, and
  // typing would still go to the hidden field: focus moves into the viewer.
  useEffect(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    dialog.current?.focus();
  }, []);

  useEffect(() => {
    const onResize = () => {
      setVp({ w: window.innerWidth, h: window.innerHeight });
      setView({ s: 1, x: 0, y: 0 });
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") {
        // Focus stays on the viewer's own buttons.
        e.preventDefault();
        const buttons = [...(dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
        if (buttons.length === 0) return;
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(at + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const clamp = (v: View): View => {
    const { w, h } = vpRef.current;
    const maxX = Math.max(0, (dw * v.s - w) / 2);
    const maxY = Math.max(0, (dh * v.s - h) / 2);
    return { s: v.s, x: Math.min(maxX, Math.max(-maxX, v.x)), y: Math.min(maxY, Math.max(-maxY, v.y)) };
  };

  // Zoom to `s2` keeping the picture point under (px, py) where it is.
  const zoomAt = (px: number, py: number, s2: number, from: View = viewRef.current): View => {
    const s = Math.min(MAX_ZOOM, Math.max(1, s2));
    if (s === 1) return { s: 1, x: 0, y: 0 };
    const { w, h } = vpRef.current;
    const ratio = s / from.s;
    const ox = px - w / 2;
    const oy = py - h / 2;
    return clamp({ s, x: ox - (ox - from.x) * ratio, y: oy - (oy - from.y) * ratio });
  };

  // The wheel needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setAnimate(false);
      setView(zoomAt(e.clientX, e.clientY, viewRef.current.s * Math.exp(-e.deltaY * 0.0015)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // zoomAt reads refs only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dw, dh]);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setAnimate(false);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: viewRef.current.s };
      tap.current = null;
    } else {
      tap.current = {
        at: Date.now(),
        downAt: Date.now(),
        x: e.clientX,
        y: e.clientY,
        moved: false,
        onImage: e.target instanceof HTMLCanvasElement,
      };
    }
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size >= 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      setView(zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (pinch.current.s * dist) / pinch.current.dist));
      return;
    }
    const t0 = tap.current;
    if (t0 && Math.hypot(e.clientX - t0.x, e.clientY - t0.y) > TAP_SLOP_PX) t0.moved = true;
    if (viewRef.current.s > 1) {
      const v = viewRef.current;
      setView(clamp({ s: v.s, x: v.x + (e.clientX - prev.x), y: v.y + (e.clientY - prev.y) }));
    }
  };

  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const t0 = tap.current;
    tap.current = null;
    if (!t0 || t0.moved || Date.now() - t0.downAt > 400) return;
    const now = Date.now();
    const last = lastTap.current;
    if (last && now - last.at < DOUBLE_TAP_MS && Math.hypot(e.clientX - last.x, e.clientY - last.y) < DOUBLE_TAP_SLOP_PX) {
      lastTap.current = null;
      setAnimate(true);
      const v = viewRef.current;
      setView(v.s > 1 ? { s: 1, x: 0, y: 0 } : zoomAt(e.clientX, e.clientY, DOUBLE_TAP_ZOOM));
      return;
    }
    lastTap.current = { at: now, x: e.clientX, y: e.clientY };
    // A tap beside the picture closes it; on the picture it only waits for a second tap.
    // Closed on the click that follows, so that click stays inside the viewer
    // and does not land on the bubble underneath.
    if (!t0.onImage && viewRef.current.s === 1) closeOnClick.current = true;
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    pinch.current = null;
    tap.current = null;
  };

  const save = () => {
    if (saving.current || !full) return;
    const pixels = canvas.current;
    if (!pixels) return;
    saving.current = true;
    void savePhoto(pixels, id).finally(() => {
      saving.current = false;
    });
  };

  return createPortal(
    <div
      className="cht-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={t("Fotka")}
      tabIndex={-1}
      ref={dialog}
      {...keepInside}
    >
      <div
        ref={stage}
        className="cht-viewer-stage"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onPointerCancel}
        onClick={() => {
          if (!closeOnClick.current) return;
          closeOnClick.current = false;
          onClose();
        }}
      >
        <canvas
          ref={canvas}
          className={`cht-viewer-img${animate ? " is-animated" : ""}`}
          style={{ width: dw, height: dh, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
        />
      </div>
      <div className="cht-viewer-bar" ref={bar}>
        <button type="button" className="cht-viewer-btn" aria-label={t("Uložit fotku")} disabled={!full} onClick={save}>
          <SaveGlyph />
        </button>
        <button type="button" className="cht-viewer-btn" aria-label={t("Zavřít")} onClick={onClose}>
          <CloseMark />
        </button>
      </div>
    </div>,
    document.body,
  );
}
