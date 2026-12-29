// What the server may write into its log (worker/log.ts). The first half reads the source: every value inside a
// console call has to be on the list below or go through a helper that takes the person out of it, so a new line that
// prints an id fails here before it is ever deployed. The second half runs the code that used the most ids.
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googleErrorText } from "../worker/fcm";
import type { Env, PushSubscriptionRecord, RecordStore } from "../worker/index";
import { errText, hostText, logTag, maskText, routeLabel } from "../worker/log";

const DIRS = ["worker", "relay", "status"];

// These make a value safe to print; whatever goes into them is theirs to clean.
const CLEANERS = new Set(["errText", "logTag", "hostText", "routeLabel", "megabytes", "googleErrorText"]);

// Values that say nothing about a person: states, counts, our own names of things. Adding one here is a decision:
// never an id, a @name, an address, an invoice or its hash, a network, an amount, or an error printed as it is.
const PLAIN = new Set([
  // HTTP and send statuses
  "res.status",
  "result.status",
  "sendResult.status",
  "historyResult.status",
  "status",
  // our own words
  "repo",
  "currency",
  "name (worker/priceCache.ts)",
  "outcome (worker/index.ts)",
  "probe.ok",
  "probe.reason",
  "historyResult.reason",
  "shard",
  // counts
  "events.length",
  "targets.length",
  "ids.length",
  "ids (relay/hook.ts)",
  "resume.length",
  "port",
  "s.open",
  "s.watched",
  "s.refused",
  "s.sessions",
  "streams.drainCounters()",
  "drainApiCounts()",
  "closed",
  "pruned.count",
  "hook.sent",
  "hook.failed",
  "hook.deferred",
  "hook.waiting",
  // the relay's own connection to the Ark server, and the kind of an error in its API
  "e.message (relay/streams.ts)",
  "e instanceof Error ? e.name : typeof e",
  '(e as NodeJS.ErrnoException | null)?.code ?? ""',
  // the relay's log function itself
  "m",
  // tap-to-pay pairing decisions: motion and timing, no address, id or network (bump.ts, logBumpEvent)
  "JSON.stringify({ bump: event })",
  // an orphaned photo has to be found by hand (profilePhoto.ts)
  "photoObjectKey(id)",
]);

type Finding = { file: string; line: number; value: string };

// The values a log call prints: strings and the fixed parts of templates are not values, a choice prints either side.
function printed(node: ts.Expression): ts.Expression[] {
  if (ts.isParenthesizedExpression(node)) return printed(node.expression);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [];
  if (ts.isTemplateExpression(node)) return node.templateSpans.flatMap((s) => printed(s.expression));
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return [...printed(node.left), ...printed(node.right)];
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CLEANERS.has(node.expression.text)) return [];
  return [node];
}

