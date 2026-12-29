// Who a payment was with, as far as this wallet knows by itself: the @name it paid, the Spendrr user who told us it was
// them (payerNotes.ts), or the contact whose chat note matches the payment (chat/arrived.ts). Nothing in a receipt says
// who sent it, so one with neither has nobody, and so has one from a contact with no name we can vouch for: the name in
// a Nostr profile is theirs to write.
import type { Movement } from "@secondts/bark";
import type { Contact } from "../chat/chatClient";
import type { ChatPaymentInfo } from "../chat/chatHistory";
import { formatAddressValue } from "../send/movementAddress";
import { nameForAny, nameForPayment } from "./namePins";
import type { Payer } from "./payerNotes";

export interface PaymentPerson {
  // What the row says: the user's own name for them, else the registered "@name".
  title: string;
  // The registered name, for "name@spendrr.app".
  handle?: string;
  // The avatar is a checksum of an address. For money that went out it is drawn from where it actually went, never
  // from what the name points at today; undefined when the record does not say.
  seed?: string;
  // Their conversation, when there is one to open.
  peer?: string;
  // A name for the Send form, which resolves it again and warns when its address has changed. That warning needs an
  // address this wallet has paid before (namePins.ts), so only a payment that went out offers it: the name of someone
  // who paid us may belong to somebody else by now, and their conversation pays the right one.
  payTo?: string;
}

type Paid = Pick<Movement, "sentToAddresses" | "effectiveBalanceSats" | "intendedBalanceSats" | "createdAt" | "status">;

export function isOutgoing(m: Pick<Movement, "effectiveBalanceSats" | "intendedBalanceSats" | "status">): boolean {
  // A failed or canceled movement moved nothing, so its direction is the attempted one.
  const failed = m.status === "failed" || m.status === "canceled";
  return (failed ? m.intendedBalanceSats : m.effectiveBalanceSats) < 0;
}

export function paymentPerson(
  m: Paid,
  note: ChatPaymentInfo | undefined,
  contacts: Readonly<Record<string, Contact>>,
  storage?: Storage,
  // Who left us an envelope for this payment (payerNotes.ts).
  payer?: Payer,
): PaymentPerson | null {
  const outgoing = isOutgoing(m);
  const noted = note ? contacts[note.peer] : undefined;
  const open = (c: Contact | undefined) => (c && c.accepted && !c.blocked ? c.pubkey : undefined);

  if (!outgoing) {
    if (payer) {
      const known = contacts[payer.chatPubkey];
      const title = known?.nickname ?? `@${payer.name}`;
      return { title, handle: payer.name, seed: payer.address, peer: open(known) };
    }
    const title = noted && titleOf(noted.nickname, noted.name);
    if (!noted || !title) return null;
    return { title, handle: noted.name, seed: noted.address ?? `nostr:${noted.pubkey}`, peer: open(noted) };
  }

  const paidTo = m.sentToAddresses.map(formatAddressValue).find((a) => /^t?ark1/i.test(a));
  const paidName = nameForPayment(m, storage);
  const contact = noted ?? contactAt(paidTo, paidName, contacts);
  const name = paidName ?? contact?.name;
  const title = titleOf(contact?.nickname, name);
  if (!title) return null;
  // Only a name matched by the address in the payment's own record, which is then the address Send compares with. A
  // name guessed from the amount and the time may have been paid somewhere else since, and nothing would warn.
  const again = nameForAny(m.sentToAddresses, storage);
  return { title, handle: name, seed: paidTo, peer: open(contact), payTo: again ? `@${again}` : undefined };
}

// A contact by the address the money went to: a name can move to somebody else, the address cannot. Two names may
// point at one address; then it is the one that was paid, or nobody.
function contactAt(address: string | undefined, name: string | null, contacts: Readonly<Record<string, Contact>>): Contact | undefined {
  if (!address) return undefined;
  const there = Object.values(contacts).filter((c) => c.address === address);
  return there.length > 1 ? there.find((c) => c.name === name) : there[0];
}

const titleOf = (nickname: string | undefined, name: string | undefined) => nickname ?? (name ? `@${name}` : undefined);
