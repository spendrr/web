// Who paid, as the chat worker finds it: notes somebody else put under the same label must not hide the real one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { importCertKey, newCertKey, signNameCert } from "../src/lib/names/nameCert";
import { KIND_CHAT, KIND_DM_RELAYS, publicKeyOf, signEvent } from "../src/lib/chat/nostr";
import { PAYER_RELAYS, sealPayerNote } from "../src/lib/chat/payerNote";
import { CHAT_EXTRA_RELAYS, CHAT_INDEX_RELAYS } from "../src/lib/chat/relays";
import type { FoundPayers } from "../src/lib/chat/chatProtocol";

const key = (n: number) => new Uint8Array(32).fill(n);
const [bob, alice, eve] = [key(7), key(2), key(3)];
const COIN = "5a".repeat(32);
const AT = Date.now();
let served: unknown[] = [];
let auth: string[] = [];
// What a relay holds under kind 10050: where somebody reads their messages.
let inbox: unknown = null;
let opened: string[] = [];

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    opened.push(url);
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify(["AUTH", "challenge"]) });
    });
  }
  send(raw: string) {
    const f = JSON.parse(raw) as unknown[];
    if (f[0] === "AUTH") auth.push(this.url);
    if (f[0] === "REQ" && (f[2] as { kinds: number[] }).kinds[0] === KIND_DM_RELAYS) {
      if (inbox) this.onmessage?.({ data: JSON.stringify(["EVENT", f[1], inbox]) });
      this.onmessage?.({ data: JSON.stringify(["EOSE", f[1]]) });
    }
    if (f[0] !== "REQ" || !PAYER_RELAYS.includes(this.url)) return;
    for (const e of served) this.onmessage?.({ data: JSON.stringify(["EVENT", f[1], e]) });
    this.onmessage?.({ data: JSON.stringify(["EOSE", f[1]]) });
  }
  addEventListener() {}
  close() {}
}

afterEach(() => vi.unstubAllGlobals());

async function start() {
  vi.resetModules();
  const posted: { type: string; ok?: boolean; value?: unknown }[] = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("self", { postMessage: (m: never) => void posted.push(m), addEventListener: () => {} });
  const { handleChatRequest } = await import("../src/lib/chat/chatWorkerImpl");
  const channel = new MessageChannel();
  handleChatRequest({ type: "init", keyPort: channel.port2, since: 0, nostrApps: false });
  channel.port1.postMessage(bob.slice());
  await vi.waitFor(() => expect(posted.some((m) => m.type === "ready")).toBe(true));
  const stop = () => {
    channel.port1.close();
    handleChatRequest({ type: "lock" });
  };
  return { handleChatRequest, posted, stop };
}

async function find(events: unknown[], keys: string[]): Promise<FoundPayers> {
  served = events;
  const { handleChatRequest, posted, stop } = await start();
  handleChatRequest({ type: "findPayers", reqId: 1, payments: [{ secrets: [COIN], at: AT }], listenMs: 0, keys });
  await vi.waitFor(() => expect(posted.some((m) => m.type === "result")).toBe(true));
  stop();
  return posted.find((m) => m.type === "result")!.value as FoundPayers;
}

describe("finding a payer in the chat worker", () => {
  it("gives the signed name, whatever else lies under the same label and first", async () => {
    const registry = await newCertKey();
    const sign = async (who: Uint8Array, by = registry) =>
      JSON.stringify(await signNameCert(await importCertKey(by.privateJwk), { name: "alice", address: `ark1${"q".repeat(120)}`, chatPubkey: publicKeyOf(who), exp: Math.floor(AT / 1000) + 86400 * 20 }));
    const real = await sign(alice);
    const note = (cert: string, who: Uint8Array) => sealPayerNote(COIN, publicKeyOf(bob), cert, who);
    const junk = [
      note("rubbish", eve),
      note(real, eve), // Alice's name in somebody else's note
      note(await sign(eve, await newCertKey()), eve), // signed by nobody we know
      { id: 1, tags: { find: 1 } },
      { ...note(real, alice), sig: "00".repeat(64) },
    ];
    expect((await find(junk, [registry.publicKey])).payers).toEqual([null]);
    expect((await find([...junk, note(real, alice)], [registry.publicKey])).payers).toEqual([{ from: publicKeyOf(alice), cert: real }]);
  });

  it("the chat key is never shown to a relay the envelopes go over, not even to write to somebody who reads there", async () => {
    const elsewhere = CHAT_EXTRA_RELAYS.find((u) => !PAYER_RELAYS.includes(u) && !CHAT_INDEX_RELAYS.includes(u))!;
    const theirs = [PAYER_RELAYS[0], elsewhere];
    inbox = signEvent({ kind: KIND_DM_RELAYS, created_at: Math.floor(AT / 1000), tags: theirs.map((u) => ["relay", u]), content: "" }, eve);
    auth = [];
    opened = [];
    const { handleChatRequest, stop } = await start();
    handleChatRequest({ type: "send", reqId: 2, to: publicKeyOf(eve), kind: KIND_CHAT, content: "hi", tags: [] });
    await vi.waitFor(() => expect(auth).toContain(elsewhere));
    await vi.waitFor(() => expect(opened).toContain(PAYER_RELAYS[0]));
    await new Promise((r) => setTimeout(r, 20));
    stop();
    expect(auth.filter((u) => PAYER_RELAYS.includes(u))).toEqual([]);
  });
});
