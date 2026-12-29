// What the Lightning address ledger keeps of a payment since receipts are sealed (worker/lnLedger.ts): what can be read
// in it at every stage, and when it goes.
import { beforeAll, describe, expect, it } from "vitest";
import { receiptPublicKey } from "../src/lib/names/receiptKey";
import { openReceipt, type SealedReceipt } from "../src/lib/names/receiptSeal";
import { MAX_COMMENT_CHARS, parseCallbackComment, parsePayerData } from "../worker/lnurl";
import { ANSWER_MS, LnLedger, LnLedgerCore, PRUNE_RESTART_COOLDOWN_MS, RECEIPT_DAYS, type LedgerStorage } from "../worker/lnLedger";

class MemoryStorage implements LedgerStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async list<T>(o: { prefix: string; limit?: number; startAfter?: string; reverse?: boolean }): Promise<Map<string, T>> {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(o.prefix) && (o.startAfter === undefined || k > o.startAfter)).sort();
    if (o.reverse) keys.reverse();
    return new Map(keys.slice(0, o.limit ?? keys.length).map((k) => [k, this.data.get(k) as T]));
  }
}

const DAY = 24 * 60 * 60 * 1000;
const T = 20_800 * DAY + 5 * 60 * 60 * 1000;
const MB = "02" + "ab".repeat(32);
const COMMENT = "díky za oběd";
const secret = new Uint8Array(32).fill(7);
let key: string;
beforeAll(() => {
  key = receiptPublicKey(secret);
});

function setup() {
  let t = T;
  const storage = new MemoryStorage();
  return { storage, core: new LnLedgerCore(storage, () => t), advance: (ms: number) => void (t += ms), now: () => t };
}
type Setup = ReturnType<typeof setup>;

const hashOf = (i: number) => i.toString(16).padStart(64, "0");
const invoice = (i: number, over: Record<string, unknown> = {}) => ({
  hash: hashOf(i),
  name: "pavel",
  mailboxId: MB,
  amountSats: 4321,
  comment: COMMENT,
  pr: `lnbc-invoice-${i}`,
  source: `10.0.0.${i}`,
  ...over,
});
const everything = (s: Setup) => JSON.stringify([...s.storage.data]);
const keys = (s: Setup, prefix: string) => [...s.storage.data.keys()].filter((k) => k.startsWith(prefix));

async function open(r: unknown) {
  const { note, paid } = r as SealedReceipt;
  return { note: await openReceipt(secret, MB, "note", note), paid: paid === undefined ? undefined : await openReceipt(secret, MB, "paid", paid) };
}

// The cron over some days, often enough to walk everything.
async function tickFor(s: Setup, ms: number) {
  for (let left = ms; left > 0; left -= 6 * 60 * 60 * 1000) {
    s.advance(Math.min(left, 6 * 60 * 60 * 1000));
    await s.core.pruneRecords();
    await s.core.pruneSlots();
  }
}

