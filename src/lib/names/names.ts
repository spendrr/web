// Client for the @handle registry (worker/names.ts). Reads are public; every
// write proves control of the wallet's mailbox with a fresh mailbox
// authorization, the same self-signed 24h proof the push subscription sends.
//
// The address a handle points at is the wallet's own peekAddress(0), the one
// Dashboard already shows for receiving: index 0, so it stays inside the
// recovery scan's gap limit and is the same address after a re-import.
import type { WalletClient } from "../wallet/bark";
import { checkHandle, isReservedName, normalizeHandle } from "./handle";
import { currentClientNameSnapshot } from "./nameSnapshotClient";
import { clearOwnCert, ownCertEra, storeOwnCert } from "./ownCert";
import { isPhotoId, rememberPhoto } from "./photo";
import { withTimeout } from "../wallet/walletCall";
import type { LnPayer, SealedReceipt } from "./receiptSeal";

const PROOF_TIMEOUT_MS = 20_000;
const PROOF_TIMEOUT_MESSAGE = "Počkej chvíli…";

export type NameAbsentStatus = "free" | "quarantined" | "reserved" | "invalid";

export type LookupOutcome =
  | { kind: "found"; name: string; address: string; lnAddress: boolean; chatPubkey?: string; photo?: string }
  | { kind: "absent"; status: NameAbsentStatus }
  | { kind: "error" };

const ABSENT_STATUSES: readonly string[] = ["free", "quarantined", "reserved", "invalid"];

// A short memory of definite answers, so retyping or backspacing over a name
// in the send field shows who it is at once instead of after a round trip.
// Only a hint: SendPanel still fetches fresh right away and the fresh answer
// wins, and the window is no longer than the send form's own refresh interval,
// so a payment can never freeze an address older than it already could.
const LOOKUP_CACHE_MS = 30_000;
const LOOKUP_CACHE_MAX = 200;
const lookupCache = new Map<string, { at: number; outcome: LookupOutcome }>();

export function cachedLookup(name: string, now = Date.now()): LookupOutcome | null {
  const hit = lookupCache.get(name);
  if (!hit) return null;
  if (now - hit.at > LOOKUP_CACHE_MS) {
    lookupCache.delete(name);
    return null;
  }
  return hit.outcome;
}

function remember(name: string, outcome: LookupOutcome): LookupOutcome {
  if (outcome.kind === "error") return outcome;
  if (outcome.kind === "found") rememberPhoto(outcome.name, outcome.address, outcome.photo);
  lookupCache.delete(name);
  lookupCache.set(name, { at: Date.now(), outcome });
  if (lookupCache.size > LOOKUP_CACHE_MAX) lookupCache.delete(lookupCache.keys().next().value as string);
  return outcome;
}

// A lookup that has not answered by now never will (the Worker answers in well
// under a second): without a bound a stalled connection left the send form on
// "checking" until something else happened to refresh it.
const LOOKUP_TIMEOUT_MS = 8_000;

// One request per name at a time: a refresh landing on a retry, or a form
// reopened, shares the call. The request has its own controller and is
// cancelled only when every caller has left, so one caller aborting never
// fails another's lookup.
type Inflight = { promise: Promise<LookupOutcome>; controller: AbortController; waiters: number };
const inflight = new Map<string, Inflight>();

