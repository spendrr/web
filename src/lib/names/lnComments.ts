// The message a payer attached to a Lightning-address payment (Phoenix "attach
// a message", LUD-12). Only our server hears it, and keeps it sealed to this
// wallet for three months (receiptSeal.ts). The payment reaches this wallet as an
// ordinary Ark receive (the service wallet pays the wallet's address once the
// invoice is paid), with no Lightning hash on it, so a receipt is tied to a
// movement by amount and time.
//
// The app fetches the messages by itself: after an unlock and some time after an
// incoming payment (useLnCommentSync, messages the payment detail then finds here),
// never right after one: next to the payer's lookup of a @name, a request at that
// moment would tell our server who was paid by whom. One
// answer settles every payment that was waiting, "none" included, and is kept on
// this device by movement id, so a payment costs one request, ever. A failed ask
// settles nothing and is repeated later; nothing in the app waits for it.
//
// Who paid (LUD-18) comes in the same envelope, in the payer's own words. A message on the wrong payment is a riddle, a
// name on the wrong payment is a lie, so a name needs more than the best match: see surePairs.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Movement } from "@secondts/bark";
import { isRefreshMovement } from "../maintenance/refreshHistory";
import { openReceipts, receiptPublicKey, type WalletClient } from "../wallet/bark";
import { fetchLnaddrReceipts, fetchMyName, readLnPayer, ReceiptsUnavailable, type LnReceipt } from "./names";
import type { LnPayer } from "./receiptSeal";
import { knownPayers, onPayersChange, payerOf, type Payer } from "./payerNotes";
import { getCachedName, hasHandleFlag, setCachedName, setHasHandle } from "./nameTouch";

export const LN_COMMENTS_KEY = "btc-wallet-ln-comments";
// By movement id: who the payer said they were. null: known only from an invoice not seen paid yet, or paid a moment
// ago; asked again.
export const LN_PAYERS_KEY = "btc-wallet-ln-payers";
export const LN_PAYERS_MAX = 500;
// What the server was last asked, apart from the messages themselves.
export const LN_ASKED_KEY = "btc-wallet-ln-asked";
// Oldest entries go first, messages and "none" each on their own, so a long
// history without messages never pushes one out.
export const LN_COMMENTS_MAX = 1000;
export const LN_NONE_MAX = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
// How far apart the payment and the Ark receive that carries it may be: the
// wallet may be closed when it is paid and pick the coin up on its next open.
// As long as the server keeps a receipt (worker/lnLedger.ts RECEIPT_DAYS).
export const LN_MATCH_WINDOW_MS = 91 * DAY_MS;
// A payment cannot show up in the wallet before it was paid; this much clock
// difference between the node and the phone is tolerated.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
// The ledger notices a payment on a once-a-minute sweep, so a payment that just
// arrived still reads "pending" there. Such an invoice is accepted for a
// movement that shows up within this long of it being issued (a payer pays in
// seconds), and only when no settled receipt fits the movement.
export const LN_PENDING_WINDOW_MS = 5 * 60 * 1000;
// A movement this young may belong to an open invoice of its amount that the
// ledger has not seen paid yet: it is asked about again, LN_AGAIN_MS later.
export const LN_YOUNG_MS = 10 * 60 * 1000;
export const LN_AGAIN_MS = 2 * 60 * 1000;
// Several payments often come together: one ask for them all.
export const LN_GATHER_MS = 2_000;
// How long a payment is kept from our server: at random between the two, so the ask does not say when it came.
export const LN_QUIET_MIN_MS = 5 * 60 * 1000;
export const LN_QUIET_MAX_MS = 30 * 60 * 1000;
// After an ask that failed: a minute, then three times as long each time.
export const LN_RETRY_MS = 60 * 1000;
export const LN_RETRY_MAX_MS = 60 * 60 * 1000;
const retryDelay = (fails: number) => Math.min(LN_RETRY_MS * 3 ** Math.max(0, fails - 1), LN_RETRY_MAX_MS);

export type LnMovement = { id: number; sats: number; atMs: number };

