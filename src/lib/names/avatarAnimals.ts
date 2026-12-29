// Avatar engine v5: an animal as cut paper, drawn from a seed (in practice an Ark address). Heads look at you, a few
// animals are seen from the side or from above. Nobody smiles and no eye has a highlight, and apart from the eyes nothing is drawn
// that would be under a pixel wide at 24 px: a few large papers, half of them in shade, the light from the left.
//
// Same contract as the engines before it (avatar.ts, avatarFriends.ts): display only, deterministic, no upload and no
// server. It is a quick visual check, not a proof: two random addresses look alike about once in 13 000 pairs, but somebody can
// generate an address whose animal looks like another one. The shapes are only circles and M/L/Z paths, so Avatar.tsx and
// worker/avatarPng.ts draw the same picture.
//
// THE PICTURE MUST NOT CHANGE for a given seed: the order of the animals and of the random draws, the geometry and the
// colours (animalColours.ts) all feed the result, and people remember it. A different look, one more animal included,
// needs a new SEED_PREFIX, a new AVATAR_PUBLIC_ENGINE (avatarKey.ts) and a new ?v= of the Worker's PNG.
// tests/avatarAnimals.test.ts pins fixed seeds. Only the theme changes the colours, never the animal or its hues.
import { makeRng } from "./avatar";
import { animalColours, coatsFor, DISC_HUES, type Coat, type DiscHue, type Fill, type Paper } from "./animalColours";

const SEED_PREFIX = "v5|";

type Pt = [number, number];
type Rng = () => number;
type Cut = { kind: "circle"; cx: number; cy: number; r: number; fill: Fill } | { kind: "path"; points: Pt[]; fill: Fill };

const pick = <T>(r: Rng, from: readonly T[]): T => from[Math.floor(r() * from.length)];
const int = (r: Rng, low: number, high: number) => low + Math.floor(r() * (high - low + 1));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// ---- geometry: everything ends up as polygons in a 100 x 100 box ---------------

function quad(a: Pt, b: Pt, c: Pt, steps = 10): Pt[] {
  return Array.from({ length: steps + 1 }, (_, i): Pt => {
    const t = i / steps;
    const u = 1 - t;
    return [u * u * a[0] + 2 * u * t * b[0] + t * t * c[0], u * u * a[1] + 2 * u * t * b[1] + t * t * c[1]];
  });
}

function cubic(a: Pt, b: Pt, c: Pt, d: Pt, steps = 14): Pt[] {
  return Array.from({ length: steps + 1 }, (_, i): Pt => {
    const t = i / steps;
    const u = 1 - t;
    const at = (k: 0 | 1) => u * u * u * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * d[k];
    return [at(0), at(1)];
  });
}

// SVG path text (absolute M, L, C, one closed outline) to a polygon.
function path(text: string): Pt[] {
  const out: Pt[] = [];
  for (const [, command, args] of text.matchAll(/([MLC])([^MLCZ]*)/g)) {
    const v = (args.match(/-?\d*\.?\d+/g) ?? []).map(Number);
    if (command !== "C") for (let i = 0; i < v.length; i += 2) out.push([v[i], v[i + 1]]);
    else for (let i = 0; i < v.length; i += 6) out.push(...cubic(out[out.length - 1], [v[i], v[i + 1]], [v[i + 2], v[i + 3]], [v[i + 4], v[i + 5]]).slice(1));
  }
  return out;
}

function turn(points: Pt[], degrees: number, cx: number, cy: number): Pt[] {
  const cos = Math.cos((degrees * Math.PI) / 180);
  const sin = Math.sin((degrees * Math.PI) / 180);
  return points.map(([x, y]) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]);
}

function oval(x: number, y: number, rx: number, ry: number, degrees = 0): Pt[] {
  const steps = 26;
  const ring = Array.from({ length: steps + 1 }, (_, i): Pt => {
    const a = (lerp(0, 360, i / steps) * Math.PI) / 180;
    return [x + Math.cos(a) * rx, y + Math.sin(a) * ry];
  });
  return turn(ring, degrees, x, y);
}

const flip = (points: Pt[]): Pt[] => points.map(([x, y]) => [100 - x, y]);

// A line of changing width along points, as one polygon.
function stroke(points: Pt[], from: number, to = from): Pt[] {
  const left: Pt[] = [];
  const right: Pt[] = [];
  points.forEach(([x, y], i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy) || 1;
    const half = lerp(from, to, i / (points.length - 1)) / 2;
    left.push([x - (dy / length) * half, y + (dx / length) * half]);
    right.push([x + (dy / length) * half, y - (dx / length) * half]);
  });
  return left.concat(right.reverse());
}

const shadeOf = (fill: Paper): Fill => `${fill}2`;

class Pen {
  cuts: Cut[] = [];

  one(shape: string | Pt[], fill: Fill) {
    this.cuts.push({ kind: "path", points: typeof shape === "string" ? path(shape) : shape, fill });
  }
  // A symmetric solid from its right half (first and last point on the axis), lit on the left.
  body(half: string | Pt[], fill: Paper, shade: Fill = shadeOf(fill)) {
    const right = typeof half === "string" ? path(half) : half;
    this.one([...right, ...flip(right).reverse()], fill);
    this.one([...right, [50, right[right.length - 1][1]], [50, right[0][1]]], shade);
  }
  // The same shape on both sides: lit on the left, in shade on the right.
  pair(shape: string | Pt[], fill: Paper, shade: Fill = shadeOf(fill)) {
    const right = typeof shape === "string" ? path(shape) : shape;
    this.one(flip(right), fill);
    this.one(right, shade);
  }
  dots(x: number, y: number, r: number, fill: Paper, shade: Fill = shadeOf(fill)) {
    this.cuts.push({ kind: "circle", cx: 100 - x, cy: y, r, fill }, { kind: "circle", cx: x, cy: y, r, fill: shade });
  }
}

type Draw = (p: Pen, r: Rng) => void;

// ---- the animals ----------------------------------------------------------------

