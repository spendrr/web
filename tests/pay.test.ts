import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LightningSendStatus } from "@secondts/bark";
import type { EncryptedVault } from "../src/lib/vault/vaultCrypto";

const env = vi.hoisted(() => ({
  offline: false,
  vault: { version: 2, salt: "s", iv: "i", ciphertext: "c", iterations: 600_000 } as EncryptedVault | null,
  hasDeviceVault: false,
  engineMode: "off" as "off" | "shadow" | "live",
  refreshNoteSafe: false,
  paymentStarted: false,
  walletSession: 1,
}));

vi.mock("../src/lib/wallet/bark", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/wallet/bark")>();
  return {
    ...actual,
    hasCallStarted: () => env.paymentStarted,
    currentWalletSession: () => env.walletSession,
  };
});

vi.mock("../src/lib/connectivity/connectivity", () => ({
  isOffline: () => env.offline,
  onConnectivityChange: () => () => {},
  watchdogPaused: () => false,
  watchdogShouldConsultProbe: () => false,
  confirmWatchdogKill: async () => true,
  setWorkerNetProbe: () => {},
}));

vi.mock("../src/lib/vault/vaultAccess", () => ({
  loadVaultOrPrompt: () => env.vault,
  missingVaultText: () => (env.hasDeviceVault ? "Nejdřív si nastav heslo k peněžence." : "Trezor nenalezen."),
}));

vi.mock("../src/lib/refreshEngine/mode", () => ({
  effectiveEngineMode: () => env.engineMode,
}));

vi.mock("../src/lib/refreshEngine/runner", () => ({
  isRefreshNoteSafe: () => env.refreshNoteSafe,
}));

import {
  HARD_LIMIT_EXCEEDED,
  PAYMENT_NOT_STARTED,
  SPEND_AUTH_FAILED,
  SPEND_AUTH_REQUIRED,
  SPEND_LIMIT_EXCEEDED,
  WALLET_LOCKED_MESSAGE,
  WALLET_NOT_OPEN,
} from "../src/lib/wallet/walletSession";
import { WORKER_RESTARTED_MESSAGE, type WalletClient } from "../src/lib/wallet/bark";
import { TIMEOUT_ERROR_NAME, SEND_WATCHDOG_MS } from "../src/lib/wallet/walletCall";
import { SAFE_PAYMENT_SDK_ERROR_PATTERNS } from "../src/lib/appErrors";
import { __I18N_DICT } from "../src/lib/i18n";
import {
  pay,
  PREPARE_TIMEOUT_MS,
  PaymentPrepareError,
  paymentErrorText,
  paymentUnknownText,
  type PaymentFailureReason,
  type PaymentRequest,
} from "../src/lib/send/pay";

let walletCount = 0;

function makeWallet(overrides: Partial<{
  sendArkoorPayment: WalletClient["sendArkoorPayment"];
  sendOnchain: WalletClient["sendOnchain"];
  payLightningInvoice: WalletClient["payLightningInvoice"];
  payLightningOffer: WalletClient["payLightningOffer"];
}> = {}) {
  // The tracker of unfinished Lightning payments is per wallet: a fresh one for every test wallet.
  const fingerprint = `wallet-${++walletCount}`;
  const sendArkoorPayment = vi.fn(overrides.sendArkoorPayment ?? (async () => 42));
  const sendOnchain = vi.fn(overrides.sendOnchain ?? (async () => ({ txid: "tx1" }) as never));
  const payLightningInvoice = vi.fn(
    overrides.payLightningInvoice ?? (async () => ({ type: "paid", payment_hash: "h", preimage: "p" }) as LightningSendStatus),
  );
  const payLightningOffer = vi.fn(
    overrides.payLightningOffer ?? (async () => ({ type: "paid", payment_hash: "h", preimage: "p" }) as LightningSendStatus),
  );
  const withAuth = vi.fn();

  const client = {
    fingerprint,
    history: async () => [],
    openedAddress: "ark1self",
    withAuth,
    sendArkoorPayment,
    sendOnchain,
    payLightningInvoice,
    payLightningOffer,
  } as unknown as WalletClient;

  withAuth.mockReturnValue(client);

  const totalPaymentCalls = () =>
    sendArkoorPayment.mock.calls.length +
    sendOnchain.mock.calls.length +
    payLightningInvoice.mock.calls.length +
    payLightningOffer.mock.calls.length;

  return { client, withAuth, sendArkoorPayment, sendOnchain, payLightningInvoice, payLightningOffer, totalPaymentCalls };
}

