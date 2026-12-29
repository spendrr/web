// The unlock screen: the user's own avatar, a greeting, and one way in (the fingerprint, the password, or a plain
// button for a wallet without a password). Everything hangs from the top, clear of the keyboard, and what comes and
// goes (an error, Caps Lock) has its own line under the field, so nothing ever moves under a finger.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import markCream from "../assets/header-mark-cream.png";
import markInk from "../assets/header-mark-ink.png";
import { hapticError } from "../lib/ui/haptics";
import { useT } from "../lib/i18n";
import { readLockFace } from "../lib/ui/lockFace";
import { UNLOCK_SHAKE } from "../lib/ui/shake";
import Avatar from "./Avatar";
import { EyeIcon, WarningIcon } from "./BannerIcons";
import { FingerprintIcon } from "./SettingsIcons";
import "./UnlockScreen.css";

type FaceState = "idle" | "busy" | "open";

const FACE_PX = 96;

// Who the wallet belongs to. The ring around it is the only sign of work: it runs while the wallet opens and closes
// once it really is open. unlockFlight.ts flies the picture to the header and back.
function Face({ state }: { state: FaceState }) {
  const [face] = useState(readLockFace);
  return (
    <div className={`unl-face is-${state}`} aria-hidden="true">
      <span className="unl-face-pic">
        {face ? (
          <Avatar seed={face.seed} photo={face.photo} size={FACE_PX} />
        ) : (
          <>
            <img className="unl-mark is-ink" src={markInk} alt="" draggable={false} />
            <img className="unl-mark is-cream" src={markCream} alt="" draggable={false} />
          </>
        )}
      </span>
      {/* pathLength 100: the dash below reads as a percentage of the ring. */}
      <svg className="unl-ring" viewBox="0 0 112 112" fill="none">
        <circle cx="56" cy="56" r="54" pathLength="100" />
      </svg>
    </div>
  );
}

// Mostly the plain label, sometimes a greeting by time of day or a welcome back.
function unlockHeading(): string {
  const welcome = "Vítej zpět";
  const r = Math.random();
  if (r < 0.3) return "Odemknout peněženku";
  if (r < 0.6) return welcome;
  const h = new Date().getHours();
  if (h >= 5 && h < 10) return "Dobré ráno";
  if (h >= 18 && h < 23) return "Dobrý večer";
  return welcome;
}

function ArrowIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

// A wallet without a password after a deliberate lock: one button. (A cold start opens such a wallet by itself, see
// the deviceAttemptRef effect in App.tsx.)
export function DeviceLockScreen({
  opened,
  disabled,
  onUnlock,
  onSetPassword,
}: {
  opened: boolean;
  disabled: boolean;
  onUnlock: () => void;
  onSetPassword: () => void;
}) {
  const t = useT();
  const [heading] = useState(unlockHeading);
  return (
    <div className="unl">
      <Face state={opened ? "open" : "idle"} />
      <h1 className="unl-title">{t(heading)}</h1>
      <button type="button" className="primary unl-plain" disabled={disabled} onClick={onUnlock}>
        {t("Odemknout")}
      </button>
      <button type="button" className="unl-link unl-foot" disabled={disabled} onClick={onSetPassword}>
        {t("Nastavit heslo")}
      </button>
    </div>
  );
}

// Before there is anything to unlock with: the app has not looked yet (nothing but the face, so the unlock screen that
// follows takes over without a jump), a wallet without a password is opening by itself, or it could not.
export function OpeningScreen({
  busy = false,
  error = null,
  onRetry,
  onDelete,
}: {
  busy?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onDelete?: () => void;
}) {
  const t = useT();
  return (
    <div className="unl">
      <div role="status" aria-label={error ? undefined : t("Otevírám…")}>
        <Face state={busy ? "busy" : "idle"} />
      </div>
      {error && (
        <>
          <h1 className="unl-title">{t("Peněženku nejde otevřít")}</h1>
          <p className="unl-line unl-why">{error}</p>
          <button type="button" className="primary unl-plain" onClick={onRetry}>
            {t("Zkusit znovu")}
          </button>
          <button type="button" className="unl-link unl-foot is-danger" onClick={onDelete}>
            {t("Smazat peněženku")}
          </button>
        </>
      )}
    </div>
  );
}

// Typing, paste, drop and composition all arrive as an InputEvent with one of
// these inputTypes; autofill arrives as a plain Event or "insertReplacementText".
function isAutofillInput(ev: Event): boolean {
  if (!(ev instanceof InputEvent)) return true;
  return ev.inputType === "insertReplacementText" || ev.inputType === "";
}

