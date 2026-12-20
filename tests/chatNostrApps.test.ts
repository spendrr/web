// A new wallet must not show up on public relays unless its owner asked for it.
import { describe, expect, it, vi } from "vitest";

const sent: { kind: number; tags: string[][] }[] = [];

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    const frame = JSON.parse(raw);
    if (frame[0] === "EVENT") sent.push(frame[1]);
  }
  addEventListener() {}
  close() {}
}

async function startWith(nostrApps: boolean) {
  sent.length = 0;
  vi.resetModules();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("self", { postMessage: () => {}, addEventListener: () => {} });
  const { handleChatRequest } = await import("../src/lib/chat/chatWorkerImpl");
  const channel = new MessageChannel();
  handleChatRequest({ type: "init", keyPort: channel.port2, since: 0, nostrApps });
  channel.port1.postMessage(new Uint8Array(32).fill(7));
  await new Promise((r) => setTimeout(r, 100));
  channel.port1.close();
  handleChatRequest({ type: "lock" });
  return sent.filter((e) => e.kind === 10050 || e.kind === 0);
}

describe("Nostr apps switch", () => {
  it("publishes nothing about a wallet by default", async () => {
    expect(await startWith(false)).toEqual([]);
  });

  it("publishes the DM relay list when turned on", async () => {
    const events = await startWith(true);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.kind === 10050 && e.tags.length > 0)).toBe(true);
  });
});
