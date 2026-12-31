import { describe, expect, it } from "vitest";
import { KNOWN_RECORD_KINDS, SEALED_STORES, deriveRecordSealKey, describeRecord, recordIsValid, recordMac, recordRef } from "../src/lib/wallet/recordSeal";

const SEED = Uint8Array.from({ length: 64 }, (_, i) => i);
const KEY = deriveRecordSealKey(SEED);
const DB = "btc-wallet-mainnet";
const STORE = "bark.v1.14";
const PRIMARY_KEY = "6c6e5f70";
const rec = () => ({ partition: 14, pk: [108, 110, 95, 112], sort_key: "a", data: [1, 2, 3] });

describe("recordSeal", () => {
  it("derives a stable 32-byte key, different per seed", () => {
    expect(KEY).toHaveLength(32);
    expect(deriveRecordSealKey(SEED)).toEqual(KEY);
    expect(deriveRecordSealKey(Uint8Array.from({ length: 64 }, (_, i) => i + 1))).not.toEqual(KEY);
  });

  it("pins the derivation so a changed info string fails loudly", () => {
    // New derivation = new versioned info string plus a migration; never edit this value to make a test pass.
    expect(Buffer.from(KEY).toString("hex")).toBe("2be2ba6ea65486b00f623ced6e4881c71ed6927b8339d90758caf7757f9234e6");
  });

  it("accepts a record it signed and rejects a missing or wrong mac", () => {
    const r = rec();
    const signed = { ...r, mac: recordMac(KEY, DB, STORE, r) };
    expect(recordIsValid(KEY, DB, STORE, signed, PRIMARY_KEY)).toBe(true);
    expect(recordIsValid(KEY, DB, STORE, r, PRIMARY_KEY)).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, { ...signed, mac: "00".repeat(32) }, PRIMARY_KEY)).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, { ...signed, mac: 7 }, PRIMARY_KEY)).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, null, PRIMARY_KEY)).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, [signed], PRIMARY_KEY)).toBe(false);
  });

  it("rejects a valid value copied under another primary key", () => {
    const r = rec();
    const signed = { ...r, mac: recordMac(KEY, DB, STORE, r) };
    expect(recordIsValid(KEY, DB, STORE, signed, "attacker-chosen-key")).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, signed, undefined)).toBe(false);
    expect(recordIsValid(KEY, DB, STORE, signed, PRIMARY_KEY.toUpperCase())).toBe(false);
  });

  it("fails closed instead of throwing on structured-clone values JSON cannot canonicalize", () => {
    const signed = { ...rec(), mac: recordMac(KEY, DB, STORE, rec()) };
    const nestedBigint = { ...signed, extra: { value: 1n } };
    expect(() => recordIsValid(KEY, DB, STORE, nestedBigint, PRIMARY_KEY)).not.toThrow();
    expect(recordIsValid(KEY, DB, STORE, nestedBigint, PRIMARY_KEY)).toBe(false);

    const cyclic = { ...signed, extra: {} as Record<string, unknown> };
    cyclic.extra.self = cyclic.extra;
    expect(() => recordIsValid(KEY, DB, STORE, cyclic, PRIMARY_KEY)).not.toThrow();
    expect(recordIsValid(KEY, DB, STORE, cyclic, PRIMARY_KEY)).toBe(false);
  });

  it("binds the mac to every field, the store and the database", () => {
    const r = rec();
    const mac = recordMac(KEY, DB, "bark.v1.14", r);
    expect(recordMac(KEY, DB, "bark.v1.5", r)).not.toBe(mac);
    expect(recordMac(KEY, "other-db", "bark.v1.14", r)).not.toBe(mac);
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, data: [1, 2, 4] })).not.toBe(mac);
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, pk: [108] })).not.toBe(mac);
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, extra: 1 })).not.toBe(mac);
    const other = deriveRecordSealKey(Uint8Array.from({ length: 64 }, (_, i) => i + 1));
    expect(recordMac(other, DB, "bark.v1.14", r)).not.toBe(mac);
  });

  it("does not depend on field order, the mac field, or array vs typed array bytes", () => {
    const r = rec();
    const mac = recordMac(KEY, DB, "bark.v1.14", r);
    expect(recordMac(KEY, DB, "bark.v1.14", { data: [1, 2, 3], sort_key: "a", pk: [108, 110, 95, 112], partition: 14 })).toBe(mac);
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, mac: "anything" })).toBe(mac);
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, data: Uint8Array.from([1, 2, 3]), pk: Uint8Array.from(r.pk) })).toBe(mac);
  });

  it("keeps field boundaries: a value cannot shift into the next field", () => {
    const a = { partition: 14, pk: [1], ab: "x", c: "y" };
    const b = { partition: 14, pk: [1], a: "bx", c: "y" };
    const c = { partition: 14, pk: [1], a: "b", xc: "y" };
    expect(new Set([recordMac(KEY, DB, STORE, a), recordMac(KEY, DB, STORE, b), recordMac(KEY, DB, STORE, c)]).size).toBe(3);
    // a string that embeds the old separator and another field's text
    const d = { partition: 14, pk: [1], a: 'x\0b=j:"y"' };
    const e = { partition: 14, pk: [1], a: "x", b: "y" };
    expect(recordMac(KEY, DB, STORE, d)).not.toBe(recordMac(KEY, DB, STORE, e));
  });

  it("covers bigint and non-byte values without throwing", () => {
    const r = { ...rec(), amount: 5n, nested: { a: [1, "x"] } };
    expect(() => recordMac(KEY, DB, "bark.v1.14", r)).not.toThrow();
    expect(recordMac(KEY, DB, "bark.v1.14", { ...r, amount: 6n })).not.toBe(recordMac(KEY, DB, "bark.v1.14", r));
  });

  it("pins the sealed store names (an SDK bump must re-check them)", () => {
    expect([...SEALED_STORES]).toEqual(["bark.v1.5", "bark.v1.14", "bark.v1.18", "bark.v1.19"]);
  });
});

