// Who paid the Lightning address (LUD-18): what is taken from the payer's wallet,
// which payment it is tied to, and what a push about that payment says.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asksPayer,
  buildPayRequest,
  MAX_PAYER_NAME_CHARS,
  MAX_PAYERDATA_CHARS,
  parsePayerData,
} from "../worker/lnurl";
import {
  LnLedgerCore,
  PAYER_EXPIRED_MS,
  PAYER_REACH_MS,
  PAYER_RETENTION_MS,
  PAYER_SCAN,
  PRUNE_RESTART_COOLDOWN_MS,
  SETTLED_PR_RETENTION_MS,
  type LedgerStorage,
  type PayerCandidate,
  type ReceiveRecord,
} from "../worker/lnLedger";
import { payName } from "../src/tip/path";
import { payerLookup, paymentPayer, payerPushData, type PayerDeps } from "../worker/lnPayer";

const json = (v: unknown) => JSON.stringify(v);

describe("payRequest", () => {
  it("asks for a name and an address, neither mandatory, and only where it is switched on", () => {
    expect(buildPayRequest("pavel", "https://spendrr.app", true).payerData).toEqual({
      name: { mandatory: false },
      identifier: { mandatory: false },
    });
    expect(buildPayRequest("pavel", "https://spendrr.app")).not.toHaveProperty("payerData");
  });

  it("the switch takes a list, everyone or nobody", () => {
    expect([undefined, "", "petr", "pavel,petr", " Pavel ", "*"].map((v) => asksPayer("pavel", v))).toEqual([false, false, false, true, true, true]);
    // The project's own name, by its alias.
    expect(asksPayer(payName("donate"), "donate")).toBe(true);
    expect(asksPayer("pavel", "donate")).toBe(false);
  });
});

describe("parsePayerData", () => {
  it("reads the two fields and drops what was not asked for", () => {
    expect(parsePayerData(json({ name: "Alice", identifier: "Alice@Example-Wallet.com", email: "a@b.cz", pubkey: "02ab", auth: { k1: "x" } }))).toEqual({
      name: "Alice",
      identifier: "alice@example-wallet.com",
    });
  });

  it("is null for nothing, for garbage and for an oversized value, and never throws", () => {
    for (const raw of [null, "", "{", "[]", "null", "7", '"x"', json({}), json({ name: 5, identifier: {} }), json({ name: "  " })]) {
      expect(parsePayerData(raw)).toBeNull();
    }
    expect(parsePayerData(json({ name: "x".repeat(MAX_PAYERDATA_CHARS) }))).toBeNull();
  });

  it("keeps a name to one short line without invisible or reordering characters", () => {
    expect(parsePayerData(json({ name: "Ann\n\nPaid\u0000 5\u2028000" }))?.name).toBe("Ann Paid 5 000");
    expect(parsePayerData(json({ name: "abc\u202Egnp.exe\u200B" }))?.name).toBe("abcgnp.exe");
    for (const blank of ["\u200B\u200D\u2060", "\u3164", "\u115F\u1160", "\uFFA0", "\u2800\u2800", "\u034F"]) {
      expect(parsePayerData(json({ name: blank }))).toBeNull();
    }
    expect(parsePayerData(json({ name: "An\u034Fna\u3164" }))?.name).toBe("Anna");
    const long = parsePayerData(json({ name: "\u{1F600}".repeat(100) }))!.name!;
    expect([...long]).toHaveLength(MAX_PAYER_NAME_CHARS);
    expect(long.endsWith("\u2026")).toBe(true);
    // No half of an emoji at the cut.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(long)).toBe(false);
    expect(parsePayerData(json({ name: `z${"\u0301".repeat(30)}` }))!.name!.length).toBeLessThanOrEqual(4);
    expect(parsePayerData(json({ name: "Žofie Černá 🚀" }))?.name).toBe("Žofie Černá 🚀");
  });

  it("does not pass for a name this app vouches for", () => {
    expect(parsePayerData(json({ name: "@pavel" }))?.name).toBe("pavel");
    expect(parsePayerData(json({ name: "Spendrr", identifier: "Support@Spendrr.app" }))).toEqual({ name: "Spendrr" });
    expect(parsePayerData(json({ name: "support@spendrr.app" }))).toBeNull();
    // On any of our hosts, and in letters that only look like an @.
    expect(parsePayerData(json({ identifier: "support@pay.spendrr.app" }))).toBeNull();
    expect(parsePayerData(json({ identifier: "me@notspendrr.app" }))).toEqual({ identifier: "me@notspendrr.app" });
    expect(parsePayerData(json({ name: "\uFF20pavel \uFE6Bspendrr" }))?.name).toBe("pavel spendrr");
    // An address in the name is taken as one.
    expect(parsePayerData(json({ name: "Petr@Blitz.app" }))).toEqual({ identifier: "petr@blitz.app" });
    expect(parsePayerData(json({ name: "a@b.cz", identifier: "c@d.cz" }))).toEqual({ identifier: "c@d.cz" });
  });

  it("takes only a plain ASCII address", () => {
    const id = (identifier: string) => parsePayerData(json({ identifier }))?.identifier;
    expect(id("a.b_c+d@pay.example.co.uk")).toBe("a.b_c+d@pay.example.co.uk");
    expect(id("me@xn--spendrr-abc.app")).toBe("me@xn--spendrr-abc.app");
    for (const bad of ["me", "me@localhost", "me@spendrr\u0430.app", "me@a.b/c", "me@x.com?y", "a b@x.com", "https://x.com", "@x.com", "me@-x.com", `${"a".repeat(99)}@x.com`]) {
      expect(id(bad)).toBeUndefined();
    }
  });
});

