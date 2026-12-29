// What the public Lightning-address routes cost in Durable Object requests
// (a daily budget shared by the whole account), through the real Worker
// handler with the DOs, limiters and edge cache replaced by fakes.
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { resetNameSnapshotMemo } from "../worker/nameSnapshot";

function makeCache() {
  const store = new Map<string, Response>();
  return {
    async match(req: Request) {
      return store.get(req.url)?.clone();
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res);
    },
    async delete(req: Request) {
      return store.delete(req.url);
    },
  };
}

const HASH = "a".repeat(64);

interface Opts {
  lnurlBudget?: number;
  missBudget?: number;
  // name -> record; a name that is absent is "free"
  names?: Record<string, { address: string; lnAddress: boolean; mailboxId?: string }>;
  ledgerFailsFirst?: boolean;
}

function makeEnv(opts: Opts = {}) {
  const registryCalls: { path: string; name?: string }[] = [];
  const ledgerCalls: { path: string }[] = [];
  let lnurl = opts.lnurlBudget ?? 10_000;
  let miss = opts.missBudget ?? 60;
  let ledgerFailed = false;
  const names = opts.names ?? {};
  const env = {
    LNURL_RATE_LIMITER: { limit: async () => ({ success: lnurl-- > 0 }) },
    NAME_LOOKUP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    NAME_MISS_RATE_LIMITER: { limit: async () => ({ success: miss-- > 0 }) },
    NAME_REGISTRY: {
      idFromName: () => "global",
      get: () => ({
        fetch: async (url: string, init: RequestInit) => {
          const path = new URL(url).pathname;
          // No snapshot here: these tests are about the per-name path (the
          // snapshot has its own in nameSnapshot.test.ts) and count what it costs.
          if (path === "/snapshot") return new Response("n/a", { status: 500 });
          const body = JSON.parse(String(init.body)) as { name?: string };
          registryCalls.push({ path, name: body.name });
          const rec = body.name !== undefined ? names[body.name] : undefined;
          if (path === "/lookup") {
            return Response.json(
              rec ? { status: "taken", name: body.name, address: rec.address, lnAddress: rec.lnAddress } : { status: "free" },
            );
          }
          if (path === "/ln-address/target") {
            return Response.json(
              rec && rec.lnAddress ? { name: body.name, address: rec.address, mailboxId: rec.mailboxId ?? "m" } : null,
            );
          }
          return Response.json(null);
        },
      }),
    },
    LN_LEDGER: {
      idFromName: () => "global",
      get: () => ({
        fetch: async (url: string) => {
          const path = new URL(url).pathname;
          ledgerCalls.push({ path });
          if (opts.ledgerFailsFirst && !ledgerFailed) {
            ledgerFailed = true;
            throw new Error("Durable Object is overloaded.");
          }
          if (path === "/precheck") return Response.json({ ok: false, error: "killed" });
          if (path === "/verify-claim") return Response.json({ record: null, check: false });
          return Response.json(null);
        },
      }),
    },
  };
  return { env, registryCalls, ledgerCalls };
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const get = (env: unknown, path: string, ip = "203.0.113.9") =>
  worker.fetch(new Request(`https://spendrr.app${path}`, { headers: { "CF-Connecting-IP": ip } }), env as never, ctx);
const reason = async (res: Response) => ((await res.json()) as { reason?: string }).reason;

const AMOUNT = "amount=100000";
const ENABLED = { address: "ark1qexample", lnAddress: true };

beforeEach(() => {
  resetNameSnapshotMemo();
  (globalThis as { caches?: unknown }).caches = { default: makeCache() };
});

describe("GET /api/lnurlp/<name>/cb", () => {
  it("an unknown name does not reach a Durable Object once the source is over its limit", async () => {
    const t = makeEnv({ lnurlBudget: 0 });
    const res = await get(t.env, `/api/lnurlp/nobody/cb?${AMOUNT}`);
    expect(await reason(res)).toBe("Too many requests.");
    expect(t.registryCalls).toHaveLength(0);
  });

  it("a bad amount is refused before any Durable Object is asked", async () => {
    const t = makeEnv({ names: { pavel: ENABLED } });
    const res = await get(t.env, "/api/lnurlp/pavel/cb?amount=abc");
    expect(await reason(res)).toBe("Invalid amount.");
    expect(t.registryCalls).toHaveLength(0);
  });

  it("a name that is not a handle at all is refused before any Durable Object is asked", async () => {
    const t = makeEnv();
    await get(t.env, `/api/lnurlp/${encodeURIComponent("a b!")}/cb?${AMOUNT}`);
    expect(t.registryCalls).toHaveLength(0);
  });

  it("100 callbacks for a name that does not exist cost at most one Durable Object request", async () => {
    const t = makeEnv();
    for (let i = 0; i < 100; i++) {
      expect(await reason(await get(t.env, `/api/lnurlp/nobody/cb?${AMOUNT}`))).toBe("This Lightning address is unavailable.");
    }
    expect(t.registryCalls.length).toBeLessThanOrEqual(1);
    expect(t.registryCalls.some((c) => c.path === "/ln-address/target")).toBe(false);
  });

  it("a name with the Lightning address off is refused from the cache", async () => {
    const t = makeEnv({ names: { pavel: { address: "ark1q", lnAddress: false } } });
    for (let i = 0; i < 20; i++) await get(t.env, `/api/lnurlp/pavel/cb?${AMOUNT}`);
    expect(t.registryCalls.filter((c) => c.path === "/ln-address/target")).toHaveLength(0);
  });

  it("a real callback still goes name -> target -> ledger precheck", async () => {
    const t = makeEnv({ names: { pavel: ENABLED } });
    const res = await get(t.env, `/api/lnurlp/pavel/cb?${AMOUNT}`);
    // the fake ledger answers "killed", which the handler reports as unavailable
    expect(await reason(res)).toBe("Temporarily unavailable.");
    expect(t.registryCalls.some((c) => c.path === "/ln-address/target")).toBe(true);
    expect(t.ledgerCalls.map((c) => c.path)).toEqual(["/precheck"]);
  });
});

// BOLT11 spec example, 2500 µBTC: a real invoice, so the handler reads its hash and amount.
const SPEC_INVOICE =
  "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";

describe("the payer's name in a callback (LUD-18)", () => {
  async function pay(payerdata?: string, asked = "*") {
    // Each its own edge cache, so both look the name up.
    (globalThis as { caches?: unknown }).caches = { default: makeCache() };
    resetNameSnapshotMemo();
    const t = makeEnv({ names: { pavel: ENABLED } });
    const ledger: { path: string; body: Record<string, unknown> }[] = [];
    const nodeCalls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      nodeCalls.push(`${new URL(url).pathname} ${String(init?.body)}`);
      return Response.json({ invoice: SPEC_INVOICE });
    });
    const env = {
      ...t.env,
      LN_PAYER_NAMES: asked,
      BARKD_URL: "https://node.example",
      BARKD_TOKEN: "t",
      CF_ACCESS_CLIENT_ID: "i",
      CF_ACCESS_CLIENT_SECRET: "s",
      LN_LEDGER: {
        idFromName: () => "global",
        get: () => ({
          fetch: async (url: string, init: RequestInit) => {
            ledger.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> });
            return Response.json({ ok: true, record: {} });
          },
        }),
      },
    };
    const q = payerdata === undefined ? "" : `&payerdata=${encodeURIComponent(payerdata)}`;
    try {
      const res = (await (await get(env, `/api/lnurlp/pavel/cb?amount=250000000${q}`)).json()) as { pr?: string };
      return { res, ledger, nodeCalls, registry: t.registryCalls.length };
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("goes into the ledger with the invoice, costs no other request and never reaches the node", async () => {
    const plain = await pay();
    const signed = await pay(JSON.stringify({ name: "Alice", identifier: "alice@example-wallet.com", email: "x@y.cz" }));
    expect(signed.res.pr).toBe(SPEC_INVOICE);
    expect(signed.ledger.map((c) => c.path)).toEqual(plain.ledger.map((c) => c.path));
    expect(signed.registry).toBe(plain.registry);
    expect(signed.nodeCalls).toEqual(plain.nodeCalls);
    expect(plain.ledger.find((c) => c.path === "/reserve")?.body.payer).toBeNull();
    expect(signed.ledger.find((c) => c.path === "/reserve")?.body.payer).toEqual({ name: "Alice", identifier: "alice@example-wallet.com" });
    expect(JSON.stringify(signed.ledger)).not.toContain("x@y.cz");
  });

  it("is asked for and kept only where it is switched on", async () => {
    const t = makeEnv({ names: { pavel: ENABLED } });
    const request = async (LN_PAYER_NAMES?: string) => (await get({ ...t.env, LN_PAYER_NAMES }, "/.well-known/lnurlp/pavel")).json() as Promise<object>;
    expect(await request("pavel")).toHaveProperty("payerData");
    expect(await request("petr")).not.toHaveProperty("payerData");
    expect(await request()).not.toHaveProperty("payerData");
    const off = await pay(JSON.stringify({ name: "Alice" }), "petr");
    expect(off.res.pr).toBe(SPEC_INVOICE);
    expect(off.ledger.find((c) => c.path === "/reserve")?.body.payer).toBeNull();
  });

  it("garbage there never stops a payment", async () => {
    for (const bad of ["{", "null", "x".repeat(5000), JSON.stringify({ name: { a: 1 } })]) {
      const { res, ledger } = await pay(bad);
      expect(res.pr).toBe(SPEC_INVOICE);
      expect(ledger.find((c) => c.path === "/reserve")?.body.payer).toBeNull();
    }
  });
});

