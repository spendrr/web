import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain script module without types
import { expectedHeaders, headerProblems, parseHeaders } from "../scripts/deploy-headers.mjs";

const rules = parseHeaders(readFileSync("public/_headers", "utf8"));
const csp = (path: string): string => expectedHeaders(rules, path).get("content-security-policy");

describe("expected headers from public/_headers", () => {
  it("gives a worker its own policy alone", () => {
    expect(csp("/assets/wallet.worker-abc.js")).toBe("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://ark.second.tech https://mempool.second.tech https://mempool.space https://blockstream.info");
    expect(csp("/assets/backup.worker-abc.js")).toContain("connect-src 'none'");
    expect(csp("/assets/index-abc.js")).toBe(csp("/"));
  });

  it("reports a changed and a missing header", () => {
    const served = new Headers([...expectedHeaders(rules, "/")]);
    expect(headerProblems(rules, "/", served)).toEqual([]);
    served.set("content-security-policy", "default-src *");
    served.delete("x-frame-options");
    expect(headerProblems(rules, "/", served)).toHaveLength(2);
  });
});
