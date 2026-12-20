import { describe, expect, it } from "vitest";
import { ONCHAIN_POLL_FAST_MS, ONCHAIN_POLL_GRACE_MS, ONCHAIN_POLL_IDLE_MS, onchainPollDelay } from "../src/lib/onchainPollCadence";

const base = { regtest: false, waiting: false, waitingEndedAt: null as number | null, now: 1_000_000 };

describe("onchainPollDelay", () => {
  it("is slow when nothing on-chain is expected", () => {
    expect(onchainPollDelay(base)).toBe(ONCHAIN_POLL_IDLE_MS);
  });
  it("is fast while waiting", () => {
    expect(onchainPollDelay({ ...base, waiting: true })).toBe(ONCHAIN_POLL_FAST_MS);
  });
  it("stays fast for the grace period after waiting ended, then slows", () => {
    const ended = base.now - ONCHAIN_POLL_GRACE_MS + 1;
    expect(onchainPollDelay({ ...base, waitingEndedAt: ended })).toBe(ONCHAIN_POLL_FAST_MS);
    expect(onchainPollDelay({ ...base, waitingEndedAt: base.now - ONCHAIN_POLL_GRACE_MS })).toBe(ONCHAIN_POLL_IDLE_MS);
  });
  it("regtest always polls fast", () => {
    expect(onchainPollDelay({ ...base, regtest: true })).toBe(2_000);
  });
});
