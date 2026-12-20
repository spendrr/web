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
      try {
        worker.postMessage({ type: "spendrr-offline-sync" }, [channel.port2]);
      } catch {
        finish(null);
      }
    } catch {
      resolve(null);
    }
  });
}

// The build files this document runs from, so the worker can tell when it holds another build.
// Own origin only: an extension may add a stylesheet whose path looks like one of ours.
function runningFiles(): string[] {
  return Array.from(
    document.querySelectorAll('script[type="module"][src], link[rel="stylesheet"][href]'),
    (el) => new URL(el.getAttribute("src") ?? el.getAttribute("href") ?? "", window.location.href),
  )
    .filter((url) => url.origin === window.location.origin)
    .map((url) => url.pathname);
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

// Tells a worker which build runs, as the page starts and so before a wallet can be opened: one
// holding an older build retires it. That is the worker that controls the page, never its
// replacement, which would read these files as another build. A page no worker controls (hard
// reload, first visit) tells the active one: without that, a hard reload onto a newer build would
// leave the older one openable offline. Should such a page be the older one, the price is no
// offline start until the next navigation with a connection.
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

// A page no worker controls (after a force reload) gets no controllerchange when a replacement takes over, and the
// replacement drops the older cache without downloading its own. So it is told to once it is active.
async function followReplacement(): Promise<void> {
  if (!("serviceWorker" in navigator) || navigator.serviceWorker.controller) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg) return;
    const follow = (worker: ServiceWorker | null) => {
      worker?.addEventListener("statechange", () => {
        if (worker.state === "activated" && !navigator.serviceWorker.controller) void postSync(worker);
      });
    };
    follow(reg.installing ?? reg.waiting);
    reg.addEventListener?.("updatefound", () => follow(reg.installing));
  } catch {
    // No registration: nothing to follow.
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
    void followReplacement();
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
