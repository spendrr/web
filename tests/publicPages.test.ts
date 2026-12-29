// The public pages (/learn, /status and their twins) are plain static files outside the app's bundle: nothing but these
// checks keeps their colours, their two languages and their links in step.
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");
const TWINS: [string, string][] = [
  ["public/learn/en.html", "public/learn.html"],
  ["public/status.html", "public/status/cs.html"],
];
const PAGES = TWINS.flat();

// Every rule of a stylesheet that sets --bg, as its selector's tokens.
function palettes(css: string): { selector: string; tokens: Record<string, string> }[] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({
      selector: m[1].trim(),
      tokens: Object.fromEntries([...m[2].matchAll(/(--[\w-]+|color-scheme):\s*([^;]+);/g)].map((t) => [t[1], t[2].trim()])),
    }))
    .filter((r) => r.tokens["--bg"]);
}

describe("colours of the public pages", () => {
  const app = palettes(read("src/index.css"));
  const pages = palettes(read("public/learn.css"));
  const appLight = app[0].tokens;
  const appDark = app.find((r) => r.selector === ':root[data-theme="dark"]')!.tokens;
  // The app writes the dark outline through a second token.
  const plain = (v: string, t: Record<string, string>) => v.replace("var(--border-strong)", t["--border-strong"]);

  it("has one light and one dark palette, however often they are written", () => {
    const light = pages.filter((r) => r.tokens["color-scheme"] === "light").map((r) => r.tokens);
    const dark = pages.filter((r) => r.tokens["color-scheme"] === "dark").map((r) => r.tokens);
    expect([light.length, dark.length]).toEqual([2, 3]);
    for (const t of light) expect(t).toEqual(light[0]);
    for (const t of dark) expect(t).toEqual(dark[0]);
    expect(Object.keys(light[0])).toEqual(Object.keys(dark[0]));
  });

  it("uses the app's colours", () => {
    for (const { selector, tokens } of pages) {
      const from = tokens["color-scheme"] === "dark" ? appDark : appLight;
      const shared = Object.keys(tokens).filter((k) => k.startsWith("--") && k in from);
      expect(shared.length, selector).toBeGreaterThan(10);
      for (const k of shared) expect(tokens[k], `${selector} ${k}`).toBe(plain(from[k], from));
    }
  });
});

describe("markup of the public pages", () => {
  it.each(TWINS)("%s and %s are the same page in two languages", (a, b) => {
    // The elements with their classes, ids and data, without the words and the language's own files.
    const bones = (path: string) =>
      [...read(path).slice(read(path).indexOf("<body>")).matchAll(/<(\w+)([^>]*)>/g)].map(
        (m) => `${m[1]} ${[...m[2].matchAll(/\b(class|id|data-c)="([^"]*)"/g)].map((x) => x[2]).join(" ")}`,
      );
    expect(bones(a)).toEqual(bones(b));
  });

  it.each(PAGES)("%s has nothing its policy blocks and no dead local link", (path) => {
    const html = read(path);
    expect(html).not.toMatch(/\sstyle=|<style|\son\w+=|<script(?![^>]*\ssrc=)/);
    for (const [, url] of html.matchAll(/(?:src|href)="(\/[^"]*)"/g)) {
      const file = `public${url.replace(/[?#].*$/, "")}`;
      expect(url === "/" || existsSync(file) || existsSync(`${file}.html`), url).toBe(true);
    }
    for (const [, url] of html.matchAll(/<(?:img|script|link)[^>]*(?:src|href)="(https?:[^"]*)"/g)) {
      expect(url, "only canonical and alternate links leave the page's own files").toMatch(/^https:\/\/spendrr\.app\//);
    }
  });

  it.each(PAGES)("%s names the same services as the data", (path) => {
    if (!path.includes("status")) return;
    expect([...read(path).matchAll(/data-c="(\w+)"/g)].map((m) => m[1])).toEqual(["ark", "chain", "lnaddr", "push", "spendrr"]);
  });
});

describe("status.js", () => {
  type Incident = { c: string; s: string; from: number; to: number | null };
  type Page = {
    parseSnapshot: (raw: unknown) => { incidents: Incident[] } | null;
    outagesOf: (list: Incident[]) => { from: number; end: number | null; items: Incident[] }[];
    dayInfo: (snap: unknown, id: string, ago: number, now: number) => { covered: number; down?: number };
  };
  const node = { addEventListener() {} };
  const page = {
    document: { documentElement: { lang: "en" }, getElementById: () => node, addEventListener() {} },
    addEventListener() {},
    setInterval() {},
    fetch: () => new Promise(() => {}),
  } as unknown as Page;
  runInNewContext(read("public/status.js"), page);
  const inc = (c: string, from: number, to: number | null, s = "down"): Incident => ({ c, s, from, to });
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

  it("puts what broke at the same time into one outage, newest first", () => {
    const all = page.outagesOf([inc("push", 500, 520), inc("ark", 100, 200), inc("lnaddr", 100, 200), inc("push", 190, 260, "degraded")]);
    expect(plain(all.map((o) => [o.from, o.end, o.items.map((i) => i.c)]))).toEqual([
      [500, 520, ["push"]],
      [100, 260, ["ark", "lnaddr", "push"]],
    ]);
  });

  it("keeps an outage open while any part of it lasts", () => {
    const [o] = page.outagesOf([inc("ark", 100, null), inc("push", 120, 140)]);
    expect([o.end, o.items.length]).toEqual([null, 2]);
  });

  const DAY = 86_400_000;
  const snapshot = (over: object = {}) => ({
    v: 2,
    checkedAt: 100 * DAY + 1000,
    dataFrom: 50 * DAY,
    components: Object.fromEntries(["ark", "chain", "lnaddr", "push", "spendrr"].map((c) => [c, { status: "ok", since: 50 * DAY }])),
    incidents: [],
    ...over,
  });

  it("takes only what it knows from the other account's answer", () => {
    expect(page.parseSnapshot(snapshot())).not.toBeNull();
    expect(page.parseSnapshot({ ...snapshot(), v: 3 })).toBeNull();
    expect(page.parseSnapshot(snapshot({ components: { ark: { status: "send your coins", since: 1 } } }))).toBeNull();
    const incidents = [inc("ark", 10, 20), inc("evil", 10, 20), inc("ark", 10, 20, "text"), inc("ark", 20, 10)];
    expect(plain(page.parseSnapshot(snapshot({ incidents }))!.incidents)).toEqual([inc("ark", 10, 20)]);
  });

  it("counts no day it has not checked", () => {
    const snap = page.parseSnapshot(snapshot());
    const later = 103 * DAY + 5000;
    expect([0, 1, 2].map((ago) => page.dayInfo(snap, "ark", ago, later).covered)).toEqual([0, 0, 0]);
    expect(page.dayInfo(snap, "ark", 3, later).covered).toBe(1000);
    expect(page.dayInfo(snap, "ark", 4, later).covered).toBe(DAY);
  });
});