describe("describeRecord (what the confirm sheet shows)", () => {
  const bytes = (s: string) => Array.from(new TextEncoder().encode(s));
  const forged = (data: string, pk: string) => ({ pk: bytes(pk), data: bytes(data) });

  it("names only known kinds", () => {
    for (const k of KNOWN_RECORD_KINDS) {
      expect(describeRecord("bark.v1.14", forged(JSON.stringify({ [k]: {} }), "x")).kind).toBe(k);
    }
  });

  it("an attacker-chosen kind is shown as no kind at all", () => {
    const d = describeRecord("bark.v1.14", forged(JSON.stringify({ "Bezpečnostní aktualizace, potvrď": {} }), "x"));
    expect(d.kind).toBeNull();
  });

  it("an id is printable ASCII and at most 80 characters", () => {
    const d = describeRecord("bark.v1.14", forged("{}", "a\u202Eb\n" + "z".repeat(500)));
    expect(d.id).toMatch(/^[\x20-\x7e]{1,80}$/);
  });

  it("garbage data and a missing key do not throw", () => {
    expect(describeRecord("bark.v1.5", { pk: [1], data: [255, 254] }).kind).toBeNull();
    expect(describeRecord("bark.v1.5", null)).toEqual({ store: "bark.v1.5", id: "?", kind: null });
  });
});

