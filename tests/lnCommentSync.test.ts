// The app fetching payers' messages by itself (lnComments.ts syncLnComments), and handing them to payments that were
// picked up long after they were made.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LN_AGAIN_MS,
  LN_COMMENTS_KEY,
  LN_COMMENTS_MAX,
  LN_NONE_MAX,
  LN_QUIET_MAX_MS,
  LN_QUIET_MIN_MS,
  LN_RETRY_MAX_MS,
  LN_RETRY_MS,
  cachedLnComment,
  clearLnComments,
  lnCandidates,
  loadLnComment,
  matchLnComments,
  quietFor,
  syncLnComments,
} from "../src/lib/names/lnComments";
import { ReceiptsUnavailable, type LnReceipt } from "../src/lib/names/names";

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

const KEY = "a1".repeat(32);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T = 1_800_000_000_000;
const mv = (id: number, sats: number, atMs: number) => ({ id, sats, atMs });
const rc = (sats: number, at: number, comment: string | null, settled = true): LnReceipt => ({ amountSats: sats, at, settled, comment });

describe("matchLnComments after the app was closed", () => {
  it("many payments of one amount picked up in one second get their messages in order", () => {
    const open = T + 20 * DAY;
    const ms = [0, 1, 2, 3, 4].map((i) => mv(i + 1, 1000, open + i * 200));
    const rs = [0, 1, 2, 3, 4].map((i) => rc(1000, T + i * 3 * DAY, `zpráva ${i}`));
    for (const receipts of [rs, [...rs].reverse()]) {
      expect([...matchLnComments(ms, receipts)].sort((a, b) => a[0] - b[0])).toEqual(ms.map((m, i) => [m.id, `zpráva ${i}`]));
    }
  });

  it("the same moment for all of them: the wallet's own order decides", () => {
    const ms = [7, 8, 9].map((id) => mv(id, 1000, T + DAY));
    const m = matchLnComments([...ms].reverse(), [rc(1000, T, "a"), rc(1000, T + MIN, null), rc(1000, T + 2 * MIN, "c")]);
    expect([m.get(7), m.get(8), m.get(9)]).toEqual(["a", null, "c"]);
  });

  it("an earlier payment keeps its receipt from a new one of the same amount", () => {
    const m = matchLnComments([mv(1, 1000, T + 5_000), mv(2, 1000, T + 30 * DAY)], [rc(1000, T, "stará")]);
    expect(m.get(1)).toBe("stará");
    expect(m.has(2)).toBe(false);
  });

  it("an Ark payment of the same amount just before does not take the message", () => {
    const m = matchLnComments([mv(1, 1000, T + 3 * MIN), mv(2, 1000, T + 6 * MIN)], [rc(1000, T + 4 * MIN, "díky")]);
    expect([...m]).toEqual([[2, "díky"]]);
    // A phone whose clock is behind still gets it, also when somebody sends the same amount days later.
    const late = matchLnComments([mv(1, 1000, T - 20_000), mv(2, 1000, T + 3 * DAY)], [rc(1000, T, "díky")]);
    expect([...late]).toEqual([[1, "díky"]]);
  });

  it("is fast enough for a busy receiver", () => {
    const ms = Array.from({ length: 2000 }, (_, i) => mv(i, 1000, T + i * MIN));
    const rs = Array.from({ length: 400 }, (_, i) => rc(1000, T + i * 5 * MIN - 1000, String(i)));
    const started = performance.now();
    const m = matchLnComments(ms, rs);
    expect(performance.now() - started).toBeLessThan(500);
    expect(m.size).toBe(400);
    expect(m.get(5)).toBe("1");
  });
});

