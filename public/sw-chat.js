// Chat notifications for the Service Worker (sw.js imports this). A chat push
// carries a slot and a blob the sender encrypted with that contact's preview
// key (docs/chat-push-design.md). The key, the contact's name and the user's
// preview level sit in IndexedDB "spendrr-push", written by the open app
// (src/lib/chat/pushSlots.ts). Nothing here touches the network, the wallet or
// the chat key. The blob layout mirrors src/lib/chat/pushFormat.ts.
/* eslint-disable no-restricted-globals */
(function () {
  const DB_NAME = "spendrr-push";
  const AAD = "spendrr-push-v1";
  const MAX_AGE_S = 24 * 60 * 60;

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("slots")) db.createObjectStore("slots");
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function run(db, store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function b64urlDecode(s) {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function openBlob(key, blob) {
    try {
      const bytes = b64urlDecode(blob);
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(AAD) },
          key,
          bytes.slice(12),
        ),
      );
      let end = plain.length;
      while (end > 0 && plain[end - 1] === 0) end--;
      const body = JSON.parse(new TextDecoder().decode(plain.subarray(0, end)));
      return body && body.v === 1 && typeof body.n === "number" && typeof body.k === "string" ? body : null;
    } catch {
      return null;
    }
  }

  function sats(n, lang) {
    return Number(n).toLocaleString(typeof lang === "string" && lang ? lang : "cs-CZ").replace(/\s/g, " ");
  }

  function str(v, max) {
    return typeof v === "string" ? v.slice(0, max) : "";
  }

  // The words of a chat notification. The Czech set is the fallback; the app
  // leaves its own language's set in the cache (src/lib/expiryCopy.ts, same entry
  // sw.js reads for the expiry nudge), so the text is worded on the device.
  const CS_WORDS = {
    message: "Nová zpráva",
    payment: "Platba",
    request: "Žádost",
    schedule: "Opakovaná platba",
    reply: "Odpověď na žádost",
    remind: "Zaplatit",
    due: "Platba je splatná",
    lang: "cs-CZ",
  };

  async function words() {
    try {
      const cache = await caches.open("spendrr-expiry-copy");
      const res = await cache.match("/__expiry-copy");
      const copy = res ? await res.json() : null;
      const c = copy && typeof copy.chat === "object" && copy.chat ? copy.chat : null;
      if (!c) return CS_WORDS;
      const out = { ...CS_WORDS };
      for (const k of Object.keys(CS_WORDS)) if (k !== "lang" && typeof c[k] === "string" && c[k]) out[k] = c[k].slice(0, 80);
      if (typeof copy.lang === "string" && copy.lang) out.lang = copy.lang.slice(0, 20);
      return out;
    } catch {
      return CS_WORDS;
    }
  }

  // Title and text. `level` is the user's own choice on this device, applied
  // again here whatever the sender put in the blob.
  function describe(body, name, level, count, w = CS_WORDS) {
    const showName = level !== "none" && typeof name === "string" && name.length > 0;
    const title = (showName ? "@" + name : "Spendrr") + (count > 1 ? " (" + count + ")" : "");
    if (level === "none") return { title, body: w.message };
    const full = level === "text";
    const amount = full && typeof body.s === "number" && body.s > 0 ? sats(body.s, w.lang) + " sats" : "";
    const note = full ? str(body.o, 80) : "";
    const tail = (amount ? " " + amount : "") + (note ? " · " + note : "");
    switch (body.k) {
      case "payment":
        return { title, body: w.payment + tail };
      case "request":
        return { title, body: w.request + tail };
      case "schedule":
        return { title, body: w.schedule + tail };
      case "reply":
        return { title, body: w.reply };
      default:
        return { title, body: (full && str(body.x, 200)) || w.message };
    }
  }

  const FALLBACK = { title: "Spendrr", body: CS_WORDS.message, tag: "spendrr-chat", data: {} };

  // What to show for one chat push, or null for a replay (nothing to show).
  async function chatNotification(data, nowMs) {
    const w = await words();
    const fallback = { ...FALLBACK, body: w.message };
    if (!data || typeof data.s !== "string" || typeof data.b !== "string") return fallback;
    let db;
    try {
      db = await openDb();
    } catch {
      return fallback;
    }
    try {
      const rec = await run(db, "slots", "readonly", (s) => s.get(data.s));
      if (!rec || !rec.key) return fallback;
      const body = await openBlob(rec.key, data.b);
      if (!body) return fallback;
      if (body.n <= (rec.n || 0)) return null;
      const level = (await run(db, "meta", "readonly", (s) => s.get("level"))) || "text";
      const count = (rec.count || 0) + Math.max(1, Math.min(99, Number(body.c) || 1));
      await run(db, "slots", "readwrite", (s) => s.put({ ...rec, n: body.n, count }, data.s));
      const stale = typeof body.t !== "number" || nowMs / 1000 - body.t > MAX_AGE_S;
      const text = stale ? { title: FALLBACK.title, body: w.message } : describe(body, rec.name, level, count, w);
      return {
        ...text,
        // A payment from the chat and the generic push for the same amount
        // replace each other (sw.js). The amount is only the sender's claim,
        // so the tag carries it: it can't hide a payment of another size.
        tag: body.k === "payment" && body.s > 0 ? "spendrr-payment-" + Number(body.s) : "spendrr-chat-" + data.s,
        data: { chatSlot: data.s, chat: true, at: nowMs },
      };
    } catch {
      return fallback;
    } finally {
      db.close();
    }
  }

  async function unreadTotal() {
    let db;
    try {
      db = await openDb();
      const all = await run(db, "slots", "readonly", (s) => s.getAll());
      return (all || []).reduce((n, r) => n + (r && r.count ? r.count : 0), 0);
    } catch {
      return 0;
    } finally {
      if (db) db.close();
    }
  }

  async function rememberOpen(slot) {
    let db;
    try {
      db = await openDb();
      await run(db, "meta", "readwrite", (s) => s.put({ slot, at: Date.now() }, "pendingOpen"));
    } catch {
      // The app just opens on its home screen.
    } finally {
      if (db) db.close();
    }
  }

  // A payment reminder (src/lib/chat/reminderBlob.ts): sealed on the device with
  // the key in meta "remindKey", forwarded by the shard as it came. The text
  // follows the user's own preview level, as for chat. Anything that cannot be
  // opened shows the generic line the Worker sent.
  const REMIND_AAD = "spendrr-remind-v1";
  const remindFallback = (w) => ({ title: "Spendrr", body: w.due, tag: "spendrr-reminder", data: {} });

  async function reminderNotification(data) {
    const w = await words();
    const blob = data && data.data && typeof data.data.b === "string" ? data.data.b : null;
    if (!blob) return remindFallback(w);
    let db;
    try {
      db = await openDb();
      const key = await run(db, "meta", "readonly", (s) => s.get("remindKey"));
      if (!key) return remindFallback(w);
      const bytes = b64urlDecode(blob);
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(REMIND_AAD) },
          key,
          bytes.slice(12),
        ),
      );
      let end = plain.length;
      while (end > 0 && plain[end - 1] === 0) end--;
      const body = JSON.parse(new TextDecoder().decode(plain.subarray(0, end)));
      if (!body || body.v !== 1 || typeof body.id !== "string" || typeof body.s !== "number") return remindFallback(w);
      const level = (await run(db, "meta", "readonly", (s) => s.get("level"))) || "text";
      const name = level !== "none" && typeof body.n === "string" && body.n ? " @" + str(body.n, 40) : "";
      const amount = level === "text" ? " " + sats(body.s, w.lang) + " sats" : "";
      const note = level === "text" ? str(body.o, 60) : "";
      return {
        title: "Spendrr",
        body: w.remind + amount + name + (note ? " · " + note : ""),
        tag: "spendrr-reminder",
        data: { remind: body.id },
      };
    } catch {
      return remindFallback(w);
    } finally {
      if (db) db.close();
    }
  }

  // A tapped reminder, for an app that is not running yet (the schedule id goes
  // through IndexedDB, as the chat slot does).
  async function rememberSchedule(id) {
    let db;
    try {
      db = await openDb();
      await run(db, "meta", "readwrite", (s) => s.put({ id, at: Date.now() }, "pendingSchedule"));
    } catch {
      // The app just opens on its home screen.
    } finally {
      if (db) db.close();
    }
  }

  self.spendrrChatPush = { chatNotification, describe, openBlob, unreadTotal, rememberOpen, reminderNotification, rememberSchedule };
})();
