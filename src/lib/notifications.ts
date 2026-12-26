// Two layers, both best-effort:
//
// - The Browser Notification API, fired from inside the open tab by the
//   background receive watchers in Dashboard.tsx. Only works while some tab
//   has the app open.
// - Real Web Push (this file's subscribeToPush/refreshPushAuthorization),
//   which works even with the browser fully closed. This does NOT need a
//   server holding the wallet's mnemonic (the previously-rejected idea) —
//   wallet.mailboxIdentifier()/mailboxAuthorization() produce a public id and
//   an expiring signed *read* authorization (PUSH_AUTH_LIFETIME_S), documented by the
//   bark SDK as safe to hand to a third party, which our own Worker uses to
//   poll the Ark mailbox and relay a push when a payment arrives. See
//   ARCHITECTURE.md's push notifications section for the real tradeoff this
//   involves (our Worker briefly sees payment amounts) and what was verified
//   before this shipped.
//
// Push can only wake the app up ("you got paid, open Spendrr") — a Service
// Worker has no access to the decrypted mnemonic, so it can't settle the
// payment itself.
import type { WalletClient } from "./wallet/bark";
import { effectiveEngineMode } from "./refreshEngine/mode";
import { watchedExpiryHeight } from "./refreshEngine/plan";
import { localStorageStore } from "./refreshEngine/runner";
import { readVtxosShared } from "./wallet/vtxoSnapshot";
import { isChatPushOn } from "./chat/chatEnabled";

const STORAGE_KEY = "btc-wallet-notify-enabled";
// How long the push backend may read the mailbox with one authorization:
// payment pushes keep coming for this long after the app was last opened (a
// new one is signed then). A month: a wallet not opened for longer is already
// losing coins to expiry, and the expiry nudge needs no authorization. The
// Worker refuses longer ones (worker/mailboxShared.ts
// PUSH_AUTH_MAX_LIFETIME_SECONDS) and a name proof must stay longer
// (names/names.ts NAME_PROOF_LIFETIME_S).
export const PUSH_AUTH_LIFETIME_S = 30 * 24 * 60 * 60;

// Public VAPID key (safe to ship — it's the public half of the keypair the
// Worker uses to sign push requests). Generated once out of band; see
// ARCHITECTURE.md's push notifications section for how to rotate it.
const VAPID_PUBLIC_KEY = "BJC6rFgeWdYbvL0yiHdCZtabhpCaFgmHb75QO9BvE5m_ps68dHDGpmVapOVIfQIkmO7z9GCavu8PcusvKC-McCA";

export function isNotificationSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

export function isPushSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  return isNotificationSupported() ? Notification.permission : "unsupported";
}

export function isNotifyEnabled(): boolean {
  return isNotificationSupported() && Notification.permission === "granted" && localStorage.getItem(STORAGE_KEY) === "1";
}

// Two kinds of push on the one subscription: payments (the Worker reads the
// mailbox) and the coin expiry reminder (the Worker watches a height). Each
// has its own switch; "0" turns one off, anything else (absent included) is
// on, so a browser that had notifications on before the split keeps both.
// The subscription itself exists while at least one of them is on.
export type NotifyChannel = "payments" | "expiry";
const CHANNEL_KEYS: Record<NotifyChannel, string> = {
  payments: "btc-wallet-notify-payments",
  expiry: "btc-wallet-notify-expiry",
};

function channelPref(channel: NotifyChannel): boolean {
  try {
    return localStorage.getItem(CHANNEL_KEYS[channel]) !== "0";
  } catch {
    return true;
  }
}

// Whether a payment push may say who paid the Lightning address (worker/lnPayer.ts).
// Kept, not passed along: a subscribe can go out before the app knows its name, and
// a flag that came and went would send one each time.
const PAYERS_KEY = "btc-wallet-push-payers";

export function pushPayerNames(): boolean {
  try {
    return localStorage.getItem(PAYERS_KEY) === "1";
  } catch {
    return false;
  }
}

// True when it changed: the caller sends the subscribe again.
export function setPushPayerNames(on: boolean): boolean {
  if (pushPayerNames() === on) return false;
  try {
    if (on) localStorage.setItem(PAYERS_KEY, "1");
    else localStorage.removeItem(PAYERS_KEY);
  } catch {
    return false;
  }
  return pushPayerNames() === on;
}

function setChannelPref(channel: NotifyChannel, on: boolean): void {
  try {
    if (on) localStorage.removeItem(CHANNEL_KEYS[channel]);
    else localStorage.setItem(CHANNEL_KEYS[channel], "0");
  } catch {
    // Storage blocked: the channel stays on, as before the split.
  }
}

