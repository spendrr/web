import { describe, expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { childKey, deriveAuthRoot, linkingKey, masterKey, signLogin } from "../src/lib/auth/lnurlAuthKey";
import { parseLnurlAuth, parseLnurlAuthUrl, signedCallbackUrl } from "../src/lib/auth/lnurlAuthRequest";
import { encodeLnurl } from "../src/lib/send/lnurl";

const K1 = "e2af6254a8df433264fa23f67eb8188635d15ce883e8fc020989d5f82ae6f11e";
const LOGIN = `https://site.com/auth?tag=login&k1=${K1}&action=login`;

describe("BIP32 (test vector 1)", () => {
  const seed = hexToBytes("000102030405060708090a0b0c0d0e0f");
  it("master and m/0'/1", () => {
    const m = masterKey(seed);
    expect(Buffer.from(m.key).toString("hex")).toBe("e8f32e723decf4051aefac8e2c93c9c5b214313817cdb01a1494b917c8436b35");
    const k = childKey(childKey(m, 0x80000000), 1);
    expect(Buffer.from(k.key).toString("hex")).toBe("3c6cb8d0f6a264c91ea8b5030fadaa8e538b020f0a387421a12de9319dc93368");
  });
});

describe("parseLnurlAuth", () => {
  it("reads a bech32 login, any case, behind lightning:", () => {
    const enc = encodeLnurl(LOGIN);
    for (const s of [enc, enc.toLowerCase(), `lightning:${enc}`]) {
      expect(parseLnurlAuth(s)).toEqual({ url: LOGIN, domain: "site.com", k1: K1, action: "login" });
    }
  });
  it("reads keyauth://", () => {
    expect(parseLnurlAuth(`keyauth://site.com/auth?tag=login&k1=${K1}`)?.domain).toBe("site.com");
  });
  it("refuses pay links, http, bad k1, duplicates, presigned", () => {
    expect(parseLnurlAuth(encodeLnurl("https://site.com/lnurlp/x"))).toBeNull();
    expect(parseLnurlAuthUrl(`http://site.com/?tag=login&k1=${K1}`)).toBeNull();
    expect(parseLnurlAuthUrl("https://site.com/?tag=login&k1=abc")).toBeNull();
    expect(parseLnurlAuthUrl(`https://site.com/?tag=login&k1=${K1}&k1=${K1}`)).toBeNull();
    expect(parseLnurlAuthUrl(`https://site.com/?tag=login&tag=withdrawRequest&k1=${K1}`)).toBeNull();
    expect(parseLnurlAuthUrl(`https://site.com/?tag=login&k1=${K1}&sig=00`)).toBeNull();
    expect(parseLnurlAuthUrl(`https://u:p@site.com/?tag=login&k1=${K1}`)).toBeNull();
  });
  it("domain is the host name without port or trailing dot", () => {
    expect(parseLnurlAuthUrl(`https://A.Site.com:8443/?tag=login&k1=${K1}`)?.domain).toBe("a.site.com");
    const dotted = parseLnurlAuthUrl(`https://site.com./?tag=login&k1=${K1}`);
    expect(dotted?.domain).toBe("site.com");
    expect(dotted?.url).toBe(`https://site.com./?tag=login&k1=${K1}`);
  });
  it("unknown action is null", () => {
    expect(parseLnurlAuthUrl(`https://site.com/?tag=login&k1=${K1}&action=pay`)?.action).toBeNull();
  });
});

describe("linking key and signature", () => {
  const root = deriveAuthRoot(hexToBytes("000102030405060708090a0b0c0d0e0f"));
  // Expected value from an independent pure-Python BIP32 + LUD-05 implementation.
  it("matches LUD-05 m/138'/<hmac path> for site.com", () => {
    expect(Buffer.from(linkingKey(root, "site.com")).toString("hex")).toBe(
      "472d46801cf24027f1bc52cdcc606b53f3b519bd9d3df28e844e978e2f4b9d23",
    );
  });
  it("is per domain and stable", () => {
    const a = Buffer.from(linkingKey(root, "site.com")).toString("hex");
    expect(Buffer.from(linkingKey(root, "site.com")).toString("hex")).toBe(a);
    expect(Buffer.from(linkingKey(root, "other.com")).toString("hex")).not.toBe(a);
  });
  it("signs k1 as a DER low-S signature that verifies under the key", () => {
    const { sig, key } = signLogin(root, "site.com", K1);
    expect(key).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(sig.startsWith("30")).toBe(true);
    expect(secp256k1.verify(hexToBytes(sig), hexToBytes(K1), hexToBytes(key), { prehash: false, format: "der" })).toBe(true);
  });
  it("does not consume the root", () => {
    const before = Buffer.from(root.key).toString("hex");
    signLogin(root, "site.com", K1);
    expect(Buffer.from(root.key).toString("hex")).toBe(before);
  });
  it("appends sig and key to the callback", () => {
    const req = parseLnurlAuthUrl(LOGIN)!;
    const u = new URL(signedCallbackUrl(req, "aa", "bb"));
    expect(u.searchParams.get("k1")).toBe(K1);
    expect(u.searchParams.get("sig")).toBe("aa");
    expect(u.searchParams.get("key")).toBe("bb");
  });
});
