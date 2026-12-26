// The client sends a push subscribe only when it changes something for the
// server, or when the authorization it holds is getting old.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUSH_AUTH_LIFETIME_S,
  channelChangePlan,
  disableNotifications,
  isChannelOn,
  notifyPayment,
  reportExpiryIfMoved,
  setNotifyChannel,
  setPushPayerNames,
  enableNotifications,
  isSubscribeDue,
  refreshPushAuthorization,
  SUBSCRIBE_RESEND_AFTER_MS,
  subscribeKey,
} from "../src/lib/notifications";

const H = 60 * 60 * 1000;

describe("isSubscribeDue", () => {
  const key = subscribeKey({ mailboxId: "m", endpoint: "e", watch: { ok: true, value: 900_000 }, heightToken: "t" });
  const sent = { key, at: 0, priceUsd: 100_000 };

  it("nothing sent yet, or something the server holds would change", () => {
    expect(isSubscribeDue(null, key, 100_000, 0)).toBe(true);
    const other = subscribeKey({ mailboxId: "m", endpoint: "e2", watch: { ok: true, value: 900_000 }, heightToken: "t" });
    expect(isSubscribeDue(sent, other, 100_000, 1000)).toBe(true);
    const newWatch = subscribeKey({ mailboxId: "m", endpoint: "e", watch: { ok: true, value: 900_100 }, heightToken: "t" });
    expect(isSubscribeDue(sent, newWatch, 100_000, 1000)).toBe(true);
  });

  it("the same content: not again until the authorization gets old", () => {
    expect(isSubscribeDue(sent, key, 100_000, 1000)).toBe(false);
    expect(isSubscribeDue(sent, key, 100_000, SUBSCRIBE_RESEND_AFTER_MS - 1)).toBe(false);
    expect(isSubscribeDue(sent, key, 100_000, SUBSCRIBE_RESEND_AFTER_MS)).toBe(true);
    // The signature must still have weeks left when it is resent.
    expect(SUBSCRIBE_RESEND_AFTER_MS).toBeLessThanOrEqual((PUSH_AUTH_LIFETIME_S * 1000) / 3);
    // A clock that went backwards is not trusted.
    expect(isSubscribeDue({ ...sent, at: 10 * H }, key, 100_000, 0)).toBe(true);
  });

  it("a price move alone does not send again; a missing baseline price does, once", () => {
    expect(isSubscribeDue(sent, key, 100_900, 1000)).toBe(false);
    expect(isSubscribeDue(sent, key, 50_000, 1000)).toBe(false);
    expect(isSubscribeDue(sent, key, undefined, 1000)).toBe(false);
    expect(isSubscribeDue({ key, at: 0 }, key, 100_000, 1000)).toBe(true);
    expect(isSubscribeDue({ key, at: 0 }, key, undefined, 1000)).toBe(false);
  });
});

describe("channelChangePlan", () => {
  const on = { enabled: true, payments: true, expiry: true };
  it("from nothing, only the channel switched on comes on", () => {
    const off = { enabled: false, payments: true, expiry: true };
    expect(channelChangePlan(off, "expiry", true)).toEqual({ action: "subscribe", payments: false, expiry: true });
    expect(channelChangePlan(off, "payments", true)).toEqual({ action: "subscribe", payments: true, expiry: false });
    expect(channelChangePlan(off, "payments", false).action).toBe("unsubscribe");
  });
  it("one of two off keeps the subscription; the last one off drops it", () => {
    expect(channelChangePlan(on, "payments", false)).toEqual({ action: "update", payments: false, expiry: true });
    expect(channelChangePlan({ ...on, payments: false }, "expiry", false).action).toBe("unsubscribe");
    expect(channelChangePlan({ ...on, payments: false }, "payments", true)).toEqual({ action: "update", payments: true, expiry: true });
  });
});

describe("subscribeKey and the payments flag", () => {
  const base = { mailboxId: "m", endpoint: "e", watch: { ok: true as const, value: 1 }, heightToken: "t" };
  it("payments on (or not given) keeps the key it had before the split, so nobody resends", () => {
    expect(subscribeKey({ ...base, payments: true })).toBe(subscribeKey(base));
    expect(subscribeKey(base)).toBe(JSON.stringify(["m", "e", 1, true]));
  });
  it("payer names: off keeps the key it had, on is a different one", () => {
    expect(subscribeKey({ ...base, payers: false })).toBe(subscribeKey(base));
    expect(subscribeKey({ ...base, payers: true })).not.toBe(subscribeKey(base));
  });

  it("payments off is a different key", () => {
    expect(subscribeKey({ ...base, payments: false })).not.toBe(subscribeKey(base));
  });
});

