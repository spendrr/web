// Real bark.ts talking to real walletWorkerImpl.ts over a fake Worker; only
// the WASM SDK is mocked. Covers queued payment withdrawal, start-relative
// screen timeouts, the fixed 4-minute running payment ceiling, limits
// preservation, lock, and worker restart across all four payment methods.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/wallet/walletTabLock", () => ({
  WALLET_OPEN_ELSEWHERE: "open elsewhere",
  walletTabLock: { acquire: async () => true, release: () => {}, heldHere: () => true, heldElsewhere: async () => false },
}));

const limitsStoreRecords = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/wallet/limitsStorage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/wallet/limitsStorage")>();
  return {
    ...actual,
    createIdbLimitsStore: (walletId: string) => ({
      load: async () => {
        const rec = limitsStoreRecords.get(walletId);
        return rec ? { kind: "ok" as const, record: structuredClone(rec) } : { kind: "none" as const };
      },
      save: async (rec: unknown) => {
        limitsStoreRecords.set(walletId, structuredClone(rec));
      },
    }),
  };
});

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sdk = vi.hoisted(() => ({
  syncImpl: async () => {},
  maintenanceImpl: async () => {},
  balanceImpl: async () => ({ spendableSats: 500_000, pendingInRoundSats: 0, pendingExitSats: 0, pendingBoardSats: 0 }),
  onchainSyncImpl: async () => 0,
  sendArkoorImpl: async () => 42,
  sendOnchainImpl: async () => ({ txid: "tx1" }),
  payLnInvoiceImpl: async () => ({ type: "succeeded" }),
  payLnOfferImpl: async () => ({ type: "succeeded" }),
  calls: {
    sendArkoorPayment: 0,
    sendOnchain: 0,
    payLightningInvoice: 0,
    payLightningOffer: 0,
    balance: 0,
    onchainSync: 0,
  },
}));

vi.mock("@secondts/bark/web", () => ({
  default: async () => ({}),
  OnchainWallet: {
    default: async () => ({
      sync: async () => {
        sdk.calls.onchainSync++;
        return sdk.onchainSyncImpl();
      },
      newAddress: async () => "bc1qtest",
      free: () => {},
    }),
  },
  Wallet: {
    openWithOnchain: async () => ({
      fingerprint: () => "f00d",
      peekAddress: async () => "ark1wallet",
      sync: async () => sdk.syncImpl(),
      maintenance: async () => sdk.maintenanceImpl(),
      balance: async () => {
        sdk.calls.balance++;
        return sdk.balanceImpl();
      },
      sendArkoorPayment: async (..._args: unknown[]) => {
        sdk.calls.sendArkoorPayment++;
        return sdk.sendArkoorImpl();
      },
      sendOnchain: async (..._args: unknown[]) => {
        sdk.calls.sendOnchain++;
        return sdk.sendOnchainImpl();
      },
      payLightningInvoice: async (..._args: unknown[]) => {
        sdk.calls.payLightningInvoice++;
        return sdk.payLnInvoiceImpl();
      },
      payLightningOffer: async (..._args: unknown[]) => {
        sdk.calls.payLightningOffer++;
        return sdk.payLnOfferImpl();
      },
      reconnectServer: async () => {},
      free: () => {},
    }),
  },
  extractTxFromPsbt: () => "",
  generateMnemonic: () => "",
  validateMnemonic: () => true,
}));

import {
  PAYMENT_NOT_STARTED,
  SPEND_AUTH_FAILED,
  WALLET_LOCKED_MESSAGE,
} from "../src/lib/wallet/walletSession";
import { ONCHAIN_SYNC_TIMEOUT_MS, SEND_WATCHDOG_MS, isWalletCallTimeout } from "../src/lib/wallet/walletCall";
import { PAYMENT_DEADLINE_MS, PAYMENT_QUEUE_WAIT_MS } from "../src/lib/wallet/workerWatchdog";
import { encryptMnemonic } from "../src/lib/vault/vaultCrypto";

