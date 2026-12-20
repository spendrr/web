import { describe, expect, it } from "vitest";
import { photoBubbleEdge } from "../src/lib/chat/photo";

describe("photoBubbleEdge", () => {
  it("gives a landscape picture one pixel per device pixel of the bubble width", () => {
    expect(photoBubbleEdge(270, 2, 1280, 960, 3)).toBe(540);
  });
  it("counts the height for a portrait picture and keeps it whole when most of it is needed", () => {
    expect(photoBubbleEdge(270, 3, 960, 1280, 3)).toBe(0);
    expect(photoBubbleEdge(270, 2, 960, 1280, 3)).toBe(720);
  });
  it("sizes a very tall picture by the clamped frame", () => {
    expect(photoBubbleEdge(270, 1, 100, 1280, 3)).toBe(810);
  });
  it("keeps the full picture when a size is unknown", () => {
    expect(photoBubbleEdge(0, 3, 960, 1280, 3)).toBe(0);
    expect(photoBubbleEdge(270, 3, 0, 0, 3)).toBe(0);
  });
});
