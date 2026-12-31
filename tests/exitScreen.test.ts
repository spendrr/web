// @vitest-environment happy-dom
// Real React rendering tests for ExitSheet + useExitTracker + exitActions +
// exitModel + emergencyExit + vault crypto. Only the wallet client (bark) and
// browser storage are replaced; network and Worker calls are forbidden.
import React, { useState } from "react";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ArkInfo,
  EmergencyExitFeeEstimate,
  ExitCancelResult,
  ExitClaimTransaction,
  ExitVtxo,
  Movement,
  OnchainBalance,
  RoundState,
  Vtxo,
} from "@secondts/bark";
import type { WalletClient } from "../src/lib/wallet/bark";
import type { CallAuth } from "../src/lib/wallet/walletSession";
import type { EncryptedVault } from "../src/lib/vault/vaultCrypto";
import { cleanup, installNetworkGuard, render, type ScreenHandle } from "./helpers/render";

// --- Fake bark module (no real Worker / WASM) -------------------------------

const extractPsbtHook = vi.hoisted(() => ({ fn: undefined as ((psbt: string) => Promise<string>) | undefined }));

vi.mock("../src/lib/wallet/bark", () => ({
  WORKER_RESTARTED_MESSAGE: "Wallet worker restarted after becoming unresponsive — please unlock again.",
  hasCallStarted: () => true,
  pushWorkerWatchdogOverride: () => () => {},
  extractTxFromPsbt: async (psbtBase64: string) =>
    extractPsbtHook.fn ? extractPsbtHook.fn(psbtBase64) : `txhex:${psbtBase64}`,
}));

// --- Stateful in-memory fake WalletClient -----------------------------------

interface FakeWalletHooks {
  onVtxos?: () => Promise<Vtxo[] | undefined>;
  onStartExitForCoins?: (ids: string[], includeInRound: boolean) => Promise<{ started: string[]; skipped: { id: string; error: string }[] } | undefined>;
  onCancelExit?: (id: string) => Promise<ExitCancelResult | undefined>;
  onDrainExits?: (args: { vtxoIds?: string[]; address: string }) => Promise<ExitClaimTransaction | undefined>;
  onBroadcastTx?: (txHex: string) => Promise<string | undefined>;
  onGetExitVtxos?: () => Promise<ExitVtxo[] | undefined>;
  onEstimateFee?: (ids: string[]) => Promise<EmergencyExitFeeEstimate | undefined>;
}

interface FakeWalletState {
  vtxos: Map<string, Vtxo>;
  exits: Map<string, ExitVtxo>;
  pendingRoundInputIds: Set<string>;
  pendingRoundStates: RoundState[];
  history: Movement[];
  tipHeight: number;
  onchain: OnchainBalance;
  feeEstimate: EmergencyExitFeeEstimate;
  startCalls: { ids: string[]; includeInRound: boolean; auth: CallAuth }[];
  cancelCalls: { id: string; auth: CallAuth }[];
  drainCalls: { vtxoIds?: string[]; address: string; auth: CallAuth }[];
  broadcastCalls: { txHex: string; auth: CallAuth }[];
  hooks: FakeWalletHooks;
}

