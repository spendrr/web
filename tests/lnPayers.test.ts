// Who paid, in the app: a name is found by the coin the payment brought and by nothing
// else, and the server is asked once for a payment, twice at most.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLnPayers,
  LN_ASK_RETRY_MS,
  LN_GIVE_UP_MS,
  LN_PAYER_KEPT_MS,
  LN_PAYERS_KEY,
  LN_PAYERS_MAX,
  LN_PUSH_CHECK_MS,
  LN_SETTLED_BY_MS,
  readPushedReceipts,
  syncLnPayers,
} from "../src/lib/names/lnPayers";
import { cachedLnComment, isLnAddressCandidate, LN_COMMENTS_KEY, lnMovementOf, matchLnComments, type LnMovement } from "../src/lib/names/lnComments";
import type { LnPayer, LnReceipt } from "../src/lib/names/names";
import type { Movement } from "@secondts/bark";

const T = 1_800_000_000_000;
const MIN = 60_000;
const H = 60 * MIN;
const A: LnPayer = { name: "Alice", identifier: "alice@a.com" };
const B: LnPayer = { name: "Bob" };
// Payment n brought coin "c<n>".
const mv = (id: number, atMs: number, sats = 5000): LnMovement => ({ id, sats, atMs, coins: [`c${id}`] });
const rc = (coin: number | null, payer: LnPayer | null = null, o: Partial<LnReceipt> = {}): LnReceipt => ({
  amountSats: 5000,
  at: T,
  settled: true,
  comment: null,
  payer,
  ...(coin !== null ? { coins: [`c${coin}`] } : {}),
  ...o,
});

beforeEach(() => {
  localStorage.clear();
  clearLnPayers();
});

const stored = () => JSON.parse(localStorage.getItem(LN_PAYERS_KEY) ?? "{}") as { by?: Record<string, LnPayer & { t: number }> };
const names = () => Object.fromEntries(Object.entries(stored().by ?? {}).map(([coin, v]) => [coin, v.name ?? v.identifier ?? 0]));

