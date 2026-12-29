// Who paid us, for the history: the @name of a Spendrr user who paid our @name. On for everyone, off in Settings.
//
// The payer's app leaves an envelope the person paid can find and nobody else can read (chat/payerNote.ts), with a
// name signed by the registry in it (nameCert.ts). Our server takes no part: it is asked nothing and told nothing.
//
// Everything runs off the wallet's own history: a payment we made waits here until its coins can be read, one we got
// until its envelope is found. A payment without one stays "Přijato", after a few tries for good.
import type { Movement } from "@secondts/bark";
import type { FoundPayers, PaymentToFind } from "../chat/chatProtocol";
import { nameInNote, type NameCert } from "./nameCert";

export const PAYERS_KEY = "btc-wallet-payers";
const PAYERS_MAX = 500;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// A payment we made: tried again until some relay takes the envelope, then given up.
const LEAVE_RETRY_MS = [30_000, 5 * MIN, HOUR, 6 * HOUR, DAY];
const LEAVE_FOR_MS = 3 * DAY;
// A payment we got: when to look again, counted from the last look. The first look also waits for an envelope still on
// its way; the later ones are for a payer who was offline or closed the app at once.
const FIND_AFTER_MS = [0, 2 * MIN, 30 * MIN, 6 * HOUR, 2 * DAY];
export const LISTEN_MS = 20_000;
const LISTEN_IF_YOUNGER_MS = 5 * MIN;
// Relays keep envelopes about this long, and a device that starts with this asks about as much of its history.
const FIND_FOR_MS = 30 * DAY;
const FIND_BATCH = 20;
// Labels in one question: relays refuse a long one, and a payment has up to three for each of its coins.
const FIND_LABELS = 150;

export interface Payer {
  name: string;
  address: string;
  chatPubkey: string;
}

type Outgoing = { movement: number; to: string; at: number; tries: number; next: number };
type Looked = { tries: number; next: number; at: number };
type Store = {
  out: Outgoing[];
  // By coin id, which no other payment can have. `t`: when the payment was made.
  by: Record<string, Payer & { t: number }>;
  // By coin id: payments still without a name, and when to look again. `tries` past the list: never.
  looked: Record<string, Looked>;
};

const EMPTY: Store = { out: [], by: {}, looked: {} };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// What could not be written (storage blocked or full), used until a write works again.
let unwritten: { storage: Storage; store: Store } | null = null;
// Goes up when the wallet is erased: a run from before must not write anything back.
let erased = 0;

export function loadPayers(storage: Storage = localStorage): Store {
  if (unwritten?.storage === storage) return structuredClone(unwritten.store);
  try {
    const v: unknown = JSON.parse(storage.getItem(PAYERS_KEY) ?? "null");
    if (!isRecord(v)) return structuredClone(EMPTY);
    return {
      out: Array.isArray(v.out) ? (v.out as Outgoing[]).filter((o) => isRecord(o) && typeof o.movement === "number" && typeof o.to === "string") : [],
      by: isRecord(v.by) ? (v.by as Store["by"]) : {},
      looked: isRecord(v.looked) ? (v.looked as Store["looked"]) : {},
    };
  } catch {
    return structuredClone(EMPTY);
  }
}

const listeners = new Set<() => void>();
let shown: Store["by"] | null = null;

function newest<T>(entries: Record<string, T>, time: (e: T) => number): Record<string, T> {
  const all = Object.entries(entries);
  if (all.length <= PAYERS_MAX) return entries;
  return Object.fromEntries(all.sort((a, b) => time(b[1]) - time(a[1])).slice(0, PAYERS_MAX));
}

function save(store: Store, storage: Storage = localStorage): void {
  const kept: Store = { out: store.out.slice(-50), by: newest(store.by, (e) => e.t), looked: newest(store.looked, (e) => e.at) };
  try {
    storage.setItem(PAYERS_KEY, JSON.stringify(kept));
    unwritten = null;
  } catch {
    unwritten = { storage, store: structuredClone(kept) };
  }
  shown = kept.by;
  for (const l of listeners) l();
}

