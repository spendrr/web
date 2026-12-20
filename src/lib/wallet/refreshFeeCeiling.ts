// A ceiling on what a refresh may cost, enforced on the wire. bark signs whatever the Ark server's fee table says, with
// no maximum of its own, and since 0.9.1 it also does so by itself during sync(), outside every check of this app. So the
// wallet worker's fetch guard (walletWorkerGuard.ts) looks at both requests a refresh can leave through, whoever made
// them. Two layers:
//
// - GetArkInfo: a fee table under which ANY refresh bark could plan might cost more than the ceiling is passed to bark
//   with max_round_amount = 0 ("rounds disabled"). bark then plans no refresh at all, before it derives a key for one.
//   The test prices the table the way bark does (feeTableWithinCeiling), so a table that passes here never produces a
//   request the check below refuses.
// - SubmitRoundParticipation / SubmitPayment: the fee actually being signed (input coins minus outputs) must be within
//   the ceiling, else the request never leaves. This one is the enforcement; it fails closed.
//
// bark derives and stores a key index before it sends a refresh, and it retries a refused one on every block. So a
// refusal is also latched: every later GetArkInfo answer disables rounds until the fee table changes or the wallet is
// opened again, and the worker reconnects bark after a refusal so it takes that answer at once (walletWorkerImpl.ts).
//
// Nothing else is ever touched: sends, exits, claims and receives use other requests. There is no override.
//
// Pure apart from the coin lookup; no SDK import (the guard installs before the SDK is evaluated).

export const REFRESH_FEE_MAX_PPM = 10_000; // 1 % of the inputs
export const REFRESH_FEE_FLOOR_SATS = 300; // allowed whatever the size of the coins

export const REFRESH_FEE_TOO_HIGH = "REFRESH_FEE_TOO_HIGH";
// Stopped on the fee table alone, before bark was called: no key index was used.
export const REFRESH_FEE_TOO_HIGH_EARLY = `${REFRESH_FEE_TOO_HIGH}:early`;

export function maxRefreshFeeSats(inputSats: bigint): bigint {
  const share = (inputSats * BigInt(REFRESH_FEE_MAX_PPM)) / 1_000_000n;
  const floor = BigInt(REFRESH_FEE_FLOOR_SATS);
  return share > floor ? share : floor;
}

// --- protobuf / gRPC-web ----------------------------------------------------------------------------------------------

interface Field {
  no: number;
  wire: number;
  int: bigint;
  bytes: Uint8Array;
}

const EMPTY = new Uint8Array(0);

// Throws on anything it cannot read completely.
function fields(buf: Uint8Array): Field[] {
  let at = 0;
  const varint = (): bigint => {
    let out = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= buf.length) break;
      const byte = buf[at++];
      out |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return BigInt.asUintN(64, out);
    }
    throw new Error("bad varint");
  };
  const take = (n: number): Uint8Array => {
    if (n < 0 || at + n > buf.length) throw new Error("truncated message");
    const out = buf.subarray(at, at + n);
    at += n;
    return out;
  };
  const out: Field[] = [];
  while (at < buf.length) {
    const key = varint();
    const no = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) out.push({ no, wire, int: varint(), bytes: EMPTY });
    else if (wire === 2) out.push({ no, wire, int: 0n, bytes: take(Number(varint())) });
    else if (wire === 1) out.push({ no, wire, int: 0n, bytes: take(8) });
    else if (wire === 5) out.push({ no, wire, int: 0n, bytes: take(4) });
    else throw new Error("unknown wire type");
  }
  return out;
}

function pick(list: Field[], no: number, wire: number): Field[] {
  const found = list.filter((f) => f.no === no);
  if (found.some((f) => f.wire !== wire)) throw new Error("unexpected wire type");
  return found;
}

