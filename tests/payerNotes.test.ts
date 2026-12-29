import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Movement } from "@secondts/bark";
import type { PaymentToFind } from "../src/lib/chat/chatProtocol";
import { importCertKey, newCertKey, signNameCert, type NameCert } from "../src/lib/names/nameCert";
import {
  clearPayers,
  dropUntold,
  dueToFind,
  findPayerNames,
  leavePayerNotes,
  LISTEN_MS,
  loadPayers,
  PAYERS_KEY,
  payerOf,
  rememberPaid,
  type PayerDeps,
} from "../src/lib/names/payerNotes";
import { clearOwnCert, ownCert, ownCertEra, registryKey, storeOwnCert } from "../src/lib/names/ownCert";
import { paymentPerson } from "../src/lib/names/paymentPerson";

const NOW = Date.UTC(2026, 11, 27, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ALICE = "a1".repeat(32);
const BOB = "b0".repeat(32);
const ADDRESS = `ark1${"q".repeat(120)}`;

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

const move = (id: number, o: Partial<Movement> = {}): Movement =>
  ({
    id,
    status: "successful",
    subsystemName: "bark.arkoor",
    subsystemKind: "receive",
    effectiveBalanceSats: 1000,
    intendedBalanceSats: 1000,
    inputVtxoIds: [],
    outputVtxoIds: [`coin${id}:0`],
    sentToAddresses: [],
    receivedOnAddresses: [],
    metadataJson: "{}",
    createdAt: new Date(NOW - MIN).toISOString(),
    ...o,
  }) as Movement;

const sent = (id: number, o: Partial<Movement> = {}) => move(id, { effectiveBalanceSats: -1000, inputVtxoIds: ["in:0"], subsystemKind: "send", ...o });

let storage: Storage;
let now: number;
let registry: { privateJwk: JsonWebKey; publicKey: string };
let cert: NameCert;

const sign = async (c: Partial<NameCert> = {}, by = registry) =>
  signNameCert(await importCertKey(by.privateJwk), { name: "alice", address: ADDRESS, chatPubkey: ALICE, exp: NOW / 1000 + 20 * 86400, ...c });

function deps(o: Partial<PayerDeps> = {}): PayerDeps {
  return {
    wallet: {
      spentCoinSecrets: async (ids) => ids.map((i) => `secret-of-${i}`),
      receivedCoinSecrets: async (ids) => ids.map((i) => [`a-${i}`, `b-${i}`]),
    },
    leave: vi.fn(async () => 1),
    find: vi.fn(async (payments: PaymentToFind[]) => ({ asked: 3, payers: payments.map(() => null) })),
    myPubkey: BOB,
    myCert: async () => cert,
    registryKeys: () => [registry.publicKey],
    telling: () => true,
    stopped: () => false,
    now: () => now,
    storage,
    ...o,
  };
}

const found = (c: unknown, from = ALICE) => vi.fn(async (p: PaymentToFind[]) => ({ asked: 3, payers: p.map(() => ({ from, cert: JSON.stringify(c) })) }));

beforeEach(async () => {
  storage = memory();
  now = NOW;
  registry ??= await newCertKey();
  cert = await sign();
});

describe("telling whom we paid", () => {
  it("leaves one envelope, under the coin that was spent, with our signed name", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps();
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).toHaveBeenCalledExactlyOnceWith(ALICE, "secret-of-in:0", JSON.stringify(cert));
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).toHaveBeenCalledTimes(1);
    expect(loadPayers(storage).out).toEqual([]);
  });

  it("waits for the payment to show up in the history", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps();
    await leavePayerNotes([], d);
    expect(d.leave).not.toHaveBeenCalled();
    expect(loadPayers(storage).out).toHaveLength(1);
  });

  it("says nothing for a payment that failed", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps();
    await leavePayerNotes([sent(7, { status: "failed" })], d);
    expect(d.leave).not.toHaveBeenCalled();
    expect(loadPayers(storage).out).toEqual([]);
  });

  it("says nothing once switched off, not even what was waiting", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const off = deps({ telling: () => false });
    await leavePayerNotes([sent(7)], off);
    const on = deps();
    await leavePayerNotes([sent(7)], on);
    expect(off.leave).not.toHaveBeenCalled();
    expect(on.leave).not.toHaveBeenCalled();
  });

  it("says nothing when switched off while the coins or the name are read", async () => {
    for (const on of ["coins", "name"]) {
      rememberPaid(7, ALICE, NOW, storage);
      let telling = true;
      const off = (when: string) => {
        if (when !== on) return;
        telling = false;
        dropUntold(storage);
      };
      const d = deps({
        telling: () => telling,
        wallet: { spentCoinSecrets: async () => (off("coins"), ["s"]), receivedCoinSecrets: async () => [] },
        myCert: async () => (off("name"), cert),
      });
      await leavePayerNotes([sent(7)], d);
      expect(d.leave).not.toHaveBeenCalled();
      // On again at once: what was dropped stays dropped.
      telling = true;
      await leavePayerNotes([sent(7)], d);
      expect(d.leave).not.toHaveBeenCalled();
    }
  });

  it("tries again later when no relay took it, and gives up after days", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps({ leave: vi.fn(async () => 0) });
    await leavePayerNotes([sent(7)], d);
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).toHaveBeenCalledTimes(1);
    now += MIN;
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).toHaveBeenCalledTimes(2);
    now += 4 * DAY;
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).toHaveBeenCalledTimes(2);
    expect(loadPayers(storage).out).toEqual([]);
  });

  it("waits for coins that cannot be read yet, and says when to come back", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    let readable = false;
    const d = deps({ wallet: { spentCoinSecrets: async (ids) => ids.map((i) => (readable ? `secret-of-${i}` : null)), receivedCoinSecrets: async () => [] } });
    expect(await leavePayerNotes([sent(7, { status: "pending" })], d)).toBe(NOW + MIN / 2);
    now += MIN / 2;
    readable = true;
    expect(await leavePayerNotes([sent(7)], d)).toBeNull();
    expect(d.leave).toHaveBeenCalledTimes(1);
  });

  it("forgets what waits when the switch goes off, with the chat closed too", () => {
    rememberPaid(7, ALICE, NOW, storage);
    dropUntold(storage);
    expect(loadPayers(storage).out).toEqual([]);
  });

  it("keeps a payment that comes in while the relays are asked", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps({ leave: vi.fn(async () => (rememberPaid(8, ALICE, NOW, storage), 1)) });
    await leavePayerNotes([sent(7)], d);
    expect(loadPayers(storage).out.map((o) => o.movement)).toEqual([8]);
  });

  it("does not send without a signed name", async () => {
    rememberPaid(7, ALICE, NOW, storage);
    const d = deps({ myCert: async () => null });
    await leavePayerNotes([sent(7)], d);
    expect(d.leave).not.toHaveBeenCalled();
    expect(loadPayers(storage).out).toHaveLength(1);
  });
});

