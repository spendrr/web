import { describe, expect, it } from "vitest";
import { isScheduledRound, pendingRoundInputIds, type RoundInputsSource } from "../src/lib/wallet/roundInputs";
import { blocksDelegatedSchedule } from "../src/lib/maintenance/delegatedMaintenance";

function source(opts: {
  rounds: string[];
  issued: string[];
  movements: { subsystemName: string; status: string; inputVtxoIds: string[] }[];
}) {
  let historyReads = 0;
  const w: RoundInputsSource = {
    pendingRoundStates: async () => opts.rounds.map((state) => ({ state })),
    pendingRoundInputVtxos: async () => opts.issued.map((id) => ({ id })),
    history: async () => {
      historyReads++;
      return opts.movements;
    },
  };
  return { w, historyReads: () => historyReads };
}

describe("pendingRoundInputIds", () => {
  it("adds a waiting participation's inputs (only its round movement shows them)", async () => {
    const s = source({
      rounds: ["delegated-pending", "delegated-pending"],
      issued: ["a"],
      movements: [
        { subsystemName: "bark.round", status: "pending", inputVtxoIds: ["b", "c"] },
        { subsystemName: "bark.round", status: "successful", inputVtxoIds: ["old"] },
        { subsystemName: "bark.arkoor", status: "pending", inputVtxoIds: ["pay"] },
      ],
    });
    expect([...(await pendingRoundInputIds(s.w))].sort()).toEqual(["a", "b", "c"]);
  });

  it("doesn't read the history with no participation waiting (a stale pending movement holds nothing)", async () => {
    const s = source({
      rounds: [],
      issued: [],
      movements: [{ subsystemName: "bark.round", status: "pending", inputVtxoIds: ["stale"] }],
    });
    expect([...(await pendingRoundInputIds(s.w))]).toEqual([]);
    expect(s.historyReads()).toBe(0);
  });
});

describe("scheduled participations (bark 0.9.1+)", () => {
  const scheduled = { state: "delegated-pending" as const, scheduledHeight: 900_000 };

  it("holds nothing, so the history is not read", async () => {
    const s = source({ rounds: [], issued: [], movements: [] });
    s.w.pendingRoundStates = async () => [scheduled];
    expect([...(await pendingRoundInputIds(s.w))]).toEqual([]);
    expect(s.historyReads()).toBe(0);
  });

  it("is not a next-round participation", () => {
    expect(isScheduledRound(scheduled)).toBe(true);
    expect(isScheduledRound({ state: "delegated-pending" })).toBe(false);
    expect(isScheduledRound({ state: "pending", scheduledHeight: 900_000 })).toBe(false);
  });

  it("does not block a delegated refresh", () => {
    expect(blocksDelegatedSchedule(scheduled)).toBe(false);
    expect(blocksDelegatedSchedule({ state: "delegated-pending" })).toBe(true);
  });
});
