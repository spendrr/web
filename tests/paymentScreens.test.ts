// Tests all four payment screens (SendPanel, ChatPaySheet, GiftComposeModal,
// BumpOverlay) on PAYMENT_NOT_STARTED vs unknown outcome (worker restart).
// Runs the real React components in Node via a minimal stateful hook harness.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.hoisted(() => {
  if (typeof globalThis.window === "undefined") {
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "https://spendrr.test", href: "https://spendrr.test/" },
        history: { pushState: () => {}, back: () => {}, state: null },
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
        setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
        clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
      },
      writable: true,
      configurable: true,
    });
  }
});

// --- Minimal hook harness for rendering function components in Node ----------
const hooks = vi.hoisted(() => {
  type Cleanup = void | (() => void);
  const state: unknown[] = [];
  const effectDeps: (readonly unknown[] | undefined)[] = [];
  const cleanups: (Cleanup | undefined)[] = [];
  const pendingEffects: { idx: number; fn: () => Cleanup }[] = [];
  let cursor = 0;

  const sameDeps = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
    a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  return {
    reset() {
      for (const c of cleanups) if (typeof c === "function") c();
      state.length = 0;
      effectDeps.length = 0;
      cleanups.length = 0;
      pendingEffects.length = 0;
      cursor = 0;
    },
    beginRender() {
      cursor = 0;
      pendingEffects.length = 0;
    },
    flushEffects() {
      const batch = pendingEffects.splice(0);
      for (const { idx, fn } of batch) {
        const prev = cleanups[idx];
        if (typeof prev === "function") prev();
        cleanups[idx] = fn();
      }
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in state)) state[idx] = typeof init === "function" ? (init as () => T)() : init;
      const set = (next: T | ((prev: T) => T)) => {
        state[idx] = typeof next === "function" ? (next as (prev: T) => T)(state[idx] as T) : next;
      };
      return [state[idx] as T, set];
    },
    useRef<T>(init: T): { current: T } {
      const idx = cursor++;
      if (!(idx in state)) state[idx] = { current: init };
      return state[idx] as { current: T };
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const idx = cursor++;
      const prev = state[idx] as { val: T; deps?: readonly unknown[] } | undefined;
      if (prev && sameDeps(prev.deps, deps)) return prev.val;
      const val = fn();
      state[idx] = { val, deps };
      return val;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: readonly unknown[]): void {
      const idx = cursor++;
      if (!sameDeps(effectDeps[idx], deps)) {
        effectDeps[idx] = deps;
        pendingEffects.push({ idx, fn });
      }
    },
    useSyncExternalStore<T>(_sub: unknown, snap: () => T): T {
      cursor++;
      return snap();
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: hooks.useState,
    useRef: hooks.useRef,
    useMemo: hooks.useMemo,
    useCallback: hooks.useCallback,
    useEffect: hooks.useEffect,
    useLayoutEffect: hooks.useEffect,
    useSyncExternalStore: hooks.useSyncExternalStore,
  };
});

const spies = vi.hoisted(() => ({
  offline: false,
  engineMode: "off" as "off" | "shadow" | "live",
  refreshNoteSafe: false,
  refundQuick: vi.fn(),
  chargeQuick: vi.fn(),
  putGift: vi.fn(async () => {}),
  deleteGift: vi.fn(async () => {}),
  encryptGiftMnemonic: vi.fn(async () => ({ iv: "iv", ct: "ct" })),
  deriveGiftFundingAddress: vi.fn(async () => "ark1giftfunding"),
  generateMnemonic: vi.fn(async () => "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"),
  bumpSession: null as null | {
    emit: (o: unknown) => void;
    announceSending: ReturnType<typeof vi.fn>;
    reportSendResult: ReturnType<typeof vi.fn>;
    abandonSending: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    closed: boolean;
  },
}));

vi.mock("../src/lib/send/quickPay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/send/quickPay")>();
  return {
    ...actual,
    refundQuick: spies.refundQuick,
    chargeQuick: spies.chargeQuick,
    quickDecision: () => ({ ok: true }),
    scanAutoQuick: () => false,
    loadQuickState: () => ({ count: 0, spentSats: 0, windowStart: Date.now() }),
  };
});

vi.mock("../src/lib/chat/chatClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/chat/chatClient")>();
  return {
    ...actual,
    sendPayload: vi.fn(async () => {}),
    addSchedule: vi.fn(),
    markSchedulePaid: vi.fn(),
  };
});

vi.mock("../src/lib/gift/giftStore", () => ({
  putGift: spies.putGift,
  deleteGift: spies.deleteGift,
  encryptGiftMnemonic: spies.encryptGiftMnemonic,
}));

vi.mock("../src/lib/wallet/bark", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/wallet/bark")>();
  return {
    ...actual,
    deriveGiftFundingAddress: spies.deriveGiftFundingAddress,
    generateMnemonic: spies.generateMnemonic,
  };
});

