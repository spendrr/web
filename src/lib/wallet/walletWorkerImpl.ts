// The actual wallet worker implementation — split out from wallet.worker.ts
// so that file can install network patches *before* this module (and thus
// the @secondts/bark SDK it imports) is ever evaluated. See wallet.worker.ts
// for why that ordering matters.
//
// Owns the real WASM Wallet instance off the main thread — see the design
// notes in bark.ts, which is the only other file that talks to this worker.
//
// Every request is processed through a single serialized queue: no two
// wallet.* calls (or a call racing a close()) are ever allowed to run
// concurrently. That's not just an efficiency nicety — concurrent calls into
// the WASM bridge crash it with "memory access out of bounds", and this
// queue is now the one app-wide place that guarantees it, instead of the
// narrower per-component guards the UI layer used before this migration.
import init, {
  OnchainWallet,
  Wallet,
  extractTxFromPsbt as rawExtractTxFromPsbt,
  generateMnemonic as rawGenerateMnemonic,
  validateMnemonic as rawValidateMnemonic,
  type Network,
} from "@secondts/bark/web";
import { CONFIG, FALLBACK_ESPLORA_ADDRESS, exitChainRedirect } from "./walletWorkerGuard";
import { IS_REGTEST, IS_SIGNET } from "../network";
import {
  EXIT_COIN_NOT_ELIGIBLE,
  EXIT_LOCK_HOLDER_ID,
  EXIT_ROUND_INPUTS_UNKNOWN,
  exitExpiryHeights,
  parseExitStartArgs,
  planExitLocks,
  planExitStart,
  type ExitLockSync,
  type ExitStartResult,
} from "../exit/exitLocks";
import {
  decryptMnemonic,
  decryptVaultBytes,
  encryptMnemonic,
  fromB64,
  vaultNeedsRehash,
  zeroBytes,
  type EncryptedVault,
} from "../vault/vaultCrypto";
import { bip39Seed, deriveBackupKeysFromSeed, type BackupKeys } from "../backup/backupCrypto";
import { deriveChatKeyFromSeed } from "../chat/chatKey";
import { deriveReceiptKeyFromSeed, receiptPublicKey } from "../names/receiptKey";
import { openReceipt, type SealedReceipt } from "../names/receiptSeal";
import { encodeNsecBytes } from "../chat/nostrBech32";
import { deriveAuthRoot, signLogin, type ExtendedKey } from "../auth/lnurlAuthKey";
import { parseLnurlAuthUrl } from "../auth/lnurlAuthRequest";
import {
  BIO_DECRYPT_FAILED,
  HARD_LIMIT_EXCEEDED,
  LNURL_AUTH_BAD_REQUEST,
  METHOD_NOT_ALLOWED,
  NO_HELD_MNEMONIC,
  PAYMENT_NOT_STARTED,
  SPEND_AUTH_FAILED,
  SPEND_AUTH_REQUIRED,
  SPEND_LIMIT_EXCEEDED,
  REFRESH_LIMIT_EXCEEDED,
  REFRESH_SUBMIT_MAX,
  REFRESH_SUBMIT_WINDOW_MS,
  UNAUTHORIZED_SPEND_CAP_SATS,
  UNAUTHORIZED_SPEND_WINDOW_MS,
  VAULT_DECRYPT_FAILED,
  WALLET_ALREADY_OPEN,
  type PrepareResult,
  type PrepareSource,
  type CallAuth,
  type SpendAuth,
  WALLET_LOCKED_MESSAGE,
  WALLET_NOT_OPEN,
} from "./walletSession";
import {
  WALLET_SEND_METHODS,
  classifyOnchainCall,
  classifyWalletCall,
  exitWithoutPassword,
  createRefreshSubmitBudget,
  createUnauthorizedSpendBudget,
  isCallTarget,
  isGiftDbName,
  isGiftMethodAllowed,
  sanitizeWalletCallArgs,
  sendAmountSats,
} from "./walletSpendPolicy";
import { SpendLimitsKeeper } from "./limitsKeeper";
import { createIdbLimitsStore, deriveLimitsKey } from "./limitsStorage";
import { RECORD_UNVERIFIED, acceptUnverified, deriveRecordSealKey, listUnverified, recordSeal } from "./recordSeal";
import type { LimitChange, LimitChangeOutcome } from "./spendLimits";
import { refreshAndRelease, submitNextRound } from "./refreshSubmit";
import { paidWithSecrets, spentCoinSecret } from "./coinSecret";
import { createLockHalt } from "./lockDrain";
import { createWorkerRole } from "./workerRole";
import { isPaymentCall } from "./workerWatchdog";
import { REFRESH_FEE_TOO_HIGH, REFRESH_FEE_TOO_HIGH_EARLY, refreshFeeCeiling } from "./refreshFeeCeiling";
import { pendingRoundInputIds } from "./roundInputs";

// A gift wallet keeps the self-signed default it had before autoRefreshStrategy was set on CONFIG.
const GIFT_CONFIG = { ...CONFIG, autoRefreshStrategy: "self-signed" as const };

const NETWORK: Network = IS_REGTEST ? "Regtest" : IS_SIGNET ? "Signet" : "Bitcoin";

const DB_NAME = "btc-wallet-mainnet";
const ONCHAIN_DB_NAME = "btc-wallet-mainnet-onchain";

// The per-target method allowlist and the send-amount classification both
// live in walletSpendPolicy.ts — a pure module with no SDK import, so it can
// be unit-tested directly (this file cannot). See its header for why the
// gate is an allowlist rather than the deny-list it used to be.

export type Request =
  | { id: number; type: "ensureWasm" }
  | { id: number; type: "generateMnemonic" }
  | { id: number; type: "validateMnemonic"; mnemonic: string }
  // A free SDK function, not a wallet method — but it lives in the same
  // WASM module, so it has to run here rather than on the main thread.
  | { id: number; type: "extractTxFromPsbt"; psbtBase64: string }
  | { id: number; type: "prepareSession"; source: PrepareSource }
  | { id: number; type: "openHeld"; useFallbackChainSource?: boolean; exitChain?: boolean; runDaemon?: boolean }
  // bark records that do not verify (recordSeal.ts): "status" lists them, "accept" signs them after the password.
  | { id: number; type: "recordSeal"; op: { kind: "status" } | { kind: "accept"; auth?: SpendAuth; only: string[] } }
  | { id: number; type: "call"; target: "wallet" | "onchain"; method: string; args: unknown[]; auth?: CallAuth }
  | { id: number; type: "close" }
  // A lock (bark.ts closeWallet): answered outside the queue once the worker may be terminated (createLockHalt).
  | { id: number; type: "lockHalt" }
  // Withdraws a queued payment that has not started yet. Handled outside the queue without touching the wallet or WASM.
  | { type: "withdrawPayment"; targetId: number }
  // Money chat (beta): posts the session's chat key into `port`. See
  // sessionChatKey below for what that does and does not protect.
  | { id: number; type: "chatKey"; port: MessagePort }
  // The chat key as an nsec, for the user to keep or take to another Nostr app. Needs the password (SpendAuth), checked
  // here as for a send; the main thread only ever gets the finished string. Answered outside the queue like chatKey.
  | { id: number; type: "chatNsec"; auth?: SpendAuth }
  // Receipts of the Lightning address, sealed to this seed's receipt key (names/receiptSeal.ts): the public key for our
  // server, and opening what it kept. Answered outside the queue like chatKey: it touches no wallet and no WASM.
  | { id: number; type: "receipts"; op: { kind: "key" } | { kind: "open"; mailboxId: string; sealed: SealedReceipt[] } }
  // LNURL-auth login: signs the challenge in `url` with this seed's key for that site.
  | { id: number; type: "lnurlAuth"; url: string }
  // The user-set spend limits (beta). Answered outside the queue like chatKey: it touches no WASM. A change that
  // loosens a limit carries a SpendAuth, checked here exactly as for a send.
  | { id: number; type: "limits"; op: { kind: "get" } | { kind: "change"; change: LimitChange; auth?: SpendAuth } }
  // --- Gift-link ephemeral wallet ------------------------------------------
  // A throwaway wallet opened from the one-time mnemonic carried in a gift
  // link, used only to pull the gift VTXO out of its mailbox and forward it
  // on. It lives in its own handle slot (giftWallet / giftOnchain) and never
  // touches currentWallet, heldMnemonic or the spend-authorization state, so
  // the real wallet's single-open invariant and password gate are unaffected.
  // Runs on the same FIFO queue, so it can never interleave a call with the
  // real wallet. Opened with runDaemon:false and its own IndexedDB names
  // (btc-wallet-gift-<id>*) so it shares nothing with btc-wallet-mainnet.
  | { id: number; type: "giftOpen"; mnemonic: string; dbName: string; onchainDbName: string }
  | { id: number; type: "giftCall"; method: string; args: unknown[] }
  | { id: number; type: "giftClose" };