function makeVtxo(id: string, amountSats: number, state: Vtxo["state"] = { type: "spendable" }, expiryHeight = 905_000): Vtxo {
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

function makeExit(id: string, state: ExitVtxo["state"], amountSats = 50_000): ExitVtxo {
  return { vtxoId: id, amountSats, state, isClaimable: state.type === "claimable" };
}

function makeTx(txid: string, statusType: string) {
  const status =
    statusType === "confirmed"
      ? { type: "confirmed", childTxid: `c-${txid}`, block: { height: 899_990, hash: "00".repeat(32) }, origin: { type: "mempool" } }
      : statusType === "awaiting-confirmation"
        ? { type: "awaiting-confirmation", childTxid: `c-${txid}`, origin: { type: "mempool" } }
        : statusType === "awaiting-input-confirmation"
          ? { type: "awaiting-input-confirmation", txids: [] }
          : { type: statusType };
  return { txid, status } as never;
}

function createFakeWallet() {
  const state: FakeWalletState = {
    vtxos: new Map(),
    exits: new Map(),
    pendingRoundInputIds: new Set(),
    pendingRoundStates: [],
    history: [],
    tipHeight: 900_000,
    onchain: { confirmedSats: 50_000, pendingSats: 0, totalSats: 50_000 } as unknown as OnchainBalance,
    feeEstimate: {
      exitBroadcastFeeSats: 2_000,
      claimFeeSats: 450,
      fundable: true,
      txsToBroadcast: 2,
      feeRateSatPerVb: 5,
    } as unknown as EmergencyExitFeeEstimate,
    startCalls: [],
    cancelCalls: [],
    drainCalls: [],
    broadcastCalls: [],
    hooks: {},
  };

  const makeClient = (auth?: CallAuth): WalletClient =>
    ({
      fingerprint: "fp-exit-screen",
      openedAddress: "ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      withAuth: (next: CallAuth) => makeClient(next),
      onchainWallet: {
        sync: async () => state.tipHeight,
        tipHeight: async () => state.tipHeight,
        balance: async () => ({ ...state.onchain }),
      },
      arkInfo: async () => ({ vtxoExitDelta: 12 }) as unknown as ArkInfo,
      vtxos: async () => {
        const override = await state.hooks.onVtxos?.();
        return override ?? [...state.vtxos.values()].filter((v) => v.state.type === "spendable" || v.state.type === "locked");
      },
      allVtxos: async () => [...state.vtxos.values()],
      pendingRoundInputVtxos: async () =>
        [...state.pendingRoundInputIds].map((id) => state.vtxos.get(id) ?? makeVtxo(id, 10_000)),
      pendingRoundStates: async () => [...state.pendingRoundStates],
      history: async () => [...state.history],
      getExitVtxos: async () => {
        const override = await state.hooks.onGetExitVtxos?.();
        return override ?? [...state.exits.values()];
      },
      listClaimableExits: async () => [...state.exits.values()].filter((e) => e.state.type === "claimable"),
      progressExits: async () => [],
      syncExitLocks: async () => {
        const expiryHeights: Record<string, number> = {};
        for (const [id] of state.exits) {
          const v = state.vtxos.get(id);
          if (v) expiryHeights[id] = v.expiryHeight;
        }
        return { lock: [], unlock: [], expiryHeights, chainFallbacks: 0 };
      },
      estimateEmergencyExitFee: async (ids: string[]) => {
        const override = await state.hooks.onEstimateFee?.(ids);
        return override ?? { ...state.feeEstimate };
      },
      startExitForCoins: async (ids: string[], includeInRound: boolean) => {
        if (!auth) throw new Error("SPEND_AUTH_REQUIRED");
        state.startCalls.push({ ids: [...ids], includeInRound, auth });
        const override = await state.hooks.onStartExitForCoins?.(ids, includeInRound);
        if (override) return override;
        const started: string[] = [];
        for (const id of ids) {
          const v = state.vtxos.get(id);
          if (!v) continue;
          state.exits.set(id, makeExit(id, { type: "start", tipHeight: state.tipHeight }, v.amountSats));
          state.vtxos.set(id, { ...v, state: { type: "locked", holder: { type: "action", id: "spendrr-exit" } } });
          started.push(id);
        }
        return { started, skipped: [] };
      },
      cancelExit: async (id: string) => {
        if (!auth) throw new Error("SPEND_AUTH_REQUIRED");
        state.cancelCalls.push({ id, auth });
        const override = await state.hooks.onCancelExit?.(id);
        if (override) return override;
        const ex = state.exits.get(id);
        if (!ex) return { canceled: false, reason: { type: "not-exiting" as const } };
        if (ex.state.type === "start") {
          state.exits.set(id, makeExit(id, { type: "canceled", tipHeight: state.tipHeight }, ex.amountSats));
          const v = state.vtxos.get(id);
          if (v) state.vtxos.set(id, { ...v, state: { type: "spendable" } });
          return { canceled: true, reason: undefined };
        }
        return { canceled: false, reason: { type: "already-broadcast" as const } };
      },
      drainExits: async (args: { vtxoIds?: string[]; address: string }) => {
        if (!auth) throw new Error("SPEND_AUTH_REQUIRED");
        state.drainCalls.push({ vtxoIds: args.vtxoIds ? [...args.vtxoIds] : undefined, address: args.address, auth });
        const override = await state.hooks.onDrainExits?.(args);
        if (override) return override;
        const ids = args.vtxoIds ?? [];
        return {
          psbtBase64: `psbt:${args.address}:${ids.join(",")}`,
          feeSats: 450,
          vtxoIds: [...ids],
          skippedVtxoIds: [],
        };
      },
      signExitClaimInputs: async (psbtBase64: string) => {
        if (!auth) throw new Error("SPEND_AUTH_REQUIRED");
        return `signed:${psbtBase64}`;
      },
      broadcastTx: async (txHex: string) => {
        if (!auth) throw new Error("SPEND_AUTH_REQUIRED");
        state.broadcastCalls.push({ txHex, auth });
        const override = await state.hooks.onBroadcastTx?.(txHex);
        if (override !== undefined) return override;
        return `txid-${state.broadcastCalls.length}`;
      },
      unlockVtxos: async () => {},
    }) as unknown as WalletClient;

  return { state, client: makeClient() };
}

// --- Fake IndexedDB for passwordless deviceVault ----------------------------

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
      if (!store) {
        store = new Map();
        idbStores.set(dbName, store);
      }
      const db = {
        close() {},
        createObjectStore() {},
        transaction() {
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              put: (v: unknown, k: string) => {
                store!.set(k, v);
                return makeReq(k);
              },
              get: (k: string) => makeReq(store!.get(k)),
            }),
          };
          queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
          return tx;
        },
      };
      return makeReq(db);
    },
    deleteDatabase: (dbName: string) => {
      idbStores.delete(dbName);
      return makeReq(undefined);
    },
  };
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

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASS = "correct horse battery staple";
const ADDR_A = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const ATTACKER = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";

let mainVault: EncryptedVault;

beforeAll(async () => {
  const { encryptMnemonic } = await import("../src/lib/vault/vaultCrypto");
  mainVault = await encryptMnemonic(MNEMONIC, PASS);
}, 30_000);

// Imports loaded after mocks/globals are ready.
import ExitSheet from "../src/components/ExitSheet";
import { useExitTracker, type ExitTracker } from "../src/lib/exit/useExitTracker";
import { saveExitDestination } from "../src/lib/exit/exitActions";
import {
  clearExitDestinationTag,
  getExitDestinationAddress,
  setExitDestinationAddress,
  setExitLiveHint,
} from "../src/lib/exit/emergencyExit";
import { saveVault } from "../src/lib/vault/crypto";
import { createDeviceVault } from "../src/lib/vault/deviceVault";
import { setLang } from "../src/lib/i18n";
import { SEND_WATCHDOG_MS, WALLET_CALL_TIMEOUT_MS } from "../src/lib/wallet/walletCall";

