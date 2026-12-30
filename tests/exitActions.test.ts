// Emergency exit tests running the real exitActions, bark client, wallet worker
// implementation, exitLocks, exitModel, emergencyExit, and vault crypto modules.
// Only the WASM SDK (@secondts/bark/web) and browser storage (localStorage,
// indexedDB, Worker transport) are replaced.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExitCancelResult, ExitClaimTransaction, ExitVtxo, Movement, RoundState, Vtxo } from "@secondts/bark";
import type { EncryptedVault } from "../src/lib/vault/vaultCrypto";

// --- Fake in-memory @secondts/bark/web state & fault hooks ------------------

type ExitTxState = Extract<ExitVtxo["state"], { type: "processing" }>["transactions"][number];

interface FakeBarkHooks {
  onVtxos?: () => Promise<Vtxo[] | undefined>;
  onPendingRoundInputVtxos?: () => Promise<Vtxo[] | undefined>;
  onStartExitForVtxo?: (id: string) => Promise<void>;
  onLockVtxos?: (ids: string[], holder: { type: string; id: string | number }) => Promise<void>;
  onCancelExit?: (id: string) => Promise<ExitCancelResult | undefined>;
  onDrainExits?: (args: { vtxoIds?: string[]; address: string }) => Promise<ExitClaimTransaction | undefined>;
  onSignExitClaimInputs?: (psbtBase64: string) => Promise<string | undefined>;
  onExtractTxFromPsbt?: (psbtBase64: string) => string | undefined;
  onBroadcastTx?: (txHex: string) => Promise<string | undefined>;
  onProgressExits?: (args: Record<string, unknown>) => Promise<{ vtxoId: string; error?: string }[] | undefined>;
}

interface FakeBarkState {
  vtxos: Map<string, Vtxo>;
  exits: Map<string, ExitVtxo>;
  pendingRoundInputIds: Set<string>;
  pendingRoundStates: RoundState[];
  history: Movement[];
  tipHeight: number;
  drainCalls: { vtxoIds?: string[]; address: string; drainAll?: boolean }[];
  signCalls: string[];
  broadcastCalls: string[];
  startCalls: string[];
  cancelCalls: string[];
  lockCalls: { vtxoIds: string[]; holder: { type: string; id: string | number } }[];
  unlockCalls: { vtxoIds: string[]; expectedHolder: { type: string; id: string | number } }[];
  progressCalls: Record<string, unknown>[];
  hooks: FakeBarkHooks;
}

let barkState: FakeBarkState;

function resetBarkState(): void {
  barkState = {
    vtxos: new Map(),
    exits: new Map(),
    pendingRoundInputIds: new Set(),
    pendingRoundStates: [],
    history: [],
    tipHeight: 900_000,
    drainCalls: [],
    signCalls: [],
    broadcastCalls: [],
    startCalls: [],
    cancelCalls: [],
    lockCalls: [],
    unlockCalls: [],
    progressCalls: [],
    hooks: {},
  };
}

function makeVtxo(
  id: string,
  amountSats = 50_000,
  state: Vtxo["state"] = { type: "spendable" },
  expiryHeight = 905_000,
): Vtxo {
  return {
    id,
    amountSats,
    state,
    expiryHeight,
    exitDepth: 2,
    policyType: "pubkey",
    userPubkey: "02" + "00".repeat(32),
    serverPubkey: "02" + "11".repeat(32),
    exitDelta: 12,
    chainAnchor: "00".repeat(32) + ":0",
  } as unknown as Vtxo;
}

function makeProcessingTx(txid: string, statusType: string): ExitTxState {
  const status =
    statusType === "confirmed"
      ? { type: "confirmed", childTxid: `c-${txid}`, block: { height: 899_990, hash: "00".repeat(32) }, origin: { type: "mempool" } }
      : statusType === "awaiting-confirmation"
        ? { type: "awaiting-confirmation", childTxid: `c-${txid}`, origin: { type: "mempool" } }
        : statusType === "awaiting-input-confirmation"
          ? { type: "awaiting-input-confirmation", txids: [] }
          : { type: statusType };
  return { txid, status } as unknown as ExitTxState;
}

function makeExit(id: string, state: ExitVtxo["state"], amountSats = 50_000): ExitVtxo {
  return { vtxoId: id, amountSats, state, isClaimable: state.type === "claimable" };
}

