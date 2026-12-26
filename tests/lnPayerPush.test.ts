// The way of a payer's name through the push: the shard asks only for a browser that
// shows names, and sw.js words it, keeps it for the app and leaves the message out.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

let events: unknown[] = [];
let clockAheadMs = 0;
vi.mock("../worker/mailbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../worker/mailbox")>()),
  readMailbox: async (_s: string, _id: string, _a: string, cursor: bigint) => ({ events, nextCheckpoint: cursor + 1n, haveMore: false, clockAheadMs }),
}));
const pushed: Record<string, unknown>[] = [];
vi.mock("../worker/webPush", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../worker/webPush")>()),
  sendWebPush: async (_k: unknown, payload: Uint8Array) => {
    pushed.push(JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>);
    return { ok: true, status: 201, shouldDeleteSubscription: false };
  },
}));
const { MailboxWatcher } = await import("../worker/mailboxWatcher");

const id = (n: number) => String(n).padStart(2, "0").repeat(33);
const AT = 1_800_000_000_000;
const arkoor = (amountSat: number) => ({ kind: "arkoor", amountSat, coins: [`c${amountSat}:0`], at: AT });

function shard(records: Record<string, object>) {
  const asked: unknown[] = [];
  const data = new Map<string, unknown>([["ids", Object.keys(records)]]);
  for (const [mailbox, extra] of Object.entries(records)) {
    data.set(`record:${mailbox}`, {
      mailboxAuthorization: "aa",
      authExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      subscription: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } },
      checkpoint: "5",
      lastSeenAt: Math.floor(Date.now() / 1000),
      ...extra,
    });
  }
  const storage = {
    get: async (k: string) => data.get(k),
    put: async (k: string, v: unknown) => void data.set(k, v),
    delete: async (k: string) => data.delete(k),
    setAlarm: async () => {},
    getAlarm: async () => null,
    deleteAlarm: async () => {},
  };
  const env = {
    VAPID_PRIVATE_KEY: "k",
    LN_LEDGER: {
      idFromName: () => "global",
      get: () => ({
        fetch: async (_url: string, init: RequestInit) => {
          asked.push(JSON.parse(String(init.body)));
          return Response.json({ candidates: [{ hash: "h", pr: "ln", paidAt: AT + 200, comment: "díky", payer: { name: "Alice" } }], complete: true });
        },
      }),
    },
  };
  const watcher = new MailboxWatcher({ id: { toString: () => "s" }, storage } as never, env as never);
  const poke = (ids: string[]) => watcher.fetch(new Request("https://mailbox-watcher.internal/poke", { method: "POST", body: JSON.stringify({ ids }) }));
  return { watcher, poke, asked };
}

