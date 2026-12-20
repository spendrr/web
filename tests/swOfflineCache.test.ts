import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { headersFor, SW_BUILD_PLACEHOLDER, writeSwBuild, type SwBuild } from "../swBuild";

const ORIGIN = "https://spendrr.app";
const CACHE = "spendrr-build-v1";
const WORKER_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'";

const V1: Record<string, string> = {
  "/": "<html>v1</html>",
  "/fetch-guard.js": "// guard v1",
  "/assets/main-v1.js": "main v1",
  "/assets/wallet.worker-v1.js": "worker v1",
  "/fonts/a.woff2": "font v1",
};

const BUILD: SwBuild = {
  version: "v1",
  headers: [{ "content-type": "text/plain", "content-security-policy": "default-src 'self'" }, { "content-security-policy": WORKER_CSP }],
  files: Object.fromEntries(
    Object.entries(V1).map(([path, body]) => [
      path,
      [createHash("sha256").update(body).digest("hex"), path.includes("wallet.worker") ? 1 : 0],
    ]),
  ),
};

const V2: Record<string, string> = {
  "/": "<html>v2</html>",
  "/fetch-guard.js": "// guard v2",
  "/assets/main-v2.js": "main v2",
  "/assets/wallet.worker-v1.js": "worker v1", // unchanged
};

const BUILD2: SwBuild = {
  version: "v2",
  headers: [{ "content-type": "text/plain" }],
  files: Object.fromEntries(
    Object.entries(V2).map(([path, body]) => [path, [createHash("sha256").update(body).digest("hex"), 0]]),
  ),
};

type Stored = { body: ArrayBuffer; headers: [string, string][] };
type Stores = Map<string, Map<string, Stored>>;

