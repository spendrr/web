import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstAnswer } from "../worker/upstream";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

// What each source does: how long it takes and what it says (null: unusable, an error: it failed).
function world(plan: Record<string, { ms: number; says: string | null | Error }>) {
  const asked: string[] = [];
  const cut: string[] = [];
  const ask = (url: string, signal: AbortSignal) => {
    asked.push(url);
    return new Promise<string | null>((resolve, reject) => {
      const t = setTimeout(() => (plan[url].says instanceof Error ? reject(plan[url].says) : resolve(plan[url].says as string | null)), plan[url].ms);
      signal.addEventListener("abort", () => {
        clearTimeout(t);
        cut.push(url);
        reject(new Error("aborted"));
      });
    });
  };
  return { asked, cut, run: () => firstAnswer(Object.keys(plan), ask, 1000, 8000) };
}

describe("the first usable answer", () => {
  it("comes from the first source alone when that one is quick", async () => {
    const w = world({ a: { ms: 70, says: "A" }, b: { ms: 10, says: "B" } });
    const got = w.run();
    await vi.advanceTimersByTimeAsync(80);
    expect(await got).toBe("A");
    await vi.advanceTimersByTimeAsync(5000);
    expect(w.asked).toEqual(["a"]);
  });

  it("does not wait for a slow one: the next is asked after its head start, and the slow one is cut off", async () => {
    const w = world({ a: { ms: 6000, says: "A" }, b: { ms: 50, says: "B" } });
    const got = w.run();
    await vi.advanceTimersByTimeAsync(1060);
    expect(await got).toBe("B");
    expect(w.cut).toContain("a");
  });

  it("still takes the slow one's answer when it is there first", async () => {
    const w = world({ a: { ms: 1500, says: "A" }, b: { ms: 5000, says: "B" } });
    const got = w.run();
    await vi.advanceTimersByTimeAsync(1510);
    expect(await got).toBe("A");
    expect(w.asked).toEqual(["a", "b"]);
  });

  it.each([
    ["fails", new Error("net")],
    ["says nothing usable", null],
  ])("moves on at once when a source %s", async (_what, says) => {
    const w = world({ a: { ms: 20, says }, b: { ms: 30, says: "B" } });
    const got = w.run();
    await vi.advanceTimersByTimeAsync(60);
    expect(await got).toBe("B");
  });

  it("is null when none has one, and nobody waits past the deadline", async () => {
    const bad = world({ a: { ms: 20, says: null }, b: { ms: 20, says: new Error("net") } });
    const got = bad.run();
    await vi.advanceTimersByTimeAsync(50);
    expect(await got).toBeNull();
    expect(bad.asked).toEqual(["a", "b"]);
  });
});