beforeEach(() => {
  pushed.length = 0;
  events = [arkoor(5000)];
  clockAheadMs = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the shard", () => {
  it("one ledger request for a payment, and the push carries the answer", async () => {
    const s = shard({ [id(1)]: { payers: true } });
    await s.poke([id(1)]);
    expect(s.asked).toEqual([{ mailboxId: id(1), amountSats: 5000, at: AT }]);
    const data = pushed[0].data as { sats: string; payer: string };
    expect(data.sats).toBe("5000");
    expect(JSON.parse(data.payer)).toEqual({ coins: ["c5000:0"], name: "Alice", comment: "díky" });
  });

  it("asks nothing for a browser that does not show names, for the sweep, or for the wallet's own invoice", async () => {
    const plain = shard({ [id(1)]: {} });
    await plain.poke([id(1)]);
    const swept = shard({ [id(1)]: { payers: true } });
    await swept.watcher.alarm();
    const own = shard({ [id(1)]: { payers: true } });
    events = [{ kind: "lightning", paymentHash: new Uint8Array(32), amountMsat: 5_000_000 }];
    await own.poke([id(1)]);
    expect([...plain.asked, ...swept.asked, ...own.asked]).toEqual([]);
    expect(pushed.map((p) => p.data)).toEqual([{ sats: "5000" }, { sats: "5000" }, { sats: "5000" }]);
  });

  it("a read or a poke with more than three payments goes out at once, without names", async () => {
    events = [1, 2, 3, 4].map((n) => arkoor(n * 1000));
    const one = shard({ [id(1)]: { payers: true } });
    await one.poke([id(1)]);
    expect(one.asked).toHaveLength(0);
    expect(pushed).toHaveLength(4);

    events = [arkoor(5000)];
    pushed.length = 0;
    const many = shard(Object.fromEntries([1, 2, 3, 4].map((n) => [id(n), { payers: true }])));
    await many.poke([1, 2, 3, 4].map(id));
    expect(many.asked).toHaveLength(0);
    expect(pushed).toHaveLength(4);
  });

  it("two payments of one amount in one read name nobody", async () => {
    events = [arkoor(5000), arkoor(5000), arkoor(7000)];
    const s = shard({ [id(1)]: { payers: true } });
    await s.poke([id(1)]);
    expect(s.asked).toEqual([{ mailboxId: id(1), amountSats: 7000, at: AT }]);
    expect(pushed.map((p) => "payer" in (p.data as object))).toEqual([false, false, true]);
  });

  it("an Ark server whose clock is off: no lookup, and never 'nobody signed'", async () => {
    for (const off of [-20_000, 20_000]) {
      clockAheadMs = off;
      pushed.length = 0;
      const s = shard({ [id(1)]: { payers: true } });
      await s.poke([id(1)]);
      expect(s.asked).toEqual([]);
      expect(pushed[0].data).toEqual({ sats: "5000" });
    }
  });

  it("next to one whose amount could not be read nobody is named: it may be the same", async () => {
    events = [arkoor(5000), { kind: "arkoor", amountSat: 0, coins: [], at: AT }];
    const s = shard({ [id(1)]: { payers: true } });
    await s.poke([id(1)]);
    expect(s.asked).toEqual([]);
    expect(pushed).toHaveLength(2);
  });

  it("a node that does not say when it was paid names nobody", async () => {
    const preimage = "11".repeat(32);
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
    const at = Date.now();
    events = [{ ...arkoor(5000), at }];
    for (const [time, named] of [[undefined, false], [{ completed_at: new Date(at + 300).toISOString() }, true]] as const) {
      pushed.length = 0;
      vi.stubGlobal("fetch", async () => Response.json([{ status: "successful", metadata: { payment_preimage: preimage }, time }]));
      const s = shard({ [id(1)]: { payers: true } });
      Object.assign((s.watcher as unknown as { env: object }).env, {
        BARKD_URL: "https://node.example",
        BARKD_TOKEN: "t",
        CF_ACCESS_CLIENT_ID: "i",
        CF_ACCESS_CLIENT_SECRET: "s",
        LN_LEDGER: {
          idFromName: () => "global",
          get: () => ({ fetch: async () => Response.json({ candidates: [{ hash, pr: "ln", paidAt: null, comment: null, payer: { name: "Alice" } }], complete: true }) }),
        },
      });
      await s.poke([id(1)]);
      expect("payer" in (pushed[0].data as object)).toBe(named);
    }
    vi.unstubAllGlobals();
  });

  it("a ledger that does not answer leaves the push as it was", async () => {
    const s = shard({ [id(1)]: { payers: true } });
    (s.watcher as unknown as { env: { LN_LEDGER: unknown } }).env.LN_LEDGER = {
      idFromName: () => "global",
      get: () => ({ fetch: async () => Promise.reject(new Error("overloaded")) }),
    };
    await s.poke([id(1)]);
    expect(pushed[0]).toMatchObject({ type: "payment", data: { sats: "5000" } });
  });
});

const COPY = { lang: "en-US", payment: "Payment received {sats} sats", paymentNoAmount: "Payment received", paymentFrom: "From: {from}" };

