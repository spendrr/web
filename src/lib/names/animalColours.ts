// The colours of the animal avatars (avatarAnimals.ts). A disc has one of nine hues and a coat one of six kinds; the
// steps in between are computed in OKLCH, so every hue is equally light and no avatar in a list is louder than its
// neighbour. The result is hex: the Worker draws the same picture and cannot resolve CSS tokens.
//
// Both themes have their own tuning. Changing anything here repaints every avatar: see avatarAnimals.ts before touching it, and
// run tests/animalColours.test.ts, which checks that no animal sinks into its disc.

export const DISC_HUES = ["red", "orange", "yellow", "green", "cyan", "blue", "violet", "pink", "grey"] as const;
export type DiscHue = (typeof DISC_HUES)[number];
// "white" and "night" (black), or a hue: the disc's own or one of its partners.
export type Coat = "white" | "night" | DiscHue;

const DEGREES: Record<DiscHue, number> = {
  red: 25, orange: 58, yellow: 90, green: 150, cyan: 200, blue: 252, violet: 294, pink: 350, grey: 285,
};

// Coats that stay apart from the disc, also for a colour-blind eye.
const PARTNERS: Record<DiscHue, readonly DiscHue[]> = {
  red: ["yellow", "blue", "cyan"],
  orange: ["blue", "red", "cyan"],
  yellow: ["violet", "red", "blue"],
  green: ["pink", "yellow", "orange"],
  cyan: ["orange", "pink", "yellow"],
  blue: ["orange", "yellow", "pink"],
  violet: ["yellow", "pink", "cyan"],
  pink: ["violet", "orange", "cyan"],
  grey: ["violet", "orange", "cyan"],
};

export const coatsFor = (disc: DiscHue): readonly Coat[] => ["white", "night", disc, ...PARTNERS[disc]];

// OKLCH to sRGB hex; a colour outside sRGB loses chroma until it fits.
export function oklchHex(lightness: number, chroma: number, degrees: number): string {
  const cos = Math.cos((degrees * Math.PI) / 180);
  const sin = Math.sin((degrees * Math.PI) / 180);
  for (let c = chroma; ; c -= 0.004) {
    const a = c * cos;
    const b = c * sin;
    const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const linear = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (c > 0 && linear.some((v) => v < -0.0005 || v > 1.0005)) continue;
    return "#" + linear.map((v) => {
      const x = Math.min(1, Math.max(0, v));
      const srgb = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
      return Math.round(srgb * 255).toString(16).padStart(2, "0");
    }).join("");
  }
}

function tone(hue: DiscHue, lightness: number, chroma: number): string {
  if (hue === "grey") return oklchHex(lightness, 0.006, DEGREES.grey);
  if (hue !== "yellow") return oklchHex(lightness, chroma, DEGREES[hue]);
  // Yellow turns warmer as it gets darker, like gold in shade; at one hue it turns to olive mud.
  const up = Math.min(1, Math.max(0, (lightness - 0.45) / 0.4));
  return oklchHex(lightness, chroma * 1.12, 68 + 24 * up);
}

// The papers an animal is cut from, and "disc". Every paper has a second one in shade under the same letter with a "2".
//   c coat          n deeper coat     d dark        w light        h horn         k accent
//   b the coat of a profile with a white belly (a white coat needs another one there)      m always white
//   o a dark part of the outline      t a dark tip      r the rim of a shell
//   e eye on the coat      s eye on a dark mask      y eye on n      z eye on b
export type Paper = "c" | "n" | "d" | "w" | "h" | "k" | "b" | "m" | "o" | "t" | "r" | "e" | "s" | "y" | "z";
export type Fill = Paper | `${Paper}2`;
export type AnimalColours = Record<Fill | "disc", string>;
type Pair = readonly [lit: string, shade: string];

