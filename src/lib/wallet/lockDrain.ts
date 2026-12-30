// Decides when a lock may terminate the wallet worker. Terminating drops everything queued behind a slow sync, which
// is what keeps the next unlock from waiting on it. A queued request has done nothing and is always dropped; only a
// running one can be cut halfway, so the worker waits for a running request that is not safe to kill (createLockHalt).
//
// Not the spend policy's read sets: those mean "no money leaves to a third party", and several of their methods still
// write state that a kill mid-call can leave half done. maintenance can submit a round participation and die
// before storing its round state (an orphan the wallet cannot claim), progressExits signs and broadcasts CPFPs,
// syncExitLocks changes locks, newAddress stores a key index.
//
// Pure, no imports of the SDK: tests/lockDrain.test.ts runs it directly.

// Request types that carry no funds-moving work. An unknown type is NOT here, so a new kind of request falls back to
// the slow, safe path until someone classifies it.
const CUTTABLE_TYPES: ReadonlySet<string> = new Set(["ensureWasm", "chatKey", "receipts", "close", "prepareSession", "openHeld"]);

// Calls a kill can cut at any point. Pure reads and estimates, plus sync: bark's mailbox processing stores a message's
// result before advancing its checkpoint, and a stored send is resumed by the next sync. sync also submits the
// scheduled refreshes (bark 0.9.1+): one cut before its round state is stored is submitted again by the next sync,
// and the server drops the older participation over the same coins.
export const CUTTABLE_WALLET_METHODS: ReadonlySet<string> = new Set([
  "sync",
  "balance",
  "history",
  "allVtxos",
  "vtxos",
  "peekAddress",
  "validateArkoorAddress",
  "estimateArkoorPaymentFee",
  "estimateSendOnchainFee",
  "estimateLightningSendFee",
  "estimateBoardFee",
  "estimateRefreshFee",
  "estimateEmergencyExitFee",
  "pendingRoundStates",
  "pendingRoundInputVtxos",
  "nextRoundStartTime",
  "arkInfo",
  "getExitVtxos",
  "listClaimableExits",
  "hasPendingExits",
  "pendingExitsTotalSats",
  "mailboxIdentifier",
  "mailboxAuthorization",
  "getFirstExpiringVtxoBlockheight",
  "spentCoinSecrets",
  "receivedCoinSecrets",
]);

// The onchain wallet's reads; a cut sync or scan just runs again (the scan's done flag is only set on success).
export const CUTTABLE_ONCHAIN_METHODS: ReadonlySet<string> = new Set([
  "balance",
  "sync",
  "initialScan",
  "transactions",
  "tipHeight",
  "utxos",
  "feeRates",
]);

export function mustFinishBeforeLock(payload: { type?: unknown; target?: unknown; method?: unknown }): boolean {
  if (typeof payload.type === "string" && CUTTABLE_TYPES.has(payload.type)) return false;
  if (payload.type !== "call" || typeof payload.method !== "string") return true;
  if (payload.target === "wallet") return !CUTTABLE_WALLET_METHODS.has(payload.method);
  if (payload.target === "onchain") return !CUTTABLE_ONCHAIN_METHODS.has(payload.method);
  return true;
}

type LockPayload = { type?: unknown; target?: unknown; method?: unknown };

// The worker side of a lock. Once halted, nothing queued may start (the caller checks `halted`), and each halt
// callback fires only after every running must-finish request has finished and posted its response: a request that
// never started has done nothing.
export interface LockHalt {
  readonly halted: boolean;
  halt(onSafeToTerminate: () => void): void;
  // Wraps a request from the moment it starts running until its response has been posted.
  track<T>(payload: LockPayload, run: () => Promise<T>): Promise<T>;
}

export function createLockHalt(): LockHalt {
  let halted = false;
  const running = new Set<LockPayload>();
  let waiters: (() => void)[] = [];
  const release = (): void => {
    if (!halted) return;
    for (const r of running) if (mustFinishBeforeLock(r)) return;
    const ready = waiters;
    waiters = [];
    for (const w of ready) w();
  };
  return {
    get halted() {
      return halted;
    },
    halt(onSafeToTerminate) {
      halted = true;
      waiters.push(onSafeToTerminate);
      release();
    },
    track<T>(payload: LockPayload, run: () => Promise<T>) {
      // A fresh object per call, so the same payload running twice is counted twice.
      const entry = { ...payload };
      running.add(entry);
      let promise: Promise<T>;
      try {
        promise = run();
      } catch (err) {
        running.delete(entry);
        release();
        return Promise.reject(err);
      }
      return promise.finally(() => {
        running.delete(entry);
        release();
      });
    },
  };
}
