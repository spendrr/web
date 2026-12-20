import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { BECH32_CHARSET, convertBits } from "../src/lib/send/bitcoinAddress";
import { fetchLnurlInvoice, invoiceMatches, lnurlPayUrl, LnurlPayError } from "../src/lib/lnurl/pay";
import { encodeLnurl } from "../src/lib/send/lnurl";

const METADATA = '[["text/plain","pay jan"]]';
const chars = (values: number[]) => values.map((v) => BECH32_CHARSET[v]).join("");
// Only the parts the check reads: timestamp, one field, signature and checksum.
function invoice(hrp: string, hashOf?: string): string {
  const field = hashOf === undefined ? [] : convertBits(Array.from(sha256(new TextEncoder().encode(hashOf))), 8, 5, true)!;
  const tagged = hashOf === undefined ? "" : chars([BECH32_CHARSET.indexOf("h"), 1, 20, ...field]);
  return `${hrp}1${"q".repeat(7)}${tagged}${"q".repeat(110)}`;
}

describe("where to ask", () => {
  it("builds the well-known URL of a Lightning address and decodes an lnurl", () => {
    expect(lnurlPayUrl("Jan@Example.com")?.toString()).toBe("https://example.com/.well-known/lnurlp/jan");
    expect(lnurlPayUrl(encodeLnurl("https://example.com/pay?id=1"))?.toString()).toBe("https://example.com/pay?id=1");
  });

  it("refuses anything that is not a public https service", () => {
    for (const d of ["x@com", "x@example.com/evil", "x@example.com:8080", "x/../y@example.com", encodeLnurl("http://example.com/pay"), "nonsense"]) {
      expect(lnurlPayUrl(d), d).toBeNull();
    }
  });
});

describe("the invoice that came back", () => {
  it("must be for the amount asked, to the msat", () => {
    expect(invoiceMatches(invoice("lnbc10u"), 1_000_000n, METADATA)).toBe(true);
    expect(invoiceMatches(invoice("lnbc10u"), 999_999n, METADATA)).toBe(false);
    expect(invoiceMatches(invoice("lnbc"), 1_000_000n, METADATA)).toBe(false);
    expect(invoiceMatches(invoice("lnbc10000001p"), 1_000_000n, METADATA)).toBe(false);
  });

  it("must hash the metadata when it carries a description hash", () => {
    expect(invoiceMatches(invoice("lnbc10u", METADATA), 1_000_000n, METADATA)).toBe(true);
    expect(invoiceMatches(invoice("lnbc10u", "other"), 1_000_000n, METADATA)).toBe(false);
  });
});

describe("the two requests", () => {
  const payRequest = { tag: "payRequest", callback: "https://pay.example.net/cb?u=jan", metadata: METADATA, minSendable: 1000, maxSendable: 5_000_000 };
  const run = (second: unknown, sats = 1000, first: unknown = payRequest) => {
    const asked: string[] = [];
    const result = fetchLnurlInvoice("jan@example.com", sats, async (url) => {
      asked.push(url);
      return asked.length === 1 ? first : second;
    });
    return { asked, result };
  };
  const codeOf = async (result: Promise<string>) => result.then(() => "paid", (e: LnurlPayError) => e.failure.code);

  it("asks the callback for the amount and returns the invoice", async () => {
    const pr = invoice("lnbc10u");
    const { asked, result } = run({ pr });
    expect(await result).toBe(pr);
    expect(asked[1]).toBe("https://pay.example.net/cb?u=jan&amount=1000000");
  });

  it("stops before the callback outside the limits", async () => {
    const { asked, result } = run({}, 10_000);
    expect(await codeOf(result)).toBe("out-of-range");
    expect(asked).toHaveLength(1);
  });

  it("names a refusal, a wrong invoice and a malformed reply", async () => {
    expect(await codeOf(run({ status: "ERROR", reason: "no" }).result)).toBe("refused");
    expect(await codeOf(run({ pr: invoice("lnbc20u") }).result)).toBe("bad-invoice");
    expect(await codeOf(run({}, 1000, { ...payRequest, callback: "http://example.com/cb" }).result)).toBe("bad-response");
  });
});