// Upright heads, symmetric: only the right half is drawn.
const HEADS = {
  fox(p: Pen) {
    p.body("M50 66 L70 66 C80 78 88 90 90 106 L50 106", "n");
    p.body("M50 80 L62 82 C66 90 66 98 62 106 L50 106", "w");
    p.pair("M56 37 C59 24 66 11 77 4 C83 16 85 30 83 44 Z", "c");
    p.pair("M64 34 C66 25 70 18 76 13 C79 22 80 31 79 40 Z", "d");
    p.body("M50 26 C59 25 68 28 74 33 C81 38 86 46 89 56 C80 60 72 68 66 76 C61 82 56 88 50 91", "c");
    p.pair("M90 55 C89 68 79 78 69 84 C62 88 56 91 50 93 L50 77 C52 70 56 65 63 63 C72 61 81 59 90 55", "w");
    p.body("M50 34 C53 46 55 60 57 72 C57 78 54 82 50 83", "c");
    p.pair("M58 57 C62 52 68 49 75 49 C73 55 68 59 61 60 Z", "e");
    p.body("M50 82 C55 81 59 83 58 86 C57 90 53 93 50 93", "d");
  },
  wolf(p: Pen) {
    p.body("M50 56 L80 58 C92 72 97 90 98 106 L50 106", "n");
    p.pair("M56 34 L70 2 L80 36 Z", "c");
    p.pair("M62.5 30 L69.6 13 L75.6 34 Z", "d");
    p.body("M50 21 L61 23 L77 32 L85 46 L93 63 L78 76 L63 91 L50 95", "c");
    p.pair("M93 63 L78 76 L63 91 L50 95 L50 72 L56 62 L66 66 Z", "w");
    p.pair("M57 47 L63 39 L75 41 L79 47 L68 46 Z", "w");
    p.body("M50 30 L55 42 L58 62 L59 77 L50 80", "c");
    p.pair("M59 57 L72 49 L73 54 L64 60 Z", "e");
    p.body("M50 77 L60 76 L57 84 L50 88", "d");
  },
  bear(p: Pen, r: Rng) {
    const v = int(r, 0, 3);
    p.body("M50 60 L78 62 C92 74 97 90 98 106 L50 106", "n");
    p.dots(75, 24, 13.5, "c");
    p.dots(75, 25, 7.4, "d");
    p.body("M50 15 C69 14 83 25 86 43 C90 52 91 62 88 70 C83 84 68 92 50 92", "c");
    if (v === 1) p.pair("M54 50 C56 36 72 32 82 42 C84 52 78 60 70 58 C64 60 56 58 54 50", "n");
    if (v === 2) p.body("M50 15 L58 16 C58 30 56 42 57 54 L50 54", "w");
    if (v === 3) p.body("M50 15 C69 14 83 25 86 43 C74 38 66 40 58 50 L50 52", "n");
    p.body("M50 53 C64 52 73 61 73 72 C73 83 63 90 50 90", "w");
    p.body("M50 56 C58 55 64 57 64 62 C64 68 56 73 50 73", "d");
    p.pair("M62 47 C65 43 70 43 73 46 C71 50 66 51 62 47", "e");
  },
  panda(p: Pen) {
    p.body("M50 62 L78 64 C92 76 97 92 98 106 L50 106", "o");
    p.dots(77, 21, 14, "o");
    p.body("M50 14 C71 13 86 26 88 45 C92 54 92 64 88 72 C82 86 68 92 50 92", "m");
    p.pair("M58 50 C60 41 70 36 77 42 C82 49 80 61 73 65 C64 67 56 60 58 50", "d");
    p.pair("M64 53 C66 49 71 48 75 50 C73 55 68 57 64 53", "s", "s");
    p.body("M50 65 C57 64 61 66 61 69 C60 74 54 77 50 77", "d");
  },
  tiger(p: Pen, r: Rng) {
    p.body("M50 60 L78 62 C92 74 97 90 98 106 L50 106", "n");
    p.pair("M59 30 C60 14 74 6 85 11 C91 22 88 36 80 43 Z", "c");
    p.pair("M66 28 C67 19 75 14 81 17 C85 24 82 32 77 37 Z", "d");
    p.body("M50 56 L85 48 C93 62 89 78 78 85 C69 92 59 95 50 95", "w");
    p.body("M50 18 C67 17 81 27 86 43 C89 54 86 65 79 72 C71 70 63 68 57 74 L50 75", "c");
    p.body("M50 62 C62 60 73 65 74 74 C74 85 63 92 50 93", "w");
    p.body("M50 34 L56 50 L60 63 L50 64", "c");
    p.body("M50 62 L61 62 C61 68 55 72 50 73", "k");
    p.pair("M57 56 C62 49 69 48 75 51 C72 58 66 61 60 60 Z", "e");
    p.body("M50 18 L55 18 L53 34 L50 40", "d");
    p.pair("M61 18.6 L70 22 C69 31 64 38 57 42 C60 34 62 27 61 18.6", "d");
    p.pair("M84.6 41 L70 47.6 L86.6 51.6 Z", "d");
    if (r() < 0.5) p.pair("M87.6 60 L72 64.6 L84 73 Z", "d");
  },
  lion(p: Pen, r: Rng) {
    // Locks of the mane: hand-placed tips, each pulled out a little by the seed.
    const mane = (tips: Pt[], dips: Pt[]) => {
      const out: Pt[] = [];
      tips.forEach((tip, k) => {
        const pull = 1 + (r() - 0.35) * 0.12;
        const [x, y]: Pt = [50 + (tip[0] - 50) * pull, 52 + (tip[1] - 52) * pull];
        const [fx, fy] = dips[k];
        out.push(...quad([fx, fy], [(fx + x) / 2 + (y - fy) * 0.08, (fy + y) / 2 - (x - fx) * 0.08], [x, y], 5));
      });
      return [...out, dips[tips.length]];
    };
    p.body(mane([[62, 2], [84, 9], [98, 29], [101, 54], [93, 79], [75, 98]], [[50, 9], [72, 13], [86, 26], [92, 43], [90, 64], [79, 83], [50, 101]]), "n");
    p.dots(73, 27, 8.4, "c");
    p.dots(73, 27.6, 4.2, "d");
    p.body("M50 21 C64 20 75 28 77 42 C78 54 74 62 70 70 C66 80 59 87 50 88", "c");
    p.body("M50 63 C61 61 70 67 69 75 C68 85 60 90 50 91", "w");
    p.body("M50 24 C55 38 59 50 61 62 L50 64", "c");
    p.body("M50 61 L62 60 C62 67 56 72 50 73", "d");
    p.pair("M57 50 C62 44 69 44 75 47 C71 53 64 55 58 54 Z", "e");
  },
  lynx(p: Pen) {
    p.body("M50 60 L78 62 C92 76 97 92 98 106 L50 106", "n");
    p.pair("M56 34 L77 1 C83 14 85 30 81 45 Z", "c");
    p.pair("M64 32 L75 15 C79 24 80 32 77 40 Z", "d");
    p.pair("M80 42 L95 70 L80 80 L66 93 L50 92 L50 60 Z", "w");
    p.body("M50 20 C64 19 77 27 82 42 C84 52 81 60 75 66 C68 64 62 64 57 70 L50 72", "c");
    p.body("M50 62 C60 60 69 65 69 73 C69 83 61 89 50 90", "w");
    p.body("M50 34 L55 48 L58 61 L50 63", "c");
    p.body("M50 61 L59.5 61 C59 67 54 70 50 71", "k");
    p.pair("M57 53 C62 47 69 46 75 48 C72 55 65 58 59 57 Z", "e");
  },
  stag(p: Pen, r: Rng) {
    const t = r() < 0.5;
    p.body("M50 66 L66 68 C80 78 92 90 94 106 L50 106", "n");
    const beam = quad([56, 36], [86, 34], [77, 7], 14);
    const tine = (k: number, x: number, y: number, w: number) => {
      const [bx, by] = beam[k];
      p.pair(stroke(quad([bx, by], [(bx + x) / 2 + 2, (by + y) / 2 + 2], [x, y], 6), w, 2.6), "h");
    };
    p.pair(stroke(beam, 7, 3.4), "h");
    tine(4, 61, 14, 5.4);
    if (t) tine(8, 92, 20, 5.2);
    p.pair("M62 47 C70 37 82 35 91 40 C86 50 74 55 64 53 Z", "c");
    p.pair("M67 47 C73 42 80 40 86 42 C81 47 74 50 68 50 Z", "d");
    p.body("M50 33 C59 33 66 38 67 48 C67 60 63 68 61 76 C61 87 57 95 50 96", "c");
    p.body("M50 75 C57 74 62 79 61 84 C60 92 56 96 50 97", "w");
    p.body("M50 84 C56 83 59.5 85 58 89 C56 93 53 94 50 94", "d");
    p.pair("M59 57 C62 53 66 52 67 54 C66 59 62 61 60 61 Z", "e");
    if (r() < 0.5) p.body("M50 36 L55 46 L53 63 L50 67", "w");
  },
  ram(p: Pen, r: Rng) {
    p.body("M50 62 L68 66 C82 76 92 90 94 106 L50 106", "n");
    const horn = [
      ...cubic([53, 27], [66, 6], [96, 14], [94, 44], 16),
      ...cubic([94, 44], [93, 66], [70, 70], [67, 54], 12).slice(1),
      ...cubic([67, 54], [66, 44], [80, 42], [80, 52], 8).slice(1),
    ];
    const width = (k: number) => lerp(19.4, 5.4, k / (horn.length - 1));
    p.pair(stroke(horn, 19, 5), "h");
    if (r() < 0.6) for (const k of [5, 11, 17]) p.pair(stroke(horn.slice(k, k + 3), width(k), width(k + 2)), "n");
    p.body("M50 25 C60 24 66 31 66 42 C65 56 62 66 60 76 C59 86 56 92 50 93", "c");
    p.body("M50 74 C56 73 60 77 60 81 C59 89 55 93 50 94", "w");
    p.body("M50 82.6 L57 78.6 C57.4 82 54 85 51.4 86.4 L51.2 91 L50 91", "d", "d");
    p.pair("M58 52 C61 48 65 47 66 49 C65 54 61 56 59 56 Z", "e");
    p.body("M50 18 C58 17 64 22 64 29 C61 34 56 33 54 37 L50 40", "w");
  },
  ibex(p: Pen, r: Rng) {
    p.body("M50 66 L66 69 C80 80 90 92 92 106 L50 106", "n");
    const horn = cubic([56, 38], [58, 18], [70, 6], [88, 16], 18);
    const width = (k: number) => lerp(15, 5.4, k / 18);
    const bands = r() < 0.6;
    p.pair(stroke(horn, 14, 4), "h");
    if (bands) for (const k of [3, 8, 13]) p.pair(stroke(horn.slice(k, k + 3), width(k), width(k + 2)), "n");
    p.pair("M62 48 C71 44 83 47 90 57 C81 61 70 59 63 55 Z", "c");
    p.pair("M67 50 C74 48 80 51 85 55.5 C78 56 72 55.5 67 53.4 Z", "d");
    p.body("M50 84 L57 84 C57 94 54 102 50 106", "d");
    p.body("M50 33 C60 32 66 38 66 49 C65 62 61 70 59.5 78 C59 87 55 93 50 94", "c");
    p.body("M50 76 C56 75 60 79 59 84 C58 91 55 94 50 94", "w");
    p.body("M50 84.4 L56.4 80.8 C56.6 84 53.6 86.6 51.3 87.8 L51.1 91.6 L50 91.6", "d", "d");
    p.pair("M58 58 C61 54 65 53 66 55 C65 60 61 62 59 62 Z", "e");
    if (r() < 0.5) p.body("M50 35 L56 38 L53 56 L52 74 L50 75", "d");
  },
  bull(p: Pen) {
    p.body("M50 56 L80 56 C94 68 100 88 100 106 L50 106", "n");
    p.pair("M60 30 C76 34 88 26 88 6 C100 24 98 48 66 48 Z", "h");
    p.pair("M68 46 C78 43 89 47 94 56 C85 62 74 59 67 54 Z", "c");
    p.pair("M73 49 C79 48 85 50 89 55 C83 57 77 56 73 53 Z", "d");
    p.body("M50 22 C63 21 72 29 72 42 C71 56 67 64 68 74 C68 86 61 92 50 93", "c");
    p.body("M50 68 C61 65 71 70 71 79 C70 90 61 96 50 96", "w");
    p.pair("M55 80 C58 76 64 76 65 80 C63 84 57 84 55 80", "d", "d");
    p.body("M50 15 C60 14 67 21 65 30 C60 32 59 40 55 41 L50 48", "t");
    p.pair("M60 53 C63 49 68 48 70 50 C69 55 65 57 61 57 Z", "e");
  },
  elephant(p: Pen, r: Rng) {
    const tusk = pick(r, [0, 5, 10]);
    const plain = r() < 0.5;
    p.body("M50 56 L78 60 C94 72 100 90 100 106 L50 106", "n");
    p.pair("M60 28 C72 8 98 12 99 40 C100 66 86 82 70 74 C63 64 61 46 60 28", "c");
    p.pair("M66 34 C74 20 91 22 92 42 C92 60 83 70 73 66 C68 58 66 46 66 34", plain ? "n" : "k");
    p.body("M50 14 C64 13 73 24 73 40 C73 54 66 60 62 68 C60 80 60 92 59 106 L50 106", "c");
    p.pair([...cubic([62, 66], [70, 70], [76, 80 - tusk * 0.3], [72, 98 - tusk]), ...cubic([72, 98 - tusk], [65, 91 - tusk * 0.6], [60, 82], [60, 71])], "w");
    p.pair("M61 47 C64 44 68 44 70 46 C69 50 64 52 61 50 Z", "e");
  },
  gorilla(p: Pen) {
    p.body("M50 46 L82 50 C98 64 104 88 104 106 L50 106", "n");
    p.dots(84, 53, 6.4, "n");
    p.body("M50 5 C64 4 74 15 78 30 C88 40 91 55 87 69 C82 86 67 94 50 94", "c");
    p.body("M50 40 C60 32 75 35 80 46 C81 54 74 58 73 63 C80 74 72 89 50 91", "w");
    p.body("M50 42 C60 33 76 35 82 46 L78 55 C70 47 60 49 50 53", "d");
    p.pair("M58 55 C62 51 68 51 72 55 C69 59 62 60 58 58 Z", "d", "d");
    p.body("M50 57 C55 57 58 60 59 63 C65 64 66 70 62 73 C57 75 53 73 50 73", "n");
  },
  hare(p: Pen, r: Rng) {
    const bent = r() < 0.4;
    p.body("M50 70 L66 72 C80 82 87 93 89 106 L50 106", "n");
    const ear = path("M52 42 C47 24 53 6 64 0 C75 10 75 31 67 46 Z");
    const inner = path("M57 39 C54 26 58 13 64 8 C70 17 70 29 65 41 Z");
    p.one(flip(ear), "c");
    p.one(flip(inner), "k");
    if (bent) {
      p.one("M53 42 C51 30 56 20 65 18 L76 27 C74 36 70 42 67 46 Z", "c2");
      p.one("M62 18 C77 13 90 21 94 38 C83 41 72 35 66 29 Z", "k2");
      p.one("M62 18 C77 13 90 21 94 38 C88 28 78 21 62 18", "c2");
    } else {
      p.one(ear, "c2");
      p.one(inner, "k2");
    }
    p.body("M50 36 C63 35 75 43 77 56 C78 69 70 79 64 88 C60 93 55 95 50 95", "c");
    p.body("M50 71 C59 69 66 74 66 81 C65 90 57 95 50 96", "w");
    p.body("M50 71 L57 70.4 C57 75 53.6 78 50 78.4", "d");
    p.pair("M60 58 C63 52 70 49 75 52 C74 59 68 63 62 62 Z", "e");
  },
  raccoon(p: Pen) {
    p.body("M50 60 L76 64 C90 76 95 92 96 106 L50 106", "n");
    p.pair("M58 32 C60 18 71 10 82 12 C87 24 85 36 78 44 Z", "w");
    p.pair("M64 31 C66 22 72 17 78 18 C81 26 80 34 75 40 Z", "d");
    p.body("M50 24 C66 22 80 32 86 46 C91 52 94 58 95 64 C86 66 80 76 70 82 C63 87 56 90 50 91", "c");
    p.pair("M53 51 C60 38 78 36 90 54 C94 60 95 63 95 65 C82 64 80 78 66 84 L50 91 L50 66 Z", "w");
    p.pair("M55 57 C61 46 77 44 88 56 C86 66 76 72 67 70 C61 68 58 64 55 57", "d");
    p.pair("M63 59 C66 55 71 54 75 56 C73 61 68 63 64 62 Z", "s", "s");
    p.body("M50 72 C61 70 65 76 63 81 C60 88 55 91 50 92", "w");
    p.body("M50 74 C56 73 60 75 59 78 C57 82 53 84 50 84", "d");
  },
  badger(p: Pen) {
    p.body("M50 60 L74 62 C90 74 96 90 97 106 L50 106", "n");
    p.dots(75, 30, 8.5, "o");
    p.dots(76, 28.5, 4.4, "w");
    p.body("M50 14 C64 14 77 24 81 40 C82 56 71 72 63 84 C59 90 55 93 50 93", "w");
    p.pair("M58 16 C69 20 77 30 78 42 C77 54 69 64 60 80 C56 72 58 62 60 54 C57 42 55 28 58 16", "d");
    p.pair("M64 50 C67 46 71 46 73 48 C71 53 67 54 64 53 Z", "s", "s");
    p.body("M50 80 C56 79 61 81 60 85 C58 91 54 93 50 93", "d");
  },
  boar(p: Pen, r: Rng) {
    p.body("M50 54 L80 54 C94 66 100 88 100 106 L50 106", "n");
    const n = pick(r, [2, 3]);
    const mane: Pt[] = [[50, 4]];
    for (let k = 1; k <= n * 2; k++) mane.push([50 + (k * 26) / (n * 2), (k % 2 ? 19 : 4) + k * 2.4]);
    p.body([...mane, [74, 40], [50, 40]], "o");
    p.pair("M62 32 C68 18 80 12 90 14 C90 28 84 40 74 46 Z", "c");
    p.pair("M69 32 C73 24 80 19 85 20 C84 28 80 35 74 39 Z", "d");
    p.body("M50 20 C64 19 76 28 78 44 C78 58 71 66 69 78 L50 88", "c");
    p.pair("M66 82 C78 82 84 70 81 54 C92 66 90 88 70 93 Z", "w");
    p.body("M50 66 C62 65 71 70 71 79 C70 90 61 94 50 94", "n");
    p.pair("M55 79 C57 75 62 75 63 80 C62 85 56 85 55 79", "d", "d");
    p.pair("M58 49 C62 45 68 44 71 47 C69 52 63 54 59 53 Z", "e");
  },
  koala(p: Pen, r: Rng) {
    p.body("M50 62 L74 66 C88 76 94 92 95 106 L50 106", "n");
    p.dots(80, 32, 20, "c");
    p.dots(81, 32.5, 12, r() < 0.5 ? "w" : "k");
    p.body("M50 17 C67 16 80 28 82 46 C84 67 72 90 50 91", "c");
    p.body("M50 42 C58 41 62 49 62 60 C62 71 57 76 50 76", "d");
    p.pair("M65 47 C68 43 72 44 74 47 C72 51 68 52 65 50 Z", "e");
  },
  zebra(p: Pen, r: Rng) {
    p.body("M50 60 L74 64 C88 76 96 92 98 106 L50 106", "n");
    p.pair("M60 36 C60 20 68 9 79 7 C85 20 82 36 73 46 Z", "w");
    p.pair("M66 35 C66 25 71 17 77 15 C79 24 77 34 72 40 Z", "d");
    p.body("M50 1 L57 4 L61 16 L58 34 L50 38", "o");
    p.body("M50 26 C64 25 75 33 75 47 C74 60 67 67 66 77 C66 89 60 96 50 97", "w");
    const shift = r() * 5 - 2.5;
    p.body("M50 27 L57 30 L53.4 50 L50 55", "d");
    for (const [x, y, tip, h] of [[76, 36, 58, 9], [73, 61, 57, 8]]) p.pair([[x, y + shift], [tip, y + 4 + shift], [x - 1.6, y + h + shift]], "d");
    p.body("M50 75 C59 73 67 78 66 83 C65 93 58 97 50 98", "d");
    p.pair("M59 53 C63 48 69 47 72 49 C71 55 66 58 61 57 Z", "d", "d");
  },
  rhino(p: Pen, r: Rng) {
    p.body("M50 52 L80 54 C95 68 100 88 100 106 L50 106", "n");
    p.pair("M64 28 C64 14 72 6 80 6 C86 16 84 28 75 36 Z", "c");
    p.pair("M69 27 C69 18 74 13 79 13 C81 19 79 26 74 31 Z", "d");
    p.body("M50 20 C66 18 76 28 77 44 C77 56 72 63 74 74 C75 88 64 95 50 95", "c");
    p.body("M50 72 C62 70 72 73 72 80 C71 91 61 95 50 95", "n");
    p.pair("M60 81 C63 78 67 79 68 82 C66 86 61 86 60 81", "d", "d");
    p.pair("M63 51 C66 48 71 48 73 50 C71 55 66 56 63 54 Z", "e");
    p.body("M50 " + pick(r, [16, 22, 28]) + " C53 40 60 58 63 74 C59 78 54 79 50 79", "w");
  },
  walrus(p: Pen, r: Rng) {
    p.body("M50 50 L84 54 C98 68 102 88 102 106 L50 106", "n");
    p.body("M50 12 C70 11 85 25 86 45 C87 59 80 68 74 74 L50 78", "c");
    const tusk = pick(r, [98, 104, 108]);
    p.pair([...cubic([56, 74], [54, 86], [56, 96], [61, tusk]), ...cubic([61, tusk], [68, 98], [71, 88], [69, 73])], "w");
    p.body("M50 51 C62 47 81 53 81 66 C80 79 63 82 50 77", "w");
    p.body("M50 46 C57 45 62 48 61 52 C59 57 54 58 50 58", "d");
    p.pair("M60 40 C64 36 70 35 74 38 C71 43 65 45 60 43 Z", "e");
  },
  cat(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    p.body("M50 66 L70 68 C82 78 88 92 89 106 L50 106", "n");
    p.pair("M56 34 L80 4 L85 46 Z", "c");
    p.pair("M64 33 L77 16 L80 40 Z", "k");
    p.body("M50 25 C64 24 78 31 84 44 C88 56 85 70 76 78 C68 86 60 90 50 91", "c");
    if (v === 1) p.pair("M52 25 C66 24 78 31 84 44 C88 56 85 66 80 72 C70 70 60 62 54 50 Z", "n");
    if (v === 2) {
      p.body("M50 25 L54.6 25 L53 40 L50 45", "n");
      p.pair("M60 25.4 L68 28.4 L58 43 Z", "n");
    }
    p.body("M50 " + (v === 1 ? 44 : 60) + " C58 60 72 66 71 76 C68 86 60 90 50 91", "w");
    p.body("M50 66 L56 66 C56 70 53 72 50 73", "k");
    p.pair("M57 57 C61 49 71 47 77 50 C76 59 68 64 60 62 Z", "s", "s");
    p.pair("M66 49.5 C68.5 52 68.5 59 66 62.5 C63.5 59 63.5 53 66 49.5", "d", "d");
  },
  dobermann(p: Pen) {
    p.body("M50 60 L70 62 C84 74 92 90 94 106 L50 106", "n");
    p.pair("M57 40 C58 24 64 9 74 1 C82 16 82 34 75 48 Z", "c");
    p.pair("M64 38 C65 26 69 16 74 11 C77 22 76 34 71 42 Z", "d");
    p.body("M50 27 C63 26 74 33 76 47 C76 60 67 66 65 76 C65 88 59 96 50 97", "c");
    p.pair("M76 56 C71 62 67 67 65 76 C65 88 59 96 50 97 L50 91 C55 87 56 78 57 71 C62 66 69 62 76 56", "w");
    p.pair("M57 45 L64 42 L66 46 L60 49 Z", "w");
    p.body("M50 77 C58 76 62 79 61 83 C58 88 54 90 50 90", "d");
    p.pair("M58 57 C62 51 68 50 73 52 C70 58 65 61 60 60 Z", "e");
  },
  bat(p: Pen) {
    p.pair("M52 44 C60 40 64 32 65 22 C76 30 90 28 102 18 C102 38 99 56 91 72 C87 62 80 60 76 68 C72 58 65 60 63 72 C60 64 55 66 52 78 Z", "c");
    p.body("M50 44 C58 46 60 58 58 68 C56 78 53 84 50 86", "n");
    p.pair("M52 34 C52 24 56 16 62 12 C64 22 63 32 58 40 Z", "n");
    p.body("M50 28 C58 28 61 34 60 41 C58 48 54 51 50 51", "n");
    p.pair("M53 39 C55 36 58 36 59 38 C58 42 55 43 53 42 Z", "y", "y");
  },
  cobra(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    p.body("M50 20 C62 18 73 22 80 32 C92 46 90 64 77 76 C69 84 65 94 65 106 L50 106", "c");
    p.pair("M64 28 C79 36 85 52 75 68 C69 74 62 78 60 86 L58 60 Z", "n");
    if (v === 0) p.pair([...cubic([66, 38], [80, 42], [82, 56], [68, 62]), ...cubic([68, 62], [75, 55], [74, 46], [66, 38])], "k");
    if (v === 1) p.pair("M66 42 L79 50 L66 62 L70 51 Z", "k");
    p.body("M50 40 C60 44 62 58 60 72 C59 86 60 96 60 106 L50 106", "w");
    for (const y of [57, 72, 87]) p.body([[50, y], [61, y - 1.6], [61, y + 3], [50, y + 4.6]], "n");
    p.body("M50 7 C62 7 69 16 68 27 C67 39 59 47 50 48", "c");
    p.pair("M54 29 C57 22 63 19 68 20 C67 28 62 33 56 34 Z", "s");
    p.pair("M61.4 21 L63.6 20.4 L62 32 L60.2 32.8 Z", "d", "d");
  },
  leopard(p: Pen, r: Rng) {
    p.body("M50 58 L78 60 C92 73 97 90 98 106 L50 106", "n");
    p.pair("M61 27 C62 13 74 6 84 11 C89 21 86 33 79 41 Z", "c");
    p.pair("M68 26 C69 18 75 14 80 17 C83 23 81 30 77 35 Z", "d");
    p.body("M50 17 C66 16 80 26 84 42 C86 54 83 64 76 71 C70 81 61 91 50 93", "c");
    // Rosettes: rows that follow the brow and the cheek, their size and shift from the seed.
    const size = 0.8 + r() * 0.5;
    const shift = r() * 3 - 1.5;
    for (const [x, y, q] of [[57, 25, 4], [69, 28, 4], [61, 38, 3.8], [75, 40, 4], [78, 59, 4.2]]) {
      p.pair(oval(x + shift, y, q * size * 1.15, q * size, -30), "n");
    }
    p.body("M50 62 C62 60 72 65 72 74 C71 85 61 92 50 93", "w");
    p.body("M50 36 C54 46 58 54 60 62 L50 64", "c");
    p.body("M50 61 L61 61 C61 67 55 72 50 73", "d");
    p.pair("M56 56 C61 49 70 47 78 49 C74 57 66 61 59 60 Z", "s");
    p.pair("M66 49 L69.4 48.6 L67.6 58.6 L65.4 59.2 Z", "d", "d");
  },
  giraffe(p: Pen, r: Rng) {
    p.body("M50 62 L62 64 L68 106 L50 106", "c");
    p.pair(stroke([[56, 32], [60, 10]], 6, 5), "c");
    p.dots(60.6, 9, 5.4, "o");
    p.pair("M63 36 C72 27 86 26 97 32 C90 44 76 49 65 46 Z", "c");
    p.pair("M68 37 C75 32 84 31 90 33.6 C84 40 76 42.6 69 42 Z", "d");
    p.body("M50 24 C62 23 70 31 70 43 C69 57 62 65 62 76 C62 88 58 95 50 96", "c");
    const shift = r() * 3 - 1.5;
    const patches: Pt[][] = [
      [[52.6, 27], [61, 27.6], [63, 38], [53, 42]],
      [[59, 59], [68, 52], [64, 66], [60, 70]],
    ];
    for (const patch of patches) p.pair(patch.map(([x, y]): Pt => [x + shift * 0.6, y + shift]), "n");
    p.body("M50 73 C58 71 63 76 62 82 C61 92 56 96 50 97", "w");
    p.pair("M59 49 C62 45 67 44 69.4 46 C68 52 63 54 60.4 53 Z", "e");
  },
  bulldog(p: Pen, r: Rng) {
    p.body("M50 56 L84 60 C98 72 102 90 102 106 L50 106", "n");
    const patch = r() < 0.5;
    p.body("M50 18 C66 17 80 24 84 38 C88 48 92 58 90 68 C88 82 72 92 50 92", "c");
    if (patch) p.one("M54 18 C68 18 80 25 84 38 C87 48 86 56 80 60 C68 60 58 52 54 40 Z", "n2");
    p.pair("M62 18 C74 8 90 12 95 26 C94 36 86 42 78 38 C76 28 70 22 62 18", "n");
    p.body("M50 58 C60 54 74 58 82 68 C86 80 78 90 68 88 C62 86 56 82 50 82", "w");
    p.body("M50 80 C58 80 64 84 68 88 C62 94 56 95 50 95", "c");
    p.body("M50 52 C59 50 65 53 64 58 C62 64 55 66 50 66", "d");
    p.pair("M62 48 C65 44 71 43 75 46 C73 51 67 53 63 51 Z", "e");
  },
  redpanda(p: Pen) {
    p.body("M50 60 L76 64 C90 76 95 92 96 106 L50 106", "n");
    p.pair("M60 34 C62 16 76 8 90 12 C94 26 90 40 80 48 Z", "w");
    p.pair("M67 34 C69 22 78 16 86 18 C87 28 84 37 77 42 Z", "d");
    p.body("M50 21 C67 20 81 30 86 45 C92 54 93 62 90 68 C82 82 68 91 50 92", "c");
    p.pair("M94 58 C92 74 78 88 62 91 C72 84 80 74 82 60 Z", "w");
    p.pair("M55 45 C58 36 68 32 76 37 C76 43 66 44 60 50 Z", "w");
    p.pair("M62 58 L72 57 C74 68 72 78 66 85 C62 76 60 68 62 58", "n");
    p.body("M50 60 C60 58 67 64 66 72 C65 82 58 88 50 89", "w");
    p.body("M50 64 C56 63 60 65 59.6 68 C58 72 54 74 50 74", "d");
    p.pair("M59 55 C62 49 69 47 74 50 C73 56 66 60 61 59 Z", "e");
  },
} satisfies Record<string, Draw>;

