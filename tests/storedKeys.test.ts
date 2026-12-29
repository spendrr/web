// The list of what is stored in the browser (storedKeys.ts) is complete, and a wallet reset leaves nothing of the
// wallet behind: neither its own settings nor whom it paid.
import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keyOwner, removeWalletKeys } from "../src/lib/vault/storedKeys";

// Strings that look like a stored key and are not one: event names, lock names, HKDF info strings, service worker
// caches, message types and databases that live only for one gift operation. A new one belongs here; a new stored key belongs in storedKeys.ts.
const NOT_STORED = new Set([
  "btc-wallet",
  "btc-wallet-backup-encryption-key-v1",
  "btc-wallet-backup-lookup-key-v1",
  "btc-wallet-backup-upload",
  "btc-wallet-backup-write-token-v1",
  "btc-wallet-gift-",
  "btc-wallet-gift-scan-",
  "btc-wallet-handle-change",
  "btc-wallet-signet",
  "btc-wallet-tell-name-change",
  "btc-wallet-vault-password-set",
  "spendrr-bark-record-mac-v1",
  "spendrr-bark-record-seal-v1",
  "spendrr-bump-commit-v1:",
  "spendrr-bump-sas-v2|",
  "spendrr-connectivity-change",
  "spendrr-device-value-tag-v1",
  "spendrr-dm",
  "spendrr-dmr-",
  "spendrr-exit",
  "spendrr-exit-hint",
  "spendrr-expiry",
  "spendrr-expiry-copy",
  "spendrr-img",
  "spendrr-limits-id-v1:",
  "spendrr-limits-key-v1",
  "spendrr-limits-v1:",
  "spendrr-live",
  "spendrr-name",
  "spendrr-name-cert-v1",
  "spendrr-notify-enabled",
  "spendrr-offline-running",
  "spendrr-offline-sync",
  "spendrr-open-chat",
  "spendrr-open-schedule",
  "spendrr-payment-hint",
  "spendrr-push-subscription-change",
  "spendrr-push-v1",
  "spendrr-receipt-key-v1",
  "spendrr-receipt-seal-v1",
  "spendrr-refresh",
  "spendrr-refresh-quarantine",
  "spendrr-remind-v1",
  "spendrr-safety-v1:",
  "spendrr-self",
  "spendrr-wallet-open",
  "spendrr:password-setup",
  "spendrr:seed-backup-changed",
]);

