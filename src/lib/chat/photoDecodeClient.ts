// Decodes received photos in a worker with a deadline. A file that makes the
// decoder spin or allocate wildly costs the worker (terminated and started anew
// for the next photo), never the page. When no worker can run, nothing is
// decoded: a stranger's bytes are never decoded on the main thread.
import type { DecodedPhoto } from "./photoDecode";
import type { PhotoDecodeReply, PhotoDecodeRequest } from "./photoDecodeProtocol";

// A normal photo (1280 px) decodes in tens of milliseconds; a slow phone gets room.
export const PHOTO_DECODE_DEADLINE_MS = 6000;

// null: not a photo we can decode. "timeout": the deadline passed (a slow phone
// may manage it next time, so the screen offers another try).
export type PhotoDecodeResult = DecodedPhoto | null | "timeout";

interface Job {
  data: string;
  maxEdge: number;
  signal?: AbortSignal;
  resolve: (img: PhotoDecodeResult) => void;
}

let worker: Worker | null = null;
let current: { id: number; job: Job; timer: number } | null = null;
const queue: Job[] = [];
let nextId = 1;

function finish(img: PhotoDecodeResult): void {
  if (!current) return;
  window.clearTimeout(current.timer);
  const { job } = current;
  current = null;
  job.resolve(img);
  pump();
}

function killWorker(): void {
  worker?.terminate();
  worker = null;
}

function pump(): void {
  if (current) return;
  let job = queue.shift();
  // A bubble that scrolled away or went is not decoded any more.
  while (job?.signal?.aborted) {
    job.resolve(null);
    job = queue.shift();
  }
  if (!job) return;
  try {
    if (!worker) {
      worker = new Worker(new URL("./photoDecode.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<PhotoDecodeReply>) => {
        const r = e.data;
        if (!current || r.id !== current.id) return;
        finish(r.ok ? { width: r.width, height: r.height, fullWidth: r.fullWidth, fullHeight: r.fullHeight, rgba: r.rgba } : null);
      };
      worker.onerror = () => {
        killWorker();
        finish(null);
      };
      worker.onmessageerror = () => {
        killWorker();
        finish(null);
      };
    }
    const id = nextId++;
    const timer = window.setTimeout(() => {
      killWorker();
      finish("timeout");
    }, PHOTO_DECODE_DEADLINE_MS);
    current = { id, job, timer };
    worker.postMessage({ id, data: job.data, maxEdge: job.maxEdge } satisfies PhotoDecodeRequest);
  } catch {
    killWorker();
    job.resolve(null);
    pump();
  }
}

// `maxEdge`: scale down to this long side in the worker (a bubble), 0 for the picture's own size (the viewer).
export function decodePhotoSafe(data: string, signal?: AbortSignal, maxEdge = 0): Promise<PhotoDecodeResult> {
  return new Promise((resolve) => {
    queue.push({ data, signal, maxEdge, resolve });
    pump();
  });
}
