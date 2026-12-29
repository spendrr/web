// Who paid, as the chat worker finds it: notes somebody else put under the same label must not hide the real one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { importCertKey, newCertKey, signNameCert } from "../src/lib/names/nameCert";
import { publicKeyOf } from "../src/lib/chat/nostr";
import { PAYER_RELAYS, sealPayerNote } from "../src/lib/chat/payerNote";
import type { FoundPayers } from "../src/lib/chat/chatProtocol";

const key = (n: number) => new Uint8Array(32).fill(n);
const [bob, alice, eve] = [key(7), key(2), key(3)];
const COIN = "5a".repeat(32);
const AT = Date.now();
let served: unknown[] = [];
const auth: string[] = [];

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
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify(["AUTH", "challenge"]) });
    });
  }
  send(raw: string) {
    const f = JSON.parse(raw) as unknown[];
    if (f[0] === "AUTH") auth.push(this.url);
    if (f[0] !== "REQ" || !PAYER_RELAYS.includes(this.url)) return;
    for (const e of served) this.onmessage?.({ data: JSON.stringify(["EVENT", f[1], e]) });
    this.onmessage?.({ data: JSON.stringify(["EOSE", f[1]]) });
  }
  addEventListener() {}
  close() {}
}

afterEach(() => vi.unstubAllGlobals());

async function find(events: unknown[], keys: string[]): Promise<FoundPayers> {
  served = events;
  vi.resetModules();
  const posted: { type: string; ok?: boolean; value?: unknown }[] = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("self", { postMessage: (m: never) => void posted.push(m), addEventListener: () => {} });
  const { handleChatRequest } = await import("../src/lib/chat/chatWorkerImpl");
  const channel = new MessageChannel();
  handleChatRequest({ type: "init", keyPort: channel.port2, since: 0, nostrApps: false });
  channel.port1.postMessage(bob.slice());
  await vi.waitFor(() => expect(posted.some((m) => m.type === "ready")).toBe(true));
  handleChatRequest({ type: "findPayers", reqId: 1, payments: [{ secrets: [COIN], at: AT }], listenMs: 0, keys });
  await vi.waitFor(() => expect(posted.some((m) => m.type === "result")).toBe(true));
  channel.port1.close();
  handleChatRequest({ type: "lock" });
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

  it("the chat key is never shown to a relay the envelopes go over", () => {
    expect(auth.filter((u) => PAYER_RELAYS.includes(u))).toEqual([]);
  });
});