export default function UnlockForm({
  onSubmit,
  onReset,
  onBiometric,
  onAutoBiometric,
  error,
  workerLostReason,
  busy,
  awaitingFinger,
  opened,
}: {
  onSubmit: (password: string) => void;
  onReset: () => void;
  onBiometric?: () => void;
  onAutoBiometric?: () => void;
  error: string | null;
  workerLostReason: string | null;
  busy: boolean;
  awaitingFinger: boolean;
  opened: boolean;
}) {
  const t = useT();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  // With a biometric credential enrolled, the fingerprint is the one-tap
  // path and the password field waits behind "Použít heslo". Asked for by
  // itself where App allows it (onAutoBiometric); the button stays for a
  // browser that refuses a prompt without a tap.
  const [usePassword, setUsePassword] = useState(!onBiometric);
  // Picked once per mount so the heading does not change while typing.
  const [heading] = useState(unlockHeading);
  const wayInRef = useRef<HTMLDivElement>(null);

  // Only for a page the user is looking at: a hidden or unfocused one waits.
  useEffect(() => {
    if (!onAutoBiometric || usePassword) return;
    let timer: number | undefined;
    // A zero timeout, not a direct call: a cleanup that runs right away (StrictMode) must be able to cancel it.
    const attempt = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.visibilityState === "visible" && document.hasFocus()) onAutoBiometric();
      }, 0);
    };
    attempt();
    window.addEventListener("focus", attempt);
    document.addEventListener("visibilitychange", attempt);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", attempt);
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [onAutoBiometric, usePassword]);

  useEffect(() => {
    if (!error) return;
    hapticError();
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      wayInRef.current?.animate(UNLOCK_SHAKE, { duration: 480, easing: "linear" });
    }
  }, [error]);

  const unlocking = busy && !awaitingFinger;
  const readCapsLock = (e: KeyboardEvent<HTMLInputElement>) => setCapsLock(e.getModifierState("CapsLock"));

  return (
    <form
      className="unl"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && password) onSubmit(password);
      }}
    >
      <Face state={opened ? "open" : unlocking ? "busy" : "idle"} />
      <h1 className="unl-title">{t(heading)}</h1>
      <div className="unl-way" ref={wayInRef}>
        {usePassword ? (
          <div className={`unl-field${error ? " is-wrong" : ""}`}>
            <input
              type={showPassword ? "text" : "password"}
              placeholder={t("Heslo")}
              aria-label={t("Heslo")}
              aria-invalid={error ? true : undefined}
              value={password}
              autoFocus
              autoComplete="current-password"
              onChange={(e) => {
                const next = e.target.value;
                setPassword(next);
                // A password manager fills the whole field in one non-typing
                // event into an empty field: submit it right away. Typing,
                // paste and edits never match, so nothing is sent unseen.
                if (!busy && password === "" && next !== "" && isAutofillInput(e.nativeEvent)) onSubmit(next);
              }}
              onKeyDown={readCapsLock}
              onKeyUp={readCapsLock}
              onBlur={() => setCapsLock(false)}
            />
            <button
              type="button"
              className="unl-eye"
              aria-label={showPassword ? t("Skrýt heslo") : t("Zobrazit heslo")}
              aria-pressed={showPassword}
              onClick={() => setShowPassword((v) => !v)}
            >
              <EyeIcon crossed={showPassword} />
            </button>
            <button
              type="submit"
              className="unl-go"
              disabled={busy || !password}
              aria-busy={unlocking}
              aria-label={unlocking ? t("Odemykám") : t("Odemknout")}
            >
              <ArrowIcon />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="unl-finger"
            disabled={unlocking}
            aria-busy={unlocking}
            aria-label={unlocking ? t("Odemykám") : t("Odemknout otiskem")}
            onClick={onBiometric}
          >
            <FingerprintIcon />
          </button>
        )}
      </div>
      <p className={`unl-line${error || capsLock ? " is-danger" : ""}`} role={error ? "alert" : undefined}>
        {error ?? (capsLock ? t("Máš zapnutý Caps Lock.") : "")}
      </p>
      {onBiometric && (
        <button
          type="button"
          className="unl-link"
          disabled={usePassword ? unlocking : busy}
          onClick={() => {
            if (!usePassword) setUsePassword(true);
            else onBiometric();
          }}
        >
          {usePassword ? t("Odemknout otiskem") : t("Použít heslo")}
        </button>
      )}
      {workerLostReason && (
        <div className="banner banner-warning unl-lost">
          <WarningIcon />
          <span>
            {t("Peněženka se restartovala. Data jsou v pořádku, stačí se přihlásit.")}
            <br />
            <code>{workerLostReason}</code>
          </span>
        </div>
      )}
      <button type="button" className="unl-link unl-foot" onClick={onReset}>
        {t("Zapomenuté heslo?")}
      </button>
    </form>
  );
}
