import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unitName, unitsInText, withUnit } from "../src/lib/ui/unitSymbol";

describe("withUnit", () => {
  it("keeps the sats form when the symbol is off", () => {
    expect(withUnit("1,234", false)).toBe("1,234 sats");
  });

  it("puts the symbol before the number and after the sign", () => {
    expect(withUnit("1,234", true)).toBe("₿1,234");
    expect(withUnit("-500", true)).toBe("-₿500");
    expect(withUnit("+500", true)).toBe("+₿500");
    expect(withUnit("≈ 500", true)).toBe("≈ ₿500");
  });
});

describe("unitsInText", () => {
  it.each([
    ["Máš {amount} sats", "Máš ₿{amount}"],
    ["Payment received: +{amount} sats", "Payment received: +₿{amount}"],
    ["Nejvýše 7 000 000 sats.", "Nejvýše ₿7 000 000."],
    ["Sending 100,000+ sats now", "Sending ₿100,000+ now"],
    ["Extending {amount}\u00a0sats.", "Extending ₿{amount}."],
    ["Amount (sats)", "Amount (₿)"],
  ])("%s", (before, after) => {
    expect(unitsInText(before, true)).toBe(after);
    expect(unitsInText(before, false)).toBe(before);
  });

  it("leaves words about sats alone", () => {
    expect(unitsInText("a few thousand sats", true)).toBe("a few thousand sats");
  });
});

describe("unitName", () => {
  it("is what stands in a label", () => {
    expect(unitName(false)).toBe("sats");
    expect(unitName(true)).toBe("₿");
  });
});

// With the symbol on, one amount left as "1,234 sats" among "₿1,234" reads as another currency.
describe("the app's screens", () => {
  // The unit is written out here only when the symbol is off.
  const own = new Set(["ui/Sats.tsx"]);

  it("write no unit by hand", () => {
    const root = join(__dirname, "../src/components");
    const found = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !own.has(f))
      .flatMap((f) =>
        readFileSync(join(root, f), "utf8")
          .split("\n")
          .map((line, i) => ({ line, at: `${f}:${i + 1}` }))
          .filter(({ line }) => /[})>] ?sats?(<|`|$)/.test(line) && !/![a-zA-Z]*btc/i.test(line) && !/^\s*(\/\/|\*)/.test(line)),
      )
      .map(({ line, at }) => `${at} ${line.trim()}`);
    expect(found).toEqual([]);
  });
});
