// A screen loaded on demand brings only the stylesheets in its own import graph. A class whose rule sits in another
// screen's stylesheet then looks right only for someone who happened to open that screen first: a black password mark
// on a dark sheet, a checkbox stretched across the form. This walks the imports and names every such class.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "../src");
const ENTRY = join(SRC, "main.tsx");

// Rendered without the rule on purpose.
const ALLOWED = new Set([
  "App.tsx wl-host", // only around the welcome screen, which brings Welcome.css
  // The sheets' entrance animation; a mark outside a sheet sizes itself and stands still.
  "components/FlowPage.tsx sht-mark",
  "components/PasswordMark.tsx sht-mark",
  "components/QuillMark.tsx sht-mark",
]);

const texts = new Map<string, string>();
(function walk(dir: string) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(tsx?|css)$/.test(name)) {
      const text = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      texts.set(path, name.endsWith(".css") ? text : text.replace(/^\s*\/\/.*$/gm, ""));
    }
  }
})(SRC);

function target(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  const hit = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((p) => texts.has(p) && existsSync(p));
  return hit ?? null;
}

function targets(from: string, pattern: RegExp): string[] {
  return [...texts.get(from)!.matchAll(pattern)].flatMap((m) => target(from, m[1]) ?? []);
}

const statics = new Map<string, string[]>();
const dynamics = new Map<string, string[]>();
for (const path of texts.keys()) {
  const css = path.endsWith(".css");
  statics.set(
    path,
    targets(
      path,
      css
        ? /@import\s+(?:url\()?["']([^"']+)/g
        : /^\s*(?:import|export)\b(?!\s*type\b)(?:[^"';]*?\bfrom\s*)?\s*["']([^"']+)["']/gm,
    ),
  );
  dynamics.set(path, css ? [] : targets(path, /\bimport\(\s*["']([^"']+)["']/g));
}

function closure(root: string): Set<string> {
  const seen = new Set<string>();
  const stack = [root];
  for (let path = stack.pop(); path; path = stack.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    stack.push(...statics.get(path)!);
  }
  return seen;
}

// Each root (the entry and everything behind an import()) with its own files and the roots that open it.
const own = new Map([[ENTRY, closure(ENTRY)]]);
const openers = new Map<string, Set<string>>();
for (const root of own.keys()) {
  for (const path of own.get(root)!) {
    for (const lazy of dynamics.get(path)!) {
      openers.set(lazy, (openers.get(lazy) ?? new Set()).add(root));
      if (!own.has(lazy)) own.set(lazy, closure(lazy)); // Map iteration also visits what is added here
    }
  }
}

// What is certain to be loaded with a root: its own files and those shared by every way to it.
const loaded = new Map([...own].map(([root, files]) => [root, root === ENTRY ? files : new Set(texts.keys())]));
for (let changed = true; changed; ) {
  changed = false;
  for (const [root, files] of own) {
    if (root === ENTRY) continue;
    const [first, ...rest] = [...openers.get(root)!].map((o) => loaded.get(o)!);
    const next = new Set([...files, ...[...first].filter((f) => rest.every((s) => s.has(f)))]);
    if (next.size !== loaded.get(root)!.size) {
      loaded.set(root, next);
      changed = true;
    }
  }
}

// The stylesheets that hold a class's plain rule (".x"), or any rule naming it when there is no plain one.
const plain = new Map<string, Set<string>>();
const named = new Map<string, Set<string>>();
const note = (map: Map<string, Set<string>>, key: string, path: string) => map.set(key, (map.get(key) ?? new Set()).add(path));
const inApp = new Set([...own.values()].flatMap((files) => [...files])); // not the tip page's or the till's own
for (const [path, text] of texts) {
  if (!path.endsWith(".css") || !inApp.has(path)) continue;
  for (const [, group] of text.replace(/\{[^{}]*\}/g, "{}").matchAll(/([^{}]+)\{/g)) {
    for (const m of group.matchAll(/\.(-?[a-zA-Z_][\w-]*)|\[class="([\w-]+)"\]/g)) note(named, m[1] ?? m[2], path);
    for (const selector of group.split(",")) {
      const m = /^\.(-?[a-zA-Z_][\w-]*)$/.exec(selector.trim());
      if (m) note(plain, m[1], path);
    }
  }
}

function classesIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (value: string) => value.match(/[\w-]+/g)?.forEach((c) => found.add(c));
  for (const m of text.matchAll(/className\s*=\s*(?:"([^"]*)"|\{)/g)) {
    if (m[1] !== undefined) {
      add(m[1]);
      continue;
    }
    const from = m.index + m[0].length;
    let to = from;
    for (let depth = 1; depth > 0 && to < text.length; to++) depth += text[to] === "{" ? 1 : text[to] === "}" ? -1 : 0;
    for (const s of text.slice(from, to).matchAll(/["`]([^"`]*)["`]/g)) add(s[1]);
  }
  return found;
}

describe("styles of lazily loaded screens", () => {
  it("finds the lazy screens", () => {
    expect([...own.keys()].map((p) => relative(SRC, p))).toContain("components/Dashboard.tsx");
  });

  it("every class comes with its stylesheet", () => {
    const missing = new Set<string>();
    for (const [root, files] of own) {
      for (const path of files) {
        if (!path.endsWith(".tsx")) continue;
        for (const name of classesIn(texts.get(path)!)) {
          const sheets = [...(plain.get(name) ?? named.get(name) ?? [])];
          if (sheets.length === 0 || sheets.some((s) => loaded.get(root)!.has(s))) continue;
          const key = `${relative(SRC, path)} ${name}`;
          if (!ALLOWED.has(key)) missing.add(`${key} (in ${sheets.map((s) => relative(SRC, s)).join(", ")})`);
        }
      }
    }
    expect([...missing].sort()).toEqual([]);
  });
});