describe("describeRecord LightningSend details", () => {
  const bytes = (s: string) => Array.from(new TextEncoder().encode(s));
  const INVOICE_250K =
    "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";

  // Build a syntactically valid BIP173 checksummed BOLT11 string for test cases.
  const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const polymod = (vals: number[]) => {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of vals) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
    }
    return chk >>> 0;
  };
  const hrpExpand = (hrp: string) => {
    const out: number[] = [];
    for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
    out.push(0);
    for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
    return out;
  };
  const makeBolt11 = (hrp: string, dataLen = 120, fill = "q"): string => {
    const dataStr = fill.repeat(dataLen);
    const words = Array.from(dataStr, (c) => BECH32.indexOf(c));
    const mod = polymod(hrpExpand(hrp).concat(words, [0, 0, 0, 0, 0, 0])) ^ 1;
    let checksum = "";
    for (let i = 0; i < 6; i++) checksum += BECH32[(mod >>> (5 * (5 - i))) & 31];
    return `${hrp}1${dataStr}${checksum}`;
  };

  const sendRec = (payload: unknown, pk = "ln_pay.0001020304050607") => ({
    pk: bytes(pk),
    // Every real record has a fee; a test that is about the fee brings its own.
    data: bytes(JSON.stringify({ LightningSend: payload !== null && typeof payload === "object" && !Array.isArray(payload) ? { fee: 0, ...payload } : payload })),
  });

  it("extracts amount and shortened invoice when invoice, method and payment_amount agree", () => {
    const d = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: INVOICE_250K,
        original_payment_method: { type: "invoice", value: INVOICE_250K },
        payment_amount: 250000,
      }),
    );
    expect(d.kind).toBe("LightningSend");
    expect(d.amountSats).toBe(250000);
    expect(d.invoicePreview).toBe("lnbc2500u1pv\u2026fna3rh");
    expect(d.invoicePreview).toMatch(/^[a-z0-9]+\u2026[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/);

    // BIP173 all-uppercase invoice normalizes to lowercase and still matches.
    const upper = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: INVOICE_250K.toUpperCase(),
        original_payment_method: { type: "invoice", value: INVOICE_250K.toUpperCase() },
        payment_amount: 250000,
      }),
    );
    expect(upper.amountSats).toBe(250000);
    expect(upper.invoicePreview).toBe("lnbc2500u1pv\u2026fna3rh");

    // Sub-sat msat invoice rounds up to whole sats like bark and decodeBolt11Amount.
    const subSat = makeBolt11("lnbc15n");
    const dSub = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: subSat,
        original_payment_method: { type: "invoice", value: subSat },
        payment_amount: 2,
      }),
    );
    expect(dSub.amountSats).toBe(2);
    expect(dSub.invoicePreview).toBe(`${subSat.slice(0, 12)}\u2026${subSat.slice(-6)}`);
  });

  it("shows the fee with the amount, and no amount at all without a readable fee", () => {
    const rec = (fee: unknown) =>
      describeRecord(
        "bark.v1.14",
        sendRec({ invoice: INVOICE_250K, original_payment_method: { type: "invoice", value: INVOICE_250K }, payment_amount: 250000, fee }),
      );
    expect(rec(0)).toMatchObject({ amountSats: 250000, feeSats: 0 });
    // A forged record: a harmless amount with a fee that takes everything.
    expect(rec(90_000_000)).toMatchObject({ amountSats: 250000, feeSats: 90_000_000 });
    for (const bad of [undefined, null, -1, 1.5, "10", 2 ** 60]) {
      const d = rec(bad);
      expect(d.amountSats, String(bad)).toBeUndefined();
      expect(d.feeSats, String(bad)).toBeUndefined();
      expect(d.invoicePreview).toBe("lnbc2500u1pv\u2026fna3rh");
    }
  });

  it("hides amount and invoice when invoice and original_payment_method disagree", () => {
    const other = makeBolt11("lnbc2500u", 120, "p");
    const d = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: INVOICE_250K,
        original_payment_method: { type: "invoice", value: other },
        payment_amount: 250000,
      }),
    );
    expect(d.kind).toBe("LightningSend");
    expect(d.amountSats).toBeUndefined();
    expect(d.invoicePreview).toBeUndefined();
  });

  it("hides amount when payment_amount disagrees with the invoice or is invalid", () => {
    for (const badAmount of [249999, 250001, 0, -250000, 250000.5, "250000", null, undefined]) {
      const d = describeRecord(
        "bark.v1.14",
        sendRec({
          invoice: INVOICE_250K,
          original_payment_method: { type: "invoice", value: INVOICE_250K },
          payment_amount: badAmount,
        }),
      );
      expect(d.kind).toBe("LightningSend");
      expect(d.amountSats).toBeUndefined();
      expect(d.invoicePreview).toBe("lnbc2500u1pv\u2026fna3rh");
    }
  });

  it("uses payment_amount for an amountless BOLT11 invoice when method matches", () => {
    const amountless = makeBolt11("lnbc");
    const ok = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: amountless,
        original_payment_method: { type: "invoice", value: amountless },
        payment_amount: 12345,
      }),
    );
    expect(ok.amountSats).toBe(12345);
    expect(ok.invoicePreview).toBe(`${amountless.slice(0, 12)}\u2026${amountless.slice(-6)}`);

    // Without a valid payment_amount or without a matching invoice method, amount stays unknown.
    const noAmt = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: amountless,
        original_payment_method: { type: "invoice", value: amountless },
      }),
    );
    expect(noAmt.amountSats).toBeUndefined();
    expect(noAmt.invoicePreview).toBeDefined();

    const wrongMethod = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: amountless,
        original_payment_method: { type: "lightning-address", value: "alice@example.com" },
        payment_amount: 12345,
      }),
    );
    expect(wrongMethod.amountSats).toBeUndefined();
    expect(JSON.stringify(wrongMethod)).not.toContain("alice@example.com");
  });

  it("survives malformed JSON, non-object payloads and hostile getters without throwing", () => {
    expect(describeRecord("bark.v1.14", { pk: bytes("ln_pay.1"), data: bytes('{"LightningSend":{') })).toEqual({
      store: "bark.v1.14",
      id: "ln_pay.1",
      kind: null,
    });
    expect(describeRecord("bark.v1.14", { pk: bytes("ln_pay.1"), data: [0xff, 0xfe] })).toEqual({
      store: "bark.v1.14",
      id: "ln_pay.1",
      kind: null,
    });
    expect(describeRecord("bark.v1.14", sendRec(null))).toEqual({
      store: "bark.v1.14",
      id: "ln_pay.0001020304050607",
      kind: "LightningSend",
    });
    expect(describeRecord("bark.v1.14", { pk: bytes("ln_pay.1"), data: bytes(JSON.stringify({ LightningSend: {}, extra: 1 })) })).toEqual({
      store: "bark.v1.14",
      id: "ln_pay.1",
      kind: "LightningSend",
    });
    const hostile = Object.defineProperty({}, "data", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => describeRecord("bark.v1.14", hostile)).not.toThrow();
    expect(describeRecord("bark.v1.14", hostile)).toEqual({ store: "bark.v1.14", id: "?", kind: null });
  });

  it("rejects huge amounts, oversized invoices and oversized record payloads", () => {
    const amountless = makeBolt11("lnbc");
    for (const huge of [2_100_000_000_000_001, Number.MAX_SAFE_INTEGER + 100, 1e30]) {
      const d = describeRecord(
        "bark.v1.14",
        sendRec({
          invoice: amountless,
          original_payment_method: { type: "invoice", value: amountless },
          payment_amount: huge,
        }),
      );
      expect(d.amountSats).toBeUndefined();
    }

    const hugeInvoice = makeBolt11("lnbc10u", 4200);
    expect(hugeInvoice.length).toBeGreaterThan(4096);
    const dHugeInv = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: hugeInvoice,
        original_payment_method: { type: "invoice", value: hugeInvoice },
        payment_amount: 1000,
      }),
    );
    expect(dHugeInv.amountSats).toBeUndefined();
    expect(dHugeInv.invoicePreview).toBeUndefined();

    const hugeHrp = makeBolt11("lnbc999999999999999999999");
    const dHugeHrp = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: hugeHrp,
        original_payment_method: { type: "invoice", value: hugeHrp },
        payment_amount: 1,
      }),
    );
    expect(dHugeHrp.amountSats).toBeUndefined();
    expect(dHugeHrp.invoicePreview).toBeUndefined();

    // Oversized data buffer (> 256 KiB) is skipped safely.
    const hugeData = new Uint8Array(300 * 1024);
    hugeData.fill(0x20);
    const dHugeData = describeRecord("bark.v1.14", { pk: bytes("ln_pay.big"), data: hugeData });
    expect(dHugeData).toEqual({ store: "bark.v1.14", id: "ln_pay.big", kind: null });
  });

  it("never exposes free text and rejects non-bech32, mixed-case, prefixed or bad-checksum invoices", () => {
    const withFreeText = describeRecord(
      "bark.v1.14",
      sendRec({
        invoice: INVOICE_250K,
        original_payment_method: { type: "lightning-address", value: "Urgent security update!" },
        payment_amount: 250000,
        description: "Click confirm to claim bonus",
        memo: "Attacker text",
      }),
    );
    const serialized = JSON.stringify(withFreeText);
    expect(serialized).not.toContain("Urgent");
    expect(serialized).not.toContain("bonus");
    expect(serialized).not.toContain("Attacker");
    expect(withFreeText.amountSats).toBeUndefined();

    const badChecksum = INVOICE_250K.slice(0, -1) + (INVOICE_250K.endsWith("q") ? "p" : "q");
    const mixedCase = "LnBc" + INVOICE_250K.slice(4);
    const leadingZero = makeBolt11("lnbc02500u");
    const badPico = makeBolt11("lnbc15p");
    const badInvoices = [
      "lnbc10u1<script>alert(1)</script>" + "q".repeat(120),
      `lightning:${INVOICE_250K}`,
      ` ${INVOICE_250K}`,
      `lnbc2500u1\u202e${"q".repeat(120)}`,
      badChecksum,
      mixedCase,
      leadingZero,
      badPico,
      "lnbc10u1short",
    ];
    for (const inv of badInvoices) {
      const d = describeRecord(
        "bark.v1.14",
        sendRec({
          invoice: inv,
          original_payment_method: { type: "invoice", value: inv },
          payment_amount: 250000,
        }),
      );
      expect(d.amountSats).toBeUndefined();
      expect(d.invoicePreview).toBeUndefined();
    }
  });

  it("leaves LightningReceive, rounds and other stores unchanged", () => {
    const payload = {
      invoice: INVOICE_250K,
      original_payment_method: { type: "invoice", value: INVOICE_250K },
      payment_amount: 250000,
    };
    const recv = describeRecord("bark.v1.14", {
      pk: bytes("ln_recv.abc"),
      data: bytes(JSON.stringify({ LightningReceive: payload })),
    });
    expect(recv).toEqual({ store: "bark.v1.14", id: "ln_recv.abc", kind: "LightningReceive" });

    for (const store of ["bark.v1.5", "bark.v1.18", "bark.v1.19"]) {
      const other = describeRecord(store, sendRec(payload, "other.1"));
      expect(other).toEqual({ store, id: "other.1", kind: "LightningSend" });
    }
  });

  it("changing invoice, payment_amount or method changes recordRef", () => {
    const basePayload = {
      invoice: INVOICE_250K,
      original_payment_method: { type: "invoice", value: INVOICE_250K },
      payment_amount: 250000,
    };
    const base = sendRec(basePayload);
    const refBase = recordRef(DB, "bark.v1.14", "k", base);
    expect(recordRef(DB, "bark.v1.14", "k", sendRec({ ...basePayload, payment_amount: 500000 }))).not.toBe(refBase);
    const other = makeBolt11("lnbc2500u", 120, "p");
    expect(recordRef(DB, "bark.v1.14", "k", sendRec({ ...basePayload, invoice: other }))).not.toBe(refBase);
    expect(
      recordRef(DB, "bark.v1.14", "k", sendRec({ ...basePayload, original_payment_method: { type: "invoice", value: other } })),
    ).not.toBe(refBase);
  });
});

