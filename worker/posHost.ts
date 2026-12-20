// pos.spendrr.app is a static site of its own (pos/wrangler.toml) with a few paths routed here. Only what the till
// uses is answered on that host, all of it public reads, so a script on the till origin can write nothing.
export const POS_HOST = "pos.spendrr.app";

const ALLOWED = [
  /^\/api\/names\/[^/]+$/,
  /^\/api\/lnurlp\/[^/]+\/cb$/,
  /^\/api\/lnurlp\/verify\/[0-9a-f]{64}$/,
  /^\/api\/price\/simple$/,
];

export function posHostRefuses(url: URL, method: string): boolean {
  if (url.hostname !== POS_HOST) return false;
  return !((method === "GET" || method === "HEAD") && ALLOWED.some((path) => path.test(url.pathname)));
}
