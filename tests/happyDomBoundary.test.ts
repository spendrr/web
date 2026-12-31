// Ensures happy-dom stays strictly a dev/test dependency: never imported by
// application or worker code, pinned exactly in devDependencies, and never
// bundled into dist/.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("happy-dom boundary", () => {
  it("keeps happy-dom pinned exactly in devDependencies only", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.["happy-dom"]).toBe("21.0.4");
    expect(pkg.dependencies?.["happy-dom"]).toBeUndefined();
    expect(pkg.optionalDependencies?.["happy-dom"]).toBeUndefined();
    expect(pkg.peerDependencies?.["happy-dom"]).toBeUndefined();
  });

  it("is never imported or referenced from src/, worker/, pos/, or public/", () => {
    const roots = ["src", "worker", "pos", "public"];
    const offenders: string[] = [];
    for (const dir of roots) {
      for (const file of walkFiles(path.join(ROOT, dir))) {
        const content = fs.readFileSync(file, "utf8");
        if (/\bhappy-dom\b/.test(content)) offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("does not appear in dist/ after a build", () => {
    const distDir = path.join(ROOT, "dist");
    if (!fs.existsSync(distDir)) return;
    const offenders: string[] = [];
    for (const file of walkFiles(distDir)) {
      const content = fs.readFileSync(file, "utf8");
      if (content.includes("happy-dom")) offenders.push(path.relative(ROOT, file));
    }
    expect(offenders).toEqual([]);
  });
});
