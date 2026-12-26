// The Worker's calls to the Lightning service node (barkd) and to the invoice
// ledger (lnLedger.ts), in one place: index.ts serves payers with them, and a
// push shard (mailboxWatcher.ts) asks the same two who paid.
import type { Env } from "./index";
import { classifyBarkdStatus, type BarkdFailure } from "./lnurl";

export const LNURL_CB_TIMEOUT_MS = 8000;

export function lnLedgerStub(env: Env) {
  return env.LN_LEDGER.get(env.LN_LEDGER.idFromName("global"));
}

// Tells "the ledger answered" from "it did not" (an error, an overloaded or
// over-quota object), which callLnLedger folds into null together with a
// genuine null answer. A caller that remembers a negative answer needs the
// difference: a failure must never be cached as "not found".
export async function callLnLedgerDetailed<T>(
  env: Env,
  path: string,
  body: unknown,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    const res = await lnLedgerStub(env).fetch(`https://ln-ledger.internal${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!res.ok) return { ok: false };
    return { ok: true, value: (await res.json()) as T };
  } catch {
    return { ok: false };
  }
}

export async function callLnLedger<T>(env: Env, path: string, body: unknown): Promise<T | null> {
  const result = await callLnLedgerDetailed<T>(env, path, body);
  return result.ok ? result.value : null;
}

export type BarkdResult<T> =
  | { ok: true; json: T }
  | { ok: false; reason: "unconfigured" | BarkdFailure | "bad-response"; status?: number };

// Whether the node itself answered, which is what node health is about: an
// error barkd returns for one request is still a live node (see
// classifyBarkdStatus in lnurl.ts for which answers count as which).
export function barkdAnswered<T>(result: BarkdResult<T>): boolean {
  return result.ok || result.reason === "http-error" || result.reason === "bad-response";
}

// Every call to the service node in one place: the two independent secrets
// (Cloudflare Access service token, barkd's own bearer) attached, an 8s
// timeout (a hung node must not hang a payer's wallet indefinitely), and a
// uniform result shape so callers never have to think about fetch's own
// exception surface. `path` is one of the handful of routes Caddy's
// allowlist actually passes through — anything else 404s at the node
// regardless of what's sent here.
//
// `redirect: "manual"`: Cloudflare Access answers a bad service token with a
// redirect to its login page. Followed, that is a 200 HTML page, which would
// read as a live node that returned garbage. A redirect that stays on
// BARKD_URL's own origin (a trailing-slash normalisation by barkd or Caddy) is
// still followed, once, by hand.
export async function callBarkd<T>(
  env: Env,
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; timeoutMs?: number },
): Promise<BarkdResult<T>> {
  if (!env.BARKD_URL || !env.BARKD_TOKEN || !env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET) {
    return { ok: false, reason: "unconfigured" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? LNURL_CB_TIMEOUT_MS);
  const send = (target: string) =>
    fetch(target, {
      method: init.method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.BARKD_TOKEN}`,
        "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID!,
        "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET!,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
      redirect: "manual",
    });
  let res: Response;
  try {
    const target = `${env.BARKD_URL}${path}`;
    res = await send(target);
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (location !== null) {
      const next = new URL(location, target);
      if (next.origin === new URL(env.BARKD_URL).origin) res = await send(next.toString());
    }
  } catch {
    clearTimeout(timer);
    return { ok: false, reason: "unreachable" };
  }
  try {
    if (!res.ok) return { ok: false, reason: classifyBarkdStatus(res.status), status: res.status };
    return { ok: true, json: (await res.json()) as T };
  } catch {
    // Timed out mid-body counts as unreachable; a body that isn't JSON is a
    // node that answered.
    return { ok: false, reason: controller.signal.aborted ? "unreachable" : "bad-response", status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

// A barkd movement's metadata says which preimage it revealed; checking it
// hashes to the invoice's payment hash makes sure the movement found by
// invoice string really is this invoice's before /verify hands it out.
export async function preimageMatchesHash(preimage: string, hash: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(preimage)) return false;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(preimage.slice(i * 2, i * 2 + 2), 16);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") === hash;
}

export type BarkdMovement = { status: string; metadata?: { payment_preimage?: unknown }; time?: { completed_at?: unknown } };

// When the node finished a receive, right after it put the coin in the recipient's
// mailbox. null when it does not say.
export function completedMs(m: BarkdMovement): number | null {
  const ms = typeof m.time?.completed_at === "string" ? Date.parse(m.time.completed_at) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export type Settlement = { preimage: string; paidAt: number | null };

// The settlement test of sweepLnLedger for one invoice: the node's movement for
// it is "successful" and its preimage hashes to the payment hash. null for
// anything else, including a node that does not answer (the cron tries again).
export async function settlementFromNode(env: Env, pr: string, hash: string, timeoutMs?: number): Promise<Settlement | null> {
  const history = await callBarkd<BarkdMovement[]>(env, `/api/v1/history?type=invoice&value=${encodeURIComponent(pr)}`, {
    method: "GET",
    timeoutMs,
  });
  if (!history.ok || !Array.isArray(history.json)) return null;
  const done = history.json.find((m) => m.status === "successful");
  const preimage = done?.metadata?.payment_preimage;
  return done && typeof preimage === "string" && (await preimageMatchesHash(preimage, hash)) ? { preimage, paidAt: completedMs(done) } : null;
}
