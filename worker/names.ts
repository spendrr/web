// @handle registry: name -> Ark address, one global Durable Object.
//
// Why a Durable Object and not KV: names must be unique, and KV is eventually
// consistent, so two people claiming the same name at once could both win. A
// single DO serialises every operation. Nothing in here awaits anything but
// its own storage (proof of mailbox ownership is checked in index.ts BEFORE a
// request gets here), so each operation runs without another one interleaving.
// The one exception is the signature `mine` adds at its very end, after its last
// write.
//
// The logic lives in NameRegistryCore over a tiny storage interface so it can
// be unit-tested in memory; NameRegistry below is only the DO shell.
//
// Storage layout:
//   n:<name>       NameRecord      the name and where it points
//   m:<mailboxId>  MailboxRecord   the mailbox's current name (or null after a
//                                  release) and when it last changed things
//   q:<name>       Quarantine      a released or renamed-away name, held back
//   k:name-cert    the key that signs names for their owners (nameCert.ts)
//
// Beyond that, three rules keep the directory honest over time:
//   - Inactivity. Every authorized call from a mailbox (set, mine) counts as a
//     sign of life and refreshes `lastSeenAt`; the app sends one by itself about
//     once a week while the wallet has a name. A name whose owner has shown
//     nothing for NAME_INACTIVITY_MS may be taken over by someone else (never
//     sooner, and up to a week later: see NAME_TIME_STEP_MS). It is
//     never deleted or made unresolvable: it keeps resolving to its owner until
//     someone actually takes it, so a quiet but alive wallet is not cut off.
//   - Reserved names (handle.ts) belong to nobody, except that a name can be
//     handed to one specific mailbox through RESERVED_NAME_OWNERS.
//   - Moderation. An admin can remove a name and block it for good, and can ban
//     the mailbox that held it. A blocked name reads as reserved; a banned
//     mailbox can no longer register anything.
//   - Aliases. A mailbox owns one name, so an admin can also `assign` extra
//     names ("spendrr", "donate") that resolve to a given address. An alias is
//     not the mailbox's name: it does not count as it, never lapses, and cannot
//     be changed from the app, only by the admin.
//
// A mailbox owns at most one name. Claiming or renaming counts against
// NAME_MAX_CHANGES per NAME_CHANGE_WINDOW_MS; releasing never does, so a
// mailbox at the limit can always give its name up. Release + claim is still
// bounded, because the claim is what counts. Changing only the address behind
// the name the mailbox holds is not limited: the user does not choose it. A name a
// mailbox gives up is quarantined for NAME_QUARANTINE_MS: nobody else can take
// it, so a payment meant for the old owner never lands with a stranger. The
// mailbox that gave it up may take it back.
import { NAME_CERT_KEY_HEADER, NAME_SNAPSHOT_CONTENT_TYPE, NAME_SNAPSHOT_TAKEN_HEADER, encodeNameHashes, nameHash } from "./nameSnapshot";
import { errText } from "./log";
import { checkHandle, isReservedName, type HandleProblem } from "../src/lib/names/handle";
import { certExpiry, importCertKey, newCertKey, signNameCert, type NameCert } from "../src/lib/names/nameCert";

export const NAME_QUARANTINE_MS = 30 * 24 * 60 * 60 * 1000;
export const NAME_CHANGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const NAME_MAX_CHANGES = 10;
// A name nobody has vouched for in this long may be taken over. Long on
// purpose: a taken-over name pays whoever now holds it, so this is about
// abandoned names, not sleepy ones.
export const NAME_INACTIVITY_MS = 365 * 24 * 60 * 60 * 1000;
// The times on a name's and a mailbox's record are kept to the week they fall in: enough for the
// rule above, and they do not say when somebody uses the app. It also makes the
// sign of life at most one storage write a week, however often the app asks.
export const NAME_TIME_STEP_MS = 7 * 24 * 60 * 60 * 1000;
const weekOf = (ms: number): number => Math.floor(ms / NAME_TIME_STEP_MS) * NAME_TIME_STEP_MS;

// Same shape the client already accepts for a payment-request address
// (src/lib/send/paymentRequest.ts), plus a floor so "ark1" alone isn't a record.
export const ARK_ADDRESS_PATTERN = /^ark1[02-9ac-hj-np-z]+$/;
export const ARK_ADDRESS_MIN_CHARS = 20;
export const ARK_ADDRESS_MAX_CHARS = 200;

export function isPlausibleArkAddress(address: string): boolean {
  return (
    address.length >= ARK_ADDRESS_MIN_CHARS &&
    address.length <= ARK_ADDRESS_MAX_CHARS &&
    ARK_ADDRESS_PATTERN.test(address)
  );
}

// A mailbox authorization is 105 bytes: the mailbox public key (33), an expiry
// as a little-endian i64 of unix seconds (8), and a Schnorr signature (64)
// (bark's MailboxAuthorization). The server does the signature check; these
// two comparisons are the cheap ones we can do first and, for the id match,
// don't have to take on trust.
const MAILBOX_ID_HEX_CHARS = 66;
const MAILBOX_AUTH_HEX_CHARS = 210;

export type MailboxProofProblem = "malformed" | "mismatch" | "expired";

// A name proof is an authorization the app signs for exactly this long
// (src/lib/names/names.ts NAME_PROOF_LIFETIME_S), so the moment of signing can
// be recovered from its expiry (the SDK truncates to whole seconds: measured
// 2026-09-21, expiry minus the call was lifetime - 0.1 .. 0.9 s), which is
// what makes a freshness check possible without the SDK's help. It is longer
// than any push authorization a shard accepts (mailboxShared.ts
// PUSH_AUTH_MAX_LIFETIME_SECONDS): those are handed to the push backend and
// the relay, and one must never look freshly signed here, not even near the
// end of its life. A 24 h proof from an app before SDK 0.25.0 reads as stale.
export const NAME_PROOF_LIFETIME_S = 31 * 24 * 60 * 60;
// How far from "now" the moment of signing may lie, in either direction (the
// other side's clock is not ours). A name request signs right before it is
// sent, so a legitimate one is seconds old.
export const NAME_PROOF_MAX_AGE_S = 300;
export const NAME_PROOF_MAX_FUTURE_S = 300;
// How long a used authorization is remembered: past the point it could still
// pass the freshness check, with some margin.
export const NAME_PROOF_MEMORY_MS = (NAME_PROOF_MAX_AGE_S + NAME_PROOF_MAX_FUTURE_S + 60) * 1000;

