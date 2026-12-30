// Waits a bounded time for the verdict of a Lightning payment that bark was told to make. The calls go one at a
// time, and nothing here can start a payment: checkLightningPayment only moves an existing send forward.
import type { Movement } from "@secondts/bark";
import { currentWalletSession, isPaymentOutcomeUnknown, type WalletClient } from "../wallet/bark";
import { isWalletCallTimeout, TIMEOUT_MESSAGE, withTimeout } from "../wallet/walletCall";
import { isWalletGoneMessage } from "../wallet/walletSession";
import { findLightningMovement, lightningOutcome, type LightningOutcome, type LightningTarget } from "./lightningTracker";

// From the moment the pay call started running to "still processing".
export const LIGHTNING_WAIT_MS = 20_000;
export const LIGHTNING_POLL_MS = 2_000;
// For the history read that decides what a failed pay call really did.
export const LIGHTNING_LOOKUP_MS = 10_000;

export async function lookUpLightningMovement(
  wallet: WalletClient,
  target: LightningTarget,
  ms: number,
): Promise<Movement | null> {
  try {
    return findLightningMovement(await withTimeout(wallet.history(), ms, TIMEOUT_MESSAGE), target);
  } catch {
    return null;
  }
}

// `pending` also covers every way of losing sight of the payment: a lock, a worker restart, a failed poll.
export async function followLightningPayment(
  wallet: WalletClient,
  target: LightningTarget & { paymentHash: string },
  deadline: number,
  session: number,
): Promise<LightningOutcome> {
  for (;;) {
    const beforeSleep = deadline - Date.now();
    if (beforeSleep <= 0) return { kind: "pending" };
    await new Promise((resolve) => setTimeout(resolve, Math.min(LIGHTNING_POLL_MS, beforeSleep)));
    const left = deadline - Date.now();
    // A locked or reopened wallet must not be asked: the call would go to another session.
    if (left <= 0 || currentWalletSession() !== session) return { kind: "pending" };
    try {
      const status = await withTimeout(
        wallet.checkLightningPayment({ paymentHash: target.paymentHash, wait: false }),
        left,
        TIMEOUT_MESSAGE,
      );
      if (status.type === "paid") return { kind: "sent" };
      if (status.type === "inProgress") continue;
      const movement = await lookUpLightningMovement(wallet, target, Math.max(0, deadline - Date.now()));
      if (!movement) continue;
      const outcome = lightningOutcome(movement);
      if (outcome.kind !== "pending") return outcome;
    } catch (error) {
      if (isWalletCallTimeout(error) || isPaymentOutcomeUnknown(error)) return { kind: "pending" };
      if (error instanceof Error && isWalletGoneMessage(error.message)) return { kind: "pending" };
    }
  }
}
