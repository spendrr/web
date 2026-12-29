import { describe, expect, it } from "vitest";
import { blockWaits, brickPile, cardWaits, MAX_BRICKS, NETWORK_FRESH_MS } from "../src/lib/send/blockWaits";
import { FEES_MAX_AGE_MS } from "../src/lib/publicData";
import { parseRecentBlocks } from "../src/lib/send/fees";

const T = 1_800_000_000;

describe("blockWaits", () => {
  it("gives the waits oldest first and the running one last", () => {
    const blocks = [
      { height: 12, timestamp: T },
      { height: 11, timestamp: T - 300 },
      { height: 10, timestamp: T - 1500 },
    ];
    expect(blockWaits(blocks, T + 60)).toEqual([
      { height: 11, sec: 1200 },
      { height: 12, sec: 300 },
      { height: null, sec: 60 },
    ]);
  });

  it("never goes negative when a header time runs ahead", () => {
    const blocks = [
      { height: 2, timestamp: T },
      { height: 1, timestamp: T + 100 },
    ];
    expect(blockWaits(blocks, T - 50).map((w) => w.sec)).toEqual([0, 0]);
    expect(blockWaits([], T)).toEqual([]);
  });
});

describe("cardWaits", () => {
  const at = T * 1000;
  const recent = [
    { height: 12, timestamp: T - 60 },
    { height: 11, timestamp: T - 660 },
  ];
  const tip = { ...recent[0], txCount: 1, weight: 1, recent, at };

  it("counts the running wait only from a fresh answer", () => {
    expect(cardWaits(tip, at, false)).toEqual({ waits: [{ height: 12, sec: 600 }, { height: null, sec: 60 }], live: true });
    expect(cardWaits(tip, at + NETWORK_FRESH_MS + 1, false).live).toBe(false);
  });

  it("keeps the mined blocks of an old answer while a new one loads", () => {
    expect(cardWaits(tip, at + 86_400_000, false).waits[0]).toEqual({ height: 12, sec: 600 });
  });

  it("shows nothing old once loading failed", () => {
    expect(cardWaits(tip, at + 86_400_000, true)).toEqual({ waits: [], live: false });
    expect(cardWaits(tip, at + 60_000, true).live).toBe(true);
    expect(cardWaits(null, at, false)).toEqual({ waits: [], live: false });
  });
});

describe("brickPile", () => {
  it("rounds a finished wait to two-minute bricks, at least one", () => {
    expect(brickPile({ height: 1, sec: 5 })).toEqual({ bricks: 1, part: null, cut: false });
    expect(brickPile({ height: 1, sec: 18 * 60 })).toEqual({ bricks: 9, part: null, cut: false });
  });

  it("fills the running wait's last brick", () => {
    expect(brickPile({ height: null, sec: 0 })).toEqual({ bricks: 0, part: 0, cut: false });
    expect(brickPile({ height: null, sec: 5 * 60 })).toEqual({ bricks: 2, part: 0.5, cut: false });
  });

  it("cuts a wait longer than the chart", () => {
    for (const height of [1, null]) {
      expect(brickPile({ height, sec: 2 * 3600 })).toEqual({ bricks: MAX_BRICKS, part: null, cut: true });
    }
  });
});

it("keeps every answer the network may give", () => {
  expect(NETWORK_FRESH_MS).toBeGreaterThan(FEES_MAX_AGE_MS);
});

describe("parseRecentBlocks", () => {
  it("stops at a gap or a malformed entry", () => {
    expect(parseRecentBlocks([[5, T], [4, T - 1], [2, T - 2]])).toHaveLength(2);
    expect(parseRecentBlocks([[5, T], ["4", T]])).toHaveLength(1);
    expect(parseRecentBlocks(undefined)).toEqual([]);
  });
});
