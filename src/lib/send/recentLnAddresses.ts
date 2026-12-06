// Reusable Lightning destinations this wallet has paid, for the Send page's
// Recent list: Lightning addresses outside Spendrr (jan@getalby.com), BIP 353
// names (stored with their "₿": ₿jan@example.com), BOLT12 offers and LNURLs
// (a shop's printed QR). Single-use invoices are never kept. The payment history cannot give them back:
// bark records the invoice the address resolved to, not the address. So they
// are written here once a payment has gone out, like @name pins (namePins.ts).
// Local to this browser; a label for a quick pick, never a source of trust: the
// address is looked up and paid like any typed one.
import { classifyStatic, isValidLightningAddress } from "./destinationCheck";

const KEY = "btc-wallet-recent-ln";
const MAX = 30;

export type RecentLnAddress = { address: string; at: number };

const BTC = "\u20bf";

// A Lightning address, a BIP 353 name (the same user@domain shape behind "₿"),
// a BOLT12 offer or an LNURL.
function valid(address: string): boolean {
  if (address.startsWith(BTC)) return isValidLightningAddress(address.slice(1));
  const kind = classifyStatic(address);
  return kind === "lightning-address" || kind === "lightning-offer" || kind === "lnurl";
}

function read(storage: Storage): RecentLnAddress[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is RecentLnAddress =>
        typeof e?.address === "string" && Number.isFinite(e?.at) && valid(e.address),
    );
  } catch {
    return [];
  }
}

/** Remembers a paid Lightning address; a repeat moves it to the front. */
export function logLnAddress(address: string, at: number = Date.now(), storage: Storage = localStorage): void {
  const a = address.trim().toLowerCase();
  if (!valid(a)) return;
  try {
    const list = read(storage).filter((e) => e.address !== a);
    list.push({ address: a, at });
    storage.setItem(KEY, JSON.stringify(list.slice(-MAX)));
  } catch {
    // storage blocked: the address just isn't offered next time
  }
}

/** Paid Lightning addresses, most recent first. */
export function recentLnAddresses(limit = MAX, storage: Storage = localStorage): RecentLnAddress[] {
  return read(storage).reverse().slice(0, limit);
}

/** Drops an address from Recent; paying it again brings it back. */
export function forgetLnAddress(address: string, storage: Storage = localStorage): void {
  const a = address.trim().toLowerCase();
  try {
    storage.setItem(KEY, JSON.stringify(read(storage).filter((e) => e.address !== a)));
  } catch {
    // storage blocked: the address stays listed
  }
}