describe("refreshPushAuthorization", () => {
  let posts: Record<string, unknown>[];
  let authCalls: number;
  let ok: boolean;
  let status: number;
  let store: Map<string, string>;
  let now: number;
  let endpoint: string;

  const wallet = {
    mailboxIdentifier: async () => "02" + "ab".repeat(32),
    mailboxAuthorization: async () => {
      authCalls++;
      return "cd".repeat(105);
    },
    getFirstExpiringVtxoBlockheight: async () => 900_000,
    vtxos: async () => [],
    fingerprint: "f",
  } as never;

  beforeEach(() => {
    posts = [];
    authCalls = 0;
    ok = true;
    status = 204;
    now = 1_900_000_000_000;
    endpoint = "https://fcm.googleapis.com/fcm/send/abc";
    store = new Map([["btc-wallet-notify-enabled", "1"]]);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const subscription = () => ({
      endpoint,
      toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: async () => true,
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("window", { Notification: {}, PushManager: {}, dispatchEvent: () => true });
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: async () => "granted" });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription() } }),
        register: async () => ({ pushManager: { getSubscription: async () => subscription() } }),
      },
    });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/push/subscribe") posts.push(JSON.parse(String(init?.body)));
      if (url !== "/api/push/subscribe") return new Response(null, { status: 204 });
      return new Response(null, { status: ok ? status : 503 });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends once, then not again for the same content, and does not even sign a new authorization", async () => {
    await refreshPushAuthorization(wallet, 100_000);
    for (let i = 0; i < 5; i++) {
      now += 10 * 60_000;
      await refreshPushAuthorization(wallet, 100_500);
    }
    expect(posts).toHaveLength(1);
    expect(authCalls).toBe(1);
    now += SUBSCRIBE_RESEND_AFTER_MS;
    await refreshPushAuthorization(wallet, 100_500);
    expect(posts).toHaveLength(2);
  });

  it("a new endpoint or an exit's watch height goes out at once", async () => {
    await refreshPushAuthorization(wallet, 100_000);
    endpoint = "https://fcm.googleapis.com/fcm/send/new";
    await refreshPushAuthorization(wallet, 100_000);
    await refreshPushAuthorization(wallet, 100_000, 899_000);
    expect(posts).toHaveLength(3);
    expect(posts[2].firstExpiringVtxoBlockheight).toBe(899_000);
  });

  it("a failed subscribe is retried on the next trigger", async () => {
    ok = false;
    await refreshPushAuthorization(wallet, 100_000);
    ok = true;
    await refreshPushAuthorization(wallet, 100_000);
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts).toHaveLength(2);
  });

  it("a subscribe the push relay did not take (202) is sent again on the next trigger", async () => {
    status = 202;
    await refreshPushAuthorization(wallet, 100_000);
    status = 204;
    await refreshPushAuthorization(wallet, 100_000);
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts).toHaveLength(2);
  });

  it("turning push off and on again always reaches the server", async () => {
    await refreshPushAuthorization(wallet, 100_000);
    await disableNotifications();
    await enableNotifications(wallet);
    expect(posts).toHaveLength(2);
    // Turning on sends no price; the next refresh brings the one it knows.
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts).toHaveLength(3);
    await refreshPushAuthorization(wallet, 100_000);
    await enableNotifications(wallet);
    expect(posts).toHaveLength(4);
  });

  it("existing users: both channels on, no payments field, the watch as before", async () => {
    expect(isChannelOn("payments")).toBe(true);
    expect(isChannelOn("expiry")).toBe(true);
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts[0]).not.toHaveProperty("payments");
    expect(posts[0].firstExpiringVtxoBlockheight).toBe(900_000);
  });

  it("payer names: asked for once when they come on, and not while payments are off", async () => {
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts[0]).not.toHaveProperty("payers");
    expect(setPushPayerNames(false)).toBe(false);
    expect(setPushPayerNames(true)).toBe(true);
    expect(setPushPayerNames(true)).toBe(false);
    await refreshPushAuthorization(wallet, 100_000);
    await refreshPushAuthorization(wallet, 100_000);
    expect(posts).toHaveLength(2);
    expect(posts[1].payers).toBe(true);
    await setNotifyChannel(wallet, "payments", false);
    expect(posts[2]).not.toHaveProperty("payers");
  });

  it("reminder off: clears the watch at once, keeps an exit's height, and stops reporting", async () => {
    await refreshPushAuthorization(wallet, 100_000, 899_500);
    await setNotifyChannel(wallet, "expiry", false);
    expect(posts).toHaveLength(2);
    expect(posts[1].firstExpiringVtxoBlockheight).toBe(899_500);
    expect(posts[1]).not.toHaveProperty("payments");
    await refreshPushAuthorization(wallet, 100_000, null);
    expect(posts[2].firstExpiringVtxoBlockheight).toBeNull();
    await reportExpiryIfMoved(wallet, 100_000, null, { force: true });
    expect(posts).toHaveLength(3);
    expect(store.get("btc-wallet-notify-enabled")).toBe("1");
  });

  it("payments off: sent as false, at once, and the in-tab notification stays quiet", async () => {
    const shown = vi.fn();
    vi.stubGlobal("Notification", Object.assign(shown, { permission: "granted", requestPermission: async () => "granted" }));
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
    await refreshPushAuthorization(wallet, 100_000);
    await setNotifyChannel(wallet, "payments", false);
    expect(posts).toHaveLength(2);
    expect(posts[1].payments).toBe(false);
    expect(posts[1].firstExpiringVtxoBlockheight).toBe(900_000);
    notifyPayment("x");
    expect(shown).not.toHaveBeenCalled();
  });

  it("both off unsubscribes; one on again subscribes with only that one", async () => {
    const unsub: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/push/unsubscribe") unsub.push(url);
      return inner(url, init);
    });
    await setNotifyChannel(wallet, "payments", false);
    await setNotifyChannel(wallet, "expiry", false);
    expect(unsub).toHaveLength(1);
    expect(isChannelOn("payments") || isChannelOn("expiry")).toBe(false);
    posts.length = 0;
    await setNotifyChannel(wallet, "expiry", true);
    expect(isChannelOn("expiry")).toBe(true);
    expect(isChannelOn("payments")).toBe(false);
    expect(posts).toHaveLength(1);
    expect(posts[0].payments).toBe(false);
  });
});
