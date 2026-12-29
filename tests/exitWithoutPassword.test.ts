// An exit in a wallet that has no password: what the worker lets through on a confirmation alone, and how the
// destination stays protected without a password to key its tag.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyWalletCall, EXIT_WITHOUT_PASSWORD_METHODS, exitWithoutPassword, WALLET_ALWAYS_AUTH_METHODS, WALLET_SEND_METHODS } from "../src/lib/wallet/walletSpendPolicy";
import type { WalletClient } from "../src/lib/wallet/bark";
import type { CallAuth } from "../src/lib/wallet/walletSession";

const NO_PASSWORD = { noPassword: true };

describe("the worker's rule", () => {
  it("only for the steps of an exit, all of which need the password otherwise", () => {
    for (const m of EXIT_WITHOUT_PASSWORD_METHODS) {
      expect(exitWithoutPassword(m, NO_PASSWORD, false)).toBe(true);
      expect(WALLET_ALWAYS_AUTH_METHODS.has(m)).toBe(true);
      expect(classifyWalletCall(m, []).kind).toBe("needs-auth");
    }
    for (const m of [...WALLET_SEND_METHODS, "startExitForEntireWallet", "offboardAll", "balance", "constructor"]) {
      expect(exitWithoutPassword(m, NO_PASSWORD, false)).toBe(false);
    }
  });

  it("never in a session opened with the password, whatever the message says", () => {
    for (const m of EXIT_WITHOUT_PASSWORD_METHODS) expect(exitWithoutPassword(m, NO_PASSWORD, true)).toBe(false);
  });

  it("only when it is said outright", () => {
    for (const auth of [undefined, null, true, "x", {}, { noPassword: false }, { noPassword: "yes" }, { vault: {}, password: "" }]) {
      expect(exitWithoutPassword("cancelExit", auth, false)).toBe(false);
    }
  });
});

// The device key store is IndexedDB, which node does not have: one key is enough here.
const idb = new Map<string, unknown>();
function fakeIndexedDb() {
  const ask = (result: unknown) => {
    const r: Record<string, unknown> = { result };
    queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.());
    return r;
  };
  const db = {
    close() {},
    createObjectStore() {},
    transaction() {
      const tx: Record<string, unknown> = {
        objectStore: () => ({ put: (v: unknown, k: string) => void idb.set(k, v), get: (k: string) => ask(idb.get(k)) }),
      };
      queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
      return tx;
    },
  };
  return { open: () => ask(db), deleteDatabase: () => (idb.clear(), ask(undefined)) };
}

const ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const ATTACKER = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
const store = new Map<string, string>();

function wallet() {
  const auths: CallAuth[] = [];
  const calls: string[] = [];
  const client = {
    vtxos: async () => [{ id: "a:0", amountSats: 50_000, state: { type: "spendable" } }],
    pendingRoundInputVtxos: async () => [],
    pendingRoundStates: async () => [],
    withAuth: (auth: CallAuth) => {
      auths.push(auth);
      return {
        startExitForCoins: async (ids: string[]) => (calls.push("start"), { started: ids, skipped: [] }),
        cancelExit: async () => (calls.push("cancel"), { canceled: true }),
        drainExits: async ({ address }: { address: string }) => {
          calls.push(`drain ${address}`);
          throw new Error("stop here");
        },
      };
    },
  };
  return { client: client as unknown as WalletClient, auths, calls };
}