const SEED = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery";

type WorkerMsg = Record<string, unknown>;
type Reply = { id: number; ok?: boolean; result?: unknown; error?: string; started?: true };

let bark: typeof import("../src/lib/wallet/bark");
let workers: FakeWorker[] = [];
const currentWorker = () => workers[workers.length - 1];

// Optional hooks per test to inspect or delay traffic between bark.ts and walletWorkerImpl.ts.
let onClientPost: ((msg: WorkerMsg, deliver: () => void) => void) | null = null;
let onWorkerReply: ((reply: Reply, deliver: () => void) => void) | null = null;

class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  posted: WorkerMsg[] = [];
  replies: Reply[] = [];
  implPromise: Promise<typeof import("../src/lib/wallet/walletWorkerImpl")>;

  constructor() {
    workers.push(this);
    // Load a fresh worker module instance on worker restart / lock replacement.
    this.implPromise = loadFreshWorkerImpl();
  }

  postMessage(msg: unknown): void {
    if (this.terminated) return;
    const copy = structuredClone(msg) as WorkerMsg;
    if (copy.type === "netProbe" && typeof copy.probeId === "number") {
      queueMicrotask(() => {
        if (!this.terminated) this.onmessage?.({ data: { netProbe: copy.probeId, mempool: true, ark: true } });
      });
      return;
    }
    this.posted.push(copy);
    const deliver = () => {
      if (this.terminated) return;
      void this.implPromise.then((m) => {
        if (this.terminated) return;
        setActiveWorker(this);
        m.handleMessage(copy as never);
      });
    };
    if (onClientPost) onClientPost(copy, deliver);
    else deliver();
  }

  terminate(): void {
    this.terminated = true;
  }
}

let activeWorker: FakeWorker | null = null;
function setActiveWorker(w: FakeWorker): void {
  activeWorker = w;
}

async function loadFreshWorkerImpl(): Promise<typeof import("../src/lib/wallet/walletWorkerImpl")> {
  // Each Worker instance in a browser gets fresh module state.
  vi.resetModules();
  return import("../src/lib/wallet/walletWorkerImpl");
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function resetSdk(): void {
  sdk.syncImpl = async () => {};
  sdk.maintenanceImpl = async () => {};
  sdk.balanceImpl = async () => ({ spendableSats: 500_000, pendingInRoundSats: 0, pendingExitSats: 0, pendingBoardSats: 0 });
  sdk.onchainSyncImpl = async () => 0;
  sdk.sendArkoorImpl = async () => 42;
  sdk.sendOnchainImpl = async () => ({ txid: "tx1" });
  sdk.payLnInvoiceImpl = async () => ({ type: "succeeded" });
  sdk.payLnOfferImpl = async () => ({ type: "succeeded" });
  sdk.calls.sendArkoorPayment = 0;
  sdk.calls.sendOnchain = 0;
  sdk.calls.payLightningInvoice = 0;
  sdk.calls.payLightningOffer = 0;
  sdk.calls.balance = 0;
  sdk.calls.onchainSync = 0;
}

type PayKind = "sendArkoorPayment" | "sendOnchain" | "payLightningInvoice" | "payLightningOffer";

function invokePayment(
  wallet: Awaited<ReturnType<typeof unlock>>,
  kind: PayKind,
  amountSats = 5_000,
): Promise<unknown> {
  switch (kind) {
    case "sendArkoorPayment":
      return wallet.sendArkoorPayment("ark1recipient", amountSats);
    case "sendOnchain":
      return wallet.sendOnchain("bc1qrecipient", amountSats);
    case "payLightningInvoice":
      return wallet.payLightningInvoice({ invoice: "lnbc10n1fake", amountSats, wait: true });
    case "payLightningOffer":
      return wallet.payLightningOffer({ offer: "lno1fake", amountSats, wait: true });
  }
}

async function unlock(source?: import("../src/lib/wallet/walletSession").PrepareSource) {
  await bark.prepareSession(source ?? { kind: "mnemonic", mnemonic: SEED });
  return bark.openHeldWallet();
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  limitsStoreRecords.clear();
  workers = [];
  activeWorker = null;
  onClientPost = null;
  onWorkerReply = null;
  resetSdk();

  const target = new EventTarget();
  vi.stubGlobal("window", {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    location: { href: "https://spendrr.test/" },
  });
  vi.stubGlobal("self", {
    postMessage: (data: Reply) => {
      const owner = activeWorker ?? currentWorker();
      if (!owner || owner.terminated) return;
      owner.replies.push(data);
      const deliver = () => {
        if (owner.terminated) return;
        queueMicrotask(() => {
          if (!owner.terminated) owner.onmessage?.({ data });
        });
      };
      if (onWorkerReply) onWorkerReply(data, deliver);
      else deliver();
    },
  });
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/favicon.svg") return new Response(null, { status: 200, headers: { "content-type": "image/svg+xml" } });
    return new Response(null, { status: 404 });
  });
  vi.resetModules();
  bark = await import("../src/lib/wallet/bark");
});

