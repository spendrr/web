// A Lightning payment from pay() to its announced verdict: the real pay(), follow and tracker code against a fake
// bark that keeps movements the way the SDK does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LightningSendStatus, Movement } from "@secondts/bark";

const env = vi.hoisted(() => ({ walletSession: 1, started: null as Promise<void> | null }));

vi.mock("../src/lib/wallet/bark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/wallet/bark")>()),
  currentWalletSession: () => env.walletSession,
  whenCallStarted: () => env.started ?? Promise.resolve(),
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
vi.mock("../src/lib/refreshEngine/mode", () => ({ effectiveEngineMode: () => "off" }));
vi.mock("../src/lib/refreshEngine/runner", () => ({ isRefreshNoteSafe: () => false }));

import { WORKER_RESTARTED_MESSAGE, type WalletClient } from "../src/lib/wallet/bark";
import { WALLET_LOCKED_MESSAGE, WALLET_NOT_OPEN } from "../src/lib/wallet/walletSession";
import { pay, paymentErrorText, type PaymentRequest } from "../src/lib/send/pay";
import {
  isPendingLightningSend,
  lightningPayments,
  NO_MOVEMENT_RELEASE_MS,
} from "../src/lib/send/lightningTracker";
import { __I18N_DICT } from "../src/lib/i18n";

// BOLT11 spec example, 250 000 sats.
const INVOICE =
  "lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp";
const HASH = "0001020304050607080900010203040506070809000102030405060708090102";
const AMOUNT = 250_000;
const OFFER = "lno1pqpzqoffer";

const invoiceRequest: PaymentRequest = { kind: "invoice", invoice: INVOICE };
const inProgress = (movementId = 7, paymentHash = HASH, amountSats = AMOUNT) =>
  ({ type: "inProgress", send: { paymentHash, movementId, amountSats } }) as unknown as LightningSendStatus;
const paid: LightningSendStatus = { type: "paid", payment_hash: HASH, preimage: "p" };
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

let wallets = 0;
// `history` is what bark has on record now; `pay` and `check` are what the SDK calls do.
function makeWallet() {
  const bark = {
    history: [] as Movement[],
    pay: vi.fn(async (): Promise<LightningSendStatus> => {
      bark.history = [movement("pending")];
      return inProgress();
    }),
    check: vi.fn(async (): Promise<LightningSendStatus> => inProgress()),
    readHistory: vi.fn(async () => bark.history),
  };
  const fingerprint = `ln-${++wallets}`;
  const client = {
    fingerprint,
    payLightningInvoice: bark.pay,
    payLightningOffer: bark.pay,
    checkLightningPayment: bark.check,
    history: bark.readHistory,
    sendArkoorPayment: vi.fn(async () => 1),
  } as unknown as WalletClient;
  const observe = () => lightningPayments.observe(fingerprint, bark.history, Date.now());
  return { bark, client, observe };
}

// The verdict of a failed bark send: the movement ends and the checkpoint is gone.
function failInBark(w: ReturnType<typeof makeWallet>, over: Partial<Movement> = {}) {
  w.bark.history = [{ ...w.bark.history[0], status: "failed", effectiveBalanceSats: 0, ...over }];
  w.bark.check.mockImplementation(async () => gone);
}

// Runs pay() to its end on the fake clock and returns the result with the time it took.
async function run(promise: ReturnType<typeof pay>) {
  const t0 = Date.now();
  let at = -1;
  void promise.then(() => (at = Date.now() - t0));
  for (let i = 0; i < 400 && at < 0; i++) await vi.advanceTimersByTimeAsync(500);
  return { result: await promise, ms: at };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  env.walletSession = 1;
  env.started = null;
});
afterEach(() => vi.useRealTimers());

const processing = { kind: "processing", paymentHash: HASH, movementId: 7, amountSats: AMOUNT };
const failed = (returned: boolean) => ({
  kind: "not-sent",
  reason: { kind: "lightning-failed", returned },
  beforeStart: false,
});

