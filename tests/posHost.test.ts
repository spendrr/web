import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { POS_HOST, posHostRefuses } from "../worker/posHost";

const refuses = (path: string, method = "GET", host = "pos.spendrr.app") =>
  posHostRefuses(new URL(`https://${host}${path}`), method);

describe("till host allowlist", () => {
  it("answers what the till uses", () => {
    expect(refuses("/api/names/anna")).toBe(false);
    expect(refuses("/api/lnurlp/anna/cb?amount=100000")).toBe(false);
    expect(refuses(`/api/lnurlp/verify/${"a".repeat(64)}`)).toBe(false);
    expect(refuses("/api/price/simple")).toBe(false);
  });
  it("refuses writes and everything else", () => {
    expect(refuses("/api/names/set", "POST")).toBe(true);
    expect(refuses("/api/names/admin/x")).toBe(true);
    expect(refuses("/api/lnurlp/hook", "POST")).toBe(true);
    expect(refuses("/api/backup/fetch", "POST")).toBe(true);
    expect(refuses("/api/avatar/x.png")).toBe(true);
  });
  it("leaves the wallet's host alone", () => {
    expect(refuses("/api/backup/put", "POST", "spendrr.app")).toBe(false);
  });
});

// docs/ is not part of the public snapshot.
const POS_RULE = "docs/waf/pos-unknown-paths.txt";
describe.skipIf(!existsSync(POS_RULE))("WAF pos-unknown-paths", () => {
  const rule = existsSync(POS_RULE) ? readFileSync(POS_RULE, "utf8") : "";
  const passes = (path: string) =>
    [...rule.matchAll(/uri\.path eq "([^"]+)"/g)].some((m) => path === m[1]) ||
    [...rule.matchAll(/starts_with\(http\.request\.uri\.path, "([^"]+)"\)/g)].some((m) => m[1] !== "/api/" && path.startsWith(m[1]));

  it("is scoped to the till's host and lets through what the Worker answers there", () => {
    expect(rule.startsWith(`(http.host eq "${POS_HOST}") and `)).toBe(true);
    for (const path of ["/api/names/anna", "/api/lnurlp/anna/cb", `/api/lnurlp/verify/${"a".repeat(64)}`, "/api/price/simple"]) {
      expect(posHostRefuses(new URL(`https://${POS_HOST}${path}`), "GET"), path).toBe(false);
      expect(passes(path), path).toBe(true);
    }
    expect(passes("/api/backup/put")).toBe(false);
  });
});