// `seal`: how many sealed reads the worker has refused so far (recordSeal.ts). The page asks for the list only when it changes.
// `feeBlocked`: refreshes are stopped because the server asks more than the ceiling (refreshFeeCeiling.ts).
type Response =
  | { id: number; ok: true; result: unknown; seal?: number; feeBlocked?: boolean }
  | { id: number; ok: false; error: string; seal?: number; feeBlocked?: boolean };

// A refresh the ceiling stops is reported as such, not as whatever bark makes of it: nothing was sent, so the engine
// must neither blame the coins nor count a failure. Stopped before anything when the fee table already says so.
async function underFeeCeiling<T>(submit: () => Promise<T>): Promise<T> {
  if (refreshFeeCeiling.tableTooExpensive || refreshFeeCeiling.roundsDisabled) throw new Error(REFRESH_FEE_TOO_HIGH_EARLY);
  const refusals = refreshFeeCeiling.refusals;
  try {
    return await submit();
  } catch (e) {
    if (refreshFeeCeiling.tableTooExpensive || refreshFeeCeiling.refusals > refusals) throw new Error(REFRESH_FEE_TOO_HIGH);
    throw e;
  }
}

// After a refused refresh, by bark's daemon or by any call: reconnect so bark fetches ArkInfo again, which the latched
// refusal turns into "rounds disabled" (refreshFeeCeiling.ts). Without it bark keeps its old ArkInfo and retries on
// every block, using up a key index each time. Runs at the end of a queued request, so it stays in the FIFO queue.
let refusalsHandled = 0;
async function stopRefusedRetries(): Promise<void> {
  if (refreshFeeCeiling.refusals === refusalsHandled || currentWallet === null || refreshFeeCeiling.roundsDisabled) {
    refusalsHandled = refreshFeeCeiling.refusals;
    return;
  }
  try {
    await currentWallet.reconnectServer();
    refusalsHandled = refreshFeeCeiling.refusals;
  } catch (e) {
    // Offline or the server is down: no refresh can leave either. The next request tries again.
    console.warn("[wallet.worker] reconnect after a refused refresh failed", e);
  }
}
// Posted the moment a request leaves the queue below and actually begins,
// so the client's watchdog can tell "still waiting its turn" apart from
// "running and wedged" and time only the latter. See armWatchdog in bark.ts.
type StartedNotice = { id: number; started: true };

let wasmReady: Promise<unknown> | null = null;
function ensureWasm(): Promise<unknown> {
  // A failed download is not kept: the next call tries again.
  wasmReady ??= init().catch((e: unknown) => {
    wasmReady = null;
    throw e;
  });
  return wasmReady;
}

let currentWallet: Wallet | null = null;
let currentOnchainWallet: OnchainWallet | null = null;

// Gift-link ephemeral wallet handles — see the "giftOpen" branch of Request.
// Separate from currentWallet on purpose: a gift claim must not disturb (or
// be gated by) the real session.
let giftWallet: Wallet | null = null;
let giftOnchainWallet: OnchainWallet | null = null;

// One instance serves either the real wallet or gift wallets, never both (workerRole.ts).
const workerRole = createWorkerRole();

// The plaintext mnemonic for the session being opened, held between
// prepareSession and the openHeld that consumes it. Kept across a *failed*
// openHeld on purpose: App.tsx retries the open more than once for reasons
// that have nothing to do with the seed (the stale-DB wipe retry, the
// fallback chain source), and each retry needs it again. Cleared as soon as
// an open succeeds — from then on the seed lives only inside the WASM
// wallet, which is where it has to live anyway for every wallet.* call, and
// a second JS-side copy would just be one more thing to lose.
let heldMnemonic: string | null = null;

// Backstop for the seed above. It used to be cleared on exactly two events —
// a successful open, or close — which left one reachable gap: an open that
// *fails* for any reason other than a mnemonic mismatch (esplora
// unreachable, a timeout, IndexedDB blocked) drops the user back to the
// unlock screen without App.tsx ever closing the session, so the plaintext
// seed sat in this realm indefinitely while the app looked locked, and a
// replayed `openHeld` could consume it with no password.
//
// App.tsx now closes the session on a failed open, which is the real fix;
// this timer covers the cases that can't reach that code (a promise chain
// interrupted, the tab suspended mid-flow). Deliberately as wide as
// OPEN_TIMEOUT_MS in bark.ts, and re-armed at the start of every openHeld
// attempt, so it can never fire during an open that is legitimately still
// running — a slow first-import recovery scan takes minutes, and killing the
// seed underneath it would break the retry path (the fallback chain source)
// that exists for emergencies.
const HELD_MNEMONIC_TTL_MS = 20 * 60_000;
let heldMnemonicTimer: ReturnType<typeof setTimeout> | null = null;

function setHeldMnemonic(mnemonic: string | null): void {
  heldMnemonic = mnemonic;
  if (heldMnemonicTimer !== null) {
    clearTimeout(heldMnemonicTimer);
    heldMnemonicTimer = null;
  }
  if (mnemonic !== null) {
    heldMnemonicTimer = setTimeout(() => {
      heldMnemonic = null;
      heldMnemonicTimer = null;
      console.error("[wallet.worker] held mnemonic expired unconsumed; unlock has to start over");
    }, HELD_MNEMONIC_TTL_MS);
  }
}

// SHA-256 of the seed the currently-open wallet was opened with, and the
// same for a session prepared but not yet opened. The worker cannot trust a
// vault handed to it by the main thread (it could send one made up under a
// password it knows), so a SpendAuth is accepted only when the vault+password
// it carries decrypt to *this* seed. Producing such a pair requires the
// password or the seed. A main-thread attacker has neither until it watches
// an unlock, and then has both (see the threat-model note in
// walletSession.ts), so this stops the one that hasn't.
//
// A hash, not the seed: it answers "same seed?" without keeping a second
// copy of the secret alive for the whole session, and inverting SHA-256 over
// a BIP39 mnemonic is not a route back to it.
let sessionSeedHash: Uint8Array | null = null;
let pendingSeedHash: Uint8Array | null = null;
// Whether the password is a boundary in this session: only when the seed came from the password vault, so the main
// thread never held it. A session opened from a typed mnemonic, a biometric or a device vault is one whose seed the
// main thread can reach, where no password check could stop hostile page code anyway (recordSeal.ts says so too).
let sessionPasswordBoundary = false;
let pendingPasswordBoundary = false;