function fakeCaches(stores: Stores) {
  return {
    async open(name: string) {
      const map = stores.get(name) ?? new Map<string, Stored>();
      stores.set(name, map);
      return {
        async match(key: string) {
          const hit = map.get(key);
          return hit ? new Response(hit.body, { headers: hit.headers }) : undefined;
        },
        async put(key: string, res: Response) {
          map.set(key, { body: await res.arrayBuffer(), headers: [...res.headers] });
        },
      };
    },
    has: async (name: string) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
}

type Network = (path: string, signal?: AbortSignal | null, cache?: RequestCache) => Promise<Response> | Response;

function loadSw(
  opts: {
    network?: Network;
    build?: SwBuild | null;
    killSwitch?: boolean;
    stores?: Stores;
    navTimeoutMs?: number;
    clientUrls?: Record<string, string>;
    stallTimeoutMs?: number;
    active?: boolean; // another worker is active while this one installs
  } = {},
) {
  const server = { files: { ...V1 }, down: false, requests: [] as string[] };
  const network: Network =
    opts.network ?? ((path) => new Response(server.files[path] ?? "<html>spa</html>", { status: 200 }));
  let code = readFileSync("public/sw.js", "utf8");
  const build = opts.build === undefined ? BUILD : opts.build;
  code = code.replace(SW_BUILD_PLACEHOLDER, `const BUILD = ${JSON.stringify(build)};`);
  if (opts.killSwitch) code = code.replace("const OFFLINE_CACHE_ALLOWED = true;", "const OFFLINE_CACHE_ALLOWED = false;");

  if (opts.navTimeoutMs !== undefined) {
    code = code.replace("const NAV_TIMEOUT_MS = 5_000;", `const NAV_TIMEOUT_MS = ${opts.navTimeoutMs};`);
  }

  if (opts.stallTimeoutMs !== undefined) {
    code = code.replace("const SYNC_STALL_TIMEOUT_MS = 45_000;", `const SYNC_STALL_TIMEOUT_MS = ${opts.stallTimeoutMs};`);
  }

  const stores: Stores = opts.stores ?? new Map();
  const skipWaiting = vi.fn();
  type Peer = { postMessage: (data: unknown) => void };
  const registration: { active: object | null; installing: Peer | null; waiting: Peer | null } = {
    active: opts.active ? {} : null,
    installing: null,
    waiting: null,
  };
  const handlers: Record<string, (e: unknown) => void> = {};
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      handlers[type] = fn;
    },
    skipWaiting,
    registration,
    clients: {
      get: async (id: string) => (opts.clientUrls?.[id] ? { url: ORIGIN + opts.clientUrls[id] } : undefined),
    },
  };
  const fetchFake = async (input: string | { url: string }, init?: RequestInit) => {
    const path = new URL(typeof input === "string" ? input : input.url, ORIGIN).pathname;
    server.requests.push(path);
    if (server.down) throw new TypeError("offline");
    return network(path, init?.signal, init?.cache);
  };
  new Function("self", "caches", "importScripts", "fetch", code)(self, fakeCaches(stores), () => {}, fetchFake);

  const lifetime = async (type: "message" | "activate" | "install", event: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    handlers[type]({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
  };
  const sync = async (running: string[] = ["/assets/main-v1.js"]) => {
    let reply: unknown = null;
    await lifetime("message", {
      data: { type: "spendrr-offline-sync", running },
      ports: [{ postMessage: (v: unknown) => (reply = v) }],
    });
    return reply;
  };
  const report = async (running: string[]) => {
    let reply: unknown = null;
    await lifetime("message", {
      data: { type: "spendrr-offline-running", running },
      ports: [{ postMessage: (v: unknown) => (reply = v) }],
    });
    return reply;
  };
  const get = async (path: string, init: { mode?: string; clientId?: string; resultingClientId?: string } = {}) => {
    let response: Promise<Response> | null = null;
    const pending: Promise<unknown>[] = [];
    handlers.fetch({
      request: { url: ORIGIN + path, method: "GET", mode: init.mode ?? "cors" },
      clientId: init.clientId ?? "",
      resultingClientId: init.resultingClientId ?? "",
      respondWith: (p: Promise<Response>) => (response = p),
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    const res = response ? await (response as Promise<Response>) : null;
    await Promise.all(pending);
    return res;
  };
  const navigate = (resultingClientId = "tab") => get("/", { mode: "navigate", resultingClientId });
  return {
    server,
    stores,
    sync,
    report,
    get,
    navigate,
    skipWaiting,
    registration,
    install: () => lifetime("install", {}),
    activate: () => lifetime("activate", {}),
    replace: (running: string[]) => lifetime("message", { data: { type: "spendrr-offline-replace", running } }),
  };
}

const text = async (res: Response | null) => (res ? res.text() : null);

describe("sw.js offline start", () => {
  it("serves the whole build offline, with the build's own headers", async () => {
    const sw = loadSw();
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
    sw.server.down = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "tab" }))).toBe("// guard v1");
    const worker = await sw.get("/assets/wallet.worker-v1.js");
    expect(worker?.headers.get("content-security-policy")).toBe(WORKER_CSP);
    expect(await text(worker)).toBe("worker v1");
    expect(await text(await sw.get("/fonts/a.woff2"))).toBe("font v1");
  });

  it("leaves /api, other files and foreign navigations to the browser", async () => {
    const sw = loadSw();
    await sw.sync();
    expect(await sw.get("/api/price/simple")).toBeNull();
    expect(await sw.get("/assets/tip-x.js")).toBeNull();
    expect(await sw.get("/@alice", { mode: "navigate" })).toBeNull();
    expect(await sw.get("/")).toBeNull();
  });

  it("stores nothing when the server is on another build, and stops at the shell", async () => {
    const sw = loadSw();
    sw.server.files["/"] = "<html>v2</html>";
    expect(await sw.sync()).toEqual({ activeVersion: null });
    expect(sw.stores.has(CACHE)).toBe(false);
    expect(new Set(sw.server.requests)).toEqual(new Set(["/"]));
  });

  it("stores nothing when any file differs from its hash", async () => {
    const sw = loadSw();
    sw.server.files["/assets/main-v1.js"] = "<html>spa</html>";
    expect(await sw.sync()).toEqual({ activeVersion: null });
    expect(sw.stores.has(CACHE)).toBe(false);
  });

  it("tries a failed download once more", async () => {
    let failures = 1;
    const sw = loadSw({
      network: (path) => {
        if (path === "/assets/main-v1.js" && failures-- > 0) throw new TypeError("Failed to fetch");
        return new Response(V1[path]);
      },
    });
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
  });

  it("never falls back to its build once a navigation showed another one", async () => {
    const sw = loadSw();
    await sw.sync();
    sw.server.files["/"] = "<html>v2</html>";
    expect(await text(await sw.navigate())).toBe("<html>v2</html>");
    expect(sw.stores.has(CACHE)).toBe(false);
    sw.server.down = true;
    expect((await sw.navigate())?.type).toBe("error");
  });

  it("drops its build when a page runs files it does not have", async () => {
    const sw = loadSw();
    await sw.sync();
    sw.server.down = true;
    await sw.sync(["/assets/main-v2.js"]);
    expect(sw.stores.has(CACHE)).toBe(false);
  });

  it("does not download its build again after another one ran, until its own shell is served", async () => {
    const sw = loadSw();
    await sw.sync();
    expect(await sw.report(["/assets/main-v2.js"])).toEqual({ activeVersion: null });
    expect(await sw.sync()).toEqual({ activeVersion: null });
    sw.server.down = true;
    expect((await sw.navigate())?.type).toBe("error");
    sw.server.down = false;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
  });

  it("does not take its build back from a server that answers with it right after a newer page", async () => {
    let shell = V1["/"];
    const sw = loadSw({ network: (path) => new Response(path === "/" ? shell : V1[path]) });
    await sw.sync();
    shell = "<html>v2</html>";
    await sw.navigate();
    shell = V1["/"]; // the next request lands where the deploy has not arrived
    expect(await sw.sync()).toEqual({ activeVersion: null });
    expect(sw.stores.has(CACHE)).toBe(false);
  });

  it("a late report from an older tab does not take a retirement back", async () => {
    const sw = loadSw();
    await sw.sync();
    await sw.report(["/assets/main-v2.js"]);
    await sw.report(["/assets/main-v1.js"]);
    await sw.sync(["/assets/main-v1.js"]);
    expect(await sw.sync()).toEqual({ activeVersion: null });
    sw.server.down = true;
    expect((await sw.navigate())?.type).toBe("error");
  });

  it("a report retires the build at once and downloads nothing", async () => {
    const sw = loadSw();
    await sw.sync();
    sw.server.requests.length = 0;
    await sw.report(["/assets/main-v2.js"]);
    expect(sw.server.requests).toEqual([]);
    expect(sw.stores.has(CACHE)).toBe(false);
  });

  it("opens from the cache when the page's body stalls", async () => {
    let stall = false;
    const sw = loadSw({
      navTimeoutMs: 20,
      network: (path) => new Response(stall ? new ReadableStream({}) : V1[path]),
    });
    await sw.sync();
    stall = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
  });

  it("rebuilds a cache that lost a file", async () => {
    const sw = loadSw();
    await sw.sync();
    sw.stores.get(CACHE)!.delete("/");
    sw.server.down = true;
    expect((await sw.navigate())?.type).toBe("error");
    sw.server.down = false;
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
    expect(sw.stores.get(CACHE)!.has("/")).toBe(true);
  });

  it("does not return a file whose cache was dropped while it was read", async () => {
    const sw = loadSw();
    await sw.sync();
    sw.server.down = true;
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
      await sw.sync(["/assets/main-v2.js"]);
      return digest(algorithm, data);
    });
    expect((await sw.navigate())?.type).toBe("error");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("opens from the cache when a page that is not 200 stalls", async () => {
    let stall = false;
    const sw = loadSw({
      navTimeoutMs: 20,
      network: (path) => (stall ? new Response(new ReadableStream({}), { status: 404 }) : new Response(V1[path])),
    });
    await sw.sync();
    stall = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
  });

  it("cancels the network answer when the cache wins", async () => {
    let stall = false;
    let cancelled = false;
    const sw = loadSw({
      navTimeoutMs: 20,
      network: (path) =>
        new Response(
          stall
            ? new ReadableStream({
                cancel: () => {
                  cancelled = true;
                },
              })
            : V1[path],
        ),
    });
    await sw.sync();
    stall = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
    await new Promise((r) => setTimeout(r, 0));
    expect(cancelled).toBe(true);
  });

  it("a page of this build from the network gets its guard from the cache, without waiting", async () => {
    let hangGuard = false;
    const sw = loadSw({
      network: (path) =>
        hangGuard && path === "/fetch-guard.js" ? new Promise<Response>(() => {}) : new Response(V1[path]),
    });
    await sw.sync();
    expect(await text(await sw.navigate("tab"))).toBe("<html>v1</html>");
    hangGuard = true;
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "tab" }))).toBe("// guard v1");
  });

  it("covers a failed guard from the cache only for a page at the root", async () => {
    let guardFails = false;
    const sw = loadSw({
      clientUrls: { root: "/", profile: "/@alice" },
      network: (path) => {
        if (guardFails && path === "/fetch-guard.js") throw new TypeError("lost");
        return new Response(V1[path]);
      },
    });
    await sw.sync();
    guardFails = true;
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "root" }))).toBe("// guard v1");
    expect((await sw.get("/fetch-guard.js", { clientId: "profile" }))?.type).toBe("error");
    expect((await sw.get("/fetch-guard.js", { clientId: "unknown" }))?.type).toBe("error");
  });

  it("uses the network whenever it answers, and the cache on a server error", async () => {
    let status = 200;
    const sw = loadSw({
      network: (path) => new Response(status === 200 ? V1[path] : "down", { status }),
    });
    await sw.sync();
    status = 404;
    expect((await sw.navigate())?.status).toBe(404);
    status = 503;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
  });

  it("opens from the cache when the navigation gets no answer in time", async () => {
    let hang = false;
    const sw = loadSw({
      navTimeoutMs: 20,
      network: (path) => (hang ? new Promise<Response>(() => {}) : new Response(V1[path])),
    });
    await sw.sync();
    hang = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "tab" }))).toBe("// guard v1");
  });

  it("keeps waiting for a slow network when it has nothing cached", async () => {
    const sw = loadSw({
      navTimeoutMs: 5,
      network: (path) => new Promise<Response>((r) => setTimeout(() => r(new Response(V1[path])), 30)),
    });
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
  });

  it("covers a failed fetch-guard.js from the cache", async () => {
    let guardFails = false;
    const sw = loadSw({
      network: (path) => {
        if (guardFails && path === "/fetch-guard.js") throw new TypeError("lost");
        return new Response(V1[path]);
      },
    });
    await sw.sync();
    await sw.navigate();
    guardFails = true;
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "tab" }))).toBe("// guard v1");
  });

  it("never serves an altered cache entry, and downloads the build again", async () => {
    const sw = loadSw();
    await sw.sync();
    const forged = new TextEncoder().encode("steal()").buffer as ArrayBuffer;
    sw.stores.get(CACHE)!.set("/assets/main-v1.js", { body: forged, headers: [] });
    expect(await text(await sw.get("/assets/main-v1.js"))).toBe("main v1");
    expect(sw.stores.has(CACHE)).toBe(false);
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
  });

  it("ignores headers written into the cache", async () => {
    const sw = loadSw();
    await sw.sync();
    const entry = sw.stores.get(CACHE)!.get("/assets/wallet.worker-v1.js")!;
    entry.headers = [["content-security-policy", "default-src *"]];
    const res = await sw.get("/assets/wallet.worker-v1.js");
    expect(res?.headers.get("content-security-policy")).toBe(WORKER_CSP);
  });

  it("a new worker deletes the older build, also the first beta's caches", async () => {
    const stores: Stores = new Map(
      ["spendrr-build-old", "spendrr-fonts", "spendrr-sw-state", "spendrr-expiry-copy"].map((n) => [n, new Map()]),
    );
    await loadSw({ stores }).activate();
    expect([...stores.keys()]).toEqual(["spendrr-expiry-copy", "spendrr-active-v1"]);
  });

  it("a cancelled download never completes", async () => {
    let release = () => {};
    let started = () => {};
    const held = new Promise<void>((resolve) => (started = resolve));
    let hold = true;
    const sw = loadSw({
      network: async (path) => {
        if (hold && path === "/assets/main-v1.js") {
          await new Promise<void>((resolve) => {
            release = resolve;
            started();
          });
        }
        return new Response(V1[path]);
      },
    });
    const first = sw.sync();
    await held;
    const cache = sw.stores.get(CACHE)!; // what the running sync writes into
    hold = false;
    await sw.report(["/assets/main-v2.js"]);
    release();
    await first;
    expect(cache.has("/__sw-complete")).toBe(false);
    expect(sw.stores.has(CACHE)).toBe(false);
    await sw.navigate(); // this build's shell served again
    sw.server.down = true;
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
  });

  it("a navigation under way during a retirement does not take it back", async () => {
    const sw = loadSw();
    await sw.sync();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
      await sw.report(["/assets/main-v2.js"]);
      return digest(algorithm, data);
    });
    expect(await text(await sw.navigate())).toBe("<html>v1</html>");
    spy.mockRestore();
    expect(await sw.sync()).toEqual({ activeVersion: null });
    sw.server.down = true;
    expect((await sw.navigate())?.type).toBe("error");
  });

  it("never covers the guard of a page that got another build's shell", async () => {
    let shell = V1["/"];
    let guardFails = false;
    const sw = loadSw({
      clientUrls: { newer: "/" },
      network: (path) => {
        if (guardFails && path === "/fetch-guard.js") throw new TypeError("lost");
        return new Response(path === "/" ? shell : V1[path]);
      },
    });
    await sw.sync();
    shell = "<html>v2</html>";
    await sw.navigate("newer");
    shell = V1["/"];
    await sw.navigate("rollback"); // this build is cached again
    guardFails = true;
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "rollback" }))).toBe("// guard v1");
    expect((await sw.get("/fetch-guard.js", { clientId: "newer" }))?.type).toBe("error");
  });

  it("forgets after a minute what a page was answered with", async () => {
    let guard = V1["/fetch-guard.js"];
    let guardFails = false;
    const sw = loadSw({
      clientUrls: { tab: "/@alice" },
      network: (path) => {
        if (path !== "/fetch-guard.js") return new Response(V1[path]);
        if (guardFails) throw new TypeError("lost");
        return new Response(guard);
      },
    });
    await sw.sync();
    await sw.navigate("tab");
    guard = "// guard from the network";
    const later = Date.now() + 61_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await text(await sw.get("/fetch-guard.js", { clientId: "tab" }))).toBe(guard);
    guardFails = true;
    expect((await sw.get("/fetch-guard.js", { clientId: "tab" }))?.type).toBe("error");
    clock.mockRestore();
  });

  it("a cancelled download is not tried again", async () => {
    const sw = loadSw();
    sw.server.files["/"] = "<html>v2</html>";
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
      await sw.report(["/assets/main-v2.js"]);
      return digest(algorithm, data);
    });
    await sw.sync();
    spy.mockRestore();
    expect(sw.server.requests).toEqual(["/"]);
  });

  // An active v1 that opens offline, and v2 installing next to it on the same Cache Storage.
  const replacing = async (opts: Parameters<typeof loadSw>[0] = {}) => {
    const old = loadSw();
    await old.activate();
    await old.sync();
    const next = loadSw({ build: BUILD2, stores: old.stores, active: true, ...opts });
    next.server.files = { ...V2 };
    return { old, next };
  };

  it("takes over at once when there is no build to take away", async () => {
    const first = loadSw();
    await first.install();
    expect(first.skipWaiting).toHaveBeenCalled();
    expect(first.server.requests).toEqual([]);

    const { old, next } = await replacing();
    await old.report(["/assets/main-v2.js"]); // v1 retired
    await next.install();
    expect(next.skipWaiting).toHaveBeenCalled();
    expect(next.server.requests).toEqual([]);

    const { next: killed } = await replacing({ killSwitch: true });
    await killed.install();
    expect(killed.skipWaiting).toHaveBeenCalled();
  });

  it("downloads its build and waits while the active one opens offline", async () => {
    const { old, next } = await replacing();
    await next.install();
    expect(next.skipWaiting).not.toHaveBeenCalled();
    expect(next.server.requests).not.toContain("/assets/wallet.worker-v1.js"); // reused from v1
    old.server.down = true;
    expect(await text(await old.navigate())).toBe("<html>v1</html>");
    await next.activate();
    expect(old.stores.has(CACHE)).toBe(false);
    next.server.down = true;
    expect(await text(await next.navigate())).toBe("<html>v2</html>");
    expect(await text(await next.get("/assets/wallet.worker-v1.js"))).toBe("worker v1");
  });

  it("never reuses an altered file of the older build", async () => {
    const { old, next } = await replacing();
    const forged = new TextEncoder().encode("steal()").buffer as ArrayBuffer;
    old.stores.get(CACHE)!.set("/assets/wallet.worker-v1.js", { body: forged, headers: [] });
    await next.install();
    expect(next.server.requests).toContain("/assets/wallet.worker-v1.js");
  });

  it("fails the install when its build cannot be downloaded, and the active one stays", async () => {
    const { old, next } = await replacing();
    next.server.files["/assets/main-v2.js"] = "<html>spa</html>";
    await expect(next.install()).rejects.toThrow();
    expect(next.skipWaiting).not.toHaveBeenCalled();
    old.server.down = true;
    expect(await text(await old.navigate())).toBe("<html>v1</html>");
  });

  it("a waiting worker takes over for a page of its build and retires for any other", async () => {
    const { old, next } = await replacing();
    await next.install();
    const toNext = vi.fn();
    old.registration.waiting = { postMessage: toNext };
    await old.report(["/assets/main-v1.js"]);
    expect(toNext).not.toHaveBeenCalled(); // a page of the active build says nothing about v2
    await old.report(["/assets/main-v2.js"]);
    expect(toNext).toHaveBeenCalledWith({ type: "spendrr-offline-replace", running: ["/assets/main-v2.js"] });
    await next.replace(["/assets/main-v2.js"]);
    expect(next.skipWaiting).toHaveBeenCalledTimes(1);

    const other = await replacing();
    await other.next.install();
    await other.next.replace(["/assets/main-v3.js"]);
    expect(other.next.skipWaiting).not.toHaveBeenCalled();
    other.next.server.down = true;
    expect((await other.next.navigate())?.type).toBe("error");
  });

  it("asks the server again for the page and its guard, past the HTTP cache", async () => {
    const asked: string[] = [];
    const sw = loadSw({
      network: (path, _signal, cache) => {
        asked.push(`${path} ${cache}`);
        return new Response(V1[path]);
      },
    });
    await sw.navigate("");
    await sw.get("/fetch-guard.js");
    expect(asked[0]).toBe("/ no-cache");
    expect(asked.at(-1)).toBe("/fetch-guard.js no-cache");
  });

  it("does not repeat a stalled download, and lets a slow one finish", async () => {
    let chunks = 0; // 0: never answers
    const main: (RequestCache | undefined)[] = [];
    const sw = loadSw({
      stallTimeoutMs: 60,
      network: (path, signal, cache) => {
        if (path !== "/assets/main-v1.js") return new Response(V1[path]);
        main.push(cache);
        const bytes = new TextEncoder().encode(V1[path]);
        return new Response(
          new ReadableStream({
            async start(c) {
              signal?.addEventListener("abort", () => c.error(new Error("aborted")));
              if (!chunks) return;
              for (const b of bytes) {
                await new Promise((r) => setTimeout(r, 15)); // longer than the limit in all
                c.enqueue(new Uint8Array([b]));
              }
              c.close();
            },
          }),
        );
      },
    });
    expect(await sw.sync()).toEqual({ activeVersion: null });
    expect(main).toEqual(["default"]);
    chunks = 1;
    expect(await sw.sync()).toEqual({ activeVersion: "v1" });
  });

  it("activation does not wait for a download", async () => {
    const sw = loadSw();
    await sw.activate();
    expect(sw.server.requests).toEqual([]);
  });

  it("does nothing without a build (dev server) and with the kill switch, which also wipes", async () => {
    const dev = loadSw({ build: null });
    await dev.sync();
    expect(await dev.get("/assets/main-v1.js")).toBeNull();

    const stores: Stores = new Map([CACHE, "spendrr-sw-state", "spendrr-expiry-copy"].map((n) => [n, new Map()]));
    const killed = loadSw({ killSwitch: true, stores });
    await killed.activate();
    expect([...stores.keys()]).toEqual(["spendrr-expiry-copy"]);
    expect(await killed.get("/assets/main-v1.js")).toBeNull();
  });
});

