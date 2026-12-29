import { describe, expect, it } from "vitest";
import { makeRng } from "../src/lib/names/avatar";
import { ANIMALS, animalLook, animalSpec } from "../src/lib/names/avatarAnimals";
import { coatsFor, DISC_HUES } from "../src/lib/names/animalColours";
import { renderAvatarRgb } from "../worker/avatarPng";

function seeds(n: number): string[] {
  const chars = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const r = makeRng("animals-seedgen");
  return Array.from({ length: n }, () => "ark1p" + Array.from({ length: 50 }, () => chars[Math.floor(r() * 32)]).join(""));
}

describe("animalSpec", () => {
  it("is deterministic and depends on the seed", () => {
    expect(animalSpec("ark1qexample")).toEqual(animalSpec("ark1qexample"));
    expect(animalSpec("ark1q7f3k-pavel").shapes).not.toEqual(animalSpec("ark1qm29x-pave1").shapes);
  });

  it("only the colours follow the theme", () => {
    const bare = (s: ReturnType<typeof animalSpec>) => s.shapes.map((shape) => ({ ...shape, fill: "" }));
    for (const s of seeds(100)) {
      const light = animalSpec(s);
      const dark = animalSpec(s, true);
      expect([dark.animal, dark.disc, dark.coat]).toEqual([light.animal, light.disc, light.coat]);
      expect(bare(dark)).toEqual(bare(light));
      expect(dark.background).not.toBe(light.background);
    }
  });

  it("reaches every animal, disc and coat about evenly", () => {
    expect(ANIMALS).toHaveLength(41);
    const looks = seeds(8000).map(animalLook);
    for (const animal of ANIMALS) expect(looks.filter((l) => l.animal === animal).length, animal).toBeGreaterThan(130);
    for (const disc of DISC_HUES) for (const coat of coatsFor(disc)) expect(looks.filter((l) => l.disc === disc && l.coat === coat).length, `${coat} on ${disc}`).toBeGreaterThan(90);
  });

  it("the look alone is the look of the drawing", () => {
    for (const s of seeds(200)) expect(animalSpec(s)).toMatchObject(animalLook(s));
  });

  it("emits only finite circles, hex colours and paths made of M, L and Z", () => {
    for (const s of seeds(1500)) {
      const spec = animalSpec(s);
      expect(spec.background).toMatch(/^#[0-9a-f]{6}$/);
      for (const shape of spec.shapes) {
        expect(shape.fill, spec.animal).toMatch(/^#[0-9a-f]{6}$/);
        if (shape.kind === "circle") expect([shape.cx, shape.cy, shape.r].every(Number.isFinite), spec.animal).toBe(true);
        else expect(shape.d, spec.animal).toMatch(/^M-?[\d.]+ -?[\d.]+(L-?[\d.]+ -?[\d.]+)+Z$/);
      }
    }
  });

  it("draws no two people of a large group the same", () => {
    const drawn = seeds(5000).map((s) => { const { background, shapes } = animalSpec(s); return JSON.stringify([background, shapes]); });
    expect(new Set(drawn).size).toBe(5000);
  });

  it("pins the pictures of approved seeds", () => {
    // Changing any of these repaints that address: bump SEED_PREFIX instead (see the header of avatarAnimals.ts).
    const sum = (bytes: Uint8Array) => bytes.reduce((h, b) => Math.imul(h ^ b, 16777619) >>> 0, 2166136261).toString(16);
    const got = seeds(10).map((s) => { const l = animalLook(s); return `${l.coat} ${l.animal} on ${l.disc}: ${sum(renderAvatarRgb(s, 48, 0, "#f3f3f4", "v5"))}`; });
    expect(got).toMatchInlineSnapshot(`
      [
        "red manta on yellow: 5d678dde",
        "white tiger on violet: 55fdadce",
        "yellow gorilla on blue: 55f4f88c",
        "red zebra on orange: ea95167c",
        "violet turtle on yellow: a0d5d42b",
        "blue redpanda on red: 8ca693b7",
        "blue zebra on blue: 2f60334f",
        "white rhino on orange: f53b2016",
        "cyan raccoon on cyan: a1a72c26",
        "pink bear on pink: 1811c21f",
      ]
    `);
  });

  it("draws cheaply on the Worker (informational)", () => {
    const n = 30;
    for (const s of seeds(n)) renderAvatarRgb(s, 256, 20, "#f3f3f4", "v5");
    const t0 = performance.now();
    for (const s of seeds(n)) renderAvatarRgb(s, 256, 20, "#f3f3f4", "v5");
    const per = (performance.now() - t0) / n;
    console.log(`animals render 256px: ${per.toFixed(1)} ms each`);
    expect(per).toBeLessThan(40);
  });
});
