// Everything this app stores in the browser, and who it belongs to. A wallet reset (resetLocalState.ts) removes every
// localStorage key marked "wallet"; tests/storedKeys.test.ts fails on a key in the source that is not listed here, so
// a new one cannot be forgotten.
//
// "wallet": says something about the wallet, its owner or the people it paid. Must not reach the next wallet.
// "device": a setting of this browser, or data that is the same for everybody.
// "kept":   belongs to a wallet but outlives it on purpose; the reason is next to it.
export type KeyOwner = "wallet" | "device" | "kept";

// Whole names. They win over the prefixes below.
const EXACT: Readonly<Record<string, KeyOwner>> = {
  // Seed, fingerprint and lock screen
  "btc-wallet-vault": "wallet",
  "btc-wallet-device-vault": "wallet",
  "btc-wallet-device-vault-chosen": "wallet",
  "btc-wallet-bio-vault": "wallet",
  "btc-wallet-lock-face": "wallet",

  // Balance, history, addresses
  "btc-wallet-home-line": "wallet",
  "btc-wallet-last-seen-balance": "wallet",
  "btc-wallet-last-seen-movement-id": "wallet",
  "btc-wallet-onchain-receive-address": "wallet",
  "btc-wallet-onchain-scanned": "wallet",
  "btc-wallet-pending-vtxo-refresh": "wallet",
  "btc-wallet-refresh-sheet-seen": "wallet",

  // Who the wallet paid and who paid it
  "btc-wallet-name-pins": "wallet",
  "btc-wallet-name-payments": "wallet",
  "btc-wallet-name-photos": "wallet",
  "btc-wallet-recent-ln": "wallet",
  "btc-wallet-recent-hidden-names": "wallet",
  "btc-wallet-payers": "wallet",
  "btc-wallet-ln-asked": "wallet",
  "btc-wallet-ln-comments": "wallet",
  "btc-wallet-ln-payers": "wallet",
  "btc-wallet-ln-pending": "wallet",
  "spendrr-photos-seen": "wallet",
  "spendrr-remind-sent-v2": "wallet",

  // The wallet's own name
  "btc-wallet-has-handle": "wallet",
  "btc-wallet-my-name": "wallet",
  "btc-wallet-name-cert": "wallet",
  "spendrr-had-photo": "wallet",
  // Written for exactly this case: whoever deletes the wallet and imports it again can still take back a name it gave
  // up. Holds the name and the address that gave it up, is shown to no other wallet and expires in 30 days.
  "spendrr.releasedNames": "kept",

  // Spending and notifications
  "spendrr-quick-pay-v1": "wallet",
  "spendrr-quick-pay-ledger-v1": "wallet",
  "btc-wallet-notify-enabled": "wallet",
  "btc-wallet-push-height-token": "wallet",
  "btc-wallet-push-sent": "wallet",

  // Gifts. A gift this wallet sent holds the only key to money nobody picked up yet, so the records
  // (GIFTS_DB_NAME) stay, and with them what is known about each gift.
  "btc-wallet-gifts": "kept",
  "btc-wallet-gift-scan": "kept",
  "btc-wallet-gift-needs-backup": "wallet",
  // Written by earlier versions only.
  "btc-wallet-gift-peek": "wallet",
  "btc-wallet-gift-pending-pw": "wallet",
  // Ids of links already used up in this browser, whichever wallet took them.
  "btc-wallet-gift-claims": "device",

  // Messages: the two switches of the prefix below that are plain preferences.
  "spendrr-chat-enabled-v1": "device",
  "spendrr-chat-read-receipts-v1": "device",

  // Databases (IndexedDB). resetLocalState.ts and deleteWalletDb() delete the "wallet" ones; the call
  // log is emptied instead, because this page keeps writing to it.
  "btc-wallet-mainnet": "wallet",
  "btc-wallet-mainnet-onchain": "wallet",
  "btc-wallet-device-key": "wallet",
  "btc-wallet-call-log": "wallet",
  "spendrr-push": "wallet",
  // Encrypted with a key from the seed. Deleting it would reset the daily limit for whoever imports the seed again.
  "spendrr-limits-v1": "kept",
  // The way back after an import with a mistyped seed (quarantineWalletDbs).
  "btc-wallet-quarantine": "kept",
  // Bought vouchers: worth money, and nowhere else but in the backup.
  "btc-wallet-vouchers": "kept",

  // Preferences
  "btc-wallet-amount-unit": "device",
  "btc-wallet-autolock-enabled": "device",
  "btc-wallet-balance-hidden": "device",
  "btc-wallet-balance-primary": "device",
  "btc-wallet-bump-enabled": "device",
  "btc-wallet-bump-threshold": "device",
  "btc-wallet-color-theme": "device",
  "btc-wallet-currency": "device",
  "btc-wallet-design-version": "device",
  "btc-wallet-haptics": "device",
  "btc-wallet-lang": "device",
  "btc-wallet-notify-expiry": "device",
  "btc-wallet-notify-payments": "device",
  "btc-wallet-shake-hide-enabled": "device",
  "btc-wallet-suppress-maintenance": "device",
  "btc-wallet-tell-name": "device",
  "btc-wallet-theme": "device",
  "btc-wallet-unit-symbol": "device",

  // The till: the shop's price list, and what its own page keeps over a reload
  "btc-wallet-pos-items": "device",
  "btc-wallet-pos-tips": "device",
  "spendrr-pos-address": "device",
  "spendrr-pos-invoice": "device",
  "spendrr-pos-name": "device",
  "spendrr-pos-receipt": "device",

  // The same for everybody, or about the app itself
  "btc-wallet-fees-last": "device",
  "btc-wallet-tip-block-last": "device",
  "btc-wallet-registry-key": "device",
  "btc-wallet-registry-key-public": "device",
  "btc-wallet:guide-read": "device",
  "btc-wallet:last-rates": "device",
  // Written by earlier versions only.
  "btc-wallet-install-hint": "device",
  "btc-wallet-last-seen-version": "device",
  "btc-wallet-onchain-bloat-fixed-v1": "device",
  "btc-wallet-persist-requested-at": "device",
  "btc-wallet-preload-reloaded": "device",
  "spendrr-setup": "device",
};

// Names with a variable end.
const PREFIXES: readonly (readonly [string, KeyOwner])[] = [
  ["btc-wallet-backup-", "wallet"],
  ["btc-wallet-exit-", "wallet"],
  ["btc-wallet-handle-touched-", "wallet"],
  ["btc-wallet-last-delegated-schedule:", "wallet"],
  ["btc-wallet-refresh-engine:", "wallet"],
  ["btc-wallet-valid-ark-addrs-v1:", "wallet"],
  ["spendrr-chat-", "wallet"],
  ["btc-wallet-ark-server-id-v1:", "device"],
  ["btc-wallet:price-card:", "device"],
];

/** Who a stored key belongs to; null for one that is not listed. */
export function keyOwner(key: string): KeyOwner | null {
  if (Object.hasOwn(EXACT, key)) return EXACT[key];
  return PREFIXES.find(([prefix]) => key.startsWith(prefix))?.[1] ?? null;
}

/** Removes everything the wallet left in localStorage. Synchronous on purpose, see resetLocalState.ts. */
export function removeWalletKeys(storage: Storage = localStorage): void {
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
  for (const key of keys) if (key !== null && keyOwner(key) === "wallet") storage.removeItem(key);
}