describe("recordRef (what a confirmation is bound to)", () => {
  const bytes = (s: string) => Array.from(new TextEncoder().encode(s));
  const forged = (data: string, pk: string) => ({ pk: bytes(pk), data: bytes(data) });
  const rec = (pk: number[], extra: Record<string, unknown> = {}) => ({ pk, data: [1, 2, 3], ...extra });

  it("tells apart records the sheet shows with the same id", () => {
    const prefix = "a".repeat(100);
    const a = forged("{}", prefix + "1");
    const b = forged("{}", prefix + "2");
    expect(describeRecord("bark.v1.14", a).id).toBe(describeRecord("bark.v1.14", b).id);
    expect(recordRef("db", "bark.v1.14", "k1", a)).not.toBe(recordRef("db", "bark.v1.14", "k2", b));
  });

  it("changes with the contents, the key and the store", () => {
    const base = recordRef("db", "bark.v1.14", "k", rec([1]));
    expect(recordRef("db", "bark.v1.14", "k", { ...rec([1]), data: [9] })).not.toBe(base);
    expect(recordRef("db", "bark.v1.14", "other", rec([1]))).not.toBe(base);
    expect(recordRef("db", "bark.v1.5", "k", rec([1]))).not.toBe(base);
    expect(recordRef("db", "bark.v1.14", "k", rec([1]))).toBe(base);
  });

  it("keeps the type of the primary key", () => {
    const r = rec([1]);
    expect(recordRef("db", "bark.v1.14", "01", r)).not.toBe(recordRef("db", "bark.v1.14", ["01"], r));
    expect(recordRef("db", "bark.v1.14", 1, r)).not.toBe(recordRef("db", "bark.v1.14", "1", r));
    expect(recordRef("db", "bark.v1.14", ["01"], r)).toBe(recordRef("db", "bark.v1.14", ["01"], r));
  });

  it("ignores an attached mac and survives a value that cannot be serialized", () => {
    expect(recordRef("db", "bark.v1.14", "k", { ...rec([1]), mac: "x" })).toBe(recordRef("db", "bark.v1.14", "k", rec([1])));
    expect(() => recordRef("db", "bark.v1.14", "k", rec([1], { extra: { value: 1n } }))).not.toThrow();
  });
});
