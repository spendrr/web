import { describe, expect, it } from "vitest";
import { SEND_WATCHDOG_MS } from "../src/lib/wallet/walletCall";
import { QUEUE_START_DEADLINE_MS, callDeadlineMs, watchdogDelayFor } from "../src/lib/wallet/workerWatchdog";

describe("watchdogDelayFor", () => {
  it("holds a running request to its own deadline", () => {
    expect(watchdogDelayFor({ started: true, effectiveTimeoutMs: 30_000 })).toBe(30_000);
  });

  // The 2026-09-19 shape: a 30s delegated-maintenance ceiling fired while
  // the call was still queued behind an interactive maintenance() that had
  // not returned, so the worker was torn down over a call that never ran.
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

  // The chat and the gift sheet pay without widening the watchdog themselves.
  it("gives every payment longer than its screen waits, even when nobody widened the default", () => {
    for (const m of ["sendArkoorPayment", "sendOnchain", "payLightningInvoice", "payLightningOffer"]) {
      expect(callDeadlineMs(`wallet.${m}`, undefined, 60_000), m).toBe(SEND_WATCHDOG_MS + 60_000);
    }
  });
  it("never shortens a wider shared deadline", () => {
    expect(callDeadlineMs(PAY, undefined, 20 * 60_000)).toBe(20 * 60_000);
  });
  it("leaves other calls and explicit timeouts alone", () => {
    expect(callDeadlineMs("wallet.balance", undefined, 60_000)).toBe(60_000);
    expect(callDeadlineMs(PAY, 30_000, 60_000)).toBe(30_000);
    expect(callDeadlineMs("constructor", undefined, 60_000)).toBe(60_000);
  });
});
