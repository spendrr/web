// Who paid this wallet's Lightning address (LUD-18), for the history. The name is
// what the payer typed: nothing proves it, so it is shown as their words, never as a
// contact.
//
// The payment arrives as a plain Ark receive with no invoice on it. The server knows
// which coin it was (worker/lnCoins.ts), and this wallet knows the coins of each of its
// payments, so a name is found by the coin's id and nothing else: no guessing by amount
// or time, which a phone's clock, a closed app or a restored wallet would mislead.
//
// Two sources, the cheap one first:
//  - the payment push already carried it, and sw.js left it on the device;
//  - otherwise the server's list of receipts, asked once for a payment, when it is
//    old enough for the server to know. One answer settles every payment waiting
//    then, those without a name for good.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Movement } from "@secondts/bark";
import type { WalletClient } from "../wallet/bark";
import { isLnAddressCandidate, LN_YOUNG_MS, lnMovementOf, matchLnComments, rememberLnComments, type LnMovement } from "./lnComments";
import { fetchLnaddrReceipts, readCoins, readLnPayer, type LnPayer, type LnReceipt } from "./names";

export const LN_PAYERS_KEY = "btc-wallet-ln-payers";
export const LN_PAYERS_MAX = 500;
// The ledger settles a payment within seconds, or on its once-a-minute sweep when
// the node's word got lost. Asking sooner could find it unpaid and need a second ask.
export const LN_SETTLED_BY_MS = 2 * 60 * 1000;
// Until then the push may still come and leave the name here, a read with no request.
export const LN_PUSH_CHECK_MS = 5_000;
// The server may still find out about a payment of that amount: one more ask at this
// age, the last one.
export const LN_GIVE_UP_MS = 15 * 60 * 1000;
// How long the server keeps a name (worker/lnLedger.ts PAYER_RETENTION_MS). A device
// that starts showing names asks about this much of its history, in one request.
export const LN_PAYER_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
export const LN_ASK_RETRY_MS = 10 * 60 * 1000;
const PUSHED_CACHE = "spendrr-payers";
const PUSHED_PATH = "/__payers";

// `t`: when this wallet picked the payment up. Neither name nor address: nobody signed.
type Entry = LnPayer & { t: number };
// By coin id, so an entry can never speak for another payment. `since`: older payments
// are never asked about. `asked`: when the server last answered.
type Store = { since: number; asked: number; by: Record<string, Entry> };