// An incoming Ark receive with no Lightning hash of its own: how a payment to
// the wallet's Lightning address reaches it (docs/ln-address-plan.md, flow).
export function isLnAddressCandidate(m: Movement): boolean {
  return (
    m.effectiveBalanceSats > 0 &&
    m.subsystemName !== "bark.exit" &&
    (m.subsystemKind === "arkoor" || m.subsystemKind === "receive") &&
    !m.paymentHash &&
    !m.lightningInvoice &&
    !isRefreshMovement(m)
  );
}

// The payments a message may belong to. One whose payer left their @name came over Ark, not over the Lightning address.
export function lnCandidates(history: readonly Movement[], payers: Readonly<Record<string, Payer>>): LnMovement[] {
  return history.filter((m) => isLnAddressCandidate(m) && !payerOf(m, payers)).map(lnMovementOf);
}

export function lnMovementOf(m: Movement): LnMovement {
  return { id: m.id, sats: m.effectiveBalanceSats, atMs: new Date(m.completedAt ?? m.createdAt).getTime() };
}

// Worth of a pair in the matching below: a paid receipt over a pending one, any
// pair over none, and among equals the smaller gap (seconds, at most ~8e6).
const PAID_PAIR = 1e13;
const PENDING_PAIR = 1e10;

function pairWorth(m: LnMovement, r: LnReceipt): number {
  const after = m.atMs - r.at;
  if (after < -CLOCK_SLACK_MS || after > (r.settled ? LN_MATCH_WINDOW_MS : LN_PENDING_WINDOW_MS)) return 0;
  // Before its payment only by a clock that is off: a movement that came shortly after it is the better one, so an Ark
  // payment of the same amount just before does not take its message.
  const gap = after >= 0 ? after : CLOCK_SLACK_MS - after;
  return (r.settled ? PAID_PAIR : PENDING_PAIR) - gap / 1000;
}

// Ties receipts to movements one to one, amount by amount. The wallet takes
// payments in the order they were delivered, however late, so the pairs must keep
// that order too: after days closed, ten payments all show up in one second, and
// the time alone would hand their messages out backwards. Among the ways that keep
// the order, the one with the most paid receipts and then the smallest gaps wins.
// A receipt with no comment still takes its movement, so its neighbour cannot be
// given someone else's message.
export function matchLnComments(movements: readonly LnMovement[], receipts: readonly LnReceipt[]): Map<number, string | null> {
  return new Map([...pairUp(movements, receipts)].map(([id, r]) => [id, r.comment]));
}

function pairUp(movements: readonly LnMovement[], receipts: readonly LnReceipt[]): Map<number, LnReceipt> {
  const out = new Map<number, LnReceipt>();
  for (const sats of new Set(receipts.map((r) => r.amountSats))) {
    const ms = movements.filter((m) => m.sats === sats).sort((a, b) => a.atMs - b.atMs || a.id - b.id);
    const rs = receipts.filter((r) => r.amountSats === sats).sort((a, b) => a.at - b.at);
    // best[i][j]: the worth of the best pairing of the first i movements and j receipts.
    const best = Array.from({ length: ms.length + 1 }, () => new Float64Array(rs.length + 1));
    for (let i = 1; i <= ms.length; i++) {
      for (let j = 1; j <= rs.length; j++) {
        const worth = pairWorth(ms[i - 1], rs[j - 1]);
        best[i][j] = Math.max(best[i - 1][j], best[i][j - 1], worth > 0 ? best[i - 1][j - 1] + worth : 0);
      }
    }
    for (let i = ms.length, j = rs.length; i > 0 && j > 0; ) {
      if (best[i][j] === best[i - 1][j]) i--;
      else if (best[i][j] === best[i][j - 1]) j--;
      else out.set(ms[--i].id, rs[--j]);
    }
  }
  return out;
}

// A payment that reached an open wallet does so within seconds; this much a phone's clock may be behind the node's.
const NAME_SOON_MS = 2 * 60 * 1000;
const NAME_SLACK_MS = 60 * 1000;
// Another payment, or another receipt, of the same amount this near, and it could be either.
const NAME_ALONE_MS = 10 * 60 * 1000;