beforeEach(() => {
  env.offline = false;
  env.vault = { version: 2, salt: "s", iv: "i", ciphertext: "c", iterations: 600_000 } as EncryptedVault;
  env.hasDeviceVault = false;
  env.engineMode = "off";
  env.refreshNoteSafe = false;
  env.paymentStarted = false;
  env.walletSession = 1;
});

describe("pay() payment kinds and outcomes", () => {
  it("dispatches ark payment and returns paymentId", async () => {
    const w = makeWallet({ sendArkoorPayment: async () => 123 });
    const res = await pay(w.client, { kind: "ark", address: "ark1dest", amountSats: 5_000 });
    expect(res).toEqual({ kind: "sent", paymentId: 123 });
    expect(w.sendArkoorPayment).toHaveBeenCalledWith("ark1dest", 5_000);
    expect(w.withAuth).not.toHaveBeenCalled();
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("dispatches onchain payment", async () => {
    const w = makeWallet();
    const res = await pay(w.client, { kind: "onchain", address: "bc1qdest", amountSats: 10_000 });
    expect(res).toEqual({ kind: "sent" });
    expect(w.sendOnchain).toHaveBeenCalledWith("bc1qdest", 10_000);
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("dispatches lightning invoice with and without explicit amount", async () => {
    const w1 = makeWallet();
    expect(await pay(w1.client, { kind: "invoice", invoice: "lnbc10u1test" })).toEqual({ kind: "sent" });
    expect(w1.payLightningInvoice).toHaveBeenCalledWith({ invoice: "lnbc10u1test", wait: false });
    expect(w1.totalPaymentCalls()).toBe(1);

    const w2 = makeWallet();
    expect(await pay(w2.client, { kind: "invoice", invoice: "lnbc1test", amountSats: 1_000 })).toEqual({ kind: "sent" });
    expect(w2.payLightningInvoice).toHaveBeenCalledWith({ invoice: "lnbc1test", amountSats: 1_000, wait: false });
    expect(w2.totalPaymentCalls()).toBe(1);
  });

  it("dispatches lightning offer with and without explicit amount", async () => {
    const w1 = makeWallet();
    expect(await pay(w1.client, { kind: "offer", offer: "lno1test", amountSats: 2_500 })).toEqual({ kind: "sent" });
    expect(w1.payLightningOffer).toHaveBeenCalledWith({ offer: "lno1test", amountSats: 2_500, wait: false });
    expect(w1.totalPaymentCalls()).toBe(1);

    const w2 = makeWallet();
    expect(await pay(w2.client, { kind: "offer", offer: "lno1test" })).toEqual({ kind: "sent" });
    expect(w2.payLightningOffer).toHaveBeenCalledWith({ offer: "lno1test", wait: false });
    expect(w2.totalPaymentCalls()).toBe(1);
  });

  it("treats a Lightning status of unknown with no movement as unknown", async () => {
    const wUnknown = makeWallet({
      payLightningOffer: async () => ({ type: "unknown" }),
    });
    expect(await pay(wUnknown.client, { kind: "offer", offer: "lno1", amountSats: 500 })).toEqual({ kind: "unknown" });
    expect(wUnknown.totalPaymentCalls()).toBe(1);
  });

  it("attaches spend auth via withAuth when password is provided", async () => {
    const w = makeWallet();
    const res = await pay(
      w.client,
      { kind: "ark", address: "ark1dest", amountSats: 300_000 },
      { password: "secret" },
    );
    expect(res).toEqual({ kind: "sent", paymentId: 42 });
    expect(w.withAuth).toHaveBeenCalledWith({ vault: env.vault, password: "secret" });
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("calls async prepare function after connectivity and vault checks", async () => {
    const order: string[] = [];
    const w = makeWallet({
      payLightningInvoice: async () => {
        order.push("sdk");
        return { type: "paid", payment_hash: "h", preimage: "p" };
      },
    });
    w.withAuth.mockImplementation(() => {
      order.push("withAuth");
      return w.client;
    });
    const res = await pay(
      w.client,
      async () => {
        order.push("prepare");
        return { kind: "invoice", invoice: "lnbc1prepared" };
      },
      {
        password: "pw",
        onCritical: (active) => order.push(`critical:${active}`),
      },
    );
    expect(res).toEqual({ kind: "sent" });
    expect(order).toEqual(["withAuth", "critical:true", "prepare", "sdk", "critical:false"]);
    expect(w.totalPaymentCalls()).toBe(1);
  });
});

describe("pay() failure reasons, beforeStart, and unknown", () => {
  it("offline: returns beforeStart: true and never runs prepare or SDK", async () => {
    env.offline = true;
    const w = makeWallet();
    const prepare = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "ark", address: "ark1", amountSats: 100 }));
    const onCritical = vi.fn();

    const res = await pay(w.client, prepare, { password: "pw", onCritical });
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "offline" }, beforeStart: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(onCritical).not.toHaveBeenCalled();
    expect(w.totalPaymentCalls()).toBe(0);
  });

  it("no-vault: returns beforeStart: true and never runs prepare or SDK", async () => {
    env.vault = null;
    const w = makeWallet();
    const prepare = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "ark", address: "ark1", amountSats: 100 }));
    const onCritical = vi.fn();

    const res = await pay(w.client, prepare, { password: "pw", onCritical });
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "no-vault" }, beforeStart: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(onCritical).not.toHaveBeenCalled();
    expect(w.totalPaymentCalls()).toBe(0);
  });

  it("prepare-failed: returns beforeStart: true, releases onCritical, never calls SDK", async () => {
    const w = makeWallet();
    const onCritical = vi.fn();
    const boom = new PaymentPrepareError("Příjemce neodpovídá.");

    const res = await pay(
      w.client,
      async () => {
        throw boom;
      },
      { onCritical },
    );
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "prepare-failed", error: boom }, beforeStart: true });
    expect(onCritical.mock.calls).toEqual([[true], [false]]);
    expect(w.totalPaymentCalls()).toBe(0);
  });

  it.each<[string, PaymentFailureReason]>([
    [PAYMENT_NOT_STARTED, { kind: "busy" }],
    [SPEND_AUTH_FAILED, { kind: "wrong-password" }],
    [SPEND_AUTH_REQUIRED, { kind: "needs-password" }],
    [SPEND_LIMIT_EXCEEDED, { kind: "no-password-limit" }],
    [`${HARD_LIMIT_EXCEEDED}:1500`, { kind: "daily-limit", remainingSats: 1500 }],
    [WALLET_LOCKED_MESSAGE, { kind: "locked" }],
    [WALLET_NOT_OPEN, { kind: "locked" }],
    [`${WALLET_NOT_OPEN} (wallet.sendArkoorPayment)`, { kind: "locked" }],
  ])("maps exact worker sentinel %s to beforeStart: true", async (sentinel, expectedReason) => {
    const w = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error(sentinel);
      },
    });
    const onCritical = vi.fn();
    const res = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical });
    expect(res).toEqual({ kind: "not-sent", reason: expectedReason, beforeStart: true });
    expect(onCritical.mock.calls).toEqual([[true], [false]]);
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it.each([
    WALLET_LOCKED_MESSAGE,
    WALLET_NOT_OPEN,
    `${WALLET_NOT_OPEN} (wallet.sendArkoorPayment)`,
  ])("maps lock error %s to unknown once the worker has posted started", async (sentinel) => {
    env.paymentStarted = true;
    const w = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error(sentinel);
      },
    });
    const onCritical = vi.fn();
    const res = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical });
    expect(res).toEqual({ kind: "unknown" });
    expect(onCritical.mock.calls).toEqual([[true], [false]]);
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("does not match sentinel substrings inside arbitrary SDK errors and treats them as unknown", async () => {
    for (const msg of [
      `wrapper: ${PAYMENT_NOT_STARTED}`,
      `${SPEND_AUTH_FAILED} extra`,
      `err ${SPEND_AUTH_REQUIRED}`,
      `err ${SPEND_LIMIT_EXCEEDED}`,
      `err ${HARD_LIMIT_EXCEEDED}:100`,
      `err ${WALLET_LOCKED_MESSAGE}`,
    ]) {
      const err = new Error(msg);
      const w = makeWallet({
        sendArkoorPayment: async () => {
          throw err;
        },
      });
      const res = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 });
      expect(res).toEqual({ kind: "unknown" });
      expect(w.totalPaymentCalls()).toBe(1);
    }
  });

  it("insufficient: returns beforeStart: false when coins are not refreshing", async () => {
    const w = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error("Insufficient funds: 1 available of 2 needed");
      },
    });
    const res = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 });
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "insufficient" }, beforeStart: false });
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("coins-refreshing: returns beforeStart: false when engine is live and refresh note is safe", async () => {
    env.engineMode = "live";
    env.refreshNoteSafe = true;
    const w = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error("Insufficient money available. Needed 5000 sat but 1200 sat is available");
      },
    });
    const res = await pay(w.client, { kind: "ark", address: "ark1", amountSats: 5_000 });
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "coins-refreshing" }, beforeStart: false });
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("maps every allowlisted safe SDK rejection pattern to not-sent (beforeStart: false)", async () => {
    const samples: [string, "insufficient" | "rejected"][] = [
      ["Insufficient funds: 1 available of 2 needed", "insufficient"],
      ["Fee (500) exceeds amount (200)", "rejected"],
      ["Output below the dust limit: 100", "rejected"],
      ["Invoice has already been paid", "rejected"],
      ["Cannot pay invoice for 0 sats", "rejected"],
      ["invoice expired", "rejected"],
      ["InvoiceAmountMismatch", "rejected"],
      ["Invoice is for wrong network: testnet", "rejected"],
      ["Ark address is for different server", "rejected"],
      ["InvalidLightningAddress", "rejected"],
      ["InvalidLnUrl", "rejected"],
      ["InvalidInvoice", "rejected"],
    ];
    // Confirm every pattern in SAFE_PAYMENT_SDK_ERROR_PATTERNS is covered by the sample set.
    expect(samples).toHaveLength(SAFE_PAYMENT_SDK_ERROR_PATTERNS.length);
    for (const pattern of SAFE_PAYMENT_SDK_ERROR_PATTERNS) {
      expect(samples.some(([msg]) => pattern.test(msg)), String(pattern)).toBe(true);
    }

    for (const [msg, expectedKind] of samples) {
      const err = new Error(msg);
      const w = makeWallet({
        sendOnchain: async () => {
          throw err;
        },
      });
      const res = await pay(w.client, { kind: "onchain", address: "bc1q", amountSats: 1_000 });
      if (expectedKind === "insufficient") {
        expect(res, msg).toEqual({ kind: "not-sent", reason: { kind: "insufficient" }, beforeStart: false });
      } else {
        expect(res, msg).toEqual({ kind: "not-sent", reason: { kind: "rejected", error: err }, beforeStart: false });
      }
      expect(w.totalPaymentCalls()).toBe(1);
    }
  });

  it("treats network errors, excluded KNOWN errors, and unrecognized SDK errors as unknown", async () => {
    const errors: unknown[] = [
      new TypeError("Failed to fetch"),
      new Error("Failed to connect to Ark server: handshake request failed"),
      new Error("transport error: connection reset"),
      new Error("request timed out"),
      new Error("Tip Retrieval Failure"),
      new Error("bad user input: vtxo abc:0 is not spendable"),
      new Error("Could not start lightning send: no route found"),
      new Error("Payment operation already in progress for this invoice"),
      new Error("ProtocolVersionMismatch ClientTooOld"),
      new Error("lightning send amount exceeds limit of 0.01 BTC"),
      new Error("Insufficient Confirmed Funds: 5000 is needed"),
      new Error("round 42 failed: unexpected error"),
      { code: 999 },
    ];
    for (const err of errors) {
      const w = makeWallet({
        sendArkoorPayment: async () => {
          throw err;
        },
      });
      expect(await pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 }), String(err)).toEqual({
        kind: "unknown",
      });
      expect(w.totalPaymentCalls()).toBe(1);
    }
  });

  it("other: used only for unexpected errors before the SDK call starts (beforeStart: true)", async () => {
    const boom = new Error("withAuth exploded");
    const w = makeWallet();
    w.withAuth.mockImplementation(() => {
      throw boom;
    });
    const res = await pay(
      w.client,
      { kind: "ark", address: "ark1", amountSats: 100 },
      { password: "secret" },
    );
    expect(res).toEqual({ kind: "not-sent", reason: { kind: "other", error: boom }, beforeStart: true });
    expect(w.totalPaymentCalls()).toBe(0);
  });

  it("unknown: handles worker restart and wallet call timeout and releases onCritical", async () => {
    const onCritical1 = vi.fn();
    const w1 = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error(WORKER_RESTARTED_MESSAGE);
      },
    });
    expect(await pay(w1.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical: onCritical1 })).toEqual({
      kind: "unknown",
    });
    expect(onCritical1.mock.calls).toEqual([[true], [false]]);

    const onCritical2 = vi.fn();
    const timeoutErr = new Error("Počkej chvíli…");
    timeoutErr.name = TIMEOUT_ERROR_NAME;
    const w2 = makeWallet({
      sendArkoorPayment: async () => {
        throw timeoutErr;
      },
    });
    expect(await pay(w2.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical: onCritical2 })).toEqual({
      kind: "unknown",
    });
    expect(onCritical2.mock.calls).toEqual([[true], [false]]);
  });

  it("never throws even when onCritical cleanup throws", async () => {
    const w = makeWallet();
    const onCritical = vi.fn((active: boolean) => {
      if (!active) throw new Error("cleanup boom");
    });
    await expect(pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical })).resolves.toEqual({
      kind: "sent",
      paymentId: 42,
    });
    expect(onCritical.mock.calls).toEqual([[true], [false]]);
  });
});

