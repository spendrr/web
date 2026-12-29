// The weekly sign of life for a registered @handle.
//
// The registry lets somebody else take over a name whose owner has shown
// nothing for a year (worker/names.ts). "Shown" means an authorized call, and
// a wallet that simply keeps being used but never opens the profile screen
// would never make one. So while a wallet has a name, the app reads it back
// about once a week on its own, which is all the registry needs.
//
// The flag lives in localStorage, per browser, and is set when a name is
// registered or found, whoever looked (setCachedName).
import type { WalletClient } from "../wallet/bark";
import { fetchMyName } from "./names";
import { AVATAR_PUBLIC_ENGINE } from "./avatarKey";
import { isPhotoId } from "./photo";

const HAS_KEY = "btc-wallet-has-handle";
// Per avatar engine: the touch is also what makes the Worker write the PNG our Nostr profile points at, and a new
// engine is a new file (avatarKey.ts), so the first start with one does not wait out the week.
const TOUCHED_KEY = `btc-wallet-handle-touched-${AVATAR_PUBLIC_ENGINE}`;
export const MY_NAME_KEY = "btc-wallet-my-name";
export const NAME_TOUCH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export function hasHandleFlag(storage: Storage = localStorage): boolean {
  try {
    // A remembered name counts too: up to 1.0.0 a restored wallet kept the name and never got the flag.
    return storage.getItem(HAS_KEY) === "1" || storage.getItem(MY_NAME_KEY) !== null;
  } catch {
    return false;
  }
}

// Fired on the first name of this session, so what runs only for someone with a name can start without a relock.
export const HANDLE_CHANGED = "btc-wallet-handle-change";

export function setHasHandle(has: boolean, storage: Storage = localStorage): void {
  try {
    if (has) {
      const first = storage.getItem(HAS_KEY) !== "1";
      storage.setItem(HAS_KEY, "1");
      if (first && typeof window !== "undefined") window.dispatchEvent(new Event(HANDLE_CHANGED));
    }
    else {
      storage.removeItem(HAS_KEY);
      storage.removeItem(TOUCHED_KEY);
      storage.removeItem(MY_NAME_KEY);
    }
  } catch {
    // storage blocked: the weekly touch just won't happen
  }
}

// The last name this wallet was seen to own, so the profile screen can open
// at once instead of waiting for a fresh mailbox proof, which queues behind
// everything the wallet worker does right after an unlock. Nothing in it is
// secret (a name resolves publicly to its address). It only changes when the
// user acts (the profile screen writes the server's answer back) or from
// another device / moderation, which the weekly touch below picks up.
//
// Keyed by the wallet's own Ark address, because the flag above is per
// browser: after a wallet reset a record for the old wallet must not show up.
export interface CachedName {
  name: string;
  address: string;
  lnAddress: boolean;
  photo?: string;
}

export function getCachedName(walletAddress: string, storage: Storage = localStorage): CachedName | null {
  try {
    const raw = storage.getItem(MY_NAME_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { wallet?: unknown; name?: unknown; address?: unknown; lnAddress?: unknown; photo?: unknown };
    if (v.wallet !== walletAddress || typeof v.name !== "string" || typeof v.address !== "string") return null;
    return {
      name: v.name,
      address: v.address,
      lnAddress: v.lnAddress === true,
      ...(isPhotoId(v.photo) ? { photo: v.photo } : {}),
    };
  } catch {
    return null;
  }
}

export function setCachedName(walletAddress: string, mine: CachedName | null, storage: Storage = localStorage): void {
  // Whoever finds the name first after a restore: without the flag nothing that runs for someone with a name would
  // start, and the others would see a remembered name and not look again.
  if (mine) setHasHandle(true, storage);
  try {
    if (mine) storage.setItem(MY_NAME_KEY, JSON.stringify({ wallet: walletAddress, ...mine }));
    else storage.removeItem(MY_NAME_KEY);
  } catch {
    // storage blocked: the profile screen just asks the server every time
  }
}

// The weekly touch has no wallet address at hand, so it only refreshes a
// record that is already there, under the wallet it was stored for.
function refreshCachedName(mine: CachedName, storage: Storage): void {
  try {
    const raw = storage.getItem(MY_NAME_KEY);
    if (!raw) return;
    const wallet = (JSON.parse(raw) as { wallet?: unknown }).wallet;
    if (typeof wallet === "string") setCachedName(wallet, mine, storage);
  } catch {
    // ignore, see setCachedName
  }
}

// Best effort by design: a failure (offline, server down) is retried at the
// next unlock, and nothing here may ever surface as an error.
export async function maybeTouchName(
  wallet: WalletClient,
  storage: Storage = localStorage,
  now: number = Date.now(),
): Promise<void> {
  try {
    if (!hasHandleFlag(storage)) return;
    const last = Number(storage.getItem(TOUCHED_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < NAME_TOUCH_INTERVAL_MS) return;
    const mine = await fetchMyName(wallet, { fresh: true });
    if (mine === null) {
      setHasHandle(false, storage);
      return;
    }
    refreshCachedName(mine, storage);
    storage.setItem(TOUCHED_KEY, String(now));
  } catch {
    // try again next time
  }
}