export function clearPayers(storage: Storage = localStorage): void {
  erased++;
  unwritten = null;
  try {
    storage.removeItem(PAYERS_KEY);
  } catch {
    // nothing was kept then
  }
  shown = null;
  for (const l of listeners) l();
}

export function onPayersChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function knownPayers(): Store["by"] {
  shown ??= loadPayers().by;
  return shown;
}

export function payerOf(m: Pick<Movement, "outputVtxoIds">, by: Readonly<Record<string, Payer>>): Payer | undefined {
  for (const coin of m.outputVtxoIds ?? []) if (by[coin]) return by[coin];
  return undefined;
}

// The Send form paid somebody's @name. `movement` is what the payment call returned.
export function rememberPaid(movement: number, to: string, nowMs = Date.now(), storage: Storage = localStorage): void {
  const store = loadPayers(storage);
  store.out.push({ movement, to, at: nowMs, tries: 0, next: 0 });
  save(store, storage);
}

const isArkReceive = (m: Movement): boolean =>
  m.effectiveBalanceSats > 0 && m.status === "successful" && m.subsystemName === "bark.arkoor" && (m.outputVtxoIds ?? []).length > 0;

const madeAt = (m: Movement): number => Date.parse(m.createdAt);

export interface PayerDeps {
  wallet: { spentCoinSecrets(ids: string[]): Promise<(string | null)[]>; receivedCoinSecrets(ids: string[]): Promise<string[][]> };
  leave(to: string, coinSecret: string, cert: string): Promise<number>;
  // Gives only notes with a name that is true by `keys`.
  find(payments: PaymentToFind[], listenMs: number, keys: string[]): Promise<FoundPayers>;
  myPubkey: string;
  // This wallet's signed name; `ask` may read it from the registry again. null without a name.
  myCert(): Promise<NameCert | null>;
  // The keys names are signed with (registryKey.ts). Whatever a note holds, it must not make the app ask anybody.
  registryKeys(): string[];
  // Whether this wallet tells its name, asked again right before it does.
  telling(): boolean;
  // Whether another run has taken over: this one tells nothing more and counts no look.
  stopped(): boolean;
  now(): number;
  storage?: Storage;
}

// The name is no longer to be told: nothing may wait for a day when it is again.
export function dropUntold(storage: Storage = localStorage): void {
  const store = loadPayers(storage);
  if (store.out.length > 0) save({ ...store, out: [] }, storage);
}

// Leaves the envelopes that are due. One attempt each; what fails waits for the next run. Returns when that is, null
// when nothing waits for a time.
export async function leavePayerNotes(history: readonly Movement[], d: PayerDeps): Promise<number | null> {
  const from = erased;
  const settle = (o: Outgoing, next?: Outgoing) => {
    if (erased !== from) return;
    // Read again: something may have been added while the relays were asked.
    const s = loadPayers(d.storage);
    s.out = s.out.flatMap((x) => (x.movement === o.movement ? (next ? [next] : []) : [x]));
    save(s, d.storage);
  };
  for (const o of loadPayers(d.storage).out) {
    if (d.stopped() || erased !== from) return null;
    const now = d.now();
    if (!d.telling() || o.to === d.myPubkey || now - o.at > LEAVE_FOR_MS) {
      settle(o);
      continue;
    }
    if (o.next > now) continue;
    const m = history.find((x) => x.id === o.movement);
    if (!m) continue;
    if (m.status === "failed" || m.status === "canceled") {
      settle(o);
      continue;
    }
    const later = () => settle(o, { ...o, tries: o.tries + 1, next: d.now() + LEAVE_RETRY_MS[Math.min(o.tries, LEAVE_RETRY_MS.length - 1)] });
    try {
      const secret = (await d.wallet.spentCoinSecrets((m.inputVtxoIds ?? []).slice(0, 5))).find((s) => s !== null);
      // Not in the history yet with the coins it spent, or they cannot be read right now.
      if (!secret) {
        later();
        continue;
      }
      const cert = await d.myCert();
      if (!cert) {
        later();
        continue;
      }
      // Switched off, erased or taken over while the above was read.
      if (d.stopped() || !d.telling() || !loadPayers(d.storage).out.some((x) => x.movement === o.movement)) continue;
      if ((await d.leave(o.to, secret, JSON.stringify(cert))) > 0) settle(o);
      else later();
    } catch {
      later();
    }
  }
  const next = Math.min(Infinity, ...loadPayers(d.storage).out.filter((o) => o.tries > 0).map((o) => o.next));
  return Number.isFinite(next) ? next : null;
}

