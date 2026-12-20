// public/fetch-guard.js lets exactly one cross-origin request through: a GET
// of the public price file. Run in a bare realm with just what it patches.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { PUBLIC_PRICE_URL } from "../src/lib/price";
import { allPublicDataUrls } from "../src/lib/publicData";

function loadGuard(pathname = "/") {
  const sent: string[] = [];
  const win: Record<string, unknown> = {
    location: { href: `https://spendrr.app${pathname}`, host: "spendrr.app", pathname },
    fetch: async (req: Request) => {
      sent.push(`${req.method} ${req.url}`);
      return new Response("ok");
    },
    WebSocket: function () {},
    Worker: function () {},
  };
  // DOM constructors the guard patches further down; empty stand-ins suffice
  // for the fetch part under test.
  const dom: Record<string, unknown> = {};
  for (const name of [
    "Node",
    "Element",
    "Document",
    "DocumentFragment",
    "ShadowRoot",
    "Range",
    "HTMLAnchorElement",
    "HTMLEmbedElement",
    "HTMLFrameElement",
    "HTMLIFrameElement",
    "HTMLLinkElement",
    "HTMLObjectElement",
  ]) {
    dom[name] = function () {};
  }
  const ctx = {
    ...dom,
    window: win,
    navigator: {},
    Navigator: function () {},
    XMLHttpRequest: { prototype: { open() {} } },
    Request,
    URL,
    Promise,
    Object,
    Array,
    String,
    Error,
    console: { error() {} },
  };
  runInNewContext(readFileSync("public/fetch-guard.js", "utf8"), ctx);
  return { win, fetch: win.fetch as (input: string, init?: RequestInit) => Promise<Response>, sent };
}

describe("fetch-guard: the public price exception", () => {
  it("must name the same URL as the price client", () => {
    expect(readFileSync("public/fetch-guard.js", "utf8")).toContain(`"${PUBLIC_PRICE_URL}"`);
  });

  it("lets a GET of exactly that URL through, and same-origin as before", async () => {
    const g = loadGuard();
    await g.fetch(PUBLIC_PRICE_URL, { credentials: "omit" });
    await g.fetch("https://spendrr.app/api/price/simple"); // Node has no page URL to resolve a relative one
    expect(g.sent).toEqual([`GET ${PUBLIC_PRICE_URL}`, "GET https://spendrr.app/api/price/simple"]);
  });

  it("refuses everything else on that host or anywhere else", async () => {
    const g = loadGuard();
    for (const [url, init] of [
      [`${PUBLIC_PRICE_URL}?s=secret`, undefined],
      [`${PUBLIC_PRICE_URL}#x`, undefined],
      ["https://data.spendrr.app/other.json", undefined],
      ["https://data.spendrr.app/price.json/../x", undefined],
      [PUBLIC_PRICE_URL, { method: "POST", body: "secret" }],
      ["https://evil.test/price.json", undefined],
    ] as [string, RequestInit | undefined][]) {
      await expect(g.fetch(url, init)).rejects.toThrow("Blocked unexpected network request");
    }
    expect(g.sent).toEqual([]);
  });

  it("lets exactly the app's public data files through, GET only, and nothing near them", async () => {
    const urls = allPublicDataUrls();
    expect(urls.length).toBe(19);
    const g = loadGuard();
    for (const url of urls) await g.fetch(url, { credentials: "omit" });
    expect(g.sent).toEqual(urls.map((u) => `GET ${u}`));
    for (const [url, init] of [
      ["https://data.spendrr.app/history/gbp-1.json", undefined],
      ["https://data.spendrr.app/history/eur-2.json", undefined],
      ["https://data.spendrr.app/history/eur-1.json?x=1", undefined],
      ["https://data.spendrr.app/history/", undefined],
      ["https://data.spendrr.app/fees.json", { method: "POST", body: "secret" }],
    ] as [string, RequestInit | undefined][]) {
      await expect(g.fetch(url, init)).rejects.toThrow("Blocked unexpected network request");
    }
  });
});

describe("fetch-guard: paid markers, tip page only", () => {
  const marker = `https://data.spendrr.app/paid/${"ab".repeat(32)}`;

  it("lets the tip and donate pages GET a paid marker", async () => {
    for (const path of ["/tip/alice", "/tip", "/tip/", "/donate", "/donate/"]) {
      const g = loadGuard(path);
      await g.fetch(marker);
      expect(g.sent, path).toEqual([`GET ${marker}`]);
    }
  });

  it("refuses it in the wallet page and anything not exactly a marker on the tip page", async () => {
    for (const path of ["/", "/settings", "/tipx", "/donatex", "/r"]) {
      const g = loadGuard(path);
      await expect(g.fetch(marker), path).rejects.toThrow("Blocked unexpected network request");
    }
    const g = loadGuard("/tip/alice");
    for (const [url, init] of [
      [`${marker}?s=secret`, undefined],
      [`${marker}0`, undefined],
      [`https://data.spendrr.app/paid/${"AB".repeat(32)}`, undefined],
      ["https://data.spendrr.app/paid/", undefined],
      [`https://data.spendrr.app/paid/${"ab".repeat(31)}`, undefined],
      [`https://data.spendrr.app/other/${"ab".repeat(32)}`, undefined],
      [`https://evil.test/paid/${"ab".repeat(32)}`, undefined],
      [marker, { method: "POST", body: "secret" }],
    ] as [string, RequestInit | undefined][]) {
      await expect(g.fetch(url, init), url).rejects.toThrow("Blocked unexpected network request");
    }
    expect(g.sent).toEqual([]);
  });

  it("decides the realm once, at load: a later URL change does not open it", async () => {
    const g = loadGuard("/");
    (g.win.location as { pathname: string }).pathname = "/tip/alice";
    await expect(g.fetch(marker)).rejects.toThrow("Blocked unexpected network request");
  });
});

describe("fetch-guard: which workers may start", () => {
  it("allows the wallet, chat, backup and photo decode worker chunks, and nothing else", () => {
    const { win } = loadGuard();
    const Worker = win.Worker as new (url: string, opts?: unknown) => unknown;
    for (const ok of [
      "https://spendrr.app/assets/wallet.worker-abc.js",
      "https://spendrr.app/assets/chat.worker-abc.js",
      "https://spendrr.app/assets/backup.worker-abc.js",
      "https://spendrr.app/assets/photoDecode.worker-abc.js",
      "https://spendrr.app/assets/lnurl.worker-abc.js",
    ]) {
      expect(() => new Worker(ok, { type: "module" }), ok).not.toThrow();
    }
    for (const bad of [
      "https://spendrr.app/assets/main-abc.js",
      "https://spendrr.app/assets/other.worker-abc.js",
      "https://evil.test/assets/backup.worker-abc.js",
    ]) {
      expect(() => new Worker(bad, { type: "module" }), bad).toThrow("Blocked unexpected Worker");
    }
  });
});
