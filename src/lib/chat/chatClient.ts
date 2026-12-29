// Main-thread side of the money chat (beta): starts the chat worker, gets it
// the chat key straight from the wallet worker, keeps the message history and
// contacts, and publishes the key behind the user's @name. The chat key never
// comes here: what arrives is already decrypted and authenticated. The one key
// this realm holds is the store key (not extractable, chatStore.ts), for
// sealing what the chat keeps on this device.
import { useSyncExternalStore } from "react";
import { deliverChatKey, type WalletClient } from "../wallet/bark";
import { checkHandle } from "../names/handle";
import { parseNostrPubkey } from "./npub";
import { avatarAddressHash, avatarPictureUrl } from "../names/avatarKey";
import { cleanProfileName, ownProfileContent, profileNameFrom } from "./profile";
import { fetchMyName, lookupName, publishChatPubkey } from "../names/names";
import { ownCert } from "../names/ownCert";
import { buildBackup, mergeBackup, parseBackup } from "./chatBackup";
import { isReadReceiptsOn, clearNostrRetract, isNostrAppsOn, isNostrRetractPending } from "./chatEnabled";
import { parseSignal, signalContent, type Signal } from "./signals";
import { isSealed, open, seal } from "./chatStore";
import type { ChatEvent, ChatRequest, FoundPayers, PaymentToFind } from "./chatProtocol";
import {
  clampText,
  fallbackText,
  messageFromRumor,
  isInterval,
  payloadTags,
  reactionTags,
  replyTags,
  type Interval,
  type Payload,
} from "./messages";
import { KIND_CHAT, KIND_PHOTO_PART, KIND_REACTION, type Rumor } from "./nostr";
import { assemblePhoto, fromB64, jpegDimensions, newPhotoId, partFits, photoPartTags, splitPhoto, toB64, viewPhoto, type PhotoPart, type PhotoView } from "./photo";
import { nextDue } from "./recurrence";

// Rides on every outgoing message so the recipient can show who wrote, after
// checking that the name's published chat key really is the sender's.
const NAME_TAG = "spendrr-name";
// NIP-59 wraps are back-dated up to two days, so a resubscription has to reach
// that far behind the newest message already seen.
const WRAP_SKEW_S = 2 * 24 * 60 * 60;
const SINCE_KEY = "spendrr-chat-since-v1";
// Ids of messages deleted here. A relay hands a wrap out again on a later
// backfill, so a deleted message is remembered (and kept out) by id.
const DELETED_KEY = "spendrr-chat-deleted-v1";
const DELETED_MAX = 2000;

export interface StoredMessage {
  id: string;
  peer: string;
  from: string;
  createdAt: number;
  text: string;
  payload: Payload | null;
  outgoing: boolean;
  // See ChatMessage (messages.ts).
  reactTo?: string;
  replyTo?: string;
  // The @name the sender claims (NAME_TAG), unverified. Kept with the message
  // so a stranger's claim costs nothing until the user opens the request.
  claimedName?: string;
  // One part of a photo, kept (sealed) like any message but never shown on its
  // own: the screen gets one `photo` message per photo (projectPhoto).
  photoPart?: PhotoPart;
  photo?: PhotoView;
  // On a photo: the id of its first part's rumor, which is what reactions and
  // replies from other clients (and ours) point at. Unknown until that part is here.
  refId?: string;
  // Our own message not yet accepted by any relay. While it is pending or
  // failed the rumor is kept, so a retry publishes the very same message.
  delivery?: "sending" | "failed";
  rumor?: Rumor;
}

export interface Contact {
  pubkey: string;
  name?: string;
  address?: string;
  // In the conversation list (we wrote first, paid them, or accepted them);
  // otherwise their messages wait in Žádosti.
  accepted: boolean;
  blocked?: boolean;
  // The name now points at a different chat key than the one we knew.
  keyChanged?: boolean;
  // The user compared the safety code (safety.ts) with this person. Bound to
  // this key: a new key behind the same name is a new, unverified contact.
  verified?: boolean;
  // The name in their Nostr profile (profile.ts), for a contact known only by
  // key. Unverified: shown with a "~", never as an @name. `profileAt` is when
  // it was last asked for, so a person without one is not asked again at once.
  profileName?: string;
  profileAt?: number;
  // The user's own name for this person (setContactNickname). Wins over every
  // other name on screen; synced through the relay backup like the other choices.
  nickname?: string;
  // When the user's choice about this contact last changed; the backup on the
  // relays merges per contact by it (chatBackup.ts).
  updatedAt?: number;
}

export interface Schedule {
  id: string;
  peer: string;
  kind: "send" | "pay-request";
  sats: number;
  every: Interval;
  nextDue: number;
  note?: string;
}

export interface ChatState {
  status: "off" | "starting" | "ready" | "error";
  error?: string;
  pubkey: string | null;
  myName: string | null;
  relays: { connected: number; total: number };
  // No relay for a while (not just still connecting): the UI says so.
  offline: boolean;
  // What a contact is doing right now (signals.ts), cleared when it stops or
  // goes quiet.
  activity: Record<string, "text" | "amount">;
  // The newest of our messages each contact has read, if they share it and
  // we do too (read receipts are both ways).
  readUpTo: Record<string, number>;
  // The newest message from each contact the user has seen here, for the
  // "Nové zprávy" divider. Stored sealed with the rest: it lists who you talk to.
  peerRead: Record<string, number>;
  messages: StoredMessage[];
  contacts: Record<string, Contact>;
  schedules: Schedule[];
}

let state: ChatState = {
  status: "off",
  pubkey: null,
  myName: null,
  relays: { connected: 0, total: 0 },
  offline: false,
  activity: {},
  readUpTo: {},
  peerRead: {},
  messages: [],
  contacts: {},
  schedules: [],
};
const listeners = new Set<() => void>();

function setState(patch: Partial<ChatState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

// For code outside React that follows the chat state (reminderSync.ts).
export function subscribeChat(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChat(): ChatState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

// ---- persistence (per chat identity) ----------------------------------------

function lsKey(kind: string, pubkey: string): string {
  return `spendrr-chat-${kind}-v1-${pubkey.slice(0, 16)}`;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage blocked or full: the chat keeps working for this session
  }
}

// Everything below that belongs to one chat identity is stored sealed with its
// store key (chatStore.ts). Writes go through one chain, so two saves of the
// same record land in the order they were made.
let storeKey: CryptoKey | null = null;
let storeChain: Promise<void> = Promise.resolve();

function enqueueStore(task: () => Promise<void>): void {
  storeChain = storeChain.then(task).catch((e: unknown) => console.error("[chat] store", e));
}

function writeSealed(kind: string, value: unknown): void {
  const pubkey = state.pubkey;
  const key = storeKey;
  if (!pubkey || !key) return;
  enqueueStore(async () => {
    const sealed = await seal(key, kind, value);
    if (storeKey !== key) return;
    try {
      localStorage.setItem(lsKey(kind, pubkey), JSON.stringify(sealed));
    } catch {
      // storage blocked or full: the chat keeps working for this session
    }
  });
}

// `legacy` is a value still stored in the clear by an earlier version: used,
// and written back sealed by the caller.
async function readSealed<T>(kind: string, pubkey: string, key: CryptoKey, fallback: T): Promise<{ value: T; legacy: boolean }> {
  let parsed: unknown;
  try {
    const raw = localStorage.getItem(lsKey(kind, pubkey));
    if (!raw) return { value: fallback, legacy: false };
    parsed = JSON.parse(raw);
  } catch {
    return { value: fallback, legacy: false };
  }
  if (isSealed(parsed)) return { value: (await open<T>(key, kind, parsed)) ?? fallback, legacy: false };
  return { value: parsed as T, legacy: true };
}

let db: IDBDatabase | null = null;

function openDb(pubkey: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`spendrr-chat-${pubkey.slice(0, 16)}`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("messages", { keyPath: "id" });
    req.onsuccess = () => {
      const opened = req.result;
      // Someone wants to delete it (a wallet reset, here or in another tab): an open connection would hold that up.
      opened.onversionchange = () => {
        opened.close();
        if (db === opened) db = null;
      };
      resolve(opened);
    };
    req.onerror = () => reject(req.error);
  });
}