// The pairs a name may be shown for. Only paid receipts: anybody can open an invoice under any name. First the payments
// that came right after theirs with no other of that amount around, oldest first: a receipt still without its payment
// keeps every later one from being sure, as the wallet may have been closed and that payment be its own. Then what is
// left, where only one fits one. `movements` must hold every payment that could be meant, or alone means nothing.
export function surePairs(movements: readonly LnMovement[], receipts: readonly LnReceipt[]): Map<number, LnReceipt> {
  const sure = new Map<number, LnReceipt>();
  const near = (m: LnMovement, r: LnReceipt) => Math.abs(m.atMs - r.at) <= NAME_ALONE_MS;
  const possible = (m: LnMovement, r: LnReceipt) => m.atMs - r.at >= -CLOCK_SLACK_MS && m.atMs - r.at <= LN_MATCH_WINDOW_MS;
  for (const sats of new Set(receipts.map((r) => r.amountSats))) {
    const paid = receipts.filter((r) => r.amountSats === sats && r.settled).sort((a, b) => a.at - b.at);
    const ms = new Set(movements.filter((m) => m.sats === sats));
    const rs = new Set(paid);
    for (const r of paid) {
      const [m, other] = [...ms].filter((x) => near(x, r));
      if (!m || other || m.atMs - r.at < -NAME_SLACK_MS || m.atMs - r.at > NAME_SOON_MS) continue;
      if ([...rs].some((o) => o !== r && (near(m, o) || possible(m, o)))) continue;
      sure.set(m.id, r);
      ms.delete(m);
      rs.delete(r);
    }
    for (const r of rs) {
      const [m, other] = [...ms].filter((x) => possible(x, r));
      if (!m || other || m.atMs < r.at - NAME_SLACK_MS) continue;
      if ([...rs].every((o) => o === r || !possible(m, o))) sure.set(m.id, r);
    }
  }
  return sure;
}

type Payers = Record<string, LnPayer | null>;
let shownPayers: Payers | null = null;

function loadPayers(storage: Storage): Payers {
  const out: Payers = {};
  try {
    const v: unknown = JSON.parse(storage.getItem(LN_PAYERS_KEY) ?? "null");
    if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
    for (const [id, p] of Object.entries(v)) {
      const payer = p === null ? null : readLnPayer(p);
      if (/^\d+$/.test(id) && payer !== undefined) out[id] = payer;
    }
  } catch {
    // Unreadable: no names.
  }
  return out;
}

