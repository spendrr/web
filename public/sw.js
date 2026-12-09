// Minimal Service Worker — its only job is receiving Web Push events and
// showing a notification, plus focusing/opening the app when that
// notification is tapped. It has no access to the wallet's decrypted
// mnemonic (that only exists in memory inside the open, unlocked app), so it
// cannot settle a payment itself — this is a wake-up, not a background
// claim. See ARCHITECTURE.md's push notifications section. Chat pushes are opened
// by sw-chat.js (keys from IndexedDB, no network).

importScripts("/sw-chat.js");

self.addEventListener("push", (event) => {
  let data = { title: "Spendrr", body: "Přišla ti platba." }; // the app's copy words it in its language when it has left one
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // Malformed/unexpected payload — fall back to the generic copy above
    // rather than showing nothing.
  }
  event.waitUntil(
    (async () => {
      // The server used to guess "was this tab probably already handled
      // in-app?" from a stale last-seen timestamp — wrong whenever the tab
      // was opened and then closed again, which silently swallowed real
      // payment pushes for up to 90s after every single app open. The
      // Service Worker can ask the real, current state instead: is there an
      // actually visible+focused window right now? Mirrors notifyPayment()'s
      // own in-app rule (src/lib/notifications.ts) exactly, so the two paths
      // agree on when the toast alone is enough.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const appIsForeground = windows.some((c) => c.visibilityState === "visible" && c.focused);
      // A reminder is shown even then: its callout lives inside Zprávy, so nothing
      // else would tell the user, and the server forgets it once accepted.
      if (appIsForeground && data.type !== "reminder") {
        // No notification, but the push is the earliest sign of a payment:
        // wake the open app so it reads now instead of at its next poll.
        // Carries no data; the app only treats it as a reason to refresh.
        if (data.type !== "chat" && data.type !== "expiry") {
          // Only the window that suppressed the notification: a hidden one
          // would find the payment and raise its own OS notification.
          for (const c of windows) {
            if (c.visibilityState === "visible" && c.focused) c.postMessage({ type: "spendrr-payment-hint" });
          }
        }
        return;
      }
      if (data.type === "chat") {
        const n = await self.spendrrChatPush.chatNotification(data, Date.now());
        if (!n) return;
        await self.registration.showNotification(n.title, {
          body: n.body,
          icon: "/icon-192.png",
          badge: "/badge-96.png",
          tag: n.tag,
          renotify: true,
          data: n.data,
        });
        if ("setAppBadge" in self.navigator) {
          await self.navigator.setAppBadge(await self.spendrrChatPush.unreadTotal()).catch(() => {});
        }
        return;
      }
      if (data.type === "reminder") {
        const n = await self.spendrrChatPush.reminderNotification(data);
        await self.registration.showNotification(n.title, {
          body: n.body,
          icon: "/icon-192.png",
          badge: "/badge-96.png",
          tag: n.tag,
          data: n.data,
        });
        return;
      }
      // The same payment told by a chat push a moment ago, with the name and
      // the note: the generic one adds nothing.
      if (data.type !== "expiry") {
        const shown = await self.registration.getNotifications({ tag: "spendrr-payment" });
        if (shown.some((x) => x.data && x.data.chat && Date.now() - x.data.at < 2 * 60 * 1000)) return;
      }
      // A running unilateral exit: the server only sent its generic nudge
      // (it isn't told about the exit); the words come from the app's own
      // hint on this device. See src/lib/exit/exitNudge.ts.
      let tag = data.type === "expiry" ? "spendrr-expiry" : "spendrr-payment";
      if (data.type === "expiry") {
        try {
          const cache = await caches.open("spendrr-exit-hint");
          const res = await cache.match("/__exit-hint");
          const hint = res ? await res.json() : null;
          if (
            hint &&
            typeof hint.title === "string" &&
            typeof hint.body === "string" &&
            typeof hint.at === "number" &&
            Date.now() - hint.at < 40 * 24 * 60 * 60 * 1000
          ) {
            data = { ...data, title: hint.title, body: hint.body };
            tag = "spendrr-exit";
          }
        } catch {
          // No hint: the generic text.
        }
      }
      // Not an exit: word the nudge in the app's language from the copy it left
      // on this device (src/lib/expiryCopy.ts). Without it the Worker's Czech
      // body stays.
      if (data.type === "expiry" && tag === "spendrr-expiry" && data.data && typeof data.data.stage === "string") {
        try {
          const cache = await caches.open("spendrr-expiry-copy");
          const res = await cache.match("/__expiry-copy");
          const copy = res ? await res.json() : null;
          const base = copy && typeof copy[data.data.stage] === "string" ? copy[data.data.stage] : null;
          if (base) {
            let body = base;
            // From the price at the device's own last look when it has both prices
            // (the Worker's figure counts from its last subscribe, up to a week
            // ago), else the Worker's.
            let pct = Number(data.data.pct);
            const price = Number(data.data.price);
            const baseline = Number(copy.baselinePriceUsd);
            if (price > 0 && baseline > 0) {
              const moved = ((price - baseline) / baseline) * 100;
              pct = Math.abs(moved) < 0.1 ? NaN : Math.round(moved * 10) / 10;
            }
            const move = pct > 0 ? copy.up : pct < 0 ? copy.down : null;
            if (data.data.stage === "first" && Number.isFinite(pct) && typeof move === "string") {
              const shown = Math.abs(pct).toLocaleString(typeof copy.lang === "string" ? copy.lang : undefined, {
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              });
              body = move.replace("{pct}", shown) + " " + base;
            }
            data = { ...data, body };
          }
        } catch {
          // No copy: the Worker's text.
        }
      }
      // A payment: worded in the app's language from the copy it left on this
      // device (src/lib/expiryCopy.ts), with the amount the Worker sent along.
      // Without the copy the Worker's Czech text stays.
      if (data.type === "payment" || (data.type === undefined && tag === "spendrr-payment")) {
        try {
          const cache = await caches.open("spendrr-expiry-copy");
          const res = await cache.match("/__expiry-copy");
          const copy = res ? await res.json() : null;
          const sats = data.data && Number(data.data.sats);
          if (copy && sats > 0 && typeof copy.payment === "string") {
            const shown = sats.toLocaleString(typeof copy.lang === "string" ? copy.lang : undefined);
            data = { ...data, body: copy.payment.replace("{sats}", shown) };
          } else if (copy && typeof copy.paymentNoAmount === "string") {
            data = { ...data, body: copy.paymentNoAmount };
          }
        } catch {
          // No copy: the Worker's text.
        }
      }
      await self.registration.showNotification(data.title, {
        body: data.body,
        icon: "/icon-192.png",
        // A separate transparent, single-shape asset — Android's status-bar
        // badge ignores color and masks by alpha channel, so the full-color
        // opaque-background app icon rendered as a solid square there. See
        // scripts/gen-icons.mjs / public/badge.svg.
        badge: "/badge-96.png",
        // A distinct tag per push kind — same tag would let an expiry nudge
        // silently replace (or get replaced by) an unrelated payment
        // notification in the OS tray instead of both showing.
        tag,
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const slot = event.notification.data && event.notification.data.chatSlot;
  const remind = event.notification.data && event.notification.data.remind;
  event.waitUntil(
    (async () => {
      // A chat notification opens its conversation: the slot goes to the app
      // by message, and through IndexedDB for an app that is not running yet
      // (nothing about the contact in the URL).
      if (typeof slot === "string") await self.spendrrChatPush.rememberOpen(slot);
      if (typeof remind === "string") await self.spendrrChatPush.rememberSchedule(remind);
      const clientsList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clientsList) {
        if ("focus" in client) {
          if (typeof slot === "string") client.postMessage({ type: "spendrr-open-chat", slot });
          if (typeof remind === "string") client.postMessage({ type: "spendrr-open-schedule", id: remind });
          return client.focus();
        }
      }
      return self.clients.openWindow("/");
    })(),
  );
});

// ---- Offline start ----------------------------------------------------------
// This worker serves exactly ONE build, the one it was shipped with:
//  - every file is checked against BUILD's SHA-256 when downloaded AND when read back (the page
//    can write to Cache Storage), and answered with BUILD's headers, so each realm keeps its CSP;
//  - the cached build is used only when the network fails or does not answer the navigation
//    in time, and is deleted as soon as another build is seen (a late answer never runs), so an older wallet never runs after a newer one touched the same data.
// Kill switch: flip to false and deploy; caches are wiped, the registration (and with it the
// payment and chat push) stays. Turn it off this way, not by reverting to an older sw.js.
const OFFLINE_CACHE_ALLOWED = true;
// Filled in by the build (swBuild.ts). Null on the dev server: no offline start there.
const BUILD = null;
const BUILD_CACHE_PREFIX = "spendrr-build-";
const COMPLETE_KEY = "/__sw-complete";
// A network that looks connected may never answer (weak signal, a VPN with no way out).
const NAV_TIMEOUT_MS = 5_000;
const SYNC_FETCH_TIMEOUT_MS = 45_000;
const SYNC_CONCURRENCY = 4;
const PINNED_CLIENT_TTL_MS = 60_000;

const offlineBuild = OFFLINE_CACHE_ALLOWED ? BUILD : null;
const buildCacheName = offlineBuild ? BUILD_CACHE_PREFIX + offlineBuild.version : null;
// Exists while another build is the last one a page ran: this one must not be opened offline then.
const RETIRED_CACHE_PREFIX = "spendrr-retired-";
const retiredCacheName = offlineBuild ? RETIRED_CACHE_PREFIX + offlineBuild.version : null;

let syncInFlight = null;
let syncAbort = null;
let generation = 0; // bumped to stop a running sync from completing
// Documents known to run this build (answered from the cache, or by the network with this
// build's shell): their /fetch-guard.js comes from the cache without waiting on the network.
const pinnedClients = new Map();

function inBuild(path) {
  return offlineBuild !== null && Object.prototype.hasOwnProperty.call(offlineBuild.files, path);
}

function pin(clientId) {
  if (!clientId) return;
  const now = Date.now();
  for (const [id, at] of pinnedClients) if (now - at > PINNED_CLIENT_TTL_MS) pinnedClients.delete(id);
  pinnedClients.set(clientId, now);
}

// A page names the /assets/ files it runs from: one that is not ours means another build ran.
function runsOtherBuild(running) {
  return (
    offlineBuild !== null &&
    Array.isArray(running) &&
    running.some((p) => typeof p === "string" && p.startsWith("/assets/") && !inBuild(p))
  );
}

// Pinning needs FetchEvent.resultingClientId; this covers a browser without it.
async function isRootDocument(clientId) {
  if (pinnedClients.has(clientId)) return true;
  try {
    const client = clientId ? await self.clients.get(clientId) : null;
    if (!client) return false;
    const path = new URL(client.url).pathname;
    return path === "/" || path === "/index.html";
  } catch {
    return false;
  }
}

async function readAll(reader) {
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out.buffer;
}

function headersOf(path) {
  return offlineBuild.headers[offlineBuild.files[path][1]];
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function stopSync() {
  generation++;
  if (syncAbort) syncAbort.abort();
  syncAbort = null;
  syncInFlight = null;
}

async function invalidate() {
  stopSync();
  try {
    if (buildCacheName) await caches.delete(buildCacheName);
  } catch {
    // Best-effort.
  }
}

async function retire() {
  stopSync();
  try {
    await caches.open(retiredCacheName); // first, so nothing reads the build while it is deleted
  } catch {
    // Best-effort.
  }
  await invalidate();
}

// Build caches other than this worker's own. The last two names are from the first beta.
async function dropCaches(alsoOwn) {
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter(
          (n) =>
            n === "spendrr-fonts" ||
            n === "spendrr-sw-state" ||
            (n.startsWith(BUILD_CACHE_PREFIX) && (alsoOwn || n !== buildCacheName)) ||
            (n.startsWith(RETIRED_CACHE_PREFIX) && (alsoOwn || n !== retiredCacheName)),
        )
        .map((n) => caches.delete(n)),
    );
  } catch {
    // Best-effort.
  }
}

async function purge() {
  stopSync();
  pinnedClients.clear();
  await dropCaches(true);
}

async function isComplete() {
  if (!buildCacheName || (await caches.has(retiredCacheName))) return false;
  if (!(await caches.has(buildCacheName))) return false;
  return !!(await (await caches.open(buildCacheName)).match(COMPLETE_KEY));
}

// A verified response for a file of this build, or null.
async function cachedFile(path) {
  const gen = generation; // changes when the cache is dropped while this read is under way
  try {
    if (!(await isComplete())) return null;
    const hit = await (await caches.open(buildCacheName)).match(path);
    const body = hit ? await hit.arrayBuffer() : null;
    const intact = body !== null && (await sha256Hex(body)) === offlineBuild.files[path][0];
    if (gen !== generation) return null;
    if (!intact) {
      await invalidate(); // missing or altered: drop it all, the next sync downloads again
      return null;
    }
    return new Response(body, { status: 200, headers: headersOf(path) });
  } catch {
    return null;
  }
}

async function download(path, signal) {
  // Hashed /assets/ names may come from the HTTP cache (no second WASM download). A copy that
  // does not match, or a request that fails (one racing the page's own load of the same file
  // can), is tried once more past that cache.
  const first = path.startsWith("/assets/") ? "default" : "no-store";
  for (const cacheMode of [first, "reload"]) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, SYNC_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(path, { cache: cacheMode, redirect: "error", signal: controller.signal });
      if (res.status !== 200) break;
      const body = await res.arrayBuffer();
      if ((await sha256Hex(body)) === offlineBuild.files[path][0]) return body;
    } catch (e) {
      if (signal.aborted || cacheMode === "reload") throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
  throw new Error("not this build: " + path);
}

async function cacheStatus() {
  return { activeVersion: (await isComplete()) ? offlineBuild.version : null };
}

async function syncBuildCache() {
  if (!offlineBuild) return { activeVersion: null };
  if (syncInFlight) return syncInFlight;
  const gen = generation;
  const abort = new AbortController();
  syncAbort = abort;

  const run = (async () => {
    try {
      if ((await caches.has(retiredCacheName)) || (await isComplete())) return await cacheStatus();
      const cache = await caches.open(buildCacheName);
      const store = async (path) => {
        const body = await download(path, abort.signal);
        if (gen !== generation) throw new Error("sync cancelled");
        await cache.put(path, new Response(body, { status: 200, headers: headersOf(path) }));
      };
      // The unhashed shell first: a server on another build fails here, before the large files.
      await store("/");
      await store("/fetch-guard.js");
      const rest = Object.keys(offlineBuild.files).filter((p) => p !== "/" && p !== "/fetch-guard.js");
      let next = 0;
      const worker = async () => {
        while (next < rest.length) await store(rest[next++]);
      };
      await Promise.all(Array.from({ length: SYNC_CONCURRENCY }, worker));
      if (gen !== generation) throw new Error("sync cancelled");
      await cache.put(COMPLETE_KEY, new Response("1"));
      await dropCaches(false);
    } catch {
      abort.abort();
      // A cancelled sync leaves the cache to whoever cancelled it.
      if (gen === generation) await caches.delete(buildCacheName);
    } finally {
      if (syncInFlight === run) syncInFlight = null;
      if (syncAbort === abort) syncAbort = null;
    }
    return cacheStatus();
  })();

  syncInFlight = run;
  return run;
}

self.addEventListener("install", () => {
  self.skipWaiting?.();
});

// A new worker is a new build: the older build's cache goes now, also when downloading the
// new one later fails. Never download here: every request waits for activation to finish.
self.addEventListener("activate", (event) => {
  if (!OFFLINE_CACHE_ALLOWED) event.waitUntil(purge());
  else if (offlineBuild) event.waitUntil(dropCaches(false));
});

// "spendrr-offline-running" comes as the page starts, before a wallet can be opened, and only
// to the worker that controls the page. A report never takes a retirement back: a late one
// from an older tab would. Only a navigation answered with this build's shell does (below).
// "spendrr-offline-sync" downloads the build; the first beta's pages still send their files in it.
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type !== "spendrr-offline-running" && data.type !== "spendrr-offline-sync") return;
  const replyPort = event.ports && event.ports[0];
  event.waitUntil(
    (async () => {
      if (runsOtherBuild(data.running)) await retire();
      const result = data.type === "spendrr-offline-sync" ? await syncBuildCache() : await cacheStatus();
      if (replyPort) replyPort.postMessage(result);
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (!offlineBuild) return;
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    if (url.pathname !== "/" && url.pathname !== "/index.html") return;
    event.respondWith(
      (async () => {
        // An answer is the status and its whole body (any status but 5xx, which goes to the
        // cache at once): a stalled body is none.
        let lost = false; // the cache won: the network answer is cancelled
        let netRes = null;
        let reader = null;
        const cancelNetwork = () => {
          lost = true;
          if (reader) reader.cancel().catch(() => {});
          if (netRes && netRes.body && !netRes.bodyUsed) netRes.body.cancel().catch(() => {});
        };
        const network = (async () => {
          const res = await fetch(req);
          netRes = res;
          if (lost) {
            cancelNetwork();
            return null;
          }
          if (res.status >= 500) return { res, hash: null };
          const copy = res.clone();
          reader = copy.body ? copy.body.getReader() : null;
          const body = reader ? await readAll(reader) : new ArrayBuffer(0);
          return { res, hash: res.status === 200 ? await sha256Hex(body) : null };
        })().catch(() => null); // null: offline, or the body broke off
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(resolve, NAV_TIMEOUT_MS, "timeout");
        });
        let answer = await Promise.race([network, timeout]);
        clearTimeout(timer);
        let cached = null;
        if (answer === "timeout") {
          cached = await cachedFile("/");
          if (cached) {
            cancelNetwork();
            answer = null;
          } else {
            answer = await network; // nothing to fall back to: keep waiting
          }
        }
        const res = answer && answer.res;
        if (res && res.status < 500) {
          if (res.status === 200) {
            // Before the page runs: it may be newer than the cache.
            if (answer.hash === offlineBuild.files["/"][0]) {
              // This build starts again (a rollback, say): it may be cached once more.
              try {
                await caches.delete(retiredCacheName);
              } catch {
                // Best-effort.
              }
              pin(event.resultingClientId);
            } else {
              await invalidate();
            }
            event.waitUntil(syncBuildCache());
          }
          return res;
        }
        cached = cached || (await cachedFile("/"));
        if (!cached) return res || Response.error();
        pin(event.resultingClientId);
        return cached;
      })(),
    );
    return;
  }

  if (url.pathname === "/fetch-guard.js") {
    event.respondWith(
      (async () => {
        // A page of this build: its own guard, verified, without waiting on the network.
        if (pinnedClients.has(event.clientId)) {
          const pinned = await cachedFile("/fetch-guard.js");
          if (pinned) return pinned;
        }
        let res = null;
        try {
          res = await fetch(req);
        } catch {
          // Offline.
        }
        if (res && res.status < 500) return res;
        // The cached guard only for a page at "/": that navigation went through this worker, so
        // a cache still here is its build. A page elsewhere (/@name, /g) may be newer.
        if (await isRootDocument(event.clientId)) {
          const cached = await cachedFile("/fetch-guard.js");
          if (cached) return cached;
        }
        return res || Response.error();
      })(),
    );
    return;
  }

  // Hashed assets and fonts: this build's own files from the cache, the rest from the network.
  if (url.pathname === "/" || !inBuild(url.pathname)) return;
  event.respondWith(
    (async () => {
      return (await cachedFile(url.pathname)) || fetch(req);
    })(),
  );
});