// The money chat's Nostr key (chat/chatKey.ts), derived from the seed during
// prepareSession and bound to the session the same way as the seed hash. It
// cannot move money, but whoever holds it can write as this user. It leaves
// only through the "chatKey" request, into a port the caller chooses: honest
// code (chatClient.ts) hands it the chat worker's end, so the key never sits
// in the main thread's heap. Hostile main-thread code could pass its own port
// and get the key, the same limit as the biometric unlock's key (see the
// threat-model note in walletSession.ts): this guards against passive leaks,
// not against a compromised main thread. Zeroed on close.
let sessionChatKey: Uint8Array | null = null;
let pendingChatKey: Uint8Array | null = null;

// The secret half of the receipt key (names/receiptKey.ts), kept like the chat key but never handed out: the main
// thread gets the public key and the opened receipts. It cannot move money.
let sessionReceiptKey: Uint8Array | null = null;
let pendingReceiptKey: Uint8Array | null = null;

function dropChatKeys(): void {
  sessionChatKey?.fill(0);
  pendingChatKey?.fill(0);
  sessionChatKey = null;
  pendingChatKey = null;
  sessionReceiptKey?.fill(0);
  pendingReceiptKey?.fill(0);
  sessionReceiptKey = null;
  pendingReceiptKey = null;
  dropAuthRoot(sessionAuthRoot);
  dropAuthRoot(pendingAuthRoot);
  sessionAuthRoot = null;
  pendingAuthRoot = null;
}

// LNURL-auth root (auth/lnurlAuthKey.ts, m/138'), derived in prepareSession and bound to the session like the
// chat key. Only signatures leave this realm, one per login the user confirmed; the main thread can ask for a
// login at any site while the wallet is open, the same limit as the chat key. It cannot move money.
let sessionAuthRoot: ExtendedKey | null = null;
let pendingAuthRoot: ExtendedKey | null = null;

function dropAuthRoot(root: ExtendedKey | null): void {
  root?.key.fill(0);
  root?.chain.fill(0);
}

// Rolling window of sats spent without a SpendAuth, see
// UNAUTHORIZED_SPEND_CAP_SATS and createUnauthorizedSpendBudget. In memory
// only: anywhere persistent (IndexedDB, localStorage) is writable by the main
// thread this exists to distrust. So a reload or a watchdog reset does clear
// it; reopening needs an unlock, but an unlock is routine (auto-lock), so this
// bounds the exposure per worker lifetime, not per day.
const unauthorizedBudget = createUnauthorizedSpendBudget(UNAUTHORIZED_SPEND_CAP_SATS, UNAUTHORIZED_SPEND_WINDOW_MS);
const refreshSubmitBudget = createRefreshSubmitBudget(REFRESH_SUBMIT_MAX, REFRESH_SUBMIT_WINDOW_MS);

// The user's spend limits (spendLimits.ts). Same trust level as the budget above: its storage is encrypted
// under a seed-derived key, which the main thread cannot forge but which it can delete (limitsStorage.ts), so
// these limits are a brake, not a boundary. With nothing stored the defaults apply, which are the old fixed
// rules (250 000 sats, no hard limit), so a wallet that never touches the feature behaves as before.
const limitsKeeper = new SpendLimitsKeeper();
// Derived in prepareSession (the seed is only there), promoted by a successful open like the chat key.
let pendingLimitsKey: CryptoKey | null = null;
// The key for the bark record seal (recordSeal.ts), derived in prepareSession like the limits key.
let pendingSealKey: Uint8Array | null = null;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Throws unless `auth` proves the human re-entered the password for the
// wallet that is actually open. Never builds a mnemonic string: only the
// raw bytes, hashed and immediately zeroed.
async function requireSpendAuth(auth: CallAuth | undefined): Promise<void> {
  if (!auth || "noPassword" in auth) throw new Error(SPEND_AUTH_REQUIRED);
  if (sessionSeedHash === null) throw new Error(SPEND_AUTH_FAILED);
  let bytes: Uint8Array;
  try {
    bytes = await decryptVaultBytes(auth.vault, auth.password);
  } catch {
    // Wrong password, or a vault that isn't a vault. Indistinguishable, and
    // the caller has nothing useful to do with the difference.
    throw new Error(SPEND_AUTH_FAILED);
  }
  try {
    if (!sameBytes(await sha256(bytes), sessionSeedHash)) {
      // Right password for *a* vault, but not this session's wallet — i.e.
      // exactly the substituted-vault forgery this binding exists to catch.
      throw new Error(SPEND_AUTH_FAILED);
    }
  } finally {
    zeroBytes(bytes);
  }
}

// The coins themselves stay in here: the page gets only what `read` makes of them.
const MAX_COINS_READ = 100;

async function readCoins<T>(w: Wallet, ids: unknown, read: (encodedHex: string) => T, unreadable: T): Promise<T[]> {
  if (!Array.isArray(ids) || ids.length > MAX_COINS_READ) throw new Error("Invalid coin ids");
  const out: T[] = [];
  for (const id of ids) {
    try {
      out.push(read(await w.vtxoEncoded(String(id))));
    } catch {
      out.push(unreadable);
    }
  }
  return out;
}

// Applies exitLocks.ts's plan. The lock goes in one atomic call; if that
// fails (a coin changed state between the read and the lock), coin by coin,
// so one coin can't keep the rest unlocked. unlockVtxos goes one id at a
// time too: bark-ffi rejects the whole batch when any id isn't ours.
async function syncExitLocks(w: Wallet): Promise<ExitLockSync> {
  const exits = await w.getExitVtxos();
  const vtxos = await w.vtxos();
  const plan = planExitLocks(vtxos, exits);
  const holder = { type: "action" as const, id: EXIT_LOCK_HOLDER_ID };
  const locked: string[] = [];
  if (plan.lock.length > 0) {
    try {
      await w.lockVtxos({ vtxoIds: plan.lock, holder });
      locked.push(...plan.lock);
    } catch {
      for (const id of plan.lock) {
        try {
          await w.lockVtxos({ vtxoIds: [id], holder });
          locked.push(id);
        } catch (e) {
          console.warn(`syncExitLocks: could not lock ${id}`, e);
        }
      }
    }
  }
  const unlocked: string[] = [];
  for (const id of plan.unlock) {
    try {
      await w.unlockVtxos({ vtxoIds: [id], expectedHolder: holder });
      unlocked.push(id);
    } catch (e) {
      console.warn(`syncExitLocks: could not unlock ${id}`, e);
    }
  }
  // Anything still to broadcast or claim keeps bark's chain traffic off
  // Second's esplora (walletWorkerGuard.ts, exitChainRedirect).
  exitChainRedirect.set(exits.some((e) => !FINISHED_EXIT_STATES.has(e.state.type)));
  return {
    lock: locked,
    unlock: unlocked,
    expiryHeights: exitExpiryHeights(vtxos, exits),
    chainFallbacks: exitChainRedirect.fallbacks,
  };
}