class MemoryStorage implements LedgerStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
  async list<T>(o: { prefix: string; limit?: number; startAfter?: string; reverse?: boolean }) {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(o.prefix) && (o.startAfter === undefined || k > o.startAfter)).sort();
    if (o.reverse) keys.reverse();
    return new Map(keys.slice(0, o.limit ?? keys.length).map((k) => [k, this.data.get(k) as T] as const));
  }
}

const MIN = 60_000;
const hash = (i: number) => i.toString(16).padStart(64, "0");
const ALICE = { name: "Alice", identifier: "alice@example-wallet.com" };

function ledger() {
  let t = 1_800_000_000_000;
  const storage = new MemoryStorage();
  const core = new LnLedgerCore(storage, () => t);
  let n = 0;
  const open = async (amountSats: number, payer: ReceiveRecord["payer"] | null = null, mailboxId = "mb") => {
    const h = hash(++n);
    const res = await core.reserve({ hash: h, name: `n${n}`, mailboxId, address: "ark1q", amountSats, comment: null, payer, pr: `lnbc-${h}`, source: `10.0.0.${n}` });
    expect(res.ok).toBe(true);
    return h;
  };
  return { core, storage, open, advance: (ms: number) => (t += ms), now: () => t };
}

describe("LnLedgerCore.invoicesFor", () => {
  it("gives the invoices of that amount and that mailbox a coin may have been paid with", async () => {
    const l = ledger();
    const mine = await l.open(5000, ALICE);
    await l.open(5001, { name: "Other amount" });
    await l.open(5000, { name: "Other wallet" }, "mb2");
    l.advance(MIN);
    const at = l.now();
    l.advance(MIN);
    await l.open(5000, { name: "Issued later" });
    expect(await l.core.invoicesFor("mb", 5000, at)).toEqual({
      candidates: [{ hash: mine, pr: `lnbc-${mine}`, paidAt: null, comment: null, payer: ALICE }],
      complete: true,
    });
  });

  it("one paid before this coin came is not its invoice, by the node's time and not the ledger's", async () => {
    const l = ledger();
    const h = await l.open(5000, ALICE);
    const paidAt = l.now() + 10_000;
    // The ledger notices four minutes later, when another coin has come already.
    l.advance(4 * MIN);
    await l.core.settle(h, "p", paidAt);
    const noticed = l.now();
    expect((await l.core.invoicesFor("mb", 5000, paidAt - 300)).candidates).toHaveLength(1);
    // Before the ledger knew, only the node's clock says it was another one: not "nobody" either.
    expect(await l.core.invoicesFor("mb", 5000, paidAt + 2 * MIN)).toEqual({ candidates: [], complete: false });
    expect(await l.core.invoicesFor("mb", 5000, noticed + 10_000)).toEqual({ candidates: [], complete: true });
  });

  it("when the ledger noticed never stands in for when it was paid", async () => {
    const l = ledger();
    const h = await l.open(5000, ALICE);
    // Paid minutes ago, noticed right when a plain payment of the amount comes.
    l.advance(4 * MIN);
    await l.core.settle(h, "p");
    expect(await l.core.invoicesFor("mb", 5000, l.now())).toEqual({ candidates: [], complete: false });
    expect(await l.core.invoicesFor("mb", 5000, l.now() + 10_000)).toEqual({ candidates: [], complete: true });
  });

  it("does not believe a time the invoice cannot have been paid at", async () => {
    const l = ledger();
    const h = await l.open(5000, ALICE);
    await l.core.settle(h, "p", l.now() - 60 * MIN);
    expect((await l.core.status(h))?.paidAt).toBeUndefined();
    const g = await l.open(5000, ALICE);
    await l.core.settle(g, "p", l.now() + 60 * MIN);
    expect((await l.core.status(g))?.paidAt).toBeUndefined();
  });

  it("an address paid hundreds of times keeps naming its payers", async () => {
    const l = ledger();
    for (let day = 0; day < PAYER_SCAN + 20; day++) {
      const h = await l.open(1000 + (day % 7), ALICE);
      const { candidates, complete } = await l.core.invoicesFor("mb", 1000 + (day % 7), l.now());
      expect([complete, candidates.length]).toEqual([true, 1]);
      await l.core.settle(h, "p", l.now());
      l.advance(24 * 60 * MIN);
    }
  });

  it("is not sure when the scan does not reach back far enough", async () => {
    const l = ledger();
    // Straight into storage: the open caps would stop this many at once.
    for (let i = 0; i < PAYER_SCAN; i++) l.storage.data.set(`w:mb:${String(l.now() - i).padStart(15, "0")}:${hash(9000 + i)}`, 77);
    expect((await l.core.invoicesFor("mb", 5000, l.now())).complete).toBe(false);
    expect((await l.core.invoicesFor("mb", 5000, l.now() + PAYER_REACH_MS + MIN)).complete).toBe(true);
  });

  it("reads only the records of that amount, and an index from before it said the amount", async () => {
    const l = ledger();
    for (let i = 0; i < 10; i++) await l.open(100 + i);
    const h = await l.open(5000, ALICE);
    const get = vi.spyOn(l.storage, "get");
    expect((await l.core.invoicesFor("mb", 5000, l.now())).candidates).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
    l.storage.data.set([...l.storage.data.keys()].find((k) => k.startsWith("w:") && k.endsWith(h))!, 1);
    expect((await l.core.invoicesFor("mb", 5000, l.now())).candidates).toHaveLength(1);
  });

  it("one that has just expired may still be the one, one long gone not", async () => {
    const e = ledger();
    await e.open(5000, ALICE);
    const expires = e.now() + 48 * 60 * MIN;
    expect((await e.core.invoicesFor("mb", 5000, expires + 2_000)).candidates).toHaveLength(1);
    expect((await e.core.invoicesFor("mb", 5000, expires + PAYER_EXPIRED_MS + 2_000)).candidates).toHaveLength(0);
  });

  it("the receipts carry the name and the coins, the ledger drops the name after a month and keeps the rest", async () => {
    const l = ledger();
    const h = await l.open(5000, ALICE);
    const g = await l.open(6000, ALICE);
    await l.core.settle(h, "p");
    await l.core.settle(g, "p");
    await l.core.keepCoins([{ hash: h, coins: ["aa:0"] }], [g, "no such"]);
    // Another device asked at the same time and knew less.
    await l.core.keepCoins([{ hash: h, coins: ["bb:0"] }], [h]);
    expect(await l.core.status(h)).not.toHaveProperty("coinsTried");
    l.advance(SETTLED_PR_RETENTION_MS + 1);
    await l.core.pruneRecords();
    expect(await l.core.status(h)).toMatchObject({ payer: ALICE, pr: "", coins: ["aa:0"] });
    expect(await l.core.status(g)).toMatchObject({ coinsTried: true });
    l.advance(PAYER_RETENTION_MS + PRUNE_RESTART_COOLDOWN_MS);
    await l.core.pruneRecords();
    const kept = await l.core.status(h);
    expect(kept).not.toHaveProperty("payer");
    expect(kept).toMatchObject({ amountSats: 5000, state: "settled", pr: "", coins: ["aa:0"] });
  });
});