// Minimal host mirroring Dashboard: owns useExitTracker and mounts/unmounts ExitSheet.
function ExitHost({
  wallet,
  initialOpen = true,
  spendableSats = 0,
  inRoundSats = 0,
  onTracker,
  onKickOut,
}: {
  wallet: WalletClient;
  initialOpen?: boolean;
  spendableSats?: number | null;
  inRoundSats?: number;
  onTracker?: (t: ExitTracker) => void;
  onKickOut?: (message: string) => void;
}) {
  const tracker = useExitTracker(wallet);
  onTracker?.(tracker);
  const [open, setOpen] = useState(initialOpen);
  return React.createElement(
    "div",
    null,
    React.createElement("button", { type: "button", onClick: () => setOpen(true) }, "Otevřít exit"),
    open
      ? React.createElement(ExitSheet, {
          wallet,
          tracker,
          spendableSats,
          inRoundSats,
          onClose: () => setOpen(false),
          onKickOut,
        })
      : null,
  );
}

async function advanceTimers(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function typeAddressAndValidate(screen: ScreenHandle, address: string): Promise<void> {
  const input = screen.getByPlaceholder(/bitcoinová adresa|bitcoin address/i);
  screen.type(input, address);
  // useAddressField debounces validation by 200ms.
  await advanceTimers(220);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.stubGlobal("__APP_VERSION__", "test");
  vi.stubGlobal("indexedDB", makeFakeIndexedDb());
  localStorage.clear();
  idbStores.clear();
  extractPsbtHook.fn = undefined;
  setLang("cs");
  installNetworkGuard();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ============================================================================
// Part A: Network guard
// ============================================================================

describe("test environment network guard", () => {
  it("fails immediately on unexpected fetch, WebSocket, or Worker calls", () => {
    expect(() => fetch("https://example.com")).toThrow("Unexpected network request");
    expect(() => new WebSocket("wss://example.com")).toThrow("Unexpected network request");
    expect(() => new Worker("worker.js")).toThrow("Unexpected Worker construction");
  });
});

// ============================================================================
// Part B: ExitSheet screen behavior
// ============================================================================

describe("ExitSheet start flow", () => {
  it("blocks start without an address, with an invalid address, or with a wrong password, then starts with the right password", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 60_000));
    state.vtxos.set("c2", makeVtxo("c2", 40_000));

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("100 000");

    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true }) as HTMLButtonElement;
    const passInput = screen.getByPlaceholder("Heslo");
    screen.type(passInput, PASS);

    // Without an address, the start button stays disabled.
    expect(startBtn.disabled).toBe(true);
    screen.click(startBtn);
    expect(state.startCalls).toEqual([]);

    // Invalid address shows validation error and keeps the button disabled.
    await typeAddressAndValidate(screen, "not-a-bitcoin-address");
    await screen.waitForText("Tohle není platná bitcoinová adresa.");
    expect(startBtn.disabled).toBe(true);

    // Valid address enables the button; wrong password is rejected without starting.
    await typeAddressAndValidate(screen, ADDR_A);
    await screen.waitFor(() => {
      expect(screen.queryByText("Tohle není platná bitcoinová adresa.")).toBeNull();
      expect(startBtn.disabled).toBe(false);
    });
    screen.type(passInput, "wrong-password");
    screen.click(startBtn);
    await screen.waitForText("Nesprávné heslo.");
    expect(state.startCalls).toEqual([]);

    // Right password starts the exit and transitions to progress.
    screen.type(passInput, PASS);
    screen.click(startBtn);
    await screen.waitForText("Posílám na blockchain");
    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0].ids.sort()).toEqual(["c1", "c2"]);
    expect(getExitDestinationAddress()).toBe(ADDR_A);
  });

  it("confirms with a second tap after the guard delay in a passwordless wallet and ignores a double click", async () => {
    await createDeviceVault(MNEMONIC);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    expect(screen.queryByPlaceholder("Heslo")).toBeNull();

    await typeAddressAndValidate(screen, ADDR_A);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));

    // First tap asks instead of starting.
    screen.click(startBtn);
    const confirmBtn = await screen.waitFor(() => screen.getByRole("button", { name: "Ano, spustit exit", exact: true }));
    expect(state.startCalls).toEqual([]);

    // Double click within CONFIRM_GUARD_MS (600ms) starts nothing.
    await advanceTimers(100);
    screen.click(confirmBtn);
    expect(state.startCalls).toEqual([]);
    expect(screen.queryByRole("button", { name: "Ano, spustit exit", exact: true })).not.toBeNull();

    // Past the guard delay, the second tap starts the exit.
    await advanceTimers(600);
    screen.click(confirmBtn);
    await screen.waitForText("Posílám na blockchain");
    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0].ids).toEqual(["c1"]);
    expect(state.startCalls[0].auth).toEqual({ noPassword: true });
  });

  it("refuses a tampered prefilled destination from storage, clears the input field, and starts nothing", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    setExitLiveHint(false);
    // Tamper stored address while leaving ADDR_A's tag so StartScreen prefills ATTACKER.
    setExitDestinationAddress(ATTACKER);

    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    // Let useAddressField's 200ms debounce validate the prefilled address.
    await advanceTimers(220);

    const addrInput = screen.getByPlaceholder(/bitcoinová adresa/) as HTMLInputElement;
    expect(addrInput.value).toBe(ATTACKER);

    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true }) as HTMLButtonElement;
    await screen.waitFor(() => expect(startBtn.disabled).toBe(false));
    screen.click(startBtn);

    await screen.waitForText(/Uložená cílová adresa neodpovídá/);
    expect(addrInput.value).toBe("");
    expect(getExitDestinationAddress()).toBeNull();
    expect(state.startCalls).toEqual([]);
  });

  it("refuses to start in a passwordless wallet when a new coin arrives after the amount was shown", async () => {
    await createDeviceVault(MNEMONIC);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 60_000));

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("60 000");

    await typeAddressAndValidate(screen, ADDR_A);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    const confirmBtn = await screen.waitFor(() => screen.getByRole("button", { name: "Ano, spustit exit", exact: true }));
    await advanceTimers(700);

    // New coin arrives between rendering 60 000 sats and confirming the start.
    state.vtxos.set("c2", makeVtxo("c2", 80_000));
    screen.click(confirmBtn);

    await screen.waitForText("Mince se mezitím změnily.");
    expect(state.startCalls).toEqual([]);
    await screen.waitForText("140 000");
  });

  it("waits for fee check before enabling start, kicks out with zero on-chain fees, and requires ack when underfunded", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    state.onchain = { confirmedSats: 0, pendingSats: 0, totalSats: 0 } as unknown as OnchainBalance;

    const feeGate = deferred<EmergencyExitFeeEstimate | undefined>();
    state.hooks.onEstimateFee = async () => feeGate.promise;

    const kicked: string[] = [];
    const screen = render(React.createElement(ExitHost, { wallet: client, onKickOut: (m) => kicked.push(m) }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);

    // While fee check is still pending (fees === null), Start must stay disabled.
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    screen.click(startBtn);
    expect(state.startCalls).toEqual([]);

    // Fee check resolves with 0 confirmed on-chain sats -> clicking Start kicks out and starts nothing.
    feeGate.resolve({
      exitBroadcastFeeSats: 4_000,
      claimFeeSats: 450,
      fundable: false,
      txsToBroadcast: 2,
      feeRateSatPerVb: 5,
    } as unknown as EmergencyExitFeeEstimate);
    await screen.waitForText(/Na poplatky chybí/);
    expect(screen.queryByRole("checkbox", { name: /Spustit i tak/ })).toBeNull();
    await screen.waitFor(() => expect(startBtn.disabled).toBe(false));
    screen.click(startBtn);
    expect(kicked).toEqual(["Nemáš on-chain peníze na poplatky."]);
    expect(state.startCalls).toEqual([]);
    screen.unmount();

    // Underfunded but non-zero confirmed balance (1 000 < 4 000): must tick acknowledgment checkbox first.
    state.onchain = { confirmedSats: 1_000, pendingSats: 0, totalSats: 1_000 } as unknown as OnchainBalance;
    state.hooks.onEstimateFee = undefined;
    state.feeEstimate = {
      exitBroadcastFeeSats: 4_000,
      claimFeeSats: 450,
      fundable: false,
      txsToBroadcast: 2,
      feeRateSatPerVb: 5,
    } as unknown as EmergencyExitFeeEstimate;

    const screen2 = render(React.createElement(ExitHost, { wallet: client }));
    await screen2.waitForText(/Na poplatky chybí ~3 000 sats/);
    await typeAddressAndValidate(screen2, ADDR_A);
    screen2.type(screen2.getByPlaceholder("Heslo"), PASS);

    const startBtn2 = screen2.getByRole("button", { name: "Spustit nouzový exit", exact: true }) as HTMLButtonElement;
    expect(startBtn2.disabled).toBe(true);
    screen2.click(startBtn2);
    expect(state.startCalls).toEqual([]);

    const ackCheckbox = screen2.getByRole("checkbox", { name: /Spustit i tak, počká na doplnění/ });
    screen2.click(ackCheckbox);
    await screen2.waitFor(() => expect(startBtn2.disabled).toBe(false));
    screen2.click(startBtn2);
    await screen2.waitForText("Exit stojí");
    expect(state.startCalls).toHaveLength(1);
  });

  it("tells the user when bark refuses every coin instead of silently staying on StartScreen", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    state.hooks.onStartExitForCoins = async (ids) => ({
      started: [],
      skipped: ids.map((id) => ({ id, error: "Non-Standard VTXO" })),
    });

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);

    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true }) as HTMLButtonElement;
    await screen.waitFor(() => expect(startBtn.disabled).toBe(false));
    screen.click(startBtn);

    await screen.waitForText("Exit se nespustil pro žádnou minci.");
    expect(screen.queryByText("Nouzový exit z Ark")).not.toBeNull();
  });
});

