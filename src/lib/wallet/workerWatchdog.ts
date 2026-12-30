import { SEND_WATCHDOG_MS } from "./walletCall";
import { WALLET_SEND_METHODS } from "./walletSpendPolicy";

// The two-phase deadline behind bark.ts's worker watchdog.
//
// Every wallet.* call is timed, and a call that blows its deadline terminates
// and recreates the worker, rejects every other in-flight request and drops
// the user back to the unlock screen. That is the right response to a wedged
// WASM instance and the wrong response to a healthy one that is merely busy,
// so the worker posts a "started" ack when a request leaves its FIFO queue,
// and the client picks the deadline from the phase the request is in.
export const QUEUE_START_DEADLINE_MS = 20 * 60_000;

// How long a payment may wait in the worker's queue before the client asks the
// worker to withdraw it. The worker alone decides whether it has started.
export const PAYMENT_QUEUE_WAIT_MS = 60_000;

// Fixed ceiling for a running payment: a minute more than the screens wait
// (SEND_WATCHDOG_MS), so "we don't know if it went through" can be read before
// the wallet locks. Shared watchdog overrides never raise or lower it.
export const PAYMENT_DEADLINE_MS = SEND_WATCHDOG_MS + 60_000;

export function isPaymentCall(payload: { type?: unknown; target?: unknown; method?: unknown }): boolean {
  return (
    payload.type === "call" &&
    payload.target === "wallet" &&
    typeof payload.method === "string" &&
    WALLET_SEND_METHODS.has(payload.method)
  );
}

export function isPaymentLabel(label: string): boolean {
  return label.startsWith("wallet.") && WALLET_SEND_METHODS.has(label.slice("wallet.".length));
}

// `label` is "target.method". An explicit timeout always wins; a payment
// always runs with PAYMENT_DEADLINE_MS regardless of the shared override;
// other calls use the shared width (the active override, or the default).
export function callDeadlineMs(label: string, explicitMs: number | undefined, sharedMs: number): number {
  if (explicitMs !== undefined) return explicitMs;
  if (isPaymentLabel(label)) return PAYMENT_DEADLINE_MS;
  return sharedMs;
}

export interface WatchdogPhase {
  // False while the request is still queued in the worker, true once its
  // "started" ack has arrived.
  started: boolean;
  // The deadline for this specific call's own execution, from its caller.
  effectiveTimeoutMs: number;
}

// While running, a call is held to its own deadline. While queued it is held
// only to QUEUE_START_DEADLINE_MS, which is about the worker being alive at
// all rather than about this call: whatever sits at the head of the queue is
// running and has its own deadline, so a stalled queue is always cleared by
// the head timing out, never by the calls waiting behind it.
export function watchdogDelayFor(pending: WatchdogPhase): number {
  return pending.started ? pending.effectiveTimeoutMs : QUEUE_START_DEADLINE_MS;
}