const AT = 1_800_000_000_000;
const COIN = { sats: 5000, at: AT };
const cand = (n: number, paidAt: number | null, payer: PayerCandidate["payer"] = null, comment: string | null = null): PayerCandidate => ({
  hash: hash(n),
  pr: `ln${n}`,
  paidAt,
  comment,
  payer,
});

describe("paymentPayer", () => {
  // `finished`: when the node finishes an invoice, and from when on it says so.
  function run(candidates: PayerCandidate[] | null, o: { complete?: boolean; finished?: Record<number, { at: number; saidAfter?: number }> } = {}) {
    let t = 0;
    const paidAt = vi.fn(async (c: PayerCandidate) => {
      const f = o.finished?.[parseInt(c.hash, 16)];
      return f && t >= (f.saidAfter ?? 0) ? f.at : null;
    });
    const deps: PayerDeps = {
      invoices: async () => (candidates ? { candidates, complete: o.complete ?? true } : null),
      paidAt,
      wait: async (ms) => void (t += ms),
    };
    return { answer: paymentPayer("mb", COIN, deps), paidAt };
  }

  it("names the one finished right after the coin came, without asking the node when the ledger knows", async () => {
    const r = run([cand(1, AT + 400, ALICE, "díky")]);
    expect(await r.answer).toEqual({ payer: ALICE, comment: "díky" });
    expect(r.paidAt).not.toHaveBeenCalled();
  });

  it("asks the node again when the receive is not finished yet", async () => {
    const r = run([cand(1, null, ALICE)], { finished: { 1: { at: AT + 800, saidAfter: 1000 } } });
    expect(await r.answer).toEqual({ payer: ALICE, comment: null });
    expect(r.paidAt).toHaveBeenCalledTimes(2);
  });

  it("never names a payment by an invoice nobody paid, or paid at another time", async () => {
    expect(await run([cand(1, null, { name: "Mallory" })]).answer).toBeNull();
    expect(await run([cand(1, null, { name: "Mallory" }), cand(2, AT + 300)]).answer).toEqual({ payer: null, comment: null });
    expect(await run([cand(1, AT + 60_000, { name: "Later" })]).answer).toBeNull();
    // Another payment of the amount, two seconds apart either way.
    for (const other of [AT + 2_100, AT - 1_600]) expect(await run([cand(1, other, { name: "Eve" })]).answer).toBeNull();
    // Paid three minutes before, only the ledger did not know.
    expect(await run([cand(1, null, { name: "Before" })], { finished: { 1: { at: AT - 3 * MIN } } }).answer).toBeNull();
  });

  it("does not guess between two finished then", async () => {
    expect(await run([cand(1, AT + 100, ALICE), cand(2, AT + 900, { name: "Bob" })]).answer).toBeNull();
    expect(await run([cand(1, AT + 100, { name: "Eve" }), cand(2, null, { name: "Bob" })], { finished: { 2: { at: AT + 500 } } }).answer).toBeNull();
    expect(await run(null).answer).toBeNull();
  });

  it("nothing to tell costs no node request; a pile of open invoices neither", async () => {
    const none = run([cand(1, null), cand(2, null)]);
    expect(await none.answer).toEqual({ payer: null, comment: null });
    expect(await run([]).answer).toEqual({ payer: null, comment: null });
    // An unfinished scan may have missed the one that says something.
    expect(await run([], { complete: false }).answer).toBeNull();
    const pile = run([1, 2, 3, 4].map((n) => cand(n, null, ALICE)));
    expect(await pile.answer).toBeNull();
    expect(none.paidAt).not.toHaveBeenCalled();
    expect(pile.paidAt).not.toHaveBeenCalled();
  });

  it("a push says it as data with the coin, and tells 'nobody' from 'not known'", () => {
    expect(payerPushData(null, ["aa:0"])).toEqual({});
    expect(payerPushData({ payer: ALICE, comment: null }, [])).toEqual({});
    expect(JSON.parse(payerPushData({ payer: null, comment: null }, ["aa:0"]).payer!)).toEqual({ coins: ["aa:0"] });
    expect(JSON.parse(payerPushData({ payer: ALICE, comment: "díky" }, ["aa:0"]).payer!)).toEqual({ coins: ["aa:0"], ...ALICE, comment: "díky" });
  });

  it("the largest payload fits a web push", () => {
    const wide = "\u{1F600}".repeat(MAX_PAYER_NAME_CHARS);
    const coins = Array.from({ length: 30 }, (_, i) => `${"f".repeat(64)}:${i}`);
    const data = payerPushData({ payer: { name: wide, identifier: "a".repeat(100) }, comment: "\u{1F600}".repeat(70) }, coins);
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThan(2_500);
  });
});