function authorizationExpiry(authorization: string): bigint {
  const expiryHex = authorization.slice(MAILBOX_ID_HEX_CHARS, MAILBOX_ID_HEX_CHARS + 16);
  let expiry = 0n;
  for (let i = 7; i >= 0; i--) expiry = (expiry << 8n) | BigInt(parseInt(expiryHex.slice(i * 2, i * 2 + 2), 16));
  return expiry;
}

// Whether an authorization was signed recently enough to be used for a name
// change. On its own one would let whoever ever saw it change that mailbox's
// name for as long as it is valid. Assumes the well-formed shape checked by mailboxAuthorizationProblem.
export function mailboxAuthorizationFreshness(authorization: string, nowSeconds: number): "stale" | "future" | null {
  const signedAt = Number(authorizationExpiry(authorization)) - NAME_PROOF_LIFETIME_S;
  if (signedAt < nowSeconds - NAME_PROOF_MAX_AGE_S) return "stale";
  if (signedAt > nowSeconds + NAME_PROOF_MAX_FUTURE_S) return "future";
  return null;
}

export function mailboxAuthorizationProblem(
  mailboxId: string,
  authorization: string,
  nowSeconds: number,
): MailboxProofProblem | null {
  const hex = /^[0-9a-f]+$/;
  if (
    mailboxId.length !== MAILBOX_ID_HEX_CHARS ||
    authorization.length !== MAILBOX_AUTH_HEX_CHARS ||
    !hex.test(mailboxId) ||
    !hex.test(authorization)
  ) {
    return "malformed";
  }
  if (!authorization.startsWith(mailboxId)) return "mismatch";
  if (authorizationExpiry(authorization) <= BigInt(Math.floor(nowSeconds))) return "expired";
  return null;
}

export interface NameStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  // Keys come back in ascending order; `startAfter` is exclusive.
  list<T>(options: { prefix: string; limit?: number; startAfter?: string }): Promise<Map<string, T>>;
}

export interface NameRecord {
  name: string;
  mailboxId: string;
  address: string;
  // These three to the week (putRecord). Older records get there at their
  // owner's next sign of life.
  createdAt: number;
  updatedAt: number;
  // Last sign of life from the owner. Records written before this existed have
  // none, and fall back to updatedAt.
  lastSeenAt?: number;
  // Set by an admin `assign`. Not linked to the mailbox's own name (no `m:`
  // record points at it), never abandoned, immune to `set`.
  alias?: boolean;
  // Opt-in: whether `<name>@spendrr.app` accepts Lightning payments (beta,
  // see lnurl.ts/lnLedger.ts). Only the owner sets this (POST /api/names/ln,
  // proven the same way as `set`). Never carried over: `set`'s takeover path
  // and `release` both write/delete a fresh record without this field, and
  // `adminRemove` deletes the record outright — so a name that changes hands
  // always starts with Lightning payments off until the new owner turns it
  // on themselves.
  lnAddress?: boolean;
  // The owner's money chat key (x-only secp256k1, hex), also served as the
  // name's NIP-05 identity. Set only by the owner with a signature by that key
  // (index.ts checks it). Never carried over, same as lnAddress: a name that
  // changes hands starts without one, and the app publishes its own again.
  chatPubkey?: string;
  // Id of the owner's profile photo (profilePhoto.ts). Follows the owner across
  // a rename, never to another owner. Whoever drops it must delete the file.
  photo?: string;
}

interface Blocked {
  at: number;
  reason?: string;
}

interface Banned {
  at: number;
}

interface MailboxRecord {
  name: string | null;
  // When it claimed or renamed, to the week (putMailbox), pruned to the window.
  changes: number[];
}

interface Quarantine {
  until: number;
  mailboxId: string;
}

export type LookupResult =
  | { status: "taken"; name: string; address: string; lnAddress: boolean; chatPubkey?: string; photo?: string }
  | { status: "free" }
  | { status: "quarantined" }
  | { status: "reserved" }
  | { status: "invalid"; problem: HandleProblem };

export type SetResult =
  | {
      ok: true;
      action: "claimed" | "renamed" | "address-updated" | "unchanged";
      name: string;
      address: string;
      droppedPhoto?: string;
    }
  | {
      ok: false;
      error: "invalid" | "reserved" | "bad-address" | "taken" | "quarantined" | "rate-limited" | "banned" | "closed";
    };

export interface ClaimBudget {
  globalCap: number;
  source?: string;
  sourceCap?: number;
}

export type ReleaseResult = { ok: true; name: string; droppedPhoto?: string } | { ok: false; error: "not-found" };

export type MineResult = {
  name: string;
  address: string;
  lnAddress: boolean;
  chatPubkey?: string;
  photo?: string;
  cert?: NameCert;
  certKey?: string;
} | null;

export type SetPhotoResult =
  | { ok: true; name: string; droppedPhoto?: string }
  | { ok: false; error: "no-name" | "invalid" | "banned" | "rate-limited" | "closed" };

export const PHOTO_MAX_CHANGES = 5;
export const PHOTO_DAILY_CAP = 300;

export type SetChatPubkeyResult = { ok: true; chatPubkey: string } | { ok: false; error: "no-name" | "invalid" };

export type SetLnAddressResult = { ok: true; lnAddress: boolean } | { ok: false; error: "no-name" };

