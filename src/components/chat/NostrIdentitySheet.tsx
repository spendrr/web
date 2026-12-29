import { QRCodeSVG } from "qrcode.react";
import { Screen, Sheet, useSheetClose } from "../sheet/PaySheet";
import SheetClose from "../sheet/SheetClose";
import { useCopyLink } from "../sheet/ShareLink";
import { encodeNpub } from "../../lib/chat/npub";
import { useT } from "../../lib/i18n";
import "../ProfileSheet.css";
import "./NostrIdentitySheet.css";

// The public half of the chat identity: the npub other Nostr apps know the user
// by. Public, so no password. The secret half (nsec) is deliberately not here.
// Shown short (first and last characters are enough to recognise it); the copy
// button and the QR carry the whole key.

// Header button glyph: a person, the identity the sheet shows.
export function IdentityGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5 20c.8-3.8 3.6-5.8 7-5.8s6.2 2 7 5.8" />
    </svg>
  );
}

export default function NostrIdentitySheet({ pubkey, name, onClose }: { pubkey: string; name: string | null; onClose: () => void }) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const close = () => closeThen(onClose);
  const npub = encodeNpub(pubkey) ?? pubkey;
  const { copied, copy, error } = useCopyLink(npub);
  return (
    <Sheet closing={closing} onBackdrop={close} screenKey="nostr-id">
      <Screen>
        <div className="prf-body nid-body">
          <SheetClose onClick={close} />
          <div className="prf-head nid-head">
            <h2 className="sht-title prf-handle">{name ? `@${name}` : t("Nostr klíč")}</h2>
            <p className="sht-sub nid-sub">{name ? t("Nostr klíč") : t("Veřejný klíč")}</p>
          </div>
          <button type="button" className="shl-qr" onClick={copy} aria-label={t("Kopírovat")}>
            <QRCodeSVG value={`nostr:${npub}`} size={208} />
          </button>
          <p className="nid-key" title={npub}>{`${npub.slice(0, 10)}…${npub.slice(-6)}`}</p>
          {error && <p className="sht-error">{error}</p>}
          <button type="button" className="primary nid-done" onClick={copy}>
            {copied ? t("Zkopírováno") : t("Kopírovat")}
          </button>
          <p className="sht-sub nid-note">{t("Veřejný. Můžeš ho dát komukoli.")}</p>
        </div>
      </Screen>
    </Sheet>
  );
}