describe("payerLookup: the pushes of one poke wait 4 s at most, whatever happens", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const hang = () => new Promise<never>(() => {});
  const deps = (o: Partial<PayerDeps>): PayerDeps => ({
    invoices: async () => ({ candidates: [cand(1, null, ALICE)], complete: true }),
    paidAt: async () => null,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...o,
  });
  async function threeInARow(o: Partial<PayerDeps>) {
    const lookup = payerLookup({} as never, deps(o));
    const startedAt = Date.now();
    const done: number[] = [];
    const all = (async () => {
      for (const sats of [1, 2, 3]) {
        expect(await lookup("mb", { sats, at: AT })).toBeNull();
        done.push(Date.now() - startedAt);
      }
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await all;
    return Math.max(...done);
  }

  it("a node that says no, one that hangs, a ledger that never answers", async () => {
    expect(await threeInARow({})).toBeLessThanOrEqual(4_000);
    expect(await threeInARow({ paidAt: hang })).toBeLessThanOrEqual(4_000);
    expect(await threeInARow({ invoices: hang })).toBeLessThanOrEqual(4_000);
  });

  it("asks the node nothing more once the pushes are out", async () => {
    let asked = 0;
    let atDeadline = -1;
    const lookup = payerLookup(
      {} as never,
      deps({ paidAt: async () => (asked++, null), wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms * 3)) }),
    );
    void lookup("mb", COIN).then(() => (atDeadline = asked));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(atDeadline).toBeGreaterThan(0);
    expect(asked).toBe(atDeadline);
  });

  it("a ledger that fails is 'not known', and three lookups are all there is", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const invoices = vi.fn(async () => Promise.reject(new Error("overloaded")));
    const lookup = payerLookup({} as never, deps({ invoices }));
    for (let i = 0; i < 5; i++) expect(await lookup("mb", COIN)).toBeNull();
    expect(invoices).toHaveBeenCalledTimes(3);
  });
});