const FINISHED_EXIT_STATES: ReadonlySet<string> = new Set(["claimed", "vtxo-already-spent", "vtxo-swept", "canceled"]);

// A send, under the user's limits. Everything runs under the limits lock, so a check and its charge cannot
// interleave with another send or a limits change.
//
// Order: the password (when one is needed) first, then both budgets are only CHECKED, then both are charged,
// so a send that one budget refuses does not burn the other. Charged before the SDK call and never refunded,
// for the reason given at createUnauthorizedSpendBudget. An unreadable amount is refused while a hard limit is
// on, exactly as it already needs the password. If the limits cannot be saved the send does not go out.
function enforceSend(msg: Extract<Request, { type: "call" }>): Promise<void> {
  return limitsKeeper.exclusive(async () => {
    const now = Date.now();
    if (!limitsKeeper.isOpen) throw new Error(WALLET_NOT_OPEN);
    const noPasswordSats = limitsKeeper.limits(now).noPasswordSats;
    unauthorizedBudget.setCap(noPasswordSats);
    const verdict = classifyWalletCall(msg.method, msg.args, noPasswordSats);
    if (verdict.kind === "denied") throw new Error(METHOD_NOT_ALLOWED);
    const amount = sendAmountSats(msg.method, msg.args);
    const unauthorized = verdict.kind === "capped" && !msg.auth;
    if (!unauthorized) await requireSpendAuth(msg.auth);
    if (unauthorized && verdict.kind === "capped" && !unauthorizedBudget.canReserve(verdict.amountSats, now)) {
      throw new Error(SPEND_LIMIT_EXCEEDED);
    }
    const hard = limitsKeeper.checkHard(amount === null ? null : Math.ceil(amount), now);
    if (!hard.ok) throw new Error(`${HARD_LIMIT_EXCEEDED}:${hard.remainingSats}`);
    await limitsKeeper.charge(hard.charge, now);
    if (unauthorized && verdict.kind === "capped") unauthorizedBudget.tryReserve(verdict.amountSats, now);
  });
}

// get / change on the limits (the "limits" request).
async function runLimitsOp(op: Extract<Request, { type: "limits" }>["op"]): Promise<unknown> {
  return limitsKeeper.exclusive(async () => {
    // Inside the lock: a close() queued just before this op has already run by now, and answering "unreadable" for
    // a wallet that is merely locking would flash a warning.
    if (currentWallet === null || !limitsKeeper.isOpen) throw new Error(WALLET_NOT_OPEN);
    const now = Date.now();
    if (op.kind === "get") return limitsKeeper.status(now);
    const preview = limitsKeeper.preview(op.change, now);
    if (!preview.ok) return { ok: false, reason: preview.reason } satisfies LimitChangeOutcome;
    if (preview.needsAuth) await requireSpendAuth(op.auth);
    await limitsKeeper.commitLimits(preview.limits, now);
    // A tightened no-password amount shrinks the budget at once; the next send sets it again anyway.
    unauthorizedBudget.setCap(limitsKeeper.limits(now).noPasswordSats);
    return { ok: true, status: limitsKeeper.status(now) } satisfies LimitChangeOutcome;
  });
}

// The gate itself, applied to every `call` before the method name is even
// used to index the live WASM object. classifyWalletCall / classifyOnchainCall
// are the allowlist: a method they don't recognise is refused outright, so
// the SDK's whole ~120-method surface (offboardAll, OnchainWallet.send,
// free, …) is unreachable from a crafted message. See walletSpendPolicy.ts.
async function enforceSpendPolicy(msg: Extract<Request, { type: "call" }>): Promise<void> {
  // Only a send looks at the limits: a read or a sync must not depend on their storage being readable.
  if (msg.target === "wallet" && WALLET_SEND_METHODS.has(msg.method)) return enforceSend(msg);
  const verdict =
    msg.target === "onchain" ? classifyOnchainCall(msg.method) : classifyWalletCall(msg.method, msg.args);
  switch (verdict.kind) {
    case "denied":
      throw new Error(METHOD_NOT_ALLOWED);
    case "allow":
      // refreshVtxosDelegatedAndLock charges itself, only once its inputs
      // are locked (see its handler below).
      if (msg.target === "wallet" && msg.method === "refreshVtxosDelegated" && !refreshSubmitBudget.tryCharge(Date.now())) {
        throw new Error(REFRESH_LIMIT_EXCEEDED);
      }
      return;
    case "needs-auth":
      if (msg.target === "wallet" && exitWithoutPassword(msg.method, msg.auth, sessionPasswordBoundary)) return;
      await requireSpendAuth(msg.auth);
      return;
    case "capped":
      // Sends are handled by enforceSend above and nothing else is classified "capped": refuse rather than
      // let a future method skip the limits.
      throw new Error(METHOD_NOT_ALLOWED);
    default:
      // Unreachable today (the union above is closed) — a fail-closed guard
      // so that widening CallVerdict without a matching case here refuses the
      // call rather than silently letting it through.
      throw new Error(METHOD_NOT_ALLOWED);
  }
}

// Whether a CryptoKey survives a postMessage out of this worker. Every
// engine this app supports implements CryptoKey as a serializable object,
// but the failure mode if one doesn't is nasty and silent-looking: the
// response postMessage throws "could not be cloned" and the whole unlock
// fails, rather than just the (best-effort, non-essential) backup feature.
// Testing it in here instead means a browser that can't do it degrades to
// "no cloud backup this session" — logged, and visible as a stale
// "Poslední záloha" timestamp in Settings — while the unlock still works.
function canCloneCryptoKey(key: CryptoKey): boolean {
  if (typeof structuredClone !== "function") return false;
  try {
    structuredClone(key);
    return true;
  } catch {
    return false;
  }
}

async function resolveMnemonic(source: PrepareSource): Promise<string> {
  switch (source.kind) {
    case "mnemonic":
      return source.mnemonic;
    case "vault":
      try {
        return await decryptMnemonic(source.vault, source.password);
      } catch {
        // Wrong password or a corrupted vault — deliberately not
        // distinguished, exactly as before this moved off the main thread
        // (AES-GCM can't tell them apart, and neither could the UI).
        throw new Error(VAULT_DECRYPT_FAILED);
      }
    case "bioVault": {
      let plain: Uint8Array;
      try {
        const buf = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromB64(source.ivB64) as BufferSource },
          source.unwrapKey,
          fromB64(source.cipherB64) as BufferSource,
        );
        plain = new Uint8Array(buf);
      } catch {
        throw new Error(BIO_DECRYPT_FAILED);
      }
      try {
        return new TextDecoder().decode(plain);
      } finally {
        zeroBytes(plain);
      }
    }
  }
}

// Chains every request onto this promise so they run strictly one at a
// time, in arrival order — see the file-level comment above.
let queue: Promise<unknown> = Promise.resolve();

