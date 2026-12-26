// Which coin a Lightning payment arrived as. The node's delivery names no invoice, but
// both ends say when it happened, by server clocks: the mailbox when it took the coin,
// the node when it finished the receive, right after. The app then finds its payment
// by the coin's id, whatever its own clock says and whenever it picked the coin up.
import { checkpointMs, msCheckpoint, type MailboxReceiveEvent, type ReadMailboxResult } from "./mailboxProto";
import type { ReceiveRecord } from "./lnLedger";

export interface Coin {
  ids: string[];
  // 0: could not be read, so it may be any amount.
  sats: number;
  at: number;
}

export interface PaidInvoice {
  hash: string;
  sats: number;
  // When it was issued and when the ledger knew it was paid, both by this Worker's
  // clock: the coin came in between, whatever the node's clock says.
  createdAt: number;
  knownPaidAt: number;
  // When the node says it finished the receive. Only ever decides between two coins.
  finishedAt?: number;
  // An earlier try found no certain coin for it.
  givenUp?: boolean;
}

// How far the clocks of the Worker and the Ark server may be apart (attachCoins checks).
export const CLOCK_MS = 5_000;

// Pairs each paid invoice with its coin, where there is no other way. A paid invoice
// always has a coin of its amount, delivered after it was issued and before the
// ledger knew it was paid. One with a single such coin is certain, and takes the coin
// out of the way of the others. Where two are left, the node's own time decides, if it
// is within seconds of exactly one coin. Anything else stays open.
//
// An invoice left with no coin at all breaks the first sentence: a coin is missing or
// unreadable, and what was concluded around it is worth nothing. Then none of the
// invoices tied to it keeps its coin, also not one that seemed certain.
//
// null when the certain pairs and the node's times do not agree: then one of the clocks
// is wrong, and nothing above holds.
export function matchCoins(all: readonly PaidInvoice[], coins: readonly Coin[]): Map<string, Coin> | null {
  const out = new Map<string, Coin>();
  const fits = new Map<PaidInvoice, Set<Coin>>();
  const wants = new Map<Coin, Set<PaidInvoice>>(coins.map((c) => [c, new Set()]));
  const invoices: PaidInvoice[] = [];
  const coinless: PaidInvoice[] = [];
  for (const i of all) {
    const mine = new Set(
      coins.filter((c) => (c.sats === i.sats || c.sats === 0) && c.at >= i.createdAt - CLOCK_MS && c.at <= i.knownPaidAt + CLOCK_MS),
    );
    // One given up on earlier says nothing new.
    if (mine.size === 0 && i.givenUp) continue;
    invoices.push(i);
    fits.set(i, mine);
    if (mine.size === 0) coinless.push(i);
    for (const c of mine) wants.get(c)!.add(i);
  }
  // Which invoices a wrong step on one of them could reach: those that share a coin.
  const wanted = new Map([...wants].map(([c, is]) => [c, [...is]]));
  const reach = (from: PaidInvoice[]) => {
    const seen = new Set(from);
    for (const i of seen) for (const c of choices.get(i)!) for (const o of wanted.get(c)!) seen.add(o);
    return seen;
  };
  const choices = new Map([...fits].map(([i, cs]) => [i, [...cs]]));

  const close = (i: PaidInvoice, c: Coin) => i.finishedAt !== undefined && Math.abs(i.finishedAt - c.at) <= CLOCK_MS;
  const single = [...fits].filter(([, cs]) => cs.size === 1).map(([i]) => i);
  const sure: PaidInvoice[] = [];
  const take = (i: PaidInvoice, coin: Coin) => {
    out.set(i.hash, coin);
    fits.delete(i);
    for (const o of wants.get(coin)!) {
      const left = fits.get(o);
      if (!left?.delete(coin)) continue;
      if (left.size === 1) single.push(o);
      if (left.size === 0) coinless.push(o);
    }
  };
  const takeSingles = () => {
    for (let i = single.pop(); i; i = single.pop()) {
      const coin = fits.get(i)?.values().next().value;
      if (!coin) continue;
      sure.push(i);
      take(i, coin);
    }
  };
  takeSingles();
  for (let found = true; found; ) {
    found = false;
    for (const [i, cs] of [...fits]) {
      if (!fits.has(i)) continue;
      const near = [...cs].filter((c) => close(i, c));
      if (near.length !== 1) continue;
      const rival = [...wants.get(near[0])!].some((o) => o !== i && fits.has(o) && (o.finishedAt === undefined || close(o, near[0])));
      if (rival) continue;
      take(i, near[0]);
      takeSingles();
      found = true;
    }
  }
  // The missing coin was due some time while its invoice was open: whoever was open for
  // the same amount then may have been given another's.
  const beside = (i: PaidInvoice) =>
    invoices.filter((o) => o.sats === i.sats && o.createdAt <= i.knownPaidAt + CLOCK_MS && o.knownPaidAt >= i.createdAt - CLOCK_MS);
  for (const i of reach([...new Set(coinless.flatMap(beside))])) out.delete(i.hash);

  const agree = sure
    .filter((i) => out.has(i.hash) && i.finishedAt !== undefined)
    .reduce((n, i) => n + (close(i, out.get(i.hash)!) ? 1 : -1), 0);
  return agree < 0 ? null : out;
}