describe("an owner whose key is known", () => {
  it("the message is never stored readable, from the invoice on", async () => {
    const s = setup();
    expect(await s.core.setReceiptKey(MB, key)).toBe(true);
    await s.core.reserve(invoice(1));
    expect(everything(s)).not.toContain(COMMENT);
    expect(everything(s)).not.toContain("4321");
    const [open1] = await s.core.receiptsForMailbox(MB);
    expect(open1.state).toBe("pending");
    expect(await open(open1)).toEqual({ note: { sats: 4321, at: T, comment: COMMENT }, paid: undefined });

    s.advance(60_000);
    await s.core.settle(hashOf(1), "p".repeat(64));
    expect(everything(s)).not.toContain(COMMENT);
    const [receipt] = await s.core.receiptsForMailbox(MB);
    expect(receipt.state).toBe("settled");
    expect(await open(receipt)).toEqual({ note: { sats: 4321, at: T, comment: COMMENT }, paid: { at: T + 60_000 } });
  });

  it("who paid is only ever in the envelope, whose size does not tell", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    const payer = { name: "Alice", identifier: "alice@example-wallet.com" };
    await s.core.reserve(invoice(1, { payer }));
    await s.core.reserve(invoice(2));
    expect(everything(s)).not.toMatch(/alice/i);
    const [a, b] = await s.core.receiptsForMailbox(MB);
    expect((a as { note: string }).note.length).toBe((b as { note: string }).note.length);
    const notes = await Promise.all([a, b].map(async (r) => (await open(r)).note as { payer?: unknown }));
    expect(notes.map((n) => n.payer).filter(Boolean)).toEqual([payer]);
  });

  it("the longest message and payer still fit the fixed size", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    const payer = parsePayerData(JSON.stringify({ name: "\u{1F600}".repeat(30), identifier: `${"a".repeat(64)}@${"b".repeat(31)}.com` }));
    expect(payer?.identifier).toHaveLength(100);
    const texts = ["\u0001", "\n", '"', "\u5b57"].map((c) => parseCallbackComment(c.repeat(MAX_COMMENT_CHARS)));
    await s.core.reserve(invoice(1, { comment: null }));
    let i = 2;
    for (const c of texts) if (c.ok) await s.core.reserve(invoice(i++, { payer, comment: c.comment }));
    const sizes = (await s.core.receiptsForMailbox(MB)).map((r) => (r as { note: string }).note.length);
    expect(sizes).toHaveLength(5);
    expect(new Set(sizes).size).toBe(1);
  });

  it("without the owner's key a payer's name is not kept at all", async () => {
    const s = setup();
    await s.core.reserve(invoice(1, { payer: { name: "Alice" } }));
    expect(everything(s)).toContain(COMMENT);
    expect(everything(s)).not.toContain("Alice");
  });

  it("a paid invoice still answers its payer, and leads to nobody's mailbox", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    const { record, check } = await s.core.claimVerifyCheck(hashOf(1), 0);
    expect(record).toMatchObject({ state: "settled", preimage: "p".repeat(64), pr: "lnbc-invoice-1" });
    expect(check).toBe(false);
    expect(JSON.stringify(s.storage.data.get(`r:${hashOf(1)}`))).not.toMatch(new RegExp(`${MB}|pavel`));
    // and nothing leads from the owner's receipts to the invoice
    expect([...keys(s, "e:"), ...keys(s, "d:")].join()).not.toContain(hashOf(1).slice(-8));
    expect(keys(s, "w:")).toEqual([]);
  });

  it("a day after the payment only the envelope is left, three months later nothing", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    await tickFor(s, ANSWER_MS + PRUNE_RESTART_COOLDOWN_MS);
    expect(await s.core.status(hashOf(1))).toBeNull();
    expect(everything(s)).not.toMatch(/lnbc|pavel/);
    expect(keys(s, "e:")).toHaveLength(1);

    s.advance((RECEIPT_DAYS - 2) * DAY - PRUNE_RESTART_COOLDOWN_MS);
    await s.core.pruneRecords();
    // 89 days in
    expect(await s.core.receiptsForMailbox(MB)).toHaveLength(1);
    await tickFor(s, DAY);
    expect(await s.core.receiptsForMailbox(MB)).toHaveLength(1);
    await tickFor(s, DAY);
    expect(await s.core.receiptsForMailbox(MB)).toEqual([]);
    expect([...keys(s, "e:"), ...keys(s, "d:"), ...keys(s, "r:")]).toEqual([]);
  });

  it("an unpaid invoice is gone a day after it ran out, its message with it", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    const reserved = await s.core.reserve(invoice(1));
    const expiresAt = reserved.ok ? reserved.record.expiresAt! : 0;
    s.advance(expiresAt - T + 1);
    await s.core.expire(hashOf(1));
    await tickFor(s, ANSWER_MS - 60 * 60 * 1000);
    expect(await s.core.status(hashOf(1))).not.toBeNull();
    await tickFor(s, 2 * 60 * 60 * 1000);
    expect([...keys(s, "r:"), ...keys(s, "w:"), ...keys(s, "e:"), ...keys(s, "p:")]).toEqual([]);
  });

  it("a payment that lands on an expired invoice still reaches its owner", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    await s.core.expire(hashOf(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    expect((await open((await s.core.receiptsForMailbox(MB))[0])).note).toMatchObject({ comment: COMMENT });
  });

  it("two settles at once (the cron and a poll) file one receipt", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    // Storage as slow as it gets: every call lets the others run.
    for (const op of ["get", "put", "delete"] as const) {
      const real = s.storage[op].bind(s.storage) as (...args: unknown[]) => Promise<unknown>;
      (s.storage as unknown as Record<string, unknown>)[op] = async (...args: unknown[]) => {
        await new Promise((r) => setTimeout(r, Math.random() * 3));
        return real(...args);
      };
    }
    const all = await Promise.all([1, 2, 3, 4].map(() => s.core.settle(hashOf(1), "p".repeat(64))));
    expect(all.map((r) => r?.state)).toEqual(["settled", "settled", "settled", "settled"]);
    expect(keys(s, "e:")).toHaveLength(1);
    expect(keys(s, "d:")).toHaveLength(1);
  });

  it("`from` leaves out what was paid before that day", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    for (const i of [1, 2, 3]) {
      await s.core.reserve(invoice(i, { comment: `č. ${i}` }));
      await s.core.settle(hashOf(i), "p".repeat(64));
      s.advance(10 * DAY);
    }
    const comments = async (from?: number) => {
      const opened = await Promise.all((await s.core.receiptsForMailbox(MB, 200, from)).map(open));
      return opened.map((o) => (o.note as { comment: string }).comment);
    };
    expect(await comments()).toEqual(["č. 3", "č. 2", "č. 1"]);
    expect(await comments(T + 10 * DAY)).toEqual(["č. 3", "č. 2"]);
    expect(await comments(T + 11 * DAY)).toEqual(["č. 3"]);
  });

  it("nobody gets another owner's receipts", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    expect(await s.core.receiptsForMailbox("03" + MB.slice(2))).toEqual([]);
    expect(await s.core.receiptsForMailbox(MB.slice(0, -1))).toEqual([]);
  });
});

