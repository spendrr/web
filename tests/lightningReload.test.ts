// Reload persistence for unfinished Lightning payments: simulates real page reloads via vi.resetModules() over the
// same localStorage, exercising only the public pay(), lightningPayments.observe() and wallet-reset entry points.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LightningSendStatus, Movement } from "@secondts/bark";
import type { WalletClient } from "../src/lib/wallet/bark";
import type { PaymentRequest, PaymentResult } from "../src/lib/send/pay";
import {
  HARD_LIMIT_EXCEEDED,
  PAYMENT_NOT_STARTED,
  SPEND_AUTH_FAILED,
  SPEND_AUTH_REQUIRED,
  SPEND_LIMIT_EXCEEDED,
  WALLET_LOCKED_MESSAGE,
} from "../src/lib/wallet/walletSession";

const PENDING_KEY = "btc-wallet-ln-pending";

const env = vi.hoisted(() => ({
  walletSession: 1,
  started: null as Promise<void> | null,
  paymentStarted: true,
  engineMode: "off" as "off" | "shadow" | "live",
  refreshNoteSafe: false,
}));

vi.mock("../src/lib/wallet/bark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/wallet/bark")>()),
  currentWalletSession: () => env.walletSession,
  whenCallStarted: () => env.started ?? Promise.resolve(),
  hasCallStarted: () => env.paymentStarted,
}));
vi.mock("../src/lib/connectivity/connectivity", () => ({
  isOffline: () => false,
  onConnectivityChange: () => () => {},
  watchdogPaused: () => false,
  watchdogShouldConsultProbe: () => false,
  confirmWatchdogKill: async () => true,
  setWorkerNetProbe: () => {},
}));
vi.mock("../src/lib/vault/vaultAccess", () => ({ loadVaultOrPrompt: () => null, missingVaultText: () => "" }));
vi.mock("../src/lib/refreshEngine/mode", () => ({ effectiveEngineMode: () => env.engineMode }));
vi.mock("../src/lib/refreshEngine/runner", () => ({
  isRefreshNoteSafe: () => env.refreshNoteSafe,
  clearEngineStates: () => {},
}));

// BOLT11 spec example, 250 000 sats.
const INVOICE =
  "lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp";
const HASH = "0001020304050607080900010203040506070809000102030405060708090102";
const AMOUNT = 250_000;
const ADDRESS = "Alice@Example.com";
const LNURL =
  "lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns";
const BIP353 = "\u20bfalice@example.com";
const OFFER = "lno1pqpzqoffer";
const OFFER_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

const invoiceRequest: PaymentRequest = { kind: "invoice", invoice: INVOICE };
const inProgress = (movementId = 7, paymentHash = HASH, amountSats = AMOUNT) =>
  ({ type: "inProgress", send: { paymentHash, movementId, amountSats } }) as unknown as LightningSendStatus;
const paid = (paymentHash = HASH): LightningSendStatus => ({ type: "paid", payment_hash: paymentHash, preimage: "p" });
const gone: LightningSendStatus = { type: "unknown" };

function movement(status: string, over: Partial<Movement> = {}): Movement {
  return {
    id: 7,
    status,
    subsystemName: "bark.lightning_send",
    subsystemKind: "send",
    intendedBalanceSats: -AMOUNT,
    effectiveBalanceSats: -AMOUNT,
    exitedVtxoIds: [],
    paymentHash: HASH,
    lightningInvoice: INVOICE,
    lightningOffer: undefined,
    createdAt: new Date(Date.now()).toISOString(),
    ...over,
  } as Movement;
}

function makeWallet(fingerprint = "fp-1") {
  const bark = {
    history: [] as Movement[],
    pay: vi.fn(async (): Promise<LightningSendStatus> => {
      bark.history = [movement("pending")];
      return inProgress();
    }),
    check: vi.fn(async (): Promise<LightningSendStatus> => inProgress()),
    readHistory: vi.fn(async () => bark.history),
  };
  const client = {
    fingerprint,
    payLightningInvoice: bark.pay,
    payLightningOffer: bark.pay,
    checkLightningPayment: bark.check,
    history: bark.readHistory,
    sendArkoorPayment: vi.fn(async () => 1),
  } as unknown as WalletClient;
  return { fingerprint, bark, client };
}