describe("syncLnPayers", () => {
  const sources = (pushed: LnReceipt[], server: LnReceipt[] | Error) => ({
    pushed: async () => pushed,
    server: vi.fn(async () => {
      if (server instanceof Error) throw server;
      return server;
    }),
  });
  const sync = (m: LnMovement[], s: ReturnType<typeof sources>, now: number) => syncLnPayers(m, s, localStorage, now);

  it("a payment the push told about costs no request, with or without a name", async () => {
    const s = sources([rc(1, A, { comment: "díky" }), rc(2)], []);
    expect(await sync([mv(1, T), mv(2, T)], s, T + 1_000)).toBeNull();
    expect(names()).toEqual({ c1: "Alice", c2: 0 });
    expect(cachedLnComment(1)).toBe("díky");
    expect(s.server).not.toHaveBeenCalled();
  });

  it("only the coin counts: not the amount, the time, the phone's clock or how long the app was closed", async () => {
    const all = [mv(1, T - 3 * H), mv(2, T + 9 * 24 * H), mv(3, T), mv(4, T + 2)];
    const s = sources([], [rc(2, A, { at: T + 5 * H }), rc(4, B, { at: T - 5 * H }), rc(99, { name: "Nobody here" })]);
    await sync(all, s, T + 10 * 24 * H);
    expect(names()).toEqual({ c1: 0, c2: "Alice", c3: 0, c4: "Bob" });
  });

  it("a wallet restored from its seed: names of payments it no longer lists touch nothing", async () => {
    const before = Array.from({ length: 30 }, (_, i) => rc(100 + i, A));
    await sync([mv(1, T)], sources([], before), T + 3 * MIN);
    expect(names()).toEqual({ c1: 0 });
  });

  it("a payment of several coins is known by any of them", async () => {
    const m = { ...mv(1, T), coins: ["x", "y"] };
    await sync([m], sources([{ ...rc(null, A), coins: ["y"] }], []), T + 1_000);
    expect(names()).toEqual({ x: "Alice" });
    expect(await sync([{ ...m, coins: ["y", "x"] }], sources([], []), T + H)).toBeNull();
  });

  it("waits until the server can know, then asks once and never again", async () => {
    const s = sources([], [rc(1, A, { comment: "hi" })]);
    const m = [mv(1, T), mv(2, T - H, 9000)];
    // Meanwhile only what the push may leave is looked at.
    expect(await sync([m[0]], s, T + 10_000)).toBe(LN_PUSH_CHECK_MS);
    expect(await sync([m[0]], s, T + LN_SETTLED_BY_MS - 2_000)).toBe(2_000);
    expect(s.server).not.toHaveBeenCalled();
    expect(await sync(m, s, T + LN_SETTLED_BY_MS)).toBeNull();
    expect(names()).toEqual({ c1: "Alice", c2: 0 });
    expect(cachedLnComment(1)).toBe("hi");
    expect(cachedLnComment(2)).toBeNull();
    for (let i = 0; i < 20; i++) expect(await sync([...m], s, T + H + i * H)).toBeNull();
    expect(s.server).toHaveBeenCalledTimes(1);
  });

  it("one answer settles a whole day of payments, and the young one gets its own moment", async () => {
    const day = Array.from({ length: 40 }, (_, i) => mv(i + 1, T + i * 30 * MIN));
    const now = T + 40 * 30 * MIN;
    const s = sources([], day.map((m) => rc(m.id, B)));
    expect(await sync([...day, mv(99, now - 1000)], s, now)).toBe(LN_PUSH_CHECK_MS);
    expect(s.server).toHaveBeenCalledTimes(1);
    expect(Object.keys(names())).toHaveLength(40);
  });

  it("a server that fails is left alone for ten minutes and nothing is remembered", async () => {
    const s = sources([], new Error("offline"));
    const now = T + H;
    expect(await sync([mv(1, T)], s, now)).toBe(LN_ASK_RETRY_MS);
    expect(await sync([mv(1, T)], s, now + MIN)).toBe(LN_ASK_RETRY_MS - MIN);
    expect(s.server).toHaveBeenCalledTimes(1);
    expect(names()).toEqual({});
    await sync([mv(1, T)], s, now + LN_ASK_RETRY_MS);
    expect(s.server).toHaveBeenCalledTimes(2);
  });

  it("a clock set back does not stretch the ten minutes", async () => {
    const s = sources([], new Error("offline"));
    await sync([mv(1, T)], s, T + 10 * H);
    await sync([mv(1, T)], s, T + H);
    expect(s.server).toHaveBeenCalledTimes(2);
  });

  it("one the server may still find out about gets one more ask, the last, whatever happens meanwhile", async () => {
    const m = [mv(1, T)];
    for (const maybe of [rc(null, A, { settled: false, at: T - 40 * MIN }), rc(null, A, { coinsPending: true })]) {
      localStorage.clear();
      const s = sources([], [maybe]);
      const again = await sync(m, s, T + 3 * MIN);
      expect(again).toBe(LN_GIVE_UP_MS - 3 * MIN);
      // The history changes ten times: no ask of its own for this one.
      for (let i = 1; i <= 10; i++) await sync([...m], s, T + 3 * MIN + i * MIN);
      expect(s.server).toHaveBeenCalledTimes(1);
      expect(await sync(m, s, T + 3 * MIN + again!)).toBeNull();
      expect(s.server).toHaveBeenCalledTimes(2);
      // Written off, or left for an answer somebody else's payment brings.
      expect(names()).toEqual(maybe.coinsPending ? {} : { c1: 0 });
      for (let i = 1; i <= 5; i++) await sync([...m], s, T + H + i * H);
      expect(s.server).toHaveBeenCalledTimes(2);
    }
  });

  it("a mailbox the server could not read takes no name away: the next answer brings it", async () => {
    const old = [1, 2, 3].map((n) => mv(n, T - n * 24 * H));
    const failed = sources([], old.map(() => rc(null, A, { coinsPending: true })));
    expect(await sync(old, failed, T)).toBeNull();
    for (let i = 1; i <= 10; i++) await sync([...old], failed, T + i * MIN);
    expect(failed.server).toHaveBeenCalledTimes(1);
    expect(names()).toEqual({});
    // Another payment makes the app ask, and all of them have their answer.
    const good = sources([], old.map((m) => rc(m.id, A)));
    await sync([...old, mv(9, T + H)], good, T + H + 3 * MIN);
    expect(names()).toEqual({ c1: "Alice", c2: "Alice", c3: "Alice", c9: 0 });
  });

  it("payments from before names were kept are never asked about, nor any without a coin", async () => {
    const s = sources([], []);
    expect(await sync([mv(1, T - LN_PAYER_KEPT_MS - 1), { ...mv(2, T - H), coins: [] }], s, T)).toBeNull();
    expect(s.server).not.toHaveBeenCalled();
  });

  it("keeps a bounded number and never asks again about those it let go", async () => {
    const many = Array.from({ length: LN_PAYERS_MAX + 20 }, (_, i) => mv(i + 1, T + i * MIN));
    const s = sources([], []);
    const now = T + 24 * H;
    expect(await sync(many, s, now)).toBeNull();
    expect(Object.keys(names())).toHaveLength(LN_PAYERS_MAX);
    // The newest stay.
    expect(names()).toHaveProperty(`c${LN_PAYERS_MAX + 20}`);
    for (let i = 1; i <= 30; i++) expect(await sync([...many], s, now + i * 2 * MIN)).toBeNull();
    expect(s.server).toHaveBeenCalledTimes(1);
  });

  it("a message already here is not lost to an answer without it, and a young one is not written off", async () => {
    localStorage.setItem(LN_COMMENTS_KEY, JSON.stringify({ 1: "hello" }));
    await sync([mv(1, T), mv(2, T + H, 9000)], sources([], []), T + H + 3 * MIN);
    expect(names()).toEqual({ c1: 0, c2: 0 });
    expect(cachedLnComment(1)).toBe("hello");
    expect(cachedLnComment(2)).toBeUndefined();
  });

  it("a wallet reset while an answer is on its way leaves nothing of the old one", async () => {
    const reset = () => {
      localStorage.clear();
      clearLnPayers();
    };
    const answer = [rc(1, A, { comment: "secret" })];
    await syncLnPayers([mv(1, T)], { pushed: async () => (reset(), answer), server: async () => answer }, localStorage, T + H);
    expect(localStorage.length).toBe(0);
    await syncLnPayers([mv(1, T)], { pushed: async () => [], server: async () => (reset(), answer) }, localStorage, T + H);
    expect(localStorage.length).toBe(0);
  });
});

