import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { homeStatus, type HomeStatusInput } from "../src/lib/home/homeStatus";

const base: HomeStatusInput = {
  hold: false,
  exit: { live: false, known: true, alert: false, ready: false, done: false, arrivedSats: null },
  refreshFeeBlocked: false,
  unrefreshableSats: 0,
  spendableSats: 100_000,
  onchain: null,
  boardMinSats: null,
  exitDustSats: 330,
  inRoundSats: 0,
  needsRefreshSats: 0,
  scheduledSats: 0,
  fallbackSource: false,
  setup: null,
};
const keys = (i: Partial<HomeStatusInput>) => homeStatus({ ...base, ...i }).map((x) => x.key);
const exit = (e: Partial<HomeStatusInput["exit"]>) => ({ ...base.exit, live: true, ...e });

describe("homeStatus", () => {
  it("says nothing when nothing waits", () => {
    expect(homeStatus(base)).toEqual([]);
  });

  it("puts an exit in trouble above everything, whatever else is going on", () => {
    fc.assert(
      fc.property(
        fc.record({
          refreshFeeBlocked: fc.boolean(),
          unrefreshableSats: fc.nat(1000),
          onchain: fc.option(fc.record({ confirmedSats: fc.nat(1000), pendingSats: fc.nat(1000) }), { nil: null }),
          boardMinSats: fc.option(fc.nat(1000), { nil: null }),
          inRoundSats: fc.nat(1000),
          needsRefreshSats: fc.nat(1000),
          scheduledSats: fc.nat(1000),
          fallbackSource: fc.boolean(),
          setup: fc.constantFrom(null, "backup" as const, "finish" as const),
        }),
        (rest) => {
          expect(homeStatus({ ...base, ...rest, exit: exit({ alert: true }) })[0]).toMatchObject({ key: "exit-alert", tone: "danger" });
        },
      ),
    );
  });

  it("puts stopped refreshes above a healthy exit and above incoming money", () => {
    expect(keys({ refreshFeeBlocked: true, exit: exit({}), setup: "backup" }).slice(0, 2)).toEqual(["refresh-fee", "exit"]);
    expect(keys({ refreshFeeBlocked: true, onchain: { confirmedSats: 9, pendingSats: 0 } })).toEqual(["refresh-fee", "arrived"]);
  });

  it("offers arrived money before the backup, and the setup last", () => {
    expect(keys({ onchain: { confirmedSats: 64_000, pendingSats: 20_000 }, setup: "backup", inRoundSats: 5 })).toEqual([
      "arrived",
      "backup",
      "on-the-way",
      "in-round",
    ]);
    expect(keys({ setup: "finish", fallbackSource: true, needsRefreshSats: 1 })).toEqual(["to-refresh", "fallback-source", "setup"]);
  });

  it("never offers to move in the on-chain money of a running exit", () => {
    const onchain = { confirmedSats: 50_000, pendingSats: 5_000 };
    expect(keys({ onchain, exit: exit({}) })).toEqual(["exit", "exit-onchain", "exit-outside"]);
    // Before the tracker's first read, when only the last session's hint says an exit runs.
    expect(keys({ onchain, exit: exit({ known: false }) })).toEqual(["exit-onchain"]);
  });

  it("keeps the exit's confirmed and unconfirmed on-chain money apart", () => {
    const at = (confirmedSats: number, pendingSats: number) =>
      homeStatus({ ...base, onchain: { confirmedSats, pendingSats }, exit: exit({}) }).find((x) => x.key === "exit-onchain");
    expect(at(0, 5_000)).toMatchObject({ amountSats: 0, pendingSats: 5_000 });
    expect(at(20_000, 5_000)).toMatchObject({ amountSats: 20_000, pendingSats: 5_000 });
    expect(at(0, 0)).toBeUndefined();
  });

  it("says what a finished exit delivered, and nothing while a claim's amount is unknown", () => {
    const done = { ...base.exit, done: true };
    expect(homeStatus({ ...base, exit: { ...done, arrivedSats: 95_310 } })).toEqual([{ key: "exit-done", tone: "quiet", amountSats: 95_310 }]);
    expect(homeStatus({ ...base, exit: done })).toEqual([{ key: "exit-done", tone: "quiet" }]);
  });

  it("shows on-chain money under the minimum as waiting, not as something to receive", () => {
    expect(keys({ onchain: { confirmedSats: 9_000, pendingSats: 0 }, boardMinSats: 50_000 })).toEqual(["below-minimum"]);
    expect(keys({ onchain: { confirmedSats: 50_000, pendingSats: 0 }, boardMinSats: 50_000 })).toEqual(["arrived"]);
  });

  it("keeps the three kinds of coins in a refresh apart: they differ in whether the balance counts them", () => {
    expect(homeStatus({ ...base, inRoundSats: 1, needsRefreshSats: 2, scheduledSats: 3 })).toEqual([
      { key: "in-round", tone: "quiet", amountSats: 1 },
      { key: "to-refresh", tone: "quiet", amountSats: 2 },
      { key: "scheduled", tone: "quiet", amountSats: 3 },
    ]);
  });

  it("stays silent while a gift is being revealed", () => {
    expect(keys({ hold: true, onchain: { confirmedSats: 9, pendingSats: 9 }, setup: "backup" })).toEqual([]);
  });

  it("names each thing once", () => {
    const all = keys({
      exit: exit({ done: true }),
      refreshFeeBlocked: true,
      unrefreshableSats: 1,
      onchain: { confirmedSats: 1, pendingSats: 1 },
      inRoundSats: 1,
      needsRefreshSats: 1,
      scheduledSats: 1,
      fallbackSource: true,
      setup: "finish",
    });
    expect(new Set(all).size).toBe(all.length);
  });
});