function savePayers(storage: Storage, payers: Payers): void {
  const kept = Object.entries(payers).sort((a, b) => Number(b[0]) - Number(a[0])).slice(0, LN_PAYERS_MAX);
  try {
    if (kept.length === 0) storage.removeItem(LN_PAYERS_KEY);
    else storage.setItem(LN_PAYERS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or blocked: this payment stays without a name.
  }
  shownPayers = null;
}

// Who the payers of this wallet's Lightning payments said they were, by movement id.
export function useLnPayers(): Readonly<Payers> {
  return useSyncExternalStore(subscribe, () => (shownPayers ??= loadPayers(localStorage)));
}

// By movement id; "" is "none". `dropped`: the newest id that no longer fits. Whatever is missing up to there was
// asked about once, and must not read as waiting: a long history would make the app ask without end.
type Known = { by: Map<number, string>; dropped: number };
const DROPPED = "dropped";

function load(storage: Storage): Known {
  const known: Known = { by: new Map(), dropped: -1 };
  try {
    const parsed: unknown = JSON.parse(storage.getItem(LN_COMMENTS_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return known;
    for (const [k, v] of Object.entries(parsed)) {
      if (k === DROPPED && Number.isSafeInteger(v)) known.dropped = v as number;
      else if (typeof v === "string" && /^\d+$/.test(k)) known.by.set(Number(k), v);
    }
  } catch {
    // Unreadable: asked again.
  }
  return known;
}

// An open payment detail, told when an answer comes in.
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function save(storage: Storage, { by, dropped }: Known): void {
  const all = [...by].sort((a, b) => a[0] - b[0]);
  const keep = (list: [number, string][], max: number) => {
    const gone = list.slice(0, Math.max(0, list.length - max));
    if (gone.length > 0) dropped = Math.max(dropped, gone[gone.length - 1][0]);
    return list.slice(gone.length);
  };
  const messages = keep(all.filter(([, v]) => v !== ""), LN_COMMENTS_MAX);
  const none = keep(all.filter(([, v]) => v === ""), LN_NONE_MAX).filter(([id]) => id > dropped);
  try {
    storage.setItem(LN_COMMENTS_KEY, JSON.stringify({ ...Object.fromEntries([...none, ...messages]), ...(dropped >= 0 ? { [DROPPED]: dropped } : {}) }));
  } catch {
    // Storage full or blocked: the answer is just asked again next time.
  }
  for (const listener of listeners) listener();
}

function lookUp({ by, dropped }: Known, movementId: number): string | null | undefined {
  const v = by.get(movementId);
  return v === undefined ? (movementId <= dropped ? null : undefined) : v === "" ? null : v;
}

// undefined: not asked yet. null: asked, there is no comment.
export function cachedLnComment(movementId: number, storage: Storage = localStorage): string | null | undefined {
  return lookUp(load(storage), movementId);
}

// `key`: the receipt key the server was given last. `at`: when it last answered.
// `failed`, `fails`: when it last did not, and how many times in a row.
// `nameless`: the wallet address that turned out to have no @name.
type Asked = { key?: string; at?: number; failed?: number; fails?: number; nameless?: string };

function loadAsked(storage: Storage): Asked {
  try {
    const v = JSON.parse(storage.getItem(LN_ASKED_KEY) ?? "null") as Record<string, unknown> | null;
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
    const str = (x: unknown) => (typeof x === "string" ? x : undefined);
    return { key: str(v?.key), at: num(v?.at), failed: num(v?.failed), fails: num(v?.fails), nameless: str(v?.nameless) };
  } catch {
    return {};
  }
}

function saveAsked(storage: Storage, asked: Asked): void {
  try {
    storage.setItem(LN_ASKED_KEY, JSON.stringify(asked));
  } catch {
    // Storage blocked: asked again after the next unlock.
  }
}

// Receipts paid since `from` (ms).
export type ReceiptFetcher = (from: number) => Promise<LnReceipt[]>;

// Bumped when the wallet is reset: an answer about the old one must not be kept.
let epoch = 0;
// One ask at a time: whoever comes meanwhile finds its payment settled, or asks next.
let running: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = running.then(task);
  running = next.catch(() => {});
  return next;
}

function waitingOf(movements: readonly LnMovement[], storage: Storage): LnMovement[] {
  const known = load(storage);
  const payers = loadPayers(storage);
  return movements.filter((m) => lookUp(known, m.id) === undefined || payers[m.id] === null);
}

// By movement id: when it may be asked about by itself. Kept for the session, so that a new payment does not draw again.
const quietUntil = new Map<number, number>();

// How long until the first of these may be asked about (ms); the others go with it.
export function quietFor(waiting: readonly LnMovement[], now: number): number {
  let first = Infinity;
  for (const m of waiting) {
    let at = quietUntil.get(m.id);
    if (at === undefined) {
      at = Math.min(m.atMs, now) + LN_QUIET_MIN_MS + Math.random() * (LN_QUIET_MAX_MS - LN_QUIET_MIN_MS);
      quietUntil.set(m.id, at);
    }
    first = Math.min(first, at);
  }
  return Number.isFinite(first) ? Math.max(0, first - now) : 0;
}

// Asks once and settles every waiting movement. All movements take part in the
// matching: one already settled keeps its receipt from another of the same amount.
async function askAndSettle(movements: readonly LnMovement[], fetcher: ReceiptFetcher, key: string | undefined, storage: Storage, now: number): Promise<void> {
  const started = epoch;
  const before = loadAsked(storage);
  // What was paid before the last answer is settled, but for a payment that was on its way then. A server that has a
  // new key to seal to, a first ask or a clock set back: everything.
  const since = before.at !== undefined && before.at <= now && (key === undefined || before.key === key) ? Math.max(0, before.at - DAY_MS) : 0;
  const receipts = await fetcher(since);
  if (started !== epoch) return;
  const matched = pairUp(movements, receipts);
  const known = load(storage);
  const payers = loadPayers(storage);
  const sure = surePairs(movements, receipts);
  let named = false;
  for (const m of movements) {
    // Together with the message, once: later there may be receipts missing that would make it less than sure.
    if (lookUp(known, m.id) === undefined || payers[m.id] === null) {
      const found = sure.get(m.id);
      // Paid only just now: its own payment may still be on the way, and this one another of that amount.
      const fresh = found?.payer !== undefined && now - found.at < NAME_SOON_MS;
      const payer = fresh ? undefined : found?.payer;
      const best = matched.get(m.id);
      const open = !payer && now - m.atMs < LN_YOUNG_MS && (fresh || (best?.settled === false && best.payer !== undefined));
      if (payer) payers[m.id] = payer;
      else if (open) payers[m.id] = null;
      else if (m.id in payers) delete payers[m.id];
      else continue;
      named = true;
    }
  }
  if (named) savePayers(storage, payers);
  for (const m of movements) {
    if (lookUp(known, m.id) !== undefined) continue;
    const comment = matched.get(m.id)?.comment;
    // An open invoice of this amount, too old to be taken for this payment by itself: it may turn out paid.
    if (comment === undefined && now - m.atMs < LN_YOUNG_MS && receipts.some((r) => !r.settled && r.amountSats === m.sats)) continue;
    known.by.set(m.id, comment ?? "");
  }
  save(storage, known);
  // Paid, but its payment is not in the history yet (the first ask after a restore or an update comes before the wallet
  // has caught up): the next ask has to reach back to it, or its message would be lost.
  const taken = new Set(matched.values());
  const at = receipts.reduce((min, r) => (r.settled && !taken.has(r) ? Math.min(min, r.at) : min), now);
  saveAsked(storage, { key: key ?? before.key, at });
}

// The background part. Asks when a payment is waiting or the server does not have
// this wallet's key yet. Returns when to come back (ms), null: nothing to do.
export async function syncLnComments(
  movements: readonly LnMovement[],
  fetcher: ReceiptFetcher,
  key: string,
  storage: Storage = localStorage,
  now: () => number = Date.now,
): Promise<number | null> {
  const asked = loadAsked(storage);
  if (asked.key === key && waitingOf(movements, storage).length === 0) return null;
  const wait = asked.failed !== undefined && asked.failed <= now() ? asked.failed + retryDelay(asked.fails ?? 0) - now() : 0;
  if (wait > 0) return wait;
  const started = epoch;
  const at = now();
  try {
    await askAndSettle(movements, fetcher, key, storage, at);
  } catch (e) {
    if (!(e instanceof ReceiptsUnavailable)) throw e;
    // Only counted here: a detail opened during an outage asks at once and must not put this off.
    const fails = (asked.fails ?? 0) + 1;
    if (started === epoch) saveAsked(storage, { ...asked, failed: at, fails });
    return retryDelay(fails);
  }
  return waitingOf(movements, storage).length > 0 ? LN_AGAIN_MS : null;
}

// For an opened payment detail: the message if it is known, else asked right now.
// `movements` is every candidate in the history (incoming, no Lightning hash):
// matching them all together is what keeps two payments of one amount apart.
export async function loadLnComment(
  target: LnMovement,
  movements: readonly LnMovement[],
  fetcher: ReceiptFetcher,
  storage: Storage = localStorage,
  now: number = Date.now(),
): Promise<string | null> {
  const known = cachedLnComment(target.id, storage);
  if (known !== undefined) return known;
  return oneAtATime(async () => {
    if (cachedLnComment(target.id, storage) === undefined) await askAndSettle(movements, fetcher, undefined, storage, now);
    return cachedLnComment(target.id, storage) ?? null;
  });
}

export function clearLnComments(storage: Storage = localStorage): void {
  epoch++;
  quietUntil.clear();
  shownPayers = null;
  for (const key of [LN_COMMENTS_KEY, LN_ASKED_KEY, LN_PAYERS_KEY]) {
    try {
      storage.removeItem(key);
    } catch {
      // Nothing to clear.
    }
  }
  for (const listener of listeners) listener();
}

// Whether this wallet has a Lightning address. The device usually knows (nameTouch.ts); one that does not, such as
// after a restore, looks once.
async function hasLnAddress(wallet: WalletClient, address: string, storage: Storage = localStorage): Promise<boolean> {
  const cached = getCachedName(address, storage);
  if (cached) return cached.lnAddress;
  if (!hasHandleFlag(storage) && loadAsked(storage).nameless === address) return false;
  const mine = await fetchMyName(wallet);
  if (!mine) {
    saveAsked(storage, { ...loadAsked(storage), nameless: address });
    return false;
  }
  setHasHandle(true, storage);
  setCachedName(address, { name: mine.name, address: mine.address, lnAddress: mine.lnAddress, photo: mine.photo }, storage);
  return mine.lnAddress;
}

// Asks that failed on this side (locked, no proof, no answer about the name), in a row.
let ownFails = 0;

// Fetches the messages while the app is open, for every wallet with a Lightning address. `on`: what the device knows
// about it, undefined when it does not.
export function useLnCommentSync(wallet: WalletClient, address: string | null, on: boolean | undefined, history: readonly Movement[]): void {
  const payers = useSyncExternalStore(onPayersChange, knownPayers);
  const movements = useMemo(() => (on === false ? [] : lnCandidates(history, payers)), [on, history, payers]);
  useEffect(() => {
    if (!address) return;
    if (on === false) {
      // The server forgot the key when the address was switched off: given again when it is back on.
      const asked = loadAsked(localStorage);
      if (asked.key) saveAsked(localStorage, { ...asked, key: undefined });
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const run = async () => {
      timer = undefined;
      // Offline: the "online" event below brings it back.
      if (cancelled || navigator.onLine === false) return;
      const again = await oneAtATime(async () => {
        if (cancelled) return null;
        const waiting = waitingOf(movements, localStorage);
        const quiet = quietFor(waiting, Date.now());
        const nameless = on === undefined && !hasHandleFlag();
        // A wallet nobody has paid has no reason to ask whether it has a name.
        if (nameless && waiting.length === 0) return null;
        // Nothing here may be asked because of a payment that has just come, a repeat of something that failed included.
        if (quiet > 0 && (nameless || ownFails > 0)) return quiet;
        const key = await receiptPublicKey();
        // The key is given at the start, whatever waits.
        if (quiet > 0 && loadAsked(localStorage).key === key) return quiet;
        if (!(await hasLnAddress(wallet, address))) return null;
        const next = await syncLnComments(movements, (from) => fetchLnaddrReceipts(wallet, { key, open: openReceipts }, from), key);
        ownFails = 0;
        return next === null ? null : Math.max(next, quietFor(waitingOf(movements, localStorage), Date.now()));
      }).catch(() => retryDelay(++ownFails));
      if (!cancelled && again !== null) timer = window.setTimeout(run, again);
    };
    timer = window.setTimeout(run, LN_GATHER_MS);
    const onOnline = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(run, LN_GATHER_MS);
    };
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener("online", onOnline);
    };
  }, [wallet, address, on, movements]);
}

// The comment for an incoming payment, or null. `target` undefined (not such a payment) never asks. Usually the
// background sync has it already; opening the payment before that asks at once. Asked here only for a wallet with a @name: without one there is no Lightning address,
// and opening a payment must not cost everybody a request.
export function useLnComment(wallet: WalletClient, target: LnMovement | undefined, candidates: readonly LnMovement[]): string | null {
  const id = target?.id;
  const comment = useSyncExternalStore(subscribe, () => (id === undefined ? null : (cachedLnComment(id) ?? null)));
  useEffect(() => {
    if (!target || !hasHandleFlag()) return;
    void loadLnComment(target, candidates, (from) => fetchLnaddrReceipts(wallet, { open: openReceipts }, from)).catch(() => {});
    // The movement id and the wallet decide when to ask; the candidates are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, id]);
  return comment;
}
