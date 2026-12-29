// Damped spring solved in closed form, sampled into a CSS `linear()` easing.
//
// The motion runs as a Web Animations API animation (compositor-side, smooth while the main
// thread is busy). Because the curve is known exactly, position and velocity at any moment
// can be read back from the animation's currentTime: that is what makes a sheet catchable in
// mid-flight and lets a release keep the finger's speed.

export interface SpringConfig {
  /** Seconds for one undamped oscillation (SwiftUI's "response"). */
  response: number;
  /** 1 = critically damped (no overshoot); below 1 overshoots. */
  damping: number;
}

export interface SpringRun {
  from: number;
  to: number;
  /** Until it is within half a pixel and nearly still, ms. */
  duration: number;
  /** Progress (0 at `from`, 1 at `to`, may overshoot) and its rate per second, at t seconds. */
  at(t: number): { p: number; v: number };
}

// Displacement x(t) of a unit spring released at x = 1 with velocity dx0.
function displacement(cfg: SpringConfig, dx0: number): (t: number) => number {
  const w0 = (2 * Math.PI) / cfg.response;
  const z = cfg.damping;
  if (z < 1) {
    const wd = w0 * Math.sqrt(1 - z * z);
    const b = (z * w0 + dx0) / wd;
    return (t) => Math.exp(-z * w0 * t) * (Math.cos(wd * t) + b * Math.sin(wd * t));
  }
  if (z === 1) return (t) => Math.exp(-w0 * t) * (1 + (dx0 + w0) * t);
  const s = Math.sqrt(z * z - 1);
  const r1 = -w0 * (z - s);
  const r2 = -w0 * (z + s);
  const c2 = (dx0 - r1) / (r2 - r1);
  return (t) => (1 - c2) * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
}

const MAX_SECONDS = 3;

/** A spring from `from` to `to` (px) starting at `velocity` px/s along the same axis. */
export function spring(cfg: SpringConfig, from: number, to: number, velocity = 0): SpringRun {
  const span = to - from;
  // Already there: nothing to animate (keyframes from == to could not show a throw anyway).
  if (Math.abs(span) < 0.5) return { from, to, duration: 1, at: () => ({ p: 1, v: 0 }) };
  const x = displacement(cfg, -velocity / span);
  // Central difference; the closed form is valid for t < 0 too.
  const h = 1e-4;
  const at = (t: number) => ({ p: 1 - x(t), v: -(x(t + h) - x(t - h)) / (2 * h) });
  const step = 1 / 240;
  let t = 0;
  let still = 0;
  while (t < MAX_SECONDS) {
    t += step;
    const { p, v } = at(t);
    still = Math.abs((1 - p) * span) < 0.5 && Math.abs(v * span) < 20 ? still + step : 0;
    if (still > 0.05) break;
  }
  return { from, to, duration: Math.max(1, Math.round(t * 1000)), at };
}

/** Position (px) and velocity (px/s) of a run `ms` after it started. */
export function sampleSpring(run: SpringRun, ms: number): { y: number; v: number } {
  const span = run.to - run.from;
  if (ms >= run.duration) return { y: run.to, v: 0 };
  const { p, v } = run.at(Math.max(0, ms) / 1000);
  return { y: run.from + p * span, v: v * span };
}

/** Whether this browser parses `linear()` easings (Safari 17.2, Chrome 113); without it `animate()` throws. */
export function springEasingSupported(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("animation-timing-function", "linear(0, 1)");
}

/**
 * `linear()` easing for the first `untilMs` of a run (the whole run by default), one point
 * per frame at 120 Hz: the browser joins the points with straight lines, and coarser points
 * make the speed jump at each one on a fast display. Cut short, the curve is rescaled so the animation's last
 * keyframe is where the spring is at `untilMs` (see {@link sampleSpring}).
 */
export function springEasing(run: SpringRun, untilMs = run.duration): string {
  const end = Math.min(untilMs, run.duration) / 1000;
  const pEnd = untilMs >= run.duration ? 1 : run.at(end).p;
  const scale = Math.abs(pEnd) < 1e-6 ? 1 : pEnd;
  const n = Math.max(12, Math.min(360, Math.round(end * 120)));
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i === n ? 1 : run.at((i / n) * end).p / scale;
    pts.push(Math.round(p * 1e4) / 1e4);
  }
  return `linear(${pts.join(", ")})`;
}

/** iOS-style rubber band: the further it is pulled, the less it follows. */
export function rubberBand(distance: number, dimension: number, c = 0.55): number {
  return (1 - 1 / ((distance * c) / dimension + 1)) * dimension;
}

/** Release velocity from the last ~100 ms of samples, px/s. */
export class VelocityTracker {
  private samples: { t: number; y: number }[] = [];

  add(t: number, y: number): void {
    this.samples.push({ t, y });
    while (this.samples.length > 2 && t - this.samples[0].t > 100) this.samples.shift();
  }

  velocity(now: number): number {
    const s = this.samples;
    if (s.length < 2) return 0;
    const last = s[s.length - 1];
    // A finger that stopped before lifting carries no speed.
    if (now - last.t > 60) return 0;
    const dt = last.t - s[0].t;
    return dt > 0 ? ((last.y - s[0].y) / dt) * 1000 : 0;
  }

  reset(): void {
    this.samples = [];
  }
}