function createFakeWalletInstance() {
  return {
    fingerprint: () => "fp-exit-test",
    peekAddress: async () => "ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
    vtxos: async () => {
      const override = await barkState.hooks.onVtxos?.();
      if (override) return override;
      return [...barkState.vtxos.values()].filter((v) => v.state.type === "spendable" || v.state.type === "locked");
    },
    allVtxos: async () => [...barkState.vtxos.values()],
    pendingRoundInputVtxos: async () => {
      const override = await barkState.hooks.onPendingRoundInputVtxos?.();
      if (override) return override;
      return [...barkState.pendingRoundInputIds].map((id) => barkState.vtxos.get(id) ?? makeVtxo(id));
    },
    pendingRoundStates: async () => [...barkState.pendingRoundStates],
    history: async () => [...barkState.history],
    startExitForVtxos: async (ids: string[]) => {
      for (const id of ids) {
        barkState.startCalls.push(id);
        await barkState.hooks.onStartExitForVtxo?.(id);
        const coin = barkState.vtxos.get(id);
        if (!coin) throw new Error(`VTXO not found: ${id}`);
        if (coin.amountSats < 330) throw new Error(`VTXO ${id} below dust`);
        barkState.exits.set(id, makeExit(id, { type: "start", tipHeight: barkState.tipHeight }, coin.amountSats));
      }
    },
    lockVtxos: async (args: { vtxoIds: string[]; holder: { type: string; id: string | number } }) => {
      barkState.lockCalls.push({ vtxoIds: [...args.vtxoIds], holder: { ...args.holder } });
      await barkState.hooks.onLockVtxos?.(args.vtxoIds, args.holder);
      for (const id of args.vtxoIds) {
        const coin = barkState.vtxos.get(id);
        if (!coin || coin.state.type !== "spendable") throw new Error(`Cannot lock ${id}`);
      }
      for (const id of args.vtxoIds) {
        const coin = barkState.vtxos.get(id)!;
        barkState.vtxos.set(id, { ...coin, state: { type: "locked", holder: args.holder as never } });
      }
    },
    unlockVtxos: async (args: { vtxoIds: string[]; expectedHolder: { type: string; id: string | number } }) => {
      barkState.unlockCalls.push({ vtxoIds: [...args.vtxoIds], expectedHolder: { ...args.expectedHolder } });
      for (const id of args.vtxoIds) {
        const coin = barkState.vtxos.get(id);
        const h = coin?.state.type === "locked" ? (coin.state as { holder?: { type: string; id: string | number } }).holder : undefined;
        if (!coin || coin.state.type !== "locked" || h?.type !== args.expectedHolder.type || h?.id !== args.expectedHolder.id) {
          throw new Error(`Holder mismatch unlocking ${id}`);
        }
      }
      for (const id of args.vtxoIds) {
        const coin = barkState.vtxos.get(id)!;
        barkState.vtxos.set(id, { ...coin, state: { type: "spendable" } });
      }
    },
    getExitVtxos: async () => [...barkState.exits.values()],
    listClaimableExits: async () => [...barkState.exits.values()].filter((e) => e.state.type === "claimable"),
    cancelExit: async (id: string): Promise<ExitCancelResult> => {
      barkState.cancelCalls.push(id);
      const override = await barkState.hooks.onCancelExit?.(id);
      if (override) return override;
      const ex = barkState.exits.get(id);
      if (!ex) return { canceled: false, reason: { type: "not-exiting" } };
      if (ex.state.type === "start") {
        barkState.exits.set(id, makeExit(id, { type: "canceled", tipHeight: barkState.tipHeight }, ex.amountSats));
        return { canceled: true, reason: undefined };
      }
      if (ex.state.type === "processing") {
        const last = ex.state.transactions.at(-1);
        const ok =
          !last ||
          last.status.type === "verify-inputs" ||
          last.status.type === "awaiting-input-confirmation" ||
          last.status.type === "awaiting-cpfp-broadcast";
        if (ok) {
          barkState.exits.set(id, makeExit(id, { type: "canceled", tipHeight: barkState.tipHeight }, ex.amountSats));
          return { canceled: true, reason: undefined };
        }
        return { canceled: false, reason: { type: "already-broadcast" } };
      }
      return { canceled: false, reason: { type: "too-late" } };
    },
    drainExits: async (args: { vtxoIds?: string[]; address: string; drainAll?: boolean }): Promise<ExitClaimTransaction> => {
      barkState.drainCalls.push({ ...args, vtxoIds: args.vtxoIds ? [...args.vtxoIds] : undefined });
      const override = await barkState.hooks.onDrainExits?.(args);
      if (override) return override;
      const ids = args.vtxoIds ?? [];
      return {
        psbtBase64: `psbt:${args.address}:${ids.join(",")}`,
        feeSats: 450,
        vtxoIds: [...ids],
        skippedVtxoIds: [],
      };
    },
    signExitClaimInputs: async (psbtBase64: string): Promise<string> => {
      barkState.signCalls.push(psbtBase64);
      const override = await barkState.hooks.onSignExitClaimInputs?.(psbtBase64);
      if (override !== undefined) return override;
      return `signed:${psbtBase64}`;
    },
    broadcastTx: async (txHex: string): Promise<string> => {
      barkState.broadcastCalls.push(txHex);
      const override = await barkState.hooks.onBroadcastTx?.(txHex);
      if (override !== undefined) return override;
      return `txid-${barkState.broadcastCalls.length}`;
    },
    progressExits: async (args: Record<string, unknown>) => {
      barkState.progressCalls.push(args);
      const override = await barkState.hooks.onProgressExits?.(args);
      if (override) return override;
      return [];
    },
    reconnectServer: async () => {},
    free: () => {},
  };
}

vi.mock("@secondts/bark/web", () => ({
  default: async () => {},
  OnchainWallet: {
    default: async () => ({
      tipHeight: async () => barkState.tipHeight,
      balance: async () => ({ confirmedSats: 100_000, pendingSats: 0, totalSats: 100_000 }),
      sync: async () => barkState.tipHeight,
      free: () => {},
    }),
  },
  Wallet: {
    openWithOnchain: async () => createFakeWalletInstance(),
  },
  extractTxFromPsbt: (psbtBase64: string) => {
    const override = barkState.hooks.onExtractTxFromPsbt?.(psbtBase64);
    if (override !== undefined) return override;
    return `txhex:${psbtBase64}`;
  },
  generateMnemonic: () => "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  validateMnemonic: () => true,
}));

vi.mock("../src/lib/wallet/walletTabLock", () => ({
  WALLET_OPEN_ELSEWHERE: "open elsewhere",
  walletTabLock: { acquire: async () => true, release: () => {}, heldHere: () => true, heldElsewhere: async () => false },
}));

// --- In-memory storage & real-worker bridge ---------------------------------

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
    // Unique query string gives each Worker instance its own isolated
    // walletWorkerImpl module state (currentWallet, queue, lockHalt, etc.).
    this.ready = import(/* @vite-ignore */ `../src/lib/wallet/walletWorkerImpl.ts?worker=${id}`);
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

  crash(message = "worker crashed"): void {
    this.onerror?.({ message, preventDefault: () => {} });
  }
}

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASS = "correct horse battery staple";
const ADDR_A = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const ADDR_B = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const ATTACKER = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
const TESTNET_ADDR = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const REGTEST_ADDR = "bcrt1q6rhpng9evdsfnn833a4f4vej0asu6dk5srld6x";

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

// Pre-encrypt vaults once (real 600k-iteration PBKDF2) so the suite runs fast.
let mainVault: EncryptedVault;
let otherSeedVault: EncryptedVault;

beforeAll(async () => {
  const { encryptMnemonic } = await import("../src/lib/vault/vaultCrypto");
  mainVault = await encryptMnemonic(MNEMONIC, PASS);
  otherSeedVault = await encryptMnemonic("zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong", PASS);
}, 30_000);

async function setupEnv() {
  vi.resetModules();
  resetBarkState();
  lsStore.clear();
  idbStores.clear();
  msgOwners.clear();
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
    postMessage: (data: { id?: number }) => {
      if (typeof data?.id !== "number") return;
      const owner = msgOwners.get(data.id);
      if (owner && !owner.terminated) owner.onmessage?.({ data });
    },
  });

  const bark = await import("../src/lib/wallet/bark");
  const exitActions = await import("../src/lib/exit/exitActions");
  const emergencyExit = await import("../src/lib/exit/emergencyExit");
  const exitLocks = await import("../src/lib/exit/exitLocks");
  const exitModel = await import("../src/lib/exit/exitModel");
  const vaultCrypto = await import("../src/lib/vault/crypto");
  const deviceVault = await import("../src/lib/vault/deviceVault");
  const walletCall = await import("../src/lib/wallet/walletCall");
  const progressGuard = await import("../src/lib/exit/exitProgressGuard");
  const bitcoinAddress = await import("../src/lib/send/bitcoinAddress");

  async function openPasswordWallet(exitChain = false) {
    vaultCrypto.saveVault(mainVault);
    await bark.prepareSession({ kind: "vault", vault: mainVault, password: PASS });
    return bark.openHeldWallet(false, exitChain);
  }

  async function openPasswordlessWallet(exitChain = false) {
    await deviceVault.createDeviceVault(MNEMONIC);
    const unwrap = await deviceVault.loadDeviceUnwrap();
    await bark.prepareSession({ kind: "bioVault", ...unwrap });
    return bark.openHeldWallet(false, exitChain);
  }

  return {
    bark,
    exitActions,
    emergencyExit,
    exitLocks,
    exitModel,
    vaultCrypto,
    deviceVault,
    walletCall,
    progressGuard,
    bitcoinAddress,
    openPasswordWallet,
    openPasswordlessWallet,
  };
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