describe("starting and following a Lightning payment", () => {
  it("starts with wait: false and polls every 2 s until paid, never overlapping", async () => {
    const w = makeWallet();
    let running = 0;
    let most = 0;
    let polls = 0;
    w.bark.check.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      running--;
      return ++polls === 2 ? paid : inProgress();
    });
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual({ kind: "sent" });
    expect(ms).toBe(14_000);
    expect(most).toBe(1);
    expect(w.bark.pay).toHaveBeenCalledWith({ invoice: INVOICE, wait: false });
    expect(w.bark.check).toHaveBeenCalledWith({ paymentHash: HASH, wait: false });
    expect(w.observe()).toEqual([]);
  });

  it("is processing at exactly 20 s, with the last poll before that", async () => {
    const w = makeWallet();
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(processing);
    expect(ms).toBe(20_000);
    expect(w.bark.check).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.bark.check).toHaveBeenCalledTimes(9);
  });

  it("does not wait past 20 s for a poll that hangs", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementation(() => new Promise<never>(() => {}));
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(processing);
    expect(ms).toBe(20_000);
    expect(w.bark.check).toHaveBeenCalledTimes(1);
  });

  it("counts the 20 s from the moment the call started running, not from the queue", async () => {
    const w = makeWallet();
    env.started = new Promise((resolve) => setTimeout(resolve, 30_000));
    w.bark.pay.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 31_000));
      return inProgress();
    });
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(processing);
    expect(ms).toBe(50_000);
  });

  it("is processing at once when the pay call itself took longer than 20 s", async () => {
    const w = makeWallet();
    w.bark.pay.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 45_000));
      return inProgress();
    });
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(processing);
    expect(ms).toBe(45_000);
    expect(w.bark.check).not.toHaveBeenCalled();
  });

  it("keeps the payment lock and the deferred auto-lock while it follows", async () => {
    const w = makeWallet();
    const onCritical = vi.fn();
    const first = pay(w.client, invoiceRequest, { onCritical });
    await vi.advanceTimersByTimeAsync(10_000);
    const second = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 1 });
    expect(second).toMatchObject({ kind: "not-sent", reason: { kind: "in-progress" } });
    expect(onCritical.mock.calls).toEqual([[true]]);
    await run(first);
    expect(onCritical.mock.calls).toEqual([[true], [false]]);
    expect(await pay(w.client, { kind: "ark", address: "ark1", amountSats: 1 })).toMatchObject({ kind: "sent" });
  });

  it.each(["failed", "canceled"])("a %s movement is a sure failure", async (status) => {
    const w = makeWallet();
    w.bark.check.mockImplementationOnce(async () => {
      failInBark(w, { status });
      return gone;
    });
    const { result } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(failed(true));
    expect(w.observe()).toEqual([]);
  });

  it("does not claim the money is back when the coins were exited", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementationOnce(async () => {
      failInBark(w, { exitedVtxoIds: ["a:0"] });
      return gone;
    });
    const { result } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(failed(false));
  });

  it("an unknown status with a successful movement is sent", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementationOnce(async () => {
      w.bark.history = [movement("successful", { createdAt: w.bark.history[0].createdAt })];
      return gone;
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "sent" });
  });

  it("an unknown status with no movement is not a failure", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementation(async () => {
      w.bark.history = [];
      return gone;
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual(processing);
  });

  it("a payment that had already failed when the call returned is a failure", async () => {
    const w = makeWallet();
    w.bark.pay.mockImplementation(async () => {
      w.bark.history = [movement("failed")];
      return gone;
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual(failed(true));
  });
});

describe("a pay call that throws after it started", () => {
  const throwing = (w: ReturnType<typeof makeWallet>, status: string | null, message = "transport error") =>
    w.bark.pay.mockImplementation(async () => {
      if (status) w.bark.history = [movement(status)];
      throw new Error(message);
    });

  it("transient error, then success", async () => {
    const w = makeWallet();
    throwing(w, "pending");
    w.bark.check.mockImplementationOnce(async () => paid);
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "sent" });
    expect(w.observe()).toEqual([]);
  });

  it("transient error, then failure", async () => {
    const w = makeWallet();
    throwing(w, "pending");
    w.bark.check.mockImplementationOnce(async () => {
      failInBark(w);
      return gone;
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual(failed(true));
  });

  it("transient error and still pending is processing, even when every poll fails too", async () => {
    const w = makeWallet();
    throwing(w, "pending");
    w.bark.check.mockImplementation(async () => {
      throw new Error("transport error");
    });
    const { result, ms } = await run(pay(w.client, invoiceRequest));
    expect(result).toEqual(processing);
    expect(ms).toBe(20_000);
  });

  it("a movement this call left behind decides, whatever the error says", async () => {
    for (const [status, expected] of [
      ["failed", failed(true)],
      ["successful", { kind: "sent" }],
    ] as const) {
      const w = makeWallet();
      throwing(w, status, "Insufficient funds");
      expect((await run(pay(w.client, invoiceRequest))).result).toEqual(expected);
    }
  });

  it("an earlier attempt's movement says nothing about this one", async () => {
    for (const status of ["failed", "successful"]) {
      const w = makeWallet();
      w.bark.history = [movement(status, { createdAt: new Date(Date.now() - 1_000).toISOString() })];
      throwing(w, null);
      expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
    }
  });

  it("a surprise while reading the outcome is unknown, never a failure", async () => {
    const w = makeWallet();
    w.bark.pay.mockImplementation(async () => {
      // A movement the code cannot read.
      w.bark.history = [movement("failed", { exitedVtxoIds: undefined as never })];
      throw new Error("transport error");
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
  });

  it("without a movement the error alone decides", async () => {
    const w = makeWallet();
    throwing(w, null, "Invoice has already been paid");
    expect((await run(pay(w.client, invoiceRequest))).result).toMatchObject({
      kind: "not-sent",
      reason: { kind: "rejected" },
    });
    const w2 = makeWallet();
    throwing(w2, null);
    w2.bark.readHistory.mockRejectedValue(new Error("boom"));
    expect((await run(pay(w2.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
  });

  it("a worker restart or a screen timeout under the call is unknown, without a history read", async () => {
    const w = makeWallet();
    throwing(w, "pending", WORKER_RESTARTED_MESSAGE);
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
    expect(w.bark.readHistory).not.toHaveBeenCalled();

    const hung = makeWallet();
    let end!: (e: Error) => void;
    hung.bark.pay.mockImplementation(() => new Promise<never>((_resolve, reject) => (end = reject)));
    expect((await run(pay(hung.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
    expect(hung.bark.readHistory).not.toHaveBeenCalled();
    // Frees the app-wide payment lock for the next test.
    end(new Error(WORKER_RESTARTED_MESSAGE));
  });

  it("finds an offer payment only when there is exactly one new movement for it", async () => {
    const offerMovement = (id: number, over: Partial<Movement> = {}) =>
      movement("failed", { id, lightningOffer: OFFER, lightningInvoice: undefined, paymentHash: `h${id}`, ...over });
    const offer: PaymentRequest = { kind: "offer", offer: OFFER, amountSats: AMOUNT };
    const throwsWith = (movements: () => Movement[]) => {
      const w = makeWallet();
      w.bark.pay.mockImplementation(async () => {
        w.bark.history = movements();
        throw new Error("transport error");
      });
      return w;
    };

    const one = throwsWith(() => [offerMovement(3)]);
    expect((await run(pay(one.client, offer))).result).toEqual(failed(true));
    const two = throwsWith(() => [offerMovement(3), offerMovement(4)]);
    expect((await run(pay(two.client, offer))).result).toEqual({ kind: "unknown" });
    const other = throwsWith(() => [offerMovement(3, { intendedBalanceSats: -1 })]);
    expect((await run(pay(other.client, offer))).result).toEqual({ kind: "unknown" });
  });
});

describe("losing sight of a payment in progress", () => {
  it.each([
    ["a lock", () => (env.walletSession = -1)],
    ["a reopened wallet", () => (env.walletSession = 2)],
  ])("%s during the polling is processing and nothing more is asked", async (_name, lose) => {
    const w = makeWallet();
    const promise = pay(w.client, invoiceRequest);
    await vi.advanceTimersByTimeAsync(5_000);
    lose();
    const { result } = await run(promise);
    expect(result).toEqual(processing);
    expect(w.bark.check).toHaveBeenCalledTimes(2);
  });

  it.each([WORKER_RESTARTED_MESSAGE, WALLET_LOCKED_MESSAGE, WALLET_NOT_OPEN])(
    "a poll rejected with %s is processing at once",
    async (message) => {
      const w = makeWallet();
      w.bark.check.mockImplementation(async () => {
        throw new Error(message);
      });
      const { result, ms } = await run(pay(w.client, invoiceRequest));
      expect(result).toEqual(processing);
      expect(ms).toBe(2_000);
    },
  );
});

describe("announcing the verdict later", () => {
  async function processingPayment() {
    const w = makeWallet();
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual(processing);
    expect(w.observe()).toEqual([]);
    return w;
  }

  it("announces a late success once", async () => {
    const w = await processingPayment();
    w.bark.history = [movement("successful")];
    expect(w.observe()).toEqual([{ kind: "sent", amountSats: AMOUNT }]);
    expect(w.observe()).toEqual([]);
  });

  it("announces a late failure once, and says whether the money came back", async () => {
    for (const [exitedVtxoIds, returned] of [
      [[], true],
      [["a:0"], false],
    ] as const) {
      const w = await processingPayment();
      failInBark(w, { exitedVtxoIds: [...exitedVtxoIds] });
      expect(w.observe()).toEqual([{ kind: "failed", amountSats: AMOUNT, returned }]);
      expect(w.observe()).toEqual([]);
    }
  });

  it("stays quiet while the history has nothing to say", async () => {
    const w = await processingPayment();
    w.bark.history = [];
    await vi.advanceTimersByTimeAsync(10 * NO_MOVEMENT_RELEASE_MS);
    expect(w.observe()).toEqual([]);
    w.bark.history = [movement("successful")];
    expect(w.observe()).toHaveLength(1);
  });

  it("picks up payments pending when the wallet is opened, not ones that ended before", () => {
    const w = makeWallet();
    w.bark.history = [movement("successful", { id: 1, paymentHash: "old" }), movement("pending")];
    expect(w.observe()).toEqual([]);
    w.bark.history = [w.bark.history[0], movement("successful")];
    expect(w.observe()).toEqual([{ kind: "sent", amountSats: AMOUNT }]);
    expect(w.observe()).toEqual([]);
  });

  it("does not let a read from before the verdict bring a reported payment back", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementationOnce(async () => paid);
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "sent" });
    w.bark.history = [movement("pending")];
    expect(w.observe()).toEqual([]);
    w.bark.history = [movement("successful")];
    expect(w.observe()).toEqual([]);
  });

  it("leaves the payment pay() is following to pay(), and still announces the others", async () => {
    const w = makeWallet();
    w.bark.history = [movement("pending", { id: 1, paymentHash: "other", lightningInvoice: "lnbc1other" })];
    w.observe();
    const promise = pay(w.client, invoiceRequest);
    await vi.advanceTimersByTimeAsync(3_000);
    w.bark.history = [{ ...movement("successful"), id: 1, paymentHash: "other" }, movement("pending")];
    expect(w.observe()).toEqual([{ kind: "sent", amountSats: AMOUNT }]);
    w.bark.history = [movement("successful")];
    expect(w.observe()).toEqual([]);
    w.bark.check.mockImplementation(async () => paid);
    expect((await run(promise)).result).toEqual({ kind: "sent" });
    expect(w.observe()).toEqual([]);
  });

  it("announces the verdict of an unknown payment once its movement shows up", async () => {
    const w = makeWallet();
    w.bark.pay.mockImplementation(async () => {
      throw new Error("transport error");
    });
    expect((await run(pay(w.client, invoiceRequest))).result).toEqual({ kind: "unknown" });
    w.bark.history = [movement("pending")];
    expect(w.observe()).toEqual([]);
    w.bark.history = [movement("failed", { createdAt: w.bark.history[0].createdAt })];
    expect(w.observe()).toEqual([{ kind: "failed", amountSats: AMOUNT, returned: true }]);
  });

  it("forgets another wallet's entries when a new wallet is opened", async () => {
    const w = await processingPayment();
    w.bark.history = [movement("successful")];
    expect(lightningPayments.observe("another", w.bark.history, Date.now())).toEqual([]);
    // In-memory-only entries (not persisted in storage) are cleared on wallet switch.
    const w2 = makeWallet();
    w2.bark.history = [movement("pending", { id: 99, paymentHash: "bb".repeat(32) })];
    expect(w2.observe()).toEqual([]);
    lightningPayments.observe("another", [], Date.now());
    w2.bark.history = [movement("successful", { id: 99, paymentHash: "bb".repeat(32) })];
    expect(w2.observe()).toEqual([]);
  });
});

describe("the same payment again", () => {
  const address = "Alice@Example.com";
  const lnurl = (amountSats: number, recipient = address) => ({ lightning: { recipient, amountSats } });
  const fetched = () => vi.fn(async (): Promise<PaymentRequest> => invoiceRequest);

  async function pending() {
    const w = makeWallet();
    await run(pay(w.client, fetched(), lnurl(AMOUNT)));
    return w;
  }

  it("is refused before an invoice is fetched, however the recipient is typed", async () => {
    const w = await pending();
    const prepare = fetched();
    const result = await pay(w.client, prepare, lnurl(AMOUNT, " lightning:ALICE@example.COM"));
    expect(result).toEqual({ kind: "not-sent", reason: { kind: "same-payment" }, beforeStart: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(w.bark.pay).toHaveBeenCalledTimes(1);
  });

  it("lets another amount and another recipient through", async () => {
    for (const options of [lnurl(AMOUNT - 1), lnurl(AMOUNT, "bob@example.com")]) {
      const w = await pending();
      const prepare = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "invoice", invoice: "lnbc1next" }));
      await run(pay(w.client, prepare, options));
      expect(prepare).toHaveBeenCalled();
    }
  });

  it("refuses the same invoice whatever amount is typed: it can be paid only once", async () => {
    const w = await pending();
    const result = await pay(w.client, { kind: "invoice", invoice: INVOICE, amountSats: 1 });
    expect(result).toMatchObject({ kind: "not-sent", reason: { kind: "same-payment" } });
  });

  it.each(["failed", "successful"])("is allowed again once the movement ended as %s", async (status) => {
    const w = await pending();
    w.bark.history = [movement(status)];
    w.observe();
    const prepare = fetched();
    await run(pay(w.client, prepare, lnurl(AMOUNT)));
    expect(prepare).toHaveBeenCalled();
  });

  it("is allowed again after a failure reported by pay() itself", async () => {
    const w = makeWallet();
    w.bark.check.mockImplementationOnce(async () => {
      failInBark(w);
      return gone;
    });
    await run(pay(w.client, fetched(), lnurl(AMOUNT)));
    const prepare = fetched();
    await run(pay(w.client, prepare, lnurl(AMOUNT)));
    expect(prepare).toHaveBeenCalled();
  });

  it("covers a bolt12 offer, also one only the history knows about after a reload", async () => {
    const w = makeWallet();
    w.bark.history = [movement("pending", { lightningOffer: OFFER, lightningInvoice: undefined })];
    w.observe();
    const offer: PaymentRequest = { kind: "offer", offer: OFFER.toUpperCase(), amountSats: AMOUNT };
    expect(await pay(w.client, offer)).toMatchObject({ reason: { kind: "same-payment" } });
    expect(w.bark.pay).not.toHaveBeenCalled();
    expect((await run(pay(w.client, { ...offer, amountSats: 5 }))).result).toMatchObject({ kind: "processing" });
  });

  it("while unknown, refuses until the call is long over and bark has no movement for it", async () => {
    const w = makeWallet();
    let reject!: (e: Error) => void;
    w.bark.pay.mockImplementation(() => new Promise<never>((_resolve, r) => (reject = r)));
    expect((await run(pay(w.client, fetched(), lnurl(AMOUNT)))).result).toEqual({ kind: "unknown" });
    const refused = async () => {
      w.observe();
      const prepare = vi.fn(async (): Promise<PaymentRequest> => {
        throw new Error("stop here");
      });
      await pay(w.client, prepare, lnurl(AMOUNT));
      return prepare.mock.calls.length === 0;
    };
    // The call still runs in the worker: no time limit applies.
    await vi.advanceTimersByTimeAsync(10 * NO_MOVEMENT_RELEASE_MS);
    w.observe();
    expect(await pay(w.client, fetched(), lnurl(AMOUNT))).toMatchObject({ kind: "not-sent" });

    reject(new Error(WORKER_RESTARTED_MESSAGE));
    await vi.advanceTimersByTimeAsync(NO_MOVEMENT_RELEASE_MS - 1);
    expect(await refused()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await refused()).toBe(false);
  });
});

describe("copy", () => {
  it("has short Czech and English texts for the new reasons", () => {
    const en = (s: string) => __I18N_DICT[s] ?? s;
    for (const reason of [
      { kind: "same-payment" },
      { kind: "lightning-failed", returned: true },
      { kind: "lightning-failed", returned: false },
    ] as const) {
      expect(paymentErrorText(reason, en, "en")).not.toMatch(/[áčďéěíňóřšťúůýž]/i);
    }
    expect(paymentErrorText({ kind: "lightning-failed", returned: false }, (s) => s, "cs")).not.toMatch(/vrátil/);
  });

  it("marks only pending Lightning sends for the history", () => {
    expect(isPendingLightningSend(movement("pending"))).toBe(true);
    expect(isPendingLightningSend(movement("successful"))).toBe(false);
    expect(isPendingLightningSend(movement("pending", { subsystemName: "bark.lightning_receive" }))).toBe(false);
  });
});
