import { describe, expect, it } from "vitest";
import { forgetLockFace, readLockFace, rememberLockFace } from "../src/lib/ui/lockFace";

const PHOTO = "0123456789abcdef0123456789abcdef";

function store(init: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as Storage;
}

describe("the face on the unlock screen", () => {
  it("is the one the wallet showed last", () => {
    const s = store();
    rememberLockFace({ seed: "ark1a", photo: PHOTO }, s);
    expect(readLockFace(s)).toEqual({ seed: "ark1a", photo: PHOTO });
    rememberLockFace({ seed: "ark1a" }, s);
    expect(readLockFace(s)).toEqual({ seed: "ark1a" });
  });

  it("comes from the @name until then", () => {
    const s = store({ "btc-wallet-my-name": JSON.stringify({ wallet: "ark1w", name: "hal", address: "ark1n", lnAddress: true, photo: PHOTO }) });
    expect(readLockFace(s)).toEqual({ seed: "ark1n", photo: PHOTO });
  });

  it("is nobody when nothing usable is stored", () => {
    expect(readLockFace(store())).toBeNull();
    expect(readLockFace(store({ "btc-wallet-lock-face": "{broken" }))).toBeNull();
    expect(readLockFace(store({ "btc-wallet-lock-face": JSON.stringify({ seed: 5 }) }))).toBeNull();
    // Only a real photo id becomes part of a URL.
    expect(readLockFace(store({ "btc-wallet-lock-face": JSON.stringify({ seed: "ark1a", photo: "../x" }) }))).toEqual({ seed: "ark1a" });
  });

  it("goes with the wallet", () => {
    // The name's record too: the face is read from it when there is no other.
    const s = store({ "btc-wallet-my-name": JSON.stringify({ wallet: "ark1w", name: "hal", address: "ark1n", lnAddress: true }) });
    rememberLockFace({ seed: "ark1a" }, s);
    forgetLockFace(s);
    expect(readLockFace(s)).toBeNull();
  });
});