const nameKey = (name: string) => `n:${name}`;
const CERT_KEY = "k:name-cert";
// Stale daily counter keys (`c:<day>:...`) dropped per capped call.
const COUNTER_PRUNE_BATCH = 20;
const mailboxKey = (mailboxId: string) => `m:${mailboxId}`;
const quarantineKey = (name: string) => `q:${name}`;
const blockedKey = (name: string) => `b:${name}`;
const bannedKey = (mailboxId: string) => `x:${mailboxId}`;
const photoBanKey = (mailboxId: string) => `y:${mailboxId}`;
// Upload times, apart from MailboxRecord so a release does not reset them.
const photoLogKey = (mailboxId: string) => `z:${mailboxId}`;

// RESERVED_NAME_OWNERS is a JSON object {"spendrr": "<mailbox id>", ...}. It is
// configuration typed by a person, so it is read defensively: anything that is
// not a well-formed entry is dropped rather than trusted or thrown on.
export function parseReservedOwners(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
  for (const [key, value] of Object.entries(parsed)) {
    const check = checkHandle(key, { allowReserved: true });
    if (!check.ok || !isReservedName(check.handle)) continue;
    if (typeof value !== "string" || !/^[0-9a-f]{66}$/.test(value)) continue;
    out[check.handle] = value;
  }
  return out;
}

export class NameRegistryCore {
  private readonly storage: NameStorage;
  private readonly now: () => number;
  private readonly reservedOwners: Record<string, string>;

  constructor(
    storage: NameStorage,
    now: () => number = Date.now,
    reservedOwners: Record<string, string> = {},
  ) {
    this.storage = storage;
    this.now = now;
    this.reservedOwners = reservedOwners;
  }

  private recentChanges(m: MailboxRecord | undefined): number[] {
    if (!m) return [];
    const cutoff = this.now() - NAME_CHANGE_WINDOW_MS;
    return m.changes.filter((t) => t > cutoff);
  }

  // The last moment the owner may have been here: the end of the week on record,
  // so that the rounding only ever works for the owner.
  private lastSeenAtMost(record: NameRecord): number {
    return weekOf(record.lastSeenAt ?? record.updatedAt) + NAME_TIME_STEP_MS;
  }

  // The only way a name's record is written: no exact time gets past here.
  private putRecord(record: NameRecord): Promise<void> {
    return this.storage.put(nameKey(record.name), {
      ...record,
      createdAt: weekOf(record.createdAt),
      updatedAt: weekOf(record.updatedAt),
      ...(record.lastSeenAt !== undefined ? { lastSeenAt: weekOf(record.lastSeenAt) } : {}),
    } satisfies NameRecord);
  }

  // The same for the mailbox's side. A change counts from the start of its week,
  // so it leaves the window up to a week early.
  private putMailbox(mailboxId: string, record: MailboxRecord): Promise<void> {
    return this.storage.put(mailboxKey(mailboxId), { ...record, changes: record.changes.map(weekOf) } satisfies MailboxRecord);
  }

  // Someone else may take this name over: its owner has shown no sign of life
  // for NAME_INACTIVITY_MS. A name handed out through RESERVED_NAME_OWNERS never
  // lapses, the configuration is what says who holds it.
  private isAbandoned(record: NameRecord): boolean {
    if (record.alias || isReservedName(record.name)) return false;
    return this.now() - this.lastSeenAtMost(record) > NAME_INACTIVITY_MS;
  }

  private static dayOf(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  private counterKey(name: string, ms: number = this.now()): string {
    return `c:${NameRegistryCore.dayOf(ms)}:${name}`;
  }

  // Runs on every capped call, like the `p:` cleanup, so the counters stay
  // bounded: a call adds at most two keys and drops up to COUNTER_PRUNE_BATCH
  // stale ones. Keys sort by day, so the stale ones come first in the listing.
  private async pruneDailyCounters(): Promise<void> {
    // Yesterday stays too, for requests near UTC midnight.
    const keepFrom = `c:${NameRegistryCore.dayOf(this.now() - 24 * 60 * 60 * 1000)}:`;
    const page = await this.storage.list<number>({ prefix: "c:", limit: COUNTER_PRUNE_BATCH });
    const stale: string[] = [];
    for (const key of page.keys()) {
      if (key >= keepFrom) break;
      stale.push(key);
    }
    if (stale.length > 0) await Promise.all(stale.map((key) => this.storage.delete(key)));
  }

  async lookup(raw: string): Promise<LookupResult> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { status: "invalid", problem: check.problem };
    const name = check.handle;
    // A record wins over everything below: a name registered before it became
    // reserved or blocked keeps resolving until an admin removes it.
    const record = await this.storage.get<NameRecord>(nameKey(name));
    if (record) {
      return {
        status: "taken",
        name: record.name,
        address: record.address,
        lnAddress: record.lnAddress === true,
        ...(record.chatPubkey ? { chatPubkey: record.chatPubkey } : {}),
        ...(record.photo ? { photo: record.photo } : {}),
      };
    }
    if (await this.storage.get<Blocked>(blockedKey(name))) return { status: "reserved" };
    if (isReservedName(name)) return { status: "reserved" };
    const q = await this.storage.get<Quarantine>(quarantineKey(name));
    if (q && q.until > this.now()) return { status: "quarantined" };
    return { status: "free" };
  }

  // Every name a lookup would answer with anything but a plain "free" (or a
  // reserved-list "reserved"): records (aliases included), admin blocks and
  // quarantines still running. The edge keeps only hashes of these
  // (nameSnapshot.ts): a name outside the set needs no Durable Object request.
  // A quarantine that has ended is deleted here: it decides nothing any more,
  // and every later rebuild would read it again.
  async snapshotNames(): Promise<string[]> {
    const now = this.now();
    const names: string[] = [];
    const expired: string[] = [];
    const collect = async (prefix: string, keep: (key: string, value: unknown) => boolean) => {
      let after: string | undefined;
      for (;;) {
        const page = await this.storage.list<unknown>({ prefix, limit: SNAPSHOT_LIST_PAGE, startAfter: after });
        for (const [key, value] of page) {
          after = key;
          if (keep(key, value)) names.push(key.slice(prefix.length));
        }
        if (page.size < SNAPSHOT_LIST_PAGE) return;
      }
    };
    await collect("n:", () => true);
    await collect("b:", () => true);
    await collect("q:", (key, value) => {
      if (typeof value === "object" && value !== null && (value as Quarantine).until > now) return true;
      expired.push(key);
      return false;
    });
    await Promise.all(expired.map((key) => this.storage.delete(key)));
    return names;
  }

