import { describe, expect, it } from "vitest";
import { logLnAddress, recentLnAddresses } from "../src/lib/send/recentLnAddresses";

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

describe("recent Lightning addresses", () => {
  it("lists paid addresses most recent first, a repeat moved to the front", () => {
    const s = memoryStorage();
    logLnAddress("jan@getalby.com", 1, s);
    logLnAddress("eva@walletofsatoshi.com", 2, s);
    logLnAddress("Jan@GetAlby.com", 3, s);
    expect(recentLnAddresses(10, s)).toEqual([
      { address: "jan@getalby.com", at: 3 },
      { address: "eva@walletofsatoshi.com", at: 2 },
    ]);
  });

  it("keeps only valid addresses, also when the stored list was tampered with", () => {
    const s = memoryStorage();
    logLnAddress("not an address", 1, s);
    expect(recentLnAddresses(10, s)).toEqual([]);
    s.setItem("btc-wallet-recent-ln", JSON.stringify([{ address: "<b>@x", at: 1 }, { address: "ok@example.com", at: 2 }, "junk"]));
    expect(recentLnAddresses(10, s)).toEqual([{ address: "ok@example.com", at: 2 }]);
    s.setItem("btc-wallet-recent-ln", "{broken");
    expect(recentLnAddresses(10, s)).toEqual([]);
  });

  it("keeps BIP 353 names with their ₿ apart from the same Lightning address", () => {
    const s = memoryStorage();
    logLnAddress("jan@example.com", 1, s);
    logLnAddress("\u20bfJan@Example.com", 2, s);
    logLnAddress("\u20bfnot a name", 3, s);
    expect(recentLnAddresses(10, s)).toEqual([
      { address: "\u20bfjan@example.com", at: 2 },
      { address: "jan@example.com", at: 1 },
    ]);
  });

  it("keeps offers and LNURLs, never invoices", () => {
    const s = memoryStorage();
    const lnurl =
      "LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS";
    logLnAddress("lno1qgsqvgnwgcg35z6ee2h3yczraddm72xrfua9uve2rlrm9deu7xyfzrcgqgn3qzsyvfkx26qkyypvr5hfx60h9w9k934lt8s2n6zc0wwtgqlulw7dythr83dqx8tzumg", 1, s);
    logLnAddress(lnurl, 2, s);
    logLnAddress("lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp", 3, s);
    expect(recentLnAddresses(10, s).map((e) => e.address.slice(0, 6))).toEqual(["lnurl1", "lno1qg"]);
  });

  it("keeps the 30 most recent", () => {
    const s = memoryStorage();
    for (let i = 0; i < 35; i++) logLnAddress(`u${i}@example.com`, i, s);
    const list = recentLnAddresses(100, s);
    expect(list).toHaveLength(30);
    expect(list[0].address).toBe("u34@example.com");
    expect(list[29].address).toBe("u5@example.com");
  });
});