export function isChannelOn(channel: NotifyChannel): boolean {
  return isNotifyEnabled() && channelPref(channel);
}

// Pure, exported for tests. What one switch change does to the subscription:
// "subscribe" from nothing (permission and the browser subscription come
// first), "unsubscribe" when the last channel goes off, otherwise "update"
// (the same subscription, re-posted with the new flags).
export function channelChangePlan(
  current: { enabled: boolean; payments: boolean; expiry: boolean },
  channel: NotifyChannel,
  on: boolean,
): { action: "subscribe" | "update" | "unsubscribe"; payments: boolean; expiry: boolean } {
  if (!current.enabled) {
    if (!on) return { action: "unsubscribe", payments: false, expiry: false };
    return { action: "subscribe", payments: channel === "payments", expiry: channel === "expiry" };
  }
  const next = { payments: current.payments, expiry: current.expiry, [channel]: on };
  if (!next.payments && !next.expiry) return { action: "unsubscribe", payments: false, expiry: false };
  return { action: "update", ...next };
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Registers the Service Worker, subscribes it to push, and hands the
 * subscription + this wallet's mailbox credentials to our Worker. Best-effort
 * throughout: any failure here just means push doesn't work this session —
 * the existing in-tab Notification path is unaffected, and enableNotifications()
 * below doesn't fail the whole toggle because of it.
 */
async function subscribeToPush(
  wallet: WalletClient,
  priceUsd?: number,
  exitWatch?: number | null,
  force = false,
): Promise<void> {
  const subscription = await browserPushSubscription();
  if (subscription) await postSubscription(wallet, subscription, priceUsd, exitWatch, force);
}

// The browser's one push subscription, shared by payment and chat
// notifications (chat/chatPush.ts). Created if missing; needs the
// notification permission already granted.
export async function browserPushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  const registration = await navigator.serviceWorker.register("/sw.js");
  return (
    (await registration.pushManager.getSubscription()) ??
    registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) as BufferSource,
    })
  );
}

// Fired when the subscription was replaced: the payment push registration has
// to follow the new endpoint (Dashboard re-posts it with what it knows).
export const PUSH_SUBSCRIPTION_EVENT = "spendrr-push-subscription-change";
// Turning notifications on finished: the push subscription and its token exist now.
export const NOTIFY_ENABLED_EVENT = "spendrr-notify-enabled";

// A new endpoint, so every chat token made for the old one stops working: how
// blocking a contact or turning chat notifications off takes back what was
// handed out (no server keeps a list).
export async function rotatePushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  const old = await registration?.pushManager.getSubscription();
  forgetSentSubscribe();
  if (old) {
    if (isNotifyEnabled()) {
      await fetch("/api/push/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: old.endpoint }),
      }).catch(() => {});
    }
    await old.unsubscribe().catch(() => false);
  }
  const fresh = await browserPushSubscription();
  if (isNotifyEnabled()) window.dispatchEvent(new Event(PUSH_SUBSCRIPTION_EVENT));
  return fresh;
}

