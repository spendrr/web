// A ceiling on what a refresh may cost, enforced on the wire. bark signs whatever the Ark server's fee table says, with
// no maximum of its own, and since 0.9.1 it also does so by itself during sync(), outside every check of this app. So the
// wallet worker's fetch guard (walletWorkerGuard.ts) looks at both requests a refresh can leave through, whoever made
// them. Two layers:
//
// - GetArkInfo: a fee table that would charge an automatic refresh more than the ceiling is passed to bark with
//   max_round_amount = 0 ("rounds disabled"). bark then plans no refresh at all, before it derives a key for one.
// - SubmitRoundParticipation / SubmitPayment: the fee actually being signed (input coins minus outputs) must be within
//   the ceiling, else the request never leaves. This one is the enforcement; it fails closed.
//
// Nothing else is ever touched: sends, exits, claims and receives use other requests. There is no override.
//
// Pure apart from the coin lookup; no SDK import (the guard installs before the SDK is evaluated).

export const REFRESH_FEE_MAX_PPM = 10_000; // 1 % of the inputs
export const REFRESH_FEE_FLOOR_SATS = 300; // allowed whatever the size of the coins
// Automatic refreshes happen with at most this many blocks left: bark schedules 144 before expiry and groups coins up to
// 144 apart, the app's engine acts from 250. Rows of the table further out only price a manual refresh, which the
// request check covers.
export const AUTO_REFRESH_MAX_BLOCKS = 288;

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

export function refreshTableTooExpensive(arkInfo: Uint8Array): boolean {
  const refresh = refreshFeeTable(arkInfo);
  if (!refresh) return false;
  const table = fields(refresh.bytes);
  const base = pick(table, 1, 0).at(-1)?.int ?? 0n;
  if (base > BigInt(REFRESH_FEE_FLOOR_SATS)) return true;
  // fee = base + rate, limit = max(floor, 1 %): a row is fine only if no coin size can go over, or the request check
  // refuses what bark planned and bark then retries (one key each) on every sync.
  const floorCoin = (BigInt(REFRESH_FEE_FLOOR_SATS) * 1_000_000n) / BigInt(REFRESH_FEE_MAX_PPM);
  return pick(table, 2, 2).some((row) => {
    const entry = fields(row.bytes);
    const threshold = pick(entry, 1, 0).at(-1)?.int ?? 0n;
    const ppm = pick(entry, 2, 0).at(-1)?.int ?? 0n;
    const over =
      ppm > BigInt(REFRESH_FEE_MAX_PPM) ||
      base + (floorCoin * ppm) / 1_000_000n > BigInt(REFRESH_FEE_FLOOR_SATS) ||
      (ppm === BigInt(REFRESH_FEE_MAX_PPM) && base > 0n);
    return threshold <= BigInt(AUTO_REFRESH_MAX_BLOCKS) && over;
  });
}

// ArkInfo.max_round_amount (field 25, varint) = 0. A later occurrence of a scalar field wins, so it is appended.
const ROUNDS_DISABLED_FIELD = [0xc8, 0x01, 0x00];

// The response body as bark should see it, or null to leave it alone.
export function disableRoundsIfTooExpensive(body: Uint8Array): { body: Uint8Array<ArrayBuffer> | null; tooExpensive: boolean } {
  const { message, rest } = firstFrame(body);
  if (!refreshTableTooExpensive(message)) return { body: null, tooExpensive: false };
  const length = message.length + ROUNDS_DISABLED_FIELD.length;
  const out = new Uint8Array(5 + length + rest.length);
  new DataView(out.buffer).setUint32(1, length);
  out.set(message, 5);
  out.set(ROUNDS_DISABLED_FIELD, 5 + message.length);
  out.set(rest, 5 + length);
  return { body: out, tooExpensive: true };
}

// --- State and the two hooks --------------------------------------------------------------------------------------------

export const refreshFeeCeiling = {
  // bark's database of the open wallet, set by walletWorkerImpl.ts before the SDK opens it. Unset = nothing passes.
  dbName: null as string | null,
  tableTooExpensive: false,
  requestBlocked: false,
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
  refreshFeeCeiling.requestBlocked = false;
}

export async function screenArkInfo(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const original = new Uint8Array(await response.arrayBuffer());
  let body = original;
  try {
    const screened = disableRoundsIfTooExpensive(original);
    refreshFeeCeiling.tableTooExpensive = screened.tooExpensive;
    const table = hex(refreshFeeTable(firstFrame(original).message)?.bytes ?? EMPTY);
    if (refreshFeeCeiling.table !== null && refreshFeeCeiling.table !== table) refreshFeeCeiling.requestBlocked = false;
    refreshFeeCeiling.table = table;
    if (screened.body) body = screened.body;
  } catch (e) {
    // Unreadable (an error reply, a changed format): left as it came, the request check still applies.
    console.warn("[wallet.worker] could not read the ArkInfo fee table", e);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const out = new Response(body, { status: response.status, statusText: response.statusText, headers });
  // reqwest's wasm client parses response.url (see withoutEsploraRetry).
  Object.defineProperty(out, "url", { value: response.url });
  return out;
}