afterEach(() => {
  bark.setWorkerLostHandler(null);
  for (const w of workers) w.terminate();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("queued payment withdrawal", () => {
  it.each<PayKind>(["sendArkoorPayment", "sendOnchain", "payLightningInvoice", "payLightningOffer"])(
    "withdraws %s when the queue stays blocked past 60s and never calls the SDK even after release",
    async (kind) => {
      const wallet = await unlock();
      const pop = bark.pushWorkerWatchdogOverride(ONCHAIN_SYNC_TIMEOUT_MS);
      try {
        const gate = deferred<number>();
        sdk.onchainSyncImpl = () => gate.promise;

        const blocker = wallet.onchainWallet.sync();
        await flushMicrotasks();

        const pay = bark.awaitPayment(invokePayment(wallet, kind, 5_000));
        const outcome = pay.then(
          () => ({ ok: true as const }),
          (e: unknown) => ({ ok: false as const, error: e }),
        );

        // At 59s it is still queued, not withdrawn.
        await vi.advanceTimersByTimeAsync(PAYMENT_QUEUE_WAIT_MS - 1_000);
        expect(sdk.calls[kind]).toBe(0);

        // At 60s the client asks the worker to withdraw it; the worker confirms immediately.
        await vi.advanceTimersByTimeAsync(1_000);
        const result = await outcome;
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error).toBeInstanceOf(Error);
          expect((result.error as Error).message).toBe(PAYMENT_NOT_STARTED);
          expect(bark.isPaymentOutcomeUnknown(result.error)).toBe(false);
        }

        // Release the queue and let everything drain: SDK must never be called.
        gate.resolve(0);
        await blocker;
        await flushMicrotasks();
        expect(sdk.calls[kind]).toBe(0);

        // No "started" notice was ever posted for the withdrawn payment id.
        const payPost = currentWorker().posted.find((m) => m.type === "call" && m.method === kind);
        expect(payPost).toBeDefined();
        const startedForPay = currentWorker().replies.filter((r) => r.id === payPost!.id && r.started);
        expect(startedForPay).toHaveLength(0);
      } finally {
        pop();
      }
    },
  );

  it("does not charge unauthorized cap, hard limit, or check password for a withdrawn payment", async () => {
    const vault = await encryptMnemonic(SEED, PASSWORD);
    const wallet = await unlock({ kind: "vault", vault, password: PASSWORD });

    // Set a hard daily limit of 200k sats (tightening requires no password; noPasswordSats follows down to 200k).
    const setRes = await bark.changeSpendLimits({ kind: "hard", sats: 200_000 });
    expect(setRes.ok).toBe(true);

    // Sub-threshold payments (150k each, cap and hard limit are 200k): withdraw two, plus a large one
    // with a WRONG password queued behind a legitimately slow on-chain sync. None may charge limits or run password auth.
    const pop = bark.pushWorkerWatchdogOverride(ONCHAIN_SYNC_TIMEOUT_MS);
    try {
      const gate = deferred<number>();
      sdk.onchainSyncImpl = () => gate.promise;
      const blocker = wallet.onchainWallet.sync();
      await flushMicrotasks();

      const p1 = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 150_000)).catch((e: unknown) => e);
      const p2 = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 150_000)).catch((e: unknown) => e);
      const pLarge = bark
        .awaitPayment(wallet.withAuth({ vault, password: "wrong" }).sendArkoorPayment("ark1r", 300_000))
        .catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(PAYMENT_QUEUE_WAIT_MS);
      expect(((await p1) as Error).message).toBe(PAYMENT_NOT_STARTED);
      expect(((await p2) as Error).message).toBe(PAYMENT_NOT_STARTED);
      const largeErr = (await pLarge) as Error;
      expect(largeErr.message).toBe(PAYMENT_NOT_STARTED);
      expect(largeErr.message).not.toBe(SPEND_AUTH_FAILED);

      gate.resolve(0);
      await blocker;
      await flushMicrotasks();
      expect(sdk.calls.sendArkoorPayment).toBe(0);

      // Hard daily limit must still have all 200k remaining, and a 150k payment succeeds without password.
      const statusBefore = await bark.getSpendLimits();
      expect(statusBefore.hardRemainingSats).toBe(200_000);

      sdk.onchainSyncImpl = async () => 0;
      await expect(bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 150_000))).resolves.toBe(42);
      expect(sdk.calls.sendArkoorPayment).toBe(1);

      const statusAfter = await bark.getSpendLimits();
      expect(statusAfter.hardRemainingSats).toBe(50_000);
    } finally {
      pop();
    }
  });

  it("sends exactly one payment on retry after withdrawal", async () => {
    const wallet = await unlock();
    const pop = bark.pushWorkerWatchdogOverride(ONCHAIN_SYNC_TIMEOUT_MS);
    try {
      const gate = deferred<number>();
      sdk.onchainSyncImpl = () => gate.promise;

      const blocker = wallet.onchainWallet.sync();
      await flushMicrotasks();

      const first = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 10_000)).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(PAYMENT_QUEUE_WAIT_MS);
      expect(((await first) as Error).message).toBe(PAYMENT_NOT_STARTED);

      gate.resolve(0);
      await blocker;
      await flushMicrotasks();
      expect(sdk.calls.sendArkoorPayment).toBe(0);

      sdk.onchainSyncImpl = async () => 0;
      await expect(bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 10_000))).resolves.toBe(42);
      expect(sdk.calls.sendArkoorPayment).toBe(1);
    } finally {
      pop();
    }
  });
});

