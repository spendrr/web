// The last step from Lightning state to the screen: the island for a late verdict, and the pending send in history.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Movement } from "@secondts/bark";

// Read when the history's modules load.
vi.hoisted(() => {
  Object.assign(globalThis, {
    window: {
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
      location: { href: "https://spendrr.test/", origin: "https://spendrr.test" },
    },
  });
});

// The server renderer wants a server snapshot, which the app's stores have no use for.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("../src/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/i18n")>()),
  useT: () => (cs: string) => cs,
  useLang: () => "cs" as const,
}));
// The server renderer has no portals.
vi.mock("../src/components/sheet/PaySheet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/sheet/PaySheet")>()),
  Sheet: ({ children }: { children: ReactNode }) => children,
  useSheetClose: () => ({ closing: false, closeThen: (fn: () => void) => fn() }),
}));

import { lightningIslands } from "../src/components/dashboard/lightningIsland";
import { ChatTxDetail, HistoryPanel } from "../src/components/dashboard/HistoryPanel";
import type { WalletClient } from "../src/lib/wallet/bark";

describe("lightningIslands", () => {
  const cs = (s: string) => s;

  it("shows a failure last and says whether the money came back", () => {
    const islands = lightningIslands(
      [
        { kind: "failed", amountSats: 1, returned: true },
        { kind: "failed", amountSats: 2, returned: false },
        { kind: "sent", amountSats: 5_000 },
      ],
      cs,
      "cs",
    );
    expect(islands).toEqual([
      {
        message: expect.stringMatching(/^Platba odeslána: -5\s000 sats$/),
        detail: { title: "Platba odeslána", amountSats: 5_000, direction: "out" },
      },
      { message: "Platba selhala, peníze se vrátily." },
      { message: "Platba selhala, peníze jdou nouzovým exitem." },
    ]);
  });
});

describe("a Lightning send in history", () => {
  const movement = (status: string) =>
    ({
      id: 1,
      status,
      subsystemName: "bark.lightning_send",
      subsystemKind: "send",
      metadataJson: "{}",
      intendedBalanceSats: -5_000,
      effectiveBalanceSats: -5_000,
      offchainFeeSats: 0,
      sentToAddresses: [],
      receivedOnAddresses: [],
      inputVtxoIds: [],
      outputVtxoIds: [],
      exitedVtxoIds: [],
      createdAt: "2026-01-01T10:00:00Z",
      updatedAt: "2026-01-01T10:00:00Z",
      completedAt: undefined,
      paymentHash: "ab".repeat(32),
      lightningInvoice: "lnbc1test",
      lightningOffer: undefined,
    }) as Movement;
  const wallet = { fingerprint: "history", history: async () => [] } as unknown as WalletClient;
  const common = { currency: "CZK" as const, balanceHidden: false, wallet };

  const row = (status: string) =>
    renderToStaticMarkup(
      createElement(HistoryPanel, { ...common, history: [movement(status)], wholeHistory: [movement(status)] }),
    );
  const detail = (status: string) =>
    renderToStaticMarkup(
      createElement(ChatTxDetail, {
        ...common,
        movement: movement(status),
        history: [movement(status)],
        onClose: () => {},
      }),
    );

  it("is tagged as processing in the row and not yet called sent", () => {
    expect(row("pending")).toContain("Zpracovává se");
    expect(row("pending")).toContain("Odchozí platba");
    expect(row("successful")).not.toContain("Zpracovává se");
    expect(row("successful")).toContain("Odesláno");
  });

  it("says processing in the detail", () => {
    expect(detail("pending")).toContain("Zpracovává se");
    expect(detail("successful")).toContain("Dokončeno");
    expect(detail("successful")).not.toContain("Zpracovává se");
  });
});
