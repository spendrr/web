// The payments flag on a push subscription record (worker/pushPayments.ts).
import { describe, expect, it } from "vitest";
import { paymentsFields, paymentsFlagFromBody, paymentsOn } from "../worker/pushPayments";

describe("payments flag", () => {
  it("only an explicit false turns payments off", () => {
    expect(paymentsFlagFromBody(false)).toBe(false);
    for (const v of [undefined, null, true, 0, "false", {}]) expect(paymentsFlagFromBody(v)).toBeUndefined();
  });

  it("a record without the flag (every one from before it) reads payments", () => {
    expect(paymentsOn({})).toBe(true);
    expect(paymentsOn(null)).toBe(true);
    expect(paymentsOn({ payments: false })).toBe(false);
  });

  it("new or unchanged on: nothing added", () => {
    expect(paymentsFields(null, undefined)).toEqual({});
    expect(paymentsFields({}, undefined)).toEqual({});
  });

  it("a spread-out first read stays one through any rewrite", () => {
    expect(paymentsFields({ backfilling: true }, undefined)).toEqual({ backfilling: true });
    expect(paymentsFields({ backfilling: true }, false)).toEqual({ payments: false, backfilling: true });
  });

  it("off stores the flag; back on drains the gap silently", () => {
    expect(paymentsFields({}, false)).toEqual({ payments: false });
    expect(paymentsFields({ payments: false }, false)).toEqual({ payments: false });
    expect(paymentsFields({ payments: false }, undefined)).toEqual({ backfilling: true });
  });
});
