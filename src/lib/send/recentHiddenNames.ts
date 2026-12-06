// @names taken out of the Send page's Recent list. The name's pin
// (namePins.ts) is the payer's guard against a handle that starts pointing
// somewhere else, so removing a name from Recent never touches it: the name is
// only hidden here, and the next payment to it (a later logged payment) shows
// it again. Local to this browser.

const KEY = "btc-wallet-recent-hidden-names";
const MAX = 200;

type Hidden = Record<string, number>;

function read(storage: Storage): Hidden {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Hidden = {};
    for (const [name, at] of Object.entries(parsed)) if (Number.isFinite(at)) out[name] = at as number;
    return out;
  } catch {
    return {};
  }
}

/** Hides `name` from Recent until it is paid again. */
export function hideRecentName(name: string, at: number = Date.now(), storage: Storage = localStorage): void {
  try {
    const hidden = read(storage);
    delete hidden[name];
    hidden[name] = at;
    const entries = Object.entries(hidden);
    storage.setItem(KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX))));
  } catch {
    // storage blocked: the name stays listed
  }
}

/** Whether `name` is hidden, given when it was last paid (null: no logged payment). */
export function isRecentNameHidden(name: string, lastPaidAt: number | null, storage: Storage = localStorage): boolean {
  const hidden = read(storage);
  if (!Object.hasOwn(hidden, name)) return false;
  const at = hidden[name];
  return lastPaidAt === null || lastPaidAt <= at;
}
