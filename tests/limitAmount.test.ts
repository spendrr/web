import { describe, expect, it } from "vitest";
import { acceptLimitText, caretAfterDigits, groupSatsText, parseLimitAmount, sanitizeLimitText } from "../src/lib/send/limitAmount";

describe("parseLimitAmount", () => {
  it("takes plain amounts, with a comma or a dot, and grouped with spaces", () => {
    expect(parseLimitAmount("5", true)).toBe(5);
    expect(parseLimitAmount("5,5", true)).toBe(5.5);
    expect(parseLimitAmount("5.25", true)).toBe(5.25);
    expect(parseLimitAmount("5 000", true)).toBe(5000);
    expect(parseLimitAmount("5 000", true)).toBe(5000);
    expect(parseLimitAmount("  7  ", true)).toBe(7);
    expect(parseLimitAmount("00012", true)).toBe(12);
  });
  it("refuses everything Number() would let through", () => {
    for (const bad of ["1e3", "5e-3", "0x10", "0b11", "0o7", "Infinity", "NaN", "+5", "-5", "5.", ".5", "5,5,5", "1.5.2", "abc", "", " ", "１２", "٣"]) {
      expect(parseLimitAmount(bad, true), bad).toBeNull();
    }
  });
  it("refuses more than two decimals and more than nine digits", () => {
    expect(parseLimitAmount("5,123", true)).toBeNull();
    expect(parseLimitAmount("1234567890", true)).toBeNull();
    expect(parseLimitAmount("999999999", true)).toBe(999_999_999);
  });
  it("takes no decimals in sats", () => {
    expect(parseLimitAmount("2500", false)).toBe(2500);
    expect(parseLimitAmount("2,5", false)).toBeNull();
  });
  it("reads commas between full thousands as grouping, in sats only", () => {
    expect(parseLimitAmount("50,000", false)).toBe(50_000);
    expect(parseLimitAmount("2,500,000", false)).toBe(2_500_000);
    for (const bad of ["50,00", "50,0000", ",500", "5,,000", "1,000,000,000", "5000,000"]) expect(parseLimitAmount(bad, false), bad).toBeNull();
    expect(parseLimitAmount("50,000", true)).toBeNull();
  });
});

describe("sanitizeLimitText", () => {
  it("tidies the structure of what is allowed", () => {
    expect(sanitizeLimitText("5,5,5", true)).toBe("5,55");
    expect(sanitizeLimitText(",5", true)).toBe("5");
    expect(sanitizeLimitText("5,12345", true)).toBe("5,12");
    expect(sanitizeLimitText("12345678901234", true)).toBe("123456789");
    expect(sanitizeLimitText("   ", true)).toBe("");
  });
  it("allows no decimal separator in sats", () => {
    expect(sanitizeLimitText("2,500.5", false)).toBe("25005");
  });
  it("keeps grouping spaces inside the integer part only", () => {
    expect(sanitizeLimitText("5 000", true)).toBe("5 000");
    expect(sanitizeLimitText("5,5 5", true)).toBe("5,55");
  });
});

describe("acceptLimitText", () => {
  it("refuses a change that is not a plain amount, whole, and keeps the field", () => {
    for (const bad of ["1e3", "0x10", "0b11", "-5", "+5", "abc", "5e-3", "Infinity", "１２", "٣", "5€", "5,5,5", "1.5.2", ",5", "5,123", "1234567890"]) {
      expect(acceptLimitText(bad, "42", true), bad).toBe("42");
    }
  });
  it("refuses a decimal separator in sats", () => {
    expect(acceptLimitText("2,5", "25", false)).toBe("25");
  });
  it("lets a normal edit through", () => {
    expect(acceptLimitText("425", "42", true)).toBe("425");
    expect(acceptLimitText("4,25", "4,2", true)).toBe("4,25");
    expect(acceptLimitText("5 000", "5 00", true)).toBe("5 000");
    expect(acceptLimitText("5,", "5", true)).toBe("5,");
    expect(acceptLimitText("", "42", true)).toBe("");
    // a trailing space is kept: it is how "5 000" is typed
    expect(acceptLimitText("  7  ", "", true)).toBe("7  ");
  });
});

describe("groupSatsText", () => {
  const en = (n: number) => new Intl.NumberFormat("en-US").format(n);
  const cs = (n: number) => new Intl.NumberFormat("cs-CZ").format(n);
  it("regroups after every edit", () => {
    expect(groupSatsText("50,00", "50,000", en)).toBe("5,000");
    expect(groupSatsText("50,0001", "50,000", en)).toBe("500,001");
    expect(groupSatsText("50000", "50,000", en)).toBe("50,000");
    expect(groupSatsText("5,00", "5,000", en)).toBe("500");
    expect(groupSatsText("5000", "500", en)).toBe("5,000");
    expect(groupSatsText("", "5", en)).toBe("");
    expect(groupSatsText("0", "", en)).toBe("0");
    expect(groupSatsText("50\u00a00001", "50\u00a0000", cs)).toBe(cs(500_001));
  });
  it("takes a pasted grouped number", () => {
    expect(groupSatsText("2,500,000", "50,000", en)).toBe("2,500,000");
    expect(groupSatsText("60 000", "50,000", en)).toBe("60,000");
  });
  it("refuses a comma that is not grouping, and everything that is not a plain amount", () => {
    for (const bad of ["2,5", "50,000,", "50,,000", "50,0.00", "50,000.5", "1e3", "-5", "50,000,000,000", "1234567890"]) {
      expect(groupSatsText(bad, "50,000", en), bad).toBe("50,000");
    }
    expect(groupSatsText("25,", "25", en)).toBe("25");
  });
  it("always leaves a text the parser reads as the same digits", () => {
    let text = "";
    for (const key of "1234567899") {
      text = groupSatsText(text + key, text, en);
      expect(en(parseLimitAmount(text, false)!)).toBe(text);
    }
    expect(text).toBe("123,456,789");
  });
});

describe("caretAfterDigits", () => {
  it("counts digits, not the grouping", () => {
    expect(caretAfterDigits("5,000", 0)).toBe(0);
    expect(caretAfterDigits("5,000", 1)).toBe(1);
    expect(caretAfterDigits("5,000", 2)).toBe(3);
    expect(caretAfterDigits("500,001", 9)).toBe(7);
  });
});
