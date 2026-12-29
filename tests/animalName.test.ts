import { describe, expect, it } from "vitest";
import { ANIMALS, animalLook } from "../src/lib/names/avatarAnimals";
import { animalHandle, animalWord, BARE_ATTEMPTS, COAT_WORDS } from "../src/lib/names/animalName";
import { checkHandle, HANDLE_MAX_LENGTH } from "../src/lib/names/handle";

const seeds = Array.from({ length: 1500 }, (_, i) => `ark1pseed${i}${"q".repeat(i % 7)}`);
const words = Object.values(COAT_WORDS).flat();

describe("animalHandle", () => {
  it("is deterministic and valid for every attempt", () => {
    for (const s of seeds) {
      for (let n = 0; n < 8; n++) {
        const h = animalHandle(s, n);
        expect(h).toBe(animalHandle(s, n));
        expect(checkHandle(h), h).toEqual({ ok: true, handle: h });
      }
    }
  });

  it("offers five different bare names, then adds a two digit suffix", () => {
    expect(BARE_ATTEMPTS).toBe(5);
    for (const s of seeds) {
      const bare = Array.from({ length: BARE_ATTEMPTS }, (_, n) => animalHandle(s, n));
      expect(new Set(bare).size).toBe(BARE_ATTEMPTS);
      for (const h of bare) expect(h).toMatch(/^[a-z]+-[a-z]+$/);
      expect(animalHandle(s, BARE_ATTEMPTS)).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
    }
  });

  it("names the animal and the coat of the picture", () => {
    for (const s of seeds) {
      const { animal, coat } = animalLook(s);
      for (let n = 0; n < 7; n++) {
        const [word, name] = animalHandle(s, n).split("-");
        expect(name).toBe(animalWord(animal));
        expect(COAT_WORDS[coat]).toContain(word);
      }
    }
  });

  it("every word belongs to one coat, is no animal and fits the length of a handle", () => {
    const names = ANIMALS.map(animalWord);
    for (const list of Object.values(COAT_WORDS)) expect(list).toHaveLength(24);
    expect(new Set(words).size).toBe(words.length);
    expect(new Set(names).size).toBe(ANIMALS.length);
    expect([...words, ...names].every((w) => /^[a-z]+$/.test(w))).toBe(true);
    expect(words.filter((w) => names.includes(w))).toEqual([]);
    const longest = (list: readonly string[]) => Math.max(...list.map((w) => w.length));
    expect(longest(words) + 1 + longest(names) + 3).toBeLessThanOrEqual(HANDLE_MAX_LENGTH);
  });

  it("reaches every coat, grey included", () => {
    expect(new Set(seeds.map((s) => animalLook(s).coat)).size).toBe(Object.keys(COAT_WORDS).length);
  });
});