function check(file: string, text: string): { calls: number; bad: Finding[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const bad: Finding[] = [];
  let calls = 0;
  const report = (node: ts.Node) =>
    bad.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, value: node.getText().replace(/\s+/g, " ") });
  const allowed = (node: ts.Expression): boolean => {
    const value = node.getText().replace(/\s+/g, " ");
    if (PLAIN.has(value) || PLAIN.has(`${value} (${file})`)) return true;
    // `x ? a : b` with both sides printable.
    if (ts.isConditionalExpression(node)) return [...printed(node.whenTrue), ...printed(node.whenFalse)].every(allowed);
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === "console") {
      const call = node.parent?.parent;
      // `console` only ever as console.error(...): passed around, it would print things nobody checks here.
      if (!ts.isPropertyAccessExpression(node.parent) || !call || !ts.isCallExpression(call)) report(node.parent ?? node);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const target = node.expression.expression.getText();
      if (target === "console" || (target === "this" && node.expression.name.text === "log")) {
        calls++;
        for (const arg of node.arguments) for (const value of printed(arg)) if (!allowed(value)) report(value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { calls, bad };
}

describe("log lines in the source", () => {
  it("print nothing that points at a person", () => {
    let calls = 0;
    const bad: string[] = [];
    for (const dir of DIRS) {
      for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.includes("node_modules"))) {
        const path = `${dir}/${file}`;
        const result = check(path, readFileSync(path, "utf8"));
        calls += result.calls;
        bad.push(...result.bad.map((b) => `${b.file}:${b.line}  ${b.value}`));
      }
    }
    expect(calls).toBeGreaterThan(50);
    expect(bad, "wrap an error in errText(), an id in logTag() (worker/log.ts), or leave the value out").toEqual([]);
  });

  it("the check catches an id, a plain error, a template, a choice and a borrowed console", () => {
    const values = (code: string) => check("worker/x.ts", code).bad.map((b) => b.value);
    expect(values('console.error("failed", mailboxId, res.status)')).toEqual(["mailboxId"]);
    expect(values('console.error("failed", err)')).toEqual(["err"]);
    expect(values('console.error("failed", e instanceof Error ? e.message : e)')).toHaveLength(1);
    expect(values("console.log(`for ${name}`)")).toEqual(["name"]);
    expect(values('console.log("x " + id.slice(0, 10))')).toEqual(["id.slice(0, 10)"]);
    expect(values('console.log(ok ? "" : address)')).toEqual(["ok ? \"\" : address"]);
    expect(values("const log = console.log; log(mailboxId)")).toHaveLength(1);
    expect(values("run(console)")).toHaveLength(1);
    expect(values('console.error("failed", logTag(mailboxId), errText(e, true), res.status)')).toEqual([]);
  });

  it("the Workers keep no request records", () => {
    for (const file of ["wrangler.toml", "status/wrangler.toml"]) {
      const text = readFileSync(file, "utf8");
      const section = (name: string) => text.split(`\n[${name}]\n`)[1]?.split(/\n\[/)[0] ?? "";
      expect(section("observability"), file).toMatch(/^redact_query_string = true$/m);
      expect(section("observability.logs"), file).toMatch(/^enabled = true$/m);
      expect(section("observability.logs"), file).toMatch(/^invocation_logs = false$/m);
      expect(section("observability.traces"), file).toMatch(/^enabled = false$/m);
    }
  });
});

const MAILBOX = "02" + "a1b2c3d4".repeat(8);
const ADDRESS = "ark1" + "q0z9x8".repeat(20);

describe("logTag", () => {
  it("is the same for one id within a day and shows none of it", () => {
    const noon = Date.UTC(2026, 11, 28, 12);
    const tag = logTag(MAILBOX, noon);
    expect(tag).toMatch(/^~[0-9a-f]{8}$/);
    expect(logTag(MAILBOX, noon + 3_600_000)).toBe(tag);
    expect(logTag(`03${MAILBOX.slice(2)}`, noon)).not.toBe(tag);
    expect(MAILBOX).not.toContain(tag.slice(1));
  });

  it("is another one the next day, and does not come back", () => {
    const day = (d: number) => logTag(MAILBOX, Date.UTC(2026, 11, d, 12));
    const first = day(28);
    expect(day(29)).not.toBe(first);
    expect(day(28)).not.toBe(first);
  });
});

describe("errText and maskText", () => {
  it("keep what went wrong", () => {
    expect(errText(new Error("KV PUT failed: 429 Too Many Requests"))).toBe("Error: KV PUT failed: 429 Too Many Requests");
    expect(errText(new TypeError("Cannot read properties of undefined (reading 'checkpointOfRecord')"))).toBe(
      "TypeError: Cannot read properties of undefined (reading 'checkpointOfRecord')",
    );
    expect(errText(new Error("put: Internal Error (10001)"))).toBe("Error: put: Internal Error (10001)");
    expect(errText({ mailboxId: MAILBOX })).toBe("thrown object");
  });

  it("mask ids, addresses, names, links and networks", () => {
    const masked = maskText(
      `get record:${MAILBOX} for @pavel_novak and pavel@spendrr.app at ${ADDRESS} from 203.0.113.9 or 2001:db8:1:2::7 via https://spendrr.app/api/names/pavel_novak?x=1 end`,
    );
    for (const leak of [MAILBOX, MAILBOX.slice(0, 10), "pavel", ADDRESS, "q0z9x8", "203.0.113.9", "2001", "db8"]) expect(masked).not.toContain(leak);
    expect(masked).toContain("spendrr.app/…");
    expect(masked).toMatch(/ end$/);
  });

  it("drop the text JSON.parse quotes", () => {
    let caught: unknown;
    try {
      JSON.parse("pavel posila 5000");
    } catch (e) {
      caught = e;
    }
    expect(String(caught)).toContain("pavel");
    expect(errText(caught, true)).not.toContain("pavel");
    expect(errText(caught)).toBe("SyntaxError");
  });

  it("a stack is where it happened, without the message in it", () => {
    const text = errText(new Error(`no record for ${MAILBOX}`), true);
    expect(text).not.toContain(MAILBOX);
    expect(text).toMatch(/logLines\.test\.ts:\d+:\d+/);
  });

  it("a message whose line looks like a stack frame does not get in as one", () => {
    const text = errText(new Error(`upstream said:\n    at pavel (${ADDRESS})`), true);
    expect(text).not.toContain(ADDRESS);
    expect(text.match(/pavel/g)).toHaveLength(1); // in the masked message, not again as a frame
    expect(text).toMatch(/logLines\.test\.ts:\d+:\d+/);
  });
});

describe("hostText, routeLabel, googleErrorText", () => {
  it("a push endpoint is only its service", () => {
    expect(hostText("https://web.push.apple.com/QGsecretDeviceToken1")).toBe("web.push.apple.com");
    expect(hostText("fcm:secretDeviceToken1")).toBe("fcm:");
    expect(hostText("whatever pavel typed")).toBe("not a URL");
  });

  it("a route has no name, address or hash in it, for every open-ended route of the router", () => {
    expect(routeLabel("/api/backup/put")).toBe("/api/backup/put");
    expect(routeLabel("/api/bip353")).toBe("/api/bip353");
    expect(routeLabel("/api/names/pavel")).toBe("/api/names");
    expect(routeLabel("/api/lnurlp/pavel/cb")).toBe("/api/lnurlp");
    expect(routeLabel("/.well-known/lnurlp/pavel")).toBe("/.well-known/lnurlp");
    expect(routeLabel("/@pavel")).toBe("/@");
    expect(routeLabel("/%40pavel")).toBe("/@");
    expect(routeLabel("/pavel")).toBe("other");
    const prefixes = [...readFileSync("worker/index.ts", "utf8").matchAll(/pathname\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(prefixes.length).toBeGreaterThan(5);
    for (const prefix of prefixes) expect(routeLabel(`${prefix}pavel`), prefix).not.toContain("pavel");
  });

  it("a route nobody has made says nothing of what was typed", () => {
    for (const path of ["/api/pavel", "/app/pavel", "/.well-known/pavel", "/api/push/pavel", "/api/backup/put/pavel", "/api/namespavel", "/api/names%2Fpavel"]) {
      expect(routeLabel(path), path).not.toContain("pavel");
    }
    expect(routeLabel("/api/pavel")).toBe("other");
    expect(routeLabel("/api/push/pavel")).toBe("/api/push");
  });

  it("every route of the router has a label, and the ones without a person in them a whole one", () => {
    const routes = [...readFileSync("worker/index.ts", "utf8").matchAll(/url\.pathname (?:===|\.startsWith\() ?"([^"]+)"/g)].map((m) => m[1]);
    expect(routes.length).toBeGreaterThan(35);
    for (const route of routes) {
      const label = routeLabel(route);
      expect(label, route).not.toBe("other");
      if (/^\/api\/(?:backup|bump|chat|fees|price|push)\//.test(route)) expect(label).toBe(route);
    }
  });

  it("a Google answer is its codes, not its text", () => {
    const body = JSON.stringify({
      error: { code: 404, message: "token cXy123secret was not found", status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] },
    });
    expect(googleErrorText(body)).toBe("NOT_FOUND UNREGISTERED");
    expect(googleErrorText('{"error":"invalid_grant","error_description":"account x@y.iam"}')).toBe("invalid_grant");
    expect(googleErrorText("<html>cXy123secret</html>")).toBe("no error code");
  });
});

describe("a mailbox check that fails", () => {
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("is logged without the mailbox", async () => {
    const { MailboxWatcher } = await import("../worker/mailboxWatcher");
    const now = Math.floor(Date.now() / 1000);
    const data = new Map<string, unknown>([["ids", [MAILBOX, `03${MAILBOX.slice(2)}`]]]);
    data.set(`record:${MAILBOX}`, {
      mailboxAuthorization: "aa",
      authExpiresAt: now + 3600,
      subscription: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } },
      checkpoint: "not a number", // the check throws, quoting it
      lastSeenAt: now,
    });
    const storage = {
      get: async (key: string) => {
        if (key === `record:03${MAILBOX.slice(2)}`) throw new Error(`storage get failed: ${key}`);
        return data.get(key);
      },
      put: async (key: string, value: unknown) => void data.set(key, value),
      delete: async (key: string) => data.delete(key),
      setAlarm: async () => {},
      getAlarm: async () => null,
      deleteAlarm: async () => {},
    };
    await new MailboxWatcher({ id: { toString: () => "shard-0" }, storage } as never, {} as never).alarm();
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.join("\n")).toMatch(/checkMailboxForPayments failed ~[0-9a-f]{8} SyntaxError/);
    expect(lines.join("\n")).toMatch(/mailbox check failed ~[0-9a-f]{8} Error: storage get failed/);
    expect(lines.join("\n")).not.toContain(MAILBOX.slice(2, 12));
  });

  it("an expiry push that does not go out is logged without the mailbox", async () => {
    const { checkVtxoExpiry } = await import("../worker/mailboxShared");
    const record = {
      mailboxAuthorization: "aa",
      authExpiresAt: 0,
      subscription: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } },
      checkpoint: "0",
      lastSeenAt: 0,
      firstExpiringVtxoBlockheight: 1010,
    } as PushSubscriptionRecord;
    const store: RecordStore = { get: async () => record, put: async () => {}, delete: async () => {} };
    // No VAPID key: every send fails.
    await checkVtxoExpiry({} as Env, MAILBOX, record, async () => 1000, async () => undefined, store);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^push send \(expiry\) failed ~[0-9a-f]{8} 0$/);
  });
});