  // Claim a name, rename, or change the address behind the current one, in a
  // single call. `mailboxId` must already have been proven by the caller.
  // `claimBudget` is the caller's daily budget for taking names (global and per
  // source), checked and charged here only for a claim, rename or takeover.
  // When it is spent, or with `allowNewName: false`, a mailbox can still change
  // the address behind the name it already holds, but claiming, renaming and
  // taking over get "closed".
  async set(input: {
    name: string;
    mailboxId: string;
    address: string;
    allowNewName?: boolean;
    claimBudget?: ClaimBudget;
  }): Promise<SetResult> {
    const check = checkHandle(input.name, { allowReserved: true });
    if (!check.ok) return { ok: false, error: "invalid" };
    const name = check.handle;
    if (!isPlausibleArkAddress(input.address)) return { ok: false, error: "bad-address" };

    const { mailboxId, address } = input;
    const now = this.now();

    if (await this.storage.get<Banned>(bannedKey(mailboxId))) return { ok: false, error: "banned" };
    if (await this.storage.get<Blocked>(blockedKey(name))) return { ok: false, error: "reserved" };
    // Reserved: only the mailbox the configuration names may hold it.
    if (isReservedName(name) && this.reservedOwners[name] !== mailboxId) return { ok: false, error: "reserved" };

    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    const existing = await this.storage.get<NameRecord>(nameKey(name));
    const recent = this.recentChanges(m);

    // An alias is the admin's: nobody changes or takes it from the app, not
    // even the mailbox it was assigned to (that would tie it to the mailbox's
    // own name).
    if (existing?.alias) return { ok: false, error: "taken" };
    if (existing && existing.mailboxId !== mailboxId && !this.isAbandoned(existing)) {
      return { ok: false, error: "taken" };
    }

    if (existing && existing.mailboxId === mailboxId) {
      // Already this mailbox's name: at most the address changes.
      if (existing.address === address) {
        await this.touchRecord(existing);
        return { ok: true, action: "unchanged", name, address };
      }
      await this.putRecord({ ...existing, address, updatedAt: now, lastSeenAt: now });
      return { ok: true, action: "address-updated", name, address };
    }

    if (input.allowNewName === false) return { ok: false, error: "closed" };

    const q = await this.storage.get<Quarantine>(quarantineKey(name));
    const quarantined = q !== undefined && q.until > now;
    if (!existing && quarantined && q.mailboxId !== mailboxId) return { ok: false, error: "quarantined" };

    // Anything past the very first claim is a change and is limited.
    if (m && recent.length >= NAME_MAX_CHANGES) return { ok: false, error: "rate-limited" };

    const budgetWrites: Promise<unknown>[] = [];
    if (input.claimBudget) {
      await this.pruneDailyCounters();
      const claimKey = this.counterKey("claim", now);
      const claimCount = (await this.storage.get<number>(claimKey)) ?? 0;
      if (claimCount >= input.claimBudget.globalCap) return { ok: false, error: "closed" };

      let srcKey: string | undefined;
      let srcCount = 0;
      if (input.claimBudget.source && input.claimBudget.sourceCap !== undefined) {
        srcKey = this.counterKey(`src:${input.claimBudget.source}`, now);
        srcCount = (await this.storage.get<number>(srcKey)) ?? 0;
        if (srcCount >= input.claimBudget.sourceCap) return { ok: false, error: "closed" };
      }

      budgetWrites.push(this.storage.put(claimKey, claimCount + 1));
      if (srcKey !== undefined) budgetWrites.push(this.storage.put(srcKey, srcCount + 1));
    }

    const previousName = m?.name ?? null;
    const previous = previousName ? await this.storage.get<NameRecord>(nameKey(previousName)) : undefined;
    const photo = previous?.mailboxId === mailboxId ? previous.photo : undefined;
    // A takeover must not inherit the previous owner's picture.
    const droppedPhoto = existing && existing.mailboxId !== mailboxId ? existing.photo : undefined;
    const writes: Promise<unknown>[] = [
      ...budgetWrites,
      this.putRecord({
        name,
        mailboxId,
        address,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        ...(photo ? { photo } : {}),
      }),
      this.putMailbox(mailboxId, { name, changes: m ? [...recent, now] : [] }),
    ];
    if (q) writes.push(this.storage.delete(quarantineKey(name)));
    if (existing) {
      // A takeover of an abandoned name: the previous owner's mailbox just
      // stops owning it. No quarantine, it was already unclaimed by them.
      const old = await this.storage.get<MailboxRecord>(mailboxKey(existing.mailboxId));
      if (old && old.name === name) {
        writes.push(this.putMailbox(existing.mailboxId, { name: null, changes: old.changes }));
      }
    }
    if (previousName) {
      writes.push(
        this.storage.delete(nameKey(previousName)),
        this.storage.put(quarantineKey(previousName), {
          until: now + NAME_QUARANTINE_MS,
          mailboxId,
        } satisfies Quarantine),
      );
    }
    await Promise.all(writes);
    return { ok: true, action: m ? "renamed" : "claimed", name, address, ...(droppedPhoto ? { droppedPhoto } : {}) };
  }

