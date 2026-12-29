// Deadline for every outbound call the push/mailbox path makes to a server we
// do not control (the Ark mailbox service, browsers' push services, FCM). None
// of them had one: a peer that accepts the connection and then goes quiet held
// its slot in a shard's alarm batch (Promise.all) until the platform cut it
// off, and every mailbox behind it in that shard waited too. A timeout reads
// as a network failure, which every caller already treats as "try next tick".
export const UPSTREAM_TIMEOUT_MS = 15_000;

export function upstreamSignal(ms: number = UPSTREAM_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(ms);
}

// The first usable answer from `sources`, in their order of preference: the next one is asked when the one before it
// failed, or has said nothing for `headStartMs`. For data any of them can give, where a source that is up but slow
// would otherwise hold everybody for as long as its whole deadline. The ones not needed any more are cut off.
export async function firstAnswer<T>(
  sources: readonly string[],
  ask: (url: string, signal: AbortSignal) => Promise<T | null>,
  headStartMs: number,
  deadlineMs: number,
): Promise<T | null> {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, upstreamSignal(deadlineMs)]);
  try {
    return await new Promise<T | null>((resolve) => {
      let next = 0;
      let waiting = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const go = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (next >= sources.length) {
          if (waiting === 0) resolve(null);
          return;
        }
        const url = sources[next++];
        waiting++;
        if (next < sources.length) timer = setTimeout(go, headStartMs);
        ask(url, signal)
          .catch(() => null)
          .then((answer) => {
            waiting--;
            if (answer === null) return go();
            if (timer !== undefined) clearTimeout(timer);
            resolve(answer);
          });
      };
      go();
    });
  } finally {
    stop.abort();
  }
}