describe("an owner whose key is not known yet", () => {
  it("the message is kept for them, then sealed once the key comes", async () => {
    const s = setup();
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    s.advance(5 * DAY);
    await s.core.pruneRecords();
    expect(await s.core.receiptsForMailbox(MB)).toMatchObject([{ state: "settled", amountSats: 4321, comment: COMMENT, settledAt: T }]);
    await s.core.setReceiptKey(MB, key);
    s.advance(PRUNE_RESTART_COOLDOWN_MS);
    await s.core.pruneRecords();
    expect(everything(s)).not.toContain(COMMENT);
    const [receipt] = await s.core.receiptsForMailbox(MB);
    expect(await open(receipt)).toEqual({ note: { sats: 4321, at: T, comment: COMMENT }, paid: { at: T } });
    // counted from the payment, not from the sealing
    await tickFor(s, (RECEIPT_DAYS - 4) * DAY);
    expect(await s.core.receiptsForMailbox(MB)).toEqual([]);
  });

  it("a key that comes between the invoice and the payment is used", async () => {
    const s = setup();
    await s.core.reserve(invoice(1));
    await s.core.setReceiptKey(MB, key);
    await s.core.settle(hashOf(1), "p".repeat(64));
    expect(everything(s)).not.toContain(COMMENT);
    expect((await open((await s.core.receiptsForMailbox(MB))[0])).note).toMatchObject({ sats: 4321, comment: COMMENT });
  });

  it("without a key it goes after three months too", async () => {
    const s = setup();
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    await tickFor(s, (RECEIPT_DAYS - 1) * DAY);
    expect(await s.core.receiptsForMailbox(MB)).toHaveLength(1);
    // only the message is left of the invoice
    expect(everything(s)).not.toMatch(/lnbc|pavel|pppp/);
    await tickFor(s, 3 * DAY);
    expect([...keys(s, "r:"), ...keys(s, "w:")]).toEqual([]);
  });

  it("a settle that meets the sealing gets its answer", async () => {
    const s = setup();
    await s.core.reserve(invoice(1));
    await s.core.settle(hashOf(1), "p".repeat(64));
    // A poll that comes in exactly while the ledger looks whether there is a key.
    let answer: ReturnType<typeof s.core.settle> | undefined;
    const get = s.storage.get.bind(s.storage);
    s.storage.get = (async (k: string) => {
      if (k.startsWith("k:")) answer ??= s.core.settle(hashOf(1), "p".repeat(64));
      return get(k);
    }) as typeof s.storage.get;
    await s.core.pruneRecords();
    expect((await answer)?.state).toBe("settled");
  });

  it("the owner's address is not stored at all", async () => {
    const s = setup();
    const ledger = new LnLedger({ storage: s.storage });
    await ledger.fetch(new Request("https://ledger/reserve", { method: "POST", body: JSON.stringify({ ...invoice(1), address: "ark1secretaddress" }) }));
    expect(everything(s)).toContain(COMMENT);
    expect(everything(s)).not.toContain("ark1secretaddress");
  });
});