// firstExpiringVtxoBlockheight/priceUsd feed the expiry-nudge push (see
// ARCHITECTURE.md's push section): the server compares that blockheight against
// chain tip to decide when to nudge the user to reopen the app before the
// SDK's own refresh window closes, and priceUsd lets it fold in "bitcoin
// moved X% since you last looked" instead of a bare "open the app". Both are
// best-effort snapshots, not authoritative — a stale or missing value just
// means a slightly late/generic nudge, never a broken one.
// exitWatch: a height a running unilateral exit wants a nudge by, folded into
// the same field so the server can't tell the two apart (exitNudge.ts).
async function postSubscription(
  wallet: WalletClient,
  subscription: PushSubscription,
  priceUsd?: number,
  exitWatch?: number | null,
  force = false,
): Promise<void> {
  if (exitWatch !== undefined) lastExitWatch = exitWatch;
  const payments = channelPref("payments");
  const expiry = channelPref("expiry");
  const [mailboxId, expiringVtxoResult] = await Promise.all([
    wallet.mailboxIdentifier(),
    // Distinguishes "the call succeeded and there's genuinely nothing to
    // watch" (resolves undefined) from "couldn't tell" (rejects) — the
    // server needs that distinction to know whether to clear a previously
    // reported watch point or just leave it alone. Collapsing both into the
    // same "field omitted" shape was a real bug: a wallet that spent its
    // last VTXO would never clear the server's stale watch, and could get a
    // nudge for funds that no longer exist.
    // Beta, refresh engine live: the soonest expiry among coins we hold,
    // counting ones inside a refresh (it may still fail) and leaving out
    // quarantined ones (a nudge about a coin the server rejects is one the
    // user can't act on, and it would repeat).
    // The reminder off: the coins are not read at all, and the watch goes out
    // empty (combineWatch), which the Worker takes as "nothing to watch".
    expiry ? readExpiryWatch(wallet) : Promise.resolve({ ok: true as const, value: undefined }),
  ]);
  const watch = combineWatch(expiringVtxoResult, exitWatch ?? null);
  const heightToken = pushHeightToken();
  const payers = payments && pushPayerNames();
  const key = subscribeKey({ mailboxId, endpoint: subscription.endpoint, watch, heightToken, payments, payers });
  if (!force && !isSubscribeDue(readSentSubscribe(), key, priceUsd, Date.now())) return;
  const mailboxAuthorization = await wallet.mailboxAuthorization(PUSH_AUTH_LIFETIME_S);
  const res = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mailboxId,
      mailboxAuthorization,
      subscription: subscription.toJSON(),
      // ok + undefined value -> explicit null (clear); ok + a number -> that
      // number; not ok (SDK call failed) -> field omitted entirely, so the
      // server preserves whatever it last knew.
      ...(watch.ok ? { firstExpiringVtxoBlockheight: watch.value } : {}),
      ...(priceUsd !== undefined ? { priceUsd } : {}),
      ...(heightToken ? { heightToken } : {}),
      // Only "off" is sent: a record without the flag reads payments (the
      // Worker treats an absent flag as on, as for clients older than it).
      ...(payments ? {} : { payments: false }),
      ...(payers ? { payers: true } : {}),
    }),
  }).catch(() => null);
  // Forgotten on any failure, so the next unlock or balance change tries again.
  // So is a 202: stored, but the push relay did not take it (worker/pushRelay.ts).
  if (res?.status === 204) {
    writeSentSubscribe({ key, at: Date.now(), priceUsd });
    if (watch.ok) {
      const previous = lastSentWatch;
      lastSentWatch = { fingerprint: wallet.fingerprint, value: watch.value };
      // The watch moved later (or was cleared): the coin behind a push already
      // shown has been refreshed, so the push no longer asks for anything.
      if (previous?.fingerprint === wallet.fingerprint && (watch.value === null || (previous.value !== null && watch.value > previous.value))) {
        void closeExpiryNotifications();
      }
    }
  } else forgetSentSubscribe();
  // The Worker checks every subscribe against the live Ark server, so while
  // that server is down the write is refused, and with it the one thing a
  // running exit needs: a new wake-up height. This path updates only the
  // height of the record a verified subscribe already stored, proven by the
  // token sent along with it (worker/pushHeight.ts, external audit
  // 2026-09-27, N1).
  if ((!res || !res.ok) && watch.ok && heightToken) {
    await fetch("/api/push/height", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mailboxId, heightToken, firstExpiringVtxoBlockheight: watch.value }),
    }).catch(() => {});
  }
}

function readExpiryWatch(wallet: WalletClient): Promise<{ ok: true; value: number | undefined } | { ok: false }> {
  return (
    effectiveEngineMode() === "live"
      ? readVtxosShared(wallet).then((v) =>
          watchedExpiryHeight(v, new Set(Object.keys(localStorageStore(wallet.fingerprint).load().quarantine))),
        )
      : wallet.getFirstExpiringVtxoBlockheight()
  ).then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const }),
  );
}

// --- Sending a subscribe only when it changes something ---------------------
// Every subscribe costs a Worker request, KV reads, a Durable Object request
// and a check against the Ark server, and it used to go out on every unlock
// and every balance change with the same content. The server needs it again
// only when something it holds would change (mailbox, endpoint, watched
// height, the height token), when it holds no price to compare against yet, or
// before the authorization it holds runs out. That authorization is signed for
// PUSH_AUTH_LIFETIME_S (30 days) and is resent from SUBSCRIBE_RESEND_AFTER_MS
// on, at the next unlock or balance change, so a signature always has at least
// three weeks left. The authorization's run is counted from the last subscribe
// sent, not the last unlock, so payment pushes can stop that much earlier than
// the 30 days for someone who left the app closed after an unlock.
//
// The price the server compares against for the "bitcoin moved" nudge is the one
// sent with the last subscribe, so that percentage can be as old as this interval.
// A price drift no longer forces a subscribe: it moved several times a day and was
// the most frequent reason to send.
const SENT_KEY = "btc-wallet-push-sent";
export const SUBSCRIBE_RESEND_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface SentSubscribe {
  key: string;
  at: number;
  priceUsd?: number;
}