describe("GET /.well-known/lnurlp/<name>", () => {
  it("200 requests for one name cost one Durable Object request", async () => {
    const t = makeEnv({ names: { pavel: ENABLED } });
    for (let i = 0; i < 200; i++) {
      const body = (await (await get(t.env, "/.well-known/lnurlp/pavel")).json()) as { tag?: string; callback?: string };
      expect(body.tag).toBe("payRequest");
      expect(body.callback).toBe("https://spendrr.app/api/lnurlp/pavel/cb");
    }
    expect(t.registryCalls).toHaveLength(1);
  });

  it("a flood of distinct names is capped at the miss budget", async () => {
    const t = makeEnv({ missBudget: 20 });
    for (let i = 0; i < 200; i++) await get(t.env, `/.well-known/lnurlp/name${i}x`);
    expect(t.registryCalls.length).toBeLessThanOrEqual(20);
  });

  it("a name without the Lightning address is not available", async () => {
    const t = makeEnv({ names: { pavel: { address: "ark1q", lnAddress: false } } });
    expect(await reason(await get(t.env, "/.well-known/lnurlp/pavel"))).toBe("This Lightning address is unavailable.");
  });

  it("a refused miss says too many requests", async () => {
    const t = makeEnv({ missBudget: 0 });
    expect(await reason(await get(t.env, "/.well-known/lnurlp/pavel"))).toBe("Too many requests.");
    expect(t.registryCalls).toHaveLength(0);
  });
});

describe("GET /api/lnurlp/verify/<hash>", () => {
  it("50 polls for a hash the ledger does not know cost one Durable Object request", async () => {
    const t = makeEnv();
    for (let i = 0; i < 50; i++) {
      expect(await reason(await get(t.env, `/api/lnurlp/verify/${HASH}`))).toBe("Invoice not found.");
    }
    expect(t.ledgerCalls).toHaveLength(1);
  });

  it("a failing ledger is not remembered as 'not found'", async () => {
    const t = makeEnv({ ledgerFailsFirst: true });
    await get(t.env, `/api/lnurlp/verify/${HASH}`); // the ledger throws
    await get(t.env, `/api/lnurlp/verify/${HASH}`); // asked again, answers
    expect(t.ledgerCalls).toHaveLength(2);
  });
});