async function boot() {
  vi.resetModules();
  const [payMod, trackerMod] = await Promise.all([
    import("../src/lib/send/pay"),
    import("../src/lib/send/lightningTracker"),
  ]);
  return {
    pay: payMod.pay,
    lightningPayments: trackerMod.lightningPayments,
    NO_MOVEMENT_RELEASE_MS: trackerMod.NO_MOVEMENT_RELEASE_MS,
  };
}

async function run(promise: Promise<PaymentResult>) {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await Promise.resolve();
  for (let i = 0; i < 400 && !done; i++) await vi.advanceTimersByTimeAsync(500);
  return await promise;
}

const lnOpts = (recipient: string, amountSats = AMOUNT) => ({ lightning: { recipient, amountSats } });
const fetchInvoice = () => vi.fn(async (): Promise<PaymentRequest> => invoiceRequest);
const samePayment = { kind: "not-sent", reason: { kind: "same-payment" }, beforeStart: true };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
  localStorage.clear();
  env.walletSession = 1;
  env.started = null;
  env.paymentStarted = true;
  env.engineMode = "off";
  env.refreshNoteSafe = false;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Lightning reload protection", () => {
  it("1. refuses the same Lightning address and amount after reload and observing the pending movement", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-addr");
    const first = await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)));
    expect(first).toEqual({ kind: "processing", paymentHash: HASH, movementId: 7, amountSats: AMOUNT });

    const app2 = await boot();
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);

    const prepare = fetchInvoice();
    const second = await run(app2.pay(w.client, prepare, lnOpts(" lightning:ALICE@example.COM ")));
    expect(second).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // One entry and one announcement when the pending movement settles.
    w.bark.history = [movement("successful", { createdAt: w.bark.history[0].createdAt })];
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: AMOUNT },
    ]);
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
  });

  it("1b. matches the user-entered amount after reload even when the movement reports a different amount", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-diff-amt");
    const reportedAmount = AMOUNT + 500;
    w.bark.pay.mockImplementation(async () => {
      w.bark.history = [movement("pending", { intendedBalanceSats: -reportedAmount, effectiveBalanceSats: -reportedAmount })];
      return inProgress(7, HASH, reportedAmount);
    });
    const first = await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS, AMOUNT)));
    expect(first).toEqual({ kind: "processing", paymentHash: HASH, movementId: 7, amountSats: reportedAmount });

    const app2 = await boot();
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);

    const prepare = fetchInvoice();
    const second = await run(app2.pay(w.client, prepare, lnOpts(ADDRESS, AMOUNT)));
    expect(second).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // Still one entry and one announcement when settled.
    w.bark.history = [
      movement("successful", {
        intendedBalanceSats: -reportedAmount,
        effectiveBalanceSats: -reportedAmount,
        createdAt: w.bark.history[0].createdAt,
      }),
    ];
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: reportedAmount },
    ]);
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
  });

  it("2. refuses the same Lightning address and amount after reload even before the first history read", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-before-history");
    expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });

    const app2 = await boot();
    const prepare = fetchInvoice();
    const second = await run(app2.pay(w.client, prepare, lnOpts(ADDRESS)));
    expect(second).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);
  });

  it("3a. covers LNURL after reload (before and after observing the pending movement)", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-lnurl");
    expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(LNURL)))).toMatchObject({ kind: "processing" });

    // Before first history read
    const app2 = await boot();
    const prepareBefore = fetchInvoice();
    expect(await run(app2.pay(w.client, prepareBefore, lnOpts(LNURL.toUpperCase())))).toEqual(samePayment);
    expect(prepareBefore).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // After observing pending movement
    const app3 = await boot();
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
    const prepareAfter = fetchInvoice();
    expect(await run(app3.pay(w.client, prepareAfter, lnOpts(LNURL)))).toEqual(samePayment);
    expect(prepareAfter).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    w.bark.history = [movement("successful", { createdAt: w.bark.history[0].createdAt })];
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: AMOUNT },
    ]);
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
  });

  it("3b. covers a BIP 353 name with an offer after reload (before and after observing)", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-bip353");
    w.bark.pay.mockImplementation(async () => {
      w.bark.history = [
        movement("pending", {
          id: 9,
          paymentHash: OFFER_HASH,
          lightningInvoice: undefined,
          lightningOffer: OFFER,
        }),
      ];
      return inProgress(9, OFFER_HASH, AMOUNT);
    });
    w.bark.check.mockImplementation(async () => inProgress(9, OFFER_HASH, AMOUNT));
    const offerReq: PaymentRequest = { kind: "offer", offer: OFFER, amountSats: AMOUNT };
    expect(await run(app1.pay(w.client, offerReq, lnOpts(BIP353)))).toEqual({
      kind: "processing",
      paymentHash: OFFER_HASH,
      movementId: 9,
      amountSats: AMOUNT,
    });

    // Before first history read, matched by BIP 353 name before any prepare runs
    const app2 = await boot();
    const prepareBefore = vi.fn(async (): Promise<PaymentRequest> => offerReq);
    expect(await run(app2.pay(w.client, prepareBefore, lnOpts(BIP353)))).toEqual(samePayment);
    expect(prepareBefore).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // After observing pending offer movement
    const app3 = await boot();
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
    const prepareAfter = vi.fn(async (): Promise<PaymentRequest> => offerReq);
    expect(await run(app3.pay(w.client, prepareAfter, lnOpts("\u20bfALICE@example.com")))).toEqual(samePayment);
    expect(prepareAfter).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // One entry and one announcement when settled
    w.bark.history = [
      movement("successful", {
        id: 9,
        paymentHash: OFFER_HASH,
        lightningInvoice: undefined,
        lightningOffer: OFFER,
        createdAt: w.bark.history[0].createdAt,
      }),
    ];
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: AMOUNT },
    ]);
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
  });

  it("3c. covers a plain invoice after reload (before and after observing)", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-invoice");
    expect(await run(app1.pay(w.client, invoiceRequest))).toMatchObject({ kind: "processing" });

    // Before first history read (even with a different typed amount)
    const app2 = await boot();
    expect(await run(app2.pay(w.client, { kind: "invoice", invoice: INVOICE, amountSats: 1 }))).toEqual(samePayment);
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // After observing pending movement
    const app3 = await boot();
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
    expect(await run(app3.pay(w.client, { kind: "invoice", invoice: `lightning:${INVOICE.toUpperCase()}` }))).toEqual(
      samePayment,
    );
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    w.bark.history = [movement("successful", { createdAt: w.bark.history[0].createdAt })];
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: AMOUNT },
    ]);
    expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
  });

  it("4. protects when the page reloads while the pay call is still running", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-midcall");
    w.bark.pay.mockImplementation(() => {
      w.bark.history = [movement("pending")];
      return new Promise<never>(() => {});
    });

    let settled = false;
    void app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(w.bark.pay).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    // Reload while pay() is still running
    const app2 = await boot();
    const prepareBefore = fetchInvoice();
    expect(await run(app2.pay(w.client, prepareBefore, lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(prepareBefore).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);

    // Observing the pending movement keeps blocking and announces once when finished
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
    const prepareAfter = fetchInvoice();
    expect(await run(app2.pay(w.client, prepareAfter, lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(prepareAfter).not.toHaveBeenCalled();

    w.bark.history = [movement("successful", { createdAt: w.bark.history[0].createdAt })];
    expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([
      { kind: "sent", amountSats: AMOUNT },
    ]);
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it("5. allows a different amount or a different recipient after reload", async () => {
    for (const nextOpts of [lnOpts(ADDRESS, AMOUNT - 1), lnOpts("bob@example.com", AMOUNT)]) {
      localStorage.clear();
      const app1 = await boot();
      const w = makeWallet("fp-different");
      expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS, AMOUNT)))).toMatchObject({
        kind: "processing",
      });

      const app2 = await boot();
      app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now());

      const prepare = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "invoice", invoice: "lnbc1other" }));
      w.bark.pay.mockImplementationOnce(async () => paid("b".repeat(64)));
      const res = await run(app2.pay(w.client, prepare, nextOpts));
      expect(res).toEqual({ kind: "sent" });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(w.bark.pay).toHaveBeenCalledTimes(2);

      // The original pending payment is still blocked.
      const retryOrig = fetchInvoice();
      expect(await run(app2.pay(w.client, retryOrig, lnOpts(ADDRESS, AMOUNT)))).toEqual(samePayment);
      expect(retryOrig).not.toHaveBeenCalled();
    }
  });

  it.each(["successful", "failed"] as const)(
    "6. allows the same payment again and removes the record after the first payment ends as %s",
    async (finalStatus) => {
      const app1 = await boot();
      const w = makeWallet(`fp-end-${finalStatus}`);
      expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });
      expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();

      const app2 = await boot();
      expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
      w.bark.history = [movement(finalStatus, { createdAt: w.bark.history[0].createdAt })];
      const events = app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now());
      expect(events).toHaveLength(1);
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();

      const prepare = fetchInvoice();
      w.bark.pay.mockImplementationOnce(async () => paid());
      expect(await run(app2.pay(w.client, prepare, lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
      expect(prepare).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["successful", { kind: "sent", amountSats: AMOUNT }],
    ["failed", { kind: "failed", amountSats: AMOUNT, returned: true }],
  ] as const)(
    "7. announces a payment that ended as %s before the first read after reload exactly once",
    async (finalStatus, expectedAnnouncement) => {
      const app1 = await boot();
      const w = makeWallet(`fp-ended-${finalStatus}`);
      expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });

      // Settled before reload's first observe().
      w.bark.history = [movement(finalStatus, { createdAt: w.bark.history[0].createdAt })];

      const app2 = await boot();
      expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([expectedAnnouncement]);
      expect(app2.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();

      // Another reload must not announce it again.
      const app3 = await boot();
      expect(app3.lightningPayments.observe(w.fingerprint, w.bark.history, Date.now())).toEqual([]);
    },
  );

  it("8. releases after NO_MOVEMENT_RELEASE_MS when no movement ever appears, and removes the record", async () => {
    const app1 = await boot();
    const w = makeWallet("fp-nomove");
    w.bark.pay.mockImplementation(async () => {
      // Call ended without leaving a movement.
      throw new Error("transport error");
    });
    expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "unknown" });
    expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();

    const app2 = await boot();
    // First observe restores the record with callEndedAt = time of restore.
    expect(app2.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
    expect(await run(app2.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual(samePayment);

    await vi.advanceTimersByTimeAsync(app2.NO_MOVEMENT_RELEASE_MS - 1);
    expect(app2.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
    expect(await run(app2.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(app2.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();

    const prepare = fetchInvoice();
    w.bark.pay.mockImplementationOnce(async () => paid());
    expect(await run(app2.pay(w.client, prepare, lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("9. leaves no record on any final outcome, never writes on failed preparation, and keeps on unknown/exception", async () => {
    const app = await boot();

    // Failed preparation (rejected and synchronous throw) must never write a record.
    const setSpy = vi.spyOn(localStorage, "setItem");
    {
      const w = makeWallet("fp-prep-reject");
      const res = await app.pay(
        w.client,
        async () => {
          throw new Error("lnurl down");
        },
        lnOpts(ADDRESS),
      );
      expect(res).toMatchObject({ kind: "not-sent", reason: { kind: "prepare-failed" } });
      expect(setSpy).not.toHaveBeenCalledWith(PENDING_KEY, expect.anything());
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    {
      const w = makeWallet("fp-prep-sync");
      const res = await app.pay(
        w.client,
        () => {
          throw new Error("sync boom");
        },
        lnOpts(ADDRESS),
      );
      expect(res).toMatchObject({ kind: "not-sent", reason: { kind: "prepare-failed" } });
      expect(setSpy).not.toHaveBeenCalledWith(PENDING_KEY, expect.anything());
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    setSpy.mockRestore();

    // Immediate "sent" WITHOUT a movementId (invoice and offer)
    {
      const w = makeWallet("fp-sent-nomid-inv");
      w.bark.pay.mockImplementationOnce(async () => paid());
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    {
      const w = makeWallet("fp-sent-nomid-offer");
      w.bark.pay.mockImplementationOnce(async () => paid(OFFER_HASH));
      expect(
        await run(app.pay(w.client, { kind: "offer", offer: OFFER, amountSats: AMOUNT }, lnOpts(BIP353))),
      ).toEqual({ kind: "sent" });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }

    // "sent" WITH a movementId (via check poll)
    {
      const w = makeWallet("fp-sent-poll");
      w.bark.check.mockImplementationOnce(async () => paid());
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }

    // Synchronous throw from worker call
    {
      const w = makeWallet("fp-sync-call");
      w.bark.pay.mockImplementationOnce(() => {
        throw new Error("sync worker error");
      });
      expect(await app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS))).toMatchObject({
        kind: "not-sent",
        reason: { kind: "other" },
        beforeStart: true,
      });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }

    // beforeStart: true rejections
    for (const msg of [
      PAYMENT_NOT_STARTED,
      SPEND_AUTH_FAILED,
      SPEND_AUTH_REQUIRED,
      SPEND_LIMIT_EXCEEDED,
      `${HARD_LIMIT_EXCEEDED}:500`,
      WALLET_LOCKED_MESSAGE,
    ]) {
      env.paymentStarted = false;
      const w = makeWallet(`fp-before-${msg}`);
      w.bark.pay.mockRejectedValueOnce(new Error(msg));
      const res = await app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS));
      expect(res).toMatchObject({ kind: "not-sent", beforeStart: true });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    env.paymentStarted = true;

    // beforeStart: false rejections (lightning-failed, rejected, insufficient)
    {
      const w = makeWallet("fp-ln-failed");
      w.bark.check.mockImplementationOnce(async () => {
        w.bark.history = [movement("failed")];
        return gone;
      });
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({
        kind: "not-sent",
        reason: { kind: "lightning-failed", returned: true },
        beforeStart: false,
      });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    {
      const w = makeWallet("fp-rejected");
      w.bark.pay.mockRejectedValueOnce(new Error("Invoice has already been paid"));
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({
        kind: "not-sent",
        reason: { kind: "rejected" },
        beforeStart: false,
      });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }
    {
      const w = makeWallet("fp-insufficient");
      w.bark.pay.mockRejectedValueOnce(new Error("Insufficient funds"));
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({
        kind: "not-sent",
        reason: { kind: "insufficient" },
        beforeStart: false,
      });
      expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    }

    // Unexpected exception AFTER the call was issued -> returns "unknown" and KEEPS the record!
    {
      const w = makeWallet("fp-post-issue-exc");
      w.bark.pay.mockImplementationOnce(async () => {
        w.bark.history = [movement("failed", { exitedVtxoIds: undefined as never })];
        throw new Error("transport error");
      });
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "unknown" });
      expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();

      // After reload, still refuses the same payment until the movement resolves or releases.
      const app2 = await boot();
      const prepare = fetchInvoice();
      expect(await run(app2.pay(w.client, prepare, lnOpts(ADDRESS)))).toEqual(samePayment);
      expect(prepare).not.toHaveBeenCalled();
    }
  });

  it("10. does not block another wallet in the same browser, and deleting the wallet removes the record", async () => {
    const app1 = await boot();
    const walletA = makeWallet("fp-wallet-A");
    expect(await run(app1.pay(walletA.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });

    // Another wallet in the same browser is not blocked, and does not delete wallet A's record.
    const app2 = await boot();
    const walletB = makeWallet("fp-wallet-B");
    walletB.bark.pay.mockImplementationOnce(async () => paid());
    const prepareB = fetchInvoice();
    expect(await run(app2.pay(walletB.client, prepareB, lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
    expect(prepareB).toHaveBeenCalledTimes(1);
    expect(walletB.bark.pay).toHaveBeenCalledTimes(1);

    // Wallet A is still blocked after reload because wallet B ignored (did not delete) its record.
    const app3 = await boot();
    const prepareA = fetchInvoice();
    expect(await run(app3.pay(walletA.client, prepareA, lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(prepareA).not.toHaveBeenCalled();

    // Deleting the wallet removes the record synchronously.
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    });
    vi.stubGlobal("indexedDB", {
      databases: async () => [],
      deleteDatabase() {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      open() {
        const req: { onerror?: () => void } = {};
        queueMicrotask(() => req.onerror?.());
        return req;
      },
    });
    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    const clearing = clearAllLocalWalletState();
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    await clearing;

    const app4 = await boot();
    const prepareAfterDelete = fetchInvoice();
    walletA.bark.pay.mockImplementationOnce(async () => paid());
    expect(await run(app4.pay(walletA.client, prepareAfterDelete, lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
    expect(prepareAfterDelete).toHaveBeenCalledTimes(1);
  });

  it("11. handles broken JSON, wrong types and blocked storage without throwing or stopping a payment", async () => {
    // Broken JSON
    for (const bad of ["{not json", "null", "{}", "42", '"str"']) {
      localStorage.setItem(PENDING_KEY, bad);
      const app = await boot();
      const w = makeWallet(`fp-bad-${bad}`);
      w.bark.pay.mockImplementationOnce(async () => paid());
      expect(app.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
    }

    // Wrong field types inside array: malformed entries dropped, valid sibling preserved
    localStorage.setItem(
      PENDING_KEY,
      JSON.stringify([
        null,
        42,
        { id: "bad1" },
        { id: "", fingerprint: "fp-mixed", invoice: INVOICE, since: Date.now() },
        { id: "bad-ws", fingerprint: "fp-mixed", recipient: "   ", invoice: INVOICE, since: Date.now() },
        { id: "bad2", fingerprint: "fp-mixed", recipient: 123, invoice: INVOICE, since: Date.now() },
        { id: "bad3", fingerprint: "fp-mixed", invoice: INVOICE, offer: OFFER, since: Date.now() },
        { id: "bad4", fingerprint: "fp-mixed", invoice: INVOICE, paymentHash: "not-hex", since: Date.now() },
        { id: "bad5", fingerprint: "fp-mixed", invoice: INVOICE, amountSats: -5, since: Date.now() },
        { id: "bad6", fingerprint: "fp-mixed", invoice: INVOICE, amountSats: "100", since: Date.now() },
        { id: "bad7", fingerprint: "fp-mixed", invoice: INVOICE, since: "now" },
        {
          id: "good",
          fingerprint: "fp-mixed",
          recipient: ADDRESS,
          invoice: INVOICE,
          paymentHash: HASH,
          amountSats: AMOUNT,
          since: Date.now(),
        },
      ]),
    );
    {
      const app = await boot();
      const w = makeWallet("fp-mixed");
      expect(app.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
      // Valid record still protects
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual(samePayment);
    }

    // Blocked storage (setItem / getItem / removeItem throw)
    {
      const app = await boot();
      vi.spyOn(localStorage, "getItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      const w = makeWallet("fp-blocked");
      expect(app.lightningPayments.observe(w.fingerprint, [], Date.now())).toEqual([]);
      w.bark.pay.mockImplementationOnce(async () => paid());
      expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
    }
  });

  it("12. refuses the user-entered amount without a reload too, when bark reports a different one", async () => {
    const app = await boot();
    const w = makeWallet("fp-same-page-amt");
    const reported = AMOUNT + 500;
    w.bark.pay.mockImplementation(async () => {
      w.bark.history = [movement("pending", { intendedBalanceSats: -reported, effectiveBalanceSats: -reported })];
      return inProgress(7, HASH, reported);
    });
    expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });

    const prepare = fetchInvoice();
    expect(await run(app.pay(w.client, prepare, lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);
  });

  it("13. refuses the same payment without a reload after a surprise in our own code", async () => {
    const app = await boot();
    const w = makeWallet("fp-same-page-exc");
    w.bark.pay.mockImplementationOnce(async () => {
      w.bark.history = [movement("failed", { exitedVtxoIds: undefined as never })];
      throw new Error("transport error");
    });
    expect(await run(app.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "unknown" });

    const prepare = fetchInvoice();
    expect(await run(app.pay(w.client, prepare, lnOpts(ADDRESS)))).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);
  });

  it("14. frees only the finished one of two payments to the same address", async () => {
    const otherHash = "b".repeat(64);
    const app1 = await boot();
    const w = makeWallet("fp-two-amounts");
    expect(await run(app1.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toMatchObject({ kind: "processing" });
    const first = w.bark.history[0];
    const second = movement("pending", { id: 8, paymentHash: otherHash, lightningInvoice: "lnbcother", intendedBalanceSats: -1000 });
    w.bark.pay.mockImplementation(async () => {
      w.bark.history = [first, second];
      return inProgress(8, otherHash, 1000);
    });
    w.bark.check.mockImplementation(async () => inProgress(8, otherHash, 1000));
    const other = async (): Promise<PaymentRequest> => ({ kind: "invoice", invoice: "lnbcother" });
    expect(await run(app1.pay(w.client, other, lnOpts(ADDRESS, 1000)))).toMatchObject({ kind: "processing" });

    const app2 = await boot();
    const read = [{ ...first, status: "successful" } as Movement, second];
    expect(app2.lightningPayments.observe(w.fingerprint, read, Date.now())).toEqual([{ kind: "sent", amountSats: AMOUNT }]);
    const prepare = fetchInvoice();
    expect(await run(app2.pay(w.client, prepare, lnOpts(ADDRESS, 1000)))).toEqual(samePayment);
    expect(prepare).not.toHaveBeenCalled();

    w.bark.pay.mockImplementation(async () => paid());
    expect(await run(app2.pay(w.client, fetchInvoice(), lnOpts(ADDRESS)))).toEqual({ kind: "sent" });
  });
});
