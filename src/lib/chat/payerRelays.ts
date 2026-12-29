// Leaves and picks up payer envelopes (payerNote.ts) over connections of their own, opened for one job and closed
// after it: never the ones the chat holds, which are tied to this wallet's chat key.
import type { NostrEvent } from "./nostr";
import { PAYER_RELAYS } from "./payerNote";

const OPEN_MS = 5_000;
const ANSWER_MS = 6_000;
const SUB = "p";
// A label is asked for by its exact value, so more than a few answers to one can only be junk. Past the first number that
// label is let be and the others go on; past the second the relay is left.
const MAX_PER_LABEL = 100;
const MAX_EVENTS = 1000;
const MAX_FRAME_CHARS = 30_000;

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      reject(new Error("timeout"));
      ws.close();
    }, OPEN_MS);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("connect"));
    };
  });
}

function frameOf(data: unknown): unknown[] | null {
  if (typeof data !== "string" || data.length > MAX_FRAME_CHARS) return null;
  try {
    const f: unknown = JSON.parse(data);
    return Array.isArray(f) ? f : null;
  } catch {
    return null;
  }
}

function labelOf(event: unknown): string {
  const tags = (event as { tags?: unknown } | null)?.tags;
  const tag: unknown = Array.isArray(tags) ? tags.find((t) => Array.isArray(t) && t[0] === "p") : undefined;
  return Array.isArray(tag) && typeof tag[1] === "string" ? tag[1] : "";
}

// How many relays took it.
export async function leaveEnvelope(event: NostrEvent, urls: readonly string[] = PAYER_RELAYS): Promise<number> {
  const taken = await Promise.all(
    urls.map(async (url) => {
      let ws: WebSocket;
      try {
        ws = await connect(url);
      } catch {
        return false;
      }
      const ok = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), ANSWER_MS);
        const done = (v: boolean) => {
          clearTimeout(timer);
          resolve(v);
        };
        ws.onclose = () => done(false);
        ws.onmessage = (m) => {
          const f = frameOf(m.data);
          if (f?.[0] === "OK" && f[1] === event.id) done(f[2] === true);
        };
        ws.send(JSON.stringify(["EVENT", event]));
      });
      ws.close();
      return ok;
    }),
  );
  return taken.filter(Boolean).length;
}

// Hands every event under one of `labels` to `onEvent`, first what the relays hold, then for `listenMs` what comes in.
// `onEvent` returns true once nothing more is needed, at once or after a check of its own; those are waited for.
// Resolves to how many relays answered: 0 means nobody was asked.
export async function fetchEnvelopes(
  labels: readonly string[],
  listenMs: number,
  onEvent: (e: unknown) => boolean | Promise<boolean>,
  urls: readonly string[] = PAYER_RELAYS,
): Promise<number> {
  let finished = false;
  const stops = new Set<() => void>();
  const until = Date.now() + listenMs;
  const checks: Promise<void>[] = [];
  // A relay still connecting must not hold up what another one has already brought.
  let release: (e: Error) => void = () => {};
  const enough = new Promise<never>((_resolve, reject) => (release = reject));
  enough.catch(() => {});
  const finish = () => {
    finished = true;
    for (const s of [...stops]) s();
    release(new Error("done"));
  };
  const answered = await Promise.all(
    urls.map(async (url) => {
      let ws: WebSocket;
      const opening = connect(url);
      try {
        ws = await Promise.race([opening, enough]);
      } catch {
        opening.then(
          (late) => late.close(),
          () => {},
        );
        return false;
      }
      const ok = await new Promise<boolean>((resolve) => {
        let eose = false;
        let events = 0;
        const perLabel = new Map<string, number>();
        let timer = setTimeout(() => stop(), ANSWER_MS);
        const stop = () => {
          clearTimeout(timer);
          stops.delete(stop);
          resolve(eose);
        };
        stops.add(stop);
        if (finished) return stop();
        ws.onclose = stop;
        ws.onmessage = (m) => {
          const f = frameOf(m.data);
          if (!f || f[1] !== SUB) return;
          if (f[0] === "EVENT") {
            if (++events > MAX_EVENTS) return stop();
            const label = labelOf(f[2]);
            const n = (perLabel.get(label) ?? 0) + 1;
            perLabel.set(label, n);
            if (n > MAX_PER_LABEL) return;
            // Something under our labels is an answer too.
            const last = () => {
              eose = true;
              finish();
            };
            const r = onEvent(f[2]);
            if (r === true) last();
            else if (r !== false) checks.push(r.then((done) => void (done && last())));
          } else if (f[0] === "EOSE") {
            eose = true;
            clearTimeout(timer);
            const left = until - Date.now();
            if (left <= 0) stop();
            else timer = setTimeout(stop, left);
          } else if (f[0] === "CLOSED") stop();
        };
        ws.send(JSON.stringify(["REQ", SUB, { kinds: [1059], "#p": labels }]));
      });
      ws.close();
      return ok;
    }),
  );
  await Promise.all(checks);
  return Math.max(answered.filter(Boolean).length, finished ? 1 : 0);
}