describe("syncLnComments", () => {
  let storage: Storage;
  let now: number;
  const clock = () => now;
  const sync = (ms: ReturnType<typeof mv>[], fetcher: (from: number) => Promise<LnReceipt[]>) => syncLnComments(ms, fetcher, KEY, storage, clock);
  // A device that has already given the server its key.
  const settled = () => sync([], async () => []);
  beforeEach(() => {
    storage = memStorage();
    now = T;
  });

  it("gives the server the key once, and asks for everything then", async () => {
    const fetcher = vi.fn().mockResolvedValue([]);
    expect(await sync([], fetcher)).toBeNull();
    expect(await sync([], fetcher)).toBeNull();
    expect(fetcher.mock.calls).toEqual([[0]]);
    // another wallet on this device: another key
    await syncLnComments([], fetcher, "b2".repeat(32), storage, clock);
    expect(fetcher.mock.calls).toEqual([[0], [0]]);
  });

  it("the first ask comes before the wallet has caught up: the message of an older payment is still found", async () => {
    const paid = [rc(1000, T - 5 * DAY, "díky"), rc(2000, T - 3 * DAY, null)];
    const fetcher = vi.fn(async (from: number) => paid.filter((r) => r.at >= from));
    await sync([], fetcher);
    now += 10_000;
    expect(await sync([mv(1, 1000, now), mv(2, 2000, now)], fetcher)).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("díky");
    // All of them found: the next ask is short again.
    now += DAY;
    await sync([mv(1, 1000, now), mv(2, 2000, now), mv(3, 7, now)], fetcher);
    expect(fetcher.mock.calls.at(-1)![0]).toBe(T + 10_000 - DAY);
  });

  it("one request per payment, none for an app that is only opened", async () => {
    await settled();
    const fetcher = vi.fn().mockResolvedValue([rc(1000, T + MIN, "díky")]);
    const ms = [mv(1, 1000, T + MIN + 3_000)];
    now = T + 2 * MIN;
    expect(await sync(ms, fetcher)).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("díky");
    for (let i = 0; i < 20; i++) {
      now += 60 * MIN;
      expect(await sync(ms, fetcher)).toBeNull();
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("several payments that came together cost one request, each gets its own message", async () => {
    await settled();
    now = T + 40 * DAY;
    const fetcher = vi.fn().mockResolvedValue([rc(500, T + 2 * DAY, "první"), rc(700, T + 9 * DAY, null), rc(500, T + 30 * DAY, "druhá"), rc(900, T + 31 * DAY, "třetí")]);
    const ms = [mv(1, 500, now - 900), mv(2, 700, now - 800), mv(3, 500, now - 700), mv(4, 900, now - 600), mv(5, 21, now - 500)];
    expect(await sync(ms, fetcher)).toBeNull();
    expect(ms.map((m) => cachedLnComment(m.id, storage))).toEqual(["první", null, "druhá", "třetí", null]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // only what was paid since the last answer, with a day to spare
    expect(fetcher).toHaveBeenCalledWith(T - DAY);
  });

  it("asks again soon only while an open invoice of the amount may be the payment", async () => {
    await settled();
    now = T + 30 * MIN;
    const open = rc(1000, T, "pozdě", false);
    const fetcher = vi.fn().mockResolvedValueOnce([open]).mockResolvedValueOnce([{ ...open, at: now - 1000, settled: true }]);
    const ms = [mv(1, 1000, now)];
    expect(await sync(ms, fetcher)).toBe(LN_AGAIN_MS);
    now += LN_AGAIN_MS;
    expect(await sync(ms, fetcher)).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("pozdě");
  });

  it("an open invoice nobody pays does not keep it asking", async () => {
    await settled();
    now = T + 30 * MIN;
    const fetcher = vi.fn().mockResolvedValue([rc(1000, T, "nezaplaceno", false)]);
    const ms = [mv(1, 1000, now)];
    for (let next: number | null = 0; next !== null; now += next ?? 0) next = await sync(ms, fetcher);
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(6);
    expect(cachedLnComment(1, storage)).toBeNull();
  });

  it("a server that does not answer is asked less and less often, and the message comes when it is back", async () => {
    await settled();
    const ms = [mv(1, 1000, T + MIN)];
    let up = false;
    const fetcher = vi.fn(async () => {
      if (!up) throw new ReceiptsUnavailable("502");
      return [rc(1000, T, "díky")];
    });
    now = T + 2 * MIN;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const wait = (await sync(ms, fetcher))!;
      waits.push(wait);
      expect(cachedLnComment(1, storage)).toBeUndefined();
      // reopening the app in between asks nothing
      now += 1000;
      expect(await sync(ms, fetcher)).toBe(wait - 1000);
      now += wait - 1000;
    }
    expect(waits).toEqual([1, 3, 9, 27, 60, 60].map((m) => m * LN_RETRY_MS));
    expect(waits.at(-1)).toBe(LN_RETRY_MAX_MS);
    expect(fetcher).toHaveBeenCalledTimes(6);
    up = true;
    expect(await sync(ms, fetcher)).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("díky");
  });

  it("details opened during the outage do not put the next background ask off", async () => {
    await settled();
    const ms = [mv(1, 1000, T + MIN)];
    const down = async () => Promise.reject(new ReceiptsUnavailable("503"));
    now = T + 2 * MIN;
    expect(await sync(ms, down)).toBe(LN_RETRY_MS);
    for (let i = 0; i < 5; i++) await expect(loadLnComment(ms[0], ms, down, storage, now)).rejects.toThrow("503");
    now += LN_RETRY_MS;
    expect(await sync(ms, async () => [rc(1000, T, "díky")])).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("díky");
  });

  it("a failure of the wallet's own (locked) is not held against the server", async () => {
    await settled();
    const ms = [mv(1, 1000, T + MIN)];
    now = T + 2 * MIN;
    await expect(sync(ms, async () => Promise.reject(new Error("locked")))).rejects.toThrow("locked");
    expect(await sync(ms, async () => [rc(1000, T, "díky")])).toBeNull();
    expect(cachedLnComment(1, storage)).toBe("díky");
  });

  it("an answer that comes after the wallet was reset is dropped", async () => {
    let answer!: (r: LnReceipt[]) => void;
    const pending = sync([mv(1, 1000, T + MIN)], () => new Promise((r) => (answer = r)));
    clearLnComments(storage);
    answer([rc(1000, T, "cizí")]);
    await pending;
    expect(storage.length).toBe(0);
  });

  it("a history longer than what is kept is asked about once, and never pushes a message out", async () => {
    const plain = Array.from({ length: LN_NONE_MAX + LN_COMMENTS_MAX }, (_, i) => mv(i + 2, 7, T + i));
    const all = [mv(1, 1000, T + MIN), ...plain];
    const fetcher = vi.fn().mockResolvedValue([rc(1000, T, "díky")]);
    now = T + DAY;
    for (let i = 0; i < 3; i++) expect(await sync(all, fetcher)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cachedLnComment(1, storage)).toBe("díky");
    for (const m of [plain[0], plain[LN_NONE_MAX], plain[plain.length - 1]]) expect(cachedLnComment(m.id, storage)).toBeNull();
    expect(Object.keys(JSON.parse(storage.getItem(LN_COMMENTS_KEY)!)).length).toBeLessThanOrEqual(LN_NONE_MAX + 2);
  });

  it("two asks for the same payment at once are one request", async () => {
    let answer!: (r: LnReceipt[]) => void;
    const fetcher = vi.fn(() => new Promise<LnReceipt[]>((r) => (answer = r)));
    const m = mv(1, 1000, T + MIN);
    const both = [loadLnComment(m, [m], fetcher, storage, T + DAY), loadLnComment(m, [m], fetcher, storage, T + DAY)];
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    answer([rc(1000, T, "díky")]);
    expect(await Promise.all(both)).toEqual(["díky", "díky"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("keeping the ask away from the payment", () => {
  beforeEach(() => clearLnComments(memStorage()));

  it("waits a random time, the same one however often it is looked at", () => {
    const waits = Array.from({ length: 200 }, (_, id) => quietFor([mv(id, 1000, T)], T));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(LN_QUIET_MIN_MS);
    expect(Math.max(...waits)).toBeLessThanOrEqual(LN_QUIET_MAX_MS);
    expect(new Set(waits).size).toBeGreaterThan(150);
    expect(quietFor([mv(0, 1000, T)], T + MIN)).toBe(waits[0] - MIN);
  });

  it("a new payment neither hurries nor puts off the ask for an older one", () => {
    const first = quietFor([mv(1, 1000, T)], T);
    const later = T + first - 1000;
    expect(quietFor([mv(1, 1000, T), mv(2, 1000, later)], later)).toBe(1000);
  });

  it("does not wait with a payment from an earlier session, nor for a clock that jumped", () => {
    expect(quietFor([mv(1, 1000, T - DAY)], T)).toBe(0);
    expect(quietFor([], T)).toBe(0);
    expect(quietFor([mv(2, 1000, T + 400 * DAY)], T)).toBeLessThanOrEqual(LN_QUIET_MAX_MS);
  });

  it("leaves out a payment whose payer is known by @name", () => {
    const m = (id: number) =>
      ({ id, effectiveBalanceSats: 1000, subsystemName: "bark.arkoor", subsystemKind: "receive", outputVtxoIds: [`c${id}:0`], createdAt: new Date(T).toISOString(), metadataJson: "{}", inputVtxoIds: [] }) as never;
    expect(lnCandidates([m(1), m(2)], { "c1:0": { name: "alice", address: "a", chatPubkey: "b" } }).map((x) => x.id)).toEqual([2]);
  });
});
