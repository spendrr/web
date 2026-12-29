import { afterEach, describe, expect, it } from "vitest";
import { getLang, setLang } from "../src/lib/i18n";
import { percentText } from "../src/lib/ui/percent";

const before = getLang();
afterEach(() => setLang(before));

describe("a percentage as text", () => {
  it("follows the language, without a sign", () => {
    setLang("en");
    expect(percentText(7.46)).toBe("7.5%");
    expect(percentText(-1.1)).toBe("1.1%");
    setLang("cs");
    expect(percentText(7.46).replace(/\s/g, " ")).toBe("7,5 %");
    expect(percentText(0).replace(/\s/g, " ")).toBe("0,0 %");
  });
  it("leaves the decimals out where the number is a whole one", () => {
    setLang("en");
    expect(percentText(15, 0)).toBe("15%");
    setLang("cs");
    expect(percentText(15, 0).replace(/\s/g, " ")).toBe("15 %");
  });
});