  async release(mailboxId: string): Promise<ReleaseResult> {
    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    if (!m || !m.name) return { ok: false, error: "not-found" };
    const now = this.now();
    const droppedPhoto = (await this.storage.get<NameRecord>(nameKey(m.name)))?.photo;
    await Promise.all([
      this.storage.delete(nameKey(m.name)),
      this.storage.put(quarantineKey(m.name), { until: now + NAME_QUARANTINE_MS, mailboxId } satisfies Quarantine),
      // Keep the history of claims and renames, so claiming again stays limited.
      this.putMailbox(mailboxId, { name: null, changes: this.recentChanges(m) }),
    ]);
    return { ok: true, name: m.name, ...(droppedPhoto ? { droppedPhoto } : {}) };
  }

  // Also the weekly sign of life: reading your own name refreshes lastSeenAt.
  async mine(mailboxId: string): Promise<MineResult> {
    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    if (!m || !m.name) return null;
    const record = await this.storage.get<NameRecord>(nameKey(m.name));
    if (!record) return null;
    await this.touchRecord(record);
    // Changes past the window, or written before they were rounded, go here: one write each time, and none otherwise.
    const changes = this.recentChanges(m);
    if (changes.length !== m.changes.length || changes.some((t) => t !== weekOf(t))) await this.putMailbox(mailboxId, { ...m, changes });
    const signed = await this.certFor(record).catch((e: unknown) => {
      console.error("name cert failed", errText(e));
      return null;
    });
    return {
      ...(signed ? { cert: signed.cert, certKey: signed.key } : {}),
      name: record.name,
      address: record.address,
      lnAddress: record.lnAddress === true,
      ...(record.chatPubkey ? { chatPubkey: record.chatPubkey } : {}),
      ...(record.photo ? { photo: record.photo } : {}),
    };
  }

  // The registry's signature under a name and its chat key (nameCert.ts), for the
  // owner to show to whoever they pay. The key is made here on first use and never
  // leaves; the public half goes out with every answer, so there is nothing to
  // configure. One promise, because two calls could otherwise each make a key.
  private certKey: Promise<{ sign: CryptoKey; publicKey: string }> | null = null;

  private loadCertKey(): Promise<{ sign: CryptoKey; publicKey: string }> {
    this.certKey ??= (async () => {
      let stored = await this.storage.get<{ privateJwk: JsonWebKey; publicKey: string }>(CERT_KEY);
      if (!stored) {
        stored = await newCertKey();
        await this.storage.put(CERT_KEY, stored);
      }
      return { sign: await importCertKey(stored.privateJwk), publicKey: stored.publicKey };
    })().catch((e: unknown) => {
      this.certKey = null;
      throw e;
    });
    return this.certKey;
  }

  // What everybody checks a signed name with, published next to the names (publishNameSnapshot in index.ts).
  async certPublicKey(): Promise<string> {
    return (await this.loadCertKey()).publicKey;
  }

  private async certFor(record: NameRecord): Promise<{ cert: NameCert; key: string } | null> {
    if (!record.chatPubkey) return null;
    const { sign, publicKey } = await this.loadCertKey();
    const { name, address, chatPubkey } = record;
    return { cert: await signNameCert(sign, { name, address, chatPubkey, exp: certExpiry(this.now()) }), key: publicKey };
  }

  // Owner-only. `mailboxId` is proven and the key's signature checked by the
  // caller. A no-op when unchanged, so the app can re-publish on every unlock
  // without a storage write.
  async setChatPubkey(mailboxId: string, chatPubkey: string): Promise<SetChatPubkeyResult> {
    if (!/^[0-9a-f]{64}$/.test(chatPubkey)) return { ok: false, error: "invalid" };
    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    if (!m || !m.name) return { ok: false, error: "no-name" };
    const record = await this.storage.get<NameRecord>(nameKey(m.name));
    if (!record || record.mailboxId !== mailboxId) return { ok: false, error: "no-name" };
    if (record.chatPubkey === chatPubkey) return { ok: true, chatPubkey };
    await this.putRecord({ ...record, chatPubkey, updatedAt: this.now() });
    return { ok: true, chatPubkey };
  }

  // Owner-only opt-in/opt-out for the Lightning address. `mailboxId` must
  // already have been proven by the caller (same proveNameMailbox as `set`).
  // A no-op if already in that state, so a repeated toggle from a slow UI
  // doesn't burn a name-change-limit slot or anything else.
  async setLnAddress(mailboxId: string, enabled: boolean): Promise<SetLnAddressResult> {
    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    if (!m || !m.name) return { ok: false, error: "no-name" };
    const record = await this.storage.get<NameRecord>(nameKey(m.name));
    if (!record || record.mailboxId !== mailboxId) return { ok: false, error: "no-name" };
    if ((record.lnAddress === true) === enabled) return { ok: true, lnAddress: enabled };
    await this.putRecord({ ...record, lnAddress: enabled, updatedAt: this.now() });
    return { ok: true, lnAddress: enabled };
  }

  // Owner-only, `mailboxId` already proven. `photo: null` removes it, which is
  // never refused for a ban or a limit.
  async setPhoto(mailboxId: string, photo: string | null): Promise<SetPhotoResult> {
    if (photo !== null && !/^[0-9a-f]{32}$/.test(photo)) return { ok: false, error: "invalid" };
    const m = await this.storage.get<MailboxRecord>(mailboxKey(mailboxId));
    if (!m || !m.name) return { ok: false, error: "no-name" };
    const record = await this.storage.get<NameRecord>(nameKey(m.name));
    if (!record || record.mailboxId !== mailboxId) return { ok: false, error: "no-name" };
    const now = this.now();
    const { photo: old, ...rest } = record;
    if (photo !== null) {
      if (await this.storage.get(photoBanKey(mailboxId))) return { ok: false, error: "banned" };
      const cutoff = now - NAME_CHANGE_WINDOW_MS;
      const log = ((await this.storage.get<number[]>(photoLogKey(mailboxId))) ?? []).filter((t) => t > cutoff);
      if (log.length >= PHOTO_MAX_CHANGES) return { ok: false, error: "rate-limited" };
      await this.pruneDailyCounters();
      const dayKey = this.counterKey("photo", now);
      const today = (await this.storage.get<number>(dayKey)) ?? 0;
      if (today >= PHOTO_DAILY_CAP) return { ok: false, error: "closed" };
      await Promise.all([this.storage.put(dayKey, today + 1), this.storage.put(photoLogKey(mailboxId), [...log, now])]);
    } else if (!old) {
      return { ok: true, name: record.name };
    }
    await this.putRecord({ ...rest, ...(photo ? { photo } : {}), updatedAt: now });
    return { ok: true, name: record.name, ...(old ? { droppedPhoto: old } : {}) };
  }