describe("screen promises match executed start and claim", () => {
  it("passes the exact coins, amount, and destination shown on screen to start and claim", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("free", makeVtxo("free", 60_000));
    state.vtxos.set("inround", makeVtxo("inround", 30_000));
    state.vtxos.set("dust", makeVtxo("dust", 200));
    state.pendingRoundInputIds.add("inround");

    let trackerRef!: ExitTracker;
    const screen = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await screen.waitForText("60 000");
    await screen.waitForText(/30 000 sats je právě v obnově mincí/);

    // Toggling the in-round checkbox changes the promised amount to 90 000 and back to 60 000.
    const inRoundCheckbox = screen.getByRole("checkbox", { name: /Přidat je hned/ });
    screen.click(inRoundCheckbox);
    await screen.waitForText("90 000");
    screen.click(inRoundCheckbox);
    await screen.waitForText("60 000");

    // Start with includeInRound unchecked: only "free" (60 000 sats) is started to ADDR_A.
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    await screen.waitForText("Posílám na blockchain");

    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0].ids).toEqual(["free"]);
    expect(state.startCalls[0].includeInRound).toBe(false);
    expect(getExitDestinationAddress()).toBe(ADDR_A);

    // Move "free" to claimable and claim: drainExits receives exact coin id & destination.
    state.exits.set(
      "free",
      makeExit("free", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 60_000),
    );
    await act(async () => {
      await trackerRef.refresh();
    });
    const claimBtn = await screen.waitFor(() => screen.getByRole("button", { name: /Poslat 60 000 sats na moji adresu/ }));
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(claimBtn);
    await screen.waitForText(/odesláno, peněženka ho brzy uvidí/);

    expect(state.drainCalls).toHaveLength(1);
    expect(state.drainCalls[0].vtxoIds).toEqual(["free"]);
    expect(state.drainCalls[0].address).toBe(ADDR_A);
    expect(state.broadcastCalls).toHaveLength(1);
  });

  it("refuses to start unconfirmed coins that arrived after the password start screen loaded", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 60_000));

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("60 000");

    await typeAddressAndValidate(screen, ADDR_A);
    const passInput = screen.getByPlaceholder("Heslo") as HTMLInputElement;
    screen.type(passInput, PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));

    // A new 80 000 sat payment arrives before the user clicks Start.
    state.vtxos.set("c2", makeVtxo("c2", 80_000));
    screen.click(startBtn);
    await screen.waitForText("Mince se mezitím změnily.");
    expect(state.startCalls).toEqual([]);
    await screen.waitForText("140 000");
    expect((screen.getByPlaceholder("Heslo") as HTMLInputElement).value).toBe("");
  });

  it("refuses to add unconfirmed coins that arrived after the password add-coins panel loaded", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "existing",
      makeExit("existing", { type: "processing", tipHeight: 900_000, transactions: [makeTx("t1", "awaiting-confirmation")] }, 50_000),
    );
    state.vtxos.set("c1", makeVtxo("c1", 40_000));

    const screen = render(React.createElement(ExitHost, { wallet: client, spendableSats: 40_000 }));
    await screen.waitForText("Posílám na blockchain");
    screen.click(screen.getByRole("button", { name: "Přidat mince", exact: true }));
    await screen.waitForText(/Přidat 40 000 sats do exitu/);

    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const addBtn = screen.getByRole("button", { name: /Přidat 40 000 sats do exitu/ });
    // A new 30 000 sat coin arrives before the user confirms adding coins.
    state.vtxos.set("c2", makeVtxo("c2", 30_000));
    screen.click(addBtn);

    await screen.waitForText("Mince se mezitím změnily.");
    expect(state.startCalls).toEqual([]);
    await screen.waitForText(/Přidat 70 000 sats do exitu/);
    expect((screen.getByPlaceholder("Heslo") as HTMLInputElement).value).toBe("");
  });
});