// Profiles and whole bodies.
const LOOSE = {
  jellyfish(p: Pen, r: Rng) {
    const n = int(r, 2, 3);
    const w = 2 + r() * 2;
    for (let k = 0; k < n; k++) {
      const x = 58 + (k * 22) / n;
      const arm = [
        ...cubic([x, 46], [x + w * 3, 58], [x - w * 4, 70], [x + w, 80], 9),
        ...cubic([x + w, 80], [x + w * 4, 88], [x, 96], [x + w * 2, 104], 7).slice(1),
      ];
      p.pair(stroke(arm, 6 - k * 0.6, 3), k % 2 ? "n" : "c");
    }
    p.body("M50 46 C56 54 60 62 56 72 C60 82 56 92 50 98", "w");
    p.body("M50 7 C72 7 88 22 90 44 C86 50 80 46 76 51 C72 46 66 46 62 51 C58 46 54 47 50 51", "c");
    p.pair("M58 15 C70 18 79 27 82 40 L74 40 C71 30 66 22 58 15", "w");
    p.body("M50 20 C56 22 60 30 61 40 L50 41", "n");
  },
  frog(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    const leg = (pts: Pt[], w: number) => p.pair(stroke(pts, w, w * 0.8), "c");
    const pad = (x: number, y: number) => p.dots(x, y, 5.4, "c");
    leg([[62, 38], [82, 40], [86, 24]], 8);
    pad(86, 22);
    leg([[60, 72], [86, 58], [80, 84], [90, 92]], 10);
    pad(89, 90);
    p.body("M50 12 C62 12 70 22 69 34 C74 46 70 64 62 76 C58 84 54 88 50 88", "c");
    p.dots(63, 23, 5.4, "n");
    p.dots(64, 22, 2.8, "y");
    if (v === 0) for (const [x, y, q] of [[58, 36, 4.4], [61, 52, 5], [57, 68, 4.4]]) p.dots(x, y, q, "d");
    if (v === 1) p.pair("M54 16 C58 34 62 52 54 82 L58 78 C66 60 68 40 60 18 Z", "k");
    if (v === 2) {
      p.body("M50 34 L64 40 L63 50 L50 44", "d");
      p.body("M50 56 L64 62 L60 72 L50 67", "d");
    }
  },
  crocodile(p: Pen) {
    p.one("M44 60 C60 56 80 58 92 68 L106 106 L46 106 C52 90 52 76 44 60", "n");
    p.one("M58 40 L69 26 L76 38 L88 31 L91 46 L103 46 L104 72 L60 62 Z", "b2");
    p.one("M-2 60 C12 58 28 62 44 64 C58 66 72 72 78 84 L70 96 C60 84 46 80 32 78 C18 78 4 76 -2 70 Z", "b2");
    p.one("M-4 44 C0 38 6 38 10 42 C24 46 34 44 42 38 C46 28 58 26 62 36 C76 40 90 48 96 62 C100 76 96 90 88 104 L74 90 C74 78 64 68 48 66 C30 64 12 62 -4 60 Z", "b");
    p.one([[2, 60], [9, 72], [15, 61.4], [20, 62], [27, 74], [33, 63.8], [38, 64.4], [45, 75], [52, 66.6], [44, 62], [2, 57]], "m");
    p.one("M46 36 C49 30 55 30 58 35 C55 39 50 40 46 36", "s");
    p.one("M51.4 31.6 L53.4 31.8 L52.8 38 L51.2 38 Z", "d");
    p.one("M2 44 L7 43 L6 47 Z", "d");
  },
  marlin(p: Pen) {
    p.one("M32 38 C34 22 42 10 52 6 C56 14 70 24 84 36 L70 46 Z", "n");
    p.one("M34 54 C32 64 28 74 22 82 C34 80 42 70 44 57 Z", "b2");
    p.one("M-2 40 L22 43 C38 32 62 36 78 46 C86 50 92 42 98 24 C100 42 98 62 104 80 C94 74 88 60 82 54 C64 64 38 66 22 52 L16 48 Z", "b");
    p.one("M-2 40 L22 48 C40 54 62 52 82 51 L82 54 C64 64 38 66 22 52 L16 48 Z", "m");
    p.one("M22 46.4 L27 45 C27 49 24 50 22 46.4", "z");
  },
  eagle(p: Pen) {
    p.one("M34 60 C40 74 38 90 30 106 L98 106 C98 86 94 72 82 60 Z", "b");
    p.one("M62 66 L82 60 C94 72 98 86 98 106 L60 106 Z", "b2");
    p.one("M30 42 C31 22 46 9 64 13 C80 17 88 32 87 50 L94 67 L82 69 L77 86 L64 76 L54 89 L47 76 L40 78 C42 70 38 62 33 56 Z", "m");
    p.one("M64 13 C80 17 88 32 87 50 L94 67 L82 69 L77 86 L64 76 C70 60 70 32 64 13", "m2");
    p.one("M34 32 C20 30 7 40 7 64 C13 56 20 55 26 57 L40 58 C45 50 43 38 34 32", "k");
    p.one("M9 56 C16 48 28 49 41 52 L40 58 L26 57 C20 55 13 56 7 64 Z", "k2");
    p.one("M38 34 L60 29 L57 35 L42 39 Z", "d");
    p.one("M43 38 L55 35 C55 40 50 44 45 42 Z", "k");
    p.one(oval(49.5, 38.6, 2, 2.2), "d");
  },
  horse(p: Pen, r: Rng) {
    const blaze = r() < 0.5;
    p.one("M58 12 L77 16 L79 29 L92 38 L90 54 L101 68 L98 106 L64 106 L58 40 Z", "n");
    p.one("M14 72 C11 62 17 54 26 46 C34 38 38 29 47 22 L50 4 L60 18 C72 26 79 42 81 62 C82 80 81 94 81 106 L42 106 C49 92 52 84 48 76 C42 75 36 80 28 82 C20 83 15 79 14 72", "c");
    p.one("M60 18 C72 26 79 42 81 62 C82 80 81 94 81 106 L60 106 C66 88 66 74 58 62 C64 50 58 34 53 24 Z", "c2");
    p.one("M48 76 C56 72 60 64 58 56 C62 66 60 78 52 84 Z", "n");
    p.one("M50 4 L60 18 L54 26 Z", "d");
    p.one("M46 20 L58 13 L68 22 L68 40 L57 35 L47 33 Z", "n");
    if (blaze) p.one("M14 72 C11 62 17 54 26 46 C34 38 38 30 44 25 C44 36 36 46 28 56 C22 62 20 70 22 80 C17 79 15 76 14 72", "w");
    p.one("M36 43 C41 37 47 37 50 40 C48 46 42 48 37 46 Z", "e");
    p.one("M19 66 C21 62 26 62 26 66 C24 70 20 70 19 66", "d");
  },
  shark(p: Pen) {
    p.one("M44 34 C46 20 54 8 63 6 C60 18 62 28 68 38 Z", "b2");
    p.one("M34 52 C34 66 27 80 16 90 C34 88 48 74 52 56 Z", "b2");
    p.one("M66 56 C67 62 65 68 60 73 C68 71 74 65 76 57 Z", "b2");
    p.one("M1 47 C18 28 44 26 66 37 C76 42 84 42 98 20 C94 38 92 48 100 72 C88 60 78 56 68 58 C48 68 20 66 8 56 Z", "b");
    p.one("M1 47 L10 52 C26 55 46 52 68 52 C76 52 86 54 91 55 C94 60 97 65 100 72 C88 60 78 56 68 58 C48 68 20 66 8 56 Z", "m");
    for (const k of [0, 6.4]) p.one(stroke(quad([32 + k, 39], [29 + k, 46], [32 + k, 53]), 2.6), "d");
    p.one("M14 42.6 L22 41.4 C21 45.6 17 46.4 14 42.6", "z");
    p.one("M8 55 C14 56 21 58 27 63 C20 63.6 13 61 8 55", "d");
  },
  orca(p: Pen, r: Rng) {
    const fin = pick(r, [0, 4]);
    p.one(`M46 34 C46 ${16 + fin} 54 ${2 + fin} 62 ${fin} C60 ${14 + fin} 62 26 70 38 Z`, "b2");
    p.one("M30 56 C24 68 22 82 28 92 C40 88 48 74 48 58 Z", "b2");
    p.one("M3 52 C8 32 34 24 58 32 C72 37 82 46 88 44 C90 34 96 26 102 24 C100 38 100 56 102 72 C96 66 90 60 87 54 C78 60 66 64 52 66 C30 68 10 66 3 52", "b");
    p.one("M3 52 C16 58 30 56 44 54 C54 52 60 58 72 54 C66 62 60 65 52 66 C30 68 10 66 3 52", "m");
    p.one("M18 42 C24 34 34 34 38 39 C34 45 24 47 18 42", "m");
    p.one("M12 47.6 L18 46.6 L16 50 Z", "d");
  },
  manta(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    p.one(stroke(quad([50, 78], [50, 92], [pick(r, [42, 50, 58]), 108]), 4, 1.4), "n");
    p.body("M50 24 C53 24 55.4 23.6 57 21 C56.4 14 59 8 65 5 C66 12 65.6 18 64.6 24 C71 29 79 33 87 40 C95 47 100 56 102 67 C94 60 84 58 76 63 C68 68 62 77 55 82 L50 84", "c");
    if (v !== 1) p.pair("M55 31 C64 32 78 40 88 50 C78 47 66 46 55 45 Z", v ? "k" : "w");
  },
  turtle(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    const shell = v === 1 ? "k" : "n";
    p.pair("M62 38 C70 18 88 14 100 30 C92 34 82 44 72 56 Z", "c");
    p.pair("M64 74 C74 74 83 82 86 94 C75 95 64 90 57 82 Z", "c");
    p.body("M50 3 C58 3 62 10 61 18 C60 25 56 29 50 29", "c");
    p.pair("M56 12 L60 11 L58.6 15.4 Z", "d", "d");
    p.body("M50 21 C69 21 79 38 78 56 C77 75 65 89 50 95", "r");
    p.body("M50 37 L60 43 L60 58 L50 64", v === 2 ? "k" : shell);
    p.pair("M52 26.4 C61 27.4 68 33 72 41 L62.6 41 L52 34.6 Z", shell);
    p.pair("M63.6 45 L73.6 45 C74.8 52 74.2 60 71.4 67 L63.6 59.4 Z", shell);
    p.pair("M52 66.6 L61.4 61.4 L69.4 70.6 C65 79 59 85 52 88.6 Z", shell);
  },
  penguin(p: Pen) {
    p.one("M34 60 C26 74 20 90 18 106 L96 106 C96 84 90 66 80 52 Z", "m");
    p.one("M64 58 C76 74 80 90 80 106 L100 106 C100 82 94 64 84 48 Z", "b2");
    p.one("M29 42 C31 23 45 12 60 14 C77 16 86 32 86 50 C84 63 76 71 64 75 C64 65 57 60 46 62 C36 60 30 54 29 42", "b");
    p.one("M60 14 C77 16 86 32 86 50 C84 63 76 71 64 75 C71 57 72 32 60 14", "b2");
    p.one("M59 38 C70 38 75 50 70 63 C65 74 56 80 44 82 C52 72 60 60 59 38", "k");
    p.one("M36 31 C26 31 15 36 8 46 C10 50 14 50 18 49 C26 48 32 49 40 47 Z", "o");
    p.one("M8 46 C10 50 14 50 18 49 C26 48 32 49 40 47 L38 42 C28 42 18 43 8 46", "k");
    p.one("M42 34.4 C44 30.4 49 28.6 53 29.6 C52 34 47 36.4 43 35.8 Z", "z");
  },
  flamingo(p: Pen, r: Rng) {
    const v = int(r, 0, 2);
    const bend = r() * 8 - 4;
    p.one("M22 106 C24 86 44 76 64 80 C82 84 94 94 98 106 Z", "c");
    p.one("M50 92 C62 82 84 88 98 106 L60 106 Z", "c2");
    if (v === 1) p.one("M62 94 C72 88 84 92 94 106 L70 106 Z", "k");
    p.one(stroke([...cubic([38, 90], [6 + bend, 66], [52 + bend, 52], [58, 36], 18), ...cubic([58, 36], [62, 20], [46, 12], [36, 22], 12).slice(1)], 13, 11), "c");
    p.one(oval(37, 23, 11, 9.5, -20), "c");
    p.one("M29 16 C18 18 12 28 14 44 C20 42 26 36 32 32 Z", v === 0 ? "w" : "k");
    p.one("M15 31 C13 36 13 40 14 46 C20 44 24 40 28 35 Z", "t");
    p.one("M33.4 20.6 C35 17.8 39 17 41.6 18.4 C40.8 22 36.6 23.6 33.4 20.6", "e");
  },
} satisfies Record<string, Draw>;