async function runRequest(msg: Request): Promise<unknown> {
  switch (msg.type) {
    case "ensureWasm":
      await ensureWasm();
      return undefined;
    case "generateMnemonic":
      await ensureWasm();
      return rawGenerateMnemonic();
    case "validateMnemonic":
      await ensureWasm();
      return rawValidateMnemonic(msg.mnemonic);
    case "extractTxFromPsbt":
      await ensureWasm();
      return rawExtractTxFromPsbt(msg.psbtBase64);
    case "prepareSession": {
      // No ensureWasm() here: nothing in this branch touches WASM — it is
      // pure WebCrypto (PBKDF2 + AES-GCM + HKDF). Note that does NOT make
      // it independent of the WASM load in practice: this shares the FIFO
      // queue with the ensureWasm() request App.tsx fires at mount, so on a
      // cold load it still waits behind that download. Not calling it is
      // simply about not adding a dependency this branch doesn't have.
      // No legitimate caller prepares a session while one is already open —
      // App.tsx only ever opens from a locked screen, and locking closes
      // first. An attacker doing it would be re-pointing the seed-hash
      // binding below at a seed of their own (so their own vault would
      // authorize spends) while the victim's wallet stays open underneath.
      //
      // Also refuse while a *previous* prepareSession is still held but not
      // yet consumed by openHeld — heldMnemonic/pendingSeedHash are single
      // module-level variables, so a second prepareSession landing in that
      // window would silently overwrite them with its own seed. The
      // legitimate caller's already-queued openHeld would then open THAT
      // seed instead of the one the user actually unlocked with — a
      // compromised main thread (the realm this whole worker split exists
      // to distrust) could use exactly this to swap in a wallet of its own
      // choosing between a real prepareSession and its matching openHeld.
      if (currentWallet !== null || heldMnemonic !== null) throw new Error(WALLET_ALREADY_OPEN);
      workerRole.claim("main");
      const mnemonic = await resolveMnemonic(msg.source);
      pendingPasswordBoundary = msg.source.kind === "vault";
      setHeldMnemonic(mnemonic);
      // Bound to the *pending* session, promoted to sessionSeedHash only by
      // a successful open — so a prepare that never opens can't authorize
      // spends against whatever was open before it.
      const seedBytes = new TextEncoder().encode(mnemonic);
      try {
        pendingSeedHash = await sha256(seedBytes);
      } finally {
        zeroBytes(seedBytes);
      }

      // The BIP39 seed, computed once for both derivations below (each is a
      // 2048-round PBKDF2 on its own). null if even that failed; both are
      // best-effort and must never stand between the user and their wallet.
      let seed: Uint8Array | null = null;
      try {
        seed = await bip39Seed(mnemonic);
      } catch (e) {
        console.error("[wallet.worker] BIP39 seed derivation failed", e);
      }

      try {
        pendingChatKey?.fill(0);
        pendingChatKey = seed ? await deriveChatKeyFromSeed(seed) : null;
      } catch (e) {
        pendingChatKey = null;
        console.error("[wallet.worker] chat key derivation failed", e);
      }

      try {
        pendingReceiptKey?.fill(0);
        pendingReceiptKey = seed ? await deriveReceiptKeyFromSeed(seed) : null;
      } catch (e) {
        pendingReceiptKey = null;
        console.error("[wallet.worker] receipt key derivation failed", e);
      }

      try {
        dropAuthRoot(pendingAuthRoot);
        pendingAuthRoot = seed ? deriveAuthRoot(seed) : null;
      } catch (e) {
        pendingAuthRoot = null;
        console.error("[wallet.worker] LNURL-auth key derivation failed", e);
      }

      try {
        pendingLimitsKey = seed ? await deriveLimitsKey(seed) : null;
      } catch (e) {
        // No key = no readable store = the strict fallback (password for every send), never "no limits".
        pendingLimitsKey = null;
        console.error("[wallet.worker] limits key derivation failed", e);
      }

      try {
        pendingSealKey?.fill(0);
        pendingSealKey = seed ? deriveRecordSealKey(seed) : null;
      } catch (e) {
        // No key = every sealed read throws (fail closed), never "records unchecked".
        pendingSealKey = null;
        console.error("[wallet.worker] record seal key derivation failed", e);
      }

      let backupKeys: BackupKeys | null = null;
      try {
        if (!seed) throw new Error("no seed");
        const keys = await deriveBackupKeysFromSeed(seed);
        backupKeys = canCloneCryptoKey(keys.encryptionKey) ? keys : null;
        if (backupKeys === null) {
          console.error("[wallet.worker] CryptoKey is not structured-cloneable here; cloud backup disabled this session");
        }
      } catch (e) {
        // Best-effort, exactly as it was when this ran on the main thread:
        // backups are a safety net, and failing to derive their keys must
        // never stop the user from reaching their wallet.
        console.error("[wallet.worker] backup key derivation failed", e);
      }
      // Both derivations imported their own copy; this one has no further use.
      seed?.fill(0);

      let rehashedVault: EncryptedVault | null = null;
      if (msg.source.kind === "vault" && vaultNeedsRehash(msg.source.vault)) {
        // Silent upgrade to the current PBKDF2 iteration count now that
        // both the password and the plaintext seed are in hand. Best-effort
        // — never blocks or fails the actual unlock. The caller is what
        // persists this, and also what re-tags the exit destination
        // afterwards (the new vault has a fresh salt, which invalidates the
        // old tag — see App.tsx).
        try {
          rehashedVault = await encryptMnemonic(mnemonic, msg.source.password);
        } catch (e) {
          console.error("[wallet.worker] vault rehash failed", e);
        }
      }

      const result: PrepareResult = { backupKeys, rehashedVault };
      return result;
    }
    case "openHeld": {
      if (heldMnemonic === null) throw new Error(NO_HELD_MNEMONIC);
      workerRole.claim("main");
      const mnemonic = heldMnemonic;
      // Re-arm the expiry backstop for the duration of this attempt: the
      // open below can legitimately run for minutes (a first-import
      // recovery scan), and the retry that follows a failure needs the seed
      // to still be here.
      setHeldMnemonic(mnemonic);
      await ensureWasm();
      // Defensive: this app only ever holds one wallet at a time, but if a
      // previous instance is somehow still around, free it before opening
      // a new one rather than leaking it. Ark wallet first — it borrowed
      // from the onchain one, so it must release that borrow first.
      if (currentWallet) {
        currentWallet.free();
        currentWallet = null;
      }
      if (currentOnchainWallet) {
        currentOnchainWallet.free();
        currentOnchainWallet = null;
      }
      // Opt-in only (see the "Použít záložní zdroj dat" checkbox on the
      // unlock screen in App.tsx) — swapping the chain source unprompted
      // would mean silently trusting a different third party with every
      // future balance/history query, not just the rare case this exists
      // for (second.tech's own esplora mirror being down alongside the Ark
      // server itself). serverAddress is left as-is either way: exiting
      // doesn't need it, and there is no fallback round coordinator to swap
      // it for even if there were.
      const config = msg.useFallbackChainSource ? { ...CONFIG, esploraAddress: FALLBACK_ESPLORA_ADDRESS } : CONFIG;
      // Before the SDK opens the DB: from here every sealed bark record is checked on read and signed on write. This is
      // deliberately not a request option: postMessage is untrusted, so letting the main thread turn the seal off would
      // let it reopen the held session with the original forged-checkpoint vulnerability still intact.
      recordSeal.enable(DB_NAME, pendingSealKey);
      refreshFeeCeiling.open(DB_NAME);
      // An exit the app believes is live (exitMayBeLive): off Second's esplora
      // from the very first request. syncExitLocks corrects it either way.
      exitChainRedirect.reset();
      exitChainRedirect.set(msg.exitChain === true);
      const onchain = await OnchainWallet.default({
        network: NETWORK,
        mnemonic,
        config,
        dbName: ONCHAIN_DB_NAME,
      });
      let wallet: Wallet;
      try {
        // openWithOnchain (not open!) borrows the onchain handle instead of
        // consuming it — Wallet.open's own doc comment warns that passing an
        // OnchainWallet there invalidates it for further use ("null pointer
        // passed to rust" on the next call), which would break the onchain
        // tab entirely.
        wallet = await Wallet.openWithOnchain(NETWORK, mnemonic, config, onchain, {
          indexedDbName: DB_NAME,
          createIfNotExists: true,
          // Off only when the refresh engine runs live (beta). Everything
          // else the daemon did is covered by the app: sync() every refresh()
          // cycle (mailbox, rounds, LN, boards), the 60s exit poll
          // (progressExits = progress_exits_with_cpfp, same as the daemon)
          // and the app's own onchain poll.
          ...(msg.runDaemon === false ? { runDaemon: false } : {}),
        });
      } catch (e) {
        // openWithOnchain failed after the onchain handle was already
        // created — without this, it would never get free()'d (it's not
        // assigned to currentOnchainWallet until both opens succeed below),
        // leaking a live WASM handle every time this failure path is hit.
        onchain.free();
        throw e;
      }
      currentWallet = wallet;
      currentOnchainWallet = onchain;
      // The WASM wallet owns the seed from here on, so drop this realm's
      // own JS copy — see heldMnemonic's comment for why it survives a
      // failed open but not a successful one.
      setHeldMnemonic(null);
      // This wallet is now the one spend authorization is checked against.
      sessionSeedHash = pendingSeedHash;
      pendingSeedHash = null;
      sessionPasswordBoundary = pendingPasswordBoundary;
      pendingPasswordBoundary = false;
      sessionChatKey?.fill(0);
      sessionChatKey = pendingChatKey;
      pendingChatKey = null;
      sessionReceiptKey?.fill(0);
      sessionReceiptKey = pendingReceiptKey;
      pendingReceiptKey = null;
      dropAuthRoot(sessionAuthRoot);
      sessionAuthRoot = pendingAuthRoot;
      pendingAuthRoot = null;
      // Same wallet as before keeps its budget; a different one starts at 0.
      if (sessionSeedHash) {
        unauthorizedBudget.bindToSeed(toHex(sessionSeedHash));
        refreshSubmitBudget.bindToSeed(toHex(sessionSeedHash));
        const limitsId = toHex(await sha256(new TextEncoder().encode(`spendrr-limits-id-v1:${toHex(sessionSeedHash)}`))).slice(0, 32);
        await limitsKeeper.open(pendingLimitsKey ? createIdbLimitsStore(limitsId, pendingLimitsKey) : null);
      }
      pendingLimitsKey = null;
      pendingSealKey?.fill(0);
      pendingSealKey = null;
      // The receive address, read here while nothing else is queued yet. As a separate call from
      // Dashboard it waited behind the post-unlock sync/maintenance work, so
      // the profile sheet and Přijmout said "no address yet" for a while
      // after every reload. Awaited, never raced against a timer: returning
      // while it still ran would let the next queued call into the WASM
      // instance alongside it. A brand-new wallet has no index 0 yet and
      // throws; Dashboard then falls back to its own newAddress() path.
      let address: string | null = null;
      try {
        address = await wallet.peekAddress(0);
      } catch {
        address = null;
      }
      // An exit the app believes is live (a start that was cut short counts): its coins may have lost their
      // lock when the worker died between starting them and locking them, and the daemon is already running.
      // Without the hint nothing here reads the exits; the dashboard's tracker syncs later.
      if (msg.exitChain === true) await syncExitLocks(wallet).catch((e) => console.warn("syncExitLocks on open failed", e));
      // fingerprint() is a sync WASM call — read it once here instead of
      // making the client round-trip for it on every access.
      return { fingerprint: wallet.fingerprint(), address };
    }
    case "call": {
      if (!isCallTarget(msg.target)) throw new Error(METHOD_NOT_ALLOWED);
      const target = msg.target === "onchain" ? currentOnchainWallet : currentWallet;
      if (!target) throw new Error(`${WALLET_NOT_OPEN} (${msg.target}.${msg.method})`);
      // Allowlist + spend authorization FIRST — before msg.method is used to
      // index the live WASM object at all. This is the only place in the app
      // where "may this actually spend?" is decided somewhere the main
      // thread can't simply skip past, and it is also what keeps a crafted
      // message from reaching a method the app never uses. See
      // enforceSpendPolicy / walletSpendPolicy.ts.
      await enforceSpendPolicy(msg);
      if (msg.target === "wallet") msg.args = sanitizeWalletCallArgs(msg.method, msg.args);
      if (msg.target === "wallet" && msg.method === "syncExitLocks") {
        return await syncExitLocks(currentWallet!);
      }
      if (msg.target === "wallet" && msg.method === "spentCoinSecrets") {
        return await readCoins(currentWallet!, msg.args[0], spentCoinSecret, null);
      }
      if (msg.target === "wallet" && msg.method === "receivedCoinSecrets") {
        return await readCoins(currentWallet!, msg.args[0], paidWithSecrets, []);
      }
      if (msg.target === "wallet" && msg.method === "startExitForCoins") {
        // One coin at a time: bark's start_exit_for_vtxos stops at the first
        // dust or non-standard coin and leaves the rest unstarted
        // (exit/mod.rs); startExitForEntireWallet skips those itself but
        // also takes coins that are inputs of a pending round (bark's
        // UNSPENT_STATES include Locked), which is what the caller now
        // leaves out. Locks in the same queue item, as below.
        // The worker re-plans from its own read in this same queue item and
        // starts only what that plan allows, so a coin a round or a payment
        // took since the main thread looked is left out (external audit
        // 2026-09-27, L2).
        const parsed = parseExitStartArgs(msg.args);
        if (!parsed) throw new Error("Invalid startExitForCoins arguments");
        const w = currentWallet!;
        let roundInputs: Set<string> | null;
        try {
          roundInputs = await pendingRoundInputIds(w);
        } catch (e) {
          if (!parsed.includeInRound) throw new Error(`${EXIT_ROUND_INPUTS_UNKNOWN}: ${e instanceof Error ? e.message : String(e)}`);
          roundInputs = null;
        }
        const allowed = new Set(planExitStart(await w.vtxos(), roundInputs, parsed.includeInRound).ids);
        const result: ExitStartResult = { started: [], skipped: [] };
        // Before the first exit request goes out (exitChainRedirect); only
        // once the start is really going ahead. syncExitLocks below settles
        // it from what bark actually started.
        if (parsed.ids.some((id) => allowed.has(id))) exitChainRedirect.set(true);
        for (const id of parsed.ids) {
          if (!allowed.has(id)) {
            result.skipped.push({ id, error: EXIT_COIN_NOT_ELIGIBLE });
            continue;
          }
          try {
            await currentWallet!.startExitForVtxos([id]);
            result.started.push(id);
            // Right away, not only in the sync after the loop: a worker killed between two coins would
            // otherwise leave the started ones Spendable for a payment or a refresh to take (exitLocks.ts).
            // The sync below settles whatever this misses.
            await currentWallet!
              .lockVtxos({ vtxoIds: [id], holder: { type: "action", id: EXIT_LOCK_HOLDER_ID } })
              .catch((e: unknown) => console.warn(`startExitForCoins: could not lock ${id}`, e));
          } catch (e) {
            result.skipped.push({ id, error: e instanceof Error ? e.message : String(e) });
          }
        }
        await syncExitLocks(currentWallet!).catch((e) => console.warn("syncExitLocks failed", e));
        return result;
      }
      if (msg.target === "wallet" && msg.method === "startExitForEntireWallet") exitChainRedirect.set(true);
      if (msg.target === "wallet" && (msg.method === "startExitForEntireWallet" || msg.method === "cancelExit")) {
        // Lock the newly exiting coins (or release a canceled one) in the
        // same queue item, so no payment or refresh queued behind this call
        // can take a coin between the two. See exitLocks.ts for why.
        const result = await (currentWallet as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[msg.method](
          ...msg.args,
        );
        await syncExitLocks(currentWallet!).catch((e) => console.warn("syncExitLocks failed", e));
        return result;
      }
      if (msg.target === "wallet" && msg.method === "refreshVtxosDelegatedAndLock") {
        // Lock as a probe, unlock, submit, in this one queue item (refreshSubmit.ts).
        const [ids, holderId] = msg.args as [string[], string];
        return underFeeCeiling(() =>
          refreshAndRelease(currentWallet!, ids, holderId, () => refreshSubmitBudget.tryCharge(Date.now())),
        );
      }
      // The manual refresh in Settings: the same exact-coins submit as the engine's (refreshSubmit.ts).
      if (msg.target === "wallet" && msg.method === "refreshVtxosDelegated") {
        return underFeeCeiling(() => submitNextRound(currentWallet!, msg.args[0] as string[]));
      }
      const fn = (target as unknown as Record<string, unknown>)[msg.method];
      if (typeof fn !== "function") throw new Error(`Unknown wallet method: ${msg.method}`);
      return await (fn as (...a: unknown[]) => unknown).apply(target, msg.args);
    }
    case "recordSeal": {
      if (currentWallet === null) throw new Error(WALLET_NOT_OPEN);
      if (msg.op.kind === "status") {
        return { enabled: recordSeal.isEnabled(), unverified: await listUnverified(), needsPassword: sessionPasswordBoundary };
      }
      // The password where it is a boundary: this is the step that makes whatever sits in the DB the user's own. Where the
      // main thread can reach the seed anyway the user's confirmation is all there is to ask for.
      if (!Array.isArray(msg.op.only) || !msg.op.only.every((r) => typeof r === "string")) throw new Error("bad record list");
      if (sessionPasswordBoundary) await requireSpendAuth(msg.op.auth);
      return { accepted: await acceptUnverified(msg.op.only) };
    }
    case "giftOpen": {
      if (!isGiftDbName(msg.dbName) || !isGiftDbName(msg.onchainDbName)) throw new Error("Invalid gift database name.");
      workerRole.claim("gift");
      await ensureWasm();
      // A previous claim that didn't tear down cleanly — free it rather than
      // leak the WASM handle. Ark wallet first: it borrows the onchain one.
      if (giftWallet) {
        giftWallet.free();
        giftWallet = null;
      }
      if (giftOnchainWallet) {
        giftOnchainWallet.free();
        giftOnchainWallet = null;
      }
      refreshFeeCeiling.open(msg.dbName);
      const onchain = await OnchainWallet.default({
        network: NETWORK,
        mnemonic: msg.mnemonic,
        config: GIFT_CONFIG,
        dbName: msg.onchainDbName,
      });
      let wallet: Wallet;
      try {
        wallet = await Wallet.openWithOnchain(NETWORK, msg.mnemonic, GIFT_CONFIG, onchain, {
          indexedDbName: msg.dbName,
          createIfNotExists: true,
          // No background daemon for a wallet that lives for one claim and is
          // then thrown away — the claim drives sync()/maintenance() itself.
          runDaemon: false,
        });
      } catch (e) {
        onchain.free();
        throw e;
      }
      giftWallet = wallet;
      giftOnchainWallet = onchain;
      return { fingerprint: wallet.fingerprint() };
    }
    case "giftCall": {
      if (!giftWallet) throw new Error("Gift wallet not open");
      // No SpendAuth to check — the ephemeral wallet holds nothing but the
      // single gift VTXO in transit, has no password, and its only job is to
      // forward that VTXO on. But it is still a live WASM Wallet, so the same
      // allowlist reasoning applies: a crafted giftCall could otherwise reach
      // offboardAll()/free()/etc. on it. GIFT_METHODS is the six methods the
      // claim/reclaim flow actually uses (see bark.ts).
      if (!isGiftMethodAllowed(msg.method)) throw new Error(METHOD_NOT_ALLOWED);
      const fn = (giftWallet as unknown as Record<string, unknown>)[msg.method];
      if (typeof fn !== "function") throw new Error(`Unknown gift wallet method: ${msg.method}`);
      // Never the "wallet" target, so ARBITRARY_DOMAIN_METHODS / the network
      // allowlist exception counter don't apply either (a gift claim only
      // ever talks to the same Ark + esplora hosts the allowlist already
      // permits).
      return await (fn as (...a: unknown[]) => unknown).apply(giftWallet, msg.args);
    }
    case "giftClose": {
      if (giftWallet) {
        giftWallet.free();
        giftWallet = null;
      }
      if (giftOnchainWallet) {
        giftOnchainWallet.free();
        giftOnchainWallet = null;
      }
      return undefined;
    }
    case "chatKey":
      return sendChatKey(msg.port);
    case "lnurlAuth":
      return lnurlLoginSignature(msg.url);
    case "close": {
      // Covers the case where prepareSession succeeded but the open that
      // would have consumed it never did (a failed open, then a lock or a
      // navigation away) — otherwise the seed would sit in this realm until
      // the worker itself went away.
      setHeldMnemonic(null);
      exitChainRedirect.reset();
      // Spend authorization is per open wallet — a closed session must not
      // leave a binding behind that a later call could authorize against.
      sessionSeedHash = null;
      pendingSeedHash = null;
      sessionPasswordBoundary = false;
      pendingPasswordBoundary = false;
      pendingLimitsKey = null;
      pendingSealKey?.fill(0);
      pendingSealKey = null;
      try {
        await limitsKeeper.close();
        dropChatKeys();
        // Same order as above: release the borrower before the lender.
        if (currentWallet) {
          currentWallet.free();
          currentWallet = null;
        }
        if (currentOnchainWallet) {
          currentOnchainWallet.free();
          currentOnchainWallet = null;
        }
      } finally {
        // Last: until the wallet (and with it the SDK daemon) is gone, a read of a forged pending action must still fail.
        recordSeal.disable();
      }
      return undefined;
    }
  }
}

// Exported rather than assigned straight to self.onmessage: wallet.worker.ts
// (the bootstrap) needs to buffer any messages that arrive before this
// module has finished loading via dynamic import, then replay them through
// this same handler in order — see wallet.worker.ts for why that race is
// real.
// A copy, transferred: the port's other end is the chat worker.
function sendChatKey(port: MessagePort): true {
  if (currentWallet === null || sessionChatKey === null) throw new Error(WALLET_NOT_OPEN);
  const copy = sessionChatKey.slice();
  port.postMessage(copy, [copy.buffer]);
  port.close();
  return true;
}

// The nsec of the open session's chat key. It cannot move money, but whoever has it writes as this user and reads
// this user's messages, so it is never handed out without the password, and the bytes stay here (only the string leaves).
async function exportChatNsec(auth: SpendAuth | undefined): Promise<string> {
  if (currentWallet === null || sessionChatKey === null) throw new Error(WALLET_NOT_OPEN);
  await requireSpendAuth(auth);
  // The session may have closed while the password was being checked.
  if (currentWallet === null || sessionChatKey === null) throw new Error(WALLET_NOT_OPEN);
  const nsec = encodeNsecBytes(sessionChatKey);
  if (nsec === null) throw new Error("bad chat key");
  return nsec;
}

// The most a page of receipts holds (worker/lnLedger.ts), with room to spare.
const MAX_SEALED_RECEIPTS = 500;

// Each receipt's two parts as they were sealed (unchecked JSON), null for one that does not open.
async function runReceiptsOp(op: Extract<Request, { type: "receipts" }>["op"]): Promise<string | { note: unknown; paid: unknown }[]> {
  if (currentWallet === null || sessionReceiptKey === null) throw new Error(WALLET_NOT_OPEN);
  if (op.kind === "key") return receiptPublicKey(sessionReceiptKey);
  // A copy: the session's own is zeroed when the wallet closes, maybe while this is still at work.
  const secret = sessionReceiptKey.slice();
  try {
    const out: { note: unknown; paid: unknown }[] = [];
    for (const { note, paid } of op.sealed.slice(0, MAX_SEALED_RECEIPTS)) {
      out.push({
        note: await openReceipt(secret, op.mailboxId, "note", note),
        paid: paid === undefined ? null : await openReceipt(secret, op.mailboxId, "paid", paid),
      });
    }
    return out;
  } finally {
    secret.fill(0);
  }
}

// LUD-04: the worker parses the URL itself (the main thread's reading is not trusted) and signs k1 with the key
// for that domain. The call to the site is the lnurl worker's: this realm never talks to it.
async function lnurlLoginSignature(url: unknown): Promise<{ sig: string; key: string }> {
  if (currentWallet === null || sessionAuthRoot === null) throw new Error(WALLET_NOT_OPEN);
  const req = typeof url === "string" ? parseLnurlAuthUrl(url) : null;
  if (req === null) throw new Error(LNURL_AUTH_BAD_REQUEST);
  return signLogin(sessionAuthRoot, req.domain, req.k1);
}

// A lock terminates this worker (bark.ts closeWallet). Decided here, where "running" is known exactly: once halted,
// no queued call starts, and lockHalt is answered only after every must-finish call has finished and posted its
// response.
const lockHalt = createLockHalt();

// Posts a response without throwing so an unclonable payload or dead port can
// never stall lockHalt or poison the FIFO queue.
function postResponse(response: Response): void {
  try {
    self.postMessage(response);
  } catch (err) {
    if (response.ok) {
      try {
        self.postMessage({
          id: response.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(response.seal !== undefined ? { seal: response.seal } : {}),
          ...(response.feeBlocked !== undefined ? { feeBlocked: response.feeBlocked } : {}),
        } satisfies Response);
      } catch {
        // Best-effort; lockHalt still releases once track() finishes.
      }
    }
  }
}

// Runs `fn` and posts its success or error response INSIDE lockHalt.track(), so
// the response is always posted BEFORE lockHalt can release and let the main
// thread terminate the worker.
function trackAndReply(
  msg: Exclude<Request, { type: "withdrawPayment" }>,
  fn: () => Promise<unknown>,
  withSealAndFee = false,
): Promise<void> {
  return lockHalt.track(msg, async () => {
    const sealMark = withSealAndFee ? recordSeal.violationCount() : 0;
    try {
      const result = await fn();
      const response: Response = withSealAndFee
        ? { id: msg.id, ok: true, result, seal: recordSeal.violationCount(), feeBlocked: refreshFeeCeiling.blocked }
        : { id: msg.id, ok: true, result };
      postResponse(response);
    } catch (err) {
      // A record that failed its MAC during this request: bark reports it as a generic storage error.
      const sealed = withSealAndFee ? recordSeal.violationCount() > sealMark : false;
      const response: Response = withSealAndFee
        ? {
            id: msg.id,
            ok: false,
            error: sealed ? RECORD_UNVERIFIED : err instanceof Error ? err.message : String(err),
            seal: recordSeal.violationCount(),
            feeBlocked: refreshFeeCeiling.blocked,
          }
        : { id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) };
      postResponse(response);
    }
  });
}