// The payments that can still get a name, newest first. Only as many as the store holds, named ones included: one it had
// to drop would come up as new again and again.
function unnamed(history: readonly Movement[], store: Pick<Store, "by">, nowMs: number): Movement[] {
  return history
    .filter((m) => isArkReceive(m) && nowMs - madeAt(m) <= FIND_FOR_MS)
    .sort((a, b) => madeAt(b) - madeAt(a))
    .slice(0, PAYERS_MAX)
    .filter((m) => !payerOf(m, store.by));
}

// The payments to look up now, newest first.
export function dueToFind(history: readonly Movement[], store: Pick<Store, "by" | "looked">, nowMs: number): Movement[] {
  return unnamed(history, store, nowMs)
    .filter((m) => {
      const l = store.looked[m.outputVtxoIds[0]];
      return !l || (l.tries < FIND_AFTER_MS.length && l.next <= nowMs);
    })
    .slice(0, FIND_BATCH);
}

// Looks for the envelopes that are due, all in one go. Returns when the next look is due, null when none is.
export async function findPayerNames(history: readonly Movement[], d: PayerDeps): Promise<number | null> {
  const from = erased;
  const keys = d.registryKeys();
  // Nothing to check a name with yet: whoever brings the key starts this again (usePayerNames.ts).
  if (keys.length === 0) return null;
  const due: Movement[] = [];
  const secrets: string[][] = [];
  let labels = 0;
  for (const m of dueToFind(history, loadPayers(d.storage), d.now())) {
    const own = (await d.wallet.receivedCoinSecrets(m.outputVtxoIds.slice(0, 20))).flat();
    // The rest is due right after this.
    if (due.length > 0 && labels + own.length > FIND_LABELS) break;
    due.push(m);
    secrets.push(own);
    labels += own.length;
  }
  if (d.stopped() || erased !== from) return null;
  if (due.length > 0) {
    const young = due.some((m) => d.now() - madeAt(m) < LISTEN_IF_YOUNGER_MS);
    const { asked, payers } = labels === 0 ? { asked: 0, payers: [] } : await d.find(due.map((m, i) => ({ secrets: secrets[i], at: madeAt(m) })), young ? LISTEN_MS : 0, keys);
    const names = await Promise.all(due.map((m, i) => (payers[i] ? nameInNote(payers[i], madeAt(m), keys, d.myPubkey) : null)));
    if (d.stopped() || erased !== from) return null;
    const store = loadPayers(d.storage);
    const now = d.now();
    due.forEach((m, i) => {
      const coin = m.outputVtxoIds[0];
      const name = names[i];
      if (name) {
        store.by[coin] = { name: name.name, address: name.address, chatPubkey: name.chatPubkey, t: madeAt(m) };
        delete store.looked[coin];
        return;
      }
      // Nobody answered: offline, or the relays are down. Not a look, only a short pause. A coin that could not be read
      // is one: it may be readable next time, and after a few it is let be.
      const looked = asked > 0 || secrets[i].length === 0;
      const tries = (store.looked[coin]?.tries ?? 0) + (looked ? 1 : 0);
      store.looked[coin] = { tries, next: now + (looked ? (FIND_AFTER_MS[tries] ?? 0) : MIN), at: madeAt(m) };
    });
    save(store, d.storage);
  }
  const store = loadPayers(d.storage);
  const nexts = unnamed(history, store, d.now())
    .map((m) => store.looked[m.outputVtxoIds[0]])
    .map((l) => (!l ? 0 : l.tries < FIND_AFTER_MS.length ? l.next : Infinity));
  const next = Math.min(Infinity, ...nexts);
  return Number.isFinite(next) ? next : null;
}