async function deliver(payloads: unknown[], copy: object | null, focused = false) {
  const stores: Record<string, Map<string, unknown>> = { "spendrr-expiry-copy": new Map(copy ? [["/__expiry-copy", copy]] : []) };
  const caches = {
    open: async (name: string) => {
      const store = (stores[name] ??= new Map());
      return {
        match: async (key: string) => (store.has(key) ? { json: async () => store.get(key) } : undefined),
        put: async (key: string, res: Response) => void store.set(key, await res.json()),
      };
    },
  };
  const shown: string[] = [];
  const handlers: Record<string, (e: unknown) => void> = {};
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
    clients: { matchAll: async () => (focused ? [{ visibilityState: "visible", focused: true, postMessage() {} }] : []) },
    registration: { getNotifications: async () => [], showNotification: async (_t: string, o: { body: string }) => void shown.push(o.body) },
    navigator: {},
    spendrrChatPush: {},
  };
  new Function("self", "caches", "importScripts", readFileSync("public/sw.js", "utf8"))(self, caches, () => {});
  const pending: Promise<unknown>[] = [];
  for (const p of payloads) handlers.push({ data: { json: () => p }, waitUntil: (w: Promise<unknown>) => pending.push(w) });
  await Promise.all(pending);
  return { shown, left: stores["spendrr-payers"]?.get("/__payers") as Record<string, unknown>[] | undefined };
}

const push = (payer?: unknown, sats = "5000") => ({
  title: "Spendrr",
  body: "Přijatá platba",
  type: "payment",
  data: { sats, ...(payer !== undefined ? { payer: typeof payer === "string" ? payer : JSON.stringify(payer) } : {}) },
});

describe("sw.js", () => {
  it("adds who paid on its own line, without their message", async () => {
    const { shown } = await deliver([push({ name: "Alice", identifier: "alice@example-wallet.com", comment: "click http://evil" })], COPY);
    expect(shown).toEqual(["Payment received 5,000 sats\nFrom: Alice (alice@example-wallet.com)"]);
    expect((await deliver([push({ identifier: "a@b.cz" })], COPY)).shown[0]).toContain("From: a@b.cz");
  });

  it("a name with replacement patterns is only text", async () => {
    expect((await deliver([push({ name: "$& $1 {from}" })], COPY)).shown[0]).toBe("Payment received 5,000 sats\nFrom: $& $1 {from}");
  });

  it("says nothing for an app that does not show names, for no name and for garbage", async () => {
    const { paymentFrom: _off, ...v1 } = COPY;
    expect((await deliver([push({ name: "Alice" })], v1)).shown).toEqual(["Payment received 5,000 sats"]);
    for (const payer of [undefined, {}, "{", "null", '"x"', { name: 7 }]) {
      expect((await deliver([push(payer)], COPY)).shown).toEqual(["Payment received 5,000 sats"]);
    }
  });

  it("leaves it for the app, also when the app is open and no notification shows", async () => {
    const { shown, left } = await deliver([push({ coins: ["ab:0"], name: "A", comment: "hi" }), push({ coins: ["cd:1"] }, "7")], COPY, true);
    expect(shown).toEqual([]);
    expect(left).toEqual([{ coins: ["ab:0"], name: "A", comment: "hi" }, { coins: ["cd:1"] }]);
    // Not known: nothing is left, so the app asks.
    expect((await deliver([push()], COPY)).left).toBeUndefined();
    expect((await deliver([push({ name: "No coin" })], COPY)).left).toBeUndefined();
  });

  it("keeps the last fifty", async () => {
    const { left } = await deliver(Array.from({ length: 60 }, (_, i) => push({ coins: [`${i + 1}:0`] }, String(i + 1))), COPY);
    expect(left).toHaveLength(50);
    expect(left!.at(-1)!.coins).toEqual(["60:0"]);
  });
});
