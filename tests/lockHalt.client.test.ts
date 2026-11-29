// The page side of a lock (bark.ts closeWallet): the halted worker is terminated only after its lockHalt reply,
// requests made meanwhile wait and go to a fresh worker, and only the halted worker's own requests are rejected.
// Runs bark.ts itself against a fake Worker; the worker side is tests/lockDrain.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/wallet/walletTabLock", () => ({
  WALLET_OPEN_ELSEWHERE: "open elsewhere",
  walletTabLock: { acquire: async () => true, release: () => {}, heldHere: () => true, heldElsewhere: async () => false },
}));

type Msg = { id: number; type: string; [k: string]: unknown };

class FakeWorker {
  static all: FakeWorker[] = [];
  posted: Msg[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault: () => void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(msg: Msg): void {
    if (this.terminated) throw new Error("posted to a terminated worker");
    this.posted.push(msg);
  }
  terminate(): void {
    this.terminated = true;
  }
  find(type: string): Msg {
    const m = this.posted.find((p) => p.type === type);
    if (!m) throw new Error(`no ${type} posted`);
    return m;
  }
  types(): string[] {
    return this.posted.map((p) => p.type);
  }
  started(id: number): void {
    this.onmessage?.({ data: { id, started: true } });
  }
  reply(id: number, result: unknown = undefined): void {
    this.onmessage?.({ data: { id, ok: true, result } });
  }
  fail(id: number, error: string): void {
    this.onmessage?.({ data: { id, ok: false, error } });
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

let bark: typeof import("../src/lib/wallet/bark");

beforeEach(async () => {
  vi.useFakeTimers();
  FakeWorker.all = [];
  const target = new EventTarget();
  vi.stubGlobal("window", {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    location: { href: "https://spendrr.test/" },
  });
  vi.stubGlobal("Worker", FakeWorker);
  vi.resetModules();
  bark = await import("../src/lib/wallet/bark");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// A worker that holds a session, plus one request still pending on it.
async function openSession(): Promise<{ w1: FakeWorker; pendingOnW1: Promise<unknown> }> {
  const prepared = bark.prepareSession({ kind: "vault" } as never);
  await flush();
  const w1 = FakeWorker.all[0];
  w1.reply(w1.find("prepareSession").id, { needsPassword: false });
  await prepared;
  const pendingOnW1 = bark.getRecordSealStatus();
  pendingOnW1.catch(() => {});
  return { w1, pendingOnW1 };
}

describe("closeWallet with lockHalt", () => {
  it("terminates the worker only after its lockHalt reply, and sends a request made meanwhile to a fresh worker", async () => {
    const { w1, pendingOnW1 } = await openSession();
    let closed = false;
    const closing = bark.closeWallet({} as never).then(() => (closed = true));
    const halt = w1.find("lockHalt");
    w1.started(halt.id);

    // The next unlock, while the halted worker still runs a call that must finish.
    const next = bark.prepareSession({ kind: "vault" } as never);
    next.catch(() => {});
    await flush();
    expect(w1.terminated).toBe(false);
    expect(w1.types().filter((t) => t === "prepareSession")).toHaveLength(1);
    expect(FakeWorker.all).toHaveLength(1);
    expect(closed).toBe(false);

    w1.reply(halt.id);
    await closing;
    await flush();
    expect(w1.terminated).toBe(true);
    await expect(pendingOnW1).rejects.toThrow(bark.WALLET_LOCKED_MESSAGE);

    const w2 = FakeWorker.all[1];
    expect(w2).toBeDefined();
    expect(w2.types()).toContain("prepareSession");
    w2.reply(w2.find("prepareSession").id, { needsPassword: true });
    await expect(next).resolves.toEqual({ needsPassword: true });
  });

  it("sends a single lockHalt when two closes overlap", async () => {
    const { w1 } = await openSession();
    const a = bark.closeWallet({} as never);
    const b = bark.closeWallet({} as never);
    await flush();
    expect(w1.types().filter((t) => t === "lockHalt")).toHaveLength(1);
    w1.reply(w1.find("lockHalt").id);
    await Promise.all([a, b]);
    expect(w1.terminated).toBe(true);
  });

  it("a worker reset during the halt settles the lock and rejects the held request instead of sending it", async () => {
    const { w1 } = await openSession();
    const closing = bark.closeWallet({} as never);
    w1.started(w1.find("lockHalt").id);
    const held = bark.getRecordSealStatus();
    held.catch(() => {});
    await flush();

    w1.onerror?.({ message: "boom", preventDefault: () => {} });
    await closing;
    await flush();
    expect(w1.terminated).toBe(true);
    await expect(held).rejects.toThrow(bark.WORKER_RESTARTED_MESSAGE);
    // The fresh worker gets only the WASM prefetch, never the rejected request.
    for (const w of FakeWorker.all.slice(1)) expect(w.types()).not.toContain("recordSeal");
  });

  it("a lockHalt the worker answers with an error still terminates it", async () => {
    const { w1, pendingOnW1 } = await openSession();
    const closing = bark.closeWallet({} as never);
    w1.fail(w1.find("lockHalt").id, "unexpected");
    await closing;
    expect(w1.terminated).toBe(true);
    await expect(pendingOnW1).rejects.toThrow(bark.WALLET_LOCKED_MESSAGE);
  });
});
