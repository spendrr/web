// Payment pushes can be switched off per subscription while the coin expiry
// reminder stays on (Settings, src/lib/notifications.ts). The record then
// carries `payments: false` and the shard never reads that mailbox: no
// payment check in the sweep, no relay registration, so no pokes either.
// Only `false` is stored; a record without the flag (every one written before
// the flag existed, and every client that never sends it) reads payments.

export interface PaymentsFlagged {
  payments?: false;
  backfilling?: boolean;
}

// An explicit `false` turns payments off; anything else (absent, malformed)
// keeps them on, so a garbled field can never silence payment pushes.
export function paymentsFlagFromBody(raw: unknown): false | undefined {
  return raw === false ? false : undefined;
}

export function paymentsOn(record: PaymentsFlagged | null | undefined): boolean {
  return record?.payments !== false;
}

// The payment fields of a record a subscribe rewrites. Back on after being off:
// the checkpoint stopped where payments went off, and reading on from it would
// push every payment that arrived meanwhile as new. `backfilling` drains that
// gap without notifying (mailboxShared.ts checkMailboxForPayments), exactly as
// a first read does, from the checkpoint the record already holds.
export function paymentsFields(existing: PaymentsFlagged | null | undefined, flag: false | undefined): PaymentsFlagged {
  if (flag === false) return existing?.backfilling ? { payments: false, backfilling: true } : { payments: false };
  if (existing?.payments === false || existing?.backfilling) return { backfilling: true };
  return {};
}
