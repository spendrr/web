import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { paidWithSecrets, spentCoinSecret } from "../src/lib/wallet/coinSecret";

// Payments between three regtest wallets, the coins as both sides hold them (scripts/dev/coin-secret-wasm-check.mjs).
const payments = JSON.parse(readFileSync(new URL("fixtures/coinSecret.json", import.meta.url), "utf8")) as {
  what: string;
  spent: string[];
  received: string[];
}[];

describe("the secret two sides of a payment share", () => {
  it.each(payments)("is the same on both: $what", ({ spent, received }) => {
    const mine = spent.map(spentCoinSecret);
    expect(mine.every((s) => /^[0-9a-f]{64}$/.test(s ?? ""))).toBe(true);
    for (const coin of received) expect(paidWithSecrets(coin).filter((s) => mine.includes(s))).toHaveLength(1);
  });

  it("belongs to one coin only", () => {
    const all = payments.flatMap((p) => p.spent.map(spentCoinSecret));
    expect(new Set(all).size).toBe(all.length);
    // Nobody else's payment looks like this one.
    payments.forEach((p, i) => {
      const others = payments.filter((_, j) => j !== i).flatMap((q) => q.spent.map(spentCoinSecret));
      const first = paidWithSecrets(p.received[0])[0];
      expect(others).not.toContain(first);
    });
  });

  it("is nothing at all for what it cannot read", () => {
    const [coin] = payments[0].received;
    const bad = ["", "zz", "00", coin.slice(0, 200), coin.slice(0, -160), `0300${coin.slice(4)}`, `${coin.slice(0, 172)}ff${coin.slice(174)}`];
    for (const b of bad) {
      expect(spentCoinSecret(b), b.slice(0, 12)).toBeNull();
      expect(paidWithSecrets(b), b.slice(0, 12)).toEqual([]);
    }
  });

  it("survives any damage without throwing", () => {
    const coin = payments[1].received[0];
    for (let i = 0; i < coin.length; i += 38) {
      const damaged = `${coin.slice(0, i)}ff${coin.slice(i + 2)}`;
      expect(() => (spentCoinSecret(damaged), paidWithSecrets(damaged))).not.toThrow();
    }
  });
});