// Records are { id, iv, ct }. One that is a whole message in the clear comes
// from an earlier version: it is used and comes back as `legacy` to be sealed.
async function loadMessages(d: IDBDatabase, key: CryptoKey): Promise<{ messages: StoredMessage[]; legacy: StoredMessage[] }> {
  const records = await new Promise<unknown[]>((resolve, reject) => {
    const req = d.transaction("messages").objectStore("messages").getAll();
    req.onsuccess = () => resolve(req.result as unknown[]);
    req.onerror = () => reject(req.error);
  });
  const legacy: StoredMessage[] = [];
  const opened = await Promise.all(
    records.map(async (r) => {
      const rec = r as { id?: unknown } & Partial<StoredMessage>;
      if (typeof rec.id !== "string") return null;
      if (isSealed(rec)) return open<StoredMessage>(key, `msg:${rec.id}`, rec);
      if (typeof rec.text === "string" && typeof rec.peer === "string") {
        legacy.push(rec as StoredMessage);
        return rec as StoredMessage;
      }
      return null;
    }),
  );
  const messages = opened.filter((m): m is StoredMessage => m !== null).sort((a, b) => a.createdAt - b.createdAt);
  return { messages, legacy };
}

function removeStored(id: string): void {
  try {
    db?.transaction("messages", "readwrite").objectStore("messages").delete(id);
  } catch (e) {
    console.error("[chat] delete failed", e);
  }
}

function rememberDeleted(ids: string[]): void {
  for (const id of ids) knownIds.add(id);
  writeJson(DELETED_KEY, [...readJson<string[]>(DELETED_KEY, []), ...ids].slice(-DELETED_MAX));
}

// Deletes one of our own messages on this device only: the other side keeps
// theirs (a sent message cannot be pulled back). A photo goes with all its parts.
// Not while it is still being sent.
export function deleteOwnMessage(id: string): void {
  if (id.startsWith(PHOTO_PREFIX)) {
    const key = id.slice(PHOTO_PREFIX.length);
    const view = state.messages.find((m) => m.id === id);
    if (!view?.outgoing || view.delivery === "sending") return;
    const ids = [...(photoParts.get(key)?.values() ?? [])].map((m) => m.id);
    rememberDeleted(ids);
    for (const partId of ids) {
      removeStored(partId);
      partPhoto.delete(partId);
    }
    photoParts.delete(key);
    photoDims.delete(key);
    outgoingPhotos.delete(key);
    dirtyPhotos.delete(key);
    setState({ messages: state.messages.filter((m) => m.id !== id) });
    return;
  }
  const m = state.messages.find((x) => x.id === id);
  if (!m?.outgoing || m.delivery === "sending") return;
  rememberDeleted([id]);
  deleteMessage(id);
}

function deleteMessage(id: string): void {
  removeStored(id);
  setState({ messages: state.messages.filter((m) => m.id !== id) });
}