// ============================================================================
// 1. saveExitDestination & tampered stored addresses
// ============================================================================

describe("saving and verifying the exit destination", () => {
  it("stores a password-tagged destination and leaves it unchanged on a wrong password or missing vault", async () => {
    await expect(env.exitActions.saveExitDestination(ADDR_A, PASS)).rejects.toMatchObject({ code: "no-vault" });

    env.vaultCrypto.saveVault(mainVault);
    await env.exitActions.saveExitDestination(ADDR_A, PASS);
    const originalTag = env.emergencyExit.getExitDestinationTag();
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(originalTag).not.toBeNull();
    expect(await env.vaultCrypto.verifyValueTag(ADDR_A, originalTag!, PASS, mainVault)).toBe(true);

    await expect(env.exitActions.saveExitDestination(ADDR_B, "wrong-pass")).rejects.toMatchObject({ code: "wrong-password" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(env.emergencyExit.getExitDestinationTag()).toBe(originalTag);
  });

  it("tags the destination with the device key in a passwordless wallet and preserves the old one if tagging fails", async () => {
    await env.deviceVault.createDeviceVault(MNEMONIC);
    await env.exitActions.saveExitDestination(ADDR_A, null);
    const originalTag = env.emergencyExit.getExitDestinationTag();
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(originalTag?.startsWith("device-v1:")).toBe(true);
    expect(await env.deviceVault.verifyDeviceTag(ADDR_A, originalTag!)).toBe(true);

    // Evict the IndexedDB device key while the vault JSON remains in localStorage.
    idbStores.delete("btc-wallet-device-key");
    await expect(env.exitActions.saveExitDestination(ADDR_B, null)).rejects.toMatchObject({ code: "tag-failed" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(env.emergencyExit.getExitDestinationTag()).toBe(originalTag);
  });

  it("accepts mainnet Bitcoin address formats and rejects invalid or other-network addresses locally", async () => {
    const valid = [
      ADDR_A, // bech32 P2WPKH
      ADDR_B, // bech32m P2TR
      "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", // P2PKH
      "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", // P2SH
    ];
    for (const addr of valid) {
      expect(await env.bitcoinAddress.isValidMainnetBitcoinAddress(addr), addr).toBe(true);
    }
    const invalid = [
      "",
      "not-a-bitcoin-address",
      "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdr", // bad bech32 checksum
      "Bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", // mixed case
      TESTNET_ADDR, // testnet/signet bech32
      REGTEST_ADDR, // regtest bech32
      "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", // testnet P2PKH
      "2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc", // testnet P2SH
    ];
    for (const addr of invalid) {
      expect(await env.bitcoinAddress.isValidMainnetBitcoinAddress(addr), addr).toBe(false);
    }
  });

  it("refuses to save an invalid or wrong-network address and keeps the previous destination and tag intact", async () => {
    const { exitActionErrorText } = await import("../src/components/exitCopy");
    const { __I18N_DICT } = await import("../src/lib/i18n");
    env.vaultCrypto.saveVault(mainVault);
    await env.exitActions.saveExitDestination(ADDR_A, PASS);
    const originalTag = env.emergencyExit.getExitDestinationTag();

    await expect(env.exitActions.saveExitDestination("not-an-address", PASS)).rejects.toMatchObject({ code: "invalid-address" });
    await expect(env.exitActions.saveExitDestination(TESTNET_ADDR, PASS)).rejects.toMatchObject({ code: "invalid-address" });
    await expect(env.exitActions.saveExitDestination(REGTEST_ADDR, PASS)).rejects.toMatchObject({ code: "invalid-address" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(env.emergencyExit.getExitDestinationTag()).toBe(originalTag);

    const cs = exitActionErrorText("invalid-address", (s) => s);
    const en = exitActionErrorText("invalid-address", (s) => __I18N_DICT[s] ?? s);
    expect(cs).toBe("Neplatná bitcoinová adresa.");
    expect(en).toBe("Invalid bitcoin address.");
  });

  it("refuses and clears a stored destination modified outside the app when starting an exit", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    // Script rewrites stored address without the password.
    env.emergencyExit.setExitDestinationAddress(ATTACKER);
    await expect(
      env.exitActions.startExit(wallet, PASS, ATTACKER, { includeInRound: false, addressFromStorage: true }),
    ).rejects.toMatchObject({ code: "address-mismatch" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBeNull();
    expect(env.emergencyExit.getExitDestinationTag()).toBeNull();
    expect(barkState.startCalls).toEqual([]);

    // Script deletes the tag so the address is unverified.
    await env.exitActions.saveExitDestination(ADDR_A, PASS);
    env.emergencyExit.clearExitDestinationTag();
    await expect(
      env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false, addressFromStorage: true }),
    ).rejects.toMatchObject({ code: "unverified-address" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBeNull();
    expect(barkState.startCalls).toEqual([]);

    // Stored address has a valid tag, but caller passes a different address with addressFromStorage: true.
    await env.exitActions.saveExitDestination(ADDR_A, PASS);
    await expect(
      env.exitActions.startExit(wallet, PASS, ATTACKER, { includeInRound: false, addressFromStorage: true }),
    ).rejects.toMatchObject({ code: "address-mismatch" });
    expect(env.emergencyExit.getExitDestinationAddress()).toBeNull();
    expect(env.emergencyExit.getExitDestinationTag()).toBeNull();
    expect(barkState.startCalls).toEqual([]);
  });
});

// ============================================================================
// 2. startExit
// ============================================================================

describe("starting an emergency exit", () => {
  it("always requires the password on a password wallet and rejects a vault from another seed", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    env.emergencyExit.setExitLiveHint(false);

    await expect(env.exitActions.startExit(wallet, "wrong", ADDR_A, { includeInRound: false })).rejects.toMatchObject({
      code: "wrong-password",
    });
    await expect(env.exitActions.startExit(wallet, null, ADDR_A, { includeInRound: false })).rejects.toMatchObject({
      code: "wrong-password",
    });
    expect(barkState.startCalls).toEqual([]);
    expect(env.emergencyExit.exitMayBeLive()).toBe(false);

    // Substitute a vault encrypted under the same password for a different seed:
    // main-thread prove() passes, but the worker rejects SPEND_AUTH_FAILED.
    env.vaultCrypto.saveVault(otherSeedVault);
    await expect(env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false })).rejects.toMatchObject({
      code: "wrong-password",
    });
    expect(barkState.startCalls).toEqual([]);
  });

  it("allows a passwordless wallet to start an exit through the worker without a password", async () => {
    const wallet = await env.openPasswordlessWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 40_000));

    const { result } = await env.exitActions.startExit(wallet, null, ADDR_A, { includeInRound: false });
    expect(result).toEqual({ started: ["c1"], skipped: [] });
    expect(barkState.vtxos.get("c1")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
  });

  it("excludes pending refresh-round coins by default, refuses unknown round inputs, and includes them when requested", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("free", makeVtxo("free", 50_000));
    barkState.vtxos.set("issued", makeVtxo("issued", 30_000));
    barkState.vtxos.set("delegated", makeVtxo("delegated", 20_000));
    barkState.vtxos.set("scheduled", makeVtxo("scheduled", 15_000));
    barkState.vtxos.set("engine", makeVtxo("engine", 25_000, { type: "locked", holder: { type: "action", id: "spendrr-refresh" } }));

    barkState.pendingRoundInputIds.add("issued");
    barkState.pendingRoundStates = [
      { id: 1, state: "delegated-pending" } as unknown as RoundState,
      { id: 2, state: "delegated-pending", scheduledHeight: 901_000 } as unknown as RoundState,
    ];
    barkState.history = [
      { subsystemName: "bark.round", status: "pending", inputVtxoIds: ["delegated"] } as unknown as Movement,
    ];

    // If round inputs cannot be read and includeInRound is false, nothing starts
    // and startExit rejects before setting the live hint or calling the worker.
    env.emergencyExit.setExitLiveHint(false);
    let mainFailReads = 0;
    barkState.hooks.onPendingRoundInputVtxos = async () => {
      mainFailReads++;
      throw new Error("esplora down");
    };
    await expect(env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false })).rejects.toMatchObject({
      code: "round-inputs-unknown",
    });
    expect(mainFailReads).toBe(1);
    expect(env.emergencyExit.exitMayBeLive()).toBe(false);
    expect(barkState.startCalls).toEqual([]);

    // If round inputs fail only on the worker's re-check, worker throws EXIT_ROUND_INPUTS_UNKNOWN.
    let roundReadCount = 0;
    barkState.hooks.onPendingRoundInputVtxos = async () => {
      roundReadCount++;
      if (roundReadCount === 2) throw new Error("worker round read failed");
      return undefined;
    };
    await expect(env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false })).rejects.toMatchObject({
      code: "round-inputs-unknown",
    });
    expect(barkState.startCalls).toEqual([]);

    // Normal start with includeInRound: false keeps issued, delegated, and engine-locked out,
    // while scheduled-only coins are not blocked.
    barkState.hooks.onPendingRoundInputVtxos = undefined;
    const first = await env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false });
    expect(first.plan.ids.sort()).toEqual(["free", "scheduled"]);
    expect(first.plan.inRoundIds.sort()).toEqual(["delegated", "engine", "issued"]);
    expect(first.result.started.sort()).toEqual(["free", "scheduled"]);
    expect(barkState.vtxos.get("free")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
    expect(barkState.vtxos.get("issued")?.state).toEqual({ type: "spendable" });
    expect(barkState.vtxos.get("delegated")?.state).toEqual({ type: "spendable" });

    // Worker re-plans in the same queue item: a coin entering a round after main-thread
    // planning is skipped by the worker with EXIT_COIN_NOT_ELIGIBLE.
    barkState.vtxos.set("late", makeVtxo("late", 12_000));
    let reads = 0;
    barkState.hooks.onPendingRoundInputVtxos = async () => {
      reads++;
      if (reads === 2) barkState.pendingRoundInputIds.add("late");
      return undefined;
    };
    const race = await env.exitActions.startExit(wallet, PASS, null, { includeInRound: false });
    expect(race.result.started).toEqual([]);
    expect(race.result.skipped).toEqual([{ id: "late", error: env.exitLocks.EXIT_COIN_NOT_ELIGIBLE }]);

    // Including in-round coins releases any tracked refresh-engine batch and starts them too
    // (even when round inputs cannot be read).
    const engineKey = `btc-wallet-refresh-engine:${wallet.fingerprint}`;
    lsStore.set(
      engineKey,
      JSON.stringify({
        v: 1,
        batches: [{ at: 1_000, ids: ["engine"], amountSats: 25_000, locked: false, roundId: null }],
        held: [],
        quarantine: [],
        suspects: {},
        groups: [],
        breaker: { consecutiveFailures: 0, attempts: [], lastFailureAt: null, tripped: null },
        log: [],
      }),
    );
    barkState.hooks.onPendingRoundInputVtxos = async () => {
      throw new Error("ark server down");
    };
    const second = await env.exitActions.startExit(wallet, PASS, null, { includeInRound: true });
    expect(second.result.started.sort()).toEqual(["delegated", "engine", "issued", "late"]);
    const savedEngine = JSON.parse(lsStore.get(engineKey)!) as { batches: { released?: boolean }[] };
    expect(savedEngine.batches[0].released).toBe(true);
    expect(barkState.vtxos.get("engine")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
  });

  it("locks started coins immediately and reports partial failures or a mid-batch connection drop", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    barkState.vtxos.set("c2", makeVtxo("c2", 40_000));
    barkState.vtxos.set("c3", makeVtxo("c3", 30_000));
    barkState.vtxos.set("c4", makeVtxo("c4", 20_000));

    barkState.hooks.onStartExitForVtxo = async (id) => {
      if (id === "c2") throw new Error("Non-Standard VTXO");
      if (id === "c4") throw new Error("Failed to fetch");
    };

    const { result } = await env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false });
    expect(result.started).toEqual(["c1", "c3"]);
    expect(result.skipped).toEqual([
      { id: "c2", error: "Non-Standard VTXO" },
      { id: "c4", error: "Failed to fetch" },
    ]);
    // Started coins are locked under spendrr-exit; skipped coins remain spendable.
    expect(barkState.vtxos.get("c1")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
    expect(barkState.vtxos.get("c3")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
    expect(barkState.vtxos.get("c2")?.state).toEqual({ type: "spendable" });
    expect(barkState.vtxos.get("c4")?.state).toEqual({ type: "spendable" });
  });

  it("treats a start timeout as unknown rather than a failed start, keeping destination and live hint", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    env.emergencyExit.setExitLiveHint(false);

    // Pause startExitForVtxo until after the UI timeout fires.
    const started = deferred();
    const gate = deferred();
    barkState.hooks.onStartExitForVtxo = async () => {
      started.resolve();
      await gate.promise;
    };

    vi.useFakeTimers();
    const promise = env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false });
    const caught = promise.catch((e: unknown) => e);
    await started.promise;

    await vi.advanceTimersByTimeAsync(env.walletCall.SEND_WATCHDOG_MS);
    const err = await caught;
    expect(env.walletCall.isWalletCallTimeout(err)).toBe(true);
    expect(env.bark.isPaymentOutcomeUnknown(err)).toBe(true);
    // Destination and live hint stay persisted so the running exit is never orphaned.
    expect(env.emergencyExit.getExitDestinationAddress()).toBe(ADDR_A);
    expect(env.emergencyExit.getExitDestinationTag()).not.toBeNull();
    expect(env.emergencyExit.exitMayBeLive()).toBe(true);

    // When the worker finishes afterwards, the coin is started and locked.
    gate.resolve();
    await flush(20);
    expect(barkState.exits.get("c1")?.state.type).toBe("start");
    expect(barkState.vtxos.get("c1")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
  });
});

