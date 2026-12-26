// Who paid, for a push about a payment to the wallet's Lightning address (LUD-18).
//
// The payment reaches the mailbox as a plain Ark receive with no invoice on it, so
// the ledger gives the invoices of that amount and the node says which was finished
// at that moment. The node is asked only when an open invoice carries something to tell.
//
// The push matters more than what it says: whatever happens here (a slow node, a
// ledger that never answers, too many payments at once), it goes out in time.
import type { Env } from "./index";
import type { PayerCandidate } from "./lnLedger";
import { callLnLedgerDetailed, settlementFromNode } from "./lnNode";
import type { LnPayer } from "./lnurl";

// null: not known, the app asks later. Otherwise what the payer left, empty when they
// left nothing or the payment had no invoice.
export type PaymentPayer = { payer: LnPayer | null; comment: string | null } | null;

// The coin a push is about: its amount and when the mailbox took it.
export interface ArrivedCoin {
  sats: number;
  at: number;
}

// The node reports a receive finished a moment after the coin is in the mailbox,
// so an open invoice is asked about again.
const NODE_RETRY_WAITS_MS = [0, 1_000, 1_500];
const NODE_TIMEOUT_MS = 1_500;
// The node finishes a receive well under a second after the mailbox took the coin; the
// rest is for two clocks. Kept tight: another payment of the amount may come seconds
// apart. Outside this the push says nothing and the app asks later, with more to go by
// (lnCoins.ts).
const PAID_BEFORE_MS = 1_000;
const PAID_AFTER_MS = 1_500;
// More open invoices of one amount than this and the node is not asked at all.
const MAX_NODE_CHECKS = 3;

export interface PayerDeps {
  invoices: (mailboxId: string, coin: ArrivedCoin) => Promise<{ candidates: PayerCandidate[]; complete: boolean } | null>;
  // When the node finished this invoice's receive, null when it did not or does not say.
  paidAt: (candidate: PayerCandidate) => Promise<number | null>;
  wait: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function depsFor(env: Env): PayerDeps {
  return {
    invoices: async (mailboxId, coin) => {
      const res = await callLnLedgerDetailed<{ candidates: PayerCandidate[]; complete: boolean }>(env, "/payer", {
        mailboxId,
        amountSats: coin.sats,
        at: coin.at,
      });
      return res.ok ? res.value : null;
    },
    // A node that does not say when leaves it unknown: this moment would make an
    // invoice paid minutes ago look like the coin that has just come.
    paidAt: async (c) => (await settlementFromNode(env, c.pr, c.hash, NODE_TIMEOUT_MS))?.paidAt ?? null,
    wait,
  };
}

export async function paymentPayer(mailboxId: string, coin: ArrivedCoin, deps: PayerDeps): Promise<PaymentPayer> {
  const found = await deps.invoices(mailboxId, coin);
  if (!found) return null;
  const { candidates, complete } = found;
  if (candidates.every((c) => c.payer === null && c.comment === null)) return complete ? { payer: null, comment: null } : null;

  // Finished right when the coin came: this is its invoice. All of them are looked at,
  // or a second one finished at the same moment would go unseen.
  const thenPaid = (at: number | null) => at !== null && at >= coin.at - PAID_BEFORE_MS && at <= coin.at + PAID_AFTER_MS;
  const open = candidates.filter((c) => c.paidAt === null);
  if (open.length > MAX_NODE_CHECKS) return null;
  const paid = candidates.filter((c) => thenPaid(c.paidAt));
  if (open.length > 0) {
    for (const waitMs of NODE_RETRY_WAITS_MS) {
      if (waitMs > 0) await deps.wait(waitMs);
      const times = await Promise.all(open.map((c) => deps.paidAt(c).catch(() => null)));
      const now = open.filter((_, i) => thenPaid(times[i]));
      paid.push(...now);
      // With one already paid, once is enough: this push is about that one.
      if (paid.length > 0) break;
    }
  }
  return paid.length === 1 ? { payer: paid[0].payer, comment: paid[0].comment } : null;
}

// Payments one poke may look up, and how long all of them together may hold its pushes
// back: the relay stops waiting for a poke after a while (relay/hook.ts).
const LOOKUPS_PER_POKE = 3;
const POKE_DEADLINE_MS = 4_000;
// A mailbox read with more payments than this sends its pushes at once, without names.
export const MAX_PAYMENTS_TO_NAME = 3;

export type PayerLookup = (mailboxId: string, coin: ArrivedCoin) => Promise<PaymentPayer>;

// The lookups of one poke, all under one deadline.
export function payerLookup(env: Env, deps: PayerDeps = depsFor(env), now: () => number = Date.now): PayerLookup {
  const until = now() + POKE_DEADLINE_MS;
  let left = LOOKUPS_PER_POKE;
  return async (mailboxId, coin) => {
    const ms = until - now();
    if (left <= 0 || ms <= 0) return null;
    left--;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    // Nothing goes on asking the node once the pushes are out.
    let over = false;
    const inTime: PayerDeps = { ...deps, paidAt: async (c) => (over ? null : deps.paidAt(c)), wait: async (d) => (over ? undefined : deps.wait(d)) };
    try {
      return await Promise.race([
        paymentPayer(mailboxId, coin, inTime).catch((e: unknown) => {
          console.error("payer lookup failed", e instanceof Error ? e.message : e);
          return null;
        }),
        late,
      ]);
    } finally {
      over = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

// What a push carries about it, as data for sw.js: absent when not known, no name in
// it when nobody signed. `coins` is how the app finds its payment. Encrypted to the
// device like the rest of a web push.
export function payerPushData(answer: PaymentPayer, coins: readonly string[]): { payer?: string } {
  if (!answer || coins.length === 0) return {};
  return {
    payer: JSON.stringify({
      coins: coins.slice(0, MAX_PUSH_COINS),
      ...(answer.payer?.name !== undefined ? { name: answer.payer.name } : {}),
      ...(answer.payer?.identifier !== undefined ? { identifier: answer.payer.identifier } : {}),
      ...(answer.comment ? { comment: answer.comment } : {}),
    }),
  };
}

// One is enough to know the payment by; a web push has room for about 4 KB.
const MAX_PUSH_COINS = 4;
