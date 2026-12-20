import { afterEach, describe, expect, it, vi } from "vitest";

function stubPage(serviceWorker: Record<string, unknown>) {
  const clearTimeoutSpy = vi.fn((id: number) => clearTimeout(id));
  vi.stubGlobal("window", {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
    clearTimeout: clearTimeoutSpy,
    addEventListener: () => {},
    location: { href: "https://spendrr.app/", origin: "https://spendrr.app" },
  });
  vi.stubGlobal("document", {
    readyState: "loading",
    querySelectorAll: () => [
      { getAttribute: (name: string) => (name === "src" ? "/assets/main-v2.js" : null) },
      // Added by an extension: not a file of any build.
      { getAttribute: (name: string) => (name === "href" ? "chrome-extension://abc/assets/content.css" : null) },
    ],
  });
  vi.stubGlobal("navigator", { serviceWorker: { addEventListener: () => {}, ...serviceWorker } });
  return { clearTimeoutSpy };
}

const load = async () => {
  vi.resetModules();
  return import("../src/lib/offlineCache");
};

afterEach(() => vi.unstubAllGlobals());

describe("offlineCache", () => {
  it("a page no worker controls still tells the active one which build runs", async () => {
    const postMessage = vi.fn();
    stubPage({ controller: null, getRegistration: async () => ({ active: { postMessage } }) });
    (await load()).initOfflineCacheSync();
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({ type: "spendrr-offline-running", running: ["/assets/main-v2.js"] }),
    );
  });

  it("an uncontrolled page tells the replacement to download once it is active", async () => {
    const posted = vi.fn();
    let onState: (() => void) | undefined;
    const waiting = {
      state: "installed",
      postMessage: posted,
      addEventListener: (_: string, fn: () => void) => (onState = fn),
      removeEventListener: () => {},
    };
    const reg = { active: { postMessage: () => {} }, waiting, installing: null, addEventListener: () => {} };
    stubPage({ controller: null, getRegistration: async () => reg, register: async () => ({ ...reg, active: null, waiting: null }) });
    (document as unknown as { readyState: string }).readyState = "complete";
    (await load()).initOfflineCacheSync();
    await vi.waitFor(() => expect(onState).toBeDefined());
    waiting.state = "activated";
    onState!();
    expect(posted).toHaveBeenCalledWith({ type: "spendrr-offline-sync" }, expect.anything());
  });

  it("a controlled page tells only its own worker", async () => {
    const own = vi.fn();
    const getRegistration = vi.fn();
    stubPage({ controller: { postMessage: own }, getRegistration });
    (await load()).initOfflineCacheSync();
    await vi.waitFor(() => expect(own).toHaveBeenCalled());
    expect(getRegistration).not.toHaveBeenCalled();
  });

  it("closes the channel when the worker cannot be told to sync", async () => {
    const close = vi.fn();
    vi.stubGlobal(
      "MessageChannel",
      class {
        port1 = { onmessage: null, close };
        port2 = {};
      },
    );
    const worker = {
      postMessage: () => {
        throw new Error("gone");
      },
    };
    const { clearTimeoutSpy } = stubPage({ register: async () => ({ active: worker }) });
    expect(await (await load()).syncOfflineCacheWithSw()).toBeNull();
    expect(close).toHaveBeenCalled();
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });
});