// How far back a name is worth finding the coin for (the ledger drops it then), and how
// many mailbox pages one request may read.
export const COINS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const READ_ORDER: readonly (readonly [number, number])[] = [
  [-Infinity, DAY_MS],
  [DAY_MS, 7 * DAY_MS],
  [7 * DAY_MS, COINS_KEPT_MS],
];
// The Date header names whole seconds, and the answer took a moment.
const MAX_CLOCK_GAP_MS = 4_000;
// The receipts, messages included, wait for the mailbox no longer than this.
const READ_BUDGET_MS = 6_000;
// A payment this old that still has no certain coin never will.
export const COINS_GIVE_UP_MS = 10 * 60 * 1000;

const paidAt = (r: ReceiveRecord) => r.settledAt ?? r.createdAt;
const says = (r: ReceiveRecord) => r.payer !== undefined || !!r.comment;

// Writes `coins` on every receipt whose coin is certain, and `coinsPending` on one that
// carries something and may still get it (the mailbox did not answer, or it is too
// fresh). Returns what is new, for the ledger to keep.
export async function attachCoins(
  receipts: (ReceiveRecord & { coinsPending?: true })[],
  read: (from: bigint) => Promise<ReadMailboxResult | null>,
  now: number,
): Promise<{ found: { hash: string; coins: string[] }[]; tried: string[] }> {
  const settled = receipts.filter((r) => r.state === "settled");
  const wanted = settled.filter((r) => says(r) && !r.coins && !r.coinsTried && now - paidAt(r) < COINS_KEPT_MS);
  if (wanted.length === 0) return { found: [], tried: [] };

  // The mailbox is read from the newest payments back, so a busy or long history never
  // keeps today's waiting: those of a day, then what the pages left allow.
  const coins = new Map<string, Coin>();
  const ranges: Range[] = [];
  const stopAt = Date.now() + READ_BUDGET_MS;
  let pages = MAX_PAGES;
  let newer: Range | undefined;
  for (const [min, max] of READ_ORDER) {
    const group = wanted.filter((r) => now - paidAt(r) >= min && now - paidAt(r) < max);
    if (group.length === 0) continue;
    const from = Math.min(...group.map((r) => r.createdAt)) - CLOCK_MS;
    if (newer && from >= newer.from) continue;
    const range = await readRange(from, newer, pages, stopAt, read, coins);
    pages -= range.pages;
    ranges.push(range);
    if (range.failed || pages <= 0) break;
    newer = range;
  }
  // Every paid invoice brought a coin, so a mailbox with none was not really read.
  if (coins.size === 0) ranges.length = 0;
  // Coins other receipts already have are out.
  const known = new Set(settled.flatMap((r) => r.coins ?? []));
  const open = [...coins.values()].filter((c) => !c.ids.some((id) => known.has(id)));
  // Only invoices whose whole time was read: then their coin is certainly in there.
  const amounts = new Set(wanted.map((r) => r.amountSats));
  let whole = settled.filter(
    (r) =>
      !r.coins &&
      amounts.has(r.amountSats) &&
      ranges.some((x) => r.createdAt - CLOCK_MS >= x.from && paidAt(r) + CLOCK_MS < x.until),
  );
  const pairs = matchCoins(
    whole.map((r) => ({ hash: r.hash, sats: r.amountSats, createdAt: r.createdAt, knownPaidAt: paidAt(r), finishedAt: r.paidAt, givenUp: r.coinsTried })),
    open,
  );
  if (!pairs) {
    console.error("attachCoins: the times of the node and the mailbox do not agree");
    whole = [];
  }
  const found: { hash: string; coins: string[] }[] = [];
  const tried: string[] = [];
  for (const r of whole) {
    const coin = pairs?.get(r.hash);
    if (coin && coin.ids.length > 0) {
      r.coins = coin.ids;
      found.push({ hash: r.hash, coins: coin.ids });
    }
  }
  for (const r of wanted) {
    if (r.coins) continue;
    // Open so long that all the pages one request may read do not reach its end: they
    // never will, and it would hold the start of every later read back.
    const tooLong = ranges.some(
      (x) => !x.failed && x.pages === MAX_PAGES && x.from === r.createdAt - CLOCK_MS && x.until <= paidAt(r) + CLOCK_MS,
    );
    if ((whole.includes(r) || tooLong) && now - paidAt(r) >= COINS_GIVE_UP_MS) tried.push(r.hash);
    else r.coinsPending = true;
  }
  return { found, tried };
}