function mix(disc: DiscHue, coat: Coat, dark: boolean): AnimalColours {
  const night = coat === "night";
  const white = coat === "white";
  const hue = night || white ? disc : coat;
  const own = hue === disc;
  const on = (lightness: number, chroma: number, of: DiscHue = disc) => tone(of, lightness, chroma);

  // At the common lightness yellow and orange look like mud.
  const lift = hue === "yellow" ? (own ? 0.09 : 0.13) : hue === "orange" && !own ? 0.06 : 0;
  const deepLift = disc === "yellow" ? 0.055 : disc === "orange" ? 0.025 : 0;

  // A white coat gets a deeper disc in the light theme and a black one a lighter disc in the dark theme, or it would sink.
  const discColour = dark
    ? night ? on(0.6 + deepLift / 2, 0.085) : disc === "yellow" ? oklchHex(0.385, 0.076, 82) : on(0.32, 0.05)
    : white ? on(0.65 + deepLift, 0.095) : disc === "yellow" ? on(0.85, 0.082) : on(0.8, 0.062);

  const accentHue = PARTNERS[hue].find((x) => x !== disc && x !== hue) ?? "orange";
  const accentLift = accentHue === "yellow" ? 0.06 : 0;
  const k: Pair = [on((dark ? 0.76 : 0.7) + accentLift, 0.13, accentHue), on((dark ? 0.66 : 0.6) + accentLift, 0.125, accentHue)];
  const paper = dark ? "#f6f6f8" : "#ffffff";
  const m: Pair = [paper, dark ? on(0.86, 0.026) : on(0.925, 0.026)];

  let c: Pair, n: Pair, d: Pair, w: Pair, h: Pair, eye: string;
  if (night) {
    c = [on(0.31, 0.04), on(0.255, 0.036)];
    n = [on(0.4, 0.045), on(0.34, 0.042)];
    d = [on(0.19, 0.025), on(0.16, 0.02)];
    w = [on(0.95, 0.012), dark ? on(0.85, 0.03) : on(0.925, 0.022)];
    h = dark ? [on(0.93, 0.02), on(0.8, 0.045)] : [on(0.62, 0.05), on(0.53, 0.045)];
    eye = k[0];
  } else {
    h = dark ? [on(0.9, 0.025), on(0.78, 0.035)] : [on(0.4, 0.045), on(0.32, 0.04)];
    if (white) {
      c = [paper, on(dark ? 0.86 : 0.915, 0.03)];
      n = dark ? [on(0.74, 0.06), on(0.66, 0.065)] : [on(0.82 + deepLift, 0.06), on(0.75 + deepLift, 0.065)];
      d = [on(0.3, 0.045), on(0.25, 0.04)];
      w = dark ? [on(0.9, 0.018), on(0.82, 0.035)] : [on(0.965, 0.018), on(0.885, 0.035)];
      eye = on(0.27, 0.04);
    } else {
      c = [on((dark ? 0.74 : 0.62) + lift, 0.115, hue), on((dark ? 0.645 : 0.53) + lift, 0.112, hue)];
      n = [on((dark ? 0.54 : 0.44) + lift, 0.1, hue), on((dark ? 0.475 : 0.37) + lift, 0.09, hue)];
      d = [on(0.27, 0.045, hue), on(0.22, 0.04, hue)];
      w = [paper, on(dark ? 0.87 : 0.925, 0.022, hue)];
      eye = on(0.22, 0.04, hue);
    }
  }
  const b: Pair = !white ? c : dark ? [on(0.79, 0.045), on(0.7, 0.045)] : [on(0.42, 0.045), on(0.35, 0.045)];
  // In the dark theme a dark paper is as dark as the disc, so what makes the outline or ends it goes lighter there.
  const o: Pair = night ? c : dark ? (white ? n : c) : white ? d : n;
  const t: Pair = dark && !night ? n : d;
  const r: Pair = dark && !night ? w : d;
  const s = k[0];
  const y = white ? eye : s;
  const z = white && !dark ? s : eye;
  return {
    disc: discColour,
    c: c[0], c2: c[1], n: n[0], n2: n[1], d: d[0], d2: d[1], w: w[0], w2: w[1], h: h[0], h2: h[1], k: k[0], k2: k[1],
    b: b[0], b2: b[1], m: m[0], m2: m[1], o: o[0], o2: o[1], t: t[0], t2: t[1], r: r[0], r2: r[1],
    e: eye, e2: eye, s, s2: s, y, y2: y, z, z2: z,
  };
}

// 54 colourings in two themes, each mixed once.
const mixed = new Map<string, AnimalColours>();

export function animalColours(disc: DiscHue, coat: Coat, dark: boolean): AnimalColours {
  const key = `${disc}|${coat}|${dark}`;
  let colours = mixed.get(key);
  if (!colours) mixed.set(key, (colours = mix(disc, coat, dark)));
  return colours;
}
