// Pure functions and storage helpers used by useExitTracker (no React rendering
// or React mocks). Covers gaps not already exercised by exitModel.test.ts,
// exitUiTruth.test.ts, exitProgressGuard.test.ts, and exitFunding.test.ts.
import { beforeEach, describe, expect, it } from "vitest";
import type { ExitVtxo } from "@secondts/bark";
import {
  clearAllExitState,
  clearExitCompletion,
  dismissExitCompletion,
  exitMayBeLive,
  getExitClaims,
  getExitCompletion,
  getExitDestinationAddress,
  getExitDestinationTag,
  isLiveExitState,
  recordExitCompletions,
  removeExitClaim,
  setExitClaims,
  setExitDestinationAddress,
  setExitDestinationTag,
  setExitLiveHint,
  upsertExitClaim,
} from "../src/lib/exit/emergencyExit";
import {
  buildExitOverview,
  exitExpiryHeight,
  feesStalled,
  pendingCoversFees,
  pruneClaimRecords,
  viewCoin,
  type ExitClaimRecord,
} from "../src/lib/exit/exitModel";
import {
  INITIAL_GUARD,
  clearProgressGuard,
  guardOnStart,
  loadProgressGuard,
  recordProgressKilled,
  saveProgressGuard,
  takeProgressKilledAt,
} from "../src/lib/exit/exitProgressGuard";

const block = (height: number) => ({ height, hash: `h${height}` });

const exitVtxo = (id: string, state: ExitVtxo["state"], amountSats = 10_000): ExitVtxo => ({
  vtxoId: id,
  amountSats,
  state,
  isClaimable: state.type === "claimable",
});

const processingTx = (txid: string, statusType: string) => {
  const status =
    statusType === "confirmed"
      ? { type: "confirmed", childTxid: `c-${txid}`, block: block(90), origin: { type: "mempool" } }
      : statusType === "awaiting-confirmation"
        ? { type: "awaiting-confirmation", childTxid: `c-${txid}`, origin: { type: "mempool" } }
        : statusType === "awaiting-input-confirmation"
          ? { type: "awaiting-input-confirmation", txids: [] }
          : { type: statusType };
  return { txid, status } as never;
};

