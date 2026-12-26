// Which coin a Lightning payment arrived as: read from the mailbox bytes, tied to its
// invoice by server clocks.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { attachCoins, CLOCK_MS, COINS_GIVE_UP_MS, matchCoins, type Coin, type PaidInvoice } from "../worker/lnCoins";
import { checkpointMs, decodeMailboxMessage, hexToBytes, msCheckpoint, readVtxoId, type MailboxReceiveEvent } from "../worker/mailboxProto";
import type { ReceiveRecord } from "../worker/lnLedger";

const T = 1_800_000_000_000;
const MIN = 60_000;

describe("the id of a coin", () => {
  const vectors = JSON.parse(readFileSync("tests/fixtures/vtxo.vectors.json", "utf8")) as Record<string, string>;
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const reversed = (b: Uint8Array) => Buffer.from(b).reverse().toString("hex");

  it("is the last field, an outpoint written like the anchor's, whose transaction is known", () => {
    const vtxo = hexToBytes(vectors.board_vtxo);
    // Version, amount, expiry, server key, exit delta, then the anchor: the same encoding.
    const anchor = readVtxoId(Uint8Array.from([...vtxo.subarray(0, 10), ...vtxo.subarray(49, 85)]));
    expect(anchor).toBe(`${reversed(sha(sha(hexToBytes(vectors.anchor_tx))))}:0`);
    const id = readVtxoId(vtxo)!;
    expect(id).toMatch(/^[0-9a-f]{64}:\d$/);
    expect(id.slice(0, 64)).toBe(reversed(vtxo.subarray(vtxo.length - 36, vtxo.length - 4)));
    expect(new Set(["board_vtxo", "arkoor2_vtxo", "round1_vtxo"].map((k) => readVtxoId(hexToBytes(vectors[k])))).size).toBe(3);
  });

  it("is not read from a version nobody checked", () => {
    const vtxo = hexToBytes(vectors.board_vtxo);
    vtxo[0] = 9;
    expect(readVtxoId(vtxo)).toBeNull();
    expect(readVtxoId(new Uint8Array(20))).toBeNull();
  });

  it("comes with the message, and the checkpoint says when", () => {
    const vtxo = hexToBytes(vectors.board_vtxo);
    const varint = (n: bigint) => {
      const out: number[] = [];
      for (; n > 0x7fn; n >>= 7n) out.push(Number(n & 0x7fn) | 0x80);
      return [...out, Number(n)];
    };
    const field = (tag: number, bytes: number[]) => [tag, ...varint(BigInt(bytes.length)), ...bytes];
    const message = Uint8Array.from([...field(0x0a, field(0x0a, [...vtxo])), 0x10, ...varint(msCheckpoint(T) + 7n)]);
    expect(decodeMailboxMessage(message)).toEqual({
      checkpoint: msCheckpoint(T) + 7n,
      event: { kind: "arkoor", amountSat: 10_000, coins: [readVtxoId(vtxo)], at: T },
    });
    expect(checkpointMs(msCheckpoint(T))).toBe(T);
  });
});

const inv = (n: string, createdAt: number, knownPaidAt: number, finishedAt?: number, sats = 5000): PaidInvoice => ({ hash: n, sats, createdAt, knownPaidAt, finishedAt });
const coin = (id: string, at: number, sats = 5000): Coin => ({ ids: [id], sats, at });
const pairs = (i: PaidInvoice[], c: Coin[]) => Object.fromEntries([...(matchCoins(i, c) ?? [])].map(([h, x]) => [h, x.ids[0]]));

