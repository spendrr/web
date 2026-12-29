// The UI language decides how amounts are written, and Czech text must not leak into the English
// experience through places the i18n coverage test does not scan.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { formatFiat, formatFiatParts } from "../src/lib/price";
import { getLang, setLang } from "../src/lib/i18n";
import { describeError } from "../src/lib/appErrors";
import { __I18N_DICT } from "../src/lib/i18n";
import { profileMeta } from "../worker/profileMeta";

const flat = (s: string) => s.replace(/[\s\u00a0\u202f]/g, " ");
const start = getLang();
afterEach(() => setLang(start));

describe("fiat amounts follow the UI language", () => {
  it("writes English amounts the English way", () => {
    setLang("en");
    expect(formatFiat(1234.56, "usd")).toBe("$1,234.56");
    expect(formatFiat(1234.56, "eur")).toBe("€1,234.56");
    expect(formatFiatParts(5, "usd").symbolFirst).toBe(true);
  });

  it("keeps the Czech way in Czech", () => {
    setLang("cs");
    expect(flat(formatFiat(1234.56, "eur"))).toBe("1 234,56 €");
    expect(flat(formatFiat(1234.56, "usd"))).toBe("1 234,56 $");
    expect(formatFiatParts(5, "eur").symbolFirst).toBe(false);
  });

  it("follows a language switch without a reload", () => {
    setLang("cs");
    const cs = formatFiat(1000, "usd");
    setLang("en");
    expect(formatFiat(1000, "usd")).not.toBe(cs);
  });
});

describe("a technical hint after an app message", () => {
  const t = (cs: string) => __I18N_DICT[cs] ?? cs;
  it("translates the sentence and keeps the hint", () => {
    const e = new Error("Ověření bylo zrušeno nebo vypršelo. Zkus to prosím znovu. [NotAllowedError, enabled=true]");
    expect(describeError(e, t, "en")).toEqual({
      text: "Verification was canceled or timed out. Please try again. [NotAllowedError, enabled=true]",
      raw: null,
    });
  });
  it("translates the unsupported-PRF sentence", () => {
    const e = new Error(
      "Tenhle prohlížeč na tomhle zařízení odemykání otiskem nepodporuje (chybí podpora PRF). Zkus jiný prohlížeč, třeba Safari, nebo zůstaň u hesla. [Error, enabled=false]",
    );
    expect(describeError(e, t, "en").text).toMatch(/^This browser does not support fingerprint unlock .* \[Error, enabled=false\]$/);
  });
});

describe("what the Worker and the static files say", () => {
  const CZECH = /[áčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/;
  it("shares a profile in English", () => {
    for (const lnAddress of [false, true]) {
      const m = profileMeta("pavel", "https://spendrr.app", { address: null, lnAddress });
      expect(m.title).not.toMatch(CZECH);
      expect(m.description).not.toMatch(CZECH);
    }
  });
  it("describes the installed app in English", () => {
    for (const f of ["public/manifest.json", "public/manifest-dark.json"]) {
      expect(JSON.parse(readFileSync(f, "utf8")).description).not.toMatch(CZECH);
    }
  });
  it("sends no Czech LNURL error", () => {
    const src = readFileSync("worker/index.ts", "utf8");
    for (const m of src.matchAll(/lnurlErrorResponse\(([^;]*)\)/g)) expect(m[1]).not.toMatch(CZECH);
  });
  it("starts the static pages in English, as their titles are", () => {
    for (const f of ["index.html", "tip.html"]) expect(readFileSync(f, "utf8")).toMatch(/<html lang="en">/);
  });
});

// A hard-coded cs-CZ is right where a typed amount is parsed back (space grouping, decimal comma), for text
// other clients read, and for the Czech fallback of a push. Anywhere else it is a leak into the English UI.
describe("hard-coded cs-CZ", () => {
  const ALLOWED = new Set([
    "src/lib/i18n.ts",
    "src/lib/price.ts", // a comment
    "src/components/ConverterRow.tsx", // typed amount
    "src/lib/pos/posSale.ts", // typed amount
    "src/components/SpendLimitSheet.tsx", // typed amount
    "src/lib/chat/messages.ts", // text other clients read
    "src/components/Settings.tsx", // `lang === "en" ? "en-US" : "cs-CZ"`
    "worker/mailboxShared.ts", // the Czech fallback of a push
    "public/sw-chat.js", // the Czech default words
    "public/status.js", // the Czech twin of the status page, `CS ? "cs-CZ" : "en-US"`
  ]);
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      return e.isDirectory() ? walk(p) : /\.(tsx?|js)$/.test(e.name) ? [p] : [];
    });
  }
  it("appears only where it is meant to", () => {
    const found = [...walk("src"), ...walk("worker"), ...walk("public")].filter((f) => readFileSync(f, "utf8").includes("cs-CZ"));
    expect(found.filter((f) => !ALLOWED.has(f))).toEqual([]);
  });
});

describe("the reminder push in the app's language", () => {
  type Sw = {
    describe(body: object, name: string | null, level: string, count: number, w?: object): { title: string; body: string };
    reminderNotification(data: unknown): Promise<{ title: string; body: string }>;
  };
  function load(copy: object | null): Sw {
    const self: { spendrrChatPush?: Sw } = {};
    const caches = {
      open: async () => ({ match: async () => (copy ? { json: async () => copy } : undefined) }),
    };
    runInNewContext(readFileSync("public/sw-chat.js", "utf8"), { self, caches, crypto, atob, TextEncoder, TextDecoder, Number });
    return self.spendrrChatPush!;
  }
  const en = {
    lang: "en-US",
    chat: { message: "New message", payment: "Payment", request: "Request", schedule: "Recurring payment", reply: "Reply", remind: "Pay", due: "Payment due" },
  };

  it("words the fallback in English when the app left English", async () => {
    expect((await load(en).reminderNotification(undefined)).body).toBe("Payment due");
  });
  it("keeps Czech when the app left nothing", async () => {
    expect((await load(null).reminderNotification(undefined)).body).toBe("Platba je splatná");
  });
  it("groups thousands the way the app's language does", () => {
    const w = { ...en.chat, lang: "en-US" };
    expect(load(en).describe({ k: "payment", s: 1500 }, "pepa", "text", 1, w).body).toBe("Payment 1,500 sats");
  });
});
