// Everything on Home that waits for the user or for the network, as one ordered list. The first entry is the line
// under the balance (HomeStatus.tsx), the rest are behind it, so the main buttons never move however much there is
// to say. Pure: the caller passes snapshots in, the words and the actions are the component's.
//
// The order is what could cost money first, then money the user can take, then what only needs time. An exit that is
// running out of time must always be the line itself, never one of the "+n" behind it (tests/homeStatus.test.ts).

export type HomeStatusKey =
  // An exit that stalls or whose coins are about to expire.
  | "exit-alert"
  // Refreshes stopped by the fee ceiling: the coins expire unless the user acts.
  | "refresh-fee"
  // An exit on its way, or ready to be claimed.
  | "exit"
  | "unrefreshable"
  // Confirmed on-chain money that can be moved in.
  | "arrived"
  | "backup"
  | "exit-done"
  // While an exit runs: its fee money, and spendable money left out of it.
  | "exit-onchain"
  | "exit-outside"
  | "on-the-way"
  | "below-minimum"
  | "in-round"
  | "to-refresh"
  | "scheduled"
  | "fallback-source"
  | "setup";

export type HomeStatusTone = "danger" | "money" | "quiet";

export interface HomeStatusItem {
  key: HomeStatusKey;
  tone: HomeStatusTone;
  amountSats?: number;
  // Beside a confirmed amount, what is still unconfirmed.
  pendingSats?: number;
}

export interface HomeStatusInput {
  // A gift recipient's first screen: nothing competes with it.
  hold: boolean;
  exit: {
    // The tracker's answer; before its first read, whether the last session left an exit running.
    live: boolean;
    known: boolean;
    alert: boolean;
    ready: boolean;
    done: boolean;
    // What a finished exit delivered; null while a claim's amount is unknown.
    arrivedSats: number | null;
  };
  refreshFeeBlocked: boolean;
  unrefreshableSats: number;
  spendableSats: number;
  onchain: { confirmedSats: number; pendingSats: number } | null;
  // Learned from a failed attempt; null while unknown.
  boardMinSats: number | null;
  // Below this an amount is not worth adding to an exit.
  exitDustSats: number;
  // Locked in a refresh round. Counted in the balance, cannot be sent.
  inRoundSats: number;
  // Waiting for a refresh. Not in the balance.
  needsRefreshSats: number;
  // In the balance, and a scheduled refresh will take it.
  scheduledSats: number;
  fallbackSource: boolean;
  setup: "backup" | "finish" | null;
}

export function homeStatus(i: HomeStatusInput): HomeStatusItem[] {
  if (i.hold) return [];
  const out: HomeStatusItem[] = [];
  const add = (key: HomeStatusKey, tone: HomeStatusTone, amountSats?: number) =>
    out.push(amountSats === undefined ? { key, tone } : { key, tone, amountSats });

  const exitShown = i.exit.live && i.exit.known;
  if (exitShown && i.exit.alert) add("exit-alert", "danger");
  if (i.refreshFeeBlocked) add("refresh-fee", "danger");
  if (exitShown && !i.exit.alert) add("exit", i.exit.ready ? "money" : "quiet");
  if (i.unrefreshableSats > 0) add("unrefreshable", "danger", i.unrefreshableSats);

  const confirmed = i.onchain?.confirmedSats ?? 0;
  const pending = i.onchain?.pendingSats ?? 0;
  const movable = i.boardMinSats === null || confirmed >= i.boardMinSats;
  if (!i.exit.live && confirmed > 0 && movable) add("arrived", "money", confirmed);
  if (i.setup === "backup") add("backup", "money");
  if (!i.exit.live && i.exit.done) add("exit-done", "quiet", i.exit.arrivedSats ?? undefined);
  if (i.exit.live) {
    // On-chain money of a running exit is its fees and change, not something to move in: that would strand it.
    if (confirmed > 0 || pending > 0) out.push({ key: "exit-onchain", tone: "quiet", amountSats: confirmed, pendingSats: pending });
    if (exitShown && i.spendableSats >= i.exitDustSats) add("exit-outside", "quiet", i.spendableSats);
  } else {
    if (pending > 0) add("on-the-way", "quiet", pending);
    if (confirmed > 0 && !movable) add("below-minimum", "quiet", confirmed);
  }
  if (i.inRoundSats > 0) add("in-round", "quiet", i.inRoundSats);
  if (i.needsRefreshSats > 0) add("to-refresh", "quiet", i.needsRefreshSats);
  if (i.scheduledSats > 0) add("scheduled", "quiet", i.scheduledSats);
  if (i.fallbackSource) add("fallback-source", "quiet");
  if (i.setup === "finish") add("setup", "quiet");
  return out;
}
