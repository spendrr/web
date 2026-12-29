import { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar";
import { BooleanSwitch } from "./BooleanSwitch";
import { Screen, Sheet, useSheetClose } from "./sheet/PaySheet";
import { ShareLinkResult, useCopyLink } from "./sheet/ShareLink";
import type { WalletClient } from "../lib/wallet/bark";
import { NAME_DOMAIN, checkHandle, handleUrl, type HandleProblem } from "../lib/names/handle";
import { FRIEND_BARE_ATTEMPTS, friendHandle } from "../lib/names/friendName";
import { useT } from "../lib/i18n";
import { fetchMyName, lookupName, releaseMyName, saveName, setMyLnAddress, setMyPhoto, type NameError } from "../lib/names/names";
import { forgetReleasedName, rememberReleasedName, wasReleasedBy } from "../lib/names/releasedNames";
import { getCachedName, setCachedName, setHasHandle } from "../lib/names/nameTouch";
import { invalidateChatNameBinding } from "../lib/chat/chatClient";
import { reportError } from "../lib/appErrors";
import { hadPhoto, markHadPhoto, prepareProfilePhoto } from "../lib/names/photo";
import { useDesignVersion } from "../lib/ui/designVersion";
import "./ProfileSheet.css";

// "Profil": the user's public @handle, an abstract avatar drawn from their
// address, and a QR that points at spendrr.app/@handle.
//
// The registry (worker/names.ts) is the source of truth, not this component:
// on open it asks the server which name, if any, this wallet's mailbox owns,
// and every change goes back through the same mailbox proof. It
// first shows the last name it saw (nameTouch.ts's getCachedName) and skips
// the server entirely: the proof queues behind the wallet worker's post-unlock
// work, so right after a reload the question alone took tens of seconds.
// "Zkusit znovu" and every change still go to the server. A failed read is
// its own state and is never treated as "no name", so a network blip can't
// offer a second registration on top of a real one.
//
// Nothing is registered without a tap. The suggested name (anonymous-pea and
// friends, derived from the address) is only a proposal until "Zaregistrovat".

type Mine =
  | { state: "loading" }
  | { state: "error" }
  | { state: "none" }
  | { state: "registered"; name: string; address: string; lnAddress: boolean; photo?: string };

type Phase = "profile" | "edit" | "release" | "photo";

// How many suggestions to try before giving up on an auto-registration: the
// bare "anonymous-pea" is common, so the first few can already be taken.
const SUGGESTION_ATTEMPTS = 6;

function problemText(problem: HandleProblem, t: (cs: string) => string): string {
  switch (problem) {
    case "empty":
      return t("Napiš jméno.");
    case "too-short":
      return t("Jméno má mít aspoň 3 znaky.");
    case "too-long":
      return t("Jméno může mít nejvýš 20 znaků.");
    case "chars":
      return t("Použij jen malá písmena bez diakritiky, čísla, _ a -.");
    case "edge":
      return t("Jméno nesmí začínat ani končit znakem _ nebo -.");
    case "reserved":
      return t("Tohle jméno je vyhrazené.");
  }
}

function errorText(error: NameError, t: (cs: string) => string): string {
  switch (error) {
    case "taken":
      return t("Tohle jméno už má někdo jiný.");
    case "quarantined":
      return t("Tohle jméno se teď nedá použít. Zkus jiné.");
    case "rate-limited":
      return t("Jméno jsi měnil/a příliš často. Zkus to později, limit je 10 změn za 30 dní.");
    case "throttled":
      return t("Moc požadavků najednou. Zkus to za chvíli.");
    case "invalid":
      return t("Neplatné jméno.");
    case "reserved":
      return t("Tohle jméno je vyhrazené.");
    case "bad-address":
      return t("Adresa peněženky není platná.");
    case "banned":
      return t("Tahle peněženka nemůže registrovat jména.");
    case "clock":
      return t("Čas na tomhle zařízení se liší od skutečného. Zapni v nastavení telefonu automatický čas a zkus to znovu.");
    case "auth":
      return t("Server neuznal ověření peněženky. Zkus to za chvíli znovu.");
    case "network":
      return t("Server nedostupný");
  }
}

// What the live check in the edit screen knows about the typed name.
type Availability =
  | { query: string; state: "free" | "yours" | "taken" | "quarantined" | "released" | "reserved" | "invalid" | "unknown" }
  | null;

export default function ProfileSheet({
  wallet,
  address,
  intent,
  onClose,
}: {
  wallet: WalletClient;
  address: string | null;
  // "ln": opened from the setup sheet's Lightning address step. Without a name the first screen claims one and turns
  // the address on in one go (the service note sits right above the button, so the tap is the consent); with a name
  // and the address off it opens on the existing confirm.
  intent?: "ln";
  onClose: () => void;
}) {
  const t = useT();
  // The suggested name reads off the character avatar (friendName.ts).
  const suggest = friendHandle;
  // Which of the bare suggestions is on screen; registering starts from it, so the name shown is the one taken.
  const [suggestN, setSuggestN] = useState(0);
  const { closing, closeThen } = useSheetClose();
  const close = () => closeThen(onClose);

  const [phase, setPhase] = useState<Phase>("profile");
  // The prepared picture waiting for "Nahrát"; nothing is sent before that.
  const [draft, setDraft] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [mine, setMine] = useState<Mine>(() => {
    const cached = address ? getCachedName(address) : null;
    return cached ? { state: "registered", ...cached } : { state: "loading" };
  });
  const [attempt, setAttempt] = useState(0);
  const v2 = useDesignVersion() === "v2";
  const havingPhoto = mine.state === "registered" && !!mine.photo;
  useEffect(() => {
    if (havingPhoto) markHadPhoto();
  }, [havingPhoto]);
  const photosOn = v2 || havingPhoto || hadPhoto();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [touched, setTouched] = useState(false);
  const [availability, setAvailability] = useState<Availability>(null);
  // Turning the Lightning address on asks first (it puts a service in the
  // payment path); turning it off does not.
  const forLn = intent === "ln";
  // Opened for the Lightning address on a name that has it off: straight to the confirm, once, from the cached name
  // here or from the first read below ("Teď ne" then leaves the profile as usual).
  const [cachedAtOpen] = useState(() => (forLn && address ? getCachedName(address) : null));
  const lnConfirmOffered = useRef(cachedAtOpen !== null);
  const [lnConfirm, setLnConfirm] = useState(() => cachedAtOpen !== null && !cachedAtOpen.lnAddress);

  useEffect(() => {
    if (!address) return;
    if (attempt === 0) {
      const cached = getCachedName(address);
      if (cached) {
        setMine({ state: "registered", ...cached });
        return;
      }
    }
    let cancelled = false;
    fetchMyName(wallet)
      .then((result) => {
        if (cancelled) return;
        setHasHandle(result !== null);
        if (forLn && result && !lnConfirmOffered.current) {
          lnConfirmOffered.current = true;
          if (!result.lnAddress) setLnConfirm(true);
        }
        setMine(
          result
            ? {
                state: "registered",
                name: result.name,
                address: result.address,
                lnAddress: result.lnAddress,
                photo: result.photo,
              }
            : { state: "none" },
        );
      })
      .catch(() => {
        if (!cancelled) setMine({ state: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [wallet, address, attempt, forLn]);

  // Every answer the server gives (the read above and each change below ends
  // in setMine) is the new cached state; a loading or failed read says nothing.
  useEffect(() => {
    if (!address) return;
    if (mine.state === "registered") {
      setCachedName(address, { name: mine.name, address: mine.address, lnAddress: mine.lnAddress, photo: mine.photo });
    } else if (mine.state === "none") {
      setCachedName(address, null);
    }
  }, [mine, address]);

  // A reserved name is not turned away here: a mailbox the Worker names as its
  // owner may register it, and the server is the one that knows.
  const check = checkHandle(input, { allowReserved: true });
  const typed = check.ok ? check.handle : null;

  // Live "is it free?" for the edit screen, debounced. Keyed by the name it
  // was asked about, so an answer for an earlier keystroke is never shown.
  useEffect(() => {
    if (phase !== "edit" || typed === null) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const result = await lookupName(typed, controller.signal);
      if (cancelled) return;
      if (result.kind === "found") {
        const own = mine.state === "registered" && mine.name === result.name;
        setAvailability({ query: typed, state: own ? "yours" : "taken" });
      } else if (result.kind === "absent") {
        const released = result.status === "quarantined" && wasReleasedBy(typed, address);
        setAvailability({ query: typed, state: released ? "released" : result.status });
      } else {
        setAvailability({ query: typed, state: "unknown" });
      }
    }, 350);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [phase, typed, mine, address]);

  const currentAvailability = availability && availability.query === typed ? availability.state : null;

  // Mirrors worker/names.ts's SetResult: only address-updated/unchanged leave
  // lnAddress as it was; a fresh claim or a rename always starts it off.
  const lnAddressAfterSave = (action: string, previous: boolean): boolean =>
    action === "address-updated" || action === "unchanged" ? previous : false;

  // The Lightning address step's second half, right after a first name is claimed. If it fails the name stays
  // registered with the address off, the error shows and the switch on the profile retries; the setup step stays
  // open, since it counts as done only with the address on.
  const turnOnAfterClaim = async (claimed: { name: string; address: string }) => {
    const result = await setMyLnAddress(wallet, true);
    setMine({ state: "registered", ...claimed, lnAddress: result.ok ? result.lnAddress : false });
    if (!result.ok) {
      fail(result.error);
      // The confirm's "Zapnout" is the retry.
      setLnConfirm(true);
    }
    // lud16 in the kind 0 profile follows the address.
    invalidateChatNameBinding();
  };

  const registerSuggestion = async () => {
    if (!address || busy) return;
    setBusy(true);
    setMessage(null);
    for (let i = 0; i < SUGGESTION_ATTEMPTS; i++) {
      const result = await saveName(wallet, suggest(address, suggestN + i), address);
      if (result.ok) {
        forgetReleasedName(result.name);
        setHasHandle(true);
        invalidateChatNameBinding();
        if (forLn) await turnOnAfterClaim(result);
        else setMine({ state: "registered", name: result.name, address: result.address, lnAddress: false });
        setBusy(false);
        return;
      }
      if (result.error !== "taken" && result.error !== "quarantined") {
        fail(result.error);
        setBusy(false);
        return;
      }
    }
    setMessage(t("Nepodařilo se najít volné jméno. Zvol si vlastní."));
    setBusy(false);
  };

  const saveTyped = async () => {
    setTouched(true);
    if (!address || busy || !check.ok) return;
    setBusy(true);
    setMessage(null);
    const previousLnAddress = mine.state === "registered" ? mine.lnAddress : false;
    const firstClaim = mine.state !== "registered";
    const result = await saveName(wallet, check.handle, address);
    if (!result.ok) {
      setBusy(false);
      fail(result.error);
      return;
    }
    if (mine.state === "registered" && mine.name !== result.name) rememberReleasedName(mine.name, address);
    forgetReleasedName(result.name);
    setHasHandle(true);
    invalidateChatNameBinding();
    if (forLn && firstClaim) {
      await turnOnAfterClaim(result);
      setBusy(false);
      setPhase("profile");
      return;
    }
    setBusy(false);
    setMine({
      state: "registered",
      name: result.name,
      address: result.address,
      lnAddress: lnAddressAfterSave(result.action, previousLnAddress),
      photo: mine.state === "registered" ? mine.photo : undefined,
    });
    setPhase("profile");
  };

  const fixAddress = async () => {
    if (!address || busy || mine.state !== "registered") return;
    setBusy(true);
    setMessage(null);
    const previousLnAddress = mine.lnAddress;
    const result = await saveName(wallet, mine.name, address);
    setBusy(false);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    setMine({
      state: "registered",
      name: result.name,
      address: result.address,
      lnAddress: lnAddressAfterSave(result.action, previousLnAddress),
      photo: mine.photo,
    });
    // The avatar (and the kind 0 picture) follows the address.
    invalidateChatNameBinding();
  };

  const toggleLnAddress = async (enabled: boolean) => {
    if (busy || mine.state !== "registered") return;
    setBusy(true);
    setMessage(null);
    const result = await setMyLnAddress(wallet, enabled);
    setBusy(false);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    setMine({ ...mine, lnAddress: result.lnAddress });
    setLnConfirm(false);
    // lud16 in the kind 0 profile follows this switch.
    invalidateChatNameBinding();
  };

  const release = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const result = await releaseMyName(wallet);
    setBusy(false);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    if (mine.state === "registered" && address) rememberReleasedName(mine.name, address);
    setHasHandle(false);
    invalidateChatNameBinding();
    setMine({ state: "none" });
    setPhase("profile");
  };

  const avatarSeed = mine.state === "registered" ? mine.address : (address ?? "");
  const lnAddressText = mine.state === "registered" ? `${mine.name}@${NAME_DOMAIN}` : null;
  const { copied: lnCopied, copy: copyLnAddress } = useCopyLink(lnAddressText);
  // The standalone page where anyone picks an amount and gets an invoice (spendrr.app/tip/<name>).
  const { copied: tipCopied, copy: copyTipLink } = useCopyLink(
    mine.state === "registered" && mine.lnAddress ? `${window.location.origin}/tip/${mine.name}` : null,
  );

  // A connection or server failure is not about anything on this screen, so it
  // goes to the island; the inline slot stays for errors about the typed name.
  // Without a Dashboard to show it, it stays inline.
  const fail = (error: NameError) => {
    if (error === "network" && reportError(new Error(errorText(error, (cs) => cs)))) {
      setMessage(null);
      return;
    }
    setMessage(errorText(error, t));
  };

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    setMessage(null);
    try {
      setDraft(await prepareProfilePhoto(file));
    } catch {
      setDraft(null);
      setMessage(t("Obrázek se nepodařilo načíst."));
    }
  };

  const savePhoto = async (dataUrl: string | null) => {
    if (busy || mine.state !== "registered") return;
    setBusy(true);
    setMessage(null);
    const result = await setMyPhoto(wallet, dataUrl);
    setBusy(false);
    if (!result.ok) {
      if (result.error === "closed") setMessage(t("Nahrávání fotek teď není dostupné."));
      else if (result.error === "rate-limited") setMessage(t("Fotku jsi měnil/a příliš často. Zkus to později."));
      else if (result.error === "banned") setMessage(t("Tahle peněženka nemůže nahrávat fotky."));
      else fail(result.error);
      return;
    }
    setMine({ ...mine, photo: result.photo });
    setDraft(null);
    setPhase("profile");
  };

  const startEdit = () => {
    if (mine.state !== "registered") return;
    setInput(`@${mine.name}`);
    setTouched(false);
    setMessage(null);
    setAvailability(null);
    setPhase("edit");
  };

  let body;
  let screenKey: string = phase;
  if (!address) {
    screenKey = "no-address";
    body = (
      <Screen>
        <h2 className="sht-title">{t("Profil")}</h2>
        <p className="sht-sub">{t("Zatím nemáme tvoji adresu. Zkus to za chvíli znovu.")}</p>
        <button type="button" className="secondary sht-wide" onClick={close}>
          {t("Zavřít")}
        </button>
      </Screen>
    );
  } else if (phase === "photo" && mine.state === "registered") {
    const choose = () => fileInput.current?.click();
    const another = draft || mine.photo ? t("Vybrat jinou") : t("Vybrat fotku");
    body = (
      <Screen>
        <div className="prf-body">
          <button
            type="button"
            className="prf-close"
            disabled={busy}
            aria-label={t("Zrušit")}
            onClick={() => {
              setDraft(null);
              setMessage(null);
              setPhase("profile");
            }}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          <h2 className="sht-title">{t("Profilová fotka")}</h2>
          <div className="prf-head">
            {draft ? (
              <img className="prf-photo-draft" src={draft} width={128} height={128} alt="" />
            ) : (
              <Avatar seed={avatarSeed} photo={mine.photo} size={128} />
            )}
          </div>
          <p className="sht-sub">{t("Fotka je veřejná: uvidí ji kdokoli, kdo otevře tvoje @jméno.")}</p>
          {message && <p className="sht-error">{message}</p>}
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void pickPhoto(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {draft && (
            <button type="button" className="primary sht-wide" disabled={busy} onClick={() => void savePhoto(draft)}>
              {busy ? t("Ukládám…") : t("Nahrát")}
            </button>
          )}
          {photosOn && (
            <button type="button" className={`${draft ? "secondary" : "primary"} sht-wide`} disabled={busy} onClick={choose}>
              {another}
            </button>
          )}
          {mine.photo && !draft && (
            <button type="button" className="sht-link" disabled={busy} onClick={() => void savePhoto(null)}>
              {t("Odebrat fotku")}
            </button>
          )}
        </div>
      </Screen>
    );
  } else if (phase === "release") {
    body = (
      <Screen>
        <h2 className="sht-title">{t("Odebrat jméno?")}</h2>
        <p className="sht-sub">
          {t("Lidé ti přes @jméno přestanou moct platit. Jméno se 30 dní nikomu jinému nepřidělí a ty si ho můžeš vzít zpět.")}
        </p>
        {message && <p className="sht-error">{message}</p>}
        <div className="sht-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setMessage(null);
              setPhase("profile");
            }}
          >
            {t("Zrušit")}
          </button>
          <button type="button" className="primary" disabled={busy} onClick={() => void release()}>
            {busy ? t("Odebírám…") : t("Odebrat jméno")}
          </button>
        </div>
      </Screen>
    );
  } else if (phase === "edit") {
    const showProblem = touched && !check.ok;
    const status =
      currentAvailability === "free"
        ? t("Jméno je volné.")
        : currentAvailability === "yours"
          ? t("Tohle jméno už máš.")
          : currentAvailability === "taken"
            ? t("Tohle jméno už má někdo jiný.")
            : currentAvailability === "released"
              ? t("Tvoje, jde vzít zpět.")
              : currentAvailability === "quarantined"
              ? t("Tohle jméno se teď nedá použít.")
              : currentAvailability === "reserved"
                ? t("Vyhrazené jméno. Uložit ho jde jen jeho majiteli.")
                : currentAvailability === "unknown"
                  ? t("Dostupnost neověřena")
                  : null;
    const statusBad =
      currentAvailability === "taken" || currentAvailability === "quarantined";
    // Someone without a name yet is choosing one, not changing one.
    const firstName = mine.state !== "registered";
    body = (
      <Screen>
        <h2 className="sht-title">{firstName ? t("Vlastní jméno") : t("Změnit jméno")}</h2>
        <input
          className="sht-field"
          value={input}
          placeholder={t("@jmeno")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={40}
          aria-invalid={showProblem}
          onChange={(e) => {
            setInput(e.target.value);
            setTouched(true);
            setMessage(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void saveTyped();
          }}
        />
        {showProblem && !check.ok ? (
          <p className="sht-error">{problemText(check.problem, t)}</p>
        ) : status ? (
          <p className={statusBad ? "sht-error" : "sht-sub"}>{status}</p>
        ) : (
          <p className="sht-sub">{t("3 až 20 znaků: malá písmena, čísla, _ a -. Bez diakritiky.")}</p>
        )}
        {message && <p className="sht-error">{message}</p>}
        <p className="sht-sub">
          {firstName
            ? t("Jméno je veřejné.")
            : t("Jméno je veřejné. Staré jméno se 30 dní nikomu jinému nepřidělí a platby na něj přestanou fungovat.")}
        </p>
        {forLn && firstName && (
          <p className="sht-sub">{t("Platby procházejí službou Spendrr. Vidí výši a vzkaz, peníze nedrží.")}</p>
        )}
        <div className="sht-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setMessage(null);
              setPhase("profile");
            }}
          >
            {t("Zrušit")}
          </button>
          <button type="button" className="primary" disabled={busy} onClick={() => void saveTyped()}>
            {busy ? t("Ukládám…") : forLn && firstName ? t("Zapnout") : t("Uložit jméno")}
          </button>
        </div>
        {mine.state === "registered" && (
          <button
            type="button"
            className="sht-link"
            disabled={busy}
            onClick={() => {
              setMessage(null);
              setPhase("release");
            }}
          >
            {t("Odebrat jméno")}
          </button>
        )}
      </Screen>
    );
  } else if (mine.state === "loading") {
    screenKey = "loading";
    body = (
      <Screen>
        <div className="prf-head">
          <Avatar seed={avatarSeed} size={88} />
          <p className="sht-sub">{t("Načítám…")}</p>
        </div>
      </Screen>
    );
  } else if (mine.state === "error") {
    screenKey = "error";
    body = (
      <Screen>
        <div className="prf-head">
          <Avatar seed={avatarSeed} size={88} />
          <h2 className="sht-title prf-handle">{t("Profil")}</h2>
        </div>
        <p className="sht-sub">{t("Jméno se nepodařilo načíst. Zkontroluj připojení a zkus to znovu.")}</p>
        <div className="sht-actions">
          <button type="button" className="secondary" onClick={close}>
            {t("Zavřít")}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setMine({ state: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            {t("Zkusit znovu")}
          </button>
        </div>
      </Screen>
    );
  } else if (mine.state === "none") {
    screenKey = "none";
    const suggestion = suggest(address, suggestN);
    const customName = () => {
      setInput("");
      setTouched(false);
      setMessage(null);
      setAvailability(null);
      setPhase("edit");
    };
    body = (
      <Screen>
        <div className="prf-body">
          <button type="button" className="prf-close" onClick={close} aria-label={t("Zavřít")}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          <div className="prf-head prf-head-tight">
            <Avatar seed={avatarSeed} size={96} />
            <h2 className="sht-title prf-handle">{forLn ? t("Tvoje Lightning adresa") : t("Zatím nemáš jméno")}</h2>
          </div>
          <p className="sht-sub">
            {forLn
              ? t("Kdokoli ti na ni pošle bitcoin, i bez Spendrru.")
              : t("S veřejným @jménem ti kdokoli ve Spendrru pošle platbu, aniž by potřeboval tvoji adresu.")}
          </p>
          <div className="prf-suggest">
            {forLn ? (
              <span
                className="prf-suggest-name prf-suggest-addr"
                key={suggestion}
                style={{ "--chars": `${suggestion.length + NAME_DOMAIN.length + 1}` } as React.CSSProperties}
              >
                {suggestion}
                <span className="prf-suggest-domain">@{NAME_DOMAIN}</span>
              </span>
            ) : (
              <span className="prf-suggest-name" key={suggestion}>
                @{suggestion}
              </span>
            )}
            <button
              type="button"
              className="prf-suggest-swap"
              disabled={busy}
              aria-label={t("Jiný")}
              onClick={() => setSuggestN((n) => (n + 1) % FRIEND_BARE_ATTEMPTS)}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
                <path d="M3 21v-5h5" />
                <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
          </div>
          {message && <p className="sht-error">{message}</p>}
          {forLn && <p className="sht-sub prf-claim-note">{t("Platby procházejí službou Spendrr. Vidí výši a vzkaz, peníze nedrží.")}</p>}
          <button type="button" className="primary sht-wide" disabled={busy} onClick={() => void registerSuggestion()}>
            {busy ? (forLn ? t("Zapínám…") : t("Registruji…")) : forLn ? t("Zapnout") : t("Zaregistrovat")}
          </button>
          <button type="button" className="sht-link" disabled={busy} onClick={customName}>
            {t("Vlastní jméno")}
          </button>
        </div>
      </Screen>
    );
  } else {
    screenKey = "registered";
    const registered = mine;
    // Asking before the Lightning address goes on: the question and its two
    // buttons take the place of the QR, so they are never below the fold of a
    // phone-sized sheet, and no switch claims "on" before the server says so.
    const confirming = lnConfirm && !registered.lnAddress;
    body = (
      <Screen>
        <div className="prf-body">
          <button type="button" className="prf-close" onClick={close} aria-label={t("Zavřít")}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          {/* One address in two spellings: the full "pavel@spendrr.app" is what
              is shown, "@pavel" is the short way to type it in Spendrr. The
              domain is muted and dashed while the Lightning address is off,
              because until then the full form only works from Spendrr; tapping
              it offers to turn it on, and once on, tapping copies it. */}
          <div className="prf-head">
            <div className="prf-avatar">
              <Avatar seed={avatarSeed} photo={registered.photo} size={88} />
              {(photosOn || registered.photo) && (
                <button
                  type="button"
                  className="prf-avatar-edit"
                  disabled={busy}
                  aria-label={t("Profilová fotka")}
                  onClick={() => {
                    setMessage(null);
                    setDraft(null);
                    setPhase("photo");
                  }}
                >
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {/* Lucide pencil (ISC). */}
                    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
                    <path d="m15 5 4 4" />
                  </svg>
                </button>
              )}
            </div>
            <div className="prf-addr-card">
              <h2 className="sht-title prf-handle prf-address">
                <button
                  type="button"
                  className={`prf-address-btn${registered.lnAddress ? " is-on" : ""}`}
                  disabled={busy}
                  title={registered.lnAddress ? t("Kopírovat") : t("Zapnout Lightning adresu")}
                  onClick={() => (registered.lnAddress ? copyLnAddress() : setLnConfirm(true))}
                >
                  {registered.name}
                  <span className="prf-address-domain">@{NAME_DOMAIN}</span>
                </button>
              </h2>
              <p className="sht-sub prf-address-hint">
                {registered.lnAddress && lnCopied ? (
                  t("Zkopírováno")
                ) : (
                  <>
                    {t("Ve Spendrru stačí napsat")} <strong>@{registered.name}</strong>
                  </>
                )}
              </p>
            </div>
          </div>
          {registered.address !== address && (
            <p className="prf-preview">
              {t("Jméno ukazuje na jinou adresu, než má tahle peněženka. Lidé by ti platili jinam.")}{" "}
              <button type="button" className="link-btn" disabled={busy} onClick={() => void fixAddress()}>
                {t("Opravit adresu")}
              </button>
            </p>
          )}
          {message && <p className="sht-error">{message}</p>}
          {!confirming && (
            <>
          <ShareLinkResult
            link={handleUrl(window.location.origin, registered.name)}
            shareText={
              registered.lnAddress
                ? `${t("Pošli mi bitcoin na")} ${registered.name}@${NAME_DOMAIN} (${t("ve Spendrru stačí")} @${registered.name})`
                : t("Pošli mi bitcoin ve Spendrru")
            }
            qrSize={232}
            compact
            hideLink
          />
          <p className="prf-quiet">
            <button type="button" onClick={startEdit}>
              {t("Změnit jméno")}
            </button>
            {registered.lnAddress && (
              <>
                <span aria-hidden="true">·</span>
                <button type="button" onClick={copyTipLink}>
                  {tipCopied ? t("Zkopírováno") : t("Zkopírovat donate odkaz")}
                </button>
              </>
            )}
          </p>
            </>
          )}
          <div className={`prf-ln${confirming ? " is-confirming" : ""}`}>
            {!confirming && (
              <div className="boolean-switch-row">
                <span className="boolean-switch-copy">{t("Lightning adresa")}</span>
                <BooleanSwitch
                  checked={registered.lnAddress}
                  disabled={busy}
                  onChange={(v) => (v ? setLnConfirm(true) : void toggleLnAddress(false))}
                  label={t("Lightning adresa")}
                />
              </div>
            )}
            {confirming ? (
              <div className="prf-ln-confirm">
                <p className="prf-ln-ask">{t("Zapnout Lightning adresu?")}</p>
                <p className="sht-sub prf-ln-note">{t("Platby procházejí službou Spendrr. Vidí výši a vzkaz, peníze nedrží.")}</p>
                <div className="sht-actions">
                  <button type="button" className="secondary" disabled={busy} onClick={() => setLnConfirm(false)}>
                    {t("Teď ne")}
                  </button>
                  <button type="button" className="primary" disabled={busy} onClick={() => void toggleLnAddress(true)}>
                    {t("Zapnout")}
                  </button>
                </div>
              </div>
            ) : (
              !registered.lnAddress && (
                <p className="sht-sub prf-ln-note">{t("Aby ti mohl poslat bitcoin kdokoli, i bez Spendrru.")}</p>
              )
            )}
          </div>
        </div>
      </Screen>
    );
  }

  return (
    <Sheet closing={closing} onBackdrop={phase === "profile" ? close : undefined} screenKey={screenKey}>
      {body}
    </Sheet>
  );
}
