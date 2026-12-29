import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  HANDLE_MAX_LENGTH,
  HANDLE_MIN_LENGTH,
  checkHandle,
  handleFromPath,
  handleFromProfileUrl,
  handleUrl,
  normalizeHandle,
  parseHandleDestination,
} from "../src/lib/names/handle";

describe("checkHandle", () => {
  it("accepts ordinary handles, with or without the @ and in any case", () => {
    for (const raw of ["pavel", "@pavel", "Pavel", "spooky_scary", "anonymous-pea", "a1b", "x_y-z"]) {
      const r = checkHandle(raw);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.handle).toBe(normalizeHandle(raw));
    }
  });

  it("rejects the wrong length", () => {
    expect(checkHandle("")).toEqual({ ok: false, problem: "empty" });
    expect(checkHandle("@")).toEqual({ ok: false, problem: "empty" });
    expect(checkHandle("ab")).toEqual({ ok: false, problem: "too-short" });
    expect(checkHandle("a".repeat(HANDLE_MAX_LENGTH + 1))).toEqual({ ok: false, problem: "too-long" });
    expect(checkHandle("a".repeat(HANDLE_MAX_LENGTH)).ok).toBe(true);
    expect(checkHandle("a".repeat(HANDLE_MIN_LENGTH)).ok).toBe(true);
  });

  it("rejects diacritics, look-alike letters, spaces and punctuation", () => {
    for (const raw of ["pavél", "pаvel", "pa vel", "pavel!", "pavel.x", "pa@vel", "😀😀😀", "pavel​"]) {
      expect(checkHandle(raw)).toEqual({ ok: false, problem: "chars" });
    }
  });

  it("rejects a leading or trailing separator", () => {
    for (const raw of ["-pavel", "pavel-", "_pavel", "pavel_"]) {
      expect(checkHandle(raw)).toEqual({ ok: false, problem: "edge" });
    }
  });

  it("reserves the names of the app's own features and partners", () => {
    for (const raw of ["donate", "gift", "shop", "store", "voucher", "bitrefill", "@Gift"]) {
      expect(checkHandle(raw)).toEqual({ ok: false, problem: "reserved" });
      expect(checkHandle(raw, { allowReserved: true }).ok).toBe(true);
    }
  });

  it("rejects reserved names", () => {
    for (const raw of ["admin", "@Admin", "spendrr", "bitcoin"]) {
      expect(checkHandle(raw)).toEqual({ ok: false, problem: "reserved" });
    }
  });

  it("never throws, and anything it accepts is normalized and within limits", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (raw) => {
        const r = checkHandle(raw);
        if (r.ok) {
          expect(r.handle).toBe(normalizeHandle(raw));
          expect(r.handle.length).toBeGreaterThanOrEqual(HANDLE_MIN_LENGTH);
          expect(r.handle.length).toBeLessThanOrEqual(HANDLE_MAX_LENGTH);
          expect(r.handle).toMatch(/^[a-z0-9][a-z0-9_-]*[a-z0-9]$/);
        }
      }),
    );
  });
});

describe("handleUrl", () => {
  it("builds a plain web link", () => {
    expect(handleUrl("https://spendrr.app", "pavel")).toBe("https://spendrr.app/@pavel");
  });
});

describe("parseHandleDestination", () => {
  it("reads both ways of writing a handle, case-insensitively", () => {
    expect(parseHandleDestination("@pavel")).toBe("pavel");
    expect(parseHandleDestination("  @Pavel  ")).toBe("pavel");
    expect(parseHandleDestination("pavel@spendrr.app")).toBe("pavel");
    expect(parseHandleDestination("Pavel@SPENDRR.APP")).toBe("pavel");
  });

  it("leaves everything else alone, so other destinations keep their own kind", () => {
    for (const raw of [
      "",
      "@",
      "pavel",
      "pavel@gmail.com",
      "pavel@spendrr.app.evil.com",
      "pavel@evilspendrr.app",
      "a@b@spendrr.app",
      "@pa vel",
      "bc1qexampleaddress",
      "lnbc1invoice",
      "ark1qexampleaddress",
    ]) {
      expect(parseHandleDestination(raw)).toBeNull();
    }
  });

  it("never throws", () => {
    fc.assert(fc.property(fc.string({ maxLength: 80 }), (raw) => void parseHandleDestination(raw)));
  });
});

describe("handleFromProfileUrl", () => {
  it("reads a profile link from the real domain or this app's own origin", () => {
    expect(handleFromProfileUrl("https://spendrr.app/@Pavel", "https://localhost:5173")).toBe("pavel");
    expect(handleFromProfileUrl("https://localhost:5173/@pavel", "https://localhost:5173")).toBe("pavel");
  });

  it("accepts a trailing slash and an encoded @", () => {
    expect(handleFromProfileUrl("https://spendrr.app/@pavel/", "https://localhost:5173")).toBe("pavel");
    expect(handleFromProfileUrl("https://spendrr.app/%40pavel", "https://localhost:5173")).toBe("pavel");
  });

  it("refuses other sites, extra path, query and fragment", () => {
    const own = "https://localhost:5173";
    for (const raw of [
      "https://evil.example/@pavel",
      "https://spendrr.app.evil.example/@pavel",
      "http://spendrr.app/@pavel",
      "https://spendrr.app/@pavel/extra",
      "https://spendrr.app/@pavel?x=1",
      "https://spendrr.app/@pavel#frag",
      "https://spendrr.app/pavel",
      "https://spendrr.app/@",
      "not a url",
    ]) {
      expect(handleFromProfileUrl(raw, own)).toBeNull();
    }
  });
});

describe("handleFromPath", () => {
  it("reads the name out of /@name, with or without a trailing slash", () => {
    expect(handleFromPath("/@pavel")).toBe("pavel");
    expect(handleFromPath("/@Pavel/")).toBe("pavel");
    expect(handleFromPath("/@anonymous-pea")).toBe("anonymous-pea");
  });

  it("reads the percent-encoded form Cloudflare redirects to", () => {
    expect(handleFromPath("/%40pavel")).toBe("pavel");
    expect(handleFromPath("/%40Pavel/")).toBe("pavel");
    expect(handleFromPath("/%40anonymous-pea")).toBe("anonymous-pea");
    expect(handleFromPath("/%40pavel%2f")).toBeNull();
  });

  it("does not claim any other path, so gift, request and app routes are untouched", () => {
    for (const p of ["/", "", "/r", "/g", "/@", "/@/", "/%40", "/@pavel/extra", "/pavel", "/@@pavel", "/x/@pavel", "/%40%40pavel"]) {
      expect(handleFromPath(p)).toBeNull();
    }
  });

  it("never throws on a malformed escape", () => {
    expect(handleFromPath("/@%E0%A4%A")).toBeNull();
    fc.assert(fc.property(fc.string({ maxLength: 60 }), (raw) => void handleFromPath("/@" + raw)));
  });
});
