// The user's own avatar for the unlock screen (UnlockScreen.tsx), where no wallet is open to be asked who it is. The
// dashboard writes down what its header shows; it stays on this device and goes with the wallet (resetLocalState.ts).
import { MY_NAME_KEY } from "../names/nameTouch";
import { isPhotoId } from "../names/photo";

const FACE_KEY = "btc-wallet-lock-face";

export interface LockFace {
  // The address the avatar is drawn from.
  seed: string;
  photo?: string;
}

function parse(raw: string | null, seedKey: "seed" | "address"): LockFace | null {
  const v = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
  const seed = v?.[seedKey];
  if (typeof seed !== "string" || seed === "") return null;
  return { seed, ...(isPhotoId(v?.photo) ? { photo: v.photo } : {}) };
}

// null: nobody known yet (the first unlock with this version, a wallet without a @name).
export function readLockFace(storage: Storage = localStorage): LockFace | null {
  try {
    return parse(storage.getItem(FACE_KEY), "seed") ?? parse(storage.getItem(MY_NAME_KEY), "address");
  } catch {
    return null;
  }
}

export function rememberLockFace(face: LockFace, storage: Storage = localStorage): void {
  try {
    const next = JSON.stringify({ seed: face.seed, ...(face.photo ? { photo: face.photo } : {}) });
    if (storage.getItem(FACE_KEY) !== next) storage.setItem(FACE_KEY, next);
  } catch {
    // storage blocked: the unlock screen shows the app's mark
  }
}

// Both places it is read from: the next wallet on this device must not greet with the last one's face.
export function forgetLockFace(storage: Storage = localStorage): void {
  storage.removeItem(FACE_KEY);
  storage.removeItem(MY_NAME_KEY);
}