vi.mock("../src/lib/bump/bump", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/bump/bump")>();
  class MockBumpSession {
    closed = false;
    announceSending = vi.fn(async () => true);
    reportSendResult = vi.fn();
    abandonSending = vi.fn();
    stop = vi.fn(() => {
      this.closed = true;
    });
    private cb: (o: unknown) => void;
    constructor(_addr: string, cb: (o: unknown) => void) {
      this.cb = cb;
      spies.bumpSession = {
        emit: (o: unknown) => this.cb(o),
        announceSending: this.announceSending,
        reportSendResult: this.reportSendResult,
        abandonSending: this.abandonSending,
        stop: this.stop,
        get closed() {
          return false;
        },
      };
    }
    start(): Promise<void> {
      this.cb({
        kind: "sending",
        peerAddress: "ark1bumppeer",
        emoji: "🦊 🌙 ⚡",
        flow: { stage: "entering", amountSats: null, peerLost: false },
      });
      return Promise.resolve();
    }
    choose = vi.fn();
    cancel = vi.fn();
  }
  return { ...actual, BumpSession: MockBumpSession };
});

vi.mock("../src/lib/connectivity/connectivity", () => ({
  isOffline: () => spies.offline,
  onConnectivityChange: () => () => {},
  watchdogPaused: () => false,
  watchdogShouldConsultProbe: () => false,
  confirmWatchdogKill: async () => true,
  setWorkerNetProbe: () => {},
}));

vi.mock("../src/lib/refreshEngine/mode", () => ({
  effectiveEngineMode: () => spies.engineMode,
}));

vi.mock("../src/lib/refreshEngine/runner", () => ({
  isRefreshNoteSafe: () => spies.refreshNoteSafe,
}));

vi.mock("../src/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/i18n")>();
  return {
    ...actual,
    useT: () => (cs: string) => cs,
    useLang: () => "cs" as const,
  };
});

vi.mock("../src/lib/ui/motion", () => ({
  shake: () => {},
  useMotionOn: () => false,
}));

vi.mock("../src/lib/ui/haptics", () => ({
  hapticError: () => {},
  hapticSuccess: () => {},
  hapticTap: () => {},
  hapticNotify: () => {},
}));

// Lightning screens: what pay() was given, and the two network answers that make a destination payable.
const lightning = vi.hoisted(() => ({
  noPasswordSats: 250_000,
  payOptions: [] as unknown[],
  fetchInvoice: vi.fn(),
  resolveName: vi.fn(),
}));

vi.mock("../src/lib/send/pay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/send/pay")>();
  return {
    ...actual,
    pay: (...args: Parameters<typeof actual.pay>) => {
      lightning.payOptions.push(args[2]?.lightning);
      return actual.pay(...args);
    },
  };
});

vi.mock("../src/lib/lnurl/lnurlClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/lnurl/lnurlClient")>()),
  requestLnurlInvoice: lightning.fetchInvoice,
}));

vi.mock("../src/lib/bip353/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/bip353/client")>()),
  resolveBip353: lightning.resolveName,
}));

vi.mock("../src/lib/wallet/spendLimitsClient", () => ({
  getNoPasswordSats: () => lightning.noPasswordSats,
  getSpendLimitsStatus: () => null,
  refreshSpendLimits: async () => {},
  useSpendLimitsStatus: () => null,
}));

vi.mock("../src/components/sheet/PaySheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/sheet/PaySheet")>();
  return {
    ...actual,
    useKeyboardInset: () => 0,
    useSheetClose: () => ({ closing: false, closeThen: (fn: () => void) => fn() }),
  };
});

import { HARD_LIMIT_EXCEEDED, PAYMENT_NOT_STARTED } from "../src/lib/wallet/walletSession";
import { WORKER_RESTARTED_MESSAGE, type WalletClient } from "../src/lib/wallet/bark";
import { SendPanel } from "../src/components/dashboard/SendPanel";
import ChatPaySheet from "../src/components/chat/ChatPaySheet";
import GiftComposeModal from "../src/components/GiftComposeModal";
import BumpOverlay from "../src/components/BumpOverlay";
import { SendConfirmSheet } from "../src/components/sheet/SendConfirmSheet";

const BUSY_TEXT = "Platba se neodeslala. Peněženka byla zaneprázdněná, zkus to znovu.";

