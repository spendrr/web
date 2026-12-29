// The network card's chart: how long each of the latest blocks took, as piles of
// bricks, and the wait for the next one, still running.
import type { RecentBlock } from "./fees";

// Minutes one brick stands for. Fixed, so one long wait never flattens the rest;
// its own pile stops at the top with a break in it instead.
export const BRICK_MINUTES = 2;
export const MAX_BRICKS = 10;

// How long an answer may be used. Longer than the oldest one the app accepts
// from the network (FEES_MAX_AGE_MS), so only a device that stopped getting
// answers runs past it.
export const NETWORK_FRESH_MS = 20 * 60_000;

export interface BlockWait {
  // null: the wait for the next block.
  height: number | null;
  sec: number;
}

export interface BrickPile {
  bricks: number;
  // How much of the next brick is filled, 0 to 1; only for the running wait.
  part: number | null;
  // The wait is longer than the chart is tall.
  cut: boolean;
}

// blocks: newest first. Oldest wait first, the running one last.
export function blockWaits(blocks: RecentBlock[], nowSec: number): BlockWait[] {
  if (blocks.length === 0) return [];
  const done = blocks
    .slice(0, -1)
    // Miners set the header time, so a block can claim to be older than its parent.
    .map((b, i) => ({ height: b.height, sec: Math.max(0, b.timestamp - blocks[i + 1].timestamp) }))
    .reverse();
  return [...done, { height: null, sec: Math.max(0, nowSec - blocks[0].timestamp) }];
}

export function brickPile(wait: BlockWait): BrickPile {
  const exact = wait.sec / 60 / BRICK_MINUTES;
  if (wait.height !== null) {
    const bricks = Math.max(1, Math.round(exact));
    return { bricks: Math.min(MAX_BRICKS, bricks), part: null, cut: bricks > MAX_BRICKS };
  }
  if (exact >= MAX_BRICKS) return { bricks: MAX_BRICKS, part: null, cut: true };
  return { bricks: Math.floor(exact), part: exact - Math.floor(exact), cut: false };
}