  // Moderation: take the photo off a name and keep the name. `ban` stops the
  // holder's mailbox from uploading again.
  async adminRemovePhoto(
    raw: string,
    options: { ban?: boolean } = {},
  ): Promise<{ ok: true; droppedPhoto?: string } | { ok: false; error: "invalid" | "no-name" }> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { ok: false, error: "invalid" };
    const record = await this.storage.get<NameRecord>(nameKey(check.handle));
    if (!record) return { ok: false, error: "no-name" };
    const { photo, ...rest } = record;
    if (options.ban) await this.storage.put(photoBanKey(record.mailboxId), { at: this.now() });
    if (photo) await this.putRecord({ ...rest, updatedAt: this.now() });
    return { ok: true, ...(photo ? { droppedPhoto: photo } : {}) };
  }

  async adminUnbanPhoto(mailboxId: string): Promise<{ ok: boolean }> {
    return { ok: await this.storage.delete(photoBanKey(mailboxId)) };
  }

  // Read-only, used by the LNURL callback: is this name both taken and
  // opted in? Never touches lastSeenAt — a payer resolving the address is
  // not a sign of life from the owner.
  // `mailboxId` is who the payment is for at this moment: the ledger files the
  // invoice under it, so its receipts stay with this owner even if the name
  // later changes hands.
  async lnAddressTarget(raw: string): Promise<{ name: string; address: string; mailboxId: string } | null> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return null;
    const record = await this.storage.get<NameRecord>(nameKey(check.handle));
    if (!record || record.lnAddress !== true) return null;
    return { name: record.name, address: record.address, mailboxId: record.mailboxId };
  }

  private async touchRecord(record: NameRecord): Promise<void> {
    if (record.alias) return;
    const week = weekOf(this.now());
    if (record.lastSeenAt === week) return;
    await this.putRecord({ ...record, lastSeenAt: week });
  }

  // One-time use of an authorization. `hash` is the digest of the authorization
  // string; the first call for it succeeds and every later one, until it could no
  // longer pass the freshness check anyway, fails. With freshness this turns the
  // proof into a token that is good for one request in a few minutes, so a copy
  // that leaks (a log, a proxy) is dead as soon as the real request has used it.
  // The DO runs one request at a time, so the check and the write cannot race.
  async consumeProof(hash: string): Promise<boolean> {
    return (await this.consumeProofWithCap(hash)).ok;
  }

  async consumeProofWithCap(
    hash: string,
    writeCap?: number,
    // Which counter `writeCap` applies to.
    counter: "write" | "photo-try" = "write",
  ): Promise<{ ok: true } | { ok: false; reason: "replay" | "cap" }> {
    const now = this.now();
    const key = `p:${hash}`;
    const seen = await this.storage.get<number>(key);
    if (seen !== undefined && seen > now) return { ok: false, reason: "replay" };

    let writeKey: string | undefined;
    let writeCount = 0;
    if (writeCap !== undefined) {
      await this.pruneDailyCounters();
      writeKey = this.counterKey(counter, now);
      writeCount = (await this.storage.get<number>(writeKey)) ?? 0;
      if (writeCount >= writeCap) return { ok: false, reason: "cap" };
    }

    const writes: Promise<unknown>[] = [this.storage.put(key, now + NAME_PROOF_MEMORY_MS)];
    if (writeKey !== undefined) writes.push(this.storage.put(writeKey, writeCount + 1));

    await Promise.all(writes);
    // Keep the memory bounded: drop a few expired entries on every use.
    const page = await this.storage.list<number>({ prefix: "p:", limit: 50 });
    let dropped = 0;
    for (const [k, until] of page) {
      if (until <= now && dropped < 20) {
        await this.storage.delete(k);
        dropped++;
      }
    }
    return { ok: true };
  }

  // ---- admin -------------------------------------------------------------

  async adminGet(raw: string): Promise<{ record: NameRecord | null; blocked: boolean; abandoned: boolean }> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { record: null, blocked: false, abandoned: false };
    const record = (await this.storage.get<NameRecord>(nameKey(check.handle))) ?? null;
    const blocked = (await this.storage.get<Blocked>(blockedKey(check.handle))) !== undefined;
    return { record, blocked, abandoned: record ? this.isAbandoned(record) : false };
  }

  // Pages through the registry in name order. `after` is the last name of the
  // previous page.
  async adminList(options: { after?: string; limit?: number } = {}): Promise<{ names: NameRecord[]; next?: string }> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 500);
    const startAfter = options.after ? nameKey(options.after) : undefined;
    const page = await this.storage.list<NameRecord>({ prefix: "n:", limit: limit + 1, startAfter });
    const all = [...page.values()];
    const names = all.slice(0, limit);
    return { names, next: all.length > limit ? names[names.length - 1].name : undefined };
  }

  // Take a name away and block it for good, so neither the holder nor anyone
  // else can register it again. `ban` also bars the holder's mailbox from
  // registering anything.
  async adminRemove(
    raw: string,
    options: { ban?: boolean; reason?: string } = {},
  ): Promise<{ ok: true; removed: NameRecord | null } | { ok: false; error: "invalid" }> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { ok: false, error: "invalid" };
    const name = check.handle;
    const now = this.now();
    const record = (await this.storage.get<NameRecord>(nameKey(name))) ?? null;
    const writes: Promise<unknown>[] = [
      this.storage.put(blockedKey(name), { at: now, reason: options.reason } satisfies Blocked),
      this.storage.delete(quarantineKey(name)),
    ];
    if (record) {
      writes.push(this.storage.delete(nameKey(name)));
      const m = await this.storage.get<MailboxRecord>(mailboxKey(record.mailboxId));
      if (m && m.name === name) {
        writes.push(this.putMailbox(record.mailboxId, { name: null, changes: m.changes }));
      }
      if (options.ban) writes.push(this.storage.put(bannedKey(record.mailboxId), { at: now } satisfies Banned));
    }
    await Promise.all(writes);
    return { ok: true, removed: record };
  }

  // Point an extra name at an address, on behalf of a mailbox, without going
  // through that mailbox's single-name rule. Assigning again to an existing alias
  // just changes where it points. It will not overwrite a name an ordinary user
  // holds or one that is blocked: remove or unblock first, on purpose.
  // `lnAddress` lets an admin-assigned alias (e.g. "spendrr", "donate", or a
  // throwaway test name) opt into Lightning payments at creation time,
  // without the owner-proof `setLnAddress` needs — an alias has no owning
  // mailbox in the normal sense anyway (see the field's own comment on
  // NameRecord). Omitted or false keeps the previous behavior exactly.
  async adminAssign(input: {
    name: string;
    mailboxId: string;
    address: string;
    lnAddress?: boolean;
  }): Promise<
    | { ok: true; record: NameRecord }
    | { ok: false; error: "invalid" | "bad-address" | "bad-mailbox" | "taken" | "blocked" }
  > {
    const check = checkHandle(input.name, { allowReserved: true });
    if (!check.ok) return { ok: false, error: "invalid" };
    const name = check.handle;
    if (!isPlausibleArkAddress(input.address)) return { ok: false, error: "bad-address" };
    if (!/^[0-9a-f]{66}$/.test(input.mailboxId)) return { ok: false, error: "bad-mailbox" };
    if (await this.storage.get<Blocked>(blockedKey(name))) return { ok: false, error: "blocked" };
    const existing = await this.storage.get<NameRecord>(nameKey(name));
    if (existing && !existing.alias) return { ok: false, error: "taken" };
    const now = this.now();
    const record: NameRecord = {
      name,
      mailboxId: input.mailboxId,
      address: input.address,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastSeenAt: now,
      alias: true,
      ...(input.lnAddress !== undefined ? { lnAddress: input.lnAddress } : {}),
    };
    await Promise.all([this.putRecord(record), this.storage.delete(quarantineKey(name))]);
    return { ok: true, record };
  }

  async adminBlock(raw: string, reason?: string): Promise<{ ok: boolean }> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { ok: false };
    await this.storage.put(blockedKey(check.handle), { at: this.now(), reason } satisfies Blocked);
    return { ok: true };
  }

  async adminUnblock(raw: string): Promise<{ ok: boolean }> {
    const check = checkHandle(raw, { allowReserved: true });
    if (!check.ok) return { ok: false };
    await this.storage.delete(blockedKey(check.handle));
    return { ok: true };
  }

  async adminUnban(mailboxId: string): Promise<{ ok: boolean }> {
    return { ok: await this.storage.delete(bannedKey(mailboxId)) };
  }
}