describe("matchCoins", () => {
  it("the only coin between issue and payment is it, however late that was noticed", () => {
    expect(pairs([inv("a", T, T + 30_000)], [coin("before", T - MIN), coin("x", T + 29_800), coin("after", T + MIN)])).toEqual({ a: "x" });
    expect(pairs([inv("a", T, T + 40 * MIN)], [coin("x", T + 20_000)])).toEqual({ a: "x" });
  });

  it("a coin that is surely another's is out of the way", () => {
    expect(pairs([inv("a", T, T + 10 * MIN), inv("b", T + 5 * MIN, T + 6 * MIN)], [coin("x", T + MIN), coin("y", T + 5.5 * MIN)])).toEqual({ b: "y", a: "x" });
  });

  it("with a plain payment of the amount in between, the node's time decides or nobody does", () => {
    const coins = [coin("plain", T + 2 * MIN), coin("x", T + 5 * MIN)];
    expect(pairs([inv("a", T, T + 6 * MIN, T + 5 * MIN + 400)], coins)).toEqual({ a: "x" });
    expect(pairs([inv("a", T, T + 6 * MIN)], coins)).toEqual({});
    expect(pairs([inv("a", T, T + 6 * MIN, T + 5 * MIN + 400)], [coin("plain", T + 5 * MIN - 2_000), coin("x", T + 5 * MIN)])).toEqual({});
    // A node whose clock is minutes off names no coin, instead of the wrong one.
    expect(pairs([inv("a", T, T + 6 * MIN, T - 20 * MIN)], coins)).toEqual({});
  });

  it("two invoices and one coin: neither has it, whichever comes first", () => {
    const a = inv("a", T, T + 5 * MIN);
    const b = inv("b", T + MIN, T + 5 * MIN);
    for (const order of [[a, b], [b, a]]) expect(pairs(order, [coin("x", T + 2 * MIN)])).toEqual({});
  });

  it("a coin that is missing takes away what was concluded around it, and nothing else", () => {
    const coins = [coin("x", T + 2 * MIN), coin("y", T + 60 * MIN), coin("z", T + 2 * MIN, 1000)];
    const invoices = [
      // Open at the same time as the one without a coin: x may be its coin.
      inv("beside", T, T + 5 * MIN),
      inv("coinless", T + 3 * MIN, T + 5 * MIN),
      inv("later", T + 59 * MIN, T + 61 * MIN),
      inv("other", T, T + 5 * MIN, undefined, 1000),
    ];
    expect(pairs(invoices, coins)).toEqual({ later: "y", other: "z" });
    // Known to have none from an earlier try: no reason to doubt the others again.
    expect(pairs(invoices.map((i) => (i.hash === "coinless" ? { ...i, givenUp: true } : i)), coins)).toEqual({ beside: "x", later: "y", other: "z" });
    // But one that could have x still contests it.
    expect(pairs([inv("a", T, T + 5 * MIN), { ...inv("b", T, T + 5 * MIN), givenUp: true }], [coin("x", T + 2 * MIN)])).toEqual({});
  });

  it("clocks that disagree about the certain ones make nothing certain", () => {
    const coins = [coin("one", T + MIN, 1000), coin("x", T + 2 * MIN), coin("plain", T + 5 * MIN)];
    const sure = inv("one", T, T + 2 * MIN, T + MIN, 1000);
    expect(pairs([sure, inv("a", T, T + 6 * MIN, T + 2 * MIN)], coins)).toEqual({ one: "one", a: "x" });
    // Three minutes off: it would point at the plain payment.
    expect(matchCoins([{ ...sure, finishedAt: T + 4 * MIN }, inv("a", T, T + 6 * MIN, T + 5 * MIN)], coins)).toBeNull();
  });

  it("hundreds of invoices of one amount, all open for hours, are quick", () => {
    const invoices = Array.from({ length: 200 }, (_, n) => inv(`${n}`, T, T + 30 * 60 * MIN, T + n * 9 * MIN + 300));
    const coins = Array.from({ length: 300 }, (_, n) => coin(`${n}`, T + n * 9 * MIN));
    const startedAt = performance.now();
    const found = matchCoins(invoices, coins)!;
    expect(performance.now() - startedAt).toBeLessThan(200);
    expect([...found].every(([h, c]) => c.ids[0] === h)).toBe(true);
    expect(found.size).toBe(200);
  });

  it("a coin of an unreadable amount may be any", () => {
    expect(pairs([inv("a", T, T + 5 * MIN)], [coin("x", T + MIN), coin("?", T + 2 * MIN, 0)])).toEqual({});
  });
});

// Random weeks of an address: colliding amounts, plain Ark payments, abandoned invoices,
// a node that says when or does not, a ledger that notices at once, on its sweep or
// after an outage, clocks that disagree by seconds.
describe("no invoice ever gets another payment's coin", () => {
  it("in random histories, and nearly every payment is found", () => {
    let right = 0;
    let paid = 0;
    for (let seed = 1; seed <= 400; seed++) {
      let x = seed;
      const rnd = () => ((x = (x * 48271) % 2147483647) - 1) / 2147483646;
      const nodeClock = (rnd() - 0.5) * 2_000;
      const arkClock = (rnd() - 0.5) * 2_000;
      const invoices: PaidInvoice[] = [];
      const coins: Coin[] = [];
      let at = T;
      for (let i = 0; i < 60; i++) {
        at += 8_000 + (rnd() < 0.3 ? rnd() * MIN : rnd() * 3 * 60 * MIN);
        const sats = [1000, 2000, 5000][Math.floor(rnd() * 3)];
        coins.push(coin(`c${i}`, at + arkClock, sats));
        if (rnd() < 0.35) continue; // a plain one
        const exact = rnd() < 0.8;
        const finished = at + 50 + rnd() * 1_500;
        const noticed = finished + (rnd() < 0.7 ? rnd() * 5_000 : rnd() < 0.8 ? rnd() * 75_000 : rnd() * 40 * MIN);
        const issued = at - 5_000 - (rnd() < 0.8 ? rnd() * 2 * MIN : rnd() * 10 * 60 * MIN);
        invoices.push(inv(`c${i}`, issued, noticed, exact ? finished + nodeClock : undefined, sats));
      }
      for (const [hash, c] of matchCoins(invoices, coins)!) {
        expect(c.ids[0], `seed ${seed}`).toBe(hash);
        right++;
      }
      paid += invoices.length;
    }
    expect(right / paid).toBeGreaterThan(0.9);
  });
});

