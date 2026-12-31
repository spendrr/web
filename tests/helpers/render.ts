// Minimal real-React test helper for happy-dom tests (react-dom/client + act).
// Finds elements by ARIA role, accessible name, placeholder, or visible text
// rather than CSS classes, and blocks unexpected network/worker calls.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export type TextMatch = string | RegExp;

export type QueryRole = "button" | "textbox" | "checkbox" | "link" | "heading" | "dialog" | "list" | "listitem";

export interface RoleOptions {
  name?: TextMatch;
  exact?: boolean;
}

const ROLE_SELECTORS: Record<QueryRole, string> = {
  button: 'button, [role="button"], input[type="button"], input[type="submit"]',
  textbox: 'input:not([type]), input[type="text"], input[type="email"], input[type="search"], input[type="url"], textarea, [role="textbox"]',
  checkbox: 'input[type="checkbox"], [role="checkbox"]',
  link: 'a[href], [role="link"]',
  heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  dialog: 'dialog, [role="dialog"]',
  list: 'ul, ol, [role="list"]',
  listitem: 'li, [role="listitem"]',
};

function normalizeText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function isHidden(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("hidden")) return true;
    cur = cur.parentElement;
  }
  return false;
}

function accessibleName(el: Element): string {
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) return normalizeText(ariaLabel);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const label = el.closest("label");
    if (label) return normalizeText(label.textContent);
    if (el.id) {
      const forLabel = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (forLabel) return normalizeText(forLabel.textContent);
    }
    if (el.placeholder) return normalizeText(el.placeholder);
  }
  return normalizeText(el.textContent);
}

function matchesText(actual: string, expected: TextMatch, exact = false): boolean {
  if (expected instanceof RegExp) return expected.test(actual);
  return exact ? actual === expected : actual.includes(expected);
}

// Captured before vi.useFakeTimers() so waitFor can yield to Node's native
// WebCrypto threadpool (PBKDF2) without advancing fake timers or busy-spinning.
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realSetImmediate = typeof globalThis.setImmediate === "function" ? globalThis.setImmediate.bind(globalThis) : null;
const realHrtimeBigint =
  typeof process !== "undefined" && typeof process.hrtime?.bigint === "function"
    ? process.hrtime.bigint.bind(process.hrtime)
    : null;

function realNowMs(): number {
  return realHrtimeBigint ? Number(realHrtimeBigint() / 1_000_000n) : performance.now();
}

function yieldTurn(step: number): Promise<void> {
  if (step < 8) return Promise.resolve();
  if (step < 14 && realSetImmediate) return new Promise((r) => realSetImmediate(r));
  return new Promise((r) => realSetTimeout(r, 5));
}

// --- Network guard ----------------------------------------------------------

interface SavedNetworkGlobals {
  fetch: unknown;
  windowFetch: unknown;
  WebSocket: unknown;
  windowWebSocket: unknown;
  Worker: unknown;
  windowWorker: unknown;
}

let savedNetwork: SavedNetworkGlobals | null = null;

function blockedFetch(input: unknown): never {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as { url?: unknown })?.url ?? input);
  throw new Error(`Unexpected network request in test: fetch(${url})`);
}

class BlockedWebSocket {
  constructor(url: unknown) {
    throw new Error(`Unexpected network request in test: new WebSocket(${String(url)})`);
  }
}

class BlockedWorker {
  constructor(url: unknown) {
    throw new Error(`Unexpected Worker construction in test: new Worker(${String(url)})`);
  }
}

export function installNetworkGuard(): () => void {
  if (savedNetwork) return restoreNetworkGuard;
  const g = globalThis as Record<string, unknown>;
  const w = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null;
  savedNetwork = {
    fetch: g.fetch,
    windowFetch: w?.fetch,
    WebSocket: g.WebSocket,
    windowWebSocket: w?.WebSocket,
    Worker: g.Worker,
    windowWorker: w?.Worker,
  };
  g.fetch = blockedFetch;
  g.WebSocket = BlockedWebSocket;
  g.Worker = BlockedWorker;
  if (w) {
    w.fetch = blockedFetch;
    w.WebSocket = BlockedWebSocket;
    w.Worker = BlockedWorker;
  }
  return restoreNetworkGuard;
}

export function restoreNetworkGuard(): void {
  if (!savedNetwork) return;
  const g = globalThis as Record<string, unknown>;
  const w = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null;
  g.fetch = savedNetwork.fetch;
  g.WebSocket = savedNetwork.WebSocket;
  g.Worker = savedNetwork.Worker;
  if (w) {
    w.fetch = savedNetwork.windowFetch;
    w.WebSocket = savedNetwork.windowWebSocket;
    w.Worker = savedNetwork.windowWorker;
  }
  savedNetwork = null;
}

// --- Mounted roots & DOM helpers --------------------------------------------

const mounted: { root: Root; container: HTMLElement }[] = [];

