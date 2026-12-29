// Runs payerNotes.ts while the wallet is open and the chat is connected, and gives the history the names it found.
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Movement } from "@secondts/bark";
import { findPayers, leavePayerNote, useChat } from "../chat/chatClient";
import { findPayerNames, knownPayers, leavePayerNotes, onPayersChange, type Payer, type PayerDeps } from "./payerNotes";
import { fetchMyName } from "./names";
import { ownCert } from "./ownCert";
import { REFRESH_KEY_MS, refreshPublicKey, registryKeys } from "./registryKey";
import { hasHandleFlag } from "./nameTouch";
import { isTellNameOn, useTellNameOn } from "./tellName";
import type { WalletClient } from "../wallet/bark";

export function usePayerNames(): Readonly<Record<string, Payer>> {
  return useSyncExternalStore(onPayersChange, knownPayers);
}

const MAX_TIMER_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;

export function useRunPayerNotes(wallet: WalletClient, history: readonly Movement[]): void {
  const { status, pubkey } = useChat();
  const telling = useTellNameOn();
  const ready = status === "ready" && pubkey !== null;
  const latest = useRef(history);
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    let running = false;
    let again = false;
    let timer: number | undefined;
    const deps: PayerDeps = {
      wallet,
      leave: leavePayerNote,
      find: findPayers,
      myPubkey: pubkey,
      myCert: async () => ownCert(pubkey, Date.now()),
      registryKeys,
      telling: isTellNameOn,
      stopped: () => stopped,
      now: Date.now,
    };
    // One run at a time; a change during a run starts one more.
    const run = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      window.clearTimeout(timer);
      let next: number | null = null;
      try {
        const leave = await leavePayerNotes(latest.current, deps);
        const find = await findPayerNames(latest.current, deps);
        next = leave === null ? find : Math.min(leave, find ?? Infinity);
      } catch (e) {
        console.error("[payer names]", e);
        next = Date.now() + 60_000;
      }
      running = false;
      if (stopped) return;
      if (again) {
        again = false;
        void run();
      } else {
        // At least now and then: an envelope a relay refused waits for no change in the history.
        const wait = next === null ? 5 * 60_000 : next - Date.now();
        timer = window.setTimeout(() => void run(), Math.min(Math.max(wait, 1_000), MAX_TIMER_MS));
      }
    };
    wake.current = () => void run();
    void run();
    return () => {
      stopped = true;
      wake.current = () => {};
      window.clearTimeout(timer);
    };
  }, [wallet, ready, pubkey]);

  // Apart from the above, so that the switch in Settings does not cut a search short.
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    // What our servers are asked, at the start and by the clock: never because of a payment, which would tell them when
    // there was one. The own signed name normally comes with the weekly check (nameTouch.ts).
    let clock: number | undefined;
    const prepare = async () => {
      const state = () => [ownCert(pubkey, Date.now())?.exp, ...registryKeys()].join();
      const before = state();
      if (telling && hasHandleFlag() && !ownCert(pubkey, Date.now())) await fetchMyName(wallet, { fresh: true }).catch(() => {});
      const fresh = await refreshPublicKey();
      if (stopped) return;
      if (state() !== before) wake.current();
      const ready = fresh && (!telling || !hasHandleFlag() || ownCert(pubkey, Date.now()) !== null);
      clock = window.setTimeout(() => void prepare(), ready ? REFRESH_KEY_MS : RETRY_MS);
    };
    void prepare();
    return () => {
      stopped = true;
      window.clearTimeout(clock);
    };
  }, [wallet, ready, pubkey, telling]);

  useEffect(() => {
    latest.current = history;
    wake.current();
  }, [history]);
}