describe("ExitSheet progress states", () => {
  it("renders broadcasting, fee-stalled, partial cancel failure, ready, and done screens", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();

    // 1. Broadcasting (waiting for confirmation).
    state.vtxos.set("c1", makeVtxo("c1", 50_000, { type: "locked", holder: { type: "action", id: "spendrr-exit" } }));
    state.vtxos.set("c2", makeVtxo("c2", 30_000, { type: "locked", holder: { type: "action", id: "spendrr-exit" } }));
    state.exits.set(
      "c1",
      makeExit("c1", { type: "processing", tipHeight: 900_000, transactions: [makeTx("t1", "confirmed"), makeTx("t2", "awaiting-confirmation")] }, 50_000),
    );
    state.exits.set("c2", makeExit("c2", { type: "start", tipHeight: 900_000 }, 30_000));

    let trackerRef!: ExitTracker;
    const screen = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await screen.waitForText("Posílám na blockchain");
    await screen.waitForText("Potvrzeno 1 z 2 transakcí.");

    // 2. Partial cancel failure: c2 cancels, c3 refuses as already-broadcast.
    state.exits.set(
      "c3",
      makeExit("c3", { type: "processing", tipHeight: 900_000, transactions: [makeTx("t3", "awaiting-cpfp-broadcast")] }, 20_000),
    );
    state.hooks.onCancelExit = async (id) =>
      id === "c3" ? { canceled: false, reason: { type: "already-broadcast" } } : undefined;
    await act(async () => {
      await trackerRef.refresh();
    });
    screen.click(screen.getByRole("button", { name: "Zrušit", exact: true }));
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(screen.getByRole("button", { name: "Zrušit exit těchto mincí", exact: true }));
    await screen.waitForText(/Některé mince zrušit nešlo:.*poslední transakce už odešla/);
    state.hooks.onCancelExit = undefined;

    // 3. Missing on-chain fees -> heading switches to "Exit stojí" with fee alert.
    state.exits.clear();
    state.exits.set(
      "c1",
      makeExit("c1", { type: "processing", tipHeight: 900_000, transactions: [makeTx("t2", "awaiting-cpfp-broadcast")] }, 50_000),
    );
    state.onchain = { confirmedSats: 500, pendingSats: 0, totalSats: 500 } as unknown as OnchainBalance;
    state.feeEstimate = {
      exitBroadcastFeeSats: 4_000,
      claimFeeSats: 450,
      fundable: false,
      txsToBroadcast: 1,
      feeRateSatPerVb: 10,
    } as unknown as EmergencyExitFeeEstimate;
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Exit stojí");
    await screen.waitForText(/Na poplatky chybí on-chain peníze/);

    // 4. Ready to claim.
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Připraveno k vyzvednutí");
    const claimBtn = screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ });
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(claimBtn);
    await screen.waitForText(/odesláno, peněženka ho brzy uvidí/);

    // 5. Done after confirmation.
    state.exits.set("c1", makeExit("c1", { type: "claimed", tipHeight: 900_025, txid: "txid-1", block: { height: 900_025, hash: "00".repeat(32) } }, 50_000));
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Nouzový exit dokončen");
    await screen.waitForText(/49 550 sats/);
    await screen.waitForText(/Poplatek 450 sats/);
  });
});

