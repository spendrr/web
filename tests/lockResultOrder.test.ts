// Integration tests for lockHalt response ordering across real pay(), bark.ts,
// walletWorkerImpl.ts, and lockDrain.ts. Only @secondts/bark/web, storage, and
// the Worker transport are replaced.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LightningSendStatus, OffboardResult } from "@secondts/bark";
import type { EncryptedVault } from "../src/lib/vault/vaultCrypto";

interface FakePayHooks {
  onSendArkoor?: (address: string, amountSats: number) => Promise<number | undefined>;
  onSendOnchain?: (address: string, amountSats: number) => Promise<OffboardResult | undefined>;
  onPayLightningInvoice?: (args: { invoice: string; amountSats?: number; wait?: boolean }) => Promise<LightningSendStatus | undefined>;
  onMaintenance?: () => Promise<void>;
}

interface FakePayState {
  arkCalls: { address: string; amountSats: number }[];
  onchainCalls: { address: string; amountSats: number }[];
  lnCalls: { invoice: string; amountSats?: number; wait?: boolean }[];
  hooks: FakePayHooks;
}

let payState: FakePayState;

function resetPayState(): void {
  payState = { arkCalls: [], onchainCalls: [], lnCalls: [], hooks: {} };
}

vi.mock("@secondts/bark/web", () => ({
  default: async () => {},
  OnchainWallet: {
    default: async () => ({
      tipHeight: async () => 900_000,
      balance: async () => ({ confirmedSats: 100_000, pendingSats: 0, totalSats: 100_000 }),
      sync: async () => 900_000,
      free: () => {},
    }),
  },
  Wallet: {
    openWithOnchain: async () => ({
      fingerprint: () => "fp-lock-order",
      peekAddress: async () => "ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      sendArkoorPayment: async (address: string, amountSats: number) => {
        payState.arkCalls.push({ address, amountSats });
        const out = await payState.hooks.onSendArkoor?.(address, amountSats);
        return out ?? 77;
      },
      sendOnchain: async (address: string, amountSats: number) => {
        payState.onchainCalls.push({ address, amountSats });
        const out = await payState.hooks.onSendOnchain?.(address, amountSats);
        return out ?? ({ txid: "onchain-tx-1" } as unknown as OffboardResult);
      },
      payLightningInvoice: async (args: { invoice: string; amountSats?: number; wait?: boolean }) => {
        payState.lnCalls.push({ ...args });
        const out = await payState.hooks.onPayLightningInvoice?.(args);
        return out ?? ({ type: "paid", payment_hash: "h", preimage: "p" } as unknown as LightningSendStatus);
      },
      maintenance: async () => {
        await payState.hooks.onMaintenance?.();
      },
      reconnectServer: async () => {},
      free: () => {},
    }),
  },
  extractTxFromPsbt: (psbt: string) => `txhex:${psbt}`,
  generateMnemonic: () => "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  validateMnemonic: () => true,
}));

vi.mock("../src/lib/wallet/walletTabLock", () => ({
  WALLET_OPEN_ELSEWHERE: "open elsewhere",
  walletTabLock: { acquire: async () => true, release: () => {}, heldHere: () => true, heldElsewhere: async () => false },
}));

const lsStore = new Map<string, string>();
const idbStores = new Map<string, Map<string, unknown>>();

function makeFakeIndexedDb() {
  const makeReq = (result: unknown) => {
    const req: Record<string, unknown> = { result };
    queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
    return req;
  };
  return {
    open: (dbName: string) => {
      let store = idbStores.get(dbName);
      const isNew = !store;
      if (!store) {
        store = new Map();
        idbStores.set(dbName, store);
      }
      const db = {
        objectStoreNames: { contains: () => true },
        close() {},
        createObjectStore() {
          return { createIndex() {} };
        },
        transaction() {
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              put: (v: unknown, k?: string) => {
                const key = k ?? String((v as { id?: unknown })?.id ?? "val");
                store!.set(key, v);
                return makeReq(key);
              },
              get: (k: string) => makeReq(store!.get(k)),
              delete: (k: string) => {
                store!.delete(k);
                return makeReq(undefined);
              },
              clear: () => {
                store!.clear();
                return makeReq(undefined);
              },
              index: () => ({
                openCursor: () => makeReq(null),
                openKeyCursor: () => makeReq(null),
              }),
            }),
          };
          queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
          return tx;
        },
      };
      const req: Record<string, unknown> = { result: db };
      queueMicrotask(() => {
        if (isNew) (req.onupgradeneeded as (() => void) | undefined)?.();
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
    deleteDatabase: (dbName: string) => {
      idbStores.delete(dbName);
      return makeReq(undefined);
    },
  };
}

