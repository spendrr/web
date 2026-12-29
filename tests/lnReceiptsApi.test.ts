// POST /api/lnaddr/receipts from both ends: what the app sends and makes of the answer (names.ts), and what the Worker
// lets through to the ledger.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLnaddrReceipts, NAME_PROOF_LIFETIME_S, ReceiptsUnavailable } from "../src/lib/names/names";
import type { WalletClient } from "../src/lib/wallet/bark";
import worker from "../worker/index";

const MAILBOX = "02" + "ab".repeat(32);
const KEY = "a1".repeat(32);

function authorization(): string {
  const expiry = Buffer.alloc(8);
  expiry.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000) + NAME_PROOF_LIFETIME_S));
  return MAILBOX + expiry.toString("hex") + "cd".repeat(64);
}
const wallet = { mailboxIdentifier: async () => MAILBOX, mailboxAuthorization: async () => authorization() } as unknown as WalletClient;

afterEach(() => vi.restoreAllMocks());

describe("fetchLnaddrReceipts", () => {
  const answer = (status: number, body: unknown) => vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(body, { status }));
  const sent = () => JSON.parse(String((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;

  it("reads sealed and readable receipts alike, and skips what it cannot read", async () => {
    answer(200, [
      { state: "settled", note: "n1", paid: "p1" },
      { state: "settled", note: "broken" },
      { state: "pending", note: "n2" },
      { state: "settled", amountSats: 5, createdAt: 10, settledAt: 20, comment: "čitelná" },
      { state: "expired", amountSats: 6, createdAt: 10, comment: "x" },
      { state: "settled", note: "strange" },
      null,
    ]);
    const open = vi.fn(async (_mailbox: string, sealed: { note: string }[]) =>
      sealed.map(({ note }) =>
        note === "n1"
          ? { note: { sats: 1000, at: 1, comment: "díky", payer: { name: "Alice", email: "x", identifier: 5 } }, paid: { at: 2 } }
          : note === "n2"
            ? { note: { sats: 2000, at: 3, comment: null }, paid: null }
            : note === "strange"
              ? { note: { sats: "1000", at: 4, comment: {} }, paid: null }
              : { note: null, paid: null },
      ),
    );
    expect(await fetchLnaddrReceipts(wallet, { key: KEY, open }, 77)).toEqual([
      { amountSats: 5, at: 20, settled: true, comment: "čitelná" },
      { amountSats: 1000, at: 2, settled: true, comment: "díky", payer: { name: "Alice" } },
      { amountSats: 2000, at: 3, settled: false, comment: null },
    ]);
    expect(open.mock.calls[0][0]).toBe(MAILBOX);
    expect(sent()).toMatchObject({ mailboxId: MAILBOX, receiptKey: KEY, from: 77 });
  });

  it("gives no key when it has none to give, and opens nothing when nothing is sealed", async () => {
    answer(200, []);
    const open = vi.fn();
    expect(await fetchLnaddrReceipts(wallet, { open })).toEqual([]);
    expect(sent()).not.toHaveProperty("receiptKey");
    expect(open).not.toHaveBeenCalled();
  });

  it("tells a server that is not there from a wallet that cannot ask", async () => {
    const open = async () => [];
    answer(503, { error: "busy" });
    await expect(fetchLnaddrReceipts(wallet, { open })).rejects.toBeInstanceOf(ReceiptsUnavailable);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(fetchLnaddrReceipts(wallet, { open })).rejects.toBeInstanceOf(ReceiptsUnavailable);
    const locked = { ...wallet, mailboxIdentifier: async () => Promise.reject(new Error("locked")) } as unknown as WalletClient;
    await expect(fetchLnaddrReceipts(locked, { open })).rejects.not.toBeInstanceOf(ReceiptsUnavailable);
  });
});

describe("the Worker's side", () => {
  let ledger: { path: string; body: Record<string, unknown> }[];
  const stub = (answer: (path: string, body: Record<string, unknown>) => unknown) => ({
    idFromName: () => "global",
    get: () => ({ fetch: async (url: string, init: RequestInit) => Response.json(answer(new URL(url).pathname, JSON.parse(String(init.body)))) }),
  });
  const env = () => ({
    NAME_WRITE_RATE_LIMITER: { limit: async () => ({ success: true }) },
    NAME_REGISTRY: stub((path) => (path === "/ln-address/set" ? { ok: true, lnAddress: false } : { ok: true })),
    LN_LEDGER: stub((path, body) => {
      ledger.push({ path, body });
      return path === "/receipts" ? [] : { ok: true };
    }),
  });
  const post = (path: string, body: object) =>
    worker.fetch(
      new Request(`https://spendrr.app${path}`, {
        method: "POST",
        headers: { Origin: "https://spendrr.app", "CF-Connecting-IP": "203.0.113.9" },
        body: JSON.stringify({ mailboxId: MAILBOX, mailboxAuthorization: authorization(), ...body }),
      }),
      env() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
  beforeEach(() => {
    ledger = [];
    // the Ark server vouching for the authorization
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { headers: { "content-type": "application/grpc", "grpc-status": "0" } }));
  });

  it("one read is one ledger request, with the key and the time in it", async () => {
    expect((await post("/api/lnaddr/receipts", { receiptKey: KEY, from: 5 })).status).toBe(200);
    expect(ledger).toEqual([{ path: "/receipts", body: { mailboxId: MAILBOX, key: KEY, from: 5 } }]);
  });

  it("an older app, without either, is served as before", async () => {
    expect((await post("/api/lnaddr/receipts", {})).status).toBe(200);
    expect(ledger).toEqual([{ path: "/receipts", body: { mailboxId: MAILBOX } }]);
  });

  it("refuses a malformed key or time before asking anybody", async () => {
    for (const bad of [{ receiptKey: "xyz" }, { receiptKey: 5 }, { receiptKey: KEY.toUpperCase() }, { from: -1 }, { from: 1.5 }, { from: "0" }]) {
      expect((await post("/api/lnaddr/receipts", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(ledger).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("switching the address off forgets the key", async () => {
    expect((await post("/api/names/ln", { enabled: false })).status).toBe(200);
    expect(ledger).toEqual([{ path: "/receipt-key/forget", body: { mailboxId: MAILBOX } }]);
  });
});
