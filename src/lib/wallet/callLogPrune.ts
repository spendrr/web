// Value-free IndexedDB pruning for the diagnostic call log.
//
// Keeps the persisted store bounded by both age and entry count even when the
// user never opens Settings → call log, without deserializing entry payloads on
// the main thread.

export interface PruneCallLogOptions {
  storeName: string;
  timeIndex: string;
  cutoff: number;
  maxEntries: number;
  upperBound?: (upper: IDBValidKey, open?: boolean) => IDBKeyRange;
}

export interface PruneCallLogResult {
  deletedByAge: number;
  deletedByCap: number;
}

export function pruneCallLogStore(db: IDBDatabase, opts: PruneCallLogOptions): Promise<PruneCallLogResult> {
  const upperBound = opts.upperBound ?? ((upper: IDBValidKey, open?: boolean) => IDBKeyRange.upperBound(upper, open));
  return new Promise((resolve, reject) => {
    let deletedByAge = 0;
    let deletedByCap = 0;
    const tx = db.transaction(opts.storeName, "readwrite");
    const store = tx.objectStore(opts.storeName);

    tx.oncomplete = () => resolve({ deletedByAge, deletedByCap });
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("call log prune transaction aborted"));

    // 1. Age prune: read only primary keys from the `time` index (< cutoff).
    const ageReq = store.index(opts.timeIndex).getAllKeys(upperBound(opts.cutoff, true));
    ageReq.onsuccess = () => {
      const staleKeys = ageReq.result;
      deletedByAge = staleKeys.length;
      for (const key of staleKeys) store.delete(key);

      // 2. Cap prune: count remaining entries and delete the oldest excess in
      // one primary-key range (new timestamp-scaled IDs are strictly higher
      // than legacy 1..N IDs and prior sessions' IDs).
      const countReq = store.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - opts.maxEntries;
        if (excess <= 0) return;
        let advanced = false;
        const cursorReq = store.openKeyCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          if (excess > 1 && !advanced) {
            advanced = true;
            cursor.advance(excess - 1);
            return;
          }
          deletedByCap = excess;
          store.delete(upperBound(cursor.primaryKey, false));
        };
      };
    };
  });
}