describe("withdrawal timing races and invalid targets", () => {
  it("withdraws cleanly just before start: one PAYMENT_NOT_STARTED result, SDK never called", async () => {
    const wallet = await unlock();
    const gate = deferred<void>();
    sdk.syncImpl = () => gate.promise;
    const blocker = wallet.sync();
    await flushMicrotasks();

    const pay = wallet.sendArkoorPayment("ark1r", 5_000).catch((e: unknown) => e);
    await flushMicrotasks();
    const payPost = currentWorker().posted.find((m) => m.type === "call" && m.method === "sendArkoorPayment")!;

    // Withdraw immediately before the blocker resolves.
    currentWorker().postMessage({ type: "withdrawPayment", targetId: payPost.id });
    gate.resolve(undefined);
    await blocker;
    await flushMicrotasks();

    expect(((await pay) as Error).message).toBe(PAYMENT_NOT_STARTED);
    expect(sdk.calls.sendArkoorPayment).toBe(0);
    const finals = currentWorker().replies.filter((r) => r.id === payPost.id && !r.started);
    expect(finals).toHaveLength(1);
  });

  it("ignores withdrawal arriving just after start (even if started ack has not reached client yet)", async () => {
    const wallet = await unlock();
    const payGate = deferred<number>();
    sdk.sendArkoorImpl = () => payGate.promise;

    // Hold the "started" ack in transit so the client's 60s withdraw timer still fires after the worker started.
    let releaseStarted: (() => void) | null = null;
    let payId = -1;
    onWorkerReply = (reply, deliver) => {
      if (reply.started && reply.id === payId) {
        releaseStarted = deliver;
        return;
      }
      deliver();
    };

    const payPromise = wallet.sendArkoorPayment("ark1r", 5_000);
    const wrapped = bark.awaitPayment(payPromise);
    payId = currentWorker().posted.find((m) => m.type === "call" && m.method === "sendArkoorPayment")!.id as number;
    await flushMicrotasks();

    // SDK is already running, but client has not seen "started" yet.
    expect(sdk.calls.sendArkoorPayment).toBe(1);
    expect(releaseStarted).not.toBeNull();

    // 60s passes: client sends withdrawPayment, worker ignores it, client keeps waiting.
    await vi.advanceTimersByTimeAsync(PAYMENT_QUEUE_WAIT_MS);
    await flushMicrotasks();
    expect(currentWorker().posted.some((m) => m.type === "withdrawPayment" && m.targetId === payId)).toBe(true);

    // Neither PAYMENT_NOT_STARTED nor timeout occurred.
    let settled = false;
    void wrapped.then(
      () => (settled = true),
      () => (settled = true),
    );
    await flushMicrotasks();
    expect(settled).toBe(false);

    // Now the delayed "started" arrives, followed by the real result.
    releaseStarted!();
    await flushMicrotasks();
    payGate.resolve(99);
    await expect(wrapped).resolves.toBe(99);
    expect(sdk.calls.sendArkoorPayment).toBe(1);
    const finals = currentWorker().replies.filter((r) => r.id === payId && !r.started);
    expect(finals).toHaveLength(1);
    expect(finals[0].ok).toBe(true);
  });

  it("never returns PAYMENT_NOT_STARTED when a started payment later fails in the SDK", async () => {
    const wallet = await unlock();
    const payGate = deferred<number>();
    sdk.sendArkoorImpl = () => payGate.promise;

    const pay = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 5_000)).catch((e: unknown) => e);
    await flushMicrotasks();
    const payId = currentWorker().posted.find((m) => m.type === "call" && m.method === "sendArkoorPayment")!.id as number;

    // Withdrawal after start must be ignored.
    currentWorker().postMessage({ type: "withdrawPayment", targetId: payId });
    await flushMicrotasks();
    payGate.reject(new Error("insufficient funds"));
    const err = (await pay) as Error;
    expect(err.message).toBe("insufficient funds");
    expect(err.message).not.toBe(PAYMENT_NOT_STARTED);
  });

  it("ignores withdrawal after completion, on reads, on unknown ids, and on duplicate withdrawal", async () => {
    const wallet = await unlock();

    // 1. After completion: no extra reply.
    await expect(wallet.sendArkoorPayment("ark1r", 5_000)).resolves.toBe(42);
    const doneId = currentWorker().posted.find((m) => m.type === "call" && m.method === "sendArkoorPayment")!.id as number;
    const beforeCount = currentWorker().replies.length;
    currentWorker().postMessage({ type: "withdrawPayment", targetId: doneId });
    await flushMicrotasks();
    expect(currentWorker().replies.length).toBe(beforeCount);

    // 2. Non-payment reads queued behind a blocker cannot be withdrawn.
    const gate = deferred<void>();
    sdk.syncImpl = () => gate.promise;
    const blocker = wallet.sync();
    await flushMicrotasks();

    const balPromise = wallet.balance();
    const onchainPromise = wallet.onchainWallet.sync();
    const payPromise = wallet.sendArkoorPayment("ark1r", 5_000).catch((e: unknown) => e);
    await flushMicrotasks();

    const balId = currentWorker().posted.find((m) => m.type === "call" && m.method === "balance")!.id as number;
    const onchainId = currentWorker().posted.find((m) => m.type === "call" && m.target === "onchain")!.id as number;
    const queuedPayId = [...currentWorker().posted]
      .reverse()
      .find((m) => m.type === "call" && m.method === "sendArkoorPayment")!.id as number;

    // Attempt to withdraw reads, unknown id, foreign type, and duplicate withdraw on the queued payment.
    currentWorker().postMessage({ type: "withdrawPayment", targetId: balId });
    currentWorker().postMessage({ type: "withdrawPayment", targetId: onchainId });
    currentWorker().postMessage({ type: "withdrawPayment", targetId: 999_999 });
    currentWorker().postMessage({ type: "withdrawPayment", targetId: "not-a-number" });
    currentWorker().postMessage({ type: "withdrawPayment", targetId: queuedPayId });
    currentWorker().postMessage({ type: "withdrawPayment", targetId: queuedPayId });
    await flushMicrotasks();

    // Only one reply for queuedPayId; none for the reads yet.
    expect(currentWorker().replies.filter((r) => r.id === queuedPayId && !r.started)).toHaveLength(1);
    expect(((await payPromise) as Error).message).toBe(PAYMENT_NOT_STARTED);

    gate.resolve(undefined);
    await blocker;
    await expect(balPromise).resolves.toMatchObject({ spendableSats: 500_000 });
    await expect(onchainPromise).resolves.toBe(0);
    expect(sdk.calls.balance).toBe(1);
    expect(sdk.calls.onchainSync).toBe(1);
    // Only the very first payment (before the blocker) called the SDK.
    expect(sdk.calls.sendArkoorPayment).toBe(1);
  });
});