describe("swBuild", () => {
  const headers = readFileSync("public/_headers", "utf8");

  it("gives each realm the policy public/_headers gives it", () => {
    const csp = (path: string) => headersFor(headers, path)["content-security-policy"];
    expect(csp("/assets/wallet.worker-abc.js")).toContain("'wasm-unsafe-eval'");
    expect(csp("/assets/wallet.worker-abc.js")).not.toContain("data.spendrr.app");
    expect(csp("/assets/backup.worker-abc.js")).toContain("connect-src 'none'");
    expect(csp("/assets/chat.worker-abc.js")).toContain("wss://");
    expect(csp("/")).toContain("data.spendrr.app/price.json");
    expect(csp("/")).not.toContain("'wasm-unsafe-eval'");
    expect(headersFor(headers, "/assets/main-abc.js")["cache-control"]).toBeUndefined();
  });

  it("writes the same sw.js twice, and a headers-only change gives a new one", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-build-"));
    mkdirSync(join(dir, "assets"));
    const build = (rules: string) => {
      writeFileSync(join(dir, "index.html"), "<html></html>");
      writeFileSync(join(dir, "fetch-guard.js"), "guard");
      writeFileSync(join(dir, "assets", "main-a.js"), "main");
      writeFileSync(join(dir, "assets", "tip-a.js"), "tip");
      writeFileSync(join(dir, "_headers"), rules);
      writeFileSync(join(dir, "sw.js"), `${SW_BUILD_PLACEHOLDER}\n`);
      writeSwBuild(dir);
      return readFileSync(join(dir, "sw.js"), "utf8");
    };
    const first = build("/*\n  X-Frame-Options: DENY\n");
    expect(build("/*\n  X-Frame-Options: DENY\n")).toBe(first);
    expect(build("/*\n  X-Frame-Options: SAMEORIGIN\n")).not.toBe(first);
    expect(first).toContain("/assets/main-a.js");
    expect(first).not.toContain("tip-a.js");
    rmSync(dir, { recursive: true, force: true });
  });
});
