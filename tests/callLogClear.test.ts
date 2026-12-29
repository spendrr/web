// A batch of call log entries already on its way to the database must not land there after the log was cleared: the
// wallet reset clears it because the entries hold paid addresses and amounts.
import { afterEach, expect, it, vi } from "vitest";

class SilentWorker {
  onmessage = null;
  postMessage(): void {}
  terminate(): void {}
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function putsAfter(clear: boolean): Promise<number> {
  vi.useFakeTimers();
  vi.resetModules();
  let puts = 0;
  let opened: (() => void) | undefined;
  const store = { put: () => puts++, clear: () => {} };
  const db = {
    transaction: () => {
      const tx: { objectStore: () => typeof store; oncomplete?: () => void } = { objectStore: () => store };
      queueMicrotask(() => tx.oncomplete?.());
      return tx;
    },
  };
  vi.stubGlobal("window", { setTimeout, clearTimeout, addEventListener: () => {}, dispatchEvent: () => true });
  vi.stubGlobal("Worker", SilentWorker);
  vi.stubGlobal("indexedDB", {
    open: () => {
      const req: { result: typeof db; onsuccess?: () => void } = { result: db };
      opened = () => req.onsuccess?.();
      return req;
    },
  });
  const bark = await import("../src/lib/wallet/bark");
  bark.ensureWasm().catch(() => {});
  await vi.advanceTimersByTimeAsync(1_100);
  const cleared = clear ? bark.clearCallLog() : undefined;
  opened?.();
  await cleared;
  await vi.advanceTimersByTimeAsync(10);
  return puts;
}

it("writes the batch when nothing was cleared", async () => {
  expect(await putsAfter(false)).toBeGreaterThan(0);
});

it("drops a batch that was waiting for the database when the log was cleared", async () => {
  expect(await putsAfter(true)).toBe(0);
});