export async function lookupName(name: string, signal?: AbortSignal): Promise<LookupOutcome> {
  // The server runs the very same checkHandle before it looks anything up and
  // answers "invalid" for a name that fails it, so asking it is a round trip
  // (and a slot in the per-IP limiter, and a call into the one global registry)
  // for an answer already known here. Reserved names are NOT turned away: some
  // have an owner and resolve, which only the registry knows.
  const check = checkHandle(name, { allowReserved: true });
  if (!check.ok) return remember(name, { kind: "absent", status: "invalid" });
  if (signal?.aborted) return { kind: "error" };
  // A name whose hash is not in the published snapshot is not registered (nor
  // quarantined or blocked): the answer the Worker would give from the same set,
  // without a request. Not remembered: it costs nothing to ask again, and a copy
  // that is a minute old should not outlive itself in the 30 s memory.
  const snapshot = await currentClientNameSnapshot();
  if (signal?.aborted) return { kind: "error" };
  if (snapshot && !snapshot.has(check.handle)) {
    return { kind: "absent", status: isReservedName(check.handle) ? "reserved" : "free" };
  }
  let entry = inflight.get(name);
  if (!entry) {
    const controller = new AbortController();
    const created: Inflight = {
      controller,
      waiters: 0,
      promise: fetchLookup(name, controller.signal)
        .then((outcome) => remember(name, outcome))
        .finally(() => {
          if (inflight.get(name) === created) inflight.delete(name);
        }),
    };
    inflight.set(name, created);
    entry = created;
  }
  const joined = entry;
  joined.waiters += 1;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    joined.waiters -= 1;
    if (joined.waiters > 0) return;
    if (inflight.get(name) === joined) inflight.delete(name);
    joined.controller.abort();
  };
  signal?.addEventListener("abort", leave, { once: true });
  try {
    return await joined.promise;
  } finally {
    signal?.removeEventListener("abort", leave);
    leave();
  }
}

