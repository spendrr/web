// Esplora's /fee-estimates (sat/vB by confirmation target in blocks) in the shape of mempool.space's
// /v1/fees/recommended, which is what the app reads. Targets 1, 3 and 6 are the ones bark takes as fast,
// regular and slow.
export interface RecommendedFees {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
  economyFee: number;
  minimumFee: number;
}

export function feesFromEsplora(data: unknown): RecommendedFees | null {
  if (typeof data !== "object" || data === null) return null;
  const rate = (target: number): number | null => {
    const v = (data as Record<string, unknown>)[String(target)];
    // Whole sat/vB, rounded up and never under 1: a rate below the relay floor would not be accepted.
    return typeof v === "number" && v > 0 && v < 100_000 ? Math.max(1, Math.ceil(v)) : null;
  };
  const [fastestFee, halfHourFee, hourFee, economyFee, minimumFee] = [1, 3, 6, 144, 1008].map(rate);
  if (fastestFee === null || halfHourFee === null || hourFee === null || economyFee === null || minimumFee === null) return null;
  return { fastestFee, halfHourFee, hourFee, economyFee, minimumFee };
}
