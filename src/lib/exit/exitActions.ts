// The three things a user does with a unilateral exit — start it, set where
// the money goes, and claim it — with their safety checks in one place.
// Security-sensitive: this is the path that finally moves exited funds to an
// address, and that address lives in plain localStorage for the weeks an exit
// takes.
import { pendingRoundInputIds } from "../wallet/roundInputs";
import type { ExitCancelFailure } from "@secondts/bark";
import { extractTxFromPsbt, hasCallStarted, pushWorkerWatchdogOverride, type WalletClient } from "../wallet/bark";
import { isValidMainnetBitcoinAddress } from "../send/bitcoinAddress";
import { computeValueTag, loadVault, verifyValueTag, verifyVaultPassword } from "../vault/crypto";
import { computeDeviceTag, hasDeviceVault, verifyDeviceTag } from "../vault/deviceVault";
import { loadVaultOrPrompt } from "../vault/vaultAccess";
import {
  getExitDestinationAddress,
  getExitDestinationTag,
  removeExitClaim,
  setExitDestinationAddress,
  setExitDestinationTag,
  clearExitDestinationAddress,
  clearExitDestinationTag,
  upsertExitClaim,
  setExitLiveHint,
} from "./emergencyExit";
import { classifyBroadcastError, type ExitClaimRecord } from "./exitModel";
import { EXIT_ROUND_INPUTS_UNKNOWN, planExitStart, type ExitStartPlan, type ExitStartResult } from "./exitLocks";
import { releaseEngineBatchesFor } from "../refreshEngine/runner";
import { SEND_WATCHDOG_MS, TIMEOUT_MESSAGE, WALLET_CALL_TIMEOUT_MS, withTimeout } from "../wallet/walletCall";
import {
  SPEND_AUTH_FAILED,
  SPEND_AUTH_REQUIRED,
  WALLET_LOCKED_MESSAGE,
  WALLET_NOT_OPEN,
  type CallAuth,
} from "../wallet/walletSession";

export type ExitActionErrorCode =
  | "no-vault"
  | "wrong-password"
  | "no-address"
  | "invalid-address"
  // The stored address has no tag: it may have been rewritten and the tag
  // deleted. Set it again (password-gated) before claiming.
  | "unverified-address"
  // The stored address doesn't match its tag: rewritten outside the app.
  | "address-mismatch"
  | "tag-failed"
  | "nothing-to-claim"
  | "claim-in-progress"
  // Couldn't read which coins are inputs of a pending round.
  | "round-inputs-unknown"
  // The coins are not the ones the confirmation was about.
  | "coins-changed";

export class ExitActionError extends Error {
  readonly code: ExitActionErrorCode;
  constructor(code: ExitActionErrorCode) {
    super(code);
    this.code = code;
  }
}

function isAuthError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return m === SPEND_AUTH_FAILED || m === SPEND_AUTH_REQUIRED;
}

// True only when broadcastTx is guaranteed never to have reached bark: the
// wallet was not open, or a lock rejected the call before it left the queue.
// Anything else (timeout, worker restart, lock after start) stays "unknown".
function isDefinitelyNotBroadcast(message: string, started: boolean): boolean {
  if (message === WALLET_NOT_OPEN || message.startsWith(`${WALLET_NOT_OPEN} (`)) return true;
  return message === WALLET_LOCKED_MESSAGE && !started;
}

// How the user stands behind an action: the password, or in a wallet that has none (null) their confirmation on the
// screen. The destination is tagged with the password, there with the device key.
interface Proof {
  auth: CallAuth;
  tag: (address: string) => Promise<string>;
  verify: (address: string, tag: string) => Promise<boolean>;
}

async function prove(password: string | null): Promise<Proof> {
  if (password === null) {
    // Asked again here: a wallet that has a password by now is not one without.
    if (loadVault() !== null) throw new ExitActionError("wrong-password");
    if (!hasDeviceVault()) throw new ExitActionError("no-vault");
    return { auth: { noPassword: true }, tag: computeDeviceTag, verify: verifyDeviceTag };
  }
  const vault = loadVaultOrPrompt();
  if (!vault) throw new ExitActionError("no-vault");
  if (!(await verifyVaultPassword(vault, password))) throw new ExitActionError("wrong-password");
  return {
    auth: { vault, password },
    tag: (address) => computeValueTag(address, password, vault),
    verify: (address, tag) => verifyValueTag(address, tag, password, vault),
  };
}

// Stores the destination together with a tag over it. Unlike before, a tag
// that can't be computed is an error: an untagged address can't be claimed to.
export async function saveExitDestination(address: string, password: string | null): Promise<void> {
  await storeDestination(address, await prove(password));
}