async function fetchLookup(name: string, signal?: AbortSignal): Promise<LookupOutcome> {
  // The caller's signal plus our own deadline, on one controller (no
  // AbortSignal.any / .timeout: older Safari and Android WebViews lack them).
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) return { kind: "error" };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/names/${encodeURIComponent(name)}`, { signal: controller.signal, cache: "no-store" });
    if (res.status === 200) {
      const body: unknown = await res.json();
      if (
        typeof body === "object" &&
        body !== null &&
        typeof (body as { name?: unknown }).name === "string" &&
        typeof (body as { address?: unknown }).address === "string"
      ) {
        const { name: n, address, lnAddress, chatPubkey, photo } = body as {
          photo?: unknown;
          name: string;
          address: string;
          lnAddress?: unknown;
          chatPubkey?: unknown;
        };
        // An answer for a different name than the one asked is not an answer:
        // its address must never be shown as this name's.
        if (n !== normalizeHandle(name)) return { kind: "error" };
        return {
          kind: "found",
          name: n,
          address,
          lnAddress: lnAddress === true,
          ...(typeof chatPubkey === "string" && /^[0-9a-f]{64}$/.test(chatPubkey) ? { chatPubkey } : {}),
          ...(isPhotoId(photo) ? { photo } : {}),
        };
      }
      return { kind: "error" };
    }
    if (res.status === 404) {
      const body: unknown = await res.json().catch(() => null);
      const status = (body as { status?: unknown } | null)?.status;
      if (typeof status === "string" && ABSENT_STATUSES.includes(status)) {
        return { kind: "absent", status: status as NameAbsentStatus };
      }
    }
    return { kind: "error" };
  } catch {
    return { kind: "error" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export type NameError =
  | "taken"
  | "quarantined"
  | "rate-limited" // this wallet changed its name/address too often
  | "throttled" // the server's per-IP or daily limit
  | "invalid"
  | "reserved"
  | "bad-address"
  | "banned" // this wallet was barred from registering names
  | "clock" // this device's clock is too far from the server's for the proof to count
  | "auth"
  | "network";

export type NameResult<T> = ({ ok: true } & T) | { ok: false; error: NameError };

// worker/names.ts tells a fresh name proof by its expiry alone (signed-at =
// expiry - this, within minutes of now), so it expects exactly this lifetime.
// Longer than a push authorization (notifications.ts PUSH_AUTH_LIFETIME_S): a
// push one is held by the push backend and the relay, and must never look
// like a freshly signed name proof, not even near the end of its life.
export const NAME_PROOF_LIFETIME_S = 31 * 24 * 60 * 60;

async function mailboxProof(wallet: WalletClient): Promise<{ mailboxId: string; mailboxAuthorization: string }> {
  const [mailboxId, mailboxAuthorization] = await withTimeout(
    Promise.all([wallet.mailboxIdentifier(), wallet.mailboxAuthorization(NAME_PROOF_LIFETIME_S)]),
    PROOF_TIMEOUT_MS,
    PROOF_TIMEOUT_MESSAGE,
  );
  return { mailboxId, mailboxAuthorization };
}

function errorFrom(status: number, body: unknown): NameError {
  const message = typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error : "";
  if (status === 403) return message === "banned" ? "banned" : message === "clock" ? "clock" : "auth";
  if (status === 409) return message === "quarantined" ? "quarantined" : "taken";
  if (status === 429) return message === "rate-limited" ? "rate-limited" : "throttled";
  if (status === 400) {
    if (message === "Reserved name." || message === "reserved") return "reserved";
    if (message === "Invalid address.") return "bad-address";
    return "invalid";
  }
  return "network";
}

async function post(path: string, body: unknown, timeoutMs?: number): Promise<{ status: number; json: unknown }> {
  // Everything but the read changes what fetchMyName would answer.
  const writes = path !== "/api/names/mine" && path !== "/api/lnaddr/receipts";
  if (writes) mineEpoch++;
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, json };
  } finally {
    if (writes) mineEpoch++;
  }
}

// The name this wallet owns, or null when it has none. Throws when the answer
// is unknown (network, auth, server), so a failed read is never mistaken for
// "you have no name" and offered a fresh registration on top of a real one.
type MyName = { name: string; address: string; lnAddress: boolean; chatPubkey?: string; photo?: string };

// Several places ask at once after an unlock (the receive screen, the profile,
// the chat, the weekly touch), each one a Worker request that also checks the
// mailbox with the Ark server. They share one in-flight read, and an answer is
// remembered for a minute per wallet. Any write below forgets it; a failed read
// is never remembered.
const MINE_REMEMBER_MS = 60_000;
type MineEntry = { pending: Promise<MyName | null>; at: number | null; epoch: number };
const mineMemory = new WeakMap<WalletClient, MineEntry>();
// Bumped before and after every write (see post), which invalidates every entry
// made around it, including a read already in flight.
let mineEpoch = 0;

// `fresh`: a deliberate refresh (the weekly touch) skips what is remembered.
export function fetchMyName(wallet: WalletClient, opts: { fresh?: boolean } = {}): Promise<MyName | null> {
  const known = opts.fresh ? undefined : mineMemory.get(wallet);
  if (known && known.epoch === mineEpoch && (known.at === null || Date.now() - known.at < MINE_REMEMBER_MS)) {
    return known.pending;
  }
  const entry: MineEntry = { pending: Promise.resolve(null), at: null, epoch: mineEpoch };
  entry.pending = readMyName(wallet).then(
    (value) => {
      entry.at = Date.now();
      return value;
    },
    (err) => {
      if (mineMemory.get(wallet) === entry) mineMemory.delete(wallet);
      throw err;
    },
  );
  mineMemory.set(wallet, entry);
  return entry.pending;
}

async function readMyName(wallet: WalletClient): Promise<MyName | null> {
  const era = ownCertEra();
  const { status, json } = await post("/api/names/mine", await mailboxProof(wallet));
  if (status === 404) {
    storeOwnCert(null, era);
    return null;
  }
  const j = json as { name?: unknown; address?: unknown; lnAddress?: unknown; chatPubkey?: unknown; photo?: unknown } | null;
  if (status === 200) storeOwnCert(json, era);
  if (status === 200 && typeof j?.name === "string" && typeof j.address === "string") {
    return {
      name: j.name,
      address: j.address,
      lnAddress: j.lnAddress === true,
      ...(typeof j.chatPubkey === "string" ? { chatPubkey: j.chatPubkey } : {}),
      ...(isPhotoId(j.photo) ? { photo: j.photo } : {}),
    };
  }
  throw new Error(`names/mine ${status}`);
}

// Lightning-address opt-in/opt-out (docs/ln-address-plan.md section 4.3),
// proven the same way as every other write here. A no-op on the server if
// already in the requested state (see names.ts's setLnAddress), so calling
// this twice in a row from a slow UI never burns a proof for nothing beyond
// the network round trip.
export async function setMyLnAddress(
  wallet: WalletClient,
  enabled: boolean,
): Promise<{ ok: true; lnAddress: boolean } | { ok: false; error: NameError }> {
  try {
    const { status, json } = await post("/api/names/ln", { ...(await mailboxProof(wallet)), enabled });
    const j = json as { lnAddress?: unknown } | null;
    if (status === 200 && typeof j?.lnAddress === "boolean") return { ok: true, lnAddress: j.lnAddress };
    return { ok: false, error: errorFrom(status, json) };
  } catch {
    return { ok: false, error: "network" };
  }
}

// What this wallet was paid through its Lightning address, with the comment each
// payer attached (LUD-12). The invoice and the Ark payment that reaches the
// wallet carry none of it. `at` is when it was paid (settled) or, while the
// ledger has not noticed the payment yet (it settles on a once-a-minute sweep,
// after the Ark payment has already reached the wallet), when the invoice was
// issued.
export type LnReceipt = { amountSats: number; at: number; settled: boolean; comment: string | null; payer?: LnPayer };

const MAX_PAYER_CHARS = 200;
// What the server or this device's storage says about a payer, or undefined.
export function readLnPayer(v: unknown): LnPayer | undefined {
  const { name, identifier } = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const text = (x: unknown): x is string => typeof x === "string" && x !== "" && x.length <= MAX_PAYER_CHARS;
  if (!text(name) && !text(identifier)) return undefined;
  return { ...(text(name) ? { name } : {}), ...(text(identifier) ? { identifier } : {}) };
}

// Our side did not answer: the network, or the server. Anything else that goes
// wrong is this wallet's own (locked meanwhile, no proof).
export class ReceiptsUnavailable extends Error {}

const RECEIPTS_TIMEOUT_MS = 20_000;

// The server keeps receipts sealed to `keys.key` and only the wallet worker opens
// them (`keys.open`, receiptSeal.ts). One paid before the server knew the key
// comes readable. `from`: nothing paid before that moment's day is needed. Without
// a key the server is not given one: a wallet with no Lightning address needs none.
export interface ReceiptKeys {
  key?: string;
  open: (mailboxId: string, sealed: SealedReceipt[]) => Promise<{ note: unknown; paid: unknown }[]>;
}

export async function fetchLnaddrReceipts(wallet: WalletClient, keys: ReceiptKeys, from = 0): Promise<LnReceipt[]> {
  const proof = await mailboxProof(wallet);
  const { status, json } = await post("/api/lnaddr/receipts", { ...proof, ...(keys.key ? { receiptKey: keys.key } : {}), from }, RECEIPTS_TIMEOUT_MS).catch(() => {
    throw new ReceiptsUnavailable("lnaddr/receipts");
  });
  if (status !== 200 || !Array.isArray(json)) throw new ReceiptsUnavailable(`lnaddr/receipts ${status}`);
  const rows = (json as (Record<string, unknown> | null)[]).filter((r) => r?.state === "settled" || r?.state === "pending") as Record<string, unknown>[];
  const sealed = rows.filter((r) => typeof r.note === "string");
  const opened = sealed.length > 0 ? await keys.open(proof.mailboxId, sealed.map((r) => ({ note: r.note as string, ...(typeof r.paid === "string" ? { paid: r.paid } : {}) }))) : [];
  const out: LnReceipt[] = [];
  const add = (state: unknown, sats: unknown, issuedAt: unknown, paidAt: unknown, comment: unknown, who?: unknown) => {
    const settled = state === "settled";
    const at = settled && typeof paidAt === "number" ? paidAt : issuedAt;
    if (typeof sats !== "number" || typeof at !== "number") return;
    out.push({ amountSats: sats, at, settled, comment: typeof comment === "string" && comment !== "" ? comment : null, ...(readLnPayer(who) ? { payer: readLnPayer(who) } : {}) });
  };
  for (const r of rows) if (typeof r.note !== "string") add(r.state, r.amountSats, r.createdAt, r.settledAt, r.comment);
  sealed.forEach((r, i) => {
    const note = opened[i]?.note as { sats?: unknown; at?: unknown; comment?: unknown; payer?: unknown } | null | undefined;
    if (note) add(r.state, note.sats, note.at, (opened[i].paid as { at?: unknown } | null)?.at, note.comment, note.payer);
  });
  return out;
}

// `action` mirrors what the registry actually did (worker/names.ts's
// SetResult): "claimed"/"renamed" start a fresh record with lnAddress off,
// "address-updated"/"unchanged" leave it exactly as it was. Callers that
// track lnAddress locally (ProfileSheet.tsx) use this to know whether to
// reset their own copy instead of guessing.
export async function saveName(
  wallet: WalletClient,
  name: string,
  address: string,
): Promise<NameResult<{ name: string; address: string; action: string }>> {
  try {
    const { status, json } = await post("/api/names/set", { ...(await mailboxProof(wallet)), name, address });
    const j = json as { name?: unknown; address?: unknown; action?: unknown } | null;
    if (status === 200 && typeof j?.name === "string" && typeof j.address === "string") {
      // It says the old name or address; the next read of the own name brings a new one.
      if (j.action !== "unchanged") clearOwnCert();
      return { ok: true, name: j.name, address: j.address, action: typeof j.action === "string" ? j.action : "" };
    }
    return { ok: false, error: errorFrom(status, json) };
  } catch {
    return { ok: false, error: "network" };
  }
}

export async function releaseMyName(wallet: WalletClient): Promise<{ ok: true } | { ok: false; error: NameError }> {
  try {
    const { status, json } = await post("/api/names/release", await mailboxProof(wallet));
    if (status === 204 || status === 404) {
      clearOwnCert();
      return { ok: true };
    }
    return { ok: false, error: errorFrom(status, json) };
  } catch {
    return { ok: false, error: "network" };
  }
}

// Money chat (beta): publishes this wallet's chat key behind its name, which
// also makes it the name's NIP-05 identity. `sign` produces the chat key's
// signature over the mailbox id (the chat worker holds the key), proving to the
// registry that the name owns the key it claims.
export async function publishChatPubkey(
  wallet: WalletClient,
  chatPubkey: string,
  sign: (mailboxId: string) => Promise<string>,
): Promise<{ ok: true } | { ok: false; error: NameError | "no-name" }> {
  try {
    const proof = await mailboxProof(wallet);
    const chatSig = await sign(proof.mailboxId);
    const { status, json } = await post("/api/names/chat", { ...proof, chatPubkey, chatSig });
    if (status === 200) return { ok: true };
    if (status === 404) return { ok: false, error: "no-name" };
    return { ok: false, error: errorFrom(status, json) };
  } catch {
    return { ok: false, error: "network" };
  }
}

export type PhotoError = NameError | "closed";

// `dataUrl` from prepareProfilePhoto, or null to remove the photo. Resolves to
// the new photo id (undefined after a removal).
export async function setMyPhoto(
  wallet: WalletClient,
  dataUrl: string | null,
): Promise<{ ok: true; photo?: string } | { ok: false; error: PhotoError }> {
  try {
    const photo = dataUrl === null ? null : dataUrl.slice(dataUrl.indexOf(",") + 1);
    const { status, json } = await post("/api/names/photo", { ...(await mailboxProof(wallet)), photo });
    const j = json as { photo?: unknown; error?: unknown } | null;
    if (status === 200) return { ok: true, ...(isPhotoId(j?.photo) ? { photo: j.photo } : {}) };
    if ((status === 429 || status === 503) && j?.error === "closed") return { ok: false, error: "closed" };
    return { ok: false, error: errorFrom(status, json) };
  } catch {
    return { ok: false, error: "network" };
  }
}