describe("ExitSheet claim safeguards", () => {
  it("shows the full address before passwordless claim and stops payout when storage is tampered or untagged", async () => {
    await createDeviceVault(MNEMONIC);
    await saveExitDestination(ADDR_A, null);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    const sendBtn = await screen.waitFor(() => screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }));

    // Before first press, the full address is not shown yet.
    expect(screen.text()).not.toContain(ADDR_A);
    screen.click(sendBtn);
    // First press displays the full address and asks for confirmation without sending.
    const yesBtn = await screen.waitFor(() => screen.getByRole("button", { name: /Ano, poslat 50 000 sats/ }));
    expect(screen.text().replace(/\s/g, "")).toContain(ADDR_A);
    expect(state.drainCalls).toEqual([]);

    // Tamper stored address outside the app -> payout is refused and nothing leaves.
    setExitDestinationAddress(ATTACKER);
    await advanceTimers(700);
    screen.click(yesBtn);
    await screen.waitForText(/Uložená cílová adresa neodpovídá/);
    expect(state.drainCalls).toEqual([]);
    expect(state.broadcastCalls).toEqual([]);

    // Missing tag also blocks payout (gate asks again because the address changed).
    setExitDestinationAddress(ADDR_A);
    clearExitDestinationTag();
    screen.rerender(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText(/Adresa není potvrzená/);
    screen.click(screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }));
    const yesAgain = await screen.waitFor(() => screen.getByRole("button", { name: /Ano, poslat 50 000 sats/ }));
    await advanceTimers(700);
    screen.click(yesAgain);
    await screen.waitForText(/Cílová adresa není potvrzená/);
    expect(state.drainCalls).toEqual([]);
    expect(state.broadcastCalls).toEqual([]);
  });

  it("shows the full destination address before claiming in a password wallet while keeping the short table row", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("Připraveno k vyzvednutí");
    expect(screen.text().replace(/\s/g, "")).toContain(ADDR_A);
    // The facts table keeps the shortened address, while ex-readback shows the full address
    // with the first and last 6 characters highlighted in <strong>.
    const shortAddr = `${ADDR_A.slice(0, 10)}…${ADDR_A.slice(-8)}`;
    expect(screen.text()).toContain(shortAddr);
    const readback = document.querySelector(".ex-panel--claim .ex-readback");
    expect(readback).not.toBeNull();
    expect(readback!.textContent?.replace(/\s/g, "")).toBe(ADDR_A);
    const strongs = [...readback!.querySelectorAll("strong")].map((el) => el.textContent);
    expect(strongs).toEqual([ADDR_A.slice(0, 6), ADDR_A.slice(-6)]);
  });

  it("pays out only once on a rapid double click, disables the claim button while claiming, and hides it once sent", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );

    const bcastHold = deferred<string | undefined>();
    state.hooks.onBroadcastTx = async () => bcastHold.promise;

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    const sendBtn = (await screen.waitFor(() =>
      screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }),
    )) as HTMLButtonElement;
    screen.type(screen.getByPlaceholder("Heslo"), PASS);

    // Two rapid clicks back-to-back, plus another click while broadcast is in flight.
    screen.click(sendBtn);
    screen.click(sendBtn);
    await screen.waitForText("Odesílám");
    expect(sendBtn.disabled).toBe(true);
    await screen.waitFor(() => expect(state.broadcastCalls).toHaveLength(1));
    screen.click(sendBtn);

    bcastHold.resolve("txid-once");
    await screen.waitForText(/odesláno, peněženka ho brzy uvidí/);
    expect(screen.queryByRole("button", { name: /Poslat .* na moji adresu/ })).toBeNull();
    expect(state.drainCalls).toHaveLength(1);
    expect(state.broadcastCalls).toHaveLength(1);
  });
});

describe("closing and reopening ExitSheet across every step", () => {
  it("loses nothing and does not restart or re-claim when closed and reopened during start, progress, claim, and done", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));

    let trackerRef!: ExitTracker;
    const screen = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await screen.waitForText("50 000");

    // 1. Start exit, then close and reopen sheet -> stays on progress, does not re-start.
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    await screen.waitForText("Posílám na blockchain");

    screen.click(screen.getByRole("button", { name: "Zavřít", exact: true }));
    await advanceTimers(300); // SHEET_EXIT_MS = 260ms
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.click(screen.getByRole("button", { name: "Otevřít exit", exact: true }));
    await screen.waitForText("Posílám na blockchain");
    expect(state.startCalls).toHaveLength(1);

    // 2. Broadcasting progress: full remount (simulating app reopen) preserves tx count via txsSeen.
    state.exits.set(
      "c1",
      makeExit("c1", { type: "processing", tipHeight: 900_001, transactions: [makeTx("t1", "confirmed"), makeTx("t2", "awaiting-confirmation")] }, 50_000),
    );
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Potvrzeno 1 z 2 transakcí.");
    screen.unmount();

    const reopened = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await reopened.waitForText("Potvrzeno 1 z 2 transakcí.");
    expect(state.startCalls).toHaveLength(1);

    // 3. Claim sent: close and remount -> shows pending claim, never offers a second claim.
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );
    await act(async () => {
      await trackerRef.refresh();
    });
    const claimBtn = await reopened.waitFor(() => reopened.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }));
    reopened.type(reopened.getByPlaceholder("Heslo"), PASS);
    reopened.click(claimBtn);
    await reopened.waitForText(/odesláno, peněženka ho brzy uvidí/);
    reopened.unmount();

    const afterClaim = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await afterClaim.waitForText(/odesláno, peněženka ho brzy uvidí/);
    expect(afterClaim.queryByRole("button", { name: /Poslat .* na moji adresu/ })).toBeNull();
    expect(state.broadcastCalls).toHaveLength(1);

    // 4. Done: closing without dismissing keeps the Done screen on reopen until "Hotovo" is pressed.
    state.exits.set("c1", makeExit("c1", { type: "claimed", tipHeight: 900_025, txid: "txid-1", block: { height: 900_025, hash: "00".repeat(32) } }, 50_000));
    await act(async () => {
      await trackerRef.refresh();
    });
    await afterClaim.waitForText("Nouzový exit dokončen");
    afterClaim.unmount();

    const afterDone = render(React.createElement(ExitHost, { wallet: client }));
    await afterDone.waitForText("Nouzový exit dokončen");
    afterDone.click(afterDone.getByRole("button", { name: "Hotovo", exact: true }));
    await advanceTimers(300);
    expect(afterDone.queryByRole("dialog")).toBeNull();
  });
});

