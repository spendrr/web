import { describe, expect, it } from "vitest";
import { forgetLnAddress, logLnAddress, recentLnAddresses } from "../src/lib/send/recentLnAddresses";
import { hideRecentName, isRecentNameHidden } from "../src/lib/send/recentHiddenNames";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, v),
  };
}

describe("removing from Recent", () => {
  it("forgets a Lightning address in any case, and a new payment brings it back", () => {
    const s = memoryStorage();
    logLnAddress("jan@getalby.com", 1, s);
    logLnAddress("eva@walletofsatoshi.com", 2, s);
    forgetLnAddress("Jan@GetAlby.com", s);
    expect(recentLnAddresses(10, s).map((e) => e.address)).toEqual(["eva@walletofsatoshi.com"]);
    logLnAddress("jan@getalby.com", 3, s);
    expect(recentLnAddresses(10, s).map((e) => e.address)).toEqual(["jan@getalby.com", "eva@walletofsatoshi.com"]);
  });

  it("hides a name until it is paid after the hiding", () => {
    const s = memoryStorage();
    expect(isRecentNameHidden("pavel", 5, s)).toBe(false);
    hideRecentName("pavel", 10, s);
    expect(isRecentNameHidden("pavel", 5, s)).toBe(true);
    expect(isRecentNameHidden("pavel", 10, s)).toBe(true);
    expect(isRecentNameHidden("pavel", null, s)).toBe(true);
    expect(isRecentNameHidden("pavel", 11, s)).toBe(false);
    expect(isRecentNameHidden("jana", null, s)).toBe(false);
  });

  it("does not read an object property as a hidden name", () => {
    const s = memoryStorage();
    expect(isRecentNameHidden("constructor", null, s)).toBe(false);
    hideRecentName("pavel", 10, s);
    expect(isRecentNameHidden("constructor", null, s)).toBe(false);
  });

  it("ignores a tampered store", () => {
    const s = memoryStorage();
    s.setItem("btc-wallet-recent-hidden-names", "[1,2]");
    expect(isRecentNameHidden("pavel", null, s)).toBe(false);
    s.setItem("btc-wallet-recent-hidden-names", '{"pavel":"x"}');
    expect(isRecentNameHidden("pavel", null, s)).toBe(false);
  });
});
