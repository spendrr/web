// The exit's line on Home (exitCopy.ts): it must always name the threat, and the money in the exit, which is out of
// the balance while it runs.
import { describe, expect, it } from "vitest";
import type { ExitOverview } from "../src/lib/exit/exitModel";
import { exitHomeLine } from "../src/components/exitCopy";

const t = (s: string) => s;
const at = (o: Partial<ExitOverview>, rest: { feesMissing?: boolean; error?: string } = {}, hidden = false) =>
  exitHomeLine(
    {
      overview: {
        stage: "broadcasting",
        live: true,
        liveSats: 120_000,
        claimableSats: 0,
        expiryRiskSats: 0,
        firstExpiryInBlocks: null,
        lastReadyInBlocks: null,
        txProgress: { confirmed: 3, total: 7 },
        ...o,
      } as ExitOverview,
      feesMissing: rest.feesMissing ?? false,
      error: rest.error ?? null,
    },
    t,
    "en",
    hidden,
  );

describe("exitHomeLine", () => {
  it("says where the exit is, with its money beside it", () => {
    expect(at({})).toEqual({ line: "Na blockchain: potvrzeno 3 z 7", side: "120,000 sats", alert: false, ready: false });
  });

  it("names expiring coins before anything else", () => {
    const risk = { expiryRiskSats: 5_000, firstExpiryInBlocks: 30 };
    expect(at(risk, { feesMissing: true, error: "x" })).toMatchObject({ line: "Spěchá: mince vyprší za ~5 hours", alert: true });
    expect(at({ ...risk, firstExpiryInBlocks: 0 })).toMatchObject({ line: "Mince vypršely, exit nestihl blockchain", alert: true });
  });

  it("names missing fees before a failed check", () => {
    expect(at({}, { feesMissing: true, error: "x" })).toMatchObject({ line: "Stojí: chybí on-chain na poplatky", alert: true });
    expect(at({}, { error: "x" })).toMatchObject({ line: "Kontrola selhala, zkouším znovu", alert: false, side: "120,000 sats" });
  });

  it("keeps what can be claimed in sight whatever else is wrong", () => {
    const ready = { stage: "ready" as const, claimableSats: 80_000 };
    expect(at(ready)).toEqual({ line: "80,000 sats k vyzvednutí", side: null, alert: false, ready: true });
    expect(at(ready, { error: "x" })).toMatchObject({ side: "80,000 sats k vyzvednutí", ready: true });
    expect(at({ ...ready, expiryRiskSats: 1, firstExpiryInBlocks: 30 })).toMatchObject({ side: "80,000 sats k vyzvednutí", alert: true, ready: true });
  });

  it("hides every amount with the balance, and never the warning", () => {
    const ready = { stage: "ready" as const, claimableSats: 80_000 };
    for (const r of [at({}, {}, true), at(ready, {}, true), at(ready, { feesMissing: true }, true)]) {
      expect(`${r.line} ${r.side}`).not.toMatch(/\d{2},\d{3}/);
    }
    expect(at({ ...ready, expiryRiskSats: 1, firstExpiryInBlocks: 30 }, {}, true)).toMatchObject({ line: "Spěchá: mince vyprší za ~5 hours", alert: true });
  });
});