async function flush(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

interface El {
  type: unknown;
  props: Record<string, unknown>;
}

function isEl(n: unknown): n is El {
  return typeof n === "object" && n !== null && "type" in n && "props" in n;
}

function walk(node: unknown, visit: (el: El) => void): void {
  if (Array.isArray(node)) {
    for (const c of node) walk(c, visit);
    return;
  }
  if (!isEl(node)) return;
  visit(node);
  walk(node.props.children, visit);
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (isEl(node)) return collectText(node.props.children);
  return "";
}

function findEl(node: unknown, pred: (el: El) => boolean): El | null {
  let found: El | null = null;
  walk(node, (el) => {
    if (!found && pred(el)) found = el;
  });
  return found;
}

function findButton(node: unknown, label: string): El | null {
  return findEl(node, (el) => el.type === "button" && collectText(el.props.children).trim() === label);
}

function mount<P>(Component: (props: P) => ReactNode, props: P) {
  hooks.reset();
  let tree: ReactNode = null;
  const render = (nextProps: P = props) => {
    hooks.beginRender();
    tree = Component(nextProps);
    hooks.flushEffects();
    hooks.beginRender();
    tree = Component(nextProps);
    return tree;
  };
  render();
  return {
    render,
    get tree() {
      return tree;
    },
  };
}

function mockWallet(sendArkoorPayment: WalletClient["sendArkoorPayment"]): WalletClient {
  const w = {
    fingerprint: "f00d",
    openedAddress: "ark1self",
    withAuth: () => w,
    validateArkoorAddress: async () => true,
    sendArkoorPayment,
    sendOnchain: async () => ({ txid: "tx" }),
    payLightningInvoice: async () => ({ type: "succeeded" }),
    payLightningOffer: async () => ({ type: "succeeded" }),
    estimateArkoorPaymentFee: async () => ({ feeSats: 0 }),
    history: async () => [],
  };
  return w as unknown as WalletClient;
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  spies.putGift.mockImplementation(async () => {});
  spies.offline = false;
  spies.engineMode = "off";
  spies.refreshNoteSafe = false;
  spies.bumpSession = null;
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("window", {
    location: { origin: "https://spendrr.test", href: "https://spendrr.test/" },
    history: { pushState: () => {}, back: () => {}, state: null },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true }),
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
  });
});

