import { describe, expect, it } from "vitest";
import { keyboardCover, takesText } from "../src/lib/ui/keyboardCover";

const input = (type?: string) => ({ tagName: "INPUT", type });

describe("what the keyboard covers", () => {
  it("is the missing part of the page while a text field has the focus", () => {
    expect(keyboardCover(829, { height: 494, offsetTop: 0 }, input("text"))).toBe(335);
    expect(keyboardCover(829, { height: 494, offsetTop: 90 }, input("password"))).toBe(245);
    expect(keyboardCover(829, { height: 829, offsetTop: 0 }, input())).toBe(0);
    expect(keyboardCover(829, { height: 840.4, offsetTop: 0 }, input())).toBe(0);
  });

  it("is nothing without one, whatever the browser says about the page", () => {
    for (const el of [null, { tagName: "BODY" }, { tagName: "BUTTON" }, input("checkbox"), input("range")]) {
      expect(keyboardCover(829, { height: 696, offsetTop: 0 }, el)).toBe(0);
    }
  });

  it("knows every kind of text field", () => {
    for (const el of [input(), input("tel"), input("search"), { tagName: "textarea" }, { tagName: "DIV", isContentEditable: true }]) {
      expect(takesText(el)).toBe(true);
    }
  });
});