describe("pay() app-wide lock", () => {
  it("blocks a second simultaneous pay() synchronously before any await or prepare", async () => {
    let finishPrepare!: (req: PaymentRequest) => void;
    const w = makeWallet();
    const prepare1 = vi.fn(
      () =>
        new Promise<PaymentRequest>((resolve) => {
          finishPrepare = resolve;
        }),
    );
    const prepare2 = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "ark", address: "ark2", amountSats: 200 }));
    const onCritical2 = vi.fn();

    const p1 = pay(w.client, prepare1);
    const p2 = pay(w.client, prepare2, { onCritical: onCritical2 });

    expect(await p2).toEqual({ kind: "not-sent", reason: { kind: "in-progress" }, beforeStart: true });
    expect(prepare2).not.toHaveBeenCalled();
    expect(onCritical2).not.toHaveBeenCalled();

    finishPrepare({ kind: "ark", address: "ark1", amountSats: 100 });
    expect(await p1).toEqual({ kind: "sent", paymentId: 42 });
    expect(w.totalPaymentCalls()).toBe(1);
  });

  it("keeps the lock after the 3-minute screen timeout until the worker call completes or restarts", async () => {
    vi.useFakeTimers();
    try {
      let resolveWorker!: (id: number) => void;
      const w = makeWallet({
        sendArkoorPayment: () =>
          new Promise<number>((resolve) => {
            resolveWorker = resolve;
          }),
      });
      const onCritical = vi.fn();

      const p1 = pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 }, { onCritical });
      // Advance past the 3-minute screen timeout: pay() returns unknown, worker call is still running.
      await vi.advanceTimersByTimeAsync(SEND_WATCHDOG_MS);
      expect(await p1).toEqual({ kind: "unknown" });
      expect(onCritical.mock.calls).toEqual([[true], [false]]);

      // Lock MUST still hold after 3 min because the underlying worker promise has not settled.
      const prepare2 = vi.fn(async (): Promise<PaymentRequest> => ({ kind: "ark", address: "ark2", amountSats: 200 }));
      expect(await pay(w.client, prepare2)).toEqual({
        kind: "not-sent",
        reason: { kind: "in-progress" },
        beforeStart: true,
      });
      expect(prepare2).not.toHaveBeenCalled();
      expect(w.totalPaymentCalls()).toBe(1);

      // Once the worker call resolves, the lock releases and a new payment can run.
      resolveWorker(77);
      await Promise.resolve();
      const wNext = makeWallet({ sendArkoorPayment: async () => 88 });
      expect(await pay(wNext.client, { kind: "ark", address: "ark2", amountSats: 200 })).toEqual({
        kind: "sent",
        paymentId: 88,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the lock after worker restart following a 3-minute timeout", async () => {
    vi.useFakeTimers();
    try {
      let rejectWorker!: (e: Error) => void;
      const w = makeWallet({
        sendArkoorPayment: () =>
          new Promise<number>((_resolve, reject) => {
            rejectWorker = reject;
          }),
      });

      const p1 = pay(w.client, { kind: "ark", address: "ark1", amountSats: 100 });
      await vi.advanceTimersByTimeAsync(SEND_WATCHDOG_MS);
      expect(await p1).toEqual({ kind: "unknown" });

      // Still locked before worker restarts.
      expect(await pay(w.client, { kind: "ark", address: "ark2", amountSats: 200 })).toEqual({
        kind: "not-sent",
        reason: { kind: "in-progress" },
        beforeStart: true,
      });

      // Worker restarts at minute 4.
      rejectWorker(new Error(WORKER_RESTARTED_MESSAGE));
      await Promise.resolve();

      const wNext = makeWallet({ sendArkoorPayment: async () => 99 });
      expect(await pay(wNext.client, { kind: "ark", address: "ark2", amountSats: 200 })).toEqual({
        kind: "sent",
        paymentId: 99,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the lock on prepare failure, SDK error, and wallet lock", async () => {
    const w = makeWallet();
    await expect(
      pay(w.client, async () => {
        throw new Error("prep fail");
      }),
    ).resolves.toMatchObject({ kind: "not-sent", reason: { kind: "prepare-failed" }, beforeStart: true });

    const wErr = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error("Insufficient funds");
      },
    });
    await expect(pay(wErr.client, { kind: "ark", address: "ark1", amountSats: 100 })).resolves.toEqual({
      kind: "not-sent",
      reason: { kind: "insufficient" },
      beforeStart: false,
    });

    const wLocked = makeWallet({
      sendArkoorPayment: async () => {
        throw new Error(WALLET_LOCKED_MESSAGE);
      },
    });
    await expect(pay(wLocked.client, { kind: "ark", address: "ark1", amountSats: 100 })).resolves.toEqual({
      kind: "not-sent",
      reason: { kind: "locked" },
      beforeStart: true,
    });

    const wOk = makeWallet({ sendArkoorPayment: async () => 55 });
    await expect(pay(wOk.client, { kind: "ark", address: "ark1", amountSats: 100 })).resolves.toEqual({
      kind: "sent",
      paymentId: 55,
    });
  });

  it("aborts as locked without paying if the wallet locks or switches sessions during prepare", async () => {
    for (const nextSession of [-1, 2]) {
      env.walletSession = 1;
      let finishPrepare!: (req: PaymentRequest) => void;
      const w = makeWallet();
      const onCritical = vi.fn();

      const pending = pay(
        w.client,
        () =>
          new Promise<PaymentRequest>((resolve) => {
            finishPrepare = resolve;
          }),
        { onCritical },
      );

      // Wallet locked (-1) or re-unlocked / switched wallet (2) while prepare was running.
      env.walletSession = nextSession;
      finishPrepare({ kind: "ark", address: "ark1", amountSats: 100 });

      expect(await pending).toEqual({ kind: "not-sent", reason: { kind: "locked" }, beforeStart: true });
      expect(w.totalPaymentCalls()).toBe(0);
      expect(onCritical.mock.calls).toEqual([[true], [false]]);

      // Lock is released so a payment in the new open session succeeds.
      env.walletSession = 2;
      const wNext = makeWallet({ sendArkoorPayment: async () => 77 });
      expect(await pay(wNext.client, { kind: "ark", address: "ark1", amountSats: 100 })).toEqual({
        kind: "sent",
        paymentId: 77,
      });
    }
  });

  it("times out a hanging prepare after 2 min, releases the lock, and ignores any late resolution", async () => {
    vi.useFakeTimers();
    try {
      let resolveLate!: (req: PaymentRequest) => void;
      const wHung = makeWallet();
      const onCritical = vi.fn();

      const p1 = pay(
        wHung.client,
        () =>
          new Promise<PaymentRequest>((resolve) => {
            resolveLate = resolve;
          }),
        { onCritical },
      );

      // Still locked just before 2 minutes.
      await vi.advanceTimersByTimeAsync(PREPARE_TIMEOUT_MS - 1_000);
      expect(await pay(wHung.client, { kind: "ark", address: "ark1", amountSats: 100 })).toEqual({
        kind: "not-sent",
        reason: { kind: "in-progress" },
        beforeStart: true,
      });

      // At 2 minutes: prepare times out and releases the lock.
      await vi.advanceTimersByTimeAsync(1_000);
      const r1 = await p1;
      expect(r1.kind).toBe("not-sent");
      if (r1.kind === "not-sent") {
        expect(r1.reason.kind).toBe("prepare-failed");
        expect(r1.beforeStart).toBe(true);
      }
      expect(onCritical.mock.calls).toEqual([[true], [false]]);
      expect(wHung.totalPaymentCalls()).toBe(0);

      // Late resolution of the timed-out prepare must be discarded and never call the SDK.
      resolveLate({ kind: "ark", address: "ark1", amountSats: 100 });
      await Promise.resolve();
      await Promise.resolve();
      expect(wHung.totalPaymentCalls()).toBe(0);

      // Subsequent payment succeeds immediately because the lock was released.
      const wNext = makeWallet({ sendArkoorPayment: async () => 123 });
      expect(await pay(wNext.client, { kind: "ark", address: "ark1", amountSats: 100 })).toEqual({
        kind: "sent",
        paymentId: 123,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("paymentErrorText and paymentUnknownText", () => {
  const cs = (s: string) => s;
  const en = (s: string) => __I18N_DICT[s] ?? s;
  const CZECH = /[áčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/;

  const allReasons: PaymentFailureReason[] = [
    { kind: "in-progress" },
    { kind: "offline" },
    { kind: "busy" },
    { kind: "wrong-password" },
    { kind: "needs-password" },
    { kind: "no-password-limit" },
    { kind: "daily-limit", remainingSats: 1500 },
    { kind: "no-vault" },
    { kind: "insufficient" },
    { kind: "coins-refreshing" },
    { kind: "rejected", error: new Error("Invoice has already been paid") },
    { kind: "prepare-failed", error: new PaymentPrepareError("Recipient is not responding.") },
    { kind: "prepare-failed", error: new Error("Failed to fetch") },
    { kind: "locked" },
    { kind: "other", error: new Error("something unknown") },
  ];

  it("produces non-empty Czech and English text with no Czech leaks in English", () => {
    for (const reason of allReasons) {
      const csText = paymentErrorText(reason, cs, "cs");
      const enText = paymentErrorText(reason, en, "en");
      expect(csText.length, reason.kind).toBeGreaterThan(0);
      expect(enText.length, reason.kind).toBeGreaterThan(0);
      expect(enText, reason.kind).not.toMatch(CZECH);
    }
    expect(paymentUnknownText(cs)).toContain("Nevíme, jestli platba prošla");
    expect(paymentUnknownText(en)).not.toMatch(CZECH);
  });

  it("formats daily-limit remaining sats using locale", () => {
    expect(paymentErrorText({ kind: "daily-limit", remainingSats: 1500 }, cs, "cs")).toMatch(
      /^Denní limit je vyčerpaný\. Zbývá 1\s500 sats\.$/,
    );
    expect(paymentErrorText({ kind: "daily-limit", remainingSats: 1500 }, en, "en")).toBe(
      "The daily limit is used up. 1,500 sats left.",
    );
  });

  it("uses passwordless text for no-vault when a device vault exists", () => {
    env.hasDeviceVault = true;
    expect(paymentErrorText({ kind: "no-vault" }, cs, "cs")).toBe("Nejdřív si nastav heslo k peněžence.");
    expect(paymentErrorText({ kind: "no-vault" }, en, "en")).toBe("Set a wallet password first.");
  });
});

function walkSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSources(p));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

describe("payment call boundary", () => {
  const PAYMENT_METHODS = /\b(sendArkoorPayment|sendOnchain|payLightningInvoice|payLightningOffer|awaitPayment)\b/g;

  it("only src/lib/send/pay.ts calls payment methods outside src/lib/wallet", () => {
    const offenders: string[] = [];
    for (const file of walkSources("src")) {
      const norm = file.replace(/\\/g, "/");
      if (norm.startsWith("src/lib/wallet/") || norm === "src/lib/send/pay.ts") continue;
      const code = stripComments(readFileSync(file, "utf8"));
      const matches = [...code.matchAll(PAYMENT_METHODS)].map((m) => m[1]);
      if (matches.length > 0) offenders.push(`${norm}: ${[...new Set(matches)].join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  it("src/lib/send/pay.ts does not import React or components", () => {
    const code = stripComments(readFileSync("src/lib/send/pay.ts", "utf8"));
    const imports = [...code.matchAll(/^\s*import\b[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports.filter((s) => s === "react" || s.startsWith("react/") || s.includes("components"))).toEqual([]);
  });

  it("src/lib/wallet does not import src/lib/send/pay", () => {
    const offenders: string[] = [];
    for (const file of walkSources("src/lib/wallet")) {
      const code = stripComments(readFileSync(file, "utf8"));
      const imports = [...code.matchAll(/^\s*import\b[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
      for (const spec of imports) {
        if (spec.includes("/send/") && spec !== "../send/destination") {
          offenders.push(`${file.replace(/\\/g, "/")}: ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
