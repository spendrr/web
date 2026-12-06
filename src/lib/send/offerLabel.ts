// A human label for a BOLT12 offer, read from the offer itself (no network):
// its issuer, else its description. Both are written by whoever made the offer,
// so this is a name to recognise a saved offer by, never a verified identity.
//
// An offer is bech32 without a checksum ("lno1" + 5-bit data, optionally split
// with "+" and whitespace) carrying a TLV stream; offer_description is type 10
// and offer_issuer type 18 (BOLT 12). Anything malformed gives null.
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const TYPE_DESCRIPTION = 10;
const TYPE_ISSUER = 18;
const MAX_LABEL = 48;

function offerBytes(offer: string): Uint8Array | null {
  const v = offer.replace(/\+\s*/g, "").trim().toLowerCase();
  if (!v.startsWith("lno1")) return null;
  const data = v.slice(4);
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const c of data) {
    const d = CHARSET.indexOf(c);
    if (d < 0) return null;
    acc = (acc << 5) | d;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

// BigSize (BOLT 1); null when it runs past the end or is too big to matter here.
function bigSize(b: Uint8Array, at: number): [value: number, next: number] | null {
  if (at >= b.length) return null;
  const first = b[at];
  if (first < 0xfd) return [first, at + 1];
  const len = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  if (len === 8 || at + 1 + len > b.length) return null;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[at + 1 + i];
  return [v, at + 1 + len];
}

function clean(raw: string): string | null {
  // Control and bidi-override characters out, whitespace folded, length capped.
  const s = raw
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  return s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1)}…` : s;
}

export function offerLabel(offer: string): string | null {
  const b = offerBytes(offer);
  if (!b) return null;
  let at = 0;
  let description: string | null = null;
  let issuer: string | null = null;
  while (at < b.length) {
    const type = bigSize(b, at);
    if (!type) return issuer ?? description;
    const len = bigSize(b, type[1]);
    if (!len) return issuer ?? description;
    const start = len[1];
    const end = start + len[0];
    if (end > b.length) return issuer ?? description;
    if (type[0] === TYPE_DESCRIPTION || type[0] === TYPE_ISSUER) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(start, end));
      } catch {
        return null;
      }
      if (type[0] === TYPE_ISSUER) issuer = clean(text);
      else description = clean(text);
    }
    at = end;
  }
  return issuer ?? description;
}