// The slice of Durable Object state this uses, typed by hand like bump.ts
// (this project has no workers-types dependency).
interface NameState {
  storage: NameStorage;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const SNAPSHOT_LIST_PAGE = 1000;
// A full rebuild reads every name, block and quarantine. It happens when the
// object starts, after something was deleted, and otherwise at most this often:
// that only drops quarantines that have ended (harmless while they stay, such a
// name is just asked at the registry) and bounds the damage of a write path
// that ever bypasses the tracking below.
export const SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const SNAPSHOT_PREFIXES = ["n:", "b:", "q:"];
const snapshotName = (key: string): string | null =>
  SNAPSHOT_PREFIXES.some((p) => key.startsWith(p)) ? key.slice(2) : null;

// Tells the snapshot what was written to a name (`n:`), an admin block (`b:`) or
// a quarantine (`q:`). At the storage layer on purpose, so a new write path in
// the core cannot forget it. Called after the write, when a rebuild would see it.
function trackNameChanges(
  storage: NameStorage,
  on: { put: (name: string) => void; delete: () => void },
): NameStorage {
  return {
    get: (key) => storage.get(key),
    list: (options) => storage.list(options),
    async put(key, value) {
      await storage.put(key, value);
      const name = snapshotName(key);
      if (name !== null) on.put(name);
    },
    async delete(key) {
      const existed = await storage.delete(key);
      if (snapshotName(key) !== null) on.delete();
      return existed;
    },
  };
}

export class NameRegistry {
  private readonly core: NameRegistryCore;
  // The hashes the snapshot holds. A put only ever adds a name to the set, so it
  // is applied here and costs no rebuild (most puts are a sign of life or a
  // setting on a name already in it, and change nothing). A delete may remove
  // one, which only a rebuild can tell (hashes collide), so it marks the set
  // stale, and so does a put that lands while a rebuild is reading.
  private hashes: Set<number> | null = null;
  private stale = true;
  private rebuilding = false;
  private builtAt = 0;
  private lastSnapshotAt = 0;
  private bytes: Uint8Array | null = null;

  constructor(state: NameState, env: { RESERVED_NAME_OWNERS?: string } | null) {
    const tracked = trackNameChanges(state.storage, {
      put: (name) => {
        const hash = nameHash(name);
        if (this.rebuilding) this.stale = true;
        else if (this.hashes && !this.hashes.has(hash)) {
          this.hashes.add(hash);
          this.bytes = null;
        }
      },
      delete: () => {
        this.stale = true;
      },
    });
    this.core = new NameRegistryCore(tracked, Date.now, parseReservedOwners(env?.RESERVED_NAME_OWNERS));
  }

