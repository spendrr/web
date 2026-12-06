import { describe, expect, it } from "vitest";
import { rubberBand, sampleSpring, spring, springEasing, VelocityTracker } from "../src/lib/ui/spring";

const SHEET = { response: 0.44, damping: 0.86 };
const CLOSE = { response: 0.22, damping: 1 };

describe("spring", () => {
  it("starts at from, ends at to", () => {
    const run = spring(SHEET, 400, 0);
    expect(sampleSpring(run, 0).y).toBeCloseTo(400, 6);
    expect(sampleSpring(run, run.duration).y).toBe(0);
    expect(run.duration).toBeGreaterThan(200);
    expect(run.duration).toBeLessThan(1500);
  });

  it("keeps the release velocity at t = 0", () => {
    const run = spring(SHEET, 100, 0, 1200);
    expect(sampleSpring(run, 0).v).toBeCloseTo(1200, -1);
    // Thrown downward, it first keeps going down before coming back.
    expect(sampleSpring(run, 30).y).toBeGreaterThan(100);
  });

  it("critically damped does not overshoot", () => {
    const run = spring(CLOSE, 0, 500);
    for (let ms = 0; ms <= run.duration; ms += 5) expect(sampleSpring(run, ms).y).toBeLessThanOrEqual(500.5);
  });

  it("overdamped settles too", () => {
    const run = spring({ response: 0.3, damping: 1.4 }, 0, 300);
    expect(sampleSpring(run, run.duration - 1).y).toBeCloseTo(300, -1);
  });

  it("zero distance is already done", () => {
    const run = spring(SHEET, 0, 0.2, 800);
    expect(run.duration).toBe(1);
    expect(sampleSpring(run, 1)).toEqual({ y: 0.2, v: 0 });
  });

  it("the close spring is near the end within the sheet exit time", () => {
    const run = spring(CLOSE, 0, 500);
    expect(500 - sampleSpring(run, 240).y).toBeLessThan(6);
  });
});

describe("springEasing", () => {
  const parse = (s: string) => s.slice("linear(".length, -1).split(",").map(Number);

  it("runs 0 to 1", () => {
    const pts = parse(springEasing(spring(SHEET, 400, 0)));
    expect(pts[0]).toBe(0);
    expect(pts[pts.length - 1]).toBe(1);
  });

  it("cut short, it is rescaled to end at 1 where the spring is then", () => {
    const run = spring(CLOSE, 0, 500);
    const pts = parse(springEasing(run, 120));
    expect(pts[pts.length - 1]).toBe(1);
    // The midpoint maps through the same rescale.
    const mid = pts[Math.floor(pts.length / 2)];
    const expected = run.at(0.06).p / run.at(0.12).p;
    expect(mid).toBeCloseTo(expected, 1);
  });
});

describe("rubberBand", () => {
  it("follows less the further it goes, never past the dimension", () => {
    expect(rubberBand(0, 140)).toBe(0);
    expect(rubberBand(100, 140)).toBeLessThan(100);
    expect(rubberBand(10_000, 140)).toBeLessThan(140);
  });
});

describe("VelocityTracker", () => {
  it("measures px/s over the recent window", () => {
    const t = new VelocityTracker();
    for (let i = 0; i <= 10; i++) t.add(i * 16, i * 20);
    expect(t.velocity(160)).toBeCloseTo(1250, -1);
  });

  it("is zero when the finger stopped before lifting", () => {
    const t = new VelocityTracker();
    t.add(0, 0);
    t.add(16, 30);
    expect(t.velocity(200)).toBe(0);
  });
});
