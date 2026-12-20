// Is the @name still the one the merchant confirmed? A released name can be taken by somebody else after a while, and
// the till would go on paying it. An answer that could not be had is not a change: the invoice request fails on its own.
import type { LookupOutcome } from "../names/names";

export function ownerChanged(found: LookupOutcome, confirmedAddress: string): boolean {
  if (found.kind === "error") return false;
  if (found.kind === "absent") return true;
  return !found.lnAddress || found.address !== confirmedAddress;
}