function ensureDomApis(): void {
  if (typeof globalThis.ResizeObserver === "undefined") {
    class NoopResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
  }
  if (typeof window !== "undefined") {
    if (typeof window.scrollTo !== "function") window.scrollTo = () => {};
    // Prefer reduced motion so Web Animations springs (which reject with
    // AbortError on unmount in happy-dom) are skipped via the app's own branch.
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
}

export interface ScreenHandle {
  container: HTMLElement;
  rerender: (element: ReactElement) => void;
  unmount: () => void;
  text: () => string;
  queryAllByRole: (role: QueryRole, opts?: RoleOptions) => HTMLElement[];
  queryByRole: (role: QueryRole, opts?: RoleOptions) => HTMLElement | null;
  getByRole: (role: QueryRole, opts?: RoleOptions) => HTMLElement;
  queryByPlaceholder: (match: TextMatch) => HTMLInputElement | HTMLTextAreaElement | null;
  getByPlaceholder: (match: TextMatch) => HTMLInputElement | HTMLTextAreaElement;
  queryByText: (match: TextMatch) => HTMLElement | null;
  getByText: (match: TextMatch) => HTMLElement;
  click: (el: Element) => void;
  type: (el: HTMLInputElement | HTMLTextAreaElement, value: string) => void;
  pressKey: (el: Element, key: string) => void;
  waitFor: <T>(check: () => T, opts?: { timeoutMs?: number }) => Promise<T>;
  waitForText: (match: TextMatch, opts?: { timeoutMs?: number }) => Promise<HTMLElement>;
}

export function render(element: ReactElement): ScreenHandle {
  installNetworkGuard();
  ensureDomApis();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  const entry = { root, container };
  mounted.push(entry);

  const visibleText = (): string => {
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.textContent) parts.push(node.textContent);
        return;
      }
      if (node instanceof Element) {
        if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("hidden")) return;
        for (const child of Array.from(node.childNodes)) walk(child);
      }
    };
    walk(container);
    return normalizeText(parts.join(" "));
  };

  const queryAllByRole = (role: QueryRole, opts: RoleOptions = {}): HTMLElement[] => {
    const nodes = Array.from(container.querySelectorAll<HTMLElement>(ROLE_SELECTORS[role])).filter((el) => !isHidden(el));
    if (opts.name === undefined) return nodes;
    return nodes.filter((el) => matchesText(accessibleName(el), opts.name!, opts.exact ?? false));
  };

  const queryByRole = (role: QueryRole, opts: RoleOptions = {}): HTMLElement | null => queryAllByRole(role, opts)[0] ?? null;

  const getByRole = (role: QueryRole, opts: RoleOptions = {}): HTMLElement => {
    const hits = queryAllByRole(role, opts);
    if (hits.length === 0) {
      throw new Error(`Unable to find role="${role}" name=${String(opts.name ?? "*")}\nScreen text: ${visibleText()}`);
    }
    if (hits.length > 1) {
      throw new Error(`Found ${hits.length} elements for role="${role}" name=${String(opts.name ?? "*")}`);
    }
    return hits[0];
  };

  const queryByPlaceholder = (match: TextMatch): HTMLInputElement | HTMLTextAreaElement | null => {
    const fields = Array.from(container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[placeholder], textarea[placeholder]")).filter(
      (el) => !isHidden(el),
    );
    return fields.find((el) => matchesText(el.placeholder, match, false)) ?? null;
  };

  const getByPlaceholder = (match: TextMatch): HTMLInputElement | HTMLTextAreaElement => {
    const el = queryByPlaceholder(match);
    if (!el) throw new Error(`Unable to find input with placeholder=${String(match)}\nScreen text: ${visibleText()}`);
    return el;
  };

  const queryByText = (match: TextMatch): HTMLElement | null => {
    const all = Array.from(container.querySelectorAll<HTMLElement>("*")).filter((el) => !isHidden(el));
    // Prefer the deepest matching element (closest to the visible text node).
    const matches = all.filter((el) => matchesText(normalizeText(el.textContent), match, false));
    if (matches.length === 0) return null;
    return matches.find((el) => !matches.some((other) => other !== el && el.contains(other))) ?? matches[0];
  };

  const getByText = (match: TextMatch): HTMLElement => {
    const el = queryByText(match);
    if (!el) throw new Error(`Unable to find text=${String(match)}\nScreen text: ${visibleText()}`);
    return el;
  };

  const click = (el: Element): void => {
    if ((el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.disabled) return;
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  };

  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    act(() => {
      setter?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };

  const pressKey = (el: Element, key: string): void => {
    act(() => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  };

  const waitFor = async <T>(check: () => T, opts: { timeoutMs?: number } = {}): Promise<T> => {
    const deadline = realNowMs() + (opts.timeoutMs ?? 2_000);
    let lastError: unknown;
    for (let i = 0; i < 16 || realNowMs() < deadline; i++) {
      try {
        return check();
      } catch (e) {
        lastError = e;
      }
      await act(async () => {
        await yieldTurn(i);
      });
    }
    throw lastError ?? new Error(`waitFor did not succeed\nScreen text: ${visibleText()}`);
  };

  const waitForText = (match: TextMatch, opts?: { timeoutMs?: number }): Promise<HTMLElement> =>
    waitFor(() => getByText(match), opts);

  const rerender = (next: ReactElement): void => {
    act(() => {
      root.render(next);
    });
  };

  const unmount = (): void => {
    const idx = mounted.indexOf(entry);
    if (idx !== -1) mounted.splice(idx, 1);
    act(() => {
      root.unmount();
    });
    container.remove();
  };

  return {
    container,
    rerender,
    unmount,
    text: visibleText,
    queryAllByRole,
    queryByRole,
    getByRole,
    queryByPlaceholder,
    getByPlaceholder,
    queryByText,
    getByText,
    click,
    type,
    pressKey,
    waitFor,
    waitForText,
  };
}

export function cleanup(): void {
  while (mounted.length > 0) {
    const { root, container } = mounted.pop()!;
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  restoreNetworkGuard();
}
