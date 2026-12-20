// What one wallet worker instance is for, fixed by its first open. bark.ts runs gift wallets in a worker of their own,
// so one instance never needs both kinds. Refusing the other kind keeps a crafted giftOpen in the main wallet worker
// from re-pointing state that belongs to the real wallet, such as the refresh fee ceiling's coin lookup
// (refreshFeeCeiling.dbName), at a database the main thread can fill.
export type WorkerRole = "main" | "gift";

export function createWorkerRole() {
  let role: WorkerRole | null = null;
  return {
    claim(want: WorkerRole): void {
      if (role !== null && role !== want) throw new Error(`wallet worker already serves a ${role} wallet`);
      role = want;
    },
    get current(): WorkerRole | null {
      return role;
    },
  };
}