// Payments still waiting in the FIFO queue. Removed as soon as they start or
// are withdrawn so a withdraw message can only cancel a payment that never ran.
const queuedPayments = new Map<number, { withdrawn: boolean }>();

export function handleMessage(msg: Request) {
  if (msg.type === "withdrawPayment") {
    if (lockHalt.halted || typeof msg.targetId !== "number") return;
    const entry = queuedPayments.get(msg.targetId);
    if (!entry) return;
    queuedPayments.delete(msg.targetId);
    entry.withdrawn = true;
    self.postMessage({ id: msg.targetId, ok: false, error: PAYMENT_NOT_STARTED } satisfies Response);
    return;
  }
  if (msg.type === "lockHalt") {
    self.postMessage({ id: msg.id, started: true } satisfies StartedNotice);
    lockHalt.halt(() => self.postMessage({ id: msg.id, ok: true, result: undefined } satisfies Response));
    return;
  }
  // Nothing new starts once halted: the page has locked and is about to terminate this worker.
  if (lockHalt.halted) {
    self.postMessage({ id: msg.id, ok: false, error: WALLET_LOCKED_MESSAGE } satisfies Response);
    return;
  }
  // The chat key is answered at once, not behind the queue: it touches no
  // wallet and no WASM, only the session's key (set and dropped by queued
  // open/close), and right after an unlock the queue can be busy syncing for
  // seconds while Zprávy waits to show its conversations. Same started/result
  // replies as a queued request, so the client's watchdog sees no difference.
  if (msg.type === "chatKey") {
    self.postMessage({ id: msg.id, started: true } satisfies StartedNotice);
    try {
      self.postMessage({ id: msg.id, ok: true, result: sendChatKey(msg.port) } satisfies Response);
    } catch (err) {
      self.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies Response);
    }
    return;
  }
  if (msg.type === "chatNsec") {
    self.postMessage({ id: msg.id, started: true } satisfies StartedNotice);
    void trackAndReply(msg, () => exportChatNsec(msg.auth));
    return;
  }
  if (msg.type === "receipts") {
    self.postMessage({ id: msg.id, started: true } satisfies StartedNotice);
    void trackAndReply(msg, () => runReceiptsOp(msg.op));
    return;
  }
  if (msg.type === "limits") {
    self.postMessage({ id: msg.id, started: true } satisfies StartedNotice);
    void trackAndReply(msg, () => runLimitsOp(msg.op));
    return;
  }
  const queuedPayment = isPaymentCall(msg) ? { withdrawn: false } : null;
  if (queuedPayment) queuedPayments.set(msg.id, queuedPayment);
  queue = queue.then(async () => {
    if (queuedPayment) {
      if (queuedPayment.withdrawn) return;
      if (queuedPayments.get(msg.id) === queuedPayment) queuedPayments.delete(msg.id);
    }
    if (lockHalt.halted) {
      self.postMessage({ id: msg.id, ok: false, error: WALLET_LOCKED_MESSAGE } satisfies Response);
      return;
    }
    // Before any await inside runRequest: this is the transition from
    // "queued" to "running", and the client rearms its watchdog on it.
    const started: StartedNotice = { id: msg.id, started: true };
    self.postMessage(started);
    await trackAndReply(msg, () => runRequest(msg).finally(stopRefusedRetries), true);
  });
}