async function storeDestination(address: string, proof: Proof): Promise<void> {
  if (!(await isValidMainnetBitcoinAddress(address))) throw new ExitActionError("invalid-address");
  let tag: string;
  try {
    tag = await proof.tag(address);
  } catch {
    throw new ExitActionError("tag-failed");
  }
  clearExitDestinationTag();
  setExitDestinationAddress(address);
  setExitDestinationTag(tag);
}

export type DestinationCheck =
  | { kind: "ok"; address: string }
  | { kind: "no-address" }
  | { kind: "unverified" }
  | { kind: "mismatch" };

// Whether the stored address is the one the user set. Needs the password
// (the tag is keyed by it); call only after prove() succeeded.
// Returns the address it verified: the claim must pay exactly that string,
// not a second read of localStorage after the (slow) PBKDF2 check, which
// anything writing there in between could swap (external audit
// 2026-09-27, M2).
async function checkDestination(proof: Proof): Promise<DestinationCheck> {
  const address = getExitDestinationAddress();
  if (!address) return { kind: "no-address" };
  const tag = getExitDestinationTag();
  if (!tag) return { kind: "unverified" };
  return (await proof.verify(address, tag)) ? { kind: "ok", address } : { kind: "mismatch" };
}

export interface ExitStartOutcome {
  plan: ExitStartPlan;
  result: ExitStartResult;
}