function namesInSource(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.endsWith("storedKeys.ts")) continue;
    // A template literal counts up to its first variable, comments do not.
    const code = readFileSync(`src/${file}`, "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
    for (const [, name] of code.matchAll(/["'`]((?:btc-wallet|spendrr)(?:[-:.|][^"'`$\s]*)?)(?=["'`$])/g)) found.set(name, file);
  }
  return found;
}

describe("storedKeys", () => {
  it("lists every stored name found in the source", () => {
    const names = namesInSource();
    expect(names.size).toBeGreaterThan(100);
    const unlisted = [...names].filter(
      ([name]) => !NOT_STORED.has(name) && keyOwner(name) === null && !/^spendrr(\.app|-?$|-(darek|wallet-log)-?.*)/.test(name),
    );
    expect(unlisted, "add it to src/lib/vault/storedKeys.ts (or to NOT_STORED here)").toEqual([]);
  });

  it("a whole name wins over a prefix", () => {
    expect(keyOwner("spendrr-chat-state-v1-ab12")).toBe("wallet");
    expect(keyOwner("spendrr-chat-enabled-v1")).toBe("device");
    expect(keyOwner("constructor")).toBeNull();
  });

  it("removes only what belongs to the wallet", () => {
    localStorage.clear();
    for (const k of ["btc-wallet-name-pins", "btc-wallet-backup-known-version:abc", "btc-wallet-theme", "btc-wallet-gift-scan", "foreign"]) {
      localStorage.setItem(k, "1");
    }
    removeWalletKeys();
    expect(localStorage.getItem("btc-wallet-name-pins")).toBeNull();
    expect(localStorage.getItem("btc-wallet-backup-known-version:abc")).toBeNull();
    for (const k of ["btc-wallet-theme", "btc-wallet-gift-scan", "foreign"]) expect(localStorage.getItem(k)).toBe("1");
  });
});

describe("clearAllLocalWalletState", () => {
  let deleted: string[];
  const databases = ["spendrr-chat-aaaa", "spendrr-chat-bbbb", "btc-wallet-gifts", "spendrr-limits-v1", "btc-wallet-quarantine"];

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    deleted = [];
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
      clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    });
    vi.stubGlobal("indexedDB", {
      databases: async () => databases.map((name) => ({ name })),
      deleteDatabase(name: string) {
        deleted.push(name);
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      open() {
        const req: { onerror?: () => void } = {};
        queueMicrotask(() => req.onerror?.());
        return req;
      },
    });
    return () => vi.unstubAllGlobals();
  });

  it("forgets whom the wallet paid, so the next one is not offered them", async () => {
    const pins = await import("../src/lib/names/namePins");
    const ln = await import("../src/lib/send/recentLnAddresses");
    pins.pinName("alice", "ark1alice");
    pins.logNamedPayment("alice", 1234);
    ln.logLnAddress("bob@example.com");
    expect(pins.pinnedNamesStartingWith("al")).toHaveLength(1);
    expect(ln.recentLnAddresses()).toHaveLength(1);

    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    await clearAllLocalWalletState();
    expect(pins.pinnedNamesStartingWith("al")).toEqual([]);
    expect(pins.lastNamedPaymentAt("alice")).toBeNull();
    expect(ln.recentLnAddresses()).toEqual([]);
  });

  it("removes every wallet key before its first await, so it cannot touch the next wallet's", async () => {
    const names = [...namesInSource().keys()].filter((n) => !NOT_STORED.has(n));
    for (const n of names) localStorage.setItem(n, "1");
    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    const done = clearAllLocalWalletState();
    for (const n of names) if (keyOwner(n) === "wallet") expect(localStorage.getItem(n), n).toBeNull();
    for (const n of names) if (keyOwner(n) !== "wallet") expect(localStorage.getItem(n), n).toBe("1");
    localStorage.setItem("btc-wallet-vault", "the next wallet");
    localStorage.setItem("btc-wallet-name-pins", "the next wallet");
    await done;
    expect(localStorage.getItem("btc-wallet-vault")).toBe("the next wallet");
    expect(localStorage.getItem("btc-wallet-name-pins")).toBe("the next wallet");
  });

  it("deletes the chat databases and keeps sent gifts, limits and the quarantine", async () => {
    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    await clearAllLocalWalletState();
    expect(deleted).toEqual(expect.arrayContaining(["spendrr-chat-aaaa", "spendrr-chat-bbbb", "spendrr-push", "btc-wallet-device-key"]));
    for (const name of ["btc-wallet-gifts", "spendrr-limits-v1", "btc-wallet-quarantine"]) expect(deleted).not.toContain(name);
  });

  it("does not write a paid address back from memory", async () => {
    const valid = await import("../src/lib/send/validArkAddresses");
    valid.rememberValidArkAddress("ark1old");
    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    await clearAllLocalWalletState();
    valid.rememberValidArkAddress("ark1new");
    const all = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!)).join(" ");
    expect(all).toContain("ark1new");
    expect(all).not.toContain("ark1old");
  });

  it("drops a restore-failure latch, or the next wallet would start with uploads off", async () => {
    const backup = await import("../src/lib/backup/backup");
    backup.recordRestoreFailure(new Error("restore failed"));
    expect(backup.isRestoreFailureLatched()).toBe(true);
    const { clearAllLocalWalletState } = await import("../src/lib/vault/resetLocalState");
    await clearAllLocalWalletState();
    expect(backup.isRestoreFailureLatched()).toBe(false);
  });
});
