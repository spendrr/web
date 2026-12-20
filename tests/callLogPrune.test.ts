import { describe, expect, it } from "vitest";
import { pruneCallLogStore } from "../src/lib/wallet/callLogPrune";

interface FakeEntry {
  id: number;
  time: number;
  payload: string;
}

interface FakeRange {
  upper: number;
  open: boolean;
}

// Minimal in-memory IDBDatabase mock that tracks whether any value-reading
// method (openCursor, get, getAll) is called so we can assert pruning stays
// strictly value-free.
function createFakeDb(initial: FakeEntry[]) {
  const rows = new Map<number, FakeEntry>(initial.map((e) => [e.id, e]));
  let valueReads = 0;

  const makeReq = <T>(run: () => T) => {
    const req: { result?: T; onsuccess?: () => void } = {};
    queueMicrotask(() => {
      req.result = run();
      req.onsuccess?.();
    });
    return req;
  };

  const db = {
    transaction(_storeName: string, _mode: IDBTransactionMode) {
      let pendingOps = 0;
      const tx: {
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        error: DOMException | null;
        objectStore: () => unknown;
      } = {
        error: null,
        objectStore: () => store,
      };

      const finishOp = () => {
        pendingOps--;
        if (pendingOps === 0) queueMicrotask(() => tx.oncomplete?.());
      };

      const trackReq = <T>(run: () => T) => {
        pendingOps++;
        const req: { result?: T; onsuccess?: () => void } = {};
        queueMicrotask(() => {
          req.result = run();
          req.onsuccess?.();
          finishOp();
        });
        return req;
      };

      const store = {
        index(_name: string) {
          return {
            getAllKeys(range: FakeRange) {
              return trackReq(() =>
                Array.from(rows.values())
                  .filter((e) => (range.open ? e.time < range.upper : e.time <= range.upper))
                  .sort((a, b) => a.time - b.time)
                  .map((e) => e.id),
              );
            },
            openCursor() {
              valueReads++;
              throw new Error("openCursor should not be called during idle prune");
            },
          };
        },
        delete(target: number | FakeRange) {
          if (typeof target === "number") {
            rows.delete(target);
          } else {
            for (const id of Array.from(rows.keys())) {
              if (target.open ? id < target.upper : id <= target.upper) rows.delete(id);
            }
          }
          return makeReq(() => undefined);
        },
        count() {
          return trackReq(() => rows.size);
        },
        openKeyCursor() {
          const keys = Array.from(rows.keys()).sort((a, b) => a - b);
          let idx = 0;
          const req: { result?: unknown; onsuccess?: () => void } = {};
          const emit = () => {
            pendingOps++;
            queueMicrotask(() => {
              if (idx >= keys.length) {
                req.result = null;
              } else {
                req.result = {
                  primaryKey: keys[idx],
                  advance(count: number) {
                    idx += count;
                    emit();
                  },
                };
              }
              req.onsuccess?.();
              finishOp();
            });
          };
          emit();
          return req;
        },
        openCursor() {
          valueReads++;
          throw new Error("openCursor should not be called during idle prune");
        },
        get() {
          valueReads++;
          throw new Error("get should not be called during idle prune");
        },
        getAll() {
          valueReads++;
          throw new Error("getAll should not be called during idle prune");
        },
      };

      return tx;
    },
  } as unknown as IDBDatabase;

  return {
    db,
    remainingIds: () => Array.from(rows.keys()).sort((a, b) => a - b),
    valueReads: () => valueReads,
  };
}

const fakeUpperBound = (upper: IDBValidKey, open = false) =>
  ({ upper: Number(upper), open }) as unknown as IDBKeyRange;

describe("pruneCallLogStore", () => {
  it("prunes stale entries by age and excess entries by cap without reading values", async () => {
    const cutoff = 1_000_000;
    const fake = createFakeDb([
      // Expired legacy entries (< cutoff)
      { id: 1, time: cutoff - 500, payload: "old-1" },
      { id: 2, time: cutoff - 1, payload: "old-2" },
      // Fresh entries: 2 legacy + 3 new timestamp-scaled IDs = 5 total (cap 3 → drop oldest 2)
      { id: 3, time: cutoff, payload: "legacy-3" },
      { id: 4, time: cutoff + 10, payload: "legacy-4" },
      { id: 1_700_000_000_000, time: cutoff + 20, payload: "new-1" },
      { id: 1_700_000_001_000, time: cutoff + 30, payload: "new-2" },
      { id: 1_700_000_002_000, time: cutoff + 40, payload: "new-3" },
    ]);

    const res = await pruneCallLogStore(fake.db, {
      storeName: "entries",
      timeIndex: "time",
      cutoff,
      maxEntries: 3,
      upperBound: fakeUpperBound,
    });

    expect(res).toEqual({ deletedByAge: 2, deletedByCap: 2 });
    expect(fake.remainingIds()).toEqual([1_700_000_000_000, 1_700_000_001_000, 1_700_000_002_000]);
    expect(fake.valueReads()).toBe(0);
  });

  it("handles cap excess of exactly 1 without advancing the key cursor", async () => {
    const fake = createFakeDb([
      { id: 10, time: 2000, payload: "a" },
      { id: 20, time: 2001, payload: "b" },
      { id: 30, time: 2002, payload: "c" },
    ]);

    const res = await pruneCallLogStore(fake.db, {
      storeName: "entries",
      timeIndex: "time",
      cutoff: 1000,
      maxEntries: 2,
      upperBound: fakeUpperBound,
    });

    expect(res).toEqual({ deletedByAge: 0, deletedByCap: 1 });
    expect(fake.remainingIds()).toEqual([20, 30]);
    expect(fake.valueReads()).toBe(0);
  });

  it("is a no-op when all entries are fresh and within the cap", async () => {
    const fake = createFakeDb([
      { id: 100, time: 5000, payload: "a" },
      { id: 200, time: 6000, payload: "b" },
    ]);

    const res = await pruneCallLogStore(fake.db, {
      storeName: "entries",
      timeIndex: "time",
      cutoff: 4000,
      maxEntries: 10,
      upperBound: fakeUpperBound,
    });

    expect(res).toEqual({ deletedByAge: 0, deletedByCap: 0 });
    expect(fake.remainingIds()).toEqual([100, 200]);
    expect(fake.valueReads()).toBe(0);
  });
});
