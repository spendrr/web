import { describe, expect, it } from "vitest";
import { SEND_WATCHDOG_MS } from "../src/lib/wallet/walletCall";
import { WALLET_SEND_METHODS } from "../src/lib/wallet/walletSpendPolicy";
import {
  PAYMENT_DEADLINE_MS,
  PAYMENT_QUEUE_WAIT_MS,
  QUEUE_START_DEADLINE_MS,
  callDeadlineMs,
  isPaymentCall,
  isPaymentLabel,
  watchdogDelayFor,
} from "../src/lib/wallet/workerWatchdog";

describe("watchdogDelayFor", () => {
  it("holds a running request to its own deadline", () => {
    expect(watchdogDelayFor({ started: true, effectiveTimeoutMs: 30_000 })).toBe(30_000);
  });

  // A 30s delegated-maintenance ceiling must not fire while the call is still
  // queued behind a slower call.
  it("does not hold a queued request to its own deadline", () => {
    expect(watchdogDelayFor({ started: false, effectiveTimeoutMs: 30_000 })).toBe(QUEUE_START_DEADLINE_MS);
  });

  // The queue-start bound has to outlast the longest call that can legally
  // sit in front of one, otherwise it just reproduces the same false kill.
  // onchainWallet.sync()/initialScan() are explicitly given 20 minutes.
  it("allows a queued request to outwait the slowest legitimate call", () => {
    expect(QUEUE_START_DEADLINE_MS).toBeGreaterThanOrEqual(20 * 60_000);
  });

  it("ignores the queue bound once the request is running, even if shorter", () => {
    expect(watchdogDelayFor({ started: true, effectiveTimeoutMs: 1_000 })).toBe(1_000);
  });
});

describe("callDeadlineMs", () => {
  const PAY = "wallet.sendArkoorPayment";

  it("gives every payment exactly 4 min regardless of a narrower or wider shared override", () => {
    expect(PAYMENT_DEADLINE_MS).toBe(SEND_WATCHDOG_MS + 60_000);
    expect(PAYMENT_DEADLINE_MS).toBe(4 * 60_000);
    expect(PAYMENT_QUEUE_WAIT_MS).toBe(60_000);
    for (const m of WALLET_SEND_METHODS) {
      expect(callDeadlineMs(`wallet.${m}`, undefined, 60_000), m).toBe(PAYMENT_DEADLINE_MS);
      expect(callDeadlineMs(`wallet.${m}`, undefined, 30_000), m).toBe(PAYMENT_DEADLINE_MS);
      expect(callDeadlineMs(`wallet.${m}`, undefined, 20 * 60_000), m).toBe(PAYMENT_DEADLINE_MS);
    }
  });

  it("leaves other calls and explicit timeouts alone", () => {
    expect(callDeadlineMs("wallet.balance", undefined, 60_000)).toBe(60_000);
    expect(callDeadlineMs("wallet.balance", undefined, 20 * 60_000)).toBe(20 * 60_000);
    expect(callDeadlineMs("onchain.sync", undefined, 20 * 60_000)).toBe(20 * 60_000);
    expect(callDeadlineMs(PAY, 30_000, 60_000)).toBe(30_000);
    expect(callDeadlineMs("constructor", undefined, 60_000)).toBe(60_000);
  });
});

describe("isPaymentCall / isPaymentLabel", () => {
  it("matches only the four wallet send methods", () => {
    for (const m of WALLET_SEND_METHODS) {
      expect(isPaymentCall({ type: "call", target: "wallet", method: m }), m).toBe(true);
      expect(isPaymentLabel(`wallet.${m}`), m).toBe(true);
    }
    expect(isPaymentCall({ type: "call", target: "wallet", method: "balance" })).toBe(false);
    expect(isPaymentCall({ type: "call", target: "onchain", method: "sendArkoorPayment" })).toBe(false);
    expect(isPaymentCall({ type: "giftCall", target: "wallet", method: "sendArkoorPayment" })).toBe(false);
    expect(isPaymentLabel("onchain.sendArkoorPayment")).toBe(false);
    expect(isPaymentLabel("wallet.balance")).toBe(false);
  });
});
