// The setup sheet with each step's own flow behind it (docs/setup-sheet-design.md). A step's flow opens in place of
// the sheet and the sheet comes back when it closes, re-read, so a step finished there shows its check.
import { useState } from "react";
import type { WalletClient } from "../../lib/wallet/bark";
import type { SetupStepId } from "../../lib/setup/setupSteps";
import type { SetupState } from "../../lib/setup/useSetupSteps";
import { needsSeedBackup } from "../../lib/gift/giftStore";
import { requestPersistentStorage } from "../../lib/vault/storageProtection";
import { isChannelOn, isNotifyEnabled } from "../../lib/notifications";
import SetupSheet from "./SetupSheet";
import ProfileSheet from "../ProfileSheet";
import SeedBackupSheet from "../SeedBackupSheet";
import InstallAppSheet from "../InstallAppSheet";
import NotificationsSheet from "../NotificationsSheet";
import PasswordSetupSheet from "../PasswordSetupSheet";

export default function WalletSetup({
  wallet,
  address,
  setup,
  onClose,
}: {
  wallet: WalletClient;
  address: string | null;
  setup: SetupState;
  onClose: () => void;
}) {
  const [flow, setFlow] = useState<SetupStepId | null>(null);
  const { steps, lnAddress, reload } = setup;
  const back = () => {
    setFlow(null);
    reload();
  };

  const act = (id: SetupStepId) => {
    // Off iOS the install step is a persistent storage request: the browser answers, no sheet.
    const install = steps?.find((s) => s.id === "install");
    if (id === "install" && install?.id === "install" && install.kind === "persist") {
      void requestPersistentStorage({ force: true }).then(reload);
      return;
    }
    setFlow(id);
  };

  if (!steps) return null;
  return (
    <>
      {flow === null && <SetupSheet steps={steps} lnAddress={lnAddress} onAction={act} onClose={onClose} />}
      {flow === "ln" && <ProfileSheet wallet={wallet} address={address} intent="ln" onClose={back} />}
      {flow === "seed" && <SeedBackupSheet onClose={back} />}
      {flow === "install" && (
        <InstallAppSheet
          variant="wallet"
          needsSeed={needsSeedBackup()}
          onShowSeed={() => setFlow("seed")}
          onClose={back}
        />
      )}
      {flow === "notify" && (
        <NotificationsSheet
          wallet={wallet}
          // From nothing: both. With payments already on and only the reminder off: the reminder, payments as they are.
          channels={isNotifyEnabled() ? { payments: isChannelOn("payments"), expiry: true } : undefined}
          onClose={back}
        />
      )}
      {flow === "password" && <PasswordSetupSheet reason="settings" onDone={back} />}
    </>
  );
}