// Starts (or extends) an exit for every coin that can exit, except inputs of
// a pending round unless `includeInRound` (exitLocks.ts, planExitStart). The
// worker starts them one by one and locks them in the same call. `address`
// is set first when given, so a start that times out on this side but
// succeeded in the worker never leaves a running exit without a destination.
export async function startExit(
  wallet: WalletClient,
  // null: a wallet without a password.
  password: string | null,
  address: string | null,
  // `addressFromStorage`: the field still holds the address the screen
  // prefilled from localStorage, not one the user typed. That one is only
  // accepted if its stored tag verifies with this password: otherwise a
  // value planted in localStorage (with its tag deleted or faked) would get a
  // valid tag from this very start (external audit 2026-09-27, N2).
  // `confirmedIds`: the coins behind the amount the user has just confirmed. When they are no longer exactly the ones
  // that would start (a payment came in, a refresh replaced some), nothing starts and the screen asks again.
  opts: { includeInRound: boolean; addressFromStorage?: boolean; confirmedIds?: readonly string[] },
): Promise<ExitStartOutcome> {
  const proof = await prove(password);
  if (address !== null && opts.addressFromStorage) {
    const check = await checkDestination(proof);
    if (check.kind !== "ok" || check.address !== address) {
      clearExitDestinationAddress();
      throw new ExitActionError(check.kind === "unverified" ? "unverified-address" : "address-mismatch");
    }
  } else if (address !== null) {
    await storeDestination(address, proof);
  }
  const vtxos = await withTimeout(wallet.vtxos(), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
  // Unknown: planExitStart still holds back every locked coin.
  const roundInputs = await withTimeout(pendingRoundInputIds(wallet), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE).catch(() => null);
  // A delegated round leaves its inputs Spendable: without the list, a start
  // would take them (external audit 2026-09-27, L1). The worker checks the
  // same thing again.
  if (roundInputs === null && !opts.includeInRound) throw new ExitActionError("round-inputs-unknown");
  const plan = planExitStart(vtxos, roundInputs, opts.includeInRound);
  if (opts.confirmedIds) {
    const confirmed = new Set(opts.confirmedIds);
    if (plan.ids.length !== confirmed.size || plan.ids.some((id) => !confirmed.has(id))) throw new ExitActionError("coins-changed");
  }
  if (opts.includeInRound && plan.inRoundIds.length > 0) {
    // Our refresh's lock would keep the exit from locking them.
    await releaseEngineBatchesFor(wallet, plan.inRoundIds).catch((e) => console.warn("releaseEngineBatchesFor failed", e));
  }
  if (plan.ids.length === 0) return { plan, result: { started: [], skipped: [] } };
  // Signing exit transactions for a large wallet can outlast the default
  // worker watchdog.
  const popWatchdog = pushWorkerWatchdogOverride(SEND_WATCHDOG_MS);
  // Before the call: a tab or worker killed halfway leaves started exits behind, and the next open
  // only looks at the exits' locks when this says one may be live (the tracker corrects it after its first read).
  setExitLiveHint(true);
  try {
    const result = await withTimeout(
      wallet.withAuth(proof.auth).startExitForCoins(plan.ids, opts.includeInRound),
      SEND_WATCHDOG_MS,
      TIMEOUT_MESSAGE,
    );
    return { plan, result };
  } catch (e) {
    if (isAuthError(e)) throw new ExitActionError("wrong-password");
    if (e instanceof Error && e.message.startsWith(EXIT_ROUND_INPUTS_UNKNOWN)) {
      throw new ExitActionError("round-inputs-unknown");
    }
    throw e;
  } finally {
    popWatchdog();
  }
}

// Cancels the exit of each coin, one call per coin (bark's cancel_exit takes
// one). Needs the password: cancelExit is in WALLET_ALWAYS_AUTH_METHODS
// (external audit 2026-09-27, H2). A coin bark won't cancel comes back in
// `failed` with its reason; a thrown call with the error text.
export async function cancelExits(
  wallet: WalletClient,
  password: string | null,
  vtxoIds: readonly string[],
): Promise<{ failed: { id: string; reason: ExitCancelFailure | string }[] }> {
  const canceler = wallet.withAuth((await prove(password)).auth);
  const failed: { id: string; reason: ExitCancelFailure | string }[] = [];
  for (const id of vtxoIds) {
    try {
      const r = await withTimeout(canceler.cancelExit(id), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
      if (!r.canceled && r.reason) failed.push({ id, reason: r.reason });
    } catch (e) {
      if (isAuthError(e)) throw new ExitActionError("wrong-password");
      failed.push({ id, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { failed };
}

export type ClaimOutcome =
  | { kind: "sent"; txid: string | null; record: ExitClaimRecord }
  // Handed to the network, answer never came back. The coins show as "claim
  // sent" for CLAIM_GRACE_MS; if bark still calls them claimable after that,
  // the transaction isn't out there and a new claim is offered.
  | { kind: "unknown"; record: ExitClaimRecord }
  // A node refused it. Nothing went out; the coins can be claimed again.
  | { kind: "rejected"; message: string };

// Prevents concurrent claimExits calls from draining and broadcasting twice.
let claimInFlight = false;

// Builds, signs and broadcasts one claim of `vtxoIds` to the stored address.
export async function claimExits(
  wallet: WalletClient,
  password: string | null,
  vtxoIds: readonly string[],
  amountSats: number,
): Promise<ClaimOutcome> {
  if (claimInFlight) throw new ExitActionError("claim-in-progress");
  claimInFlight = true;
  try {
    // Nothing to claim (bark-ffi refuses an empty list too).
    if (vtxoIds.length === 0) throw new ExitActionError("nothing-to-claim");
    const proof = await prove(password);
    const check = await checkDestination(proof);
    if (check.kind === "no-address") throw new ExitActionError("no-address");
    if (check.kind === "unverified") throw new ExitActionError("unverified-address");
    if (check.kind === "mismatch") throw new ExitActionError("address-mismatch");
    const address = check.address;

    const claimer = wallet.withAuth(proof.auth);
    const popWatchdog = pushWorkerWatchdogOverride(SEND_WATCHDOG_MS);
    try {
      let signedPsbt: string;
      let feeSats: number;
      try {
        const drain = await withTimeout(claimer.drainExits({ vtxoIds: [...vtxoIds], address }), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
        feeSats = drain.feeSats;
        // drainExits already signs (bark's drain_exits); this is a no-op kept
        // so a wrapper that stops doing that doesn't produce an unsigned tx.
        signedPsbt = await withTimeout(claimer.signExitClaimInputs(drain.psbtBase64), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
      } catch (e) {
        if (isAuthError(e)) throw new ExitActionError("wrong-password");
        throw e;
      }
      const txHex = await withTimeout(extractTxFromPsbt(signedPsbt), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
      // Written before the broadcast: from here on the app knows a claim may
      // be out there even if it never hears back.
      const record: ExitClaimRecord = {
        vtxoIds: [...vtxoIds],
        address,
        amountSats,
        feeSats,
        txid: null,
        attemptedAt: Date.now(),
        sentAt: null,
      };
      upsertExitClaim(record);
      const broadcastCall = claimer.broadcastTx(txHex);
      try {
        const txid = await withTimeout(broadcastCall, WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE);
        const sent = { ...record, txid, sentAt: Date.now() };
        upsertExitClaim(sent);
        return { kind: "sent", txid, record: sent };
      } catch (e) {
        if (isAuthError(e)) {
          removeExitClaim(record.attemptedAt);
          throw new ExitActionError("wrong-password");
        }
        const message = e instanceof Error ? e.message : String(e);
        if (isDefinitelyNotBroadcast(message, hasCallStarted(broadcastCall))) {
          removeExitClaim(record.attemptedAt);
          throw e;
        }
        switch (classifyBroadcastError(message)) {
          case "already-sent": {
            const sent = { ...record, sentAt: Date.now() };
            upsertExitClaim(sent);
            return { kind: "sent", txid: null, record: sent };
          }
          case "rejected":
            removeExitClaim(record.attemptedAt);
            return { kind: "rejected", message };
          default:
            return { kind: "unknown", record };
        }
      }
    } finally {
      popWatchdog();
    }
  } finally {
    claimInFlight = false;
  }
}