describe("finding who paid", () => {
  it("shows the signed name of who left the envelope", async () => {
    const d = deps({ find: found(cert) });
    await findPayerNames([move(1)], d);
    expect(d.find).toHaveBeenCalledExactlyOnceWith([{ secrets: ["a-coin1:0", "b-coin1:0"], at: NOW - MIN }], LISTEN_MS, [registry.publicKey]);
    const payer = payerOf(move(1), loadPayers(storage).by);
    expect(payer).toMatchObject({ name: "alice", address: ADDRESS, chatPubkey: ALICE });
    expect(paymentPerson(move(1), undefined, {}, storage, payer)).toEqual({ title: "@alice", handle: "alice", seed: ADDRESS, peer: undefined });
    expect(paymentPerson(move(1), undefined, { [ALICE]: { pubkey: ALICE, accepted: true, nickname: "Ála" } }, storage, payer)).toMatchObject({
      title: "Ála",
      peer: ALICE,
    });
    // Asked once: a known payment is never looked up again.
    now += 30 * DAY;
    expect(await findPayerNames([move(1)], d)).toBeNull();
    expect(d.find).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a name somebody else's key signed", async () => ({ c: await sign({}, await newCertKey()) })],
    ["a true name in an envelope written by another key", async () => ({ c: cert, from: "ee".repeat(32) })],
    ["a changed name", async () => ({ c: { ...cert, name: "bank" } })],
    ["one that had run out before the payment", async () => ({ c: await sign({ exp: NOW / 1000 - 3600 }) })],
    ["our own", async () => ({ c: await sign({ chatPubkey: BOB }), from: BOB })],
    ["rubbish", async () => ({ c: { name: 1 } })],
  ])("does not believe %s", async (_what, make) => {
    const { c, from } = (await make()) as { c: unknown; from?: string };
    await findPayerNames([move(1)], deps({ find: found(c, from) }));
    expect(loadPayers(storage).by).toEqual({});
  });

  it("believes a name by any of the keys it has", async () => {
    await findPayerNames([move(1)], deps({ find: found(cert), registryKeys: () => [`04${"11".repeat(64)}`, registry.publicKey] }));
    expect(payerOf(move(1), loadPayers(storage).by)?.name).toBe("alice");
  });

  it("does not spend a look before it has a key", async () => {
    const d = deps({ find: found(cert), registryKeys: () => [] });
    expect(await findPayerNames([move(1)], d)).toBeNull();
    expect(d.find).not.toHaveBeenCalled();
    expect(loadPayers(storage).looked).toEqual({});
  });

  it("looks a few more times, then lets it be", async () => {
    const d = deps();
    const m = move(1);
    let looks = 0;
    let next: number | null = 0;
    while (next !== null && looks < 20) {
      now = Math.max(now, next);
      next = await findPayerNames([m], d);
      looks++;
    }
    expect(d.find).toHaveBeenCalledTimes(5);
    expect(now - NOW).toBeLessThan(4 * DAY);
    // Only the first ones wait for an envelope on its way.
    expect((d.find as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual([LISTEN_MS, LISTEN_MS, 0, 0, 0]);
  });

  it("does not count a look when no relay answered", async () => {
    const d = deps({ find: vi.fn(async (p: PaymentToFind[]) => ({ asked: 0, payers: p.map(() => null) })) });
    expect(await findPayerNames([move(1)], d)).toBe(NOW + MIN);
    expect(loadPayers(storage).looked["coin1:0"].tries).toBe(0);
  });

  it("asks only about Ark payments that came in lately", () => {
    const h = [
      move(1),
      sent(2),
      move(3, { subsystemName: "bark.round" }),
      move(4, { status: "failed" }),
      move(5, { createdAt: new Date(NOW - 31 * DAY).toISOString() }),
      move(6, { createdAt: new Date(NOW - 2 * DAY).toISOString() }),
      move(7, { outputVtxoIds: [] }),
    ];
    expect(dueToFind(h, { by: {}, looked: {} }, NOW).map((m) => m.id)).toEqual([1, 6]);
  });

  it("asks about a long history in parts, the newest first", async () => {
    const h = Array.from({ length: 45 }, (_, i) => move(i, { createdAt: new Date(NOW - (i + 1) * HOUR).toISOString() }));
    const d = deps();
    await findPayerNames(h, d);
    await findPayerNames(h, d);
    const calls = (d.find as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as PaymentToFind[]).map((p) => p.secrets));
    expect(calls.map((c) => c.length)).toEqual([20, 20]);
    expect(calls[0][0]).toEqual(["a-coin0:0", "b-coin0:0"]);
    expect(calls[1][0]).toEqual(["a-coin20:0", "b-coin20:0"]);
  });

  it("asks no relay about a coin it cannot read, and lets it be after a few tries", async () => {
    let readable = false;
    const receivedCoinSecrets = async (ids: string[]) => ids.map((i) => (readable ? [`a-${i}`] : []));
    const d = deps({ wallet: { spentCoinSecrets: async () => [], receivedCoinSecrets }, find: found(cert) });
    now = (await findPayerNames([move(1)], d))!;
    expect(d.find).not.toHaveBeenCalled();
    readable = true;
    await findPayerNames([move(1)], d);
    expect(payerOf(move(1), loadPayers(storage).by)?.name).toBe("alice");
    readable = false;
    for (let next: number | null = 0, n = 0; next !== null; n++) {
      expect(n).toBeLessThan(6);
      next = await findPayerNames([move(2)], d);
      if (next !== null) now = Math.max(now, next);
    }
  });

  it("writes nothing back once the wallet is erased", async () => {
    const d = deps({ find: vi.fn(async (p: PaymentToFind[]) => (clearPayers(storage), found(cert)(p))) });
    expect(await findPayerNames([move(1)], d)).toBeNull();
    expect(storage.getItem(PAYERS_KEY)).toBeNull();
    rememberPaid(7, ALICE, NOW, storage);
    await leavePayerNotes([sent(7)], deps({ leave: vi.fn(async () => (clearPayers(storage), 1)) }));
    expect(storage.getItem(PAYERS_KEY)).toBeNull();
  });

  it("asks no relay once erased or taken over while the coins were read", async () => {
    let stopped = false;
    for (const end of [() => clearPayers(storage), () => void (stopped = true)]) {
      const d = deps({ stopped: () => stopped, wallet: { spentCoinSecrets: async () => [], receivedCoinSecrets: async () => (end(), [["a"]]) } });
      expect(await findPayerNames([move(1)], d)).toBeNull();
      expect(d.find).not.toHaveBeenCalled();
    }
  });

  it("counts no look for a run another one took over", async () => {
    let stopped = false;
    const d = deps({ stopped: () => stopped, find: vi.fn(async (p: PaymentToFind[]) => ((stopped = true), { asked: 3, payers: p.map(() => null) })) });
    await findPayerNames([move(1)], d);
    expect(loadPayers(storage).looked).toEqual({});
  });

  it("keeps what it found while the storage is full, and writes it once it can", async () => {
    const setItem = storage.setItem;
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    await findPayerNames([move(1)], deps({ find: found(cert) }));
    rememberPaid(7, ALICE, NOW, storage);
    expect(payerOf(move(1), loadPayers(storage).by)?.name).toBe("alice");
    expect(loadPayers(storage).out).toHaveLength(1);
    storage.setItem = setItem;
    rememberPaid(8, ALICE, NOW, storage);
    const written = JSON.parse(storage.getItem(PAYERS_KEY)!) as ReturnType<typeof loadPayers>;
    expect(payerOf(move(1), written.by)?.name).toBe("alice");
    expect(written.out.map((o) => o.movement)).toEqual([7, 8]);
  });

  it("comes to rest with more payments than it holds, named or not", async () => {
    const many = Array.from({ length: 620 }, (_, i) => move(i, { createdAt: new Date(NOW - HOUR - i * MIN).toISOString() }));
    for (const find of [found(cert), deps().find]) {
      storage = memory();
      const d = deps({ find });
      for (let i = 0; i < 40; i++) await findPayerNames(many, d);
      expect(dueToFind(many, loadPayers(storage), now)).toEqual([]);
      expect(await findPayerNames(many, d)).not.toBe(0);
    }
  });

  it("asks about payments of many coins in parts", async () => {
    const h = [1, 2, 3, 4].map((i) => move(i, { outputVtxoIds: Array.from({ length: 20 }, (_, c) => `coin${i}:${c}`) }));
    const d = deps({ wallet: { spentCoinSecrets: async () => [], receivedCoinSecrets: async (ids) => ids.map((i) => [`a-${i}`, `b-${i}`, `c-${i}`]) } });
    await findPayerNames(h, d);
    const labels = (d.find as ReturnType<typeof vi.fn>).mock.calls[0][0].flatMap((p: PaymentToFind) => p.secrets);
    expect(labels).toHaveLength(120);
    expect(await findPayerNames(h, d)).toBeLessThanOrEqual(NOW + 2 * MIN);
    expect(Object.keys(loadPayers(storage).looked)).toHaveLength(4);
  });

  it("starts clean from whatever is in the storage", () => {
    for (const bad of ["{", "[]", "1", '{"out":5,"by":[],"looked":null}', '{"out":[null,{"movement":"x"}]}']) {
      storage.setItem(PAYERS_KEY, bad);
      expect(loadPayers(storage)).toEqual({ out: [], by: {}, looked: {} });
    }
  });
});

describe("the own signed name", () => {
  it("is kept from the registry's answer and used while it lasts", () => {
    storeOwnCert({ cert, certKey: registry.publicKey }, ownCertEra(), storage);
    expect(ownCert(ALICE, NOW, storage)).toEqual(cert);
    expect(registryKey(storage)).toBe(registry.publicKey);
    // Another chat key, or about to run out.
    expect(ownCert(BOB, NOW, storage)).toBeNull();
    expect(ownCert(ALICE, cert.exp * 1000 - HOUR, storage)).toBeNull();
    storeOwnCert(null, ownCertEra(), storage);
    expect(ownCert(ALICE, NOW, storage)).toBeNull();
    expect(registryKey(storage)).toBe(registry.publicKey);
  });

  it("does not come back with an answer from before it was given up", () => {
    const era = ownCertEra();
    clearOwnCert(storage);
    storeOwnCert({ cert, certKey: registry.publicKey }, era, storage);
    expect(ownCert(ALICE, NOW, storage)).toBeNull();
  });
});
