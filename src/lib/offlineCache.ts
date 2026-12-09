// Registers /sw.js after load so offline start works for every user, also with push
// notifications off. Uses the exact /sw.js path pinned by public/fetch-guard.js and never
// unregisters it (push subscriptions rely on the same registration).

export interface OfflineCacheSyncResult {
  activeVersion: string | null;
}

function postSync(worker: ServiceWorker): Promise<OfflineCacheSyncResult | null> {
  return new Promise((resolve) => {
    try {
      const channel = new MessageChannel();
      const finish = (val: OfflineCacheSyncResult | null) => {
        window.clearTimeout(timer);
        channel.port1.onmessage = null;
        channel.port1.close();
        resolve(val);
      };
      const timer = window.setTimeout(() => finish(null), 15_000);
      channel.port1.onmessage = (e) => finish((e.data as OfflineCacheSyncResult) ?? null);
      worker.postMessage({ type: "spendrr-offline-sync" }, [channel.port2]);
    } catch {
      resolve(null);
    }
  });
}

// The build files this document runs from, so the worker can tell when it holds another build.
function runningFiles(): string[] {
  return Array.from(
    document.querySelectorAll('script[type="module"][src], link[rel="stylesheet"][href]'),
    (el) => new URL(el.getAttribute("src") ?? el.getAttribute("href") ?? "", window.location.href).pathname,
  );
}

async function activeWorkerFor(reg: ServiceWorkerRegistration): Promise<ServiceWorker | null> {
  if (reg.active) return reg.active;
  const candidate = reg.installing ?? reg.waiting;
  if (!candidate) return null;
  if (candidate.state === "activated") return candidate;
  await new Promise<void>((resolve) => {
    const onState = () => {
      if (candidate.state === "activated" || candidate.state === "redundant") {
        candidate.removeEventListener("statechange", onState);
        resolve();
      }
    };
    candidate.addEventListener("statechange", onState);
  });
  return reg.active;
}

export async function syncOfflineCacheWithSw(): Promise<OfflineCacheSyncResult | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    const worker = await activeWorkerFor(reg);
    if (!worker) return null;
    return await postSync(worker);
  } catch {
    return null;
  }
}

// Tells the worker that started this page which build runs, as the page starts and so before
// a wallet can be opened: a worker holding an older build retires it. Only that worker: a
// replacement that took over meanwhile would read this page's files as another build.
async function reportRunning(): Promise<void> {
  const running = runningFiles();
  if (running.length === 0 || !("serviceWorker" in navigator)) return;
  try {
    const worker =
      navigator.serviceWorker.controller ?? (await navigator.serviceWorker.getRegistration("/"))?.active ?? null;
    worker?.postMessage({ type: "spendrr-offline-running", running });
  } catch {
    // No worker: no build to retire.
  }
}

let initialized = false;

export function initOfflineCacheSync(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  void reportRunning();
  // After load, so downloading the build does not contend with first paint or unlock.
  const run = () => {
    void syncOfflineCacheWithSw();
  };
  if (document.readyState !== "complete") {
    window.addEventListener("load", run, { once: true });
  } else {
    run();
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", () => void syncOfflineCacheWithSw());
  }
}