describe("errors and timeouts never masquerade as success or certain failure", () => {
  it("keeps showing progress on read errors and treats a broadcast timeout as unknown rather than success or rejection", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );

    let trackerRef!: ExitTracker;
    const screen = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await screen.waitForText("Připraveno k vyzvednutí");

    // 1. Read failure keeps the live progress screen and reports retryable error.
    state.hooks.onGetExitVtxos = async () => {
      throw new Error("esplora down");
    };
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText(/Poslední kontrola selhala \(esplora down\), zkouším znovu\./);
    expect(screen.queryByText("Připraveno k vyzvednutí")).not.toBeNull();
    expect(screen.queryByText("Nouzový exit dokončen")).toBeNull();
    state.hooks.onGetExitVtxos = undefined;

    // 2. Explicit node rejection shows rejected message and allows retrying.
    state.hooks.onBroadcastTx = async () => {
      throw new Error('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee"}');
    };
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }));
    await screen.waitForText(/Síť transakci odmítla, nic neodešlo/);
    expect(screen.queryByRole("button", { name: /Poslat 50 000 sats na moji adresu/ })).not.toBeNull();

    // 3. Broadcast timeout: neither success ("Nouzový exit dokončen") nor certain rejection;
    // displays the uncertain status and hides the claim button during CLAIM_GRACE_MS.
    state.hooks.onBroadcastTx = () => new Promise(() => {});
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(screen.getByRole("button", { name: /Poslat 50 000 sats na moji adresu/ }));
    // Wait until broadcastTx is actually invoked (after async PBKDF2 verify), then expire its timeout.
    await screen.waitFor(() => expect(state.broadcastCalls).toHaveLength(2));
    await advanceTimers(WALLET_CALL_TIMEOUT_MS);

    await screen.waitForText(/síť neodpověděla; když neodešla, do 15 min půjde poslat znovu/);
    expect(screen.queryByText("Nouzový exit dokončen")).toBeNull();
    expect(screen.queryByText(/Síť transakci odmítla/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Poslat .* na moji adresu/ })).toBeNull();
  });

  it("checks tracker state and switches to progress when a timed-out start actually started", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    state.hooks.onStartExitForCoins = async (ids) => {
      // Simulate the worker having registered the exit before the reply timed out.
      state.exits.set(ids[0], makeExit(ids[0], { type: "start", tipHeight: 900_000 }, 50_000));
      return new Promise(() => {});
    };

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);

    await screen.waitFor(() => expect(state.startCalls).toHaveLength(1));
    await advanceTimers(SEND_WATCHDOG_MS);

    await screen.waitForText("Posílám na blockchain");
    expect(screen.queryByRole("button", { name: "Spustit nouzový exit", exact: true })).toBeNull();
  });

  it("says it is not sure at once, without waiting for a wallet that no longer answers", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    let hung = false;
    state.hooks.onStartExitForCoins = async () => {
      hung = true;
      return new Promise(() => {});
    };
    // The worker runs one call at a time: nothing is answered behind a start that hangs.
    state.hooks.onGetExitVtxos = async () => (hung ? new Promise<never>(() => {}) : undefined);

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    await screen.waitFor(() => expect(state.startCalls).toHaveLength(1));
    await advanceTimers(SEND_WATCHDOG_MS);

    expect(screen.text()).toContain("Nevíme jistě, jestli exit začal.");
  });

  it.each([true, false])("drops an earlier exit's summary after a timed-out start only when the new exit runs (runs: %s)", async (runs) => {
    saveVault(mainVault);
    const claim = { txid: "old", address: ADDR_A, vtxoIds: ["c0"], arrivedSats: 77_000, feeSats: 100 };
    const old = { claims: { "1": claim }, dismissed: true, updatedAt: 1 };
    localStorage.setItem("btc-wallet-exit-completion", JSON.stringify(old));
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    state.hooks.onStartExitForCoins = async (ids) => {
      if (runs) state.exits.set(ids[0], makeExit(ids[0], { type: "start", tipHeight: 900_000 }, 50_000));
      return new Promise(() => {});
    };

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    await screen.waitFor(() => expect(state.startCalls).toHaveLength(1));
    await advanceTimers(SEND_WATCHDOG_MS);
    await screen.waitForText(runs ? "Posílám na blockchain" : /jestli exit začal/);

    await screen.waitFor(() => expect(localStorage.getItem("btc-wallet-exit-completion") === null).toBe(runs));
  });

  it("reports uncertain start truthfully in Czech and English and hides immediate retry when a timed-out start is not confirmed", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));
    state.hooks.onStartExitForCoins = async () => new Promise(() => {});

    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);

    await screen.waitFor(() => expect(state.startCalls).toHaveLength(1));
    await advanceTimers(SEND_WATCHDOG_MS);

    await screen.waitForText("Nevíme jistě, jestli exit začal. Zavři okno a za chvíli stav zkontroluj.");
    expect(screen.queryByRole("button", { name: "Spustit nouzový exit", exact: true })).toBeNull();
    expect(screen.queryByText("Počkej chvíli…")).toBeNull();

    // Switching to English shows the English wording and still hides the start button.
    act(() => setLang("en"));
    await screen.waitForText("We can't be sure the exit started. Close this window and check the status in a moment.");
    expect(screen.queryByRole("button", { name: "Start emergency exit", exact: true })).toBeNull();
  });

  it("reports nothing started and keeps the retry button when reading coins times out before startExitForCoins", async () => {
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));

    // 1. StartScreen: vtxos() times out inside startExit -> nothing started, button stays and retries cleanly.
    const screen = render(React.createElement(ExitHost, { wallet: client }));
    await screen.waitForText("50 000");
    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    const startBtn = screen.getByRole("button", { name: "Spustit nouzový exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));

    const vtxosEntered = deferred();
    state.hooks.onVtxos = () => {
      vtxosEntered.resolve();
      return new Promise(() => {});
    };
    screen.click(startBtn);
    await vtxosEntered.promise;
    await advanceTimers(WALLET_CALL_TIMEOUT_MS);

    await screen.waitForText("Vypršel čas při načítání mincí, nic se nespustilo. Zkus to znovu.");
    expect(state.startCalls).toEqual([]);
    expect(screen.queryByText(/Nevíme jistě/)).toBeNull();
    expect(screen.getByRole("button", { name: "Spustit nouzový exit", exact: true })).toBeTruthy();

    // Once vtxos() recovers, retrying with the same button succeeds.
    state.hooks.onVtxos = undefined;
    screen.click(screen.getByRole("button", { name: "Spustit nouzový exit", exact: true }));
    await screen.waitForText("Posílám na blockchain");
    expect(state.startCalls).toHaveLength(1);
    screen.unmount();

    // 2. AddCoinsPanel (tested in English): vtxos() times out inside startExit -> nothing started, add button stays.
    setLang("en");
    await saveExitDestination(ADDR_A, PASS);
    state.vtxos.set("c2", makeVtxo("c2", 30_000));
    const addScreen = render(React.createElement(ExitHost, { wallet: client, spendableSats: 30_000 }));
    await addScreen.waitForText("Sending to the blockchain");
    addScreen.click(addScreen.getByRole("button", { name: "Add coins", exact: true }));
    await addScreen.waitForText(/Add 30,000 sats to the exit/);

    addScreen.type(addScreen.getByPlaceholder("Password"), PASS);
    const addVtxosEntered = deferred();
    state.hooks.onVtxos = () => {
      addVtxosEntered.resolve();
      return new Promise(() => {});
    };
    addScreen.click(addScreen.getByRole("button", { name: /Add 30,000 sats to the exit/ }));
    await addVtxosEntered.promise;
    await advanceTimers(WALLET_CALL_TIMEOUT_MS);

    await addScreen.waitForText("Timed out reading coins, nothing started. Try again.");
    expect(state.startCalls).toHaveLength(1);
    expect(addScreen.queryByText(/We can't be sure/)).toBeNull();
    expect(addScreen.getByRole("button", { name: /Add 30,000 sats to the exit/ })).toBeTruthy();
  });

  it("reports uncertain coin addition truthfully in Czech and English in AddCoinsPanel when startExitForCoins times out", async () => {
    saveVault(mainVault);
    await saveExitDestination(ADDR_A, PASS);
    const { state, client } = createFakeWallet();
    state.exits.set(
      "existing",
      makeExit("existing", { type: "processing", tipHeight: 900_000, transactions: [makeTx("t1", "awaiting-confirmation")] }, 50_000),
    );
    state.vtxos.set("c1", makeVtxo("c1", 40_000));
    state.hooks.onStartExitForCoins = async () => new Promise(() => {});

    const screen = render(React.createElement(ExitHost, { wallet: client, spendableSats: 40_000 }));
    await screen.waitForText("Posílám na blockchain");
    screen.click(screen.getByRole("button", { name: "Přidat mince", exact: true }));
    await screen.waitForText(/Přidat 40 000 sats do exitu/);

    screen.type(screen.getByPlaceholder("Heslo"), PASS);
    screen.click(screen.getByRole("button", { name: /Přidat 40 000 sats do exitu/ }));

    await screen.waitFor(() => expect(state.startCalls).toHaveLength(1));
    await advanceTimers(SEND_WATCHDOG_MS);

    await screen.waitForText("Nevíme jistě, jestli se mince přidaly. Zavři okno a za chvíli stav zkontroluj.");
    expect(screen.queryByText(/jestli exit začal/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Přidat 40 000 sats do exitu/ })).toBeNull();

    act(() => setLang("en"));
    await screen.waitForText("We can't be sure the coins were added. Close this window and check the status in a moment.");
    expect(screen.queryByRole("button", { name: /Add 40,000 sats to the exit/ })).toBeNull();
  });
});