describe("attachCoins", () => {
  const rec = (hash: string, o: Partial<ReceiveRecord> = {}): ReceiveRecord & { coinsPending?: true } => ({
    hash,
    name: "n",
    address: "ark1q",
    amountSats: 5000,
    comment: null,
    createdAt: T,
    state: "settled",
    settledAt: T + 30_000,
    paidAt: T + 20_000,
    pr: "",
    payer: { name: "Alice" },
    ...o,
  });
  const got = (id: string, at: number, amountSat = 5000): MailboxReceiveEvent => ({ kind: "arkoor", amountSat, coins: [id], at });
  const page = (events: MailboxReceiveEvent[], more?: number) => ({ events, nextCheckpoint: msCheckpoint(more ?? T + 60 * MIN), haveMore: more !== undefined });
  const NOW = T + 60 * MIN;

  it("does not touch the mailbox when no payment says anything, or all have their coin", async () => {
    const read = vi.fn(async () => page([]));
    const receipts = [rec("a", { payer: undefined }), rec("b", { coins: ["x"] }), rec("c", { coinsTried: true }), rec("d", { state: "pending" })];
    expect(await attachCoins(receipts, read, NOW)).toEqual({ found: [], tried: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it("reads from the oldest one without a coin and writes the coin on the receipt", async () => {
    const read = vi.fn(async (_from: bigint) => page([got("x:0", T + 19_000), got("other:0", T + 19_500, 7000)]));
    const receipts = [rec("a"), rec("old", { coins: ["y:0"], createdAt: T - 100 * MIN })];
    expect(await attachCoins(receipts, read, NOW)).toEqual({ found: [{ hash: "a", coins: ["x:0"] }], tried: [] });
    expect(receipts[0].coins).toEqual(["x:0"]);
    expect(read.mock.calls).toEqual([[msCheckpoint(T - CLOCK_MS)]]);
  });

  it("a coin put in the mailbox twice is one coin, by its first time", async () => {
    const receipts = [rec("a", { paidAt: undefined })];
    await attachCoins(receipts, async () => page([got("x:0", T + 19_000), got("x:0", T + 25_000)]), NOW);
    expect(receipts[0].coins).toEqual(["x:0"]);
  });

  it("a mailbox that does not answer, or is only half read, leaves it open", async () => {
    for (const read of [async () => null, async () => page([]), async () => page([got("z:0", T + 1_000)], T + 10_000)]) {
      const receipts = [rec("a")];
      expect(await attachCoins(receipts, read, NOW)).toEqual({ found: [], tried: [] });
      expect(receipts[0]).toMatchObject({ coinsPending: true });
      expect(receipts[0].coins).toBeUndefined();
    }
  });

  it("a refused later page is not the end of the mailbox", async () => {
    // The plain payment on the first page fits; her own coin would be on the second.
    const receipts = [rec("a", { settledAt: T + 3 * MIN, paidAt: undefined })];
    const first = page([got("plain:0", T + MIN)], T + MIN);
    const refused = { events: [], nextCheckpoint: msCheckpoint(T + MIN), haveMore: false };
    const read = vi.fn(async (from: bigint) => (from === msCheckpoint(T + MIN) ? refused : first));
    expect(await attachCoins(receipts, read, NOW)).toEqual({ found: [], tried: [] });
    expect(read).toHaveBeenCalledTimes(2);
    expect(receipts[0]).toMatchObject({ coinsPending: true });
    // Nothing more there, said honestly.
    const empty = { events: [], nextCheckpoint: 0n, haveMore: false };
    await attachCoins(receipts, async (from) => (from === msCheckpoint(T + MIN) ? empty : first), NOW);
    expect(receipts[0].coins).toEqual(["plain:0"]);
  });

  it("clocks that disagree write nothing off", async () => {
    const receipts = [rec("a", { paidAt: T + 25 * MIN, settledAt: T + 26 * MIN })];
    expect(await attachCoins(receipts, async () => page([got("x:0", T + 19_000)]), NOW)).toEqual({ found: [], tried: [] });
    expect(receipts[0]).toMatchObject({ coinsPending: true });
  });

  it("a mailbox that hangs holds the receipts back six seconds, not longer", async () => {
    vi.useFakeTimers();
    const receipts = [rec("a")];
    let done = false;
    const answer = attachCoins(receipts, () => new Promise(() => {}), NOW).then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(done).toBe(true);
    expect(await answer).toEqual({ found: [], tried: [] });
    vi.useRealTimers();
  });

  it("a server whose clock is off gives no times to compare", async () => {
    const receipts = [rec("a")];
    const off = (clockAheadMs: number) => async () => ({ ...page([got("x:0", T + 19_000)]), clockAheadMs });
    await attachCoins(receipts, off(30_000), NOW);
    expect(receipts[0]).toMatchObject({ coinsPending: true });
    await attachCoins(receipts, off(-1_500), NOW);
    expect(receipts[0].coins).toEqual(["x:0"]);
  });

  // A mailbox of one message a minute, 10 to a page.
  const DAY = 24 * 60 * MIN;
  const busy = (own: Record<number, string>, end: number) =>
    vi.fn(async (from: bigint) => {
      const first = Math.floor(checkpointMs(from) / MIN) + 1;
      const last = Math.min(first + 9, Math.floor(end / MIN));
      const events: MailboxReceiveEvent[] = [];
      for (let m = first; m <= last; m++) events.push(own[m * MIN] ? got(own[m * MIN], m * MIN) : got(`m${m}`, m * MIN, 1));
      return { events, nextCheckpoint: msCheckpoint(last * MIN), haveMore: last * MIN < end };
    });

  it("today's payments come first, however long the history before them", async () => {
    const now = T + 20 * DAY;
    const at = (d: number) => T + d * DAY;
    const receipts = [
      rec("old", { createdAt: at(1), settledAt: at(1) + 5 * MIN, paidAt: undefined }),
      rec("today", { createdAt: now - 30 * MIN, settledAt: now - 25 * MIN, paidAt: undefined }),
    ];
    const read = busy({ [at(1) + 2 * MIN]: "old:0", [now - 27 * MIN]: "today:0" }, now);
    await attachCoins(receipts, read, now);
    expect(read).toHaveBeenCalledTimes(5);
    expect(receipts.map((r) => r.coins)).toEqual([["old:0"], ["today:0"]]);
  });

  it("one open longer than a request can read is given up, and does not hold the others back", async () => {
    const now = T + 2 * DAY;
    const receipts = [
      // 50 messages reach nowhere near its end.
      rec("long", { createdAt: now - 20 * 60 * MIN, settledAt: now - 30 * MIN, paidAt: undefined }),
      rec("next", { createdAt: now - 25 * MIN, settledAt: now - 20 * MIN, paidAt: undefined }),
    ];
    const read = () => busy({ [now - 40 * MIN]: "long:0", [now - 22 * MIN]: "next:0" }, now);
    const first = await attachCoins(receipts, read(), now);
    expect(first).toEqual({ found: [], tried: ["long"] });
    expect(receipts[1].coinsPending).toBe(true);
    receipts[0].coinsTried = true;
    delete receipts[1].coinsPending;
    expect(await attachCoins(receipts, read(), now)).toEqual({ found: [{ hash: "next", coins: ["next:0"] }], tried: [] });
  });

  it("follows the pages, five at most", async () => {
    let n = 0;
    const read = vi.fn(async () => page([got(`p${n}:0`, T + 1_000 + n, 1)], T + 2_000 + n++));
    await attachCoins([rec("a")], read, NOW);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("one that stays unclear is written off, but not while it is fresh", async () => {
    const two = async () => page([got("x:0", T + 19_000), got("y:0", T + 21_000)]);
    const late = [rec("a")];
    expect(await attachCoins(late, two, NOW)).toEqual({ found: [], tried: ["a"] });
    expect(late[0].coinsPending).toBeUndefined();
    const fresh = [rec("a")];
    expect(await attachCoins(fresh, two, T + 30_000 + COINS_GIVE_UP_MS - 1)).toEqual({ found: [], tried: [] });
    expect(fresh[0].coinsPending).toBe(true);
  });
});
