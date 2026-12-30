// Unfinished outgoing Lightning payments kept in localStorage across a page reload, so a second attempt to pay the
// same Lightning address, LNURL, BIP 353 name, offer or invoice is refused before any new invoice is fetched.
//
// Untrusted input: any script on the page can modify localStorage. Records read here may only refuse a payment; they
// must never decide where money goes, fill in a form, or be shown to the user.
export const LIGHTNING_PENDING_KEY = "btc-wallet-ln-pending";

const PAYMENT_HASH_RE = /^[0-9a-f]{64}$/i;

export interface PendingLightningRecord {
  id: string;
  fingerprint: string;
  recipient?: string;
  invoice?: string;
  offer?: string;
  paymentHash?: string;
  amountSats?: number;
  since: number;
}

export type NewPendingLightningRecord = Omit<PendingLightningRecord, "id">;

let nextId = 0;

function makeId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fall back when randomUUID is unavailable.
  }
  return `${Date.now()}-${++nextId}-${Math.random().toString(36).slice(2)}`;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function parseRecord(raw: unknown): PendingLightningRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.id) || !isNonEmptyString(r.fingerprint)) return null;
  if (r.recipient !== undefined && !isNonEmptyString(r.recipient)) return null;
  if (r.invoice !== undefined && !isNonEmptyString(r.invoice)) return null;
  if (r.offer !== undefined && !isNonEmptyString(r.offer)) return null;
  if ((r.invoice === undefined) === (r.offer === undefined)) return null;
  if (r.paymentHash !== undefined && (!isNonEmptyString(r.paymentHash) || !PAYMENT_HASH_RE.test(r.paymentHash))) {
    return null;
  }
  if (r.amountSats !== undefined && (typeof r.amountSats !== "number" || !Number.isSafeInteger(r.amountSats) || r.amountSats <= 0)) {
    return null;
  }
  if (typeof r.since !== "number" || !Number.isFinite(r.since) || r.since < 0) return null;
  return {
    id: r.id,
    fingerprint: r.fingerprint,
    ...(r.recipient !== undefined ? { recipient: r.recipient } : {}),
    ...(r.invoice !== undefined ? { invoice: r.invoice } : {}),
    ...(r.offer !== undefined ? { offer: r.offer } : {}),
    ...(r.paymentHash !== undefined ? { paymentHash: r.paymentHash.toLowerCase() } : {}),
    ...(r.amountSats !== undefined ? { amountSats: r.amountSats } : {}),
    since: r.since,
  };
}

function readAll(storage?: Storage): PendingLightningRecord[] {
  const store = storage ?? defaultStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(LIGHTNING_PENDING_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PendingLightningRecord[] = [];
    for (const item of parsed) {
      const record = parseRecord(item);
      if (record !== null) out.push(record);
    }
    return out;
  } catch {
    return [];
  }
}

function writeAll(records: PendingLightningRecord[], storage?: Storage): boolean {
  const store = storage ?? defaultStorage();
  if (!store) return false;
  try {
    if (records.length === 0) {
      store.removeItem(LIGHTNING_PENDING_KEY);
    } else {
      store.setItem(LIGHTNING_PENDING_KEY, JSON.stringify(records));
    }
    return true;
  } catch {
    return false;
  }
}

/** Validated pending Lightning records belonging to `fingerprint`. Records of other wallets are ignored, not deleted. */
export function readLightningPending(fingerprint: string, storage?: Storage): PendingLightningRecord[] {
  if (!isNonEmptyString(fingerprint)) return [];
  return readAll(storage).filter((r) => r.fingerprint === fingerprint);
}

/** Persists a pending Lightning record synchronously. Returns its id, or null if storage is unavailable/full. */
export function addLightningPending(input: NewPendingLightningRecord, storage?: Storage): string | null {
  const record = parseRecord({
    id: makeId(),
    fingerprint: input.fingerprint,
    ...(input.recipient?.trim() ? { recipient: input.recipient } : {}),
    ...(input.invoice?.trim() ? { invoice: input.invoice } : {}),
    ...(input.offer?.trim() ? { offer: input.offer } : {}),
    ...(input.paymentHash && PAYMENT_HASH_RE.test(input.paymentHash) ? { paymentHash: input.paymentHash } : {}),
    ...(input.amountSats !== undefined ? { amountSats: input.amountSats } : {}),
    since: input.since,
  });
  if (!record) return null;
  const records = readAll(storage);
  records.push(record);
  return writeAll(records, storage) ? record.id : null;
}

/** Attaches a newly learned payment hash to an existing pending record without touching its entered amount. */
export function setLightningPendingHash(id: string, paymentHash: string, storage?: Storage): void {
  if (!isNonEmptyString(id) || !isNonEmptyString(paymentHash) || !PAYMENT_HASH_RE.test(paymentHash)) return;
  const normalized = paymentHash.toLowerCase();
  const records = readAll(storage);
  const target = records.find((r) => r.id === id);
  if (!target || target.paymentHash === normalized) return;
  target.paymentHash = normalized;
  writeAll(records, storage);
}

/** Removes one pending Lightning record by id. */
export function removeLightningPending(id: string, storage?: Storage): void {
  if (!isNonEmptyString(id)) return;
  const records = readAll(storage);
  const next = records.filter((r) => r.id !== id);
  if (next.length === records.length) return;
  writeAll(next, storage);
}
