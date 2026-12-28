// Where a fee rate sits on the network fees dial, and how it is called.
export type FeeLevel = "low" | "normal" | "high";

export function feeLevel(rate: number): FeeLevel {
  if (rate <= 3) return "low";
  return rate <= 25 ? "normal" : "high";
}

// Percent along a log scale from 1 to max; rates outside it stop at its ends.
export function dialPosition(rate: number, max: number): number {
  return (Math.log(Math.min(max, Math.max(1, rate))) / Math.log(max)) * 100;
}
