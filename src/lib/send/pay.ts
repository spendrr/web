// Single payment entry point used by all payment screens.
// Enforces an app-wide single-payment lock, checks connectivity and vault presence,
// attaches spend auth, defers auto-lock, runs optional preparation, dispatches
// through awaitPayment, and classifies outcomes conservatively. A Lightning
// payment is only started (wait: false) and then followed for a bounded time.
import type { LightningSendStatus, Movement } from "@secondts/bark";
import {
  awaitPayment,
  currentWalletSession,
  hasCallStarted,
  isPaymentOutcomeUnknown,
  whenCallStarted,
  type WalletClient,
} from "../wallet/bark";
import {
  PAYMENT_NOT_STARTED,
  SPEND_AUTH_FAILED,
  SPEND_AUTH_REQUIRED,
  SPEND_LIMIT_EXCEEDED,
  hardLimitRemaining,
  isWalletGoneMessage,
} from "../wallet/walletSession";
import { isOffline } from "../connectivity/connectivity";
import { loadVaultOrPrompt, missingVaultText } from "../vault/vaultAccess";
import { effectiveEngineMode } from "../refreshEngine/mode";
import { isRefreshNoteSafe } from "../refreshEngine/runner";
import { describeSendError, SAFE_PAYMENT_SDK_ERROR_PATTERNS } from "../appErrors";
import { localeFor, tf, type Lang } from "../i18n";
import { decodeBolt11Amount, decodeBolt11PaymentHash } from "./destination";
import { followLightningPayment, LIGHTNING_LOOKUP_MS, LIGHTNING_WAIT_MS, lookUpLightningMovement } from "./lightningFollow";
import {
  addLightningPending,
  removeLightningPending,
  setLightningPendingHash,
} from "./lightningPending";
import {
  lightningIdentity,
  lightningOutcome,
  lightningPayments,
  movementAmountSats,
  type LightningOutcome,
  type LightningTarget,
  type TrackedPayment,
} from "./lightningTracker";

export type PaymentRequest =
  | { kind: "ark"; address: string; amountSats: number }
  | { kind: "onchain"; address: string; amountSats: number }
  | { kind: "invoice"; invoice: string; amountSats?: number }
  | { kind: "offer"; offer: string; amountSats?: number };

export type PaymentRequestInput = PaymentRequest | (() => Promise<PaymentRequest>);

export interface PayOptions {
  password?: string;
  onCritical?: (active: boolean) => void;
  // Lightning: who the user asked to pay, as entered, and how much. Needed before `prepare` fetches an invoice.
  lightning?: { recipient: string; amountSats?: number };
}

export type PaymentFailureReason =
  | { kind: "in-progress" }
  | { kind: "offline" }
  | { kind: "busy" }
  | { kind: "wrong-password" }
  | { kind: "needs-password" }
  | { kind: "no-password-limit" }
  | { kind: "daily-limit"; remainingSats: number }
  | { kind: "no-vault" }
  | { kind: "insufficient" }
  | { kind: "coins-refreshing" }
  | { kind: "rejected"; error: unknown }
  | { kind: "prepare-failed"; error: unknown }
  | { kind: "locked" }
  | { kind: "same-payment" }
  // The payment's movement ended as failed; `returned` is false when the coins had to be exited.
  | { kind: "lightning-failed"; returned: boolean }
  | { kind: "other"; error: unknown };

export type PaymentResult =
  | { kind: "sent"; paymentId?: number }
  | { kind: "not-sent"; reason: PaymentFailureReason; beforeStart: boolean }
  // Lightning only: bark holds the payment and it has no verdict yet.
  | { kind: "processing"; paymentHash: string; movementId?: number; amountSats: number }
  | { kind: "unknown" };

// Carries an already-translated message from a prepare callback (e.g. LNURL).
export class PaymentPrepareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentPrepareError";
  }
}

// Upper bound for async preparation (LNURL fetch, gift setup, bump announce)
// so a stalled prepare never holds the app-wide payment lock forever.
export const PREPARE_TIMEOUT_MS = 2 * 60_000;

const INSUFFICIENT_FUNDS_RE =
  /insufficient (money|funds)|insufficientfunds|not enough money|inputs only amount to/i;