describe("SendPanel", () => {
  const VALID_ARK = "ark1pu6h30w3zqqpupfulntdk6sry96mn0ze8wpfzkljxlnmr9hk9le3cxq50qpwy0qpzqyplaf69292snfun4vt68ws8k9u0cncx0ds33v3wh420kgas30vd96gnct82q";

  it("keeps the form filled, refunds quick charge, and lets the user retry on PAYMENT_NOT_STARTED", async () => {
    let calls = 0;
    const sendArkoor = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error(PAYMENT_NOT_STARTED);
      return 1;
    });
    const onSent = vi.fn();
    const onSentToast = vi.fn();
    const props = {
      wallet: mockWallet(sendArkoor),
      onSent,
      onSentToast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      scanned: { raw: VALID_ARK, nonce: 1 },
      initialAmountSats: 5_000,
    };
    const app = mount(SendPanel, props);
    await flush();
    app.render();
    await flush();
    app.render();

    const nextBtn = findButton(app.tree, "Pokračovat") ?? findButton(app.tree, "Odeslat");
    expect(nextBtn).not.toBeNull();
    // Triggers quick-pay path: charges quick pay and invokes send(built) immediately.
    (nextBtn!.props.onClick as () => void)();
    await flush();
    app.render();

    const afterFail = findEl(app.tree, (e) => e.type === SendConfirmSheet)!;
    expect(afterFail).not.toBeNull();
    expect(afterFail.props.error).toBe(BUSY_TEXT);
    expect(afterFail.props.quick).toBe(false);
    expect(spies.chargeQuick).toHaveBeenCalledTimes(1);
    expect(spies.refundQuick).toHaveBeenCalledTimes(1);
    expect(onSentToast).not.toHaveBeenCalled();

    // Retry from the still-filled confirm sheet succeeds.
    await (afterFail.props.onConfirm as () => Promise<void>)();
    await flush();
    app.render();
    expect(sendArkoor).toHaveBeenCalledTimes(2);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it("clears the form as unknown when the worker restarts without a result", async () => {
    const sendArkoor = vi.fn(async () => {
      throw new Error(WORKER_RESTARTED_MESSAGE);
    });
    const onSentToast = vi.fn();
    const app = mount(SendPanel, {
      wallet: mockWallet(sendArkoor),
      onSent: vi.fn(),
      onSentToast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      initialAmountSats: 5_000,
    });
    await flush();
    app.render();
    await flush();
    app.render();

    const nextBtn = findButton(app.tree, "Pokračovat") ?? findButton(app.tree, "Odeslat");
    expect(nextBtn).not.toBeNull();
    (nextBtn!.props.onClick as () => void)();
    await flush();
    app.render();

    const confirmSheet = findEl(app.tree, (e) => e.type === SendConfirmSheet)!;
    expect(confirmSheet).not.toBeNull();
    await (confirmSheet.props.onConfirm as () => Promise<void>)();
    await flush();
    app.render();

    expect(findEl(app.tree, (e) => e.type === SendConfirmSheet)).toBeNull();
    expect(onSentToast).toHaveBeenCalledWith(
      expect.stringContaining("Nevíme, jestli platba prošla"),
      "danger",
    );
  });

  it("handles sent, coins-refreshing, and daily-limit through pay()", async () => {
    const onSent = vi.fn();
    const onSentToast = vi.fn();
    const onSendComplete = vi.fn();
    const onCriticalOpChange = vi.fn();
    const sentApp = mount(SendPanel, {
      wallet: mockWallet(vi.fn(async () => 99)),
      onSent,
      onSentToast,
      onSendComplete,
      onCriticalOpChange,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      initialAmountSats: 5_000,
    });
    await flush();
    sentApp.render();
    await flush();
    sentApp.render();
    (findButton(sentApp.tree, "Pokračovat")!.props.onClick as () => void)();
    await flush();
    sentApp.render();
    await (findEl(sentApp.tree, (e) => e.type === SendConfirmSheet)!.props.onConfirm as () => Promise<void>)();
    await flush();
    sentApp.render();
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSendComplete).toHaveBeenCalledTimes(1);
    expect(onCriticalOpChange.mock.calls).toEqual([[true], [false]]);
    expect(onSentToast).toHaveBeenCalledWith(
      expect.stringMatching(/Platba odeslána: -5\s000 sats/),
      "danger",
      expect.objectContaining({ amountSats: 5_000, direction: "out" }),
    );

    spies.engineMode = "live";
    spies.refreshNoteSafe = true;
    const refreshingToast = vi.fn();
    const refreshingApp = mount(SendPanel, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error("Insufficient funds");
      })),
      onSent: vi.fn(),
      onSentToast: refreshingToast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      initialAmountSats: 5_000,
    });
    await flush();
    refreshingApp.render();
    await flush();
    refreshingApp.render();
    (findButton(refreshingApp.tree, "Pokračovat")!.props.onClick as () => void)();
    await flush();
    refreshingApp.render();
    await (findEl(refreshingApp.tree, (e) => e.type === SendConfirmSheet)!.props.onConfirm as () => Promise<void>)();
    await flush();
    refreshingApp.render();
    expect(refreshingToast).toHaveBeenCalledWith(
      expect.stringContaining("Na tuhle platbu nestačí volné mince."),
      "danger",
      undefined,
      { quiet: true },
    );
  });

  it("sends only once when confirm is triggered twice synchronously", async () => {
    let finishSend!: (id: number) => void;
    const sendArkoor = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishSend = resolve;
        }),
    );
    const onSent = vi.fn();
    const onSentToast = vi.fn();
    const app = mount(SendPanel, {
      wallet: mockWallet(sendArkoor),
      onSent,
      onSentToast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      initialAmountSats: 5_000,
    });
    await flush();
    app.render();
    await flush();
    app.render();

    (findButton(app.tree, "Pokračovat")!.props.onClick as () => void)();
    await flush();
    app.render();

    const confirm = findEl(app.tree, (e) => e.type === SendConfirmSheet)!.props.onConfirm as () => Promise<void>;
    const c1 = confirm();
    const c2 = confirm();
    await c2;
    expect(sendArkoor).toHaveBeenCalledTimes(1);

    finishSend(1);
    await c1;
    await flush();
    app.render();
    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSentToast).toHaveBeenCalledTimes(1);
  });

  it("clears the form even when a post-send step throws after pay() returned sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sendArkoor = vi.fn(async () => 42);
    const onSentToast = vi.fn(() => {
      throw new Error("toast failed");
    });
    const app = mount(SendPanel, {
      wallet: mockWallet(sendArkoor),
      onSent: vi.fn(),
      onSentToast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 100_000,
      initialDestination: VALID_ARK,
      initialAmountSats: 5_000,
    });
    await flush();
    app.render();
    await flush();
    app.render();

    (findButton(app.tree, "Pokračovat")!.props.onClick as () => void)();
    await flush();
    app.render();

    await (findEl(app.tree, (e) => e.type === SendConfirmSheet)!.props.onConfirm as () => Promise<void>)();
    await flush();
    app.render();

    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(findEl(app.tree, (e) => e.type === SendConfirmSheet)).toBeNull();
    // Form returned to empty recipient step (destination and amount cleared).
    expect(collectText(app.tree)).not.toContain(VALID_ARK);
    expect(findButton(app.tree, "Pokračovat")).toBeNull();
  });
});