describe("records from before receipts were sealed", () => {
  // Deleting or rewriting them cannot be undone and is a decision of its own.
  it("are neither sealed nor deleted, with or without a key, however old", async () => {
    const s = setup();
    const old = { hash: hashOf(9), name: "pavel", mailboxId: MB, address: "ark1old", amountSats: 777, comment: "stará", createdAt: T - DAY, state: "settled", settledAt: T - DAY, preimage: "p".repeat(64), pr: "" };
    s.storage.data.set(`r:${hashOf(9)}`, old);
    s.storage.data.set(`w:${MB}:${String(T - DAY).padStart(15, "0")}:${hashOf(9)}`, 1);
    await s.core.setReceiptKey(MB, key);
    await tickFor(s, 200 * DAY);
    s.advance(1000 * DAY);
    await s.core.pruneRecords();
    expect(s.storage.data.get(`r:${hashOf(9)}`)).toEqual(old);
    expect(await s.core.receiptsForMailbox(MB)).toMatchObject([{ comment: "stará", amountSats: 777 }]);
  });
});

describe("the receipt key", () => {
  it("is refused when nothing can be sealed to it, and kept out of the way of the old one", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    for (const bad of ["", "xyz", key.toUpperCase(), "00".repeat(32)]) expect(await s.core.setReceiptKey(MB, bad)).toBe(false);
    expect(s.storage.data.get(`k:${MB}`)).toBe(key);
  });

  it("comes with a read of the receipts and is forgotten on request", async () => {
    const s = setup();
    const ledger = new LnLedger({ storage: s.storage });
    const post = (path: string, body: unknown) => ledger.fetch(new Request(`https://ledger${path}`, { method: "POST", body: JSON.stringify(body) }));
    expect(await (await post("/receipts", { mailboxId: MB, key, from: 0 })).json()).toEqual([]);
    expect(s.storage.data.get(`k:${MB}`)).toBe(key);
    expect((await post("/receipts", { mailboxId: MB, key: "00".repeat(32) })).status).toBe(400);
    await post("/receipt-key/forget", { mailboxId: MB });
    expect(keys(s, "k:")).toEqual([]);
  });

  it("forgotten before an open invoice is paid: the message still reaches its owner", async () => {
    const s = setup();
    await s.core.setReceiptKey(MB, key);
    await s.core.reserve(invoice(1));
    await s.core.setReceiptKey(MB, null);
    await s.core.settle(hashOf(1), "p".repeat(64));
    await tickFor(s, 3 * DAY);
    const [receipt] = await s.core.receiptsForMailbox(MB);
    expect(await open(receipt)).toMatchObject({ note: { comment: COMMENT } });
    expect(everything(s)).not.toContain(COMMENT);
  });
});