// The one message of a unary gRPC-web body, and whatever follows it (the trailers frame of a response).
function firstFrame(body: Uint8Array): { message: Uint8Array; rest: Uint8Array } {
  if (body.length < 5 || body[0] !== 0) throw new Error("no uncompressed message frame");
  const length = new DataView(body.buffer, body.byteOffset + 1, 4).getUint32(0);
  if (5 + length > body.length) throw new Error("truncated frame");
  return { message: body.subarray(5, 5 + length), rest: body.subarray(5 + length) };
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export type RefreshRpc = "SubmitRoundParticipation" | "SubmitPayment";

export function parseRefreshRequest(rpc: RefreshRpc, body: Uint8Array): { inputIds: string[]; outputSats: bigint } {
  const { message, rest } = firstFrame(body);
  if (rest.length !== 0) throw new Error("trailing bytes");
  const top = fields(message);
  // The deprecated offboard list would be value leaving that this does not count; bark sends it empty.
  if (rpc === "SubmitPayment" && top.some((f) => f.no === 4)) throw new Error("offboard requests in a refresh");
  const inputIds = pick(top, 2, 2).map((input) => {
    const id = pick(fields(input.bytes), 1, 2);
    if (id.length !== 1 || id[0].bytes.length !== 36) throw new Error("bad input id");
    return hex(id[0].bytes);
  });
  if (inputIds.length === 0 || new Set(inputIds).size !== inputIds.length) throw new Error("bad input list");
  let outputSats = 0n;
  for (const output of pick(top, 3, 2)) {
    let request = fields(output.bytes);
    // SignedVtxoRequest wraps the VtxoRequest.
    if (rpc === "SubmitPayment") {
      const inner = pick(request, 1, 2);
      if (inner.length !== 1) throw new Error("bad output");
      request = fields(inner[0].bytes);
    }
    const amount = pick(request, 1, 0);
    if (amount.length !== 1) throw new Error("bad output amount");
    outputSats += amount[0].int;
  }
  return { inputIds, outputSats };
}

// --- The coins ---------------------------------------------------------------------------------------------------------

// The amount of a stored coin: bark 0.9.3 keeps the VTXO as hex of its wire encoding under JSON `data`, which starts
// with a u16 version (1 or 2) and the amount as a u64, both little endian.
export function amountOfStoredVtxo(record: unknown): bigint {
  const { data } = record as { data: ArrayLike<number> };
  const { vtxo } = JSON.parse(new TextDecoder().decode(Uint8Array.from(data))) as { vtxo: unknown };
  if (typeof vtxo !== "string" || !/^0[12]00[0-9a-f]{16}/i.test(vtxo)) throw new Error("unknown vtxo encoding");
  let amount = 0n;
  for (let i = 7; i >= 0; i--) amount = (amount << 8n) | BigInt(parseInt(vtxo.slice(4 + 2 * i, 6 + 2 * i), 16));
  return amount;
}

const VTXO_STORE = "bark.v1.2";

// Read straight from bark's own store: the guard runs inside a wallet call, so it cannot ask the wallet. The connection
// is closed at once, bark upgrades the database when it adds a store.
export async function readVtxoAmounts(dbName: string, ids: readonly string[]): Promise<bigint[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.onversionchange = () => db.close();
  try {
    const store = db.transaction(VTXO_STORE, "readonly").objectStore(VTXO_STORE);
    const records = await Promise.all(
      ids.map(
        (id) =>
          new Promise<unknown>((resolve, reject) => {
            const req = store.get(id);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          }),
      ),
    );
    return records.map(amountOfStoredVtxo);
  } finally {
    db.close();
  }
}

// --- The fee table ------------------------------------------------------------------------------------------------------

// ArkInfo.fees.refresh (field 18, then 3) as bytes.
function refreshFeeTable(arkInfo: Uint8Array): Field | undefined {
  const fees = pick(fields(arkInfo), 18, 2).at(-1);
  return fees && pick(fields(fees.bytes), 3, 2).at(-1);
}

// Whether bark's refresh fee, base + ceil(sum of amount * ppm of the coin's row / 1e6) (ark::fees::RefreshFees), stays
// within maxRefreshFeeSats for every possible set of coins. Every row counts, not only the ones near expiry: bark adds
// coins far from expiry to a refresh (at the exit depth limit, too small to exit), priced by the far rows. The fee of
// coins worth X in total is at most base + ceil(X * P / 1e6), P the highest ppm of the table, so the table is fine
// exactly when that bound is within max(300, floor(X / 100)) for every X.
export function feeTableWithinCeiling(baseSats: bigint, ppms: readonly bigint[]): boolean {
  const maxPpm = ppms.reduce((a, b) => (b > a ? b : a), 0n);
  const cap = BigInt(REFRESH_FEE_MAX_PPM);
  const floor = BigInt(REFRESH_FEE_FLOOR_SATS);
  // At 1 % or more, ceil(X * P / 1e6) passes floor(X / 100) for some X above the floor coin.
  if (maxPpm >= cap) return false;
  const base = Number(baseSats > floor + 1n ? floor + 1n : baseSats);
  const ppm = Number(maxPpm);
  const fee = (x: number) => base + Math.ceil((x * ppm) / 1_000_000);
  const limit = (x: number) => Math.max(REFRESH_FEE_FLOOR_SATS, Math.floor((x * REFRESH_FEE_MAX_PPM) / 1_000_000));
  // Both sides grow with X. Under the floor coin the limit is the floor, so the floor coin itself is the worst case.
  // Above it, floor(X / 100) - ceil(X * P / 1e6) >= X * (1e4 - P) / 1e6 - 2, so past this X nothing can go over.
  const floorCoin = (REFRESH_FEE_FLOOR_SATS * 1_000_000) / REFRESH_FEE_MAX_PPM;
  const safeFrom = Math.ceil(((base + 2) * 1_000_000) / (REFRESH_FEE_MAX_PPM - ppm));
  // A table that close to 1 % would take too long to walk: refused, which only ever stops refreshes, never burns keys.
  if (safeFrom - floorCoin > 5_000_000) return false;
  for (let x = floorCoin; x <= Math.max(floorCoin, safeFrom); x++) if (fee(x) > limit(x)) return false;
  return true;
}

// Throws when the fee table cannot be read: the caller fails closed.
export function refreshTableTooExpensive(arkInfo: Uint8Array): boolean {
  const refresh = refreshFeeTable(arkInfo);
  // No table: bark charges nothing.
  if (!refresh) return false;
  const table = fields(refresh.bytes);
  const base = pick(table, 1, 0).at(-1)?.int ?? 0n;
  const ppms = pick(table, 2, 2).map((row) => pick(fields(row.bytes), 2, 0).at(-1)?.int ?? 0n);
  return !feeTableWithinCeiling(base, ppms);
}

// ArkInfo.max_round_amount (field 25, varint) = 0. A later occurrence of a scalar field wins, so it is appended.
const ROUNDS_DISABLED_FIELD = [0xc8, 0x01, 0x00];

// The same answer with rounds disabled.
function withRoundsDisabled(message: Uint8Array, rest: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = message.length + ROUNDS_DISABLED_FIELD.length;
  const out = new Uint8Array(5 + length + rest.length);
  new DataView(out.buffer).setUint32(1, length);
  out.set(message, 5);
  out.set(ROUNDS_DISABLED_FIELD, 5 + message.length);
  out.set(rest, 5 + length);
  return out;
}

// The response body as bark should see it, or null to leave it alone. `latched`: a request was refused under this
// same table, so rounds stay off whatever the table says. A fee table that cannot be read disables rounds too.
export function disableRoundsIfTooExpensive(
  body: Uint8Array,
  latched = false,
): { body: Uint8Array<ArrayBuffer> | null; tooExpensive: boolean } {
  const { message, rest } = firstFrame(body);
  let tooExpensive: boolean;
  try {
    tooExpensive = refreshTableTooExpensive(message);
  } catch {
    tooExpensive = true;
  }
  if (!tooExpensive && !latched) return { body: null, tooExpensive: false };
  return { body: withRoundsDisabled(message, rest), tooExpensive };
}

// --- State and the two hooks --------------------------------------------------------------------------------------------

export const refreshFeeCeiling = {
  // bark's database of the open wallet, set by walletWorkerImpl.ts before the SDK opens it. Unset = nothing passes.
  dbName: null as string | null,
  tableTooExpensive: false,
  // A request was refused: latched until the fee table changes or the wallet is opened again.
  requestBlocked: false,
  // The last ArkInfo bark got said rounds are disabled, so bark plans no refresh at all.
  roundsDisabled: false,
  // The server's refresh fee table as last seen (hex): a refused request is forgotten when it changes.
  table: null as string | null,
  // Requests refused so far, so a caller can tell that its own submit was one.
  refusals: 0,
  get blocked(): boolean {
    return this.tableTooExpensive || this.requestBlocked;
  },
  open(dbName: string): void {
    this.dbName = dbName;
    this.tableTooExpensive = false;
    this.requestBlocked = false;
    this.roundsDisabled = false;
    this.table = null;
  },
};

export function refreshRpcOf(url: string, serverAddress: string): RefreshRpc | "GetArkInfo" | null {
  const path = new URL(url);
  if (path.host !== new URL(serverAddress).host) return null;
  const method = path.pathname.split("/").filter(Boolean).at(-1);
  return method === "SubmitRoundParticipation" || method === "SubmitPayment" || method === "GetArkInfo" ? method : null;
}

// Rejects unless the request's fee is within the ceiling.
export async function checkRefreshRequest(
  rpc: RefreshRpc,
  request: Request,
  amounts: (dbName: string, ids: readonly string[]) => Promise<bigint[]> = readVtxoAmounts,
): Promise<void> {
  try {
    const { inputIds, outputSats } = parseRefreshRequest(rpc, new Uint8Array(await request.clone().arrayBuffer()));
    const dbName = refreshFeeCeiling.dbName;
    if (dbName === null) throw new Error("no wallet database");
    const inputSats = (await amounts(dbName, inputIds)).reduce((a, b) => a + b, 0n);
    const fee = inputSats - outputSats;
    const limit = maxRefreshFeeSats(inputSats);
    if (fee > limit) throw new Error(`fee ${fee} sats over the limit of ${limit} sats`);
  } catch (e) {
    refreshFeeCeiling.requestBlocked = true;
    refreshFeeCeiling.refusals++;
    console.error(`[wallet.worker] ${rpc} not sent:`, e);
    throw new Error(REFRESH_FEE_TOO_HIGH);
  }
}

export async function screenArkInfo(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const original = new Uint8Array(await response.arrayBuffer());
  let body = original;
  try {
    // Forget a refusal when the table changed: what was refused may be fine now.
    let table: string | null = null;
    try {
      table = hex(refreshFeeTable(firstFrame(original).message)?.bytes ?? EMPTY);
    } catch {
      table = null;
    }
    if (table === null || (refreshFeeCeiling.table !== null && refreshFeeCeiling.table !== table)) {
      refreshFeeCeiling.requestBlocked = false;
    }
    refreshFeeCeiling.table = table;
    const screened = disableRoundsIfTooExpensive(original, refreshFeeCeiling.requestBlocked);
    refreshFeeCeiling.tableTooExpensive = screened.tooExpensive;
    refreshFeeCeiling.roundsDisabled = screened.body !== null;
    if (screened.body) body = screened.body;
  } catch (e) {
    // No message frame at all (an error reply): bark cannot read it either. The request check still applies.
    console.warn("[wallet.worker] could not read the ArkInfo answer", e);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const out = new Response(body, { status: response.status, statusText: response.statusText, headers });
  // reqwest's wasm client parses response.url (see withoutEsploraRetry).
  Object.defineProperty(out, "url", { value: response.url });
  return out;
}