// The data of one stored photo part. Parts are held in memory without it.
async function readPartData(d: IDBDatabase, key: CryptoKey, id: string): Promise<string | null> {
  const rec = await new Promise<unknown>((resolve, reject) => {
    const req = d.transaction("messages").objectStore("messages").get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (!isSealed(rec)) return null;
  const m = await open<StoredMessage>(key, `msg:${id}`, rec);
  const data = m?.photoPart?.data;
  return typeof data === "string" && data.length > 0 ? data : null;
}

function saveMessage(m: StoredMessage): void {
  const d = db;
  const key = storeKey;
  if (!d || !key) return;
  enqueueStore(async () => {
    let value = m;
    // A part held without its data (updatePart): the stored record keeps it.
    if (m.photoPart && m.photoPart.data === "") {
      const data = await readPartData(d, key, m.id).catch(() => null);
      if (data === null) return;
      value = { ...m, photoPart: { ...m.photoPart, data } };
    }
    const sealed = await seal(key, `msg:${m.id}`, value);
    if (db !== d) return;
    try {
      d.transaction("messages", "readwrite").objectStore("messages").put({ id: m.id, ...sealed });
    } catch (e) {
      console.error("[chat] save failed", e);
    }
  });
}

function sameContact(a: Contact, b: Contact): boolean {
  return a.name === b.name && a.nickname === b.nickname && a.accepted === b.accepted && !!a.blocked === !!b.blocked && !!a.verified === !!b.verified;
}

// `stamp` marks the contacts whose name or choice changed as edited now; a
// merge from the backup keeps the times it brings instead.
function saveContacts(contacts: Record<string, Contact>, stamp = true): void {
  let next = contacts;
  if (stamp) {
    const now = Date.now();
    next = { ...contacts };
    for (const [pk, c] of Object.entries(contacts)) {
      const prev = state.contacts[pk];
      if (!prev || !sameContact(prev, c)) next[pk] = { ...c, updatedAt: now };
    }
  }
  writeSealed("contacts", next);
  setState({ contacts: next });
  scheduleBackup();
  pushHooks?.onContactsChanged();
}

let schedulesAt = 0;

function saveSchedules(schedules: Schedule[], at = Date.now()): void {
  schedulesAt = at;
  writeSealed("schedules", schedules);
  writeSealed("schedules-at", at);
  setState({ schedules });
  scheduleBackup();
}

function updateMessage(id: string, patch: (m: StoredMessage) => StoredMessage): void {
  let changed: StoredMessage | null = null;
  const messages = state.messages.map((m) => {
    if (m.id !== id) return m;
    changed = patch(m);
    return changed;
  });
  if (!changed) return;
  saveMessage(changed);
  setState({ messages });
}

function setDelivered(id: string): void {
  updateMessage(id, (m) => {
    const { delivery: _delivery, rumor: _rumor, ...rest } = m;
    return rest;
  });
}

// ---- backup on the relays (chatBackup.ts) -----------------------------------

// A few seconds of quiet before writing, so accepting three requests in a row
// is one event, not three.
const BACKUP_DELAY_MS = 4000;
let backupTimer: number | null = null;
// Off until the worker says the relays returned the stored state (selfSynced).
let backupAllowed = false;
// The last state written or received, as text: an unchanged state is not
// written again.
let lastBackupJson: string | null = null;
// A state that arrived before onReady finished loading the local one.
let pendingSelfState: string | null = null;
// Messages and push control messages from before that point. The worker's own
// dedupe passes each on only once, so one dropped here would stay missing
// until the next start of the chat.
let pendingEvents: Extract<ChatEvent, { type: "rumor" | "control" }>[] = [];

function currentBackupJson(): string {
  const contacts = Object.values(state.contacts).map((c) => ({ ...c, updatedAt: c.updatedAt ?? 0 }));
  return JSON.stringify(buildBackup(contacts, state.schedules, schedulesAt));
}

function scheduleBackup(): void {
  if (!backupAllowed || !worker || state.status !== "ready") return;
  if (backupTimer !== null) window.clearTimeout(backupTimer);
  backupTimer = window.setTimeout(() => {
    backupTimer = null;
    void writeBackup();
  }, BACKUP_DELAY_MS);
}

async function writeBackup(): Promise<void> {
  const json = currentBackupJson();
  if (json === lastBackupJson) return;
  // Nothing chosen yet and nothing stored: no point creating an empty event.
  if (lastBackupJson === null && state.schedules.length === 0 && !Object.values(state.contacts).some((c) => c.accepted || c.blocked)) return;
  try {
    await call({ type: "saveState", reqId: nextReqId++, json });
    lastBackupJson = json;
  } catch (e) {
    console.error("[chat] saving contacts failed", e);
  }
}

function applySelfState(json: string): void {
  const remote = parseBackup(json);
  if (!remote) return;
  const merged = mergeBackup(state.contacts, state.schedules, schedulesAt, remote);
  lastBackupJson = JSON.stringify(buildBackup(remote.contacts, remote.schedules, remote.schedulesAt));
  saveContacts(merged.contacts, false);
  if (merged.schedulesAt !== schedulesAt) saveSchedules(merged.schedules, merged.schedulesAt);
  // Addresses are not in the backup: each restored contact gets its own again
  // from the registry, only if the name still publishes that contact's key.
  for (const c of merged.needsAddress) void verifyClaimedName(c.pubkey, c.name);
}

// ---- push hooks (chatPush.ts) -----------------------------------------------

// Chat push lives in its own module and hears about the chat through these;
// the chat itself works the same with nothing registered.
export interface ChatPushHooks {
  onReady(): void;
  onStop(): void;
  onContactsChanged(): void;
  onControl(from: string, content: string, createdAt: number): void;
  // Something live came from this contact (a message or a signal): they are
  // looking at the chat right now.
  onHeard(peer: string): void;
  // Our message reached a relay.
  onDelivered(message: StoredMessage): void;
}

let pushHooks: ChatPushHooks | null = null;

export function setChatPushHooks(hooks: ChatPushHooks | null): void {
  pushHooks = hooks;
}

export function getChatState(): ChatState {
  return state;
}

// Sealed records of the current identity for chat push. Only a sealed value
// counts: there is no older clear format to migrate.
export async function loadPushRecord<T>(kind: "push-slots" | "push-grants", fallback: T): Promise<T> {
  const pubkey = state.pubkey;
  const key = storeKey;
  if (!pubkey || !key) return fallback;
  try {
    const raw = localStorage.getItem(lsKey(kind, pubkey));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!isSealed(parsed)) return fallback;
    return (await open<T>(key, kind, parsed)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function savePushRecord(kind: "push-slots" | "push-grants", value: unknown): void {
  writeSealed(kind, value);
}

export async function sendControl(peer: string, content: string): Promise<void> {
  await call({ type: "control", reqId: nextReqId++, to: peer, content });
}

// ---- worker -----------------------------------------------------------------

let worker: Worker | null = null;
let nextReqId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let startedFor: WalletClient | null = null;

function call(req: ChatRequest & { reqId: number }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!worker) {
      reject(new Error("chat off"));
      return;
    }
    pending.set(req.reqId, { resolve, reject });
    worker.postMessage(req);
  });
}

function onWorkerEvent(e: ChatEvent): void {
  switch (e.type) {
    case "ready":
      void onReady(e.pubkey, e.storeKey);
      return;
    case "rumor":
      if (state.pubkey === null) pendingEvents.push(e);
      else void onRumor(e.rumor, e.sendReq);
      return;
    case "selfState":
      if (state.status === "ready") applySelfState(e.json);
      else pendingSelfState = e.json;
      return;
    case "signal":
      onSignal(e.from, e.content, e.createdAt);
      return;
    case "control":
      if (state.pubkey === null) pendingEvents.push(e);
      else pushHooks?.onControl(e.from, e.content, e.createdAt);
      return;
    case "selfSynced":
      backupAllowed = true;
      scheduleBackup();
      return;
    case "relays":
      setState({ relays: { connected: e.connected, total: e.total } });
      trackOffline(e.connected);
      return;
    case "result": {
      const p = pending.get(e.reqId);
      if (!p) return;
      pending.delete(e.reqId);
      if (e.ok) p.resolve(e.value);
      else p.reject(new Error(e.error));
      return;
    }
    case "error":
      setState({ status: "error", error: e.error });
      return;
  }
}

// Connecting is quiet: a relay that is still opening is not "offline". Only
// when none has been reachable for a while does the UI say so.
const OFFLINE_AFTER_MS = 8000;
let offlineTimer: number | null = null;

function trackOffline(connected: number): void {
  if (connected > 0) {
    if (offlineTimer !== null) window.clearTimeout(offlineTimer);
    offlineTimer = null;
    if (state.offline) setState({ offline: false });
    return;
  }
  if (offlineTimer !== null || state.offline) return;
  offlineTimer = window.setTimeout(() => {
    offlineTimer = null;
    if (worker && state.relays.connected === 0) setState({ offline: true });
  }, OFFLINE_AFTER_MS);
}

// Bumped by every start and stop, so an onReady still awaiting storage
// cannot hand its results to the next session.
let session = 0;

// The old per-browser, unsealed map of who was read up to when (chatRead.ts
// kept it before it moved in here).
const LEGACY_PEER_READ_KEY = "spendrr-chat-peer-read-v1";
// A wallet-to-chat-identity hint an earlier version kept to show stored
// conversations before the key arrived; the key now comes at once.
const LEGACY_IDENTITY_KEY = "spendrr-chat-identity-v1";

async function onReady(pubkey: string, key: CryptoKey): Promise<void> {
  const mine = session;
  storeKey = key;
  const [contactsR, schedulesR, schedulesAtR, readByR, peerReadR] = await Promise.all([
    readSealed<Record<string, Contact>>("contacts", pubkey, key, {}),
    readSealed<Schedule[]>("schedules", pubkey, key, []),
    readSealed<number>("schedules-at", pubkey, key, 0),
    readSealed<Record<string, number>>("read-by", pubkey, key, {}),
    readSealed<Record<string, number>>("peer-read", pubkey, key, {}),
  ]);
  let opened: IDBDatabase | null = null;
  try {
    opened = await openDb(pubkey);
  } catch (e) {
    console.error("[chat] IndexedDB unavailable", e);
  }
  const loaded = opened ? await loadMessages(opened, key) : { messages: [], legacy: [] };
  if (mine !== session) {
    opened?.close();
    return;
  }
  db = opened;
  const contacts = contactsR.value;
  const schedules = schedulesR.value;
  schedulesAt = schedulesAtR.value;
  let peerRead = peerReadR.value;
  let legacyPeerRead = false;
  try {
    const old = localStorage.getItem(LEGACY_PEER_READ_KEY);
    if (old) {
      peerRead = { ...(JSON.parse(old) as Record<string, number>), ...peerRead };
      legacyPeerRead = true;
    }
  } catch {
    // unreadable: the divider just starts fresh
  }
  // A send still pending from an earlier session died with that worker.
  const stored = loaded.messages.map((m) => (m.delivery === "sending" ? { ...m, delivery: "failed" as const } : m));
  knownIds = new Set([...stored.map((m) => m.id), ...readJson<string[]>(DELETED_KEY, [])]);
  pendingCounts = new Map();
  const messages = collectPhotos(stored);
  // One per photo, not per part, as when it arrived (onRumor).
  for (const m of messages) {
    if (!m.outgoing && !contacts[m.peer]?.accepted) pendingCounts.set(m.peer, (pendingCounts.get(m.peer) ?? 0) + 1);
  }
  const readUpTo = readByR.value;
  setState({ status: "ready", pubkey, contacts, schedules, messages, readUpTo, peerRead });
  // What an earlier version left in the clear is sealed now and the clear
  // copy goes.
  for (const m of loaded.legacy) saveMessage(m);
  if (contactsR.legacy) writeSealed("contacts", contacts);
  if (schedulesR.legacy) writeSealed("schedules", schedules);
  if (schedulesAtR.legacy) writeSealed("schedules-at", schedulesAt);
  if (readByR.legacy) writeSealed("read-by", readUpTo);
  try {
    localStorage.removeItem(LEGACY_IDENTITY_KEY);
  } catch {
    // storage blocked: it stays, unused
  }
  if (peerReadR.legacy || legacyPeerRead) {
    writeSealed("peer-read", peerRead);
    try {
      localStorage.removeItem(LEGACY_PEER_READ_KEY);
    } catch {
      // storage blocked: it stays, unused
    }
  }
  if (pendingSelfState !== null) {
    applySelfState(pendingSelfState);
    pendingSelfState = null;
  }
  // After the stored contacts and their backup: both decide who is blocked or a stranger.
  const early = pendingEvents;
  pendingEvents = [];
  for (const e of early) onWorkerEvent(e);
  scheduleBackup();
  if (startedFor) void ensureNameBinding(startedFor, pubkey);
  if (isNostrRetractPending()) void applyNostrApps();
  pushHooks?.onReady();
}

function peerOf(rumor: Rumor, me: string): string | null {
  if (rumor.pubkey !== me) return rumor.pubkey;
  return rumor.tags.find((t) => t[0] === "p" && typeof t[1] === "string")?.[1] ?? null;
}

// A rumor's created_at is whatever its author wrote. Clamped to the moment it
// arrived (with a little clock slack) before it orders the conversation or
// moves `since`: a single message dated in the future would otherwise make
// every later session subscribe from that future and receive nothing.
const CLOCK_SLACK_S = 5 * 60;

// The ids already stored, so the dedupe is not a scan of every message; the
// messages themselves are merged in batches, so a backfill of hundreds of
// wraps is one sort and one render instead of one per message.
let knownIds = new Set<string>();
let incoming: StoredMessage[] = [];
let flushScheduled = false;

function flushIncoming(): void {
  flushScheduled = false;
  if (incoming.length === 0) return;
  const batch = incoming;
  incoming = [];
  setState({ messages: [...state.messages, ...batch].sort((a, b) => a.createdAt - b.createdAt) });
}

// Strangers (Žádosti) are bounded: anyone can mint keys and write, so without
// limits a flood of them would fill IndexedDB and memory. Past these caps their
// messages are simply not kept. Accepted contacts are not limited.
const MAX_PENDING_SENDERS = 50;
const MAX_PENDING_PER_SENDER = 20;
let pendingCounts = new Map<string, number>();

function admitPending(peer: string): boolean {
  const count = pendingCounts.get(peer) ?? 0;
  if (count === 0 && pendingCounts.size >= MAX_PENDING_SENDERS) return false;
  if (count >= MAX_PENDING_PER_SENDER) return false;
  pendingCounts.set(peer, count + 1);
  return true;
}

// ---- live signals (signals.ts) ----------------------------------------------

// A typing signal is repeated while the user types; without one for this long
// the indicator goes away on its own.
const ACTIVITY_TTL_MS = 6000;
const TYPING_REPEAT_MS = 2500;
const activityTimers = new Map<string, number>();
const lastTypingSent = new Map<string, number>();
const lastReadSent = new Map<string, number>();

function clearActivity(peer: string): void {
  const timer = activityTimers.get(peer);
  if (timer !== undefined) window.clearTimeout(timer);
  activityTimers.delete(peer);
  if (state.activity[peer] === undefined) return;
  const { [peer]: _gone, ...rest } = state.activity;
  setState({ activity: rest });
}

function onSignal(from: string, content: string, createdAt: number): void {
  // Only people in the conversation list; a stranger's "typing" is noise.
  const c = state.contacts[from];
  if (!c?.accepted || c.blocked) return;
  const nowS = Math.floor(Date.now() / 1000);
  if (Math.abs(nowS - createdAt) > 60) return;
  const signal = parseSignal(content);
  if (!signal) return;
  pushHooks?.onHeard(from);
  if (signal.t === "stop") {
    clearActivity(from);
    return;
  }
  if (signal.t === "typing") {
    const prev = activityTimers.get(from);
    if (prev !== undefined) window.clearTimeout(prev);
    activityTimers.set(from, window.setTimeout(() => clearActivity(from), ACTIVITY_TTL_MS));
    if (state.activity[from] !== signal.what) setState({ activity: { ...state.activity, [from]: signal.what } });
    return;
  }
  if (!isReadReceiptsOn()) return;
  // A read mark can only be about something that exists: never ahead of now.
  const upTo = Math.min(signal.upTo, nowS + CLOCK_SLACK_S);
  if ((state.readUpTo[from] ?? 0) >= upTo) return;
  const readUpTo = { ...state.readUpTo, [from]: upTo };
  writeSealed("read-by", readUpTo);
  setState({ readUpTo });
}

function postSignal(peer: string, signal: Signal): void {
  if (!worker || state.status !== "ready") return;
  worker.postMessage({ type: "signal", to: peer, content: signalContent(signal) } satisfies ChatRequest);
}

// Called on every keystroke (or while the pay sheet is open); sends at most
// one signal every couple of seconds per peer and kind.
export function sendTyping(peer: string, what: "text" | "amount"): void {
  const key = `${peer}|${what}`;
  const now = Date.now();
  if (now - (lastTypingSent.get(key) ?? 0) < TYPING_REPEAT_MS) return;
  lastTypingSent.set(key, now);
  postSignal(peer, { t: "typing", what });
}

export function sendTypingStop(peer: string): void {
  const recent = [...lastTypingSent.entries()].some(
    ([k, at]) => k.startsWith(`${peer}|`) && Date.now() - at < ACTIVITY_TTL_MS,
  );
  for (const k of [...lastTypingSent.keys()]) if (k.startsWith(`${peer}|`)) lastTypingSent.delete(k);
  if (recent) postSignal(peer, { t: "stop" });
}

// The conversation is on screen and its newest message from `peer` is
// `upTo`: tell them, if read receipts are on.
export function sendRead(peer: string, upTo: number): void {
  if (!isReadReceiptsOn() || (lastReadSent.get(peer) ?? 0) >= upTo) return;
  lastReadSent.set(peer, upTo);
  postSignal(peer, { t: "read", upTo });
}

export function peerLastRead(peer: string): number {
  return state.peerRead[peer] ?? 0;
}

export function markPeerRead(peer: string, upTo: number): void {
  if ((state.peerRead[peer] ?? 0) >= upTo) return;
  const peerRead = { ...state.peerRead, [peer]: upTo };
  setState({ peerRead });
  writeSealed("peer-read", peerRead);
}

// Our sends in flight: the worker's request id to the message it built.
const sendIds = new Map<number, string>();

async function onRumor(rumor: Rumor, sendReq?: number): Promise<void> {
  const me = state.pubkey;
  if (!me) return;
  const msg = messageFromRumor(rumor);
  const peer = peerOf(rumor, me);
  if (!msg || !peer) return;
  const outgoing = rumor.pubkey === me;
  if (knownIds.has(msg.id)) {
    // Our copy came back from a relay, and the worker sends that copy only
    // after the recipient's was accepted: a send we marked failed (a timeout
    // in an earlier session) did arrive.
    if (outgoing && sendReq === undefined) {
      if (msg.photoPart) {
        // Parts live in photoParts, not state.messages.
        const key = partPhoto.get(msg.id);
        const held = key ? [...(photoParts.get(key)?.values() ?? [])].find((p) => p.id === msg.id) : undefined;
        if (held?.delivery) updatePart(msg.id, partDelivered);
      } else {
        const known = state.messages.find((m) => m.id === msg.id);
        if (known?.delivery) setDelivered(msg.id);
      }
    }
    return;
  }
  const contact = state.contacts[peer];
  // Nothing from a blocked sender is kept, so spam cannot fill the device.
  if (!outgoing && contact?.blocked) return;
  // A photo part that does not fit its photo is dropped before it is stored.
  const newPhoto = !!msg.photoPart && !photoParts.has(photoKey(msg.from, msg.photoPart.id));
  if (msg.photoPart && !photoPartFits(msg.from, msg.photoPart)) return;
  if (!outgoing && newPhoto && photoQuotaFull(msg.from, (msg.photoPart as PhotoPart).id, !!contact?.accepted)) return;
  // A photo counts once for a stranger, at its first part; the rest are bounded by its part count.
  if (!outgoing && !contact?.accepted && !(msg.photoPart && !newPhoto) && !admitPending(peer)) return;
  knownIds.add(msg.id);
  const nowS = Math.floor(Date.now() / 1000);
  const createdAt = Math.min(msg.createdAt, nowS + CLOCK_SLACK_S);
  const claimed = outgoing ? undefined : rumor.tags.find((t) => t[0] === NAME_TAG)?.[1];
  const claimedName = claimed && checkHandle(claimed).ok ? claimed : undefined;
  // Their message is here: whatever they were typing is done.
  if (!outgoing && !msg.reactTo) clearActivity(peer);
  // A message from the last moments (not a backfill) means they are here.
  if (!outgoing && sendReq === undefined && nowS - createdAt < 120) pushHooks?.onHeard(peer);
  const pending = sendReq !== undefined ? { delivery: "sending" as const, rumor } : {};
  const stored: StoredMessage = { ...msg, createdAt, peer, outgoing, ...(claimedName ? { claimedName } : {}), ...pending };
  saveMessage(stored);
  if (stored.photoPart) {
    if (sendReq !== undefined) sendIds.set(sendReq, msg.id);
    addPhotoPart(stored);
  } else if (sendReq !== undefined) {
    // Our own message shows at once, not with the next batch.
    sendIds.set(sendReq, msg.id);
    setState({ messages: [...state.messages, stored].sort((a, b) => a.createdAt - b.createdAt) });
  } else {
    incoming.push(stored);
    if (!flushScheduled) {
      flushScheduled = true;
      setTimeout(flushIncoming, 0);
    }
  }
  writeJson(SINCE_KEY, Math.max(readJson<number>(SINCE_KEY, 0), Math.min(createdAt, nowS)));

  // A stranger's claim waits until the user opens the request
  // (verifyContactName); only accepted contacts are checked as messages come.
  if (!outgoing && contact?.accepted && claimedName && claimedName !== contact.name) {
    await verifyClaimedName(peer, claimedName);
  }
}

// Each check is a Worker request (and on a miss a Durable Object request) on
// the account-wide budget, and the claim is chosen by whoever
// writes. So a (sender, name) pair is checked at most every few hours, failures
// included, and all checks share a small per-minute allowance.
const NAME_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const NAME_CHECKS_PER_MINUTE = 10;
const nameChecks = new Map<string, number>();
let checkWindowStart = 0;
let checksInWindow = 0;

function mayCheckName(peer: string, name: string): boolean {
  const now = Date.now();
  const key = `${peer}|${name}`;
  const last = nameChecks.get(key);
  if (last !== undefined && now - last < NAME_CHECK_TTL_MS) return false;
  if (now - checkWindowStart >= 60_000) {
    checkWindowStart = now;
    checksInWindow = 0;
  }
  if (checksInWindow >= NAME_CHECKS_PER_MINUTE) return false;
  checksInWindow++;
  nameChecks.set(key, now);
  if (nameChecks.size > 1000) nameChecks.delete(nameChecks.keys().next().value as string);
  return true;
}

// A name is shown for a sender only when that name's registry record publishes
// exactly the sender's key; anything else stays an unnamed key.
async function verifyClaimedName(peer: string, name: string): Promise<void> {
  if (!mayCheckName(peer, name)) return;
  const found = await lookupName(name);
  if (found.kind !== "found" || found.chatPubkey !== peer) return;
  const c = state.contacts[peer] ?? { pubkey: peer, accepted: false };
  saveContacts({ ...state.contacts, [peer]: { ...c, name: found.name, address: found.address } });
}

// Opening a conversation: a contact restored from the backup has its name but
// no address yet; a request gets the name its newest message claims checked.
export function verifyContactName(peer: string): void {
  const c = state.contacts[peer];
  if (c?.name && !c.address) {
    void verifyClaimedName(peer, c.name);
    return;
  }
  if (c?.name) return;
  const claimed = [...state.messages].reverse().find((m) => m.peer === peer && m.claimedName)?.claimedName;
  if (claimed) void verifyClaimedName(peer, claimed);
}

// Publishes our chat key behind our @name when the registry does not have it
// yet. Without a name there is nothing to publish; chat then only works with
// people we write to first.
// Every check is a mailbox proof, a Worker request, a Durable Object request
// and a call to the Ark server, all on the account's daily budget. So the
// answer is remembered: a bound name is re-checked weekly (moderation, another
// device), no name every few minutes at most (the user may be registering one
// right now), and the profile screen drops the memory when the name changes
// (invalidateChatNameBinding).
const BINDING_KEY = "spendrr-chat-binding-v1";
const BOUND_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
const UNBOUND_RECHECK_MS = 10 * 60 * 1000;

type Binding = { pubkey: string; name: string | null; checkedAt: number; ln?: boolean; address?: string };

// Our own kind 0 profile (profile.ts ownProfileContent): published once the
// name is bound to the chat key, again when its content changes, and monthly
// so a relay that dropped it gets it back. Not published for someone with no
// name, and never before the binding, or the nip05 in it would not verify.
const PROFILE_KEY = "spendrr-chat-own-profile-v1";
const PROFILE_REPUBLISH_MS = 30 * 24 * 60 * 60 * 1000;
type OwnProfile = { pubkey: string; content: string; at: number };
let ownProfileInFlight = false;
let addressRefetchTried = false;
let certRefetchTried = false;

async function syncOwnProfile(pubkey: string, name: string | null, ln: boolean, address?: string): Promise<void> {
  if (ownProfileInFlight || !isNostrAppsOn()) return;
  ownProfileInFlight = true;
  try {
    const picture = address ? avatarPictureUrl(await avatarAddressHash(address)) : undefined;
    const content = ownProfileContent(name, ln, picture);
    const last = readJson<OwnProfile | null>(PROFILE_KEY, null);
    const same = last !== null && last.pubkey === pubkey && last.content === content;
    if (!name && (last === null || last.pubkey !== pubkey || last.content === content)) return;
    if (same && Date.now() - last.at >= 0 && Date.now() - last.at < PROFILE_REPUBLISH_MS) return;
    await call({ type: "setProfile", reqId: nextReqId++, content });
    writeJson(PROFILE_KEY, { pubkey, content, at: Date.now() } satisfies OwnProfile);
  } catch (e) {
    console.error("[chat] publishing profile failed", e);
  } finally {
    ownProfileInFlight = false;
  }
}

// One check at a time: the first open after an unlock asks from both onReady
// and the panel, and two concurrent checks would both pay the full cost.
let bindingInFlight: Promise<void> | null = null;

function ensureNameBinding(wallet: WalletClient, pubkey: string, force = false): Promise<void> {
  if (bindingInFlight) return bindingInFlight;
  bindingInFlight = checkNameBinding(wallet, pubkey, force).finally(() => {
    bindingInFlight = null;
  });
  return bindingInFlight;
}

async function checkNameBinding(wallet: WalletClient, pubkey: string, force: boolean): Promise<void> {
  const cached = readJson<Binding | null>(BINDING_KEY, null);
  if (cached && cached.pubkey === pubkey) {
    setState({ myName: cached.name });
    const age = Date.now() - cached.checkedAt;
    // A binding cached without the address is asked again once per session;
    // if that fails, the cached name is used as it is until the normal recheck.
    const needsAddress = cached.name !== null && !cached.address && !addressRefetchTried;
    if (needsAddress) addressRefetchTried = true;
    // The signed name comes with the same answer. Asked for here, at the start, and not when a payment needs it: a
    // request from both sides at that moment would tell the registry who paid whom.
    const needsCert = cached.name !== null && !ownCert(pubkey, Date.now()) && !certRefetchTried;
    if (needsCert) certRefetchTried = true;
    const fresh = age >= 0 && age < (cached.name ? BOUND_RECHECK_MS : UNBOUND_RECHECK_MS) && !needsAddress && !needsCert;
    if (!force && fresh) {
      void syncOwnProfile(pubkey, cached.name, cached.ln ?? false, cached.address);
      return;
    }
  }
  try {
    const mine = await fetchMyName(wallet);
    setState({ myName: mine?.name ?? null });
    if (mine && mine.chatPubkey !== pubkey) {
      const result = await publishChatPubkey(wallet, pubkey, async (mailboxId) => {
        const sig = await call({ type: "bindProof", reqId: nextReqId++, mailboxId });
        return sig as string;
      });
      if (!result.ok) {
        console.error("[chat] publishing chat key failed", result.error);
        return;
      }
      // Now that there is a key behind the name, the registry signs the two together.
      await fetchMyName(wallet).catch(() => null);
    }
    writeJson(BINDING_KEY, {
      pubkey,
      name: mine?.name ?? null,
      checkedAt: Date.now(),
      ln: mine?.lnAddress,
      address: mine?.address,
    } satisfies Binding);
    void syncOwnProfile(pubkey, mine?.name ?? null, mine?.lnAddress ?? false, mine?.address);
  } catch (e) {
    console.error("[chat] name binding failed", e);
  }
}

// Opening Zprávy re-checks the binding (within the limits above): a name
// registered after the chat started gets the key behind it without a relock.
export function refreshNameBinding(): void {
  if (startedFor && state.pubkey && state.status === "ready") void ensureNameBinding(startedFor, state.pubkey);
}

// The profile screen claimed, renamed or released the name: the remembered
// binding is stale, check now.
export function invalidateChatNameBinding(): void {
  try {
    localStorage.removeItem(BINDING_KEY);
  } catch {
    // storage blocked: the next check just happens on schedule
  }
  if (startedFor && state.pubkey && state.status === "ready") void ensureNameBinding(startedFor, state.pubkey, true);
}

// The Nostr apps switch was turned, or a retraction is still owed from a time the chat was not running.
export async function applyNostrApps(): Promise<void> {
  const pubkey = state.pubkey;
  if (!worker || state.status !== "ready" || !pubkey) return;
  try {
    if (isNostrAppsOn()) {
      await call({ type: "nostrApps", reqId: nextReqId++, on: true });
      if (startedFor) await ensureNameBinding(startedFor, pubkey);
    } else if (isNostrRetractPending()) {
      await call({ type: "nostrApps", reqId: nextReqId++, on: false });
      const last = readJson<OwnProfile | null>(PROFILE_KEY, null);
      if (last?.pubkey === pubkey) {
        await call({ type: "setProfile", reqId: nextReqId++, content: "{}" });
        localStorage.removeItem(PROFILE_KEY);
      }
      clearNostrRetract();
    }
  } catch (e) {
    console.error("[chat] nostr apps switch failed", e);
  }
}

export async function startChat(wallet: WalletClient): Promise<void> {
  if (worker) return;
  startedFor = wallet;
  setState({ status: "starting", error: undefined });
  session++;
  worker = new Worker(new URL("./chat.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e: MessageEvent<ChatEvent>) => onWorkerEvent(e.data);
  worker.onerror = (e) => setState({ status: "error", error: e.message || "worker error" });
  const channel = new MessageChannel();
  // The identity is not known before the key arrives, so `since` is one value
  // per browser: after a wallet switch the worst case is fetching a little
  // more history than needed, which onRumor dedupes.
  const lastSince = readJson<number>(SINCE_KEY, 0);
  const since = lastSince > 0 ? lastSince - WRAP_SKEW_S : 0;
  worker.postMessage({ type: "init", keyPort: channel.port2, since, nostrApps: isNostrAppsOn() } satisfies ChatRequest, [channel.port2]);
  try {
    await deliverChatKey(channel.port1);
  } catch (e) {
    setState({ status: "error", error: e instanceof Error ? e.message : String(e) });
    stopChat();
  }
}

export function stopChat(): void {
  pushHooks?.onStop();
  if (worker) {
    worker.postMessage({ type: "lock" } satisfies ChatRequest);
    worker.terminate();
  }
  worker = null;
  startedFor = null;
  db?.close();
  db = null;
  for (const p of pending.values()) p.reject(new Error("chat off"));
  pending.clear();
  knownIds = new Set();
  incoming = [];
  pendingCounts = new Map();
  photoParts.clear();
  partPhoto.clear();
  outgoingPhotos.clear();
  photoDims.clear();
  dirtyPhotos.clear();
  sendIds.clear();
  for (const timer of activityTimers.values()) window.clearTimeout(timer);
  activityTimers.clear();
  lastTypingSent.clear();
  lastReadSent.clear();
  session++;
  storeKey = null;
  if (offlineTimer !== null) window.clearTimeout(offlineTimer);
  offlineTimer = null;
  if (backupTimer !== null) window.clearTimeout(backupTimer);
  backupTimer = null;
  backupAllowed = false;
  lastBackupJson = null;
  pendingSelfState = null;
  pendingEvents = [];
  schedulesAt = 0;
  // The next unlock may be another wallet: nothing of this identity may carry
  // over, the @name least of all (it rides on every outgoing message).
  setState({
    status: "off",
    pubkey: null,
    myName: null,
    messages: [],
    contacts: {},
    schedules: [],
    relays: { connected: 0, total: 0 },
    offline: false,
    activity: {},
    readUpTo: {},
    peerRead: {},
  });
}

// ---- actions ----------------------------------------------------------------

// Writing to someone accepts them. The message shows as soon as the worker
// builds it; a relay failure after that marks the bubble (retryMessage), it
// does not throw. Throws only when no message was built at all (chat off).
type SendOptions = { replyTo?: string; reactTo?: string };

async function sendRaw(peer: string, text: string, payload: Payload | null, opts: SendOptions = {}): Promise<void> {
  const reaction = opts.reactTo !== undefined;
  const tags = [
    ...(reaction ? reactionTags(opts.reactTo as string) : [...payloadTags(payload), ...replyTags(opts.replyTo)]),
    ...(state.myName ? [[NAME_TAG, state.myName]] : []),
  ];
  const c = state.contacts[peer];
  if (!c?.accepted) saveContacts({ ...state.contacts, [peer]: { ...(c ?? { pubkey: peer }), accepted: true } });
  const reqId = nextReqId++;
  const content = reaction ? text : clampText(text) || " ";
  try {
    await call({ type: "send", reqId, to: peer, kind: reaction ? KIND_REACTION : KIND_CHAT, content, tags });
    const id = sendIds.get(reqId);
    if (id) {
      setDelivered(id);
      const sent = state.messages.find((m) => m.id === id);
      if (sent && !reaction) pushHooks?.onDelivered(sent);
    }
  } catch (e) {
    const id = sendIds.get(reqId);
    if (!id) throw e;
    // A reaction has no bubble to carry a retry: it just goes away again.
    if (reaction) deleteMessage(id);
    else updateMessage(id, (m) => ({ ...m, delivery: "failed" }));
  } finally {
    sendIds.delete(reqId);
  }
}

export async function retryMessage(id: string): Promise<void> {
  if (id.startsWith(PHOTO_PREFIX)) return retryPhoto(id.slice(PHOTO_PREFIX.length));
  const m = state.messages.find((x) => x.id === id);
  if (!m?.rumor || m.delivery !== "failed") return;
  updateMessage(id, (x) => ({ ...x, delivery: "sending" }));
  try {
    await call({ type: "resend", reqId: nextReqId++, rumor: m.rumor });
    setDelivered(id);
    if (!m.reactTo) pushHooks?.onDelivered(m);
  } catch {
    updateMessage(id, (x) => ({ ...x, delivery: "failed" }));
  }
}

export function sendText(peer: string, text: string, replyTo?: string): Promise<void> {
  return sendRaw(peer, text, null, replyTo ? { replyTo } : {});
}

// "" takes our reaction back (NIP-25 has no removal; other clients may show
// the empty one as a like).
export function sendReaction(peer: string, target: string, emoji: string): Promise<void> {
  return sendRaw(peer, emoji, null, { reactTo: target });
}

// ---- photos (photo.ts) ------------------------------------------------------

// The parts of each photo by index, and which photo a stored part belongs to.
// Keyed by sender and photo id, so one sender cannot write into another's photo.
const photoParts = new Map<string, Map<number, StoredMessage>>();
const partPhoto = new Map<string, string>();
const PHOTO_PREFIX = "photo:";
const PHOTO_SEND_PARALLEL = 3;

function photoKey(from: string, id: string): string {
  return `${from}:${id}`;
}

// How many photos one sender may have here: a stranger a few (enough to be
// judged), an accepted contact many. Past it a new photo is dropped before it
// is stored, so one sender cannot fill the device.
const PHOTO_MAX_PENDING = 5;
const PHOTO_MAX_CONTACT = 300;

// Whether a part fits the photo it names (see partFits), checked before it is stored.
function photoPartFits(from: string, part: PhotoPart): boolean {
  const parts = photoParts.get(photoKey(from, part.id));
  const head = parts?.values().next().value as StoredMessage | undefined;
  return partFits(parts && head?.photoPart ? { n: head.photoPart.n, has: (i) => parts.has(i) } : null, part);
}

function photoQuotaFull(from: string, id: string, accepted: boolean): boolean {
  if (photoParts.has(photoKey(from, id))) return false;
  let n = 0;
  for (const k of photoParts.keys()) if (k.startsWith(from + ":")) n++;
  return n >= (accepted ? PHOTO_MAX_CONTACT : PHOTO_MAX_PENDING);
}

// A photo we are sending shows at once, whole, from the bytes in memory; the
// parts follow as the worker builds them. Gone once every part is out (a reload
// then rebuilds the photo from the stored parts).
// First-part JPEG size per photo, read once when the part is registered.
const photoDims = new Map<string, { w: number; h: number }>();
const outgoingPhotos = new Map<string, { peer: string; at: number; n: number; data: string; w?: number; h?: number; failed?: boolean }>();
// A photo whose parts never all arrived is dropped after this long.
const PHOTO_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function projectPhoto(key: string): StoredMessage | null {
  const parts = photoParts.get(key);
  const local = outgoingPhotos.get(key);
  const list = parts ? [...parts.values()].sort((a, b) => (a.photoPart as PhotoPart).i - (b.photoPart as PhotoPart).i) : [];
  if (list.length === 0 && !local) return null;
  const head = list[0];
  const first = head?.photoPart as PhotoPart | undefined;
  const id = first?.id ?? key.slice(key.indexOf(":") + 1);
  const n = first?.n ?? (local as { n: number }).n;
  const photo: PhotoView = local
    ? { id, have: n, n, complete: true as const, ...(local.w ? { w: local.w, h: local.h } : {}) }
    : viewPhoto(id, n, new Map(list.map((m) => [(m.photoPart as PhotoPart).i, ""])), photoDims.get(key) ?? null);
  const delivery =
    list.some((m) => m.delivery === "failed") || local?.failed
      ? "failed"
      : list.some((m) => m.delivery === "sending") || (local && list.length < n)
        ? "sending"
        : undefined;
  const headZero = list.find((m) => (m.photoPart as PhotoPart).i === 0);
  const claimed = head?.claimedName;
  return {
    id: PHOTO_PREFIX + key,
    peer: head?.peer ?? (local as { peer: string }).peer,
    from: head?.from ?? (state.pubkey as string),
    createdAt: Math.min(...list.map((m) => m.createdAt), local?.at ?? Infinity),
    text: "",
    payload: null,
    outgoing: head ? head.outgoing : true,
    photo,
    ...(headZero ? { refId: headZero.id } : {}),
    ...(claimed ? { claimedName: claimed } : {}),
    ...(delivery ? { delivery } : {}),
  };
}

// The JPEG of a photo message (an id from projectPhoto) as base64, joined from
// its parts now, or null when they do not form a photo we accept. Not kept: the
// screen asks when a bubble is drawn.
export async function getPhotoData(messageId: string): Promise<string | null> {
  if (!messageId.startsWith(PHOTO_PREFIX)) return null;
  const key = messageId.slice(PHOTO_PREFIX.length);
  const local = outgoingPhotos.get(key);
  if (local) return local.data;
  const parts = photoParts.get(key);
  const head = parts?.values().next().value as StoredMessage | undefined;
  const d = db;
  const k = storeKey;
  if (!parts || !head?.photoPart || !d || !k) return null;
  try {
    const held = [...parts.values()];
    const data = await Promise.all(held.map((m) => readPartData(d, k, m.id)));
    const byIndex = new Map<number, string>();
    held.forEach((m, at) => {
      const text = data[at];
      if (text !== null) byIndex.set((m.photoPart as PhotoPart).i, text);
    });
    return assemblePhoto(head.photoPart.n, byIndex);
  } catch {
    return null;
  }
}

function refreshPhoto(key: string): StoredMessage | null {
  const view = projectPhoto(key);
  if (!view) return null;
  setState({ messages: [...state.messages.filter((m) => m.id !== view.id), view].sort((a, b) => a.createdAt - b.createdAt) });
  return view;
}

function registerPart(m: StoredMessage): string | null {
  const part = m.photoPart;
  if (!part) return null;
  const key = photoKey(m.from, part.id);
  let parts = photoParts.get(key);
  if (!parts) {
    parts = new Map();
    photoParts.set(key, parts);
  }
  // Parts that disagree on the count, or repeat an index, are not part of this photo.
  if (!photoPartFits(m.from, part)) return null;
  if (part.i === 0 && part.data) {
    try {
      const dims = jpegDimensions(fromB64(part.data));
      if (dims) photoDims.set(key, dims);
    } catch {
      /* not a JPEG header: no shape */
    }
  }
  // Held without the data (up to 9000 B each, 12 a photo, 300 photos a contact):
  // getPhotoData reads it back when a bubble is drawn.
  parts.set(part.i, { ...m, photoPart: { ...part, data: "" } });
  partPhoto.set(m.id, key);
  return key;
}

// Parts arrive in bursts (a history load, three at a time while sending): the
// list is rebuilt once per tick, like incoming text (flushIncoming).
const dirtyPhotos = new Set<string>();
let photoFlushScheduled = false;

function flushPhotos(): void {
  photoFlushScheduled = false;
  const views: StoredMessage[] = [];
  for (const key of dirtyPhotos) {
    const view = projectPhoto(key);
    if (view) views.push(view);
  }
  dirtyPhotos.clear();
  if (views.length === 0) return;
  const ids = new Set(views.map((v) => v.id));
  setState({ messages: [...state.messages.filter((m) => !ids.has(m.id)), ...views].sort((a, b) => a.createdAt - b.createdAt) });
}

function addPhotoPart(m: StoredMessage): void {
  const key = registerPart(m);
  if (!key) return;
  dirtyPhotos.add(key);
  if (!photoFlushScheduled) {
    photoFlushScheduled = true;
    setTimeout(flushPhotos, 0);
  }
}

// At load: the stored parts go into the photo table, and the list the screen
// gets has one message per photo instead of the parts.
function collectPhotos(stored: StoredMessage[]): StoredMessage[] {
  photoParts.clear();
  partPhoto.clear();
  photoDims.clear();
  const keys = new Set<string>();
  const plain: StoredMessage[] = [];
  for (const m of stored) {
    if (!m.photoPart) {
      plain.push(m);
      continue;
    }
    const key = registerPart(m);
    if (key) keys.add(key);
    // A stored part that does not fit its photo (an older build kept them) is never shown or cleaned up otherwise.
    else removeStored(m.id);
  }
  const views: StoredMessage[] = [];
  const stale = Date.now() - PHOTO_STALE_MS;
  for (const key of keys) {
    const view = projectPhoto(key);
    if (!view) continue;
    const photo = view.photo as PhotoView;
    if (photo.have < photo.n && view.createdAt * 1000 < stale) {
      // Never completed: its parts go, and so does the cost of keeping them.
      for (const m of photoParts.get(key)?.values() ?? []) {
        removeStored(m.id);
        partPhoto.delete(m.id);
      }
      photoParts.delete(key);
      photoDims.delete(key);
      continue;
    }
    views.push(view);
  }
  return [...plain, ...views].sort((a, b) => a.createdAt - b.createdAt);
}

function updatePart(id: string, patch: (m: StoredMessage) => StoredMessage): StoredMessage | null {
  const key = partPhoto.get(id);
  const parts = key ? photoParts.get(key) : undefined;
  const entry = parts && [...parts.entries()].find(([, m]) => m.id === id);
  if (!key || !parts || !entry) return null;
  const changed = patch(entry[1]);
  parts.set(entry[0], changed);
  saveMessage(changed);
  return refreshPhoto(key);
}

function partDelivered(m: StoredMessage): StoredMessage {
  const { delivery: _delivery, rumor: _rumor, ...rest } = m;
  return rest;
}

async function sendPart(peer: string, part: PhotoPart): Promise<void> {
  const reqId = nextReqId++;
  const tags = [...photoPartTags(part), ...(state.myName ? [[NAME_TAG, state.myName]] : [])];
  try {
    await call({ type: "send", reqId, to: peer, kind: KIND_PHOTO_PART, content: "", tags });
    const id = sendIds.get(reqId);
    if (id) updatePart(id, partDelivered);
  } catch (e) {
    const id = sendIds.get(reqId);
    if (!id) throw e;
    updatePart(id, (m) => ({ ...m, delivery: "failed" }));
  } finally {
    sendIds.delete(reqId);
  }
}

// One JPEG (photoEncode.ts) goes out as several messages that show as one
// bubble. Throws only when no part was built at all (chat off); a relay
// failure marks the bubble, like a text.
export async function sendPhoto(peer: string, jpeg: Uint8Array): Promise<void> {
  const me = state.pubkey;
  if (!me) throw new Error("chat off");
  const parts = splitPhoto(jpeg, newPhotoId());
  const key = photoKey(me, parts[0].id);
  const c = state.contacts[peer];
  if (!c?.accepted) saveContacts({ ...state.contacts, [peer]: { ...(c ?? { pubkey: peer }), accepted: true } });
  const dims = jpegDimensions(jpeg);
  outgoingPhotos.set(key, { peer, at: Math.floor(Date.now() / 1000), n: parts.length, data: toB64(jpeg), ...(dims ?? {}) });
  refreshPhoto(key);
  try {
    for (let i = 0; i < parts.length; i += PHOTO_SEND_PARALLEL) {
      await Promise.all(parts.slice(i, i + PHOTO_SEND_PARALLEL).map((p) => sendPart(peer, p)));
    }
  } catch (e) {
    // Not one part was built (chat off): no bubble is left behind.
    if (!photoParts.get(key)?.size) {
      outgoingPhotos.delete(key);
      setState({ messages: state.messages.filter((m) => m.id !== PHOTO_PREFIX + key) });
      throw e;
    }
    // Some parts exist and some were never built: the photo shows as failed and
    // retry builds the missing ones from the bytes kept here.
    const local = outgoingPhotos.get(key);
    if (local) local.failed = true;
    refreshPhoto(key);
    return;
  }
  outgoingPhotos.delete(key);
  refreshPhoto(key);
  announcePhotoDelivered(key);
}

function announcePhotoDelivered(key: string): void {
  const view = projectPhoto(key);
  if (view && !view.delivery) pushHooks?.onDelivered(view);
}

async function retryPhoto(key: string): Promise<void> {
  const local = outgoingPhotos.get(key);
  if (local?.failed) {
    // Parts that never got built: split the kept bytes again (same id, same split) and send the missing ones.
    const held = photoParts.get(key);
    const all = splitPhoto(fromB64(local.data), key.slice(key.indexOf(":") + 1));
    local.failed = false;
    refreshPhoto(key);
    const missing = all.filter((p) => !held?.has(p.i));
    try {
      for (let i = 0; i < missing.length; i += PHOTO_SEND_PARALLEL) {
        await Promise.all(missing.slice(i, i + PHOTO_SEND_PARALLEL).map((p) => sendPart(local.peer, p)));
      }
    } catch {
      local.failed = true;
      refreshPhoto(key);
      return;
    }
  }
  const parts = photoParts.get(key);
  if (!parts) return;
  for (const m of [...parts.values()]) {
    if (m.delivery !== "failed" || !m.rumor) continue;
    updatePart(m.id, (x) => ({ ...x, delivery: "sending" }));
    try {
      await call({ type: "resend", reqId: nextReqId++, rumor: m.rumor });
      updatePart(m.id, partDelivered);
    } catch {
      updatePart(m.id, (x) => ({ ...x, delivery: "failed" }));
    }
  }
  if (local && !local.failed && parts.size === local.n && ![...parts.values()].some((m) => m.delivery)) {
    outgoingPhotos.delete(key);
    refreshPhoto(key);
  }
  announcePhotoDelivered(key);
}

export function sendPayload(peer: string, payload: Payload): Promise<void> {
  return sendRaw(peer, fallbackText(payload), payload);
}

// Payer envelopes (payerNote.ts), for payerNotes.ts. Both reject while the chat is not running.
export async function leavePayerNote(to: string, coinSecret: string, cert: string): Promise<number> {
  return (await call({ type: "leavePayerNote", reqId: nextReqId++, to, coinSecret, cert })) as number;
}

export async function findPayers(payments: PaymentToFind[], listenMs: number, keys: string[]): Promise<FoundPayers> {
  return (await call({ type: "findPayers", reqId: nextReqId++, payments, listenMs, keys })) as FoundPayers;
}

export type AddContactResult = { ok: true; contact: Contact } | { ok: false; error: "not-found" | "no-chat" | "network" };

// Starting a conversation by @name: the registry gives the chat key and the
// address. A known contact whose name now points at another key is flagged,
// not silently switched (trust on first use, like namePins.ts for addresses).
export async function addContactByName(name: string): Promise<AddContactResult> {
  const found = await lookupName(name);
  if (found.kind === "error") return { ok: false, error: "network" };
  if (found.kind !== "found") return { ok: false, error: "not-found" };
  if (!found.chatPubkey) return { ok: false, error: "no-chat" };
  const contacts = { ...state.contacts };
  for (const c of Object.values(contacts)) {
    if (c.name === found.name && c.pubkey !== found.chatPubkey) contacts[c.pubkey] = { ...c, keyChanged: true };
  }
  const prev = contacts[found.chatPubkey];
  const contact: Contact = { ...prev, pubkey: found.chatPubkey, name: found.name, address: found.address, accepted: true };
  contacts[found.chatPubkey] = contact;
  saveContacts(contacts);
  return { ok: true, contact };
}

export type AddKeyResult = { ok: true; contact: Contact } | { ok: false; error: "invalid" | "self" };

// Starting a conversation with any Nostr key (npub): there is no registry
// record, so no name and no address. Writing works; paying does not until the
// key is known behind an @name. Messages go to our own relays only.
export function addContactByKey(raw: string): AddKeyResult {
  const pubkey = parseNostrPubkey(raw);
  if (!pubkey) return { ok: false, error: "invalid" };
  if (pubkey === state.pubkey) return { ok: false, error: "self" };
  const prev = state.contacts[pubkey];
  const contact: Contact = { ...prev, pubkey, accepted: true, blocked: false };
  saveContacts({ ...state.contacts, [pubkey]: contact });
  return { ok: true, contact };
}

const PROFILE_RECHECK_MS = 24 * 60 * 60 * 1000;
const profileInFlight = new Set<string>();

// Opening a conversation with someone who has no @name: ask for their Nostr
// profile once a day at most. Only on open, not for every stranger who writes
// to us: each ask tells the indexer relays who we look at.
export async function loadContactProfile(peer: string): Promise<void> {
  const c = state.contacts[peer];
  if (!c || c.name || c.blocked || profileInFlight.has(peer)) return;
  if (c.profileAt !== undefined && Date.now() - c.profileAt < PROFILE_RECHECK_MS) return;
  profileInFlight.add(peer);
  try {
    const content = await call({ type: "profile", reqId: nextReqId++, pubkey: peer });
    const name = profileNameFrom(content);
    const cur = state.contacts[peer];
    if (!cur) return;
    const next: Contact = { ...cur, profileAt: Date.now() };
    if (name) next.profileName = name;
    else delete next.profileName;
    saveContacts({ ...state.contacts, [peer]: next });
  } catch {
    // No relay answered: asked again next time it is opened.
  } finally {
    profileInFlight.delete(peer);
  }
}

export function acceptContact(peer: string): void {
  const c = state.contacts[peer] ?? { pubkey: peer, accepted: false };
  pendingCounts.delete(peer);
  saveContacts({ ...state.contacts, [peer]: { ...c, accepted: true, blocked: false } });
  verifyContactName(peer);
}

export function setContactVerified(peer: string, verified: boolean): void {
  const c = state.contacts[peer];
  if (!c) return;
  const next: Contact = { ...c, verified };
  if (!verified) delete next.verified;
  saveContacts({ ...state.contacts, [peer]: next });
}

export function setContactNickname(peer: string, raw: string): void {
  const c = state.contacts[peer];
  if (!c) return;
  const nickname = cleanProfileName(raw);
  const next: Contact = { ...c };
  if (nickname) next.nickname = nickname;
  else delete next.nickname;
  saveContacts({ ...state.contacts, [peer]: next });
}

export function blockContact(peer: string): void {
  const c = state.contacts[peer] ?? { pubkey: peer, accepted: false };
  pendingCounts.delete(peer);
  saveContacts({ ...state.contacts, [peer]: { ...c, accepted: false, blocked: true } });
}

export function addSchedule(s: Omit<Schedule, "id" | "nextDue">, firstDue: number): Schedule {
  const schedule: Schedule = { ...s, id: crypto.randomUUID(), nextDue: firstDue };
  saveSchedules([...state.schedules, schedule]);
  return schedule;
}

// After a reminder was paid: one step forward, never a backlog of payments for
// the periods nobody opened the app in.
export function markSchedulePaid(id: string, now = Date.now()): void {
  saveSchedules(
    state.schedules.map((s) => {
      if (s.id !== id) return s;
      // Schedules come back from localStorage: a broken interval must not
      // turn into a loop that never ends.
      if (!isInterval(s.every)) return { ...s, nextDue: now + 86_400_000 };
      let due = s.nextDue;
      for (let i = 0; due <= now && i < 10_000; i++) due = nextDue(due, s.every);
      return { ...s, nextDue: Math.max(due, now + 60_000) };
    }),
  );
}

export function removeSchedule(id: string): void {
  saveSchedules(state.schedules.filter((s) => s.id !== id));
}