describe("matchLnComments with coins", () => {
  it("a message whose coin is known goes to that payment, and to no other of the amount", () => {
    const m = [mv(1, T), mv(2, T + 1_000)];
    expect(matchLnComments(m, [rc(2, null, { comment: "for two" })])).toEqual(new Map([[2, "for two"]]));
    expect(matchLnComments(m, [rc(77, null, { comment: "not here" })])).toEqual(new Map());
    // Without a coin, by amount and time as before.
    expect(matchLnComments(m, [rc(2, null, { comment: "for two" }), rc(null, null, { comment: "near" })])).toEqual(new Map([[2, "for two"], [1, "near"]]));
  });
});

describe("readPushedReceipts", () => {
  it("reads what sw.js left and skips what has no coin", async () => {
    const withCache = (value: unknown) =>
      vi.stubGlobal("caches", { has: async () => true, open: async () => ({ match: async () => ({ json: async () => value }) }), delete: async () => true });
    withCache([{ coins: ["a:0"], name: "Alice", comment: "hi" }, { coins: ["b:1"] }, null, { coins: [] }, { name: "No coin" }, { coins: [7] }, 5]);
    expect((await readPushedReceipts()).map((r) => [r.coins, r.payer, r.comment])).toEqual([
      [["a:0"], { name: "Alice" }, "hi"],
      [["b:1"], null, null],
    ]);
    withCache({ not: "a list" });
    expect(await readPushedReceipts()).toEqual([]);
    vi.unstubAllGlobals();
  });
});

describe("isLnAddressCandidate", () => {
  const base = { effectiveBalanceSats: 100, subsystemName: "bark.arkoor", subsystemKind: "receive", metadataJson: "{}", createdAt: new Date(T).toISOString(), outputVtxoIds: ["x:0"] } as unknown as Movement;
  it("is an incoming Ark receive with no Lightning hash", () => {
    expect(isLnAddressCandidate(base)).toBe(true);
    expect(isLnAddressCandidate({ ...base, effectiveBalanceSats: -100 })).toBe(false);
    expect(isLnAddressCandidate({ ...base, paymentHash: "ab" })).toBe(false);
    expect(isLnAddressCandidate({ ...base, subsystemKind: "board" })).toBe(false);
    expect(isLnAddressCandidate({ ...base, subsystemName: "bark.exit" })).toBe(false);
    expect(lnMovementOf(base).coins).toEqual(["x:0"]);
  });
});
