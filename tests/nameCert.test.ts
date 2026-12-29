import { describe, expect, it } from "vitest";
import { certExpiry, importCertKey, NAME_CERT_LIFETIME_S, newCertKey, parseNameCert, signNameCert, verifyNameCert } from "../src/lib/names/nameCert";
import { NAME_QUARANTINE_MS, NameRegistryCore, type NameStorage } from "../worker/names";

class MemoryStorage implements NameStorage {
  readonly data = new Map<string, unknown>();
  puts: string[] = [];
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.puts.push(key);
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async list<T>(o: { prefix: string }): Promise<Map<string, T>> {
    return new Map([...this.data].filter(([k]) => k.startsWith(o.prefix)).sort() as [string, T][]);
  }
}

const NOW = Date.UTC(2026, 11, 27, 15, 30);
const ADDRESS = `ark1${"q".repeat(120)}`;
const MAILBOX = `02${"ab".repeat(32)}`;
const CHAT = "cd".repeat(32);

async function registry(storage = new MemoryStorage(), chat: string | null = CHAT) {
  const core = new NameRegistryCore(storage, () => NOW);
  await core.set({ name: "alice", mailboxId: MAILBOX, address: ADDRESS, allowNewName: true });
  if (chat) await core.setChatPubkey(MAILBOX, chat);
  return { core, storage };
}

describe("a name signed by the registry", () => {
  it("comes with the owner's own answer and checks out against the key in it", async () => {
    const { core } = await registry();
    const mine = (await core.mine(MAILBOX))!;
    const cert = parseNameCert(mine.cert)!;
    expect(cert).toMatchObject({ name: "alice", address: ADDRESS, chatPubkey: CHAT });
    expect(await verifyNameCert(cert, mine.certKey!)).toBe(true);
  });

  it("is refused after any change to it", async () => {
    const { core } = await registry();
    const { cert, certKey } = (await core.mine(MAILBOX))!;
    for (const change of [{ name: "bob" }, { address: `${ADDRESS}q` }, { chatPubkey: "ef".repeat(32) }, { exp: cert!.exp + 86400 }]) {
      expect(await verifyNameCert({ ...cert!, ...change }, certKey!)).toBe(false);
    }
    expect(await verifyNameCert(cert!, (await newCertKey()).publicKey)).toBe(false);
    expect(await verifyNameCert(cert!, "nonsense")).toBe(false);
  });

  it("cannot be read two ways by moving text between its fields", async () => {
    const k = await newCertKey();
    const cert = await signNameCert(await importCertKey(k.privateJwk), { name: "alice", address: ADDRESS, chatPubkey: CHAT, exp: 1_900_000_000 });
    expect(await verifyNameCert({ ...cert, name: `alice\n${ADDRESS}`, address: CHAT }, k.publicKey)).toBe(false);
    expect(parseNameCert({ ...cert, name: "alice\nx" })).toBeNull();
  });

  it("is not given for a name without a chat key", async () => {
    const { core, storage } = await registry(new MemoryStorage(), null);
    expect(await core.mine(MAILBOX)).toEqual({ name: "alice", address: ADDRESS, lnAddress: false });
    expect(storage.data.has("k:name-cert")).toBe(false);
  });

  it("keeps one key: across restarts, and when two answers race for the first one", async () => {
    const { core, storage } = await registry();
    const [a, b] = await Promise.all([core.mine(MAILBOX), core.mine(MAILBOX)]);
    const again = await new NameRegistryCore(storage, () => NOW).mine(MAILBOX);
    expect(new Set([a!.certKey, b!.certKey, again!.certKey]).size).toBe(1);
    expect(storage.puts.filter((k) => k === "k:name-cert")).toHaveLength(1);
  });

  it("never hands out the private half", async () => {
    const { core } = await registry();
    expect(JSON.stringify(await core.mine(MAILBOX))).not.toContain('"d"');
  });

  it("dies before a released name can go to somebody else, and only says the day", () => {
    expect(certExpiry(NOW) * 1000).toBeLessThanOrEqual(NOW + NAME_QUARANTINE_MS);
    expect(NAME_CERT_LIFETIME_S * 1000).toBeLessThanOrEqual(NAME_QUARANTINE_MS);
    expect(certExpiry(NOW)).toBe(certExpiry(NOW + 3 * 3600 * 1000));
    expect(certExpiry(NOW) % 86400).toBe(0);
  });

  it("still answers when signing fails", async () => {
    const storage = new MemoryStorage();
    const { core } = await registry(storage);
    storage.data.set("k:name-cert", { privateJwk: { kty: "EC" }, publicKey: "04" });
    expect(await core.mine(MAILBOX)).toMatchObject({ name: "alice", address: ADDRESS });
    expect((await core.mine(MAILBOX))!.cert).toBeUndefined();
  });
});