describe("start-relative screen timeout and fixed 4-minute running ceiling", () => {
  it("waits the full 3 min from started when a payment starts after 50s in the queue", async () => {
    const wallet = await unlock();
    const syncGate = deferred<void>();
    const payGate = deferred<number>();
    sdk.syncImpl = () => syncGate.promise;
    sdk.sendArkoorImpl = () => payGate.promise;

    const blocker = wallet.sync();
    await flushMicrotasks();

    let settled: { ok: boolean; err?: unknown } | null = null;
    const pay = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 5_000)).then(
      () => (settled = { ok: true }),
      (err: unknown) => (settled = { ok: false, err }),
    );

    // Wait 50s (under the 60s withdrawal limit), then let the payment start.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(settled).toBeNull();
    syncGate.resolve(undefined);
    await blocker;
    await flushMicrotasks();
    expect(sdk.calls.sendArkoorPayment).toBe(1);

    // 130s later (180s since call, only 130s since started): still waiting!
    await vi.advanceTimersByTimeAsync(SEND_WATCHDOG_MS - 50_000);
    await flushMicrotasks();
    expect(settled).toBeNull();

    // 179s since started: still waiting!
    await vi.advanceTimersByTimeAsync(49_000);
    await flushMicrotasks();
    expect(settled).toBeNull();

    // 180s (full 3 min) since started: screen timeout fires.
    await vi.advanceTimersByTimeAsync(1_000);
    await pay;
    expect(settled?.ok).toBe(false);
    expect(isWalletCallTimeout(settled?.err)).toBe(true);
    expect(bark.isPaymentOutcomeUnknown(settled?.err)).toBe(true);
  });

  it.each<PayKind>(["sendArkoorPayment", "sendOnchain", "payLightningInvoice", "payLightningOffer"])(
    "holds running %s to 4 min even under a 20-min shared override, while other calls keep 20 min",
    async (kind) => {
      const wallet = await unlock();
      const lostReasons: string[] = [];
      bark.setWorkerLostHandler((reason) => lostReasons.push(reason));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const pop = bark.pushWorkerWatchdogOverride(ONCHAIN_SYNC_TIMEOUT_MS);
      try {
        // 1. A running non-payment call keeps the 20-min override (still alive past 4 min).
        const balGate = deferred<{ spendableSats: number; pendingInRoundSats: number; pendingExitSats: number; pendingBoardSats: number }>();
        sdk.balanceImpl = () => balGate.promise;
        const bal = wallet.balance();
        await flushMicrotasks();

        await vi.advanceTimersByTimeAsync(PAYMENT_DEADLINE_MS + 60_000);
        expect(lostReasons).toHaveLength(0);
        balGate.resolve({ spendableSats: 1, pendingInRoundSats: 0, pendingExitSats: 0, pendingBoardSats: 0 });
        await expect(bal).resolves.toMatchObject({ spendableSats: 1 });

        // 2. A running payment under the same 20-min override resets the worker at exactly 4 min.
        sdk.sendArkoorImpl = () => new Promise<number>(() => {});
        sdk.sendOnchainImpl = () => new Promise<{ txid: string }>(() => {});
        sdk.payLnInvoiceImpl = () => new Promise<{ type: string }>(() => {});
        sdk.payLnOfferImpl = () => new Promise<{ type: string }>(() => {});
        const pay = invokePayment(wallet, kind, 5_000).catch((e: unknown) => e);
        await flushMicrotasks();
        expect(sdk.calls[kind]).toBe(1);

        await vi.advanceTimersByTimeAsync(PAYMENT_DEADLINE_MS - 1_000);
        expect(lostReasons).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1_000);
        const err = (await pay) as Error;
        expect(lostReasons).toHaveLength(1);
        expect(err.message).toBe(bark.WORKER_RESTARTED_MESSAGE);
        expect(bark.isPaymentOutcomeUnknown(err)).toBe(true);
      } finally {
        pop();
      }
    },
  );
});

