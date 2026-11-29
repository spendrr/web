// worker/lnPaid.ts: the node's poke is believed only when signed and fresh, and
// names nothing but payment hashes; a marker is written only for a real hash.
import { afterEach, describe, expect, it, vi } from "vitest";
import { LN_HOOK_MAX_HASHES, paidMarkerKey, publishPaidMarker, verifyLnHook } from "../worker/lnPaid";
import { hookSignature } from "../worker/pushRelay";
import {
  paidMarkerUrl,
  shouldAskVerify,
  tipPaidMarker,
  VERIFY_FALLBACK_MS,
  VERIFY_UNREADABLE_MS,
} from "../src/lib/names/tipInvoice";

const SECRET = "test-secret";
const NOW = 1_800_000_000;
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

async function signed(body: string, ts = String(NOW), secret = SECRET) {
  return { ts, sig: await hookSignature(secret, ts, body), body };
}

describe("verifyLnHook", () => {
  it("accepts a signed, fresh poke and dedupes its hashes", async () => {
    const p = await signed(JSON.stringify({ hashes: [H1, H2, H1] }));
    expect(await verifyLnHook(SECRET, p.ts, p.sig, p.body, NOW)).toEqual([H1, H2]);
  });

  it("refuses a wrong secret, a stale or future timestamp, a missing secret", async () => {
    const body = JSON.stringify({ hashes: [H1] });
    const wrong = await signed(body, String(NOW), "other");
    expect(await verifyLnHook(SECRET, wrong.ts, wrong.sig, body, NOW)).toBeNull();
    const old = await signed(body, String(NOW - 61));
    expect(await verifyLnHook(SECRET, old.ts, old.sig, body, NOW)).toBeNull();
    const ahead = await signed(body, String(NOW + 61));
    expect(await verifyLnHook(SECRET, ahead.ts, ahead.sig, body, NOW)).toBeNull();
    const ok = await signed(body);
    expect(await verifyLnHook(undefined, ok.ts, ok.sig, body, NOW)).toBeNull();
    expect(await verifyLnHook(SECRET, ok.ts, ok.sig, body + " ", NOW)).toBeNull();
  });

  it("refuses bodies that are not just a short list of hashes", async () => {
    for (const hashes of [
      [],
      ["A".repeat(64)],
      ["a".repeat(63)],
      [1],
      Array.from({ length: LN_HOOK_MAX_HASHES + 1 }, (_, i) => i.toString(16).padStart(64, "0")),
    ]) {
      const p = await signed(JSON.stringify({ hashes }));
      expect(await verifyLnHook(SECRET, p.ts, p.sig, p.body, NOW), JSON.stringify(hashes).slice(0, 40)).toBeNull();
    }
    const p = await signed("not json");
    expect(await verifyLnHook(SECRET, p.ts, p.sig, p.body, NOW)).toBeNull();
  });
});

describe("paid markers", () => {
  it("are keyed by a lowercase 64-hex hash only", () => {
    expect(paidMarkerKey(H1)).toBe(`paid/${H1}`);
    expect(paidMarkerKey("../x")).toBeNull();
    expect(paidMarkerKey(H1.toUpperCase())).toBeNull();
  });

  it("write a settled-only body, immutable, and never for a bad hash", async () => {
    const puts: [string, string, unknown][] = [];
    const bucket = { put: async (k: string, v: string, o: unknown) => void puts.push([k, v, o]) };
    await publishPaidMarker(bucket, H1);
    await publishPaidMarker(bucket, "nope");
    expect(puts).toHaveLength(1);
    expect(puts[0][0]).toBe(`paid/${H1}`);
    expect(JSON.parse(puts[0][1])).toEqual({ settled: true });
    expect(JSON.stringify(puts[0][2])).toContain("immutable");
  });

  it("a failed write does not throw", async () => {
    await expect(publishPaidMarker({ put: async () => Promise.reject(new Error("down")) }, H1)).resolves.toBeUndefined();
  });

  it("the tip page finds the marker from its own verify URL only", () => {
    expect(paidMarkerUrl(`https://spendrr.app/api/lnurlp/verify/${H1}`)).toBe(`https://data.spendrr.app/paid/${H1}`);
    expect(paidMarkerUrl(`https://spendrr.app/api/lnurlp/verify/${H1}x`)).toBeNull();
    expect(paidMarkerUrl("https://spendrr.app/api/other")).toBeNull();
  });
});

describe("tip page marker read", () => {
  const verify = `https://spendrr.app/api/lnurlp/verify/${H1}`;
  afterEach(() => vi.unstubAllGlobals());

  it("tells paid, a 404 and an unreadable marker apart", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    expect(await tipPaidMarker(verify)).toBe("paid");
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    expect(await tipPaidMarker(verify)).toBe("unpaid");
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    expect(await tipPaidMarker(verify)).toBe("unreadable");
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
    expect(await tipPaidMarker(verify)).toBe("unreadable");
    expect(await tipPaidMarker("https://spendrr.app/api/other")).toBe("unreadable");
  });

  it("asks verify once a minute while the marker reads, at the old pace while it cannot", () => {
    const t0 = 1_000_000;
    expect(shouldAskVerify("paid", t0 + 10 * VERIFY_FALLBACK_MS, t0)).toBe(false);
    expect(shouldAskVerify("unpaid", t0 + VERIFY_FALLBACK_MS - 1, t0)).toBe(false);
    expect(shouldAskVerify("unpaid", t0 + VERIFY_FALLBACK_MS, t0)).toBe(true);
    expect(shouldAskVerify("unreadable", t0 + VERIFY_UNREADABLE_MS - 1, t0)).toBe(false);
    expect(shouldAskVerify("unreadable", t0 + VERIFY_UNREADABLE_MS, t0)).toBe(true);
  });
});