export type Animal = keyof typeof HEADS | keyof typeof LOOSE;
const DRAW: Record<Animal, Draw> = { ...HEADS, ...LOOSE };
export const ANIMALS = Object.keys(DRAW) as Animal[];

// What swims, flies or is seen from above has no upright.
const FREE: ReadonlySet<Animal> = new Set<Animal>(["shark", "orca", "marlin", "manta", "turtle", "frog", "bat"]);
const FIT: Partial<Record<Animal, number>> = { frog: 0.88, wolf: 1.02, eagle: 1.03 };

export interface AnimalLook {
  animal: Animal;
  disc: DiscHue;
  coat: Coat;
}

export interface AnimalSpec extends AnimalLook {
  background: string;
  shapes: ({ kind: "circle"; cx: number; cy: number; r: number; fill: string } | { kind: "path"; d: string; fill: string })[];
}

function look(r: Rng): AnimalLook {
  const animal = pick(r, ANIMALS);
  const disc = pick(r, DISC_HUES);
  return { animal, disc, coat: pick(r, coatsFor(disc)) };
}

// What a seed is, without drawing it; the suggested name reads it (animalName.ts).
export const animalLook = (seed: string): AnimalLook => look(makeRng(SEED_PREFIX + seed));

const round = (n: number) => Math.round(n * 100) / 100;