// ============================================================================
// 3. cancelExits
// ============================================================================

describe("canceling exits", () => {
  it("cancels eligible coins, releases only their exit locks, and continues past uncancelable coins or transient errors", async () => {
    const wallet = await env.openPasswordWallet();
    const exitLock = { type: "locked" as const, holder: { type: "action" as const, id: env.exitLocks.EXIT_LOCK_HOLDER_ID } };
    const refreshLock = { type: "locked" as const, holder: { type: "action" as const, id: "spendrr-refresh" } };

    barkState.vtxos.set("c1", makeVtxo("c1", 50_000, exitLock));
    barkState.vtxos.set("c2", makeVtxo("c2", 40_000, exitLock));
    barkState.vtxos.set("c3", makeVtxo("c3", 30_000, exitLock));
    barkState.vtxos.set("c4", makeVtxo("c4", 20_000, exitLock));
    barkState.vtxos.set("other", makeVtxo("other", 10_000, refreshLock));

    barkState.exits.set("c1", makeExit("c1", { type: "start", tipHeight: 900_000 }, 50_000));
    barkState.exits.set(
      "c2",
      makeExit("c2", { type: "processing", tipHeight: 900_000, transactions: [makeProcessingTx("t2", "awaiting-confirmation")] }, 40_000),
    );
    barkState.exits.set(
      "c3",
      makeExit("c3", { type: "processing", tipHeight: 900_000, transactions: [makeProcessingTx("t3", "awaiting-cpfp-broadcast")] }, 30_000),
    );
    barkState.exits.set(
      "c4",
      makeExit("c4", { type: "processing", tipHeight: 900_000, transactions: [makeProcessingTx("t4", "verify-inputs")] }, 20_000),
    );

    // Wrong password refuses before calling cancelExit at all.
    await expect(env.exitActions.cancelExits(wallet, "wrong", ["c1", "c4"])).rejects.toMatchObject({ code: "wrong-password" });
    expect(barkState.cancelCalls).toEqual([]);

    barkState.hooks.onCancelExit = async (id) => {
      if (id === "c3") throw new Error("network dropped");
      return undefined;
    };

    const { failed } = await env.exitActions.cancelExits(wallet, PASS, ["c1", "c2", "c3", "c4"]);
    expect(failed).toEqual([
      { id: "c2", reason: { type: "already-broadcast" } },
      { id: "c3", reason: "network dropped" },
    ]);
    // Canceled coins are back to spendable; uncancelable/failed coins stay locked;
    // refresh-engine lock is untouched.
    expect(barkState.vtxos.get("c1")?.state).toEqual({ type: "spendable" });
    expect(barkState.vtxos.get("c4")?.state).toEqual({ type: "spendable" });
    expect(barkState.vtxos.get("c2")?.state).toEqual(exitLock);
    expect(barkState.vtxos.get("c3")?.state).toEqual(exitLock);
    expect(barkState.vtxos.get("other")?.state).toEqual(refreshLock);
  });

  it("stops immediately on a worker auth error during cancelExits", async () => {
    const wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    env.vaultCrypto.saveVault(otherSeedVault);

    await expect(env.exitActions.cancelExits(wallet, PASS, ["c1", "c2"])).rejects.toMatchObject({ code: "wrong-password" });
    expect(barkState.cancelCalls).toEqual([]);
  });
});

