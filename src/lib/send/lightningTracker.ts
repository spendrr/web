// What the app knows about its outgoing Lightning payments that have no verdict yet: it refuses a second identical
// one and says once how each ended. Restores unfinished records from localStorage on first use for a wallet, and is
// fed by the history the Dashboard already reads. Pure: no wallet calls.
//
// A payment is judged by its movement. bark reports a failed send as "unknown" and deletes its checkpoint, so the
// movement is the only record of what happened. A missing movement never means "failed".
import type { Movement } from "@secondts/bark";
import { normalizeDestination } from "./destination";
import {
  readLightningPending,
  removeLightningPending,
  setLightningPendingHash,
} from "./lightningPending";

const LIGHTNING_SEND_SUBSYSTEM = "bark.lightning_send";

// How long after the pay call ended a payment without a verdict may still be without a movement before it is
// forgotten. Every history read follows a sync, which drives any send bark kept and gives it a movement.
export const NO_MOVEMENT_RELEASE_MS = 60_000;

export type LightningOutcome =
  | { kind: "sent" }
  | { kind: "pending" }
  // `returned` is false when the coins had to be exited: the money has not simply come back.
  | { kind: "failed"; returned: boolean };

export function lightningOutcome(m: Movement): LightningOutcome {
  if (m.status === "successful") return { kind: "sent" };
  if (m.status === "failed" || m.status === "canceled") return { kind: "failed", returned: m.exitedVtxoIds.length === 0 };
  return { kind: "pending" };
}

export function movementAmountSats(m: Movement): number {
  return Math.abs(m.intendedBalanceSats);
}

export function isPendingLightningSend(m: Movement): boolean {
  return m.subsystemName === LIGHTNING_SEND_SUBSYSTEM && m.status === "pending";
}

export interface LightningTarget {
  movementId?: number;
  paymentHash?: string;
  // BOLT12: the only thing known about a payment whose call returned no payment hash.
  offer?: string;
  amountSats?: number;
  // When the pay call was issued. An older movement that has already ended belongs to an earlier attempt.
  since: number;
}

