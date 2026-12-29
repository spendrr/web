// The daily per-source counters (worker/sourceTag.ts): the tag a network goes by, and the caps that count on it,
// through the real handlers.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { NameRegistry, type NameStorage } from "../worker/names";
import { dailySourceTag } from "../worker/sourceTag";

const SECRET = "5a".repeat(32);
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("dailySourceTag", () => {
  it("is one tag per network and day", async () => {
    const tag = await dailySourceTag(SECRET, "203.0.113.9", "2026-12-28");
    expect(tag).toMatch(/^[0-9a-f]{64}$/);
    expect(await dailySourceTag(SECRET, "203.0.113.9", "2026-12-28")).toBe(tag);
    expect(await dailySourceTag(SECRET, "203.0.113.10", "2026-12-28")).not.toBe(tag);
    expect(await dailySourceTag(SECRET, "203.0.113.9", "2026-12-29")).not.toBe(tag);
    // back again: the cached key of the other day is not used
    expect(await dailySourceTag(SECRET, "203.0.113.9", "2026-12-28")).toBe(tag);
  });

  it("cannot be found by hashing addresses without the secret", async () => {
    const tag = await dailySourceTag(SECRET, "203.0.113.9", "2026-12-28");
    for (const guess of ["203.0.113.9", "203.0.113.9:2026-12-28", "2026-12-28:203.0.113.9"]) expect(sha(guess)).not.toBe(tag);
    expect(await dailySourceTag("5b".repeat(32), "203.0.113.9", "2026-12-28")).not.toBe(tag);
  });

  // A changed derivation restarts the counters of a day, so it must be a decision (a new info string), not a side effect.
  it("is pinned", async () => {
    const { hkdfSync, createHmac } = await import("node:crypto");
    const key = hkdfSync("sha256", Buffer.from(SECRET, "hex"), Buffer.alloc(0), "spendrr-source-day-v1:2026-12-28", 32);
    expect(await dailySourceTag(SECRET, "203.0.113.9", "2026-12-28")).toBe(createHmac("sha256", Buffer.from(key)).update("203.0.113.9").digest("hex"));
  });

  it("without the secret it still counts within the isolate, says so once, and is not a plain hash", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await dailySourceTag(undefined, "203.0.113.9", "2026-12-28");
    expect(await dailySourceTag("not hex", "203.0.113.9", "2026-12-28")).toBe(a);
    expect(await dailySourceTag(undefined, "203.0.113.9", "2026-12-28")).toBe(a);
    expect(a).not.toBe(sha("203.0.113.9"));
    expect(error).toHaveBeenCalledTimes(1);
  });
});

function kv() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
  };
}

describe("new backups per source", () => {
  const PER_SOURCE = 30; // DAILY_NEW_BACKUP_CAP_PER_SOURCE
  let store: ReturnType<typeof kv>;
  let n = 0;

  beforeEach(() => {
    store = kv();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 28, 23, 0));
  });

  async function newBackup(ip: string): Promise<number> {
    const env = {
      CHAT_PUSH_SEAL_KEY: SECRET,
      BACKUP_RATE_LIMITER: { limit: async () => ({ success: true }) },
      PUSH_SUBSCRIPTIONS: store,
      WALLET_BACKUPS: { head: async () => null, put: async () => ({}), delete: async () => {} },
    };
    const res = await worker.fetch(
      new Request("https://spendrr.app/api/backup/put", {
        method: "POST",
        headers: { Origin: "https://spendrr.app", "CF-Connecting-IP": ip },
        body: JSON.stringify({
          lookupKey: (++n).toString(16).padStart(64, "0"),
          writeToken: "b".repeat(64),
          iv: "0".repeat(24),
          ciphertext: "AAAA",
          sha256: "c".repeat(64),
          cipherSha256: "f0".repeat(32),
          baseVersion: 0,
        }),
      }),
      env as never,
      ctx,
    );
    return res.status;
  }
  const sourceKeys = () => [...store.data.keys()].filter((k) => k.startsWith("backup-src:"));

  it("stops one source at its share, leaves the others alone, and starts again at midnight", async () => {
    let accepted = 0;
    while ((await newBackup("203.0.113.9")) === 200 && accepted < 1000) accepted++;
    expect(accepted).toBe(PER_SOURCE);
    expect(await newBackup("203.0.113.10")).toBe(200);
    expect(sourceKeys()).toHaveLength(2);

    vi.setSystemTime(Date.UTC(2026, 11, 29, 0, 0, 1));
    accepted = 0;
    while ((await newBackup("203.0.113.9")) === 200 && accepted < 1000) accepted++;
    expect(accepted).toBe(PER_SOURCE);
    expect(sourceKeys()).toHaveLength(3);
  });

  it("keeps no address and nothing that joins two days", async () => {
    await newBackup("203.0.113.9");
    vi.setSystemTime(Date.UTC(2026, 11, 29, 1, 0));
    await newBackup("203.0.113.9");
    const keys = sourceKeys();
    expect(keys.map((k) => k.split(":")[2]).sort()).toEqual(["2026-12-28", "2026-12-29"]);
    expect(new Set(keys.map((k) => k.split(":")[1])).size).toBe(2);
    for (const key of store.data.keys()) {
      expect(key).not.toContain("203.0.113.9");
      expect(key).not.toContain(sha("203.0.113.9"));
    }
  });

  it("an IPv6 /48 is one source", async () => {
    await newBackup("2001:db8:1:2::7");
    await newBackup("2001:db8:1:ffff::9");
    await newBackup("2001:db8:2::1");
    expect(sourceKeys()).toHaveLength(2);
  });
});

describe("the name claim budget", () => {
  it("counts a source under its tag of the day", async () => {
    const data = new Map<string, unknown>();
    const storage: NameStorage = {
      get: async <T,>(key: string) => data.get(key) as T | undefined,
      put: async (key, value) => void data.set(key, value),
      delete: async (key) => data.delete(key),
      list: async <T,>(o: { prefix: string; limit?: number }) =>
        new Map([...data.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, o.limit)) as Map<string, T>,
    };
    const registry = new NameRegistry({ storage }, null);
    const claim = async (name: string, mailbox: string, source: string) => {
      const res = await registry.fetch(
        new Request("https://name-registry.internal/set", {
          method: "POST",
          body: JSON.stringify({ name, mailboxId: mailbox.repeat(66).slice(0, 66), address: "ark1" + "q".repeat(60), claimBudget: { globalCap: 9, source, sourceCap: 1 } }),
        }),
      );
      return ((await res.json()) as { ok: boolean }).ok;
    };
    const day = new Date().toISOString().slice(0, 10);
    const tag = await dailySourceTag(SECRET, "203.0.113.9", day);
    expect(await claim("pavel", "a", tag)).toBe(true);
    expect(await claim("honza", "b", tag)).toBe(false);
    expect(await claim("honza", "b", await dailySourceTag(SECRET, "203.0.113.10", day))).toBe(true);
    // the registry takes the tag as it is: a shape it refused would switch the per-source share off
    expect(data.get(`c:${day}:src:${tag}`)).toBe(1);
  });
});
