import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
const answers: Record<string, unknown> = {};
let asked: string[] = [];

beforeEach(() => {
  vi.resetModules();
  store.clear();
  asked = [];
  for (const k of Object.keys(answers)) delete answers[k];
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return url in answers ? new Response(JSON.stringify(answers[url])) : new Response("", { status: 403 });
  });
});
afterEach(() => void vi.unstubAllGlobals());

const FEES = "https://data.spendrr.app/fees.json";
const TIP = "https://data.spendrr.app/tip.json";
const tip = () => ({ height: 900, timestamp: 1_800_000_000, tx_count: 5, weight: 9, recent: [[900, 1_800_000_000], [899, 1_799_999_000]], at: Date.now() });

describe("warming the network card", () => {
  it("has the numbers ready for the first paint, and opening the card asks for nothing more", async () => {
    answers[FEES] = { fastestFee: 3, halfHourFee: 2, economyFee: 1, at: Date.now() };
    answers[TIP] = tip();
    const fees = await import("../src/lib/send/fees");
    await fees.warmNetworkCard();
    expect(fees.getLastKnownFees()).toEqual({ low: 1, medium: 2, high: 3 });
    expect(fees.getLastKnownTipBlock()).toMatchObject({ height: 900, recent: [{ height: 900 }, { height: 899 }] });
    await fees.fetchOnchainFees();
    await fees.fetchTipBlock();
    expect(asked.sort()).toEqual([FEES, TIP]);
  });

  it("never asks our own server, not even when the public copies are out of reach or nonsense", async () => {
    answers[TIP] = { ...tip(), recent: undefined };
    const fees = await import("../src/lib/send/fees");
    await fees.warmNetworkCard();
    expect(asked.every((u) => u.startsWith("https://data.spendrr.app/"))).toBe(true);
    expect(fees.getLastKnownTipBlock()).toBeNull();
    expect(fees.getLastKnownFees()).toBeNull();
  });
});
