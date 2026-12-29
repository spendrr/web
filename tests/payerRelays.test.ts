import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchEnvelopes, leaveEnvelope } from "../src/lib/chat/payerRelays";
import type { NostrEvent } from "../src/lib/chat/nostr";

type Behaviour = (frame: unknown[], reply: (f: unknown[]) => void, socket: FakeSocket) => void;
const relays: Record<string, Behaviour | "down" | "never"> = {};
let sockets: FakeSocket[] = [];

class FakeSocket {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
    if (relays[url] !== "never") queueMicrotask(() => (relays[url] === "down" ? this.onerror?.() : this.onopen?.()));
  }
  send(data: string): void {
    const b = relays[this.url];
    if (typeof b === "function") b(JSON.parse(data) as unknown[], (f) => this.onmessage?.({ data: JSON.stringify(f) }), this);
  }
  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

const event = { id: "ab", tags: [["p", "x"]] } as unknown as NostrEvent;
const setup = (r: Record<string, Behaviour | "down" | "never">) => {
  for (const k of Object.keys(relays)) delete relays[k];
  Object.assign(relays, r);
  sockets = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  return Object.keys(r);
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("leaving an envelope", () => {
  it("counts the relays that took it and closes every connection", async () => {
    const urls = setup({
      yes: (f, reply) => reply(["OK", (f[1] as NostrEvent).id, true, ""]),
      no: (f, reply) => reply(["OK", (f[1] as NostrEvent).id, false, "blocked"]),
      gone: (_f, _r, s) => s.close(),
      down: "down",
    });
    expect(await leaveEnvelope(event, urls)).toBe(1);
    expect(sockets.filter((s) => s.url !== "down").every((s) => s.closed)).toBe(true);
  });

  it("gives up on a relay that never answers", async () => {
    vi.useFakeTimers();
    const urls = setup({ silent: () => {} });
    const n = leaveEnvelope(event, urls);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await n).toBe(0);
  });
});

describe("looking for envelopes", () => {
  it("asks for the labels and nothing about who asks", async () => {
    let asked: unknown[] = [];
    const urls = setup({ a: (f, reply) => ((asked = f), reply(["EOSE", "p"])) });
    expect(await fetchEnvelopes(["l1", "l2"], 0, () => false, urls)).toBe(1);
    expect(asked).toEqual(["REQ", "p", { kinds: [1059], "#p": ["l1", "l2"] }]);
  });

  it("stops everywhere as soon as one relay had it all", async () => {
    const urls = setup({ a: (_f, reply) => reply(["EVENT", "p", event]), slow: () => {} });
    const got: unknown[] = [];
    expect(await fetchEnvelopes(["l"], 20_000, (e) => got.push(e) > 0, urls)).toBeGreaterThan(0);
    expect(got).toEqual([event]);
    expect(sockets.every((s) => s.closed)).toBe(true);
  });

  it("does not wait for a relay that is still connecting, nor stop for something that is no answer", async () => {
    const urls = setup({
      a: (_f, reply) => {
        reply(["EVENT", "p", { ...event, id: "junk" }]);
        reply(["EVENT", "p", event]);
        reply(["EOSE", "p"]);
      },
      connecting: "never",
    });
    const got: string[] = [];
    // The check of each takes its time, as a signature does.
    const run = fetchEnvelopes(["l"], 20_000, async (e) => (await Promise.resolve(), got.push((e as NostrEvent).id), (e as NostrEvent).id === "ab"), urls);
    expect(await run).toBe(1);
    expect(got).toEqual(["junk", "ab"]);
  });

  it("waits for one still on its way", async () => {
    vi.useFakeTimers();
    let push: (f: unknown[]) => void = () => {};
    const urls = setup({ a: (_f, reply) => ((push = reply), reply(["EOSE", "p"])) });
    const got: unknown[] = [];
    const run = fetchEnvelopes(["l"], 20_000, (e) => got.push(e) > 0, urls);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(got).toHaveLength(0);
    push(["EVENT", "p", event]);
    expect(await run).toBe(1);
    expect(got).toHaveLength(1);
  });

  it("says when nobody was asked", async () => {
    vi.useFakeTimers();
    const urls = setup({ down: "down", silent: () => {}, refuses: (_f, reply) => reply(["CLOSED", "p", "auth-required: x"]) });
    const run = fetchEnvelopes(["l"], 0, () => false, urls);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(0);
  });

  it("junk under one label does not hide what is under another", async () => {
    const other = { id: "cd", tags: [["p", "y"]] };
    const urls = setup({
      a: (_f, reply) => {
        for (let i = 0; i < 300; i++) reply(["EVENT", "p", event]);
        reply(["EVENT", "p", other]);
        reply(["EOSE", "p"]);
      },
    });
    const got = new Set<string>();
    expect(await fetchEnvelopes(["x", "y"], 0, (e) => (got.add((e as NostrEvent).id), false), urls)).toBe(1);
    expect([...got]).toEqual(["ab", "cd"]);
  });

  it("does not let one relay flood it", async () => {
    let n = 0;
    const urls = setup({
      a: (_f, reply) => {
        for (let i = 0; i < 1000; i++) reply(["EVENT", "p", event]);
        for (let i = 0; i < 5000; i++) reply(["EVENT", "p", { id: "e", tags: [["p", `l${i}`]] }]);
      },
    });
    // Not an answer: it was left before it got to the end.
    expect(await fetchEnvelopes(["l"], 0, () => (n++, false), urls)).toBe(0);
    expect(n).toBeLessThanOrEqual(1000);
  });
});
