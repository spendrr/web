// Who a payer of the Lightning address says they are (LUD-18): what is taken from their wallet, and which payment the
// app may show it with.
import { describe, expect, it } from "vitest";
import { payName } from "../src/tip/path";
import { asksPayer, buildPayRequest, MAX_PAYER_NAME_CHARS, MAX_PAYERDATA_CHARS, parsePayerData } from "../worker/lnurl";
import {
  cachedLnComment,
  clearLnComments,
  LN_ASKED_KEY,
  LN_PAYERS_KEY,
  loadLnComment,
  surePairs,
  syncLnComments,
  type LnMovement,
} from "../src/lib/names/lnComments";
import type { LnReceipt } from "../src/lib/names/names";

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
    expect([undefined, "", "petr,", "petr", "pavel,petr", " Pavel ", "*"].map((v) => asksPayer("pavel", v))).toEqual([false, false, false, false, true, true, true]);
    expect(["", "petr,"].map((v) => asksPayer("", v))).toEqual([false, false]);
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

const T = 1_800_000_000_000;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ALICE = { name: "Alice", identifier: "alice@example-wallet.com" };
const mv = (id: number, atMs: number, sats = 1000): LnMovement => ({ id, sats, atMs });
const rc = (at: number, o: Partial<LnReceipt> = {}): LnReceipt => ({ amountSats: 1000, at, settled: true, comment: null, payer: ALICE, ...o });
const ids = (ms: LnMovement[], rs: LnReceipt[]) => [...surePairs(ms, rs)].map(([id, r]) => [id, rs.indexOf(r)]).sort((a, b) => a[0] - b[0]);

describe("which payment a name may be shown with", () => {
  it("the one that came right after it was paid", () => {
    expect(ids([mv(1, T + 3 * S), mv(2, T + 3 * S, 500)], [rc(T)])).toEqual([[1, 0]]);
    expect(ids([mv(1, T - 20 * S)], [rc(T)])).toEqual([[1, 0]]);
  });

  it("the same amount every hour, the app open", () => {
    expect(ids([1, 2, 3].map((h) => mv(h, T + h * HOUR + 2 * S)), [1, 2, 3].map((h) => rc(T + h * HOUR)))).toEqual([[1, 0], [2, 1], [3, 2]]);
  });

  it("none when another payment of that amount could be it", () => {
    expect(ids([mv(1, T - 3 * MIN), mv(2, T + 3 * S)], [rc(T)])).toEqual([]);
    expect(ids([mv(1, T + 3 * S)], [rc(T), rc(T - 5 * MIN, { payer: undefined })])).toEqual([]);
    expect(ids([mv(1, T + 5 * DAY), mv(2, T + 5 * DAY)], [rc(T), rc(T + DAY)])).toEqual([]);
  });

  it("the only one that fits, however late a closed app took it", () => {
    expect(ids([mv(1, T + 5 * DAY)], [rc(T)])).toEqual([[1, 0]]);
    // The payment before it is spoken for and does not stand in the way.
    expect(ids([mv(1, T - DAY + 2 * S), mv(2, T + 5 * DAY)], [rc(T - DAY), rc(T)])).toEqual([[1, 0], [2, 1]]);
  });

  it("never by an invoice nobody paid, nor for a payment from before it", () => {
    expect(ids([mv(1, T + 3 * S)], [rc(T, { settled: false })])).toEqual([]);
    expect(ids([mv(1, T - 4 * MIN)], [rc(T)])).toEqual([]);
  });

  it("a closed app opened twice for a moment: the older payment may have come first", () => {
    const paid = [rc(T), rc(T + 2 * HOUR, { payer: { name: "Bob" } })];
    expect(ids([mv(1, T + 2 * HOUR + 5 * S)], paid)).toEqual([]);
    expect(ids([mv(1, T + 2 * HOUR + 5 * S), mv(2, T + 2 * HOUR + 15 * MIN)], paid)).toEqual([]);
  });

  // Random days: Lightning and plain Ark payments mixed, the app open now and then, a phone clock off by up to 20 s, every
  // payment taken once the app is open. One amount for all is the worst there is.
  it.each([
    [1, 0.1],
    [8, 0.65],
  ])("is never wrong in thousands of random days with %i different amounts", (amounts, least) => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let shown = 0;
    let wrong = 0;
    let all = 0;
    for (let run = 0; run < 3000; run++) {
      const off = (rnd() - 0.5) * 40 * S;
      const opens = Array.from({ length: 6 }, () => T + rnd() * 3 * DAY).sort((x, y) => x - y);
      const session = 10 * MIN + rnd() * 3 * HOUR;
      const paid = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => ({ at: T + rnd() * 3 * DAY, ln: rnd() < 0.7, sats: 1000 + Math.floor(rnd() * amounts), i })).sort((x, y) => x.at - y.at);
      const ms: LnMovement[] = [];
      const truth = new Map<number, number>();
      const rs: LnReceipt[] = [];
      for (const p of paid) {
        const at = p.at + rnd() * 5 * S;
        const open = opens.some((o) => at >= o && at <= o + session) ? at : opens.find((o) => o > at);
        if (p.ln) rs.push(rc(p.at, { amountSats: p.sats }));
        if (open === undefined) continue;
        ms.push(mv(p.i, open + off, p.sats));
        if (p.ln) {
          truth.set(p.i, rs.length - 1);
          all++;
        }
      }
      for (const [id, r] of ids(ms, rs)) {
        if (truth.get(id) === r) shown++;
        else wrong++;
      }
    }
    if (process.env.SHOW) console.log({ amounts, all, shown: shown / all, wrong });
    expect(wrong).toBe(0);
    expect(shown / all).toBeGreaterThan(least);
  });
});

