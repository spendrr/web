import { describe, expect, it } from "vitest";
import { __I18N_DICT } from "../src/lib/i18n";
import { refreshFeeWarningText } from "../src/lib/wallet/refreshFeeWarningText";

const cs = (s: string) => s;
const en = (s: string) => __I18N_DICT[s] ?? s;

describe("refresh fee warning text", () => {
  it("says how long until the first coin expires", () => {
    expect(refreshFeeWarningText(432, "cs", cs)).toBe("Obnova je drahá, mince vyprší za ~3 dny");
    expect(refreshFeeWarningText(432, "en", en)).toBe("Refresh too expensive, coins expire in ~3 days");
    expect(refreshFeeWarningText(30, "cs", cs)).toBe("Obnova je drahá, mince vyprší za ~5 hodin");
  });
  it("without a known expiry it says only that refreshes stopped", () => {
    expect(refreshFeeWarningText(null, "cs", cs)).toBe("Obnova je drahá");
    expect(refreshFeeWarningText(null, "en", en)).toBe("Refresh too expensive");
  });
  it("an expiry in the past reads as expired", () => {
    expect(refreshFeeWarningText(0, "cs", cs)).toBe("Obnova je drahá, mince vypršely");
    expect(refreshFeeWarningText(-5, "en", en)).toBe("Refresh too expensive, coins have expired");
  });
  it("has no em dash", () => {
    for (const s of [refreshFeeWarningText(100, "cs", cs), refreshFeeWarningText(100, "en", en)]) expect(s).not.toContain("\u2014");
  });
});
