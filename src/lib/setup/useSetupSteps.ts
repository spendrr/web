// The setup steps over the app's real state (docs/setup-sheet-design.md): storage flags, the browser's answers and
// the name registry, re-read on the events that already announce a change. The rules live in setupSteps.ts.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { WalletClient } from "../wallet/bark";
import { SEED_BACKUP_CHANGED_EVENT, needsSeedBackup } from "../gift/giftStore";
import { loadVault } from "../vault/crypto";
import { VAULT_PASSWORD_SET_EVENT } from "../vault/vaultAccess";
import { getStorageProtection, isIosDevice, isStandalone, type StorageProtection } from "../vault/storageProtection";
import {
  NOTIFY_ENABLED_EVENT,
  PUSH_SUBSCRIPTION_EVENT,
  isChannelOn,
  isPushSupported,
  notificationPermission,
} from "../notifications";
import { fetchMyName } from "../names/names";
import { getCachedName, setCachedName } from "../names/nameTouch";
import { NAME_DOMAIN } from "../names/handle";
import { computeSetupSteps, type SetupInput, type SetupStep } from "./setupSteps";

type Name = { name: string; lnAddress: boolean } | null | "unknown";

// The profile caches a name it has seen, never "no name". That answer is remembered here for the page's life, so a
// wallet without a name costs one registry read per app open, not one per render.
const noNameFor = new Set<string>();

function localName(address: string | null): Name {
  if (!address) return "unknown";
  const cached = getCachedName(address);
  if (cached) return { name: cached.name, lnAddress: cached.lnAddress };
  return noNameFor.has(address) ? null : "unknown";
}

type Local = Omit<SetupInput, "name" | "storage">;

function readLocal(): Local {
  return {
    seedBackedUp: !needsSeedBackup(),
    passwordVault: loadVault() !== null,
    iosDevice: isIosDevice(),
    standalone: isStandalone(),
    // The step is the expiry reminder: payments alone do not finish it.
    notify: { enabled: isChannelOn("expiry"), permission: notificationPermission(), pushSupported: isPushSupported() },
  };
}

const sameLocal = (a: Local, b: Local) =>
  a.seedBackedUp === b.seedBackedUp &&
  a.passwordVault === b.passwordVault &&
  a.iosDevice === b.iosDevice &&
  a.standalone === b.standalone &&
  a.notify.enabled === b.notify.enabled &&
  a.notify.permission === b.notify.permission &&
  a.notify.pushSupported === b.notify.pushSupported;

const sameName = (a: Name, b: Name) =>
  a === b || (typeof a === "object" && typeof b === "object" && a?.name === b?.name && a?.lnAddress === b?.lnAddress);

export interface SetupState {
  // null until the storage answer is in (one async read).
  steps: SetupStep[] | null;
  // name@spendrr.app once the address is on.
  lnAddress: string | null;
  // Re-read everything; for the step flows to call when they close.
  reload: () => void;
}

// The registry is asked only when the answer matters: the sheet is open, or every
// other step is finished and the name alone decides whether the home row shows.
export function useSetupSteps(
  wallet: WalletClient,
  address: string | null,
  { sheetOpen }: { sheetOpen: boolean },
): SetupState {
  const [local, setLocal] = useState<Local>(readLocal);
  const [storage, setStorage] = useState<StorageProtection | null>(null);
  // Kept with the address it belongs to: the wallet's address can arrive after the first render.
  const [named, setNamed] = useState<{ address: string | null; name: Name }>(() => ({
    address,
    name: localName(address),
  }));
  const name = named.address === address ? named.name : localName(address);
  // Bumped by reload(): a failed registry read is tried again only then.
  const [attempt, setAttempt] = useState(0);

  const reload = useCallback(() => {
    setLocal((prev) => {
      const next = readLocal();
      return sameLocal(prev, next) ? prev : next;
    });
    setNamed((prev) => {
      const next = localName(address);
      return prev.address === address && sameName(prev.name, next) ? prev : { address, name: next };
    });
    void getStorageProtection().then(setStorage);
    setAttempt((a) => a + 1);
  }, [address]);

  useEffect(() => {
    // The synchronous reads were taken at mount; only the storage answer is async.
    void getStorageProtection().then(setStorage);
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    const events = [SEED_BACKUP_CHANGED_EVENT, VAULT_PASSWORD_SET_EVENT, NOTIFY_ENABLED_EVENT, PUSH_SUBSCRIPTION_EVENT];
    events.forEach((e) => window.addEventListener(e, reload));
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      events.forEach((e) => window.removeEventListener(e, reload));
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  const steps = useMemo(
    () => (storage !== null ? computeSetupSteps({ ...local, storage, name }) : null),
    [local, storage, name],
  );

  const restFinished =
    steps !== null && steps.every((s) => s.id === "ln" || s.state === "done" || s.state === "unavailable");
  const wantName = name === "unknown" && address !== null && (sheetOpen || restFinished);
  useEffect(() => {
    if (!wantName || !address) return;
    let cancelled = false;
    // A failure keeps the step unknown: never offered, so a failed read can't lead to a second registration.
    fetchMyName(wallet)
      .then((mine) => {
        if (mine) setCachedName(address, { name: mine.name, address: mine.address, lnAddress: mine.lnAddress, photo: mine.photo });
        else noNameFor.add(address);
        if (!cancelled) setNamed({ address, name: mine ? { name: mine.name, lnAddress: mine.lnAddress } : null });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [wantName, wallet, address, attempt]);

  const lnAddress = typeof name === "object" && name?.lnAddress ? `${name.name}@${NAME_DOMAIN}` : null;
  return { steps, lnAddress, reload };
}
