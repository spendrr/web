// What arrives between the worker's "ready" and the end of loading the stored
// history must still be shown: the worker hands each message over only once.
import { beforeEach, expect, test, vi } from "vitest";
import type { ChatEvent } from "../src/lib/chat/chatProtocol";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});
vi.stubGlobal("window", globalThis);

let emit: (e: ChatEvent) => void = () => {};
vi.stubGlobal(
  "Worker",
  class {
    onmessage: ((e: { data: ChatEvent }) => void) | null = null;
    onerror: unknown = null;
    constructor() {
      emit = (data) => this.onmessage?.({ data });
    }
    postMessage() {}
    terminate() {}
  },
);

// IndexedDB that needs 50 ms to open, like a device with a stored history.
const request = (result: unknown, ms = 0) => {
  const r: { result: unknown; onsuccess?: () => void } = { result };
  setTimeout(() => r.onsuccess?.(), ms);
  return r;
};
const objectStore = () => ({
  getAll: () => request([]),
  put: () => request(undefined),
  delete: () => request(undefined),
  get: () => request(undefined),
});
vi.stubGlobal("indexedDB", { open: () => request({ transaction: () => ({ objectStore }), close() {} }, 50) });

vi.mock("../src/lib/wallet/bark", () => ({ deliverChatKey: async () => {} }));
vi.mock("../src/lib/names/names", () => ({
  fetchMyName: async () => null,
  lookupName: async () => ({ kind: "error" }),
  publishChatPubkey: async () => ({ ok: false }),
}));

const chat = await import("../src/lib/chat/chatClient");
const { makeRumor, publicKeyOf } = await import("../src/lib/chat/nostr");
const me = publicKeyOf(new Uint8Array(32).fill(1));
const peer = publicKeyOf(new Uint8Array(32).fill(2));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const onControl = vi.fn();
chat.setChatPushHooks({
  onReady() {},
  onStop() {},
  onContactsChanged() {},
  onControl,
  onHeard() {},
  onDelivered() {},
});

async function startUntilLoading() {
  await chat.startChat({} as never);
  const storeKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  emit({ type: "ready", pubkey: me, storeKey });
  await wait(10);
  expect(chat.getChatState().status).toBe("starting");
}

beforeEach(() => {
  chat.stopChat();
  onControl.mockClear();
});

test("messages and push controls from before the history is loaded are kept", async () => {
  await startUntilLoading();
  emit({ type: "rumor", rumor: makeRumor(peer, 14, "early", [["p", me]]) });
  emit({ type: "control", from: peer, content: "c", createdAt: 1 });
  await wait(120);
  emit({ type: "rumor", rumor: makeRumor(peer, 14, "late", [["p", me]]) });
  await wait(30);
  expect(chat.getChatState().messages.map((m) => m.text)).toEqual(["early", "late"]);
  expect(onControl).toHaveBeenCalledExactlyOnceWith(peer, "c", 1);
});

test("a stop drops what was waiting: it belongs to that identity", async () => {
  await startUntilLoading();
  emit({ type: "rumor", rumor: makeRumor(peer, 14, "old", [["p", me]]) });
  chat.stopChat();
  await startUntilLoading();
  await wait(120);
  expect(chat.getChatState().status).toBe("ready");
  expect(chat.getChatState().messages).toEqual([]);
});
