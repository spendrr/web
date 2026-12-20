// What dist/_headers should make Cloudflare send for a path, so verify-deploy.mjs
// can compare it with what is really served.

// The ones that bound what a served page or worker may do.
export const SECURITY_HEADERS = [
  "content-security-policy",
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
];

export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim().split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      rules.push({ matches: new RegExp(`^${pattern.join(".*")}$`), ops: [] });
      continue;
    }
    const body = line.trim();
    if (body.startsWith("!")) {
      rules.at(-1).ops.push({ name: body.slice(1).trim().toLowerCase() });
    } else {
      const colon = body.indexOf(":");
      rules.at(-1).ops.push({ name: body.slice(0, colon).trim().toLowerCase(), value: body.slice(colon + 1).trim() });
    }
  }
  return rules;
}

// Rules apply top to bottom: "! Name" drops what rules above set, and a header
// set by two rules is sent with both values.
export function expectedHeaders(rules, path) {
  const out = new Map();
  for (const rule of rules) {
    if (!rule.matches.test(path)) continue;
    for (const { name, value } of rule.ops) {
      if (value === undefined) out.delete(name);
      else out.set(name, out.has(name) ? `${out.get(name)}, ${value}` : value);
    }
  }
  return out;
}

// `served` is a fetch Headers object (or anything with the same get()).
export function headerProblems(rules, path, served) {
  const expected = expectedHeaders(rules, path);
  const problems = [];
  for (const name of SECURITY_HEADERS) {
    const want = expected.get(name) ?? null;
    const got = served.get(name);
    if (got !== want) problems.push(`${path}: header ${name}: served ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
  return problems;
}
