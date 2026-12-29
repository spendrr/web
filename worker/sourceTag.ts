// The name a network goes by in the daily per-source counters (allowNewUnderCaps, the name claim budget). It is keyed,
// so it does not lead back to an address, and the key is another one every UTC day: inside a day the same network gets
// the same tag, which is all a counter needs, and two days cannot be joined.
//
// Derived from CHAT_PUSH_SEAL_KEY under its own info string, so there is no secret of its own to set up. Changing that
// secret, or INFO, starts the counters of the current day again and does nothing else.
const INFO = "spendrr-source-day-v1";

// Without the secret (local development): a random one per isolate, never a guessable tag. The counters then hold
// within an isolate, and the caps over all sources hold as always.
let fallback: Uint8Array<ArrayBuffer> | null = null;

function rootKey(secret: string | undefined): Uint8Array<ArrayBuffer> {
  if (secret && /^[0-9a-f]{64}$/.test(secret)) return Uint8Array.from(secret.match(/../g)!, (h) => parseInt(h, 16));
  if (!fallback) {
    fallback = crypto.getRandomValues(new Uint8Array(32));
    console.error("CHAT_PUSH_SEAL_KEY missing or malformed: per-source daily counters hold per isolate only");
  }
  return fallback;
}

let cached: { secret: string | undefined; day: string; key: Promise<CryptoKey> } | null = null;

async function deriveDayKey(secret: string | undefined, day: string): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey("raw", rootKey(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(`${INFO}:${day}`) },
    root,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

// `source` is a network as guardPrefix gives it, `day` the UTC day of the counter it goes into. 64 hex characters.
export async function dailySourceTag(secret: string | undefined, source: string, day: string): Promise<string> {
  if (cached?.secret !== secret || cached?.day !== day) {
    const fresh = { secret, day, key: deriveDayKey(secret, day) };
    cached = fresh;
    // A failure is not kept for the rest of the day; the caller still gets it below.
    fresh.key.catch(() => {
      if (cached === fresh) cached = null;
    });
  }
  const mac = await crypto.subtle.sign("HMAC", await cached.key, new TextEncoder().encode(source));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