describe("Czech and English language pass", () => {
  it("completes the full exit flow in English and switches back cleanly to Czech", async () => {
    setLang("en");
    saveVault(mainVault);
    const { state, client } = createFakeWallet();
    state.vtxos.set("c1", makeVtxo("c1", 50_000));

    let trackerRef!: ExitTracker;
    const screen = render(React.createElement(ExitHost, { wallet: client, onTracker: (t) => (trackerRef = t) }));
    await screen.waitForText("Emergency exit from Ark");
    await screen.waitForText("50,000");

    await typeAddressAndValidate(screen, ADDR_A);
    screen.type(screen.getByPlaceholder("Password"), PASS);
    const startBtn = screen.getByRole("button", { name: "Start emergency exit", exact: true });
    await screen.waitFor(() => expect((startBtn as HTMLButtonElement).disabled).toBe(false));
    screen.click(startBtn);
    await screen.waitForText("Sending to the blockchain");

    state.exits.set(
      "c1",
      makeExit("c1", { type: "claimable", tipHeight: 900_020, claimableSince: { height: 900_015, hash: "00".repeat(32) }, lastScannedBlock: undefined }, 50_000),
    );
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Ready to claim");
    screen.type(screen.getByPlaceholder("Password"), PASS);
    screen.click(screen.getByRole("button", { name: /Send 50,000 sats to my address/ }));
    await screen.waitForText(/sent, the wallet will see it shortly/);

    state.exits.set("c1", makeExit("c1", { type: "claimed", tipHeight: 900_025, txid: "txid-1", block: { height: 900_025, hash: "00".repeat(32) } }, 50_000));
    await act(async () => {
      await trackerRef.refresh();
    });
    await screen.waitForText("Emergency exit complete");

    // Switching back to Czech updates the rendered screen.
    act(() => setLang("cs"));
    await screen.waitForText("Nouzový exit dokončen");
  });
});