// What was read without a gap: every coin delivered from `from` until `until`.
interface Range {
  from: number;
  until: number;
  pages: number;
  failed: boolean;
}

async function readRange(
  from: number,
  newer: Range | undefined,
  pages: number,
  stopAt: number,
  read: (from: bigint) => Promise<ReadMailboxResult | null>,
  coins: Map<string, Coin>,
): Promise<Range> {
  const range: Range = { from, until: -Infinity, pages: 0, failed: false };
  let cursor = msCheckpoint(from);
  while (range.pages < pages) {
    const res = await within(read(cursor), stopAt - Date.now());
    range.pages++;
    // The server reports a refusal as an empty answer, which comes with the checkpoint
    // it was asked for (mailbox.ts). A mailbox with nothing more says 0. A page that
    // fails leaves `until` where the last good one ended.
    if (!res || (res.events.length === 0 && res.nextCheckpoint === cursor)) return { ...range, failed: true };
    if (!clocksAgree(res)) {
      console.error("attachCoins: the Ark server's clock is off by", res.clockAheadMs);
      return { ...range, until: -Infinity, failed: true };
    }
    for (const e of res.events) addCoin(coins, e);
    if (!res.haveMore) return { ...range, until: Infinity };
    if (res.nextCheckpoint <= cursor) return { ...range, failed: true };
    range.until = checkpointMs(res.nextCheckpoint);
    // The rest was read already.
    if (newer && range.until >= newer.from) return { ...range, until: newer.until };
    cursor = res.nextCheckpoint;
  }
  return range;
}

// Times that cannot be compared are no times. (The mailbox's own clock is the
// database's behind this one; matchCoins notices when that is off.)
export function clocksAgree(res: Pick<ReadMailboxResult, "clockAheadMs">): boolean {
  return Math.abs(res.clockAheadMs ?? 0) <= MAX_CLOCK_GAP_MS;
}

function within<T>(task: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  return Promise.race([task, late]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// The node may put the same coins in the mailbox twice after a crash: the first time
// is the one that counts.
function addCoin(coins: Map<string, Coin>, e: MailboxReceiveEvent): void {
  if (e.kind !== "arkoor" || e.at === undefined) return;
  const ids = e.coins ?? [];
  const key = ids[0] ?? `?${e.at}:${coins.size}`;
  if (!coins.has(key)) coins.set(key, { ids, sats: e.amountSat, at: e.at });
}
