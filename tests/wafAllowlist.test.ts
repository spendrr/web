// The WAF custom rule `unknown-worker-paths` (docs/waf/) blocks every Worker
// path it does not list, before the Worker runs. A route added to
// worker/index.ts but not to the rule is dead in production while every test
// and preview passes. This reads the routes from the router's `if` lines and
// checks each against the rule's allowlist, and the other way round.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// docs/ is not part of the public snapshot, whose test run skips this file's checks.
const RULE_FILE = "docs/waf/unknown-worker-paths.txt";
const HAS_RULE = existsSync(RULE_FILE);
const RULE = HAS_RULE ? readFileSync(RULE_FILE, "utf8").trim() : "";
const ROUTER = readFileSync("worker/index.ts", "utf8");

// Blocked at the edge on purpose: the tap-to-pay lab is not for production.
const BLOCKED_ON_PURPOSE = ["/api/bump/lab/"];

type Route = { methods: string[]; path: string; prefix: boolean };

function routerRoutes(): Route[] {
  const routes: Route[] = [];
  for (const line of ROUTER.split("\n")) {
    if (!/^\s*if \(.*url\.pathname/.test(line)) continue;
    const named = [...line.matchAll(/request\.method === "([A-Z]+)"/g)].map((m) => m[1]);
    // No method test: the handler takes reads (price, fees, bump sync, app release).
    const methods = named.length ? named : ["GET"];
    for (const m of line.matchAll(/url\.pathname === "([^"]+)"/g)) routes.push({ methods, path: m[1], prefix: false });
    for (const m of line.matchAll(/url\.pathname\.startsWith\("([^"]+)"\)/g)) routes.push({ methods, path: m[1], prefix: true });
    // A regex route: its literal start (/^\/api\/lnurlp\/[^/]+\/cb$/ -> /api/lnurlp/).
    for (const m of line.matchAll(/\/\^((?:\\\/|[A-Za-z0-9._-])+)/g)) routes.push({ methods, path: m[1].replace(/\\\//g, "/"), prefix: true });
  }
  return routes;
}

type Allow = { exact: Set<string>; prefixes: string[] };

function allowBlock(marker: string): Allow {
  const start = RULE.indexOf(marker);
  expect(start, `rule has no "${marker}" block`).toBeGreaterThan(0);
  // The block runs to the next method test or the end.
  const rest = RULE.slice(start + marker.length);
  const next = rest.search(/http\.request\.method/);
  const text = next === -1 ? rest : rest.slice(0, next);
  const exact = new Set<string>();
  for (const set of text.matchAll(/http\.request\.uri\.path in \{([^}]*)\}/g)) {
    for (const s of set[1].matchAll(/"([^"]+)"/g)) exact.add(s[1]);
  }
  const prefixes = [...text.matchAll(/starts_with\(http\.request\.uri\.path, "([^"]+)"\)/g)].map((m) => m[1]);
  return { exact, prefixes };
}

const GET = HAS_RULE ? allowBlock('http.request.method in {"GET" "HEAD"}') : { exact: new Set<string>(), prefixes: [] };
const POST = HAS_RULE ? allowBlock('http.request.method eq "POST"') : { exact: new Set<string>(), prefixes: [] };

function allowed(allow: Allow, route: Route): boolean {
  // A prefix route is reachable for any path under it, so it needs a prefix at or above it.
  if (allow.prefixes.some((p) => route.path.startsWith(p))) return true;
  return !route.prefix && allow.exact.has(route.path);
}

describe.skipIf(!HAS_RULE)("WAF unknown-worker-paths", () => {
  const routes = routerRoutes().filter((r) => !BLOCKED_ON_PURPOSE.some((p) => r.path.startsWith(p)));

  it("finds the router", () => {
    expect(routes.length).toBeGreaterThan(30);
  });

  it("is scoped to the spendrr.app host", () => {
    expect(RULE.startsWith('(http.host eq "spendrr.app") and ')).toBe(true);
  });

  it("lets every Worker route through", () => {
    const missing: string[] = [];
    for (const r of routes) {
      for (const method of r.methods) {
        const allow = method === "POST" ? POST : method === "GET" || method === "HEAD" ? GET : null;
        if (!allow || !allowed(allow, r)) missing.push(`${method} ${r.path}${r.prefix ? "*" : ""}`);
      }
    }
    expect(missing, "add these to docs/waf/unknown-worker-paths.txt and to the rule in the dashboard").toEqual([]);
  });

  it("lists no exact path the Worker no longer serves", () => {
    const served = new Set(routerRoutes().filter((r) => !r.prefix).map((r) => r.path));
    const servedPrefixes = routerRoutes().filter((r) => r.prefix).map((r) => r.path);
    const stale = [...GET.exact, ...POST.exact].filter((p) => !served.has(p) && !servedPrefixes.some((s) => p.startsWith(s)));
    expect(stale).toEqual([]);
  });
});