describe("SendPanel over Lightning", () => {
  // BOLT11 spec example, 250 000 sats, valid for a minute after its timestamp.
  const INVOICE =
    "lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp";
  const INVOICE_TIME = 1_496_314_658_000;
  const HASH = "0001020304050607080900010203040506070809000102030405060708090102";
  const LNURL =
    "LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS";
  const OFFER =
    "lno1qgsqvgnwgcg35z6ee2h3yczraddm72xrfua9uve2rlrm9deu7xyfzrcgqgn3qzsyvfkx26qkyypvr5hfx60h9w9k934lt8s2n6zc0wwtgqlulw7dythr83dqx8tzumg";
  const REFUSED = "Stejná platba ještě čeká na výsledek. Zkontroluj historii.";

  afterEach(() => {
    lightning.noPasswordSats = 250_000;
    vi.useRealTimers();
  });

  beforeEach(() => {
    // Above the invoice's own amount, so no password is asked.
    lightning.noPasswordSats = 1_000_000;
    lightning.payOptions.length = 0;
    lightning.fetchInvoice.mockImplementation(async () => ({ ok: true, invoice: INVOICE }));
    lightning.resolveName.mockImplementation(async () => ({
      kind: "found",
      instruction: { offer: OFFER },
      validUntil: INVOICE_TIME / 1000 + 3600,
    }));
    vi.useFakeTimers();
    vi.setSystemTime(INVOICE_TIME + 1_000);
  });

  let wallets = 0;
  function lightningWallet(over: Partial<Record<"pay" | "check" | "history", () => Promise<unknown>>> = {}) {
    // pay() answers "unknown" with nothing on record unless a test says otherwise.
    const send = vi.fn(over.pay ?? (async () => ({ type: "unknown" })));
    const w = {
      ...mockWallet(vi.fn(async () => 1)),
      fingerprint: `ln-screen-${++wallets}`,
      payLightningInvoice: send,
      payLightningOffer: send,
      checkLightningPayment: over.check ?? (async () => ({ type: "unknown" })),
      history: over.history ?? (async () => []),
      estimateLightningSendFee: async () => ({ feeSats: 1 }),
    };
    return { wallet: w as unknown as WalletClient, send };
  }

  type Screen = ReturnType<typeof mount>;
  async function settle(app: Screen, ms = 0) {
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
      await flush(40);
      app.render();
    }
  }
  const sheet = (app: Screen) => findEl(app.tree, (e) => e.type === SendConfirmSheet);

  // Opens the form on `destination` and taps through to the confirm sheet's button.
  async function confirmSend(wallet: WalletClient, destination: string, amountSats: number | undefined) {
    const toast = vi.fn();
    const app = mount(SendPanel, {
      wallet,
      onSent: vi.fn(),
      onSentToast: toast,
      onOpenScanner: () => {},
      rates: null,
      currency: "CZK" as const,
      spendable: 1_000_000,
      initialDestination: destination,
      initialAmountSats: amountSats,
    });
    // Classification, and for a name its debounced lookup.
    await settle(app, 1_000);
    (findButton(app.tree, "Pokračovat")!.props.onClick as () => void)();
    await settle(app);
    void (sheet(app)!.props.onConfirm as () => Promise<void>)();
    await settle(app);
    return { app, toast };
  }

  it.each([
    ["a Lightning address", "alice@example.com", "alice@example.com", 5_000, true],
    ["an LNURL", LNURL, LNURL.toLowerCase(), 5_000, true],
    ["a BOLT12 offer", OFFER, OFFER, 5_000, false],
    ["an invoice", INVOICE, INVOICE, undefined, false],
    ["a \u20bfname", "\u20bfbob@example.com", "bob@example.com", 5_000, false],
  ])("names %s to pay() and refuses it a second time", async (_what, typed, recipient, amountSats, fetches) => {
    const { wallet, send } = lightningWallet();
    await confirmSend(wallet, typed, amountSats);
    const second = await confirmSend(wallet, typed, amountSats);

    const expected = { recipient, amountSats: amountSats ?? 250_000 };
    expect(lightning.payOptions).toEqual([expected, expected]);
    expect(sheet(second.app)!.props.error).toBe(REFUSED);
    expect(send).toHaveBeenCalledTimes(1);
    expect(lightning.fetchInvoice).toHaveBeenCalledTimes(fetches ? 1 : 0);
  });

  it("shows the processing island after 20 s and clears the form", async () => {
    const inProgress = async () => ({ type: "inProgress", send: { paymentHash: HASH, movementId: 3, amountSats: 5_000 } });
    const { wallet } = lightningWallet({ pay: inProgress, check: inProgress });
    const { app, toast } = await confirmSend(wallet, "carol@example.com", 5_000);
    expect(toast).not.toHaveBeenCalled();
    await settle(app, 20_000);

    expect(toast.mock.calls).toEqual([
      [
        expect.stringMatching(/^Platba se zpracovává: 5\s000 sats$/),
        "danger",
        { title: "Platba se zpracovává", amountSats: 5_000, direction: "out" },
      ],
    ]);
    expect(sheet(app)).toBeNull();
    expect(collectText(app.tree)).not.toContain("carol@example.com");
    expect(findButton(app.tree, "Pokračovat")).toBeNull();
  });

  it("keeps a sure failure on the confirm sheet, with no island", async () => {
    const { wallet } = lightningWallet({
      history: async () => [
        {
          id: 3,
          status: "failed",
          subsystemName: "bark.lightning_send",
          paymentHash: HASH,
          intendedBalanceSats: -5_000,
          exitedVtxoIds: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const { app, toast } = await confirmSend(wallet, "dave@example.com", 5_000);
    expect(sheet(app)!.props.error).toBe("Platba selhala, peníze se vrátily.");
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("ChatPaySheet", () => {
  const contact = {
    pubkey: "aa".repeat(32),
    address: "ark1peer",
    name: "pavel",
    addedAt: 0,
  };

  it("returns to compose with the busy message on PAYMENT_NOT_STARTED and allows retry", async () => {
    let calls = 0;
    const sendArkoor = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error(PAYMENT_NOT_STARTED);
      return 1;
    });
    const onClose = vi.fn();
    const app = mount(ChatPaySheet, {
      wallet: mockWallet(sendArkoor),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose,
    });

    const payBtn = findButton(app.tree, "Zaplatit")!;
    expect(payBtn).not.toBeNull();
    (payBtn.props.onClick as () => void)();
    await flush();
    app.render();

    expect(collectText(app.tree)).toContain(BUSY_TEXT);
    expect(collectText(app.tree)).not.toContain("Nevíme jistě");
    const retryBtn = findButton(app.tree, "Zaplatit")!;
    expect(retryBtn).not.toBeNull();
    (retryBtn.props.onClick as () => void)();
    await flush();
    expect(sendArkoor).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("switches to uncertain on WORKER_RESTARTED_MESSAGE", async () => {
    const sendArkoor = vi.fn(async () => {
      throw new Error(WORKER_RESTARTED_MESSAGE);
    });
    const app = mount(ChatPaySheet, {
      wallet: mockWallet(sendArkoor),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose: vi.fn(),
    });

    (findButton(app.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    app.render();
    expect(collectText(app.tree)).toContain("Nevíme jistě, jestli platba prošla");
    expect(findButton(app.tree, "Zaplatit")).toBeNull();
  });

  it("handles sent, coins-refreshing, and daily-limit through pay()", async () => {
    const onPaid = vi.fn();
    const onClose = vi.fn();
    const onCriticalOpChange = vi.fn();
    const app = mount(ChatPaySheet, {
      wallet: mockWallet(vi.fn(async () => 7)),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose,
      onPaid,
      onCriticalOpChange,
    });
    (findButton(app.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCriticalOpChange.mock.calls).toEqual([[true], [false]]);

    spies.engineMode = "live";
    spies.refreshNoteSafe = true;
    const refreshingApp = mount(ChatPaySheet, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error("Insufficient funds");
      })),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose: vi.fn(),
    });
    (findButton(refreshingApp.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    refreshingApp.render();
    expect(collectText(refreshingApp.tree)).toContain("Na tuhle platbu nestačí volné mince.");

    spies.engineMode = "off";
    const dailyApp = mount(ChatPaySheet, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error(`${HARD_LIMIT_EXCEEDED}:2000`);
      })),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose: vi.fn(),
    });
    (findButton(dailyApp.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    dailyApp.render();
    expect(collectText(dailyApp.tree)).toMatch(/Denní limit je vyčerpaný\. Zbývá 2\s000 sats\./);
  });

  it("sends only once on synchronous double-click", async () => {
    let finishSend!: (id: number) => void;
    const sendArkoor = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishSend = resolve;
        }),
    );
    const onClose = vi.fn();
    const app = mount(ChatPaySheet, {
      wallet: mockWallet(sendArkoor),
      contact,
      mode: "send",
      initialSats: 5_000,
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onClose,
    });
    const payClick = findButton(app.tree, "Zaplatit")!.props.onClick as () => void;
    payClick();
    payClick();
    await flush();
    expect(sendArkoor).toHaveBeenCalledTimes(1);

    finishSend(1);
    await flush();
    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("GiftComposeModal", () => {
  it("deletes the prepared gift record and lets the user retry on PAYMENT_NOT_STARTED", async () => {
    const sendArkoor = vi.fn(async () => {
      throw new Error(PAYMENT_NOT_STARTED);
    });
    const app = mount(GiftComposeModal, {
      wallet: mockWallet(sendArkoor),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });

    // Set amount via AmountField's entry.setText.
    const amountField = findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!;
    const entry = amountField.props.entry as { setText: (v: string) => void };
    entry.setText("5000");
    app.render();

    (findButton(app.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    app.render();

    const confirmBtn = findButton(app.tree, "Potvrdit")!;
    expect(confirmBtn).not.toBeNull();
    (confirmBtn.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.putGift).toHaveBeenCalledTimes(1);
    const createdId = (spies.putGift.mock.calls[0][0] as { id: string }).id;
    expect(spies.deleteGift).toHaveBeenCalledWith(createdId);
    expect(collectText(app.tree)).toContain(BUSY_TEXT);
    expect(collectText(app.tree)).not.toContain("Nevíme jistě");
    expect(findButton(app.tree, "Potvrdit")).not.toBeNull();
  });

  it("keeps the creating record and shows indeterminate on WORKER_RESTARTED_MESSAGE", async () => {
    const sendArkoor = vi.fn(async () => {
      throw new Error(WORKER_RESTARTED_MESSAGE);
    });
    const app = mount(GiftComposeModal, {
      wallet: mockWallet(sendArkoor),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });

    const amountField = findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!;
    (amountField.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();
    (findButton(app.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    app.render();
    (findButton(app.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.putGift).toHaveBeenCalledTimes(1);
    expect(spies.deleteGift).not.toHaveBeenCalled();
    expect(collectText(app.tree)).toContain("Nevíme jistě, jestli platba prošla");
  });

  it("defers auto-lock while creating, shows result on sent, deletes on beforeStart: true, and keeps record on beforeStart: false", async () => {
    const onCriticalOpChange = vi.fn();
    const sentApp = mount(GiftComposeModal, {
      wallet: mockWallet(vi.fn(async () => 1)),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
      onCriticalOpChange,
    });
    (findEl(sentApp.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    sentApp.render();
    (findButton(sentApp.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    sentApp.render();
    (findButton(sentApp.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    sentApp.render();
    expect(onCriticalOpChange.mock.calls).toEqual([[true], [false]]);
    expect(collectText(sentApp.tree)).toContain("Dárek je připravený");
    expect(spies.deleteGift).not.toHaveBeenCalled();

    // beforeStart: true (daily limit) deletes the creating record.
    vi.clearAllMocks();
    const limitApp = mount(GiftComposeModal, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error(`${HARD_LIMIT_EXCEEDED}:1000`);
      })),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });
    (findEl(limitApp.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    limitApp.render();
    (findButton(limitApp.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    limitApp.render();
    (findButton(limitApp.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    limitApp.render();
    expect(spies.putGift).toHaveBeenCalledTimes(1);
    expect(spies.deleteGift).toHaveBeenCalledTimes(1);
    expect(collectText(limitApp.tree)).toMatch(/Denní limit je vyčerpaný\. Zbývá 1\s000 sats\./);

    // beforeStart: false (SDK error, coins-refreshing) keeps the creating record.
    vi.clearAllMocks();
    spies.engineMode = "live";
    spies.refreshNoteSafe = true;
    const sdkErrApp = mount(GiftComposeModal, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error("Insufficient funds");
      })),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });
    (findEl(sdkErrApp.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    sdkErrApp.render();
    (findButton(sdkErrApp.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    sdkErrApp.render();
    (findButton(sdkErrApp.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    sdkErrApp.render();
    expect(spies.putGift).toHaveBeenCalledTimes(1);
    expect(spies.deleteGift).not.toHaveBeenCalled();
    expect(collectText(sdkErrApp.tree)).toContain("Na tuhle platbu nestačí volné mince.");
  });

  it("retries putGift(unclaimed) once and shows link when the retry succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let unclaimedAttempts = 0;
    spies.putGift.mockImplementation(async (gift: { state?: string }) => {
      if (gift.state === "unclaimed") {
        unclaimedAttempts++;
        if (unclaimedAttempts === 1) throw new Error("idb transient error");
      }
    });
    const app = mount(GiftComposeModal, {
      wallet: mockWallet(vi.fn(async () => 1)),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });
    (findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();
    (findButton(app.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    app.render();
    (findButton(app.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.putGift).toHaveBeenCalledTimes(3);
    expect(unclaimedAttempts).toBe(2);
    expect(collectText(app.tree)).toContain("Dárek je připravený");
  });

  it("hides the link and tells the user the money will return when putGift(unclaimed) fails permanently", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    spies.putGift.mockImplementation(async (gift: { state?: string }) => {
      if (gift.state === "unclaimed") throw new Error("idb quota exceeded");
    });
    const app = mount(GiftComposeModal, {
      wallet: mockWallet(vi.fn(async () => 1)),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });
    (findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();
    (findButton(app.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    app.render();
    (findButton(app.tree, "Potvrdit")!.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.putGift).toHaveBeenCalledTimes(3);
    expect(spies.deleteGift).not.toHaveBeenCalled();
    expect(collectText(app.tree)).not.toContain("Dárek je připravený");
    expect(collectText(app.tree)).toContain("Odkaz se nepodařilo uložit");
    expect(collectText(app.tree)).toContain("Peníze se ti samy vrátí.");
    expect(findButton(app.tree, "Zpět")).toBeNull();
  });

  it("sends only once on synchronous double-click", async () => {
    let finishSend!: (id: number) => void;
    const sendArkoor = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishSend = resolve;
        }),
    );
    const app = mount(GiftComposeModal, {
      wallet: mockWallet(sendArkoor),
      spendable: 100_000,
      encryptionKey: {} as CryptoKey,
      rates: null,
      onClose: vi.fn(),
    });
    (findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();
    (findButton(app.tree, "Vytvořit odkaz")!.props.onClick as () => void)();
    app.render();

    const confirmClick = findButton(app.tree, "Potvrdit")!.props.onClick as () => void;
    confirmClick();
    confirmClick();
    await flush();
    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(spies.putGift).toHaveBeenCalledTimes(1);

    finishSend(1);
    await flush();
    app.render();
    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(collectText(app.tree)).toContain("Dárek je připravený");
  });
});

describe("BumpOverlay", () => {
  it("calls reportSendResult(false), shows busy message, and allows retry on PAYMENT_NOT_STARTED", async () => {
    let calls = 0;
    const sendArkoor = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error(PAYMENT_NOT_STARTED);
      return 1;
    });
    const app = mount(BumpOverlay, {
      wallet: mockWallet(sendArkoor),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });

    // Enter amount on the sending screen.
    const amountField = findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!;
    (amountField.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();

    const payBtn = findButton(app.tree, "Zaplatit")!;
    expect(payBtn.props.disabled).toBe(false);
    (payBtn.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.bumpSession!.reportSendResult).toHaveBeenCalledWith(false);
    expect(collectText(app.tree)).toContain(BUSY_TEXT);
    expect(collectText(app.tree)).not.toContain("Nevíme jistě");

    // Retry succeeds and reports true.
    const retryBtn = findButton(app.tree, "Zaplatit")!;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.props.disabled).toBe(false);
    (retryBtn.props.onClick as () => void)();
    await flush();
    app.render();

    expect(sendArkoor).toHaveBeenCalledTimes(2);
    expect(spies.bumpSession!.reportSendResult).toHaveBeenCalledWith(true);
    expect(collectText(app.tree)).toContain("Odesláno");
  });

  it("shows uncertain without reportSendResult(false) on WORKER_RESTARTED_MESSAGE", async () => {
    const sendArkoor = vi.fn(async () => {
      throw new Error(WORKER_RESTARTED_MESSAGE);
    });
    const app = mount(BumpOverlay, {
      wallet: mockWallet(sendArkoor),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });

    const amountField = findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!;
    (amountField.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();

    (findButton(app.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.bumpSession!.reportSendResult).not.toHaveBeenCalled();
    expect(collectText(app.tree)).toContain("Nevíme jistě, jestli platba prošla");
  });

  it("reports offline immediately without announcing to peer or calling SDK", async () => {
    spies.offline = true;
    const sendArkoor = vi.fn(async () => 1);
    const app = mount(BumpOverlay, {
      wallet: mockWallet(sendArkoor),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });

    const amountField = findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!;
    (amountField.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();

    (findButton(app.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    app.render();

    expect(spies.bumpSession!.announceSending).not.toHaveBeenCalled();
    expect(spies.bumpSession!.reportSendResult).not.toHaveBeenCalled();
    expect(sendArkoor).not.toHaveBeenCalled();
    expect(collectText(app.tree)).toContain("Jsi offline. Platbu pošleš, až se připojíš.");
  });

  it("recognizes coins-refreshing and daily-limit with unified messages", async () => {
    spies.engineMode = "live";
    spies.refreshNoteSafe = true;
    const app1 = mount(BumpOverlay, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error("Insufficient funds");
      })),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });
    (findEl(app1.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app1.render();
    (findButton(app1.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    app1.render();
    expect(collectText(app1.tree)).toContain("Na tuhle platbu nestačí volné mince.");

    spies.engineMode = "off";
    const app2 = mount(BumpOverlay, {
      wallet: mockWallet(vi.fn(async () => {
        throw new Error(`${HARD_LIMIT_EXCEEDED}:3500`);
      })),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });
    (findEl(app2.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app2.render();
    (findButton(app2.tree, "Zaplatit")!.props.onClick as () => void)();
    await flush();
    app2.render();
    expect(collectText(app2.tree)).toMatch(/Denní limit je vyčerpaný\. Zbývá 3\s500 sats\./);
  });

  it("sends only once on synchronous double-click", async () => {
    let finishSend!: (id: number) => void;
    const sendArkoor = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishSend = resolve;
        }),
    );
    const app = mount(BumpOverlay, {
      wallet: mockWallet(sendArkoor),
      myAddress: "ark1self",
      spendable: 100_000,
      rates: null,
      currency: "CZK",
      onSent: vi.fn(async () => undefined),
    });
    (findEl(app.tree, (e) => typeof e.props.entry === "object" && e.props.entry !== null)!.props.entry as { setText: (v: string) => void }).setText("5000");
    app.render();

    const payClick = findButton(app.tree, "Zaplatit")!.props.onClick as () => void;
    payClick();
    payClick();
    await flush();
    expect(spies.bumpSession!.announceSending).toHaveBeenCalledTimes(1);
    expect(sendArkoor).toHaveBeenCalledTimes(1);

    finishSend(1);
    await flush();
    app.render();
    expect(sendArkoor).toHaveBeenCalledTimes(1);
    expect(spies.bumpSession!.reportSendResult).toHaveBeenCalledWith(true);
  });
});
