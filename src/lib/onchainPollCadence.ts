// How often the on-chain balance poll runs. Its sync() scans every revealed address over esplora and holds the
// wallet worker's single queue for seconds, so it runs fast only while on-chain money is expected: an exit or a
// board is running, there is on-chain money to watch, or the user is on (or just left) the Receive screen. The
// receive address is handed out right after unlock, so having one says nothing about whether it was shared.
export const ONCHAIN_POLL_FAST_MS = 30_000;
export const ONCHAIN_POLL_IDLE_MS = 300_000;
// After the last reason to watch ends: a payment to an address the user just showed can still be on its way.
export const ONCHAIN_POLL_GRACE_MS = 15 * 60_000;

export function onchainPollDelay(s: {
  regtest: boolean;
  waiting: boolean;
  // When `waiting` last turned false; null if it never was true.
  waitingEndedAt: number | null;
  now: number;
}): number {
  // e2e mines blocks on demand and polls fast on purpose (Dashboard.tsx).
  if (s.regtest) return 2_000;
  if (s.waiting) return ONCHAIN_POLL_FAST_MS;
  if (s.waitingEndedAt !== null && s.now - s.waitingEndedAt < ONCHAIN_POLL_GRACE_MS) return ONCHAIN_POLL_FAST_MS;
  return ONCHAIN_POLL_IDLE_MS;
}
