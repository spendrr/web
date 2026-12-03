import { describe, expect, it } from "vitest";
import { offerLabel } from "../src/lib/send/offerLabel";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

// Builds "lno1…" from TLV records the way BOLT 12 encodes them (bech32, no checksum).
function offer(records: [number, Uint8Array][]): string {
  const bytes: number[] = [];
  for (const [type, value] of records) bytes.push(type, value.length, ...value);
  let acc = 0;
  let bits = 0;
  let out = "lno1";
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CHARSET[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += CHARSET[(acc << (5 - bits)) & 31];
  return out;
}
const text = (s: string) => new TextEncoder().encode(s);

describe("BOLT12 offer label", () => {
  it("prefers the issuer, else the description", () => {
    expect(offerLabel(offer([[10, text("Coffee")], [18, text("Kavárna U Jelena")]]))).toBe("Kavárna U Jelena");
    expect(offerLabel(offer([[8, Uint8Array.of(0x10)], [10, text("Coffee")]]))).toBe("Coffee");
    expect(offerLabel(offer([[8, Uint8Array.of(0x10)]]))).toBeNull();
  });

  it("reads offers split with + and in upper case", () => {
    const o = offer([[18, text("Shop")]]);
    expect(offerLabel(`${o.slice(0, 10)}+ \n${o.slice(10)}`.toUpperCase())).toBe("Shop");
  });

  it("drops control and bidi characters and caps the length", () => {
    expect(offerLabel(offer([[18, text("Ev‮il\u0007  shop")]]))).toBe("Evil shop");
    const long = offerLabel(offer([[10, text("x".repeat(80))]]));
    expect(long?.length).toBe(48);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("reads a real Phoenix offer: an empty description and blinded paths, so no label", () => {
    // Phoenix (2026-12): offer_description of length 0 and offer_paths only.
    const phoenix =
      "lno1pgqppmsrse80qf0aara4slvcjxrvu6j2rp5ftmjy4yntlsmsutpkvkt6878sx7ql7rngvvf9sm85utgahfzda8lgw6nks4c7ff8sldvjdv2m608vqgp3fcqd9cpp6044d22pujcdl2dzxrseyadkzjlu7vkkduq6q5w8mvcqxwgytywnk4d4kg6n8d9rgypve2ux9v5da22j8m49yqvylewkvegc285z67wrq4w2grea3mee0szlxgq5zy9s97enq9e7len46qqwpa8wudz9hvkz0xj7gnz6f698akhjekpaqhzqqqedhjyws72zaryu8mkdhujjzzkvqzwpsm26vsjpe8c0vw8y6q9f9ajpehkdzsd2mre8pkcxztk29uat2zls";
    expect(offerLabel(phoenix)).toBeNull();
  });

  it("gives null for anything malformed", () => {
    expect(offerLabel("lno1")).toBeNull();
    expect(offerLabel("lnbc1abc")).toBeNull();
    expect(offerLabel("lno1bbbb")).toBeNull();
    expect(offerLabel(offer([[18, Uint8Array.of(0xff, 0xfe)]]))).toBeNull();
    // A length running past the end.
    expect(offerLabel(offer([[18, text("abc")]]).slice(0, 10))).toBeNull();
  });
});
