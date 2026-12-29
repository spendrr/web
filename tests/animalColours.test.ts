import { describe, expect, it } from "vitest";
import { animalColours, coatsFor, DISC_HUES, oklchHex, type AnimalColours, type Fill } from "../src/lib/names/animalColours";

function oklab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
const gap = (a: string, b: string) => {
  const [x, y] = [oklab(a), oklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};
const all: [string, AnimalColours][] = DISC_HUES.flatMap((disc) =>
  coatsFor(disc).flatMap((coat) => [false, true].map((dark): [string, AnimalColours] => [`${coat} on ${disc}, ${dark ? "dark" : "light"}`, animalColours(disc, coat, dark)])),
);

describe("animalColours", () => {
  it("mixes 54 colourings in two themes, all in hex and none twice", () => {
    expect(all).toHaveLength(108);
    for (const [name, colours] of all) for (const hex of Object.values(colours)) expect(hex, name).toMatch(/^#[0-9a-f]{6}$/);
    expect(new Set(all.map(([, colours]) => JSON.stringify(colours))).size).toBe(108);
  });

  it("no paper that makes an outline sinks into the disc", () => {
    const outline: Fill[] = ["c", "n", "b", "o", "w", "m", "h", "t", "r"].flatMap((p) => [p, `${p}2`] as Fill[]);
    for (const [name, colours] of all) for (const p of outline) expect(gap(colours.disc, colours[p]), `${p}, ${name}`).toBeGreaterThan(0.095);
  });

  it("every eye stands out from what it lies on", () => {
    for (const [name, c] of all) {
      for (const [eye, under] of [["e", "c"], ["e", "c2"], ["s", "d"], ["s", "d2"], ["z", "b"], ["z", "b2"]] as [Fill, Fill][]) expect(gap(c[eye], c[under]), `${eye} on ${under}, ${name}`).toBeGreaterThan(0.29);
      expect(gap(c.y, c.n), `y on n, ${name}`).toBeGreaterThan(0.14);
    }
  });

  it("keeps a colour outside sRGB in its hue instead of clipping it", () => {
    expect(oklchHex(1, 0, 0)).toBe("#ffffff");
    expect(oklchHex(0, 0, 0)).toBe("#000000");
    expect(oklchHex(0.6, 0.4, 200)).toMatch(/^#0[0-9a-f]/);
  });
});