let workerSeq = 0;
const msgOwners = new Map<number, WorkerBridge>();
let postedMessages: { id?: number; started?: true; ok?: boolean; result?: unknown; error?: string }[] = [];
let postMessageHook: ((data: { id?: number; started?: true; ok?: boolean; result?: unknown; error?: string }) => void) | null = null;

class WorkerBridge {
  static all: WorkerBridge[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault: () => void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  private ready: Promise<{ handleMessage: (msg: unknown) => void }>;

  constructor() {
    WorkerBridge.all.push(this);
    const id = ++workerSeq;
    this.ready = import(/* @vite-ignore */ `../src/lib/wallet/walletWorkerImpl.ts?lockOrder=${id}`);
  }

  postMessage(msg: { id: number; type: string; [k: string]: unknown }): void {
    if (this.terminated) throw new Error("posted to terminated worker");
    msgOwners.set(msg.id, this);
    void this.ready.then((mod) => {
      if (this.terminated) return;
      mod.handleMessage(msg);
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async (ticks = 12): Promise<void> => {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASS = "correct horse battery staple";

let mainVault: EncryptedVault;

beforeAll(async () => {
  const { encryptMnemonic } = await import("../src/lib/vault/vaultCrypto");
  mainVault = await encryptMnemonic(MNEMONIC, PASS);
}, 30_000);

async function setupEnv() {
  vi.resetModules();
  resetPayState();
  lsStore.clear();
  idbStores.clear();
  msgOwners.clear();
  postedMessages = [];
  postMessageHook = null;
  WorkerBridge.all = [];

  const target = new EventTarget();
  const fakeLocalStorage = {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
    removeItem: (k: string) => void lsStore.delete(k),
    clear: () => lsStore.clear(),
    key: (i: number) => Array.from(lsStore.keys())[i] ?? null,
    get length() {
      return lsStore.size;
    },
  };

  vi.stubGlobal("__APP_VERSION__", "test");
  vi.stubGlobal("localStorage", fakeLocalStorage);
  vi.stubGlobal("indexedDB", makeFakeIndexedDb());
  vi.stubGlobal("Worker", WorkerBridge);
  vi.stubGlobal("window", {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    localStorage: fakeLocalStorage,
    location: { href: "https://spendrr.test/" },
  });
  vi.stubGlobal("self", {
    postMessage: (data: { id?: number; started?: true; ok?: boolean; result?: unknown; error?: string }) => {
      postedMessages.push(data);
      postMessageHook?.(data);
      if (typeof data?.id !== "number") return;
      const owner = msgOwners.get(data.id);
      if (owner && !owner.terminated) owner.onmessage?.({ data });
    },
  });

  const bark = await import("../src/lib/wallet/bark");
  const sendPay = await import("../src/lib/send/pay");
  const vaultCrypto = await import("../src/lib/vault/crypto");

  async function openWallet() {
    vaultCrypto.saveVault(mainVault);
    await bark.prepareSession({ kind: "vault", vault: mainVault, password: PASS });
    return bark.openHeldWallet(false, false);
  }

  return { bark, sendPay, vaultCrypto, openWallet };
}

let env: Awaited<ReturnType<typeof setupEnv>>;

beforeEach(async () => {
  env = await setupEnv();
});

afterEach(async () => {
  for (const w of WorkerBridge.all) w.terminate();
  await flush(10);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("lockHalt delivers completed results before terminating the worker", () => {
  it("returns the real sent result when locking during Ark, on-chain, and Lightning payments", async () => {
    // 1. Ark payment
    let wallet = await env.openWallet();
    let entered = deferred();
    let holdArk = deferred<number | undefined>();
    payState.hooks.onSendArkoor = async () => {
      entered.resolve();
      return holdArk.promise;
    };
    const arkRun = env.sendPay.pay(wallet, { kind: "ark", address: "ark1dest", amountSats: 10_000 });
    await entered.promise;
    let locking = env.bark.closeWallet(wallet);
    await flush(15);
    holdArk.resolve(4242);
    expect(await arkRun).toEqual({ kind: "sent", paymentId: 4242 });
    await locking;

    // 2. On-chain payment
    payState.hooks.onSendArkoor = undefined;
    wallet = await env.openWallet();
    entered = deferred();
    const holdOnchain = deferred<OffboardResult | undefined>();
    payState.hooks.onSendOnchain = async () => {
      entered.resolve();
      return holdOnchain.promise;
    };
    const onchainRun = env.sendPay.pay(wallet, { kind: "onchain", address: "bc1qdest", amountSats: 15_000 });
    await entered.promise;
    locking = env.bark.closeWallet(wallet);
    await flush(15);
    holdOnchain.resolve({ txid: "tx-onchain" } as unknown as OffboardResult);
    expect(await onchainRun).toEqual({ kind: "sent" });
    await locking;

    // 3. Lightning invoice payment
    payState.hooks.onSendOnchain = undefined;
    wallet = await env.openWallet();
    entered = deferred();
    const holdLn = deferred<LightningSendStatus | undefined>();
    payState.hooks.onPayLightningInvoice = async () => {
      entered.resolve();
      return holdLn.promise;
    };
    const lnRun = env.sendPay.pay(wallet, { kind: "invoice", invoice: "lnbc10u1test", amountSats: 1_000 });
    await entered.promise;
    locking = env.bark.closeWallet(wallet);
    await flush(15);
    holdLn.resolve({ type: "paid", payment_hash: "h", preimage: "p" } as unknown as LightningSendStatus);
    expect(await lnRun).toEqual({ kind: "sent" });
    await locking;
  });

  it("is processing, not unknown, when a lock meets a Lightning call that bark answers with inProgress", async () => {
    const wallet = await env.openWallet();
    const entered = deferred();
    const hold = deferred<LightningSendStatus | undefined>();
    payState.hooks.onPayLightningInvoice = async () => {
      entered.resolve();
      return hold.promise;
    };

    const run = env.sendPay.pay(wallet, { kind: "invoice", invoice: "lnbc10u1lock", amountSats: 1_000 });
    await entered.promise;
    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    hold.resolve({
      type: "inProgress",
      send: { paymentHash: "ab".repeat(32), movementId: 4, amountSats: 1_000 },
    } as unknown as LightningSendStatus);

    expect(await run).toEqual({ kind: "processing", paymentHash: "ab".repeat(32), movementId: 4, amountSats: 1_000 });
    await locking;
    expect(payState.lnCalls).toEqual([{ invoice: "lnbc10u1lock", amountSats: 1_000, wait: false }]);
  });

  it("returns the real rejection when a payment fails cleanly during a lock", async () => {
    const wallet = await env.openWallet();
    const entered = deferred();
    const hold = deferred<number | undefined>();
    payState.hooks.onSendArkoor = async () => {
      entered.resolve();
      return hold.promise;
    };

    const payRun = env.sendPay.pay(wallet, { kind: "ark", address: "ark1dest", amountSats: 10_000 });
    await entered.promise;
    const locking = env.bark.closeWallet(wallet);
    await flush(15);

    hold.reject(new Error("insufficient funds for payment"));
    const outcome = await payRun;
    await locking;
    expect(outcome).toEqual({ kind: "not-sent", reason: { kind: "insufficient" }, beforeStart: false });
  });

  it("finishes the running payment with its result and never sends a second queued payment on lock", async () => {
    // 1. Two payments in the worker FIFO queue: first runs, second waits behind it.
    let wallet = await env.openWallet();
    const entered = deferred();
    const holdFirst = deferred<number | undefined>();
    payState.hooks.onSendArkoor = async () => {
      entered.resolve();
      return holdFirst.promise;
    };

    const first = env.sendPay.pay(wallet, { kind: "ark", address: "ark1first", amountSats: 5_000 });
    await entered.promise;
    // Second payment queued directly on the worker behind the running first payment.
    const second = wallet.sendOnchain("bc1qsecond", 6_000);
    const secondErr = second.catch((e: unknown) => e);
    await flush(10);

    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    holdFirst.resolve(99);

    await locking;
    await flush(10);
    expect(await first).toEqual({ kind: "sent", paymentId: 99 });
    expect((await secondErr) as Error).toMatchObject({ message: env.bark.WALLET_LOCKED_MESSAGE });
    expect(env.bark.hasCallStarted(second)).toBe(false);
    expect(payState.arkCalls).toHaveLength(1);
    expect(payState.onchainCalls).toEqual([]);

    // 2. A pay() call queued behind a running must-finish call is never sent on lock.
    payState.hooks.onSendArkoor = undefined;
    wallet = await env.openWallet();
    const maintEntered = deferred();
    const maintHold = deferred();
    payState.hooks.onMaintenance = async () => {
      maintEntered.resolve();
      return maintHold.promise;
    };
    const maintRun = wallet.maintenance();
    await maintEntered.promise;
    const queuedPay = env.sendPay.pay(wallet, { kind: "ark", address: "ark1queued", amountSats: 5_000 });
    await flush(10);

    const locking2 = env.bark.closeWallet(wallet);
    await flush(15);
    maintHold.resolve();

    await locking2;
    await flush(10);
    await expect(maintRun).resolves.toBeUndefined();
    expect(await queuedPay).toEqual({ kind: "not-sent", reason: { kind: "locked" }, beforeStart: true });
    expect(payState.arkCalls).toHaveLength(1);
  });

  it("delivers non-queued lockHalt.track results (chatNsec, limits) before lockHalt posts its ack", async () => {
    const wallet = await env.openWallet();
    const w = WorkerBridge.all.at(-1)!;
    postedMessages = [];

    // exportChatNsec runs PBKDF2 inside lockHalt.track outside the FIFO queue.
    const nsecRun = env.bark.exportChatNsec({ vault: mainVault, password: PASS });
    const limitsRun = env.bark.getSpendLimits();
    const locking = env.bark.closeWallet(wallet);

    const [nsec, limits] = await Promise.all([nsecRun, limitsRun]);
    await locking;
    expect(w.terminated).toBe(true);
    expect(nsec.startsWith("nsec1")).toBe(true);
    expect(limits).toBeDefined();

    // Every non-queued tracked response must be posted strictly BEFORE lockHalt's ack.
    const replies = postedMessages.filter((m) => m.ok === true);
    const nsecIdx = replies.findIndex((m) => m.result === nsec);
    const limitsIdx = replies.findIndex((m) => m.result === limits);
    const haltIdx = replies.findIndex((m) => m.result === undefined);
    expect(nsecIdx).toBeGreaterThanOrEqual(0);
    expect(limitsIdx).toBeGreaterThanOrEqual(0);
    expect(haltIdx).toBeGreaterThan(nsecIdx);
    expect(haltIdx).toBeGreaterThan(limitsIdx);
  });

  it("never hangs lockHalt even when posting the completed call response throws", async () => {
    const wallet = await env.openWallet();
    const w = WorkerBridge.all.at(-1)!;
    const entered = deferred();
    const hold = deferred<number | undefined>();
    payState.hooks.onSendArkoor = async () => {
      entered.resolve();
      return hold.promise;
    };

    const rawPay = wallet.sendArkoorPayment("ark1dest", 5_000);
    const paySettled = rawPay.catch((e: unknown) => e);
    await entered.promise;

    // Simulate DataCloneError when worker tries to post the payment's result.
    let threwOnce = false;
    postMessageHook = (data) => {
      if (data.ok === true && data.result === 123 && !threwOnce) {
        threwOnce = true;
        throw new Error("DataCloneError");
      }
    };

    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    expect(w.terminated).toBe(false);

    hold.resolve(123);
    await locking;
    expect(w.terminated).toBe(true);
    expect((await paySettled) as Error).toMatchObject({ message: "DataCloneError" });
  });
});
