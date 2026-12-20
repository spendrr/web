// Which @name the till's money goes to, from what the merchant typed. Only this wallet's own domain: the till asks
// spendrr.app for every invoice, so keeping just the part before the "@" of a foreign address would pay whoever
// holds that name here.
import { NAME_DOMAIN, normalizeHandle } from "../names/handle";

export type PosName = { ok: true; name: string } | { ok: false; problem: "empty" | "foreign" };

export function parsePosName(raw: string): PosName {
  const [name, domain, ...rest] = normalizeHandle(raw).split("@");
  if (rest.length > 0 || (domain !== undefined && domain !== NAME_DOMAIN)) return { ok: false, problem: "foreign" };
  return name ? { ok: true, name } : { ok: false, problem: "empty" };
}
