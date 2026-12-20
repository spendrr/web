import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  REFRESH_FEE_TOO_HIGH,
  amountOfStoredVtxo,
  checkRefreshRequest,
  disableRoundsIfTooExpensive,
  maxRefreshFeeSats,
  parseRefreshRequest,
  refreshFeeCeiling,
  refreshRpcOf,
  refreshTableTooExpensive,
  screenArkInfo,
} from "../src/lib/wallet/refreshFeeCeiling";

// --- A protobuf writer, just enough for these messages ---------------------------------------------------------------
const varint = (n: bigint): number[] => {
  const out: number[] = [];
  do {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    out.push(n > 0n ? byte | 0x80 : byte);
  } while (n > 0n);
  return out;
};
const int = (no: number, v: number | bigint) => [...varint(BigInt(no << 3)), ...varint(BigInt(v))];
const len = (no: number, body: number[] | Uint8Array) => [...varint(BigInt((no << 3) | 2)), ...varint(BigInt(body.length)), ...body];
const frame = (message: number[], flag = 0) => {
  const out = new Uint8Array(5 + message.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, message.length);
  out.set(message, 5);
  return out;
};

const id = (n: number) => new Array(36).fill(n) as number[];
const idHex = (n: number) => n.toString(16).padStart(2, "0").repeat(36);
const input = (n: number) => len(2, [...len(1, id(n)), ...len(2, [1, 2, 3])]);
const output = (sats: number) => len(3, [...int(1, sats), ...len(2, [0, 2])]);
const signedOutput = (sats: number) => len(3, [...len(1, [...int(1, sats), ...len(2, [0, 2])]), ...len(2, [9])]);
const delegated = (inputs: number[], outputs: number[], height?: number) =>
  frame([...inputs.flatMap(input), ...outputs.flatMap(output), ...len(4, [7]), ...(height ? int(5, height) : [])]);

const URL_BASE = "https://ark.example/bark_server.ArkService/";
const req = (body: Uint8Array) => new Request(`${URL_BASE}SubmitRoundParticipation`, { method: "POST", body: body.slice() });
const coins = (...amounts: number[]) => async (_db: string, ids: readonly string[]) => ids.map((_, i) => BigInt(amounts[i]));

beforeEach(() => {
  refreshFeeCeiling.open("db");
  refreshFeeCeiling.refusals = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the ceiling", () => {
  it("is 1 % of the inputs, never under 300 sats", () => {
    expect(maxRefreshFeeSats(1_000n)).toBe(300n);
    expect(maxRefreshFeeSats(30_000n)).toBe(300n);
    expect(maxRefreshFeeSats(30_100n)).toBe(301n);
    expect(maxRefreshFeeSats(5_000_000n)).toBe(50_000n);
  });
});

describe("parseRefreshRequest", () => {
  it("reads ids and outputs of both request kinds", () => {
    expect(parseRefreshRequest("SubmitRoundParticipation", delegated([1, 2], [500, 600], 900_000))).toEqual({
      inputIds: [idHex(1), idHex(2)],
      outputSats: 1100n,
    });
    expect(parseRefreshRequest("SubmitPayment", frame([...input(1), ...signedOutput(700)]))).toEqual({
      inputIds: [idHex(1)],
      outputSats: 700n,
    });
  });
  it.each([
    ["no frame", new Uint8Array([1, 2, 3])],
    ["compressed", frame([...input(1)], 1)],
    ["truncated", delegated([1], [500]).slice(0, -3)],
    ["trailing bytes", new Uint8Array([...delegated([1], [500]), 0])],
    ["no inputs", delegated([], [500])],
    ["the same coin twice", delegated([1, 1], [500])],
    ["short id", frame([...len(2, len(1, [1, 2])), ...output(5)])],
    ["output without amount", frame([...input(1), ...len(3, len(2, [0]))])],
  ])("throws on %s", (_name, body) => {
    expect(() => parseRefreshRequest("SubmitRoundParticipation", body)).toThrow();
  });
  it("refuses offboards in a round payment", () => {
    expect(() => parseRefreshRequest("SubmitPayment", frame([...input(1), ...signedOutput(1), ...len(4, [1])]))).toThrow();
  });
});

describe("checkRefreshRequest", () => {
  it("lets a fee up to the ceiling through", async () => {
    await checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [99_000])), coins(100_000));
    await checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [700])), coins(1_000));
    expect(refreshFeeCeiling.blocked).toBe(false);
  });
  it("stops one sat more, and remembers it", async () => {
    await expect(checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [98_999])), coins(100_000))).rejects.toThrow(
      REFRESH_FEE_TOO_HIGH,
    );
    expect(refreshFeeCeiling.blocked).toBe(true);
    expect(refreshFeeCeiling.refusals).toBe(1);
  });
  it("fails closed: unreadable request, unknown coin, no wallet", async () => {
    await expect(checkRefreshRequest("SubmitRoundParticipation", req(new Uint8Array([9])), coins(1))).rejects.toThrow();
    await expect(
      checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [500])), () => Promise.reject(new Error("no coin"))),
    ).rejects.toThrow(REFRESH_FEE_TOO_HIGH);
    refreshFeeCeiling.dbName = null;
    await expect(checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [500])), coins(500))).rejects.toThrow();
  });
  it("leaves the request body for the real fetch", async () => {
    const request = req(delegated([1], [1_000]));
    await checkRefreshRequest("SubmitRoundParticipation", request, coins(1_000));
    expect((await request.arrayBuffer()).byteLength).toBeGreaterThan(5);
  });
});