function memory(): Storage {
  const m = new Map<string, string>();
  return { get length() { return m.size; }, clear: () => m.clear(), getItem: (k) => m.get(k) ?? null, key: (i) => [...m.keys()][i] ?? null, removeItem: (k) => void m.delete(k), setItem: (k, v) => void m.set(k, v) };
}
const KEY = "a1".repeat(32);

describe("keeping the name", () => {
  const stored = (s: Storage) => JSON.parse(s.getItem(LN_PAYERS_KEY) ?? "null") as unknown;

  it("comes with the message, in the same request", async () => {
    const s = memory();
    let asks = 0;
    const fetcher = async () => (asks++, [rc(T, { comment: "díky" })]);
    expect(await syncLnComments([mv(1, T + 3 * S)], fetcher, KEY, s, () => T + 10 * MIN)).toBeNull();
    expect(stored(s)).toEqual({ 1: ALICE });
    expect(cachedLnComment(1, s)).toBe("díky");
    expect(asks).toBe(1);
  });

  it("opened before the server knows it was paid: the message shows, the name waits for the payment", async () => {
    const s = memory();
    const m = mv(1, T + 3 * S);
    expect(await loadLnComment(m, [m], async () => [rc(T, { settled: false, comment: "díky" })], s, T + 5 * S)).toBe("díky");
    expect(stored(s)).toEqual({ 1: null });
    expect(await syncLnComments([m], async () => [rc(T + S, { comment: "díky" })], KEY, s, () => T + 8 * MIN)).toBeNull();
    expect(stored(s)).toEqual({ 1: ALICE });
  });

  it("paid a moment ago: not given to another payment of that amount, waits for its own", async () => {
    const s = memory();
    const ark = mv(1, T);
    const paid = async () => [rc(T + 30 * S)];
    await loadLnComment(ark, [ark], paid, s, T + 31 * S);
    expect(stored(s)).toEqual({ 1: null });
    expect(await syncLnComments([ark, mv(2, T + 35 * S)], paid, KEY, s, () => T + 8 * MIN)).toBeNull();
    expect(stored(s)).toBeNull();

    const alone = memory();
    const own = mv(3, T + 32 * S);
    await loadLnComment(own, [own], paid, alone, T + 40 * S);
    expect(stored(alone)).toEqual({ 3: null });
    await syncLnComments([own], paid, KEY, alone, () => T + 8 * MIN);
    expect(stored(alone)).toEqual({ 3: ALICE });
  });

  // The app opened for moments too, often just as a payment comes, and asking while it is open: what is kept then is
  // kept for good, whatever comes later.
  it("is never wrong when asked along the way", async () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let shown = 0;
    let wrong = 0;
    for (let run = 0; run < 1500; run++) {
      const s = memory();
      const paid = Array.from({ length: 2 + Math.floor(rnd() * 4) }, (_, i) => ({ id: i + 1, at: T + rnd() * 6 * HOUR, ln: rnd() < 0.6, sats: 1000 + Math.floor(rnd() * 2) }));
      const opens = Array.from({ length: 8 }, () => {
        const from = rnd() < 0.5 ? paid[Math.floor(rnd() * paid.length)].at + (rnd() - 0.3) * 20 * S : T + rnd() * 6 * HOUR;
        return { from, to: from + (rnd() < 0.5 ? rnd() * MIN : rnd() * HOUR) };
      }).sort((a, b) => a.from - b.from);
      const came = paid.flatMap((p) => {
        const at = p.at + rnd() * 40 * S;
        const open = opens.some((o) => at >= o.from && at <= o.to) ? at : opens.find((o) => o.from > at)?.from;
        return open === undefined ? [] : [{ ...mv(p.id, open, p.sats) }];
      });
      const asks = opens.flatMap((o) => [o.from + rnd() * (o.to - o.from), o.to]).sort((a, b) => a - b);
      for (const now of asks) {
        const seen = came.filter((m) => m.atMs <= now);
        const receipts = paid.filter((p) => p.ln && p.at <= now).map((p) => rc(p.at, { amountSats: p.sats, payer: { name: String(p.id) } }));
        await syncLnComments(seen, async (from) => receipts.filter((r) => r.at >= from), KEY, s, () => now);
      }
      for (const [id, p] of Object.entries((stored(s) ?? {}) as Record<string, { name: string } | null>)) {
        if (!p) continue;
        if (p.name === id) shown++;
        else wrong++;
      }
    }
    if (process.env.SHOW) console.log({ shown, wrong });
    expect(wrong).toBe(0);
    expect(shown).toBeGreaterThan(500);
  });

  it("what is not a payer in the storage is no name and nothing to ask about", async () => {
    for (const bad of [{ 1: { x: 1 } }, [{ x: 1 }, { x: 1 }], "x"]) {
      const s = memory();
      let asks = 0;
      const fetcher = async () => (asks++, []);
      await syncLnComments([mv(1, T)], fetcher, KEY, s, () => T + HOUR);
      s.setItem(LN_PAYERS_KEY, json(bad));
      await syncLnComments([mv(1, T)], fetcher, KEY, s, () => T + 2 * HOUR);
      expect(asks).toBe(1);
    }
  });

  it("an invoice nobody paid is let be", async () => {
    const s = memory();
    const m = mv(1, T + 3 * S);
    const unpaid = async () => [rc(T, { settled: false })];
    await loadLnComment(m, [m], unpaid, s, T + 5 * S);
    expect(await syncLnComments([m], unpaid, KEY, s, () => T + 20 * MIN)).toBeNull();
    expect(stored(s)).toBeNull();
  });

  it("goes with the wallet", async () => {
    const s = memory();
    await syncLnComments([mv(1, T + 3 * S)], async () => [rc(T)], KEY, s, () => T + 10 * MIN);
    clearLnComments(s);
    expect([s.getItem(LN_PAYERS_KEY), s.getItem(LN_ASKED_KEY)]).toEqual([null, null]);
  });
});