describe("exit actions without a password", () => {
  beforeEach(async () => {
    vi.resetModules();
    store.clear();
    idb.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("indexedDB", fakeIndexedDb());
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, localStorage }));
    const { createDeviceVault } = await import("../src/lib/vault/deviceVault");
    await createDeviceVault("test mnemonic");
  });

  it("starts, cancels and claims on the confirmation, to the address that was confirmed", async () => {
    const x = await import("../src/lib/exit/exitActions");
    const w = wallet();
    await x.startExit(w.client, null, ADDRESS, { includeInRound: false });
    await x.cancelExits(w.client, null, ["a:0"]);
    await expect(x.claimExits(w.client, null, ["a:0"], 50_000)).rejects.toThrow("stop here");
    expect(w.calls).toEqual(["start", "cancel", `drain ${ADDRESS}`]);
    expect(w.auths).toEqual([NO_PASSWORD, NO_PASSWORD, NO_PASSWORD]);
  });

  it("starts only the coins that were confirmed, or nothing at all", async () => {
    const x = await import("../src/lib/exit/exitActions");
    const w = wallet();
    const start = (confirmedIds: string[]) => x.startExit(w.client, null, ADDRESS, { includeInRound: false, confirmedIds });
    await expect(start([])).rejects.toThrow("coins-changed"); // a payment came in
    await expect(start(["a:0", "b:0"])).rejects.toThrow("coins-changed"); // a coin went away
    await expect(start(["b:0"])).rejects.toThrow("coins-changed"); // a refresh replaced it
    expect(w.calls).toEqual([]);
    await start(["a:0"]);
    expect(w.calls).toEqual(["start"]);
  });

  it("refuses an address rewritten in storage, one without its tag, and a tag that is somebody else's", async () => {
    const x = await import("../src/lib/exit/exitActions");
    const e = await import("../src/lib/exit/emergencyExit");
    const w = wallet();
    await x.saveExitDestination(ADDRESS, null);
    const tag = e.getExitDestinationTag()!;
    e.setExitDestinationAddress(ATTACKER);
    await expect(x.claimExits(w.client, null, ["a:0"], 1)).rejects.toThrow("address-mismatch");
    // The vault's own ciphertext is sealed with the same key, but is no tag.
    const v = JSON.parse(store.get("btc-wallet-device-vault")!) as { ivB64: string; cipherB64: string };
    e.setExitDestinationAddress("test mnemonic");
    e.setExitDestinationTag(`device-v1:${v.ivB64}.${v.cipherB64}`);
    await expect(x.claimExits(w.client, null, ["a:0"], 1)).rejects.toThrow("address-mismatch");
    e.setExitDestinationAddress(ADDRESS);
    e.clearExitDestinationTag();
    await expect(x.claimExits(w.client, null, ["a:0"], 1)).rejects.toThrow("unverified-address");
    e.setExitDestinationTag(tag);
    await expect(x.claimExits(w.client, null, ["a:0"], 1)).rejects.toThrow("stop here");
    expect(w.calls).toEqual([`drain ${ADDRESS}`]);
  });

  it("a wallet that has a password cannot go without it, and one with nothing at all neither", async () => {
    const x = await import("../src/lib/exit/exitActions");
    const { encryptMnemonic, saveVault } = await import("../src/lib/vault/crypto");
    const w = wallet();
    saveVault(await encryptMnemonic("test mnemonic", "pass"));
    await expect(x.startExit(w.client, null, ADDRESS, { includeInRound: false })).rejects.toThrow("wrong-password");
    store.clear();
    await expect(x.cancelExits(w.client, null, ["a:0"])).rejects.toThrow("no-vault");
    expect(w.auths).toEqual([]);
  });

  it("a password set while the exit runs takes the address over, but not a rewritten one", async () => {
    const x = await import("../src/lib/exit/exitActions");
    const e = await import("../src/lib/exit/emergencyExit");
    const { encryptMnemonic, saveVault, verifyValueTag } = await import("../src/lib/vault/crypto");
    const vault = await encryptMnemonic("test mnemonic", "pass");
    await x.saveExitDestination(ADDRESS, null);
    const tag = e.getExitDestinationTag()!;
    await e.adoptExitDestination("pass", vault);
    expect(await verifyValueTag(ADDRESS, e.getExitDestinationTag()!, "pass", vault)).toBe(true);
    saveVault(vault);
    const w = wallet();
    await expect(x.claimExits(w.client, "pass", ["a:0"], 1)).rejects.toThrow("stop here");
    expect(w.auths).toEqual([{ vault, password: "pass" }]);
    e.setExitDestinationAddress(ATTACKER);
    e.setExitDestinationTag(tag);
    await e.adoptExitDestination("pass", vault);
    expect(e.getExitDestinationAddress()).toBeNull();
  });
});