// Pure, exported for tests. A watch that could not be read is sent as "keep
// what you have", so it is its own value here.
export function subscribeKey(parts: {
  mailboxId: string;
  endpoint: string;
  watch: { ok: true; value: number | null } | { ok: false };
  heightToken: string | null;
  payments?: boolean;
  payers?: boolean;
}): string {
  return JSON.stringify([
    parts.mailboxId,
    parts.endpoint,
    parts.watch.ok ? parts.watch.value : "?",
    parts.heightToken !== null,
    ...(parts.payments === false ? ["no-payments"] : []),
    ...(parts.payers === true ? ["payers"] : []),
  ]);
}

// Pure, exported for tests.
export function isSubscribeDue(sent: SentSubscribe | null, key: string, priceUsd: number | undefined, now: number): boolean {
  if (!sent || sent.key !== key) return true;
  if (!(now - sent.at >= 0) || now - sent.at >= SUBSCRIBE_RESEND_AFTER_MS) return true;
  // The server holds no usable price yet and now there is one (turning push on sends none).
  return priceUsd !== undefined && !(sent.priceUsd !== undefined && sent.priceUsd > 0);
}

function readSentSubscribe(): SentSubscribe | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(SENT_KEY) ?? "null") as SentSubscribe | null;
    return parsed && typeof parsed.key === "string" && typeof parsed.at === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function writeSentSubscribe(sent: SentSubscribe): void {
  try {
    localStorage.setItem(SENT_KEY, JSON.stringify(sent));
  } catch {
    // Storage blocked: every trigger just sends again, as before.
  }
}

function forgetSentSubscribe(): void {
  try {
    localStorage.removeItem(SENT_KEY);
  } catch {
    // Ignored.
  }
}

// A random secret per browser, sent with every subscribe; the Worker keeps
// only its hash and accepts it later as proof for /api/push/height. null
// when storage or crypto isn't available (the fallback just doesn't exist).
const HEIGHT_TOKEN_KEY = "btc-wallet-push-height-token";

function pushHeightToken(): string | null {
  try {
    const stored = localStorage.getItem(HEIGHT_TOKEN_KEY);
    if (stored && /^[0-9a-f]{64}$/.test(stored)) return stored;
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(HEIGHT_TOKEN_KEY, token);
    return token;
  } catch {
    return null;
  }
}

// The same token, for the payment reminder (src/lib/chat/reminderSync.ts):
// proof of the record this browser's verified subscribe created.
export function getPushHeightToken(): string | null {
  return pushHeightToken();
}

export function clearPushHeightToken(): void {
  forgetSentSubscribe();
  try {
    localStorage.removeItem(HEIGHT_TOKEN_KEY);
  } catch {
    // Ignored.
  }
}

// The soonest of the VTXO expiry and the exit's own height. When the VTXO read
// failed, the exit's height alone still goes out: an exit that needs the app
// matters more than keeping an older watch the server might already hold.
function combineWatch(
  vtxo: { ok: true; value: number | undefined } | { ok: false },
  exitWatch: number | null,
): { ok: true; value: number | null } | { ok: false } {
  if (!vtxo.ok) return exitWatch !== null ? { ok: true, value: exitWatch } : { ok: false };
  const heights = [vtxo.value, exitWatch].filter((h): h is number => typeof h === "number" && h > 0);
  return { ok: true, value: heights.length > 0 ? Math.min(...heights) : null };
}

// The watch the server last took, per wallet. Session-only on purpose: it only
// tells a refresh that finished meanwhile from a first report.
let lastSentWatch: { fingerprint: string; value: number | null } | null = null;
let lastWatchCheckAt = 0;
// The exit height Dashboard last handed in, so a switch flipped in Settings
// re-posts it instead of dropping a running exit's wake-up.
let lastExitWatch: number | null = null;
const WATCH_CHECK_INTERVAL_MS = 60_000;

// Takes the OS tray's expiry notifications away. The exit reminder has its own
// tag (sw.js) and stays.
async function closeExpiryNotifications(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker.getRegistration("/sw.js");
    for (const n of (await registration?.getNotifications({ tag: "spendrr-expiry" })) ?? []) n.close();
  } catch {
    // Best-effort.
  }
}