export function animalSpec(seed: string, dark = false): AnimalSpec {
  const r = makeRng(SEED_PREFIX + seed);
  const { animal, disc, coat } = look(r);
  const head = animal in HEADS;
  const gaze = r() * 2 - 1;
  const lean = r() * 2 - 1;
  const size = r();
  const mirrored = r() < 0.5;
  const pen = new Pen();
  DRAW[animal](pen, r);

  // A head turns a little: what lies near the axis (the muzzle) moves more than the cheeks, and the shoulders stay.
  // Anything else may face the other way.
  const turned = ([x, y]: Pt): Pt => {
    if (!head) return [mirrored ? 100 - x : x, y];
    const neck = Math.min(1, Math.max(0, (104 - y) / 22));
    return [x + gaze * 7 * Math.max(0, 1 - ((x - 50) / 46) ** 2) * neck, y];
  };
  const scale = (FIT[animal] ?? 1) * (head ? lerp(0.9, 0.98, size) : lerp(0.92, 1.02, size));
  const tilt = lean * (FREE.has(animal) ? 24 : 6);
  const place = (points: Pt[]): Pt[] =>
    turn(points.map((point) => { const [x, y] = turned(point); return [50 + (x - 50) * scale, 52 + (y - 52) * scale]; }), tilt, 50, head ? 90 : 52);

  const colours = animalColours(disc, coat, dark);
  const shapes = pen.cuts.map((cut): AnimalSpec["shapes"][number] => {
    const fill = colours[cut.fill];
    if (cut.kind === "path") return { kind: "path", d: `M${place(cut.points).map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}Z`, fill };
    const [[cx, cy]] = place([[cut.cx, cut.cy]]);
    return { kind: "circle", cx: round(cx), cy: round(cy), r: round(cut.r * scale), fill };
  });
  return { animal, disc, coat, background: colours.disc, shapes };
}