function load(storage: Storage): Store | null {
  try {
    const v = JSON.parse(storage.getItem(LN_PAYERS_KEY) ?? "null") as { since?: unknown; asked?: unknown; by?: unknown } | null;
    if (typeof v?.since !== "number" || typeof v.by !== "object" || v.by === null) return null;
    const by: Store["by"] = {};
    for (const [coin, e] of Object.entries(v.by as Record<string, { t?: unknown } | null>)) {
      if (typeof e?.t === "number") by[coin] = { ...readLnPayer(e), t: e.t };
    }
    return { since: v.since, asked: typeof v.asked === "number" ? v.asked : 0, by };
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
let shown: Readonly<Record<string, Entry>> | null = null;

function save(storage: Storage, store: Store): void {
  // The oldest go first, and the start moves past them, or they would read as
  // payments nobody asked about yet.
  const entries = Object.entries(store.by).sort((a, b) => a[1].t - b[1].t);
  const gone = entries.slice(0, Math.max(0, entries.length - LN_PAYERS_MAX));
  const since = gone.length > 0 ? Math.max(store.since, gone[gone.length - 1][1].t + 1) : store.since;
  const by = Object.fromEntries(entries.slice(gone.length));
  try {
    storage.setItem(LN_PAYERS_KEY, JSON.stringify({ since, asked: store.asked, by }));
  } catch {
    // Storage full or blocked: asked again next time.
  }
  shown = null;
  for (const l of listeners) l();
}

function waiting(store: Store, movements: readonly LnMovement[]): LnMovement[] {
  return movements.filter((m) => m.coins?.length && m.atMs >= store.since && !m.coins.some((c) => c in store.by));
}

// Takes an answer in. From the server (`final`) it settles every payment old enough
// for it to be there; a push only speaks for its own. Returns whether anything changed.
function settle(store: Store, movements: readonly LnMovement[], receipts: readonly LnReceipt[], storage: Storage, now: number, final: boolean): boolean {
  const byCoin = new Map(receipts.flatMap((r) => (r.coins ?? []).map((c) => [c, r] as const)));
  const comments = new Map<number, string | null>();
  const guessed = final ? matchLnComments(movements, receipts) : null;
  let changed = false;
  for (const m of waiting(store, movements)) {
    const receipt = m.coins!.map((c) => byCoin.get(c)).find((r) => r !== undefined);
    const age = now - m.atMs;
    if (receipt) comments.set(m.id, receipt.comment);
    else {
      if (!final || age < LN_SETTLED_BY_MS) continue;
      // One the server could not look into waits for the next answer, however old: that
      // costs no ask of its own. An open invoice may never be paid.
      if (receipts.some((r) => mayBeOf(m, r) && (r.coinsPending === true || age < LN_GIVE_UP_MS))) continue;
      const comment = guessed!.get(m.id);
      if (comment || age >= LN_YOUNG_MS) comments.set(m.id, comment ?? null);
    }
    store.by[m.coins![0]] = { ...receipt?.payer, t: m.atMs };
    changed = true;
  }
  rememberLnComments(comments, storage);
  return changed;
}

// Something the server may yet tie to this payment: it carries a name or a message and
// is still open, or paid with its coin not found so far.
function mayBeOf(m: LnMovement, r: LnReceipt): boolean {
  return r.amountSats === m.sats && !!(r.payer || r.comment) && (!r.settled || r.coinsPending === true);
}

// What the pushes said, in the shape of the server's receipts.
export async function readPushedReceipts(): Promise<LnReceipt[]> {
  try {
    if (typeof caches === "undefined" || !(await caches.has(PUSHED_CACHE))) return [];
    const res = await (await caches.open(PUSHED_CACHE)).match(PUSHED_PATH);
    const list: unknown = res ? await res.json() : [];
    if (!Array.isArray(list)) return [];
    return (list as Record<string, unknown>[]).flatMap((e) =>
      readCoins(e?.coins).length > 0
        ? [
            {
              amountSats: 0,
              at: 0,
              settled: true,
              comment: typeof e.comment === "string" && e.comment ? e.comment : null,
              payer: readLnPayer(e),
              coins: readCoins(e.coins),
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

export interface PayerSources {
  pushed: () => Promise<LnReceipt[]>;
  server: () => Promise<LnReceipt[]>;
}

let failedAt = 0;

// Settles what it can. Returns when to come back (ms from now), or null when no
// payment is waiting.
export async function syncLnPayers(
  movements: readonly LnMovement[],
  sources: PayerSources,
  storage: Storage = localStorage,
  now: number = Date.now(),
): Promise<number | null> {
  if (!load(storage)) save(storage, { since: now - LN_PAYER_KEPT_MS, asked: 0, by: {} });
  // Read again after every wait: the wallet can be reset meanwhile, and what was known
  // about the old one must not come back.
  let store = load(storage);
  if (!store || waiting(store, movements).length === 0) return null;
  const pushed = await sources.pushed();
  store = load(storage);
  if (!store) return null;
  if (settle(store, movements, pushed, storage, now, false)) save(storage, store);

  const left = waiting(store, movements);
  if (left.length === 0) return null;
  // Each payment is worth an ask at two ages. One that came due since the last
  // answer makes the app ask; a history that merely changed does not.
  const ages = [LN_SETTLED_BY_MS, LN_GIVE_UP_MS];
  // A clock that was set back would leave the last answer in the future.
  const asked = store.asked > now ? 0 : store.asked;
  if (left.some((m) => ages.some((age) => m.atMs + age <= now && m.atMs + age > asked))) {
    if (failedAt <= now && now - failedAt < LN_ASK_RETRY_MS) return failedAt + LN_ASK_RETRY_MS - now;
    let receipts: LnReceipt[];
    try {
      receipts = await sources.server();
    } catch {
      failedAt = now;
      return LN_ASK_RETRY_MS;
    }
    failedAt = 0;
    store = load(storage);
    if (!store) return null;
    settle(store, movements, receipts, storage, now, true);
    store.asked = now;
    save(storage, store);
  }
  const still = waiting(store, movements);
  const next = still.flatMap((m) => ages.map((age) => m.atMs + age - now).filter((ms) => ms > 0));
  if (next.length === 0) return null;
  // A young one may still get its push.
  const young = still.some((m) => now - m.atMs < LN_SETTLED_BY_MS);
  return Math.min(...next, ...(young ? [LN_PUSH_CHECK_MS] : []));
}

// One at a time: the history can change while an answer is on its way, and the next
// run must find it already taken in instead of asking again.
let running: Promise<unknown> = Promise.resolve();

function queueSync(movements: readonly LnMovement[], sources: PayerSources): Promise<number | null> {
  const next = running.then(() => syncLnPayers(movements, sources));
  running = next.catch(() => null);
  return next;
}

// Keeps the names up to date while the app is open. `enabled`: this wallet has a
// Lightning address and the app shows names; nothing is read or asked otherwise.
export function useLnPayerSync(wallet: WalletClient, enabled: boolean, history: readonly Movement[]): void {
  const movements = useMemo(() => (enabled ? history.filter(isLnAddressCandidate).map(lnMovementOf) : []), [enabled, history]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const run = async () => {
      if (cancelled) return;
      const again = await queueSync(movements, { pushed: readPushedReceipts, server: () => fetchLnaddrReceipts(wallet) });
      if (!cancelled && again !== null) timer = window.setTimeout(run, again + 500);
    };
    void run();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [wallet, enabled, movements]);
}

function snapshot(): Readonly<Record<string, Entry>> {
  shown ??= load(localStorage)?.by ?? {};
  return shown;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Who signed a payment, or null.
export function useLnPayers(): (m: Movement) => LnPayer | null {
  const by = useSyncExternalStore(subscribe, snapshot);
  return (m) => {
    const e = (m.outputVtxoIds ?? []).map((c) => by[c]).find((x) => x !== undefined);
    return e && (e.name || e.identifier) && isLnAddressCandidate(m) ? e : null;
  };
}

export function clearLnPayers(storage: Storage = localStorage): void {
  failedAt = 0;
  shown = null;
  try {
    storage.removeItem(LN_PAYERS_KEY);
  } catch {
    // Nothing to clear.
  }
  if (typeof caches !== "undefined") void caches.delete(PUSHED_CACHE).catch(() => false);
  for (const l of listeners) l();
}
