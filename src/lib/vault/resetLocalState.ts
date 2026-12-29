// "Delete wallet": everything the wallet left in this browser goes, so nothing of it (seed, fingerprint, who it paid,
// messages) reaches whoever creates or imports the next one. What belongs to the wallet is listed in storedKeys.ts;
// the bark databases themselves go through deleteWalletDb() once the worker holding them is gone (App.tsx).
import { clearCallLog, deleteDb } from "../wallet/bark";
import { clearVault } from "./crypto";
import { clearDeviceVault } from "./deviceVault";
import { removeWalletKeys } from "./storedKeys";
import { clearBiometricUnlock } from "./webauthn";
import { clearAllExitState } from "../exit/emergencyExit";
import { clearPushHeightToken, disableNotifications } from "../notifications";
import { clearStoredReceiveAddress } from "../wallet/onchainReceiveAddress";
import { clearEngineStates } from "../refreshEngine/runner";
import { clearPushSlots } from "../chat/pushSlots";
import { setChatPushSettings } from "../chat/chatEnabled";
import { clearLnComments } from "../names/lnComments";
import { clearPayers } from "../names/payerNotes";
import { clearOwnCert } from "../names/ownCert";
import { clearQuickPay } from "../send/quickPay";
import { forgetValidArkAddresses } from "../send/validArkAddresses";
import { forgetLockFace } from "../ui/lockFace";

const CHAT_DB_PREFIX = "spendrr-chat-";

// One database per chat key. A browser that cannot list databases keeps them; the messages in them are sealed with a
// key from the seed.
async function deleteChatDatabases(): Promise<void> {
  try {
    const names = (await indexedDB.databases()).map((d) => d.name ?? "");
    await Promise.all(names.filter((n) => n.startsWith(CHAT_DB_PREFIX)).map(deleteDb));
  } catch {
    // no indexedDB.databases()
  }
}

export async function clearAllLocalWalletState(): Promise<void> {
  // Everything up to the first await happens before the screen changes. The next wallet can be created right after
  // that, so localStorage must not be touched any later.
  //
  // First the modules that also hold a copy in memory or tell an open screen...
  clearVault();
  clearBiometricUnlock();
  clearAllExitState();
  clearPushHeightToken();
  // Off before disableNotifications below, which then drops the subscription the chat tokens were made for.
  setChatPushSettings(false);
  forgetLockFace();
  clearStoredReceiveAddress();
  clearEngineStates();
  clearLnComments();
  clearPayers();
  clearOwnCert();
  clearQuickPay();
  forgetValidArkAddresses();
  // Addresses and amounts of two weeks of wallet calls.
  const callLogCleared = clearCallLog();
  // ...then every key that belongs to the wallet, theirs included.
  removeWalletKeys();

  await Promise.all([callLogCleared, clearDeviceVault(), clearPushSlots(), deleteChatDatabases()]);
  // Best effort: unsubscribing asks our Worker, which can fail offline.
  await disableNotifications().catch(() => {});
}