describe("only refresh requests are looked at", () => {
  it.each(["SubmitRoundParticipation", "SubmitPayment", "GetArkInfo"])("%s", (method) => {
    expect(refreshRpcOf(URL_BASE + method, "https://ark.example")).toBe(method);
    expect(refreshRpcOf(URL_BASE + method, "https://other.example")).toBeNull();
  });
  it.each(["RequestArkoorCosign", "ForfeitVtxos", "RequestLeafVtxoCosign", "RequestLightningPayHtlcCosign", "PrepareOffboard"])(
    "not %s",
    (method) => {
      expect(refreshRpcOf(URL_BASE + method, "https://ark.example")).toBeNull();
    },
  );
});

describe("stored coins", () => {
  const record = (vtxo: string) => ({ data: [...new TextEncoder().encode(JSON.stringify({ vtxo, states: [] }))] });
  it("reads the little-endian amount after the version", () => {
    // version 2, amount 0x0102030405 = 4328719365
    expect(amountOfStoredVtxo(record("0200" + "0504030201000000" + "aabb"))).toBe(4328719365n);
  });
  it("throws on an unknown format or a missing record", () => {
    expect(() => amountOfStoredVtxo(record("0900" + "00".repeat(8)))).toThrow();
    expect(() => amountOfStoredVtxo(undefined)).toThrow();
  });
});

describe("the fee table", () => {
  const row = (blocks: number, ppm: number) => len(2, [...(blocks ? int(1, blocks) : []), ...(ppm ? int(2, ppm) : [])]);
  const arkInfo = (base: number, rows: number[][]) => [
    ...len(1, [...new TextEncoder().encode("bitcoin")]),
    ...len(18, len(3, [...(base ? int(1, base) : []), ...rows.flat()])),
    ...int(25, 50_000_000),
  ];
  // ark.second.tech on 2026-12-20.
  const mainnet = arkInfo(0, [row(0, 0), row(288, 2000), row(1008, 4000), row(2016, 5000)]);

  it("passes today's mainnet table untouched", () => {
    expect(refreshTableTooExpensive(new Uint8Array(mainnet))).toBe(false);
    expect(disableRoundsIfTooExpensive(frame(mainnet))).toEqual({ body: null, tooExpensive: false });
  });
  it("catches a high rate near expiry or a high base fee, not one only far out", () => {
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 10_001)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(288, 20_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(301, [])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(300, [row(2016, 90_000)])))).toBe(false);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 10_000)])))).toBe(false);
  });
  it("catches a base fee that pushes some coin size over", () => {
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(1, [row(0, 10_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(300, [row(0, 100)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(150, [row(0, 5_000)])))).toBe(false);
  });
  it("appends max_round_amount = 0 and keeps the trailers", () => {
    const expensive = arkInfo(0, [row(0, 50_000)]);
    const trailers = frame([...new TextEncoder().encode("grpc-status:0\r\n")], 0x80);
    const { body } = disableRoundsIfTooExpensive(new Uint8Array([...frame(expensive), ...trailers]));
    expect([...body!]).toEqual([...frame([...expensive, ...int(25, 0)]), ...trailers]);
  });
  it("screenArkInfo keeps the url bark reads and passes junk through", async () => {
    const answer = (bytes: Uint8Array) => {
      const res = new Response(bytes.slice(), { status: 200 });
      Object.defineProperty(res, "url", { value: URL_BASE + "GetArkInfo" });
      return res;
    };
    const screened = await screenArkInfo(answer(frame(arkInfo(1000, []))));
    expect(screened.url).toBe(URL_BASE + "GetArkInfo");
    expect(refreshFeeCeiling.tableTooExpensive).toBe(true);
    const junk = await screenArkInfo(answer(new Uint8Array([1, 2])));
    expect([...new Uint8Array(await junk.arrayBuffer())]).toEqual([1, 2]);
    await screenArkInfo(answer(frame(mainnet)));
    expect(refreshFeeCeiling.blocked).toBe(false);
  });
  it("forgets a refused request only when the table changes", async () => {
    const answer = (rows: number[][]) => new Response(frame(arkInfo(0, rows)), { status: 200 });
    await screenArkInfo(answer([row(0, 0)]));
    refreshFeeCeiling.requestBlocked = true;
    await screenArkInfo(answer([row(0, 0)]));
    expect(refreshFeeCeiling.blocked).toBe(true);
    await screenArkInfo(answer([row(0, 1)]));
    expect(refreshFeeCeiling.blocked).toBe(false);
  });
});