export function findLightningMovement(history: Movement[], target: LightningTarget): Movement | null {
  const sends = history.filter((m) => m.subsystemName === LIGHTNING_SEND_SUBSYSTEM);
  if (target.movementId !== undefined) return sends.find((m) => m.id === target.movementId) ?? null;
  const fresh = (m: Movement) => Date.parse(m.createdAt) >= target.since;
  if (target.paymentHash !== undefined) {
    const matches = sends.filter((m) => m.paymentHash === target.paymentHash && (m.status === "pending" || fresh(m)));
    return matches.sort((a, b) => b.id - a.id)[0] ?? null;
  }
  if (target.offer !== undefined) {
    const offer = normalizeRecipient(target.offer);
    const matches = sends.filter(
      (m) =>
        m.lightningOffer !== undefined &&
        normalizeRecipient(m.lightningOffer) === offer &&
        fresh(m) &&
        (target.amountSats === undefined || movementAmountSats(m) === target.amountSats),
    );
    // Two candidates: which one is ours is a guess.
    return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

export function normalizeRecipient(input: string): string {
  return normalizeDestination(input).replace(/^\u20bf/, "").toLowerCase();
}

// Who is being paid and how much, as far as it is known.
export interface LightningIdentity {
  // Everything that names the recipient: what the user entered, the invoice, the offer.
  keys: string[];
  // An invoice can be paid only once, so it matches whatever the amount says.
  invoice?: string;
  amountSats?: number;
}

export function lightningIdentity(parts: {
  recipient?: string;
  invoice?: string;
  offer?: string;
  amountSats?: number;
}): LightningIdentity {
  const keys = [parts.recipient, parts.invoice, parts.offer]
    .filter((k): k is string => k !== undefined && k !== "")
    .map(normalizeRecipient);
  return {
    keys,
    ...(parts.invoice !== undefined ? { invoice: normalizeRecipient(parts.invoice) } : {}),
    ...(parts.amountSats !== undefined ? { amountSats: parts.amountSats } : {}),
  };
}

function samePayment(a: LightningIdentity, b: LightningIdentity): boolean {
  if (a.invoice !== undefined && a.invoice === b.invoice) return true;
  if (!a.keys.some((k) => b.keys.includes(k))) return false;
  return a.amountSats === undefined || b.amountSats === undefined || a.amountSats === b.amountSats;
}

export interface TrackedPayment extends LightningTarget, LightningIdentity {
  // bark is known to hold the payment. Such an entry ends only with its movement.
  inProgress: boolean;
  // When the pay call ended; unset while it still runs in the worker.
  callEndedAt?: number;
  // Matching record in lightningPending.ts, removed when this entry is announced or released.
  pendingId?: string;
}

export type LightningAnnouncement =
  | { kind: "sent"; amountSats: number }
  | { kind: "failed"; amountSats: number; returned: boolean };

const finishedKey = (movementId: number, paymentHash: string | undefined) => `${movementId}:${paymentHash ?? ""}`;

export function createLightningTracker() {
  let owner: string | null = null;
  let entries: TrackedPayment[] = [];
  // Movements already reported, so a read made before the verdict cannot bring one back.
  let finished = new Set<string>();
  let holds = 0;

  // Everything here belongs to one wallet. Restores persisted unfinished payments for that wallet on first use;
  // records belonging to other wallets are ignored, never deleted.
  const forWallet = (fingerprint: string, now: number = Date.now()) => {
    if (fingerprint === owner) return;
    owner = fingerprint;
    entries = readLightningPending(fingerprint).map((r) => ({
      ...lightningIdentity({
        recipient: r.recipient,
        invoice: r.invoice,
        offer: r.offer,
        amountSats: r.amountSats,
      }),
      ...(r.paymentHash !== undefined ? { paymentHash: r.paymentHash } : {}),
      ...(r.offer !== undefined ? { offer: r.offer } : {}),
      since: r.since,
      inProgress: false,
      callEndedAt: now,
      pendingId: r.id,
    }));
    finished = new Set();
  };

  return {
    isInFlight(fingerprint: string, wanted: LightningIdentity): boolean {
      forWallet(fingerprint);
      return entries.some((e) => samePayment(e, wanted));
    },

    // While pay() follows a payment it reports the result itself, so no new movement is picked up from history.
    hold(): () => void {
      holds++;
      let held = true;
      return () => {
        if (held) holds--;
        held = false;
      };
    },

    // pay() gave up waiting (or never learned the verdict): the outcome is announced from here.
    track(fingerprint: string, payment: TrackedPayment): void {
      forWallet(fingerprint);
      entries = entries.filter((e) => payment.movementId === undefined || e.movementId !== payment.movementId);
      entries.push(payment);
    },

    // pay() reported the outcome itself.
    finish(fingerprint: string, movementId: number, paymentHash: string | undefined): void {
      forWallet(fingerprint);
      finished.add(finishedKey(movementId, paymentHash));
      entries = entries.filter((e) => {
        if (e.movementId !== movementId) return true;
        if (e.pendingId !== undefined) removeLightningPending(e.pendingId);
        return false;
      });
    },

    observe(fingerprint: string, history: Movement[], now: number): LightningAnnouncement[] {
      forWallet(fingerprint, now);
      const announcements: LightningAnnouncement[] = [];
      entries = entries.filter((entry) => {
        const m = findLightningMovement(history, entry);
        if (!m) {
          const keep =
            entry.inProgress || entry.callEndedAt === undefined || now - entry.callEndedAt < NO_MOVEMENT_RELEASE_MS;
          if (!keep && entry.pendingId !== undefined) removeLightningPending(entry.pendingId);
          return keep;
        }
        entry.movementId = m.id;
        entry.paymentHash = m.paymentHash;
        entry.inProgress = true;
        const outcome = lightningOutcome(m);
        if (outcome.kind === "pending") {
          if (entry.pendingId !== undefined && m.paymentHash !== undefined) {
            setLightningPendingHash(entry.pendingId, m.paymentHash);
          }
          return true;
        }
        if (entry.pendingId !== undefined) removeLightningPending(entry.pendingId);
        const key = finishedKey(m.id, m.paymentHash);
        if (!finished.has(key)) {
          finished.add(key);
          const amountSats = movementAmountSats(m);
          announcements.push(outcome.kind === "sent" ? { kind: "sent", amountSats } : { ...outcome, amountSats });
        }
        return false;
      });
      if (holds > 0) return announcements;
      // Pending sends this app run did not start, or forgot with a reload.
      for (const m of history) {
        if (!isPendingLightningSend(m) || finished.has(finishedKey(m.id, m.paymentHash))) continue;
        if (entries.some((e) => e.movementId === m.id)) continue;
        entries.push({
          ...lightningIdentity({
            invoice: m.lightningInvoice,
            offer: m.lightningOffer,
            amountSats: movementAmountSats(m),
          }),
          movementId: m.id,
          paymentHash: m.paymentHash,
          since: Date.parse(m.createdAt),
          inProgress: true,
        });
      }
      return announcements;
    },
  };
}

export const lightningPayments = createLightningTracker();