// App-wide single-payment lock. Held while pay() runs and until the underlying
// worker promise settles, not just until awaitPayment's screen timeout expires.
let activePayment: symbol | null = null;

function racePrepare(prepare: () => Promise<PaymentRequest>, ms: number): Promise<PaymentRequest> {
  return new Promise<PaymentRequest>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Payment preparation timed out"));
    }, ms);
    let promise: Promise<PaymentRequest>;
    try {
      promise = prepare();
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      reject(err);
      return;
    }
    promise.then(
      (req) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(req);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function paymentUnknownText(t: (cs: string) => string): string {
  return t("Nevíme, jestli platba prošla. Zkontroluj historii. Pokud tam platba není, zkus to za chvíli znovu.");
}

export function lightningFailedText(returned: boolean, t: (cs: string) => string): string {
  return returned
    ? t("Platba selhala, peníze se vrátily.")
    : t("Platba selhala, peníze jdou nouzovým exitem.");
}

export function paymentErrorText(
  reason: PaymentFailureReason,
  t: (cs: string) => string,
  lang: Lang,
): string {
  switch (reason.kind) {
    case "in-progress":
      return t("Předchozí platba ještě běží. Chvíli počkej.");
    case "offline":
      return t("Jsi offline. Platbu pošleš, až se připojíš.");
    case "busy":
      return t("Platba se neodeslala. Peněženka byla zaneprázdněná, zkus to znovu.");
    case "wrong-password":
      return t("Nesprávné heslo.");
    case "needs-password":
      return t("Potvrď platbu heslem.");
    case "no-password-limit":
      return t("Denní limit plateb bez hesla je vyčerpaný. Potvrď prosím platbu heslem.");
    case "daily-limit":
      return tf(t("Denní limit je vyčerpaný. Zbývá {sats} sats."), {
        sats: reason.remainingSats.toLocaleString(localeFor(lang)),
      });
    case "no-vault":
      return t(missingVaultText());
    case "insufficient":
      return t("Nemáš dost prostředků (včetně poplatku).");
    case "coins-refreshing":
      return t(
        "Na tuhle platbu nestačí volné mince. Část je právě v obnově a uvolní se po kole serveru, do ~1 hodiny.",
      );
    case "rejected":
      return describeSendError(reason.error, t, lang);
    case "locked":
      return t("Peněženka je zamčená.");
    case "same-payment":
      return t("Stejná platba ještě čeká na výsledek. Zkontroluj historii.");
    case "lightning-failed":
      return lightningFailedText(reason.returned, t);
    case "prepare-failed":
      return reason.error instanceof PaymentPrepareError
        ? reason.error.message
        : describeSendError(reason.error, t, lang);
    case "other":
      return describeSendError(reason.error, t, lang);
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

// Post-start failures are treated as unknown unless they match a worker pre-SDK
// sentinel or an explicit SDK rejection proven to fail before any spend.
function classifyPaymentError(error: unknown, started: boolean): PaymentResult {
  if (isPaymentOutcomeUnknown(error)) {
    return { kind: "unknown" };
  }
  const message = error instanceof Error ? error.message : "";
  if (message === PAYMENT_NOT_STARTED) {
    return { kind: "not-sent", reason: { kind: "busy" }, beforeStart: true };
  }
  if (message === SPEND_AUTH_FAILED) {
    return { kind: "not-sent", reason: { kind: "wrong-password" }, beforeStart: true };
  }
  if (message === SPEND_AUTH_REQUIRED) {
    return { kind: "not-sent", reason: { kind: "needs-password" }, beforeStart: true };
  }
  if (message === SPEND_LIMIT_EXCEEDED) {
    return { kind: "not-sent", reason: { kind: "no-password-limit" }, beforeStart: true };
  }
  const remainingSats = hardLimitRemaining(message);
  if (remainingSats !== null) {
    return { kind: "not-sent", reason: { kind: "daily-limit", remainingSats }, beforeStart: true };
  }
  if (isWalletGoneMessage(message)) {
    if (!started) {
      return { kind: "not-sent", reason: { kind: "locked" }, beforeStart: true };
    }
    return { kind: "unknown" };
  }
  if (INSUFFICIENT_FUNDS_RE.test(message)) {
    const refreshing = effectiveEngineMode() === "live" && isRefreshNoteSafe();
    return {
      kind: "not-sent",
      reason: { kind: refreshing ? "coins-refreshing" : "insufficient" },
      beforeStart: false,
    };
  }
  if (SAFE_PAYMENT_SDK_ERROR_PATTERNS.some((re) => re.test(message))) {
    return { kind: "not-sent", reason: { kind: "rejected", error }, beforeStart: false };
  }
  return { kind: "unknown" };
}

function callWorkerPayment(spender: WalletClient, resolved: PaymentRequest): Promise<unknown> {
  switch (resolved.kind) {
    case "ark":
      return spender.sendArkoorPayment(resolved.address, resolved.amountSats);
    case "onchain":
      return spender.sendOnchain(resolved.address, resolved.amountSats);
    case "invoice":
      return spender.payLightningInvoice({
        invoice: resolved.invoice,
        ...(resolved.amountSats !== undefined ? { amountSats: resolved.amountSats } : {}),
        wait: false,
      });
    case "offer":
      return spender.payLightningOffer({
        offer: resolved.offer,
        ...(resolved.amountSats !== undefined ? { amountSats: resolved.amountSats } : {}),
        wait: false,
      });
    default: {
      const _exhaustive: never = resolved;
      throw _exhaustive;
    }
  }
}

type LightningRequest = Extract<PaymentRequest, { kind: "invoice" | "offer" }>;

// One Lightning payment as pay() learns about it. `inProgress`: bark is known to hold it.
interface LightningAttempt extends LightningTarget {
  inProgress: boolean;
}

function fromMovement(attempt: LightningAttempt, movement: Movement): void {
  attempt.movementId = movement.id;
  attempt.paymentHash = movement.paymentHash;
  attempt.amountSats = movementAmountSats(movement);
  attempt.inProgress = true;
}

function outcomeResult(outcome: LightningOutcome, attempt: LightningAttempt): PaymentResult {
  switch (outcome.kind) {
    case "sent":
      return { kind: "sent" };
    case "failed":
      return { kind: "not-sent", reason: { kind: "lightning-failed", returned: outcome.returned }, beforeStart: false };
    case "pending":
      // Every path to a pending outcome has the hash and the amount, from the SDK or from the movement.
      return {
        kind: "processing",
        paymentHash: attempt.paymentHash!,
        ...(attempt.movementId !== undefined ? { movementId: attempt.movementId } : {}),
        amountSats: attempt.amountSats!,
      };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

// The pay call returned. `wallet` is the plain client: following needs no spend authorization.
async function lightningResult(
  wallet: WalletClient,
  status: LightningSendStatus,
  attempt: LightningAttempt,
  deadline: number,
  session: number,
): Promise<PaymentResult> {
  if (status.type === "paid") return { kind: "sent" };
  if (status.type === "inProgress") {
    const { paymentHash, movementId, amountSats } = status.send;
    Object.assign(attempt, { paymentHash, movementId, amountSats, inProgress: true });
  } else {
    // "unknown" is also how bark reports a payment that already failed.
    const movement = await lookUpLightningMovement(wallet, attempt, LIGHTNING_LOOKUP_MS);
    if (!movement) return { kind: "unknown" };
    fromMovement(attempt, movement);
    const outcome = lightningOutcome(movement);
    if (outcome.kind !== "pending" || attempt.paymentHash === undefined) return outcomeResult(outcome, attempt);
  }
  const target = { ...attempt, paymentHash: attempt.paymentHash! };
  return outcomeResult(await followLightningPayment(wallet, target, deadline, session), attempt);
}

// The pay call threw after it started, and bark may still hold the payment. Its movement decides; without one,
// `fallback` (what the error alone says) stands.
async function lightningErrorResult(
  wallet: WalletClient,
  fallback: PaymentResult,
  attempt: LightningAttempt,
  deadline: number,
  session: number,
): Promise<PaymentResult> {
  const movement = await lookUpLightningMovement(wallet, attempt, LIGHTNING_LOOKUP_MS);
  if (!movement) return fallback;
  fromMovement(attempt, movement);
  let outcome = lightningOutcome(movement);
  if (outcome.kind === "pending" && attempt.paymentHash !== undefined) {
    outcome = await followLightningPayment(wallet, { ...attempt, paymentHash: attempt.paymentHash }, deadline, session);
  }
  return outcomeResult(outcome, attempt);
}

// Hands a payment without a verdict over to the tracker, or tells it the verdict is already reported.
function rememberLightning(
  fingerprint: string,
  result: PaymentResult,
  attempt: LightningAttempt,
  request: LightningRequest,
  options: PayOptions,
  requestedAmountSats: number | undefined,
  pendingId: string | null,
  callEnded: Promise<void>,
): void {
  if (result.kind === "processing" || result.kind === "unknown") {
    if (pendingId !== null && attempt.paymentHash !== undefined) {
      setLightningPendingHash(pendingId, attempt.paymentHash);
    }
    const entry: TrackedPayment = {
      ...attempt,
      ...lightningIdentity({
        recipient: options.lightning?.recipient,
        invoice: request.kind === "invoice" ? request.invoice : undefined,
        offer: request.kind === "offer" ? request.offer : undefined,
        amountSats: requestedAmountSats ?? attempt.amountSats,
      }),
      ...(pendingId !== null ? { pendingId } : {}),
    };
    lightningPayments.track(fingerprint, entry);
    void callEnded.then(() => {
      entry.callEndedAt = Date.now();
    });
  } else {
    if (pendingId !== null) removeLightningPending(pendingId);
    if (attempt.movementId !== undefined) {
      lightningPayments.finish(fingerprint, attempt.movementId, attempt.paymentHash);
    }
  }
}

export async function pay(
  wallet: WalletClient,
  request: PaymentRequestInput,
  options: PayOptions = {},
): Promise<PaymentResult> {
  if (activePayment !== null) {
    return { kind: "not-sent", reason: { kind: "in-progress" }, beforeStart: true };
  }
  // Acquire synchronously before any await so simultaneous calls cannot both enter.
  const token = Symbol("payment");
  activePayment = token;
  const releaseLock = () => {
    if (activePayment === token) activePayment = null;
  };
  // The lock is freed by whichever ends last: pay() or the worker call.
  let callRunning = false;
  let returned = false;
  let releaseHold: (() => void) | null = null;
  let critical = false;
  let issued = false;
  let lightning: LightningRequest | null = null;
  let attempt: LightningAttempt | null = null;
  let requestedAmountSats: number | undefined;
  let pendingId: string | null = null;
  let callEnded: Promise<void> | null = null;
  const clearPending = () => {
    if (pendingId === null) return;
    removeLightningPending(pendingId);
    pendingId = null;
  };
  try {
    const sessionAtStart = currentWalletSession();
    if (sessionAtStart < 0) {
      return { kind: "not-sent", reason: { kind: "locked" }, beforeStart: true };
    }
    if (isOffline()) {
      return { kind: "not-sent", reason: { kind: "offline" }, beforeStart: true };
    }
    const fixed = typeof request === "function" ? null : request;
    const wanted = lightningIdentity({
      recipient: options.lightning?.recipient,
      invoice: fixed?.kind === "invoice" ? fixed.invoice : undefined,
      offer: fixed?.kind === "offer" ? fixed.offer : undefined,
      amountSats:
        options.lightning?.amountSats ??
        (fixed?.kind === "invoice" || fixed?.kind === "offer" ? fixed.amountSats : undefined),
    });
    if (lightningPayments.isInFlight(wallet.fingerprint, wanted)) {
      return { kind: "not-sent", reason: { kind: "same-payment" }, beforeStart: true };
    }

    let spender = wallet;
    if (options.password !== undefined) {
      const vault = loadVaultOrPrompt();
      if (!vault) {
        return { kind: "not-sent", reason: { kind: "no-vault" }, beforeStart: true };
      }
      spender = wallet.withAuth({ vault, password: options.password });
    }

    critical = true;
    options.onCritical?.(true);

    let resolved: PaymentRequest;
    if (typeof request === "function") {
      try {
        resolved = await racePrepare(request, PREPARE_TIMEOUT_MS);
      } catch (error) {
        return { kind: "not-sent", reason: { kind: "prepare-failed", error }, beforeStart: true };
      }
    } else {
      resolved = request;
    }

    // Refuse to pay if the wallet locked, reset, or switched sessions during preparation.
    if (currentWalletSession() !== sessionAtStart) {
      return { kind: "not-sent", reason: { kind: "locked" }, beforeStart: true };
    }

    lightning = resolved.kind === "invoice" || resolved.kind === "offer" ? resolved : null;
    if (lightning) releaseHold = lightningPayments.hold();
    const issuedAt = Date.now();
    if (lightning) {
      const decodedSats = lightning.kind === "invoice" ? decodeBolt11Amount(lightning.invoice) : null;
      requestedAmountSats = options.lightning?.amountSats ?? lightning.amountSats ?? decodedSats ?? undefined;
      attempt = {
        paymentHash: lightning.kind === "invoice" ? (decodeBolt11PaymentHash(lightning.invoice) ?? undefined) : undefined,
        offer: lightning.kind === "offer" ? lightning.offer : undefined,
        amountSats: requestedAmountSats,
        since: issuedAt,
        inProgress: false,
      };
      // Written synchronously right before the worker call so a reload mid-call still blocks a second payment.
      pendingId = addLightningPending({
        fingerprint: wallet.fingerprint,
        recipient: options.lightning?.recipient,
        invoice: lightning.kind === "invoice" ? lightning.invoice : undefined,
        offer: lightning.kind === "offer" ? lightning.offer : undefined,
        paymentHash: attempt.paymentHash,
        amountSats: requestedAmountSats,
        since: issuedAt,
      });
    }
    let rawCall: Promise<unknown>;
    try {
      rawCall = callWorkerPayment(spender, resolved);
    } catch (error) {
      clearPending();
      return { kind: "not-sent", reason: { kind: "other", error }, beforeStart: true };
    }
    issued = true;

    // Attach before awaitPayment so a settled call frees the lock before pay() resolves.
    let startedAt: number | undefined;
    void whenCallStarted(rawCall).then(() => {
      startedAt = Date.now();
    });
    const settled = () => {
      callRunning = false;
      if (returned) releaseLock();
    };
    callRunning = true;
    callEnded = rawCall.then(settled, settled);

    if (!lightning || !attempt) {
      try {
        const value = await awaitPayment(rawCall);
        return resolved.kind === "ark" ? { kind: "sent", paymentId: value as number } : { kind: "sent" };
      } catch (error) {
        return classifyPaymentError(error, hasCallStarted(rawCall));
      }
    }

    const deadline = () => (startedAt ?? Date.now()) + LIGHTNING_WAIT_MS;
    let result: PaymentResult;
    try {
      const status = (await awaitPayment(rawCall)) as LightningSendStatus;
      result = await lightningResult(wallet, status, attempt, deadline(), sessionAtStart);
    } catch (error) {
      const fallback = classifyPaymentError(error, hasCallStarted(rawCall));
      // The call never reached the SDK.
      if (fallback.kind === "not-sent" && fallback.beforeStart) {
        clearPending();
        return fallback;
      }
      // After a screen timeout the call still runs, and a read would only queue behind it; a lock or a new
      // session has no history of this wallet to give.
      const blind = isPaymentOutcomeUnknown(error) || currentWalletSession() !== sessionAtStart;
      result = blind ? fallback : await lightningErrorResult(wallet, fallback, attempt, deadline(), sessionAtStart);
    }
    rememberLightning(wallet.fingerprint, result, attempt, lightning, options, requestedAmountSats, pendingId, callEnded);
    pendingId = null;
    return result;
  } catch (error) {
    // Once the call is out, a surprise in our own code says nothing about the money.
    if (issued) {
      if (lightning && attempt) {
        try {
          rememberLightning(
            wallet.fingerprint,
            { kind: "unknown" },
            attempt,
            lightning,
            options,
            requestedAmountSats,
            pendingId,
            callEnded ?? Promise.resolve(),
          );
          pendingId = null;
        } catch {
          // Best-effort tracking; the persisted record remains until observed or released after reload.
        }
      }
      return { kind: "unknown" };
    }
    clearPending();
    return { kind: "not-sent", reason: { kind: "other", error }, beforeStart: true };
  } finally {
    releaseHold?.();
    returned = true;
    if (!callRunning) releaseLock();
    if (critical) {
      try {
        options.onCritical?.(false);
      } catch {
        // pay() never throws; ignore cleanup hook errors.
      }
    }
  }
}