/**
 * Re-reports the watched height after a refresh cycle: a finished refresh moves
 * the soonest expiry without moving the balance, so the balance/history trigger
 * never reports it. Throttled to once a minute (it reads the coin list) unless
 * `force` (an engine batch just finished); the subscribe gate above sends
 * nothing while the watch is unchanged.
 */
export async function reportExpiryIfMoved(
  wallet: WalletClient,
  priceUsd?: number,
  exitWatch?: number | null,
  opts: { force?: boolean } = {},
): Promise<void> {
  // The reminder off: the watch was cleared when it went off and stays empty.
  if (!isChannelOn("expiry") || !isPushSupported()) return;
  const now = Date.now();
  if (!opts.force && now - lastWatchCheckAt < WATCH_CHECK_INTERVAL_MS) return;
  lastWatchCheckAt = now;
  await refreshPushAuthorization(wallet, priceUsd, exitWatch);
}

/**
 * Re-signs and re-sends this wallet's mailbox authorization while push is
 * enabled. An authorization is only valid PUSH_AUTH_LIFETIME_S from when it
 * was signed, so the background watch quietly lapses if the app isn't opened
 * within that — this is what keeps it alive for as long as you do open the
 * app periodically. Called opportunistically (on unlock),
 * not on its own timer — same "re-check on a natural opportunity" pattern as
 * Dashboard's exit-vtxos-on-Settings-close check.
 */
export async function refreshPushAuthorization(
  wallet: WalletClient,
  priceUsd?: number,
  exitWatch?: number | null,
  force = false,
): Promise<void> {
  if (!isNotifyEnabled() || !isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/sw.js");
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) {
      await postSubscription(wallet, subscription, priceUsd, exitWatch, force);
    } else {
      await subscribeToPush(wallet, priceUsd, exitWatch, force);
    }
  } catch {
    // Best-effort — the next unlock, or the existing in-tab path, covers it.
  }
}

// Turns push on from nothing, with the given channels (both by default).
export async function enableNotifications(
  wallet: WalletClient,
  channels: { payments: boolean; expiry: boolean } = { payments: true, expiry: true },
): Promise<boolean> {
  if (!isNotificationSupported()) return false;
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    localStorage.removeItem(STORAGE_KEY);
    return false;
  }
  setChannelPref("payments", channels.payments);
  setChannelPref("expiry", channels.expiry);
  localStorage.setItem(STORAGE_KEY, "1");
  try {
    // Forced: turning push on must reach the server even if this browser
    // sent the same content before (it may have been unsubscribed since).
    await subscribeToPush(wallet, undefined, lastExitWatch, true);
  } catch {
    // Push setup failed (unsupported browser, network hiccup, etc.) — the
    // existing in-tab Notification path still works, so the toggle stays on.
  }
  window.dispatchEvent(new Event(NOTIFY_ENABLED_EVENT));
  return true;
}

/**
 * One switch in Settings. Turning a channel on from nothing goes through
 * enableNotifications (the caller shows the privacy sheet first); this handles
 * the rest: the last channel off unsubscribes, anything else re-posts the same
 * subscription with the new flags (forced, so it reaches the server even when
 * the watch it sends happens to be unchanged).
 */
export async function setNotifyChannel(wallet: WalletClient, channel: NotifyChannel, on: boolean): Promise<void> {
  const plan = channelChangePlan(
    { enabled: isNotifyEnabled(), payments: channelPref("payments"), expiry: channelPref("expiry") },
    channel,
    on,
  );
  if (plan.action === "subscribe") {
    await enableNotifications(wallet, plan);
    return;
  }
  if (plan.action === "unsubscribe") {
    await disableNotifications();
    return;
  }
  setChannelPref("payments", plan.payments);
  setChannelPref("expiry", plan.expiry);
  await refreshPushAuthorization(wallet, undefined, lastExitWatch, true);
}

export async function disableNotifications(): Promise<void> {
  localStorage.removeItem(STORAGE_KEY);
  forgetSentSubscribe();
  if (!isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/sw.js");
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) {
      await fetch("/api/push/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });
      // Chat notifications still use the same subscription.
      if (!isChatPushOn()) await subscription.unsubscribe();
    }
  } catch {
    // Best-effort — worst case a stale subscription lingers server-side
    // until the push service itself reports it gone (404/410).
  }
}

export function notifyPayment(body: string): void {
  if (!isChannelOn("payments")) return;
  // The in-app toast already covers a focused, visible tab — only bother
  // with an OS notification when the user isn't actually looking at it.
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  try {
    new Notification("Spendrr", { body, icon: "/favicon.svg" });
  } catch {
    // best-effort only
  }
}
