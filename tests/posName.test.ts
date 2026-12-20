import { describe, expect, it } from "vitest";
import { parsePosName } from "../src/lib/pos/posName";

describe("parsePosName", () => {
  it("takes a name, with or without this wallet's domain", () => {
    for (const raw of ["anna", "@anna", " Anna@Spendrr.app "]) expect(parsePosName(raw)).toEqual({ ok: true, name: "anna" });
  });

  it("refuses an address of any other domain instead of keeping its name", () => {
    for (const raw of ["anna@blink.sv", "anna@spendrr.app.evil.com", "anna@", "anna@x@spendrr.app"]) {
      expect(parsePosName(raw), raw).toEqual({ ok: false, problem: "foreign" });
    }
  });

  it("says nothing was typed", () => {
    for (const raw of ["", "  ", "@"]) expect(parsePosName(raw)).toEqual({ ok: false, problem: "empty" });
  });
});
