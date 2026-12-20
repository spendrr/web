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
  feeTableWithinCeiling,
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
  it("catches a high rate on any row, near expiry or far out, and a high base fee", () => {
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 10_001)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(288, 20_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(301, [])))).toBe(true);
    // Far rows price the coins bark adds to a refresh whatever their expiry (exit depth, too small to exit).
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 0), row(288, 2000), row(2016, 20_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(300, [row(2016, 90_000)])))).toBe(true);
  });
  it("rounds the way bark does: exactly 1 % or a tight base fails", () => {
    // bark rounds the fee up, the ceiling rounds 1 % down: 30 050 sats pay 301 with a limit of 300.
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 10_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(3, [row(0, 9_900)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(1, [row(0, 10_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(300, [row(0, 100)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(300, [])))).toBe(false);
    // 150 + ceil(30 001 * 0.5 %) = 301 over a limit of 300.
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(150, [row(0, 5_000)])))).toBe(true);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(100, [row(0, 5_000)])))).toBe(false);
    expect(refreshTableTooExpensive(new Uint8Array(arkInfo(0, [row(0, 9_900)])))).toBe(false);
  });
  it("throws on a fee table it cannot read", () => {
    expect(() => refreshTableTooExpensive(new Uint8Array(len(18, len(3, int(2, 5)))))).toThrow();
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
    // A frame whose fee table cannot be read: rounds off (fails closed).
    const unreadable = await screenArkInfo(answer(frame(len(18, len(3, int(2, 5))))));
    expect([...new Uint8Array(await unreadable.arrayBuffer())].slice(-3)).toEqual(int(25, 0));
    expect(refreshFeeCeiling.roundsDisabled).toBe(true);
    const junk = await screenArkInfo(answer(new Uint8Array([1, 2])));
    expect([...new Uint8Array(await junk.arrayBuffer())]).toEqual([1, 2]);
    await screenArkInfo(answer(frame(mainnet)));
    expect(refreshFeeCeiling.blocked).toBe(false);
  });
  it("a refused request disables rounds until the table changes", async () => {
    const answer = (rows: number[][]) => new Response(frame(arkInfo(0, rows)), { status: 200 });
    const disabled = async (rows: number[][]) => {
      const body = new Uint8Array(await (await screenArkInfo(answer(rows))).arrayBuffer());
      return [...body.slice(-3)].join() === int(25, 0).join();
    };
    expect(await disabled([row(0, 0)])).toBe(false);
    await expect(checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [500])), coins(100_000))).rejects.toThrow();
    expect(await disabled([row(0, 0)])).toBe(true);
    expect(refreshFeeCeiling.roundsDisabled).toBe(true);
    expect(refreshFeeCeiling.blocked).toBe(true);
    // A request that passes does not lift it: only a new table or a new open does.
    await checkRefreshRequest("SubmitRoundParticipation", req(delegated([1], [99_500])), coins(100_000));
    expect(await disabled([row(0, 0)])).toBe(true);
    expect(await disabled([row(0, 1)])).toBe(false);
    expect(refreshFeeCeiling.blocked).toBe(false);
    refreshFeeCeiling.requestBlocked = true;
    refreshFeeCeiling.open("db");
    expect(await disabled([row(0, 1)])).toBe(false);
  });
});

// bark's RefreshFees::calculate: base + ceil(sum(amount * ppm of the coin's row) / 1e6), rows by blocks left.
function barkFee(base: number, rows: [number, number][], coins: [number, number][]): number {
  const ppmOf = (blocks: number) => rows.filter(([t]) => blocks >= t).at(-1)?.[1] ?? 0;
  return base + Math.ceil(coins.reduce((s, [amount, blocks]) => s + amount * ppmOf(blocks), 0) / 1_000_000);
}

describe("the two layers agree", () => {
  // Random tables and coin sets: whenever the table passes, no refresh bark can price under it is refused.
  it("a table that passes never yields a refused request", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    let passed = 0;
    for (let i = 0; i < 3000; i++) {
      const base = rand(4) === 0 ? 0 : rand(320);
      const nRows = 1 + rand(4);
      const rows: [number, number][] = [];
      let t = 0;
      let p = 0;
      for (let r = 0; r < nRows; r++) {
        rows.push([t, p]);
        t += 1 + rand(1500);
        p += rand(rand(2) ? 3_000 : 10_200);
      }
      if (!feeTableWithinCeiling(BigInt(base), rows.map(([, ppm]) => BigInt(ppm)))) continue;
      passed++;
      for (let j = 0; j < 40; j++) {
        const coins: [number, number][] = Array.from({ length: 1 + rand(5) }, () => [330 + rand(rand(2) ? 40_000 : 3_000_000), rand(5000)]);
        const total = coins.reduce((sum, [a]) => sum + a, 0);
        const fee = barkFee(base, rows, coins);
        if (fee >= total) continue;
        expect(BigInt(fee)).toBeLessThanOrEqual(maxRefreshFeeSats(BigInt(total)));
      }
    }
    expect(passed).toBeGreaterThan(100);
  });
  it("matches a brute force over every coin size on small cases", () => {
    const cases: [number, number][] = [[0, 9_967], [0, 9_966], [2, 9_900], [1, 9_900], [100, 6_000], [150, 5_000], [149, 5_000], [299, 0], [300, 1], [298, 0]];
    for (const [base, ppm] of cases) {
      let ok = true;
      for (let x = 1; x <= 400_000 && ok; x++) if (base + Math.ceil((x * ppm) / 1e6) > Number(maxRefreshFeeSats(BigInt(x)))) ok = false;
      expect([base, ppm, feeTableWithinCeiling(BigInt(base), [BigInt(ppm)])]).toEqual([base, ppm, ok]);
    }
  });
});
