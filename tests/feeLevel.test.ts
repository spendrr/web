import { describe, expect, it } from "vitest";
import { dialPosition, feeLevel } from "../src/lib/send/feeLevel";

describe("fee level", () => {
  it("names a rate, limits included", () => {
    expect([0.5, 3, 3.1, 25, 25.1].map(feeLevel)).toEqual(["low", "low", "normal", "normal", "high"]);
  });

  it("places a rate on the log scale and stops at its ends", () => {
    expect(dialPosition(1, 300)).toBe(0);
    expect(dialPosition(Math.sqrt(300), 300)).toBeCloseTo(50);
    expect(dialPosition(300, 300)).toBe(100);
    expect(dialPosition(0.2, 300)).toBe(0);
    expect(dialPosition(5000, 300)).toBe(100);
  });
});