  private async snapshotBytes(): Promise<Uint8Array> {
    const now = Date.now();
    if (this.hashes === null || this.stale || now - this.builtAt > SNAPSHOT_MAX_AGE_MS) {
      // Cleared before reading: a write that lands meanwhile marks it again.
      this.stale = false;
      this.rebuilding = true;
      // Deleting the quarantines that have ended marks it stale again, so the
      // next call after one rebuilds once more and finds none.
      try {
        this.hashes = new Set((await this.core.snapshotNames()).map(nameHash));
      } catch (err) {
        this.stale = true;
        throw err;
      } finally {
        this.rebuilding = false;
      }
      this.builtAt = now;
      this.bytes = null;
    }
    this.bytes ??= encodeNameHashes(this.hashes);
    return this.bytes;
  }

  // Internal only: index.ts is the one caller, and has already validated and
  // authorised the request. It still re-checks types here since this is the
  // last line before storage.
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Not found" }, 404);
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (typeof parsed !== "object" || parsed === null) return json({ error: "Invalid body" }, 400);
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ error: "Invalid body" }, 400);
    }
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : null);
    const path = new URL(request.url).pathname;

    if (path === "/lookup") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.lookup(name));
    }
    if (path === "/snapshot") {
      // Taken before the copy is read, and strictly increasing: a copy started
      // later holds every write a copy started earlier does, so the publisher can
      // tell which of two overlapping publications is the newer one.
      const takenAt = (this.lastSnapshotAt = Math.max(Date.now(), this.lastSnapshotAt + 1));
      const certKey = await this.core.certPublicKey().catch(() => null);
      return new Response(await this.snapshotBytes(), {
        headers: {
          "content-type": NAME_SNAPSHOT_CONTENT_TYPE,
          [NAME_SNAPSHOT_TAKEN_HEADER]: String(takenAt),
          ...(certKey ? { [NAME_CERT_KEY_HEADER]: certKey } : {}),
        },
      });
    }
    if (path === "/set") {
      const name = str("name");
      const mailboxId = str("mailboxId");
      const address = str("address");
      if (name === null || mailboxId === null || address === null) return json({ error: "Invalid body" }, 400);
      let claimBudget: ClaimBudget | undefined;
      if (typeof body.claimBudget === "object" && body.claimBudget !== null) {
        const b = body.claimBudget as Record<string, unknown>;
        if (typeof b.globalCap === "number" && Number.isInteger(b.globalCap) && b.globalCap >= 1) {
          claimBudget = {
            globalCap: b.globalCap,
            ...(typeof b.source === "string" && /^[0-9a-f]{64}$/.test(b.source) ? { source: b.source } : {}),
            ...(typeof b.sourceCap === "number" && Number.isInteger(b.sourceCap) && b.sourceCap >= 1
              ? { sourceCap: b.sourceCap }
              : {}),
          };
        }
      }
      return json(
        await this.core.set({ name, mailboxId, address, allowNewName: body.allowNewName !== false, claimBudget }),
      );
    }
    if (path === "/release") {
      const mailboxId = str("mailboxId");
      if (mailboxId === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.release(mailboxId));
    }
    if (path === "/mine") {
      const mailboxId = str("mailboxId");
      if (mailboxId === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.mine(mailboxId));
    }
    if (path === "/ln-address/set") {
      const mailboxId = str("mailboxId");
      if (mailboxId === null || typeof body.enabled !== "boolean") return json({ error: "Invalid body" }, 400);
      return json(await this.core.setLnAddress(mailboxId, body.enabled));
    }
    if (path === "/chat/set") {
      const mailboxId = str("mailboxId");
      const chatPubkey = str("chatPubkey");
      if (mailboxId === null || chatPubkey === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.setChatPubkey(mailboxId, chatPubkey));
    }
    if (path === "/photo/set") {
      const mailboxId = str("mailboxId");
      const photo = str("photo");
      if (mailboxId === null || (photo === null && body.photo !== null)) return json({ error: "Invalid body" }, 400);
      return json(await this.core.setPhoto(mailboxId, photo));
    }
    if (path === "/ln-address/target") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.lnAddressTarget(name));
    }
    if (path === "/consume") {
      const hash = str("hash");
      if (hash === null || !/^[0-9a-f]{64}$/.test(hash)) return json({ error: "Invalid body" }, 400);
      const writeCap =
        typeof body.writeCap === "number" && Number.isInteger(body.writeCap) && body.writeCap >= 1
          ? body.writeCap
          : undefined;
      return json(await this.core.consumeProofWithCap(hash, writeCap, body.counter === "photo-try" ? "photo-try" : "write"));
    }
    // Admin routes. index.ts checks the admin token before forwarding here.
    if (path === "/admin/get") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminGet(name));
    }
    if (path === "/admin/list") {
      const after = str("after") ?? undefined;
      const limit = typeof body.limit === "number" ? body.limit : undefined;
      return json(await this.core.adminList({ after, limit }));
    }
    if (path === "/admin/remove") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(
        await this.core.adminRemove(name, { ban: body.ban === true, reason: str("reason") ?? undefined }),
      );
    }
    if (path === "/admin/assign") {
      const name = str("name");
      const mailboxId = str("mailboxId");
      const address = str("address");
      if (name === null || mailboxId === null || address === null) return json({ error: "Invalid body" }, 400);
      const lnAddress = typeof body.lnAddress === "boolean" ? body.lnAddress : undefined;
      return json(await this.core.adminAssign({ name, mailboxId, address, lnAddress }));
    }
    if (path === "/admin/block") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminBlock(name, str("reason") ?? undefined));
    }
    if (path === "/admin/unblock") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminUnblock(name));
    }
    if (path === "/admin/photo-remove") {
      const name = str("name");
      if (name === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminRemovePhoto(name, { ban: body.ban === true }));
    }
    if (path === "/admin/photo-unban") {
      const mailboxId = str("mailboxId");
      if (mailboxId === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminUnbanPhoto(mailboxId));
    }
    if (path === "/admin/unban") {
      const mailboxId = str("mailboxId");
      if (mailboxId === null) return json({ error: "Invalid body" }, 400);
      return json(await this.core.adminUnban(mailboxId));
    }
    return json({ error: "Not found" }, 404);
  }
}