describe("lock and worker restart with queued and running payments", () => {
  it("locking with a queued payment behind a cuttable sync drops it without calling SDK", async () => {
    const wallet = await unlock();
    const onchainGate = deferred<number>();
    sdk.onchainSyncImpl = () => onchainGate.promise;

    const blocker = wallet.onchainWallet.sync().catch(() => {});
    await flushMicrotasks();

    const rawPay = wallet.sendArkoorPayment("ark1r", 5_000);
    expect(bark.hasCallStarted(rawPay)).toBe(false);
    const pay = bark.awaitPayment(rawPay).catch((e: unknown) => e);
    await flushMicrotasks();
    expect(bark.hasCallStarted(rawPay)).toBe(false);

    await bark.closeWallet(wallet);
    await blocker;
    const err = (await pay) as Error;
    expect(err.message).toBe(WALLET_LOCKED_MESSAGE);
    expect(bark.hasCallStarted(rawPay)).toBe(false);
    expect(sdk.calls.sendArkoorPayment).toBe(0);
  });

  it("locking with a queued payment behind a non-cuttable maintenance drops the payment without calling SDK", async () => {
    const wallet = await unlock();
    const maintGate = deferred<void>();
    let maintFinished = false;
    sdk.maintenanceImpl = async () => {
      await maintGate.promise;
      maintFinished = true;
    };

    const blocker = wallet.maintenance().catch(() => {});
    await flushMicrotasks();

    const pay = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 5_000)).catch((e: unknown) => e);
    await flushMicrotasks();

    const workerBefore = currentWorker();
    let lockDone = false;
    const locking = bark.closeWallet(wallet).then(() => (lockDone = true));
    await flushMicrotasks();
    expect(lockDone).toBe(false);
    expect(workerBefore.terminated).toBe(false);

    maintGate.resolve(undefined);
    await locking;
    await blocker;
    expect(maintFinished).toBe(true);
    expect(lockDone).toBe(true);
    expect(workerBefore.terminated).toBe(true);
    expect(((await pay) as Error).message).toBe(WALLET_LOCKED_MESSAGE);
    expect(sdk.calls.sendArkoorPayment).toBe(0);
  });

  it("locking with a running payment waits for it to finish before terminating the worker", async () => {
    const wallet = await unlock();
    const payGate = deferred<number>();
    let payFinished = false;
    sdk.sendArkoorImpl = async () => {
      const id = await payGate.promise;
      payFinished = true;
      return id;
    };

    const rawPay = wallet.sendArkoorPayment("ark1r", 5_000);
    const pay = bark.awaitPayment(rawPay).catch(() => {});
    await flushMicrotasks();
    expect(sdk.calls.sendArkoorPayment).toBe(1);
    expect(bark.hasCallStarted(rawPay)).toBe(true);

    const workerBefore = currentWorker();
    let lockDone = false;
    const locking = bark.closeWallet(wallet).then(() => (lockDone = true));
    await flushMicrotasks();
    expect(lockDone).toBe(false);
    expect(workerBefore.terminated).toBe(false);

    payGate.resolve(77);
    await locking;
    await pay;
    expect(payFinished).toBe(true);
    expect(lockDone).toBe(true);
    expect(workerBefore.terminated).toBe(true);
  });

  it("worker restart leaves a queued payment without started as unknown (not PAYMENT_NOT_STARTED)", async () => {
    const wallet = await unlock();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const gate = deferred<void>();
    sdk.syncImpl = () => gate.promise;
    const blocker = wallet.sync().catch(() => {});
    await flushMicrotasks();

    const pay = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 5_000)).catch((e: unknown) => e);
    await flushMicrotasks();

    // Simulate worker crash / restart before "started" ever arrived for the payment.
    currentWorker().onerror?.({ preventDefault: () => {}, message: "boom" } as ErrorEvent);
    await blocker;

    const err = (await pay) as Error;
    expect(err.message).toBe(bark.WORKER_RESTARTED_MESSAGE);
    expect(bark.isPaymentOutcomeUnknown(err)).toBe(true);
  });

  it("worker restart leaves a running payment as unknown", async () => {
    const wallet = await unlock();
    vi.spyOn(console, "error").mockImplementation(() => {});
    sdk.sendArkoorImpl = () => new Promise<number>(() => {});

    const pay = bark.awaitPayment(wallet.sendArkoorPayment("ark1r", 5_000)).catch((e: unknown) => e);
    await flushMicrotasks();
    expect(sdk.calls.sendArkoorPayment).toBe(1);

    currentWorker().onerror?.({ preventDefault: () => {}, message: "boom" } as ErrorEvent);
    const err = (await pay) as Error;
    expect(err.message).toBe(bark.WORKER_RESTARTED_MESSAGE);
    expect(bark.isPaymentOutcomeUnknown(err)).toBe(true);
  });

  it("pay() refuses to send after lock and re-unlock during prepare, including with another wallet", async () => {
    const { pay: runPay } = await import("../src/lib/send/pay");
    const OTHER_SEED = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

    for (const nextSeed of [SEED, OTHER_SEED]) {
      const wallet = await unlock({ kind: "mnemonic", mnemonic: SEED });
      const prepareGate = deferred<{ kind: "ark"; address: string; amountSats: number }>();

      const pending = runPay(wallet, () => prepareGate.promise);
      await flushMicrotasks();

      // Lock and re-unlock (same wallet or a different wallet) while prepare is pending.
      await bark.closeWallet(wallet);
      const nextWallet = await unlock({ kind: "mnemonic", mnemonic: nextSeed });

      prepareGate.resolve({ kind: "ark", address: "ark1r", amountSats: 5_000 });
      expect(await pending).toEqual({ kind: "not-sent", reason: { kind: "locked" }, beforeStart: true });
      expect(sdk.calls.sendArkoorPayment).toBe(0);

      await bark.closeWallet(nextWallet);
    }
  });
});
