import { describe, expect, it } from "vitest";
import { feesFromEsplora } from "../worker/feeEstimates";

const FULL = { "1": 12.01, "3": 8, "6": 4.2, "144": 1.5, "1008": 0.1 };

describe("feesFromEsplora", () => {
  it("takes targets 1, 3, 6, 144 and 1008, rounded up and at least 1", () => {
    expect(feesFromEsplora(FULL)).toEqual({ fastestFee: 13, halfHourFee: 8, hourFee: 5, economyFee: 2, minimumFee: 1 });
  });

  it("refuses a missing, non-numeric or absurd rate", () => {
    expect(feesFromEsplora({ ...FULL, "3": undefined })).toBeNull();
    expect(feesFromEsplora({ ...FULL, "1": "12" })).toBeNull();
    expect(feesFromEsplora({ ...FULL, "6": 0 })).toBeNull();
    expect(feesFromEsplora({ ...FULL, "144": 1e9 })).toBeNull();
    expect(feesFromEsplora(null)).toBeNull();
  });
});