describe("useExitTracker storage and pure helpers", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("migrates legacy claim records once, drops legacy keys, and recovers from corrupt JSON", () => {
    setExitDestinationAddress("bc1qlegacy");
    localStorage.setItem(
      "btc-wallet-exit-broadcast-record",
      JSON.stringify({ txid: "oldtx", broadcastAt: 100, vtxoIds: ["a", 42] }),
    );
    localStorage.setItem(
      "btc-wallet-exit-broadcast-attempt",
      JSON.stringify({ attemptedAt: 200, address: "bc1qattempt", vtxoIds: ["b"] }),
    );
    localStorage.setItem("btc-wallet-exit-cpfp-baseline", "stale");

    const migrated = getExitClaims();
    expect(migrated).toEqual([
      { vtxoIds: ["a"], address: "bc1qlegacy", amountSats: 0, feeSats: null, txid: "oldtx", attemptedAt: 100, sentAt: 100 },
      { vtxoIds: ["b"], address: "bc1qattempt", amountSats: 0, feeSats: null, txid: null, attemptedAt: 200, sentAt: null },
    ]);
    expect(localStorage.getItem("btc-wallet-exit-broadcast-record")).toBeNull();
    expect(localStorage.getItem("btc-wallet-exit-broadcast-attempt")).toBeNull();
    expect(localStorage.getItem("btc-wallet-exit-cpfp-baseline")).toBeNull();

    // Upsert replaces by attemptedAt; remove deletes and clears key when empty.
    upsertExitClaim({ ...migrated[1], txid: "tx2", sentAt: 250 });
    expect(getExitClaims().find((c) => c.attemptedAt === 200)?.txid).toBe("tx2");
    removeExitClaim(100);
    removeExitClaim(200);
    expect(localStorage.getItem("btc-wallet-exit-claims")).toBeNull();

    // Corrupt JSON and malformed entries are dropped rather than throwing.
    localStorage.setItem("btc-wallet-exit-claims", "{broken");
    expect(getExitClaims()).toEqual([]);
    localStorage.setItem("btc-wallet-exit-claims", JSON.stringify([{ bad: true }, migrated[0]]));
    expect(getExitClaims()).toEqual([migrated[0]]);
  });

  it("merges multi-coin completions, re-opens after dismissal on a later claim, and requires pre-prune claims", () => {
    const r1: ExitClaimRecord = {
      vtxoIds: ["a", "b"],
      address: "bc1qdest",
      amountSats: 50_000,
      feeSats: 1_000,
      txid: null,
      attemptedAt: 10,
      sentAt: 11,
    };
    const r2: ExitClaimRecord = {
      vtxoIds: ["c"],
      address: "bc1qdest",
      amountSats: 20_000,
      feeSats: 500,
      txid: "tx-c",
      attemptedAt: 20,
      sentAt: 21,
    };
    setExitClaims([r1, r2]);

    // Mirrors useExitTracker.read(): pruning drops r1 once its coins are claimed,
    // so recordExitCompletions must receive allClaims from before pruning.
    const exits = [
      exitVtxo("a", { type: "claimed", tipHeight: 100, txid: "tx-ab", block: block(99) }, 25_000),
      exitVtxo("b", { type: "claim-in-progress", tipHeight: 100, claimableSince: block(90), claimTxid: "tx-ab" }, 25_000),
      exitVtxo("c", { type: "claimable", tipHeight: 100, claimableSince: block(90), lastScannedBlock: undefined }, 20_000),
    ];
    const allClaims = getExitClaims();
    const pruned = pruneClaimRecords(allClaims, exits, 30);
    const view1 = buildExitOverview(exits, ["c"], pruned, 30);
    const first = recordExitCompletions(
      view1.coins.filter((c) => c.phase === "claimed"),
      allClaims,
      30,
    );
    expect(first?.claims["10"]).toEqual({
      txid: "tx-ab",
      address: "bc1qdest",
      vtxoIds: ["a"],
      arrivedSats: 49_000,
      feeSats: 1_000,
    });

    dismissExitCompletion();
    expect(getExitCompletion()?.dismissed).toBe(true);

    // Coin b confirms under the same claim, then coin c confirms under r2:
    // both merge cleanly and un-dismiss the completion banner.
    const exitsDone = [
      exits[0],
      exitVtxo("b", { type: "claimed", tipHeight: 101, txid: "tx-ab", block: block(100) }, 25_000),
      exitVtxo("c", { type: "claimed", tipHeight: 101, txid: "tx-c", block: block(100) }, 20_000),
    ];
    const prunedDone = pruneClaimRecords(allClaims, exitsDone, 40);
    expect(prunedDone).toEqual([]);
    const viewDone = buildExitOverview(exitsDone, [], prunedDone, 40);
    // With prunedDone (empty), nothing would be recorded; with allClaims, both finish.
    expect(recordExitCompletions(viewDone.coins, prunedDone, 40)).toBeNull();
    const second = recordExitCompletions(viewDone.coins, allClaims, 40);
    expect(second?.dismissed).toBe(false);
    expect(second?.claims["10"].vtxoIds).toEqual(["a", "b"]);
    expect(second?.claims["20"].arrivedSats).toBe(19_500);

    clearExitCompletion();
    expect(getExitCompletion()).toBeNull();
  });

  it("tracks the live-exit hint with address fallback and clears all exit state on reset", () => {
    expect(exitMayBeLive()).toBe(false);
    // Before LIVE_HINT_KEY is ever written, a stored destination errs toward live.
    setExitDestinationAddress("bc1qdest");
    setExitDestinationTag("tag");
    expect(exitMayBeLive()).toBe(true);

    setExitLiveHint(false);
    expect(exitMayBeLive()).toBe(false);
    setExitLiveHint(true);
    expect(exitMayBeLive()).toBe(true);

    for (const s of ["start", "processing", "awaiting-delta", "claimable", "claim-in-progress"]) {
      expect(isLiveExitState(s), s).toBe(true);
    }
    for (const s of ["claimed", "vtxo-already-spent", "vtxo-swept", "canceled"]) {
      expect(isLiveExitState(s), s).toBe(false);
    }

    saveProgressGuard(guardOnStart(INITIAL_GUARD, 1_000));
    recordProgressKilled(2_000);
    clearAllExitState();
    expect(getExitDestinationAddress()).toBeNull();
    expect(getExitDestinationTag()).toBeNull();
    expect(getExitClaims()).toEqual([]);
    expect(getExitCompletion()).toBeNull();
    expect(exitMayBeLive()).toBe(false);
    expect(loadProgressGuard()).toEqual(INITIAL_GUARD);
    expect(takeProgressKilledAt()).toBeNull();
  });

  it("persists progress guard state and consumes a worker-kill timestamp only once", () => {
    expect(loadProgressGuard()).toEqual(INITIAL_GUARD);

    const active = { startedAt: 1_000, failures: 2, notBefore: 900_000 };
    saveProgressGuard(active);
    expect(loadProgressGuard()).toEqual(active);

    // Resetting back to INITIAL_GUARD removes the storage key.
    saveProgressGuard(INITIAL_GUARD);
    expect(localStorage.getItem("btc-wallet-exit-progress-guard")).toBeNull();

    // Corrupt storage falls back to INITIAL_GUARD.
    localStorage.setItem("btc-wallet-exit-progress-guard", "not-json");
    expect(loadProgressGuard()).toEqual(INITIAL_GUARD);

    // Kill timestamp is one-shot.
    recordProgressKilled(5_555);
    expect(takeProgressKilledAt()).toBe(5_555);
    expect(takeProgressKilledAt()).toBeNull();

    recordProgressKilled(7_777);
    clearProgressGuard();
    expect(takeProgressKilledAt()).toBeNull();
  });

  it("evaluates claimable fallback, wait reasons, cancelability, stage priority, fee coverage, and expiry height", () => {
    // A claimable-state coin excluded by listClaimableExits stays in timelock (blocksLeft: 0).
    const claimableExit = exitVtxo("a", {
      type: "claimable",
      tipHeight: 100,
      claimableSince: block(95),
      lastScannedBlock: undefined,
    });
    expect(viewCoin(claimableExit, new Set(), [], 0)).toMatchObject({ phase: "timelock", blocksLeft: 0, cancelable: false });

    // Unknown future state stays visible as "preparing".
    const futureExit = exitVtxo("u", { type: "some-future-state", tipHeight: 100 } as unknown as ExitVtxo["state"]);
    expect(viewCoin(futureExit, null, [], 0).phase).toBe("preparing");

    // Wait reasons and cancelability across processing transaction states.
    const verify = viewCoin(exitVtxo("v", { type: "processing", tipHeight: 100, transactions: [processingTx("t1", "verify-inputs")] }), null, [], 0);
    expect(verify).toMatchObject({ waitingFor: "verify", cancelable: true, currentTxid: null });

    const prev = viewCoin(
      exitVtxo("p", { type: "processing", tipHeight: 100, transactions: [processingTx("t1", "awaiting-input-confirmation")] }),
      null,
      [],
      0,
    );
    expect(prev).toMatchObject({ waitingFor: "previous-step", cancelable: true });

    const emptyProc = viewCoin(exitVtxo("e", { type: "processing", tipHeight: 100, transactions: [] }), null, [], 0);
    expect(emptyProc).toMatchObject({ phase: "broadcasting", cancelable: true, waitingFor: null });

    const confirmedLast = viewCoin(
      exitVtxo("cf", { type: "processing", tipHeight: 100, transactions: [processingTx("t1", "confirmed")] }),
      null,
      [],
      0,
    );
    expect(confirmedLast).toMatchObject({ waitingFor: "confirmation", cancelable: false, currentTxid: "t1" });

    // Stage precedence: ready > broadcasting > preparing > timelock > claiming > done.
    const startCoin = exitVtxo("s", { type: "start", tipHeight: 100 });
    const procCoin = exitVtxo("b", { type: "processing", tipHeight: 100, transactions: [processingTx("t1", "verify-inputs")] });
    const lockCoin = exitVtxo("l", { type: "awaiting-delta", tipHeight: 100, confirmedBlock: block(99), claimableHeight: 120 });
    const claimingCoin = exitVtxo("m", { type: "claim-in-progress", tipHeight: 100, claimableSince: block(95), claimTxid: "cm" });

    expect(buildExitOverview([procCoin, startCoin, lockCoin], [], [], 0).stage).toBe("broadcasting");
    expect(buildExitOverview([startCoin, lockCoin, claimingCoin], [], [], 0).stage).toBe("preparing");
    expect(buildExitOverview([lockCoin, claimingCoin], [], [], 0).stage).toBe("timelock");

    // pendingCoversFees and feesStalled edge cases.
    expect(pendingCoversFees(null, { confirmedSats: 0, pendingSats: 5_000 })).toBe(false);
    expect(pendingCoversFees(1_000, null)).toBe(false);
    expect(pendingCoversFees(1_000, { confirmedSats: 2_000, pendingSats: 0 })).toBe(false);
    expect(pendingCoversFees(1_000, { confirmedSats: 400, pendingSats: 600 })).toBe(true);
    expect(
      feesStalled({
        broadcasting: true,
        fundable: false,
        feeStalled: true,
        neededSats: 1_000,
        onchain: { confirmedSats: 0, pendingSats: 1_500 },
        coveredSinceTip: null,
        tip: 100,
      }),
    ).toBe(false);

    // exitExpiryHeight adds tipHeight + firstExpiryInBlocks, or null without expiry data.
    const withExpiry = buildExitOverview([startCoin], [], [], 0, new Map([["s", 250]]));
    expect(exitExpiryHeight(withExpiry)).toBe(250);
    expect(exitExpiryHeight(buildExitOverview([startCoin], [], [], 0))).toBeNull();
  });
});