// ============================================================================
// 4. claimExits
// ============================================================================

describe("claiming exits", () => {
  it("pays only to the verified destination even if storage is rewritten mid-verification", async () => {
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    await expect(env.exitActions.claimExits(wallet, PASS, [], 50_000)).rejects.toMatchObject({ code: "nothing-to-claim" });

    // Audit M2 TOCTOU: rewrite localStorage to ATTACKER right after
    // checkDestination reads the tag (while async PBKDF2 verification runs).
    const origGetItem = localStorage.getItem.bind(localStorage);
    let swapped = false;
    vi.spyOn(localStorage, "getItem").mockImplementation((k: string) => {
      const v = origGetItem(k);
      if (k === "btc-wallet-exit-destination-tag" && !swapped) {
        swapped = true;
        lsStore.set("btc-wallet-exit-destination-address", ATTACKER);
      }
      return v;
    });

    const outcome = await env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    expect(outcome.kind).toBe("sent");
    if (outcome.kind === "sent") {
      expect(outcome.txid).toBe("txid-1");
      expect(outcome.record.address).toBe(ADDR_A);
      expect(outcome.record.feeSats).toBe(450);
      expect(outcome.record.sentAt).not.toBeNull();
    }
    expect(barkState.drainCalls).toEqual([{ vtxoIds: ["c1"], address: ADDR_A }]);
    expect(barkState.broadcastCalls).toEqual([`txhex:signed:psbt:${ADDR_A}:c1`]);
    const storedClaims = env.emergencyExit.getExitClaims();
    expect(storedClaims).toHaveLength(1);
    expect(storedClaims[0].address).toBe(ADDR_A);
    expect(storedClaims[0].txid).toBe("txid-1");
    expect(storedClaims[0].sentAt).not.toBeNull();
  });

  it("refuses to send anything when the destination address is missing, untagged, or has a forged tag", async () => {
    const wallet = await env.openPasswordWallet();

    // No address at all.
    await expect(env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000)).rejects.toMatchObject({ code: "no-address" });

    // Address present, tag missing.
    env.emergencyExit.setExitDestinationAddress(ADDR_A);
    await expect(env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000)).rejects.toMatchObject({ code: "unverified-address" });

    // Forged tag (random base64) and swapped address with another address's valid tag.
    env.emergencyExit.setExitDestinationTag("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    await expect(env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000)).rejects.toMatchObject({ code: "address-mismatch" });

    await env.exitActions.saveExitDestination(ADDR_A, PASS);
    env.emergencyExit.setExitDestinationAddress(ATTACKER);
    await expect(env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000)).rejects.toMatchObject({ code: "address-mismatch" });

    expect(barkState.drainCalls).toEqual([]);
    expect(barkState.broadcastCalls).toEqual([]);
    expect(env.emergencyExit.getExitClaims()).toEqual([]);
  });

  it("leaves no claim record when drain or broadcast rejects an amount too small for the fee", async () => {
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    // Case A: bark refuses to construct a dust/unpayable claim transaction.
    barkState.hooks.onDrainExits = async () => {
      throw new Error("Insufficient funds for claim fee: output below dust");
    };
    await expect(env.exitActions.claimExits(wallet, PASS, ["tiny"], 400)).rejects.toThrow("dust");
    expect(barkState.signCalls).toEqual([]);
    expect(barkState.broadcastCalls).toEqual([]);
    expect(env.emergencyExit.getExitClaims()).toEqual([]);

    // Case B: node rejects broadcast as dust / min relay fee -> returns rejected & removes record.
    barkState.hooks.onDrainExits = undefined;
    barkState.hooks.onBroadcastTx = async () => {
      throw new Error('sendrawtransaction RPC error: {"code":-26,"message":"dust"}');
    };
    const outcome = await env.exitActions.claimExits(wallet, PASS, ["tiny"], 400);
    expect(outcome.kind).toBe("rejected");
    expect(env.emergencyExit.getExitClaims()).toEqual([]);
  });

  it("hides claimed coins during the grace period and treats a duplicate-tx node rejection as already sent", async () => {
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    const first = await env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    expect(first.kind).toBe("sent");

    // In the exit model, the freshly recorded claim moves c1 from claimable -> claim-sent.
    const claimableExit = makeExit(
      "c1",
      { type: "claimable", tipHeight: 900_000, claimableSince: { height: 899_990, hash: "00".repeat(32) }, lastScannedBlock: undefined },
      50_000,
    );
    const overview = env.exitModel.buildExitOverview([claimableExit], ["c1"], env.emergencyExit.getExitClaims(), Date.now());
    expect(overview.claimableIds).toEqual([]);
    expect(overview.coins[0].phase).toBe("claim-sent");

    // If a duplicate broadcast does reach the node, "already in mempool" / "missingorspent"
    // / "rejecting replacement" resolves as sent rather than rejected.
    barkState.hooks.onBroadcastTx = async () => {
      throw new Error('sendrawtransaction RPC error: {"code":-26,"message":"txn-already-in-mempool"}');
    };
    const dup = await env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    expect(dup.kind).toBe("sent");
    if (dup.kind === "sent") {
      expect(dup.txid).toBeNull();
      expect(dup.record.sentAt).not.toBeNull();
    }
  });

  it("rejects a concurrent claim with claim-in-progress and always releases the lock for later claims", async () => {
    const { exitActionErrorText } = await import("../src/components/exitCopy");
    const { __I18N_DICT } = await import("../src/lib/i18n");
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    const gate = deferred<ExitClaimTransaction | undefined>();
    let calls = 0;
    barkState.hooks.onDrainExits = async () => {
      calls++;
      if (calls === 1) return gate.promise;
      return undefined;
    };

    const first = env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    const second = env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    await expect(second).rejects.toMatchObject({ code: "claim-in-progress" });

    gate.resolve(undefined);
    const firstOutcome = await first;
    expect(firstOutcome.kind).toBe("sent");
    expect(barkState.drainCalls).toHaveLength(1);
    expect(barkState.broadcastCalls).toHaveLength(1);

    // Error during a claim still releases the lock so a later claim succeeds.
    barkState.hooks.onDrainExits = async () => {
      throw new Error("temporary drain failure");
    };
    await expect(env.exitActions.claimExits(wallet, PASS, ["c2"], 20_000)).rejects.toThrow("temporary drain failure");

    barkState.hooks.onDrainExits = undefined;
    const later = await env.exitActions.claimExits(wallet, PASS, ["c2"], 20_000);
    expect(later.kind).toBe("sent");

    expect(exitActionErrorText("claim-in-progress", (s) => s)).toBe("Výplata už běží.");
    expect(exitActionErrorText("claim-in-progress", (s) => __I18N_DICT[s] ?? s)).toBe("Claim is already in progress.");
  });
});

