import { describe, expect, it } from "vitest";
import { holdKeyboardOverlay, type VirtualKeyboard } from "../src/lib/ui/keyboardOverlay";

const keyboard = (overlaysContent = false): VirtualKeyboard => Object.assign(new EventTarget(), { overlaysContent, boundingRect: { height: 0 } });

describe("the keyboard laid over the page", () => {
  it("is on while anybody holds it", () => {
    const vk = keyboard();
    const sheet = holdKeyboardOverlay(vk);
    const another = holdKeyboardOverlay(vk);
    sheet();
    expect(vk.overlaysContent).toBe(true);
    // Letting go twice does not take it from somebody else.
    sheet();
    expect(vk.overlaysContent).toBe(true);
    another();
    expect(vk.overlaysContent).toBe(false);
  });

  it("goes back to how the page under the sheet had it", () => {
    const vk = keyboard(true);
    holdKeyboardOverlay(vk)();
    expect(vk.overlaysContent).toBe(true);
  });

  it("does nothing in a browser without it", () => {
    expect(() => holdKeyboardOverlay(undefined)()).not.toThrow();
  });
});