// ============================================================================
// 5. Worker restart and wallet locking during every step
// ============================================================================

describe("worker restart and wallet locking during exit steps", () => {
  it("cuts a lock during startExit's vtxo read, waits for an in-flight startExitForCoins, and recovers locks after a worker crash", async () => {
    // 5a. Lock during vtxos() (cuttable read) aborts before startExitForCoins.
    let wallet = await env.openPasswordWallet();
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000));
    env.emergencyExit.setExitLiveHint(false);

    const vtxoEntered = deferred();
    const vtxoHold = deferred<Vtxo[] | undefined>();
    barkState.hooks.onVtxos = async () => {
      vtxoEntered.resolve();
      return vtxoHold.promise;
    };

    const abortedStart = env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false });
    const abortedErr = abortedStart.catch((e: unknown) => e);
    await vtxoEntered.promise;

    await env.bark.closeWallet(wallet);
    expect((await abortedErr) as Error).toMatchObject({ message: env.bark.WALLET_LOCKED_MESSAGE });
    expect(barkState.startCalls).toEqual([]);
    expect(env.emergencyExit.exitMayBeLive()).toBe(false);

    // 5b. Lock during startExitForCoins (must-finish) waits until the coin starts & locks.
    barkState.hooks.onVtxos = undefined;
    wallet = await env.openPasswordWallet();
    const wRunning = WorkerBridge.all.at(-1)!;
    const startEntered = deferred();
    const startHold = deferred();
    barkState.hooks.onStartExitForVtxo = async () => {
      startEntered.resolve();
      await startHold.promise;
    };

    const runningStart = env.exitActions.startExit(wallet, PASS, ADDR_A, { includeInRound: false });
    await startEntered.promise;

    let lockedDone = false;
    const locking = env.bark.closeWallet(wallet).then(() => (lockedDone = true));
    await flush(15);
    expect(lockedDone).toBe(false);
    expect(wRunning.terminated).toBe(false);

    startHold.resolve();
    const outcome = await runningStart;
    await locking;
    expect(lockedDone).toBe(true);
    expect(wRunning.terminated).toBe(true);
    expect(outcome.result.started).toEqual(["c1"]);
    expect(barkState.exits.get("c1")?.state.type).toBe("start");
    expect(barkState.vtxos.get("c1")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });

    // 5c. Worker crashes mid-startExitForCoins AFTER bark started c2 but BEFORE lockVtxos:
    // exitMayBeLive() is already true, so reopening with exitChain=true syncs locks immediately.
    barkState.vtxos.set("c2", makeVtxo("c2", 30_000));
    barkState.hooks.onStartExitForVtxo = undefined;
    wallet = await env.openPasswordWallet();
    const wCrash = WorkerBridge.all.at(-1)!;
    const lockEntered = deferred();
    barkState.hooks.onLockVtxos = async (ids) => {
      if (ids.includes("c2")) {
        lockEntered.resolve();
        await new Promise(() => {}); // hang until worker crashes
      }
    };

    const crashedStart = env.exitActions.startExit(wallet, PASS, null, { includeInRound: false });
    const crashedErr = crashedStart.catch((e: unknown) => e);
    await lockEntered.promise;
    wCrash.crash("watchdog");

    expect((await crashedErr) as Error).toMatchObject({ message: env.bark.WORKER_RESTARTED_MESSAGE });
    expect(env.emergencyExit.exitMayBeLive()).toBe(true);
    // Coin c2 was started by bark but not yet locked when the worker died.
    expect(barkState.exits.get("c2")?.state.type).toBe("start");
    expect(barkState.vtxos.get("c2")?.state).toEqual({ type: "spendable" });

    // Reopening with exitChain = exitMayBeLive() immediately runs syncExitLocks on open.
    barkState.hooks.onLockVtxos = undefined;
    await env.openPasswordWallet(env.emergencyExit.exitMayBeLive());
    expect(barkState.vtxos.get("c2")?.state).toEqual({
      type: "locked",
      holder: { type: "action", id: env.exitLocks.EXIT_LOCK_HOLDER_ID },
    });
  });

  it("waits for an in-flight cancelExit on lock and reports interrupted cancels on worker restart", async () => {
    const exitLock = { type: "locked" as const, holder: { type: "action" as const, id: env.exitLocks.EXIT_LOCK_HOLDER_ID } };
    barkState.vtxos.set("c1", makeVtxo("c1", 50_000, exitLock));
    barkState.vtxos.set("c2", makeVtxo("c2", 40_000, exitLock));
    barkState.exits.set("c1", makeExit("c1", { type: "start", tipHeight: 900_000 }, 50_000));
    barkState.exits.set("c2", makeExit("c2", { type: "start", tipHeight: 900_000 }, 40_000));

    // Lock during cancelExit("c1"): c1 finishes canceling & unlocking before termination,
    // while c2 fails against the closed session instead of silently succeeding.
    let wallet = await env.openPasswordWallet();
    const w1 = WorkerBridge.all.at(-1)!;
    const cancelEntered = deferred();
    const cancelHold = deferred<ExitCancelResult | undefined>();
    barkState.hooks.onCancelExit = async (id) => {
      if (id === "c1") {
        cancelEntered.resolve();
        return cancelHold.promise;
      }
      return undefined;
    };

    const cancelRun = env.exitActions.cancelExits(wallet, PASS, ["c1", "c2"]);
    await cancelEntered.promise;
    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    expect(w1.terminated).toBe(false);

    cancelHold.resolve(undefined);
    const lockRes = await cancelRun;
    await locking;
    expect(w1.terminated).toBe(true);
    // Worker delivered c1's canceled result before lockHalt terminated it;
    // only c2 (against the closed session) is in failed.
    expect(barkState.vtxos.get("c1")?.state).toEqual({ type: "spendable" });
    expect(barkState.vtxos.get("c2")?.state).toEqual(exitLock);
    expect(lockRes.failed).toHaveLength(1);
    expect(lockRes.failed[0].id).toBe("c2");

    // Worker crash during cancelExit("c2"): reported in failed, coin stays locked.
    barkState.hooks.onCancelExit = async () => {
      cancelEntered2.resolve();
      return new Promise(() => {});
    };
    const cancelEntered2 = deferred();
    wallet = await env.openPasswordWallet();
    const w2 = WorkerBridge.all.at(-1)!;
    const crashCancel = env.exitActions.cancelExits(wallet, PASS, ["c2"]);
    await cancelEntered2.promise;
    w2.crash("worker died");
    const crashRes = await crashCancel;
    expect(crashRes.failed).toEqual([{ id: "c2", reason: env.bark.WORKER_RESTARTED_MESSAGE }]);
    expect(barkState.vtxos.get("c2")?.state).toEqual(exitLock);
  });

  it("handles worker restart before broadcast cleanly, holds worker termination during broadcast, and marks a broadcast crash unknown", async () => {
    env.vaultCrypto.saveVault(mainVault);
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    // 5a. Worker restart during drainExits (before broadcast): no claim record, no broadcast.
    let wallet = await env.openPasswordWallet();
    let w = WorkerBridge.all.at(-1)!;
    const drainEntered = deferred();
    barkState.hooks.onDrainExits = async () => {
      drainEntered.resolve();
      return new Promise(() => {});
    };
    const drainRun = env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000).catch((e: unknown) => e);
    await drainEntered.promise;
    w.crash("oom");
    expect((await drainRun) as Error).toMatchObject({ message: env.bark.WORKER_RESTARTED_MESSAGE });
    expect(barkState.broadcastCalls).toEqual([]);
    expect(env.emergencyExit.getExitClaims()).toEqual([]);

    // 5b. Lock during broadcastTx (must-finish): worker does not terminate until broadcastTx finishes.
    barkState.hooks.onDrainExits = undefined;
    const bcastEntered = deferred();
    const bcastHold = deferred<string | undefined>();
    barkState.hooks.onBroadcastTx = async () => {
      bcastEntered.resolve();
      return bcastHold.promise;
    };
    wallet = await env.openPasswordWallet();
    w = WorkerBridge.all.at(-1)!;
    const bcastRun = env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    await bcastEntered.promise;

    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    expect(w.terminated).toBe(false);

    bcastHold.resolve("txid-completed-before-lock");
    const sentBeforeLock = await bcastRun;
    await locking;
    expect(w.terminated).toBe(true);
    expect(barkState.broadcastCalls).toHaveLength(1);
    expect(sentBeforeLock.kind).toBe("sent");
    if (sentBeforeLock.kind === "sent") expect(sentBeforeLock.txid).toBe("txid-completed-before-lock");
    expect(env.emergencyExit.getExitClaims()[0].txid).toBe("txid-completed-before-lock");

    // 5c. Worker restart during broadcastTx: outcome is unknown and pending claim record is KEPT.
    env.emergencyExit.setExitClaims([]);
    const bcastEntered2 = deferred();
    barkState.hooks.onBroadcastTx = async () => {
      bcastEntered2.resolve();
      return new Promise(() => {});
    };
    wallet = await env.openPasswordWallet();
    w = WorkerBridge.all.at(-1)!;
    const crashedBcast = env.exitActions.claimExits(wallet, PASS, ["c2"], 50_000);
    await bcastEntered2.promise;
    w.crash("watchdog");
    const unknown = await crashedBcast;
    expect(unknown.kind).toBe("unknown");
    expect(env.emergencyExit.getExitClaims()).toHaveLength(1);
    expect(env.emergencyExit.getExitClaims()[0].sentAt).toBeNull();
  });

  it("delivers the result of an in-flight must-finish exit call instead of rejecting it with WALLET_LOCKED_MESSAGE on lock", async () => {
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    const bcastEntered = deferred();
    const bcastHold = deferred<string | undefined>();
    barkState.hooks.onBroadcastTx = async () => {
      bcastEntered.resolve();
      return bcastHold.promise;
    };

    const claimRun = env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000);
    await bcastEntered.promise;
    const locking = env.bark.closeWallet(wallet);
    await flush(15);

    bcastHold.resolve("txid-must-not-be-lost");
    const outcome = await claimRun;
    await locking;
    expect(outcome.kind).toBe("sent");
    if (outcome.kind === "sent") expect(outcome.txid).toBe("txid-must-not-be-lost");
    expect(env.emergencyExit.getExitClaims()[0].txid).toBe("txid-must-not-be-lost");
    expect(env.emergencyExit.getExitClaims()[0].sentAt).not.toBeNull();
  });

  it("removes the pending claim record and throws when a lock stops broadcastTx before it ever starts, while keeping post-start locks unknown", async () => {
    const wallet = await env.openPasswordWallet();
    await env.exitActions.saveExitDestination(ADDR_A, PASS);

    // Case A: wallet closes right before broadcastTx -> WALLET_NOT_OPEN -> remove record & throw.
    const origSetItem = localStorage.setItem.bind(localStorage);
    let locked = false;
    let closePromise: Promise<void> | null = null;
    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation((k: string, v: string) => {
      origSetItem(k, v);
      if (k === "btc-wallet-exit-claims" && !locked) {
        locked = true;
        closePromise = env.bark.closeWallet(wallet);
      }
    });

    await expect(env.exitActions.claimExits(wallet, PASS, ["c1"], 50_000)).rejects.toThrow("Wallet not open");
    await closePromise;
    setItemSpy.mockRestore();
    expect(barkState.broadcastCalls).toEqual([]);
    expect(env.emergencyExit.getExitClaims()).toEqual([]);

    // Case B: broadcastTx is rejected with WALLET_LOCKED_MESSAGE BEFORE starting (queued behind a running call).
    const wallet2 = await env.openPasswordWallet();
    const progEntered = deferred();
    const progHold = deferred<{ vtxoId: string; error?: string }[] | undefined>();
    barkState.hooks.onProgressExits = async () => {
      progEntered.resolve();
      return progHold.promise;
    };
    const claim2 = env.exitActions.claimExits(wallet2, PASS, ["c2"], 50_000);
    // Once extractTxFromPsbt finishes, occupy the FIFO queue with progressExits, then lock so broadcastTx never starts.
    let queuedLock: Promise<void> | null = null;
    let progRun: Promise<unknown> | null = null;
    const setItemSpy2 = vi.spyOn(localStorage, "setItem").mockImplementation((k: string, v: string) => {
      origSetItem(k, v);
      if (k === "btc-wallet-exit-claims" && !progRun) {
        progRun = wallet2.progressExits({});
        void progEntered.promise.then(() => {
          queuedLock = env.bark.closeWallet(wallet2);
          progHold.resolve([]);
        });
      }
    });
    await expect(claim2).rejects.toThrow(env.bark.WALLET_LOCKED_MESSAGE);
    await Promise.allSettled([progRun, queuedLock]);
    setItemSpy2.mockRestore();
    expect(barkState.broadcastCalls).toEqual([]);
    expect(env.emergencyExit.getExitClaims()).toEqual([]);

    // Case C: WALLET_LOCKED_MESSAGE from an untracked/post-start broadcast stays "unknown" and keeps the record.
    const fakePostStartWallet = {
      withAuth: () => ({
        drainExits: async () => ({ psbtBase64: "psbt:post", feeSats: 450, vtxoIds: ["c3"], skippedVtxoIds: [] }),
        signExitClaimInputs: async (p: string) => `signed:${p}`,
        broadcastTx: async () => {
          throw new Error(env.bark.WALLET_LOCKED_MESSAGE);
        },
      }),
    };
    const postStartOutcome = await env.exitActions.claimExits(fakePostStartWallet as never, PASS, ["c3"], 50_000);
    expect(postStartOutcome.kind).toBe("unknown");
    expect(env.emergencyExit.getExitClaims()).toHaveLength(1);
    expect(env.emergencyExit.getExitClaims()[0].vtxoIds).toEqual(["c3"]);
  });

  it("records a progressExits kill on worker restart for backoff, but not on an ordinary wallet lock", async () => {
    // 5a. Worker restart while progressExits is in flight records the kill timestamp.
    let wallet = await env.openPasswordWallet();
    let w = WorkerBridge.all.at(-1)!;
    const progEntered = deferred();
    barkState.hooks.onProgressExits = async () => {
      progEntered.resolve();
      return new Promise(() => {});
    };

    const startedAt = Date.now();
    const inFlightGuard = env.progressGuard.guardOnStart(env.progressGuard.INITIAL_GUARD, startedAt);
    env.progressGuard.saveProgressGuard(inFlightGuard);

    const progRun = wallet.progressExits({ feeRateSatPerVb: 999 } as never).catch((e: unknown) => e);
    await progEntered.promise;
    // Worker sanitized progressExits args to {}.
    expect(barkState.progressCalls).toEqual([{}]);

    w.crash("watchdog");
    expect((await progRun) as Error).toMatchObject({ message: env.bark.WORKER_RESTARTED_MESSAGE });

    const killedAt = env.progressGuard.takeProgressKilledAt();
    expect(killedAt).not.toBeNull();
    const nextGuard = env.progressGuard.guardOnLoad(env.progressGuard.loadProgressGuard(), Date.now(), killedAt);
    expect(nextGuard.failures).toBe(1);
    expect(env.progressGuard.mayAutoProgress(nextGuard, Date.now())).toBe(false);

    // 5b. Ordinary lock while progressExits is running waits for it to finish and records NO kill.
    env.progressGuard.clearProgressGuard();
    const progEntered2 = deferred();
    const progHold2 = deferred<{ vtxoId: string; error?: string }[] | undefined>();
    barkState.hooks.onProgressExits = async () => {
      progEntered2.resolve();
      return progHold2.promise;
    };
    wallet = await env.openPasswordWallet();
    w = WorkerBridge.all.at(-1)!;
    const progRun2 = wallet.progressExits({});
    await progEntered2.promise;

    const locking = env.bark.closeWallet(wallet);
    await flush(15);
    expect(w.terminated).toBe(false);

    progHold2.resolve([]);
    await expect(progRun2).resolves.toEqual([]);
    await locking;
    expect(w.terminated).toBe(true);
    expect(env.progressGuard.takeProgressKilledAt()).toBeNull();
  });
});
