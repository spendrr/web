// "Přidej Spendrr na plochu" (iOS browser tab only). Why it exists: see src/lib/vault/storageProtection.ts. iOS has no
// API that installs a web app, so this can only show the way: a small iPhone plays the Safari flow beside four short
// steps, in step with them (tap a step to jump to it).
//
// The animation draws iOS 26 Safari's default compact layout: ••• beside the address field, Share in its menu, "Přidat
// na plochu" further down the Share sheet's action list, then the confirmation with the "Open as Web App" switch (on
// by default) and "Přidat". Sources: Apple's iPhone User Guide (iOS 26), MacRumors and heise (2025); no change found
// for iOS 27, not checked on a device. Positions inside the menu and the confirmation are schematic; the order of the
// screens is not.
//
// Two variants, because the storage of a Home Screen web app is separate from Safari's and the installed app starts
// empty:
// - "onboarding": no wallet exists yet, so the advice is simply to create it in the installed app.
// - "wallet": a wallet already lives in this tab. The installed app has to be restored from the seed phrase, so while
//   the seed is not backed up the main action is the backup, not "Rozumím".
//
// Shared sheet primitives from sheet/PaySheet; styling in InstallAppSheet.css under the `ias-` prefix.
import { useEffect, useState } from "react";
import { localeFor, useLang, useT } from "../lib/i18n";
import { isIpad } from "../lib/vault/storageProtection";
import { Screen, Sheet, useSheetClose } from "./sheet/PaySheet";
import { GearIcon } from "./dashboard/icons";
import Avatar from "./Avatar";
import { ChatGlyph } from "./chat/ChatGlyph";
import headerMarkInk from "../assets/header-mark-ink.png";
import "./InstallAppSheet.css";
import { btcSymbolOn, withUnit } from "../lib/ui/unitSymbol";

// How long each scene runs; the Share scene has two taps and a sheet that grows.
const STEP_MS = [3200, 4400, 3200, 3600];
const STEPS = 4;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

// Lucide icons (ISC, https://lucide.dev), copied from lucide-icons/lucide main. Stand-ins for Safari's own SF Symbols,
// close in shape, not copies. Each entry is a list of elements: a path string or [tag, attrs].
type Glyph = (string | ["circle" | "rect", Record<string, number>])[];
const SHARE: Glyph = ["M12 2v13", "m16 6-4-4-4 4", "M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"];
const BOOKMARK: Glyph = [
  "M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z",
];
const BOOK_OPEN: Glyph = [
  "M12 5v16",
  "M20.001 19A2 2 0 0022 17V5a2 2 0 00-1.999-2L16 3.002A5 5 0 0012 5a5 5 0 00-4-2H4a2 2 0 00-2 2v12a2 2 0 001.999 2H8a5 5 0 014 2 5 5 0 014-2z",
];
const PLUS: Glyph = ["M5 12h14", "M12 5v14"];
const HAND: Glyph = [
  "M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2",
  "M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2",
  "M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8",
  "M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15",
];
const COPY: Glyph = [["rect", { width: 14, height: 14, x: 8, y: 8, rx: 2 }], "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"];
const GLASSES: Glyph = [
  ["circle", { cx: 6, cy: 15, r: 4 }],
  ["circle", { cx: 18, cy: 15, r: 4 }],
  "M14 15a2 2 0 0 0-2-2 2 2 0 0 0-2 2",
  "M2.5 13 5 7c.7-1.3 1.4-2 3-2",
  "M21.5 13 19 7c-.7-1.3-1.5-2-3-2",
];
const CHEVRON_DOWN: Glyph = ["m6 9 6 6 6-6"];
const CHEVRON_RIGHT: Glyph = ["m9 18 6-6-6-6"];
const ELLIPSIS: Glyph = [
  ["circle", { cx: 12, cy: 12, r: 1 }],
  ["circle", { cx: 19, cy: 12, r: 1 }],
  ["circle", { cx: 5, cy: 12, r: 1 }],
];
const STAR: Glyph = [
  "M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z",
];
const FILE_SEARCH: Glyph = [
  "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
  "M14 2v5a1 1 0 0 0 1 1h5",
  ["circle", { cx: 11.5, cy: 14.5, r: 2.5 }],
  "M13.3 16.3 15 18",
];
const SQUARE_PLUS: Glyph = [["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }], "M8 12h8", "M12 8v8"];
const PEN_LINE: Glyph = [
  "M13 21h8",
  "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
];
const PRINTER: Glyph = [
  "M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2",
  "M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6",
  ["rect", { x: 6, y: 14, width: 12, height: 8, rx: 1 }],
];
const X: Glyph = ["M18 6 6 18", "m6 6 12 12"];
const WIFI: Glyph = ["M12 20h.01", "M2 8.82a15 15 0 0 1 20 0", "M5 12.859a10 10 0 0 1 14 0", "M8.5 16.429a5 5 0 0 1 7 0"];
const SEARCH: Glyph = [["circle", { cx: 11, cy: 11, r: 8 }], "m21 21-4.34-4.34"];

// iOS's status bar: the time left of the island, signal, Wi-Fi and battery right of it. White over the Home Screen.
function StatusBar({ light }: { light: boolean }) {
  return (
    <div className={`ias-status${light ? " is-light" : ""}`}>
      <b>9:41</b>
      <span>
        <span className="ias-signal">
          <i />
          <i />
          <i />
          <i />
        </span>
        <Ico d={WIFI} />
        <span className="ias-battery" />
      </span>
    </div>
  );
}

function Ico({ d }: { d: Glyph }) {
  return (
    <svg className="ias-ico" viewBox="0 0 24 24" aria-hidden="true">
      {d.map((e, i) => {
        if (typeof e === "string") return <path key={i} d={e} />;
        const [tag, attrs] = e;
        return tag === "circle" ? <circle key={i} {...attrs} /> : <rect key={i} {...attrs} />;
      })}
    </svg>
  );
}

export default function InstallAppSheet({
  variant,
  needsSeed = false,
  onShowSeed,
  onContinueInBrowser,
  onNever,
  onClose,
}: {
  variant: "onboarding" | "wallet";
  // The seed has never been written down on this device.
  needsSeed?: boolean;
  onShowSeed?: () => void;
  // Onboarding only: carry on with what the user tapped before the sheet.
  onContinueInBrowser?: () => void;
  // Shown as "Nepřipomínat" when the sheet came up by itself.
  onNever?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const [step, setStep] = useState(0);
  // Bumped on every tap of a step, so tapping the step already shown replays its scene and restarts the timer.
  const [replay, setReplay] = useState(0);
  // Reduced motion: no autoplay; the steps still switch the picture on tap.
  const [autoplay] = useState(() => !prefersReducedMotion());
  // iPad Safari keeps Share in its top bar.
  const [ipad] = useState(isIpad);
  const backupFirst = variant === "wallet" && needsSeed && !!onShowSeed;

  useEffect(() => {
    if (!autoplay) return;
    const id = window.setTimeout(() => setStep((s) => (s + 1) % STEPS), STEP_MS[step]);
    return () => window.clearTimeout(id);
  }, [step, replay, autoplay]);

  // Where Share is depends on the iOS version and the tab layout (iOS 18 and the Top/Bottom layouts: in the bar; iOS 26
  // compact: under •••), and Safari's user agent does not tell them apart, so the hint names both. In iOS 26's Share
  // sheet "Přidat na plochu" sits in the list behind "Zobrazit další"; it can be missing until added under
  // "Upravit akce".
  const steps = [
    { text: ipad ? t("Nahoře klepni na Sdílet") : t("Klepni na Sdílet"), hint: ipad ? null : t("v iOS 26 pod •••") },
    { text: t("Zobrazit další, pak Přidat na plochu"), hint: t("chybí-li, dole Upravit akce") },
    { text: t("Klepni na Přidat"), hint: null },
    {
      text: variant === "onboarding" ? t("Otevři Spendrr z plochy") : t("Otevři ji a obnov seedem"),
      hint: null,
    },
  ];

  return (
    <Sheet closing={closing} onBackdrop={() => closeThen(onClose)} screenKey="install">
      <Screen className="ias">
        <h2 className="sht-title">{t("Přidej Spendrr na plochu")}</h2>
        <p className="sht-sub">
          {variant === "onboarding"
            ? t("Jinak iOS data po týdnu smaže. Peněženku založ až tam.")
            : t("Jinak iOS peněženku po týdnu smaže.")}
        </p>

        <div className="ias-demo">
          <PhoneDemo step={step} replay={replay} />
          <ol className="ias-steps">
            {steps.map((s, i) => (
              <li key={i}>
                <button
                  type="button"
                  className={`ias-step${i === step ? " is-active" : ""}`}
                  aria-current={i === step ? "step" : undefined}
                  onClick={() => {
                    setStep(i);
                    setReplay((r) => r + 1);
                  }}
                >
                  <span className="ias-n">{i + 1}</span>
                  <span className="ias-text">
                    {s.text}
                    {s.hint && <small>{s.hint}</small>}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </div>

        {backupFirst && <p className="ias-warn">{t("Appka začne prázdná. Nejdřív záloha.")}</p>}

        {backupFirst ? (
          <button type="button" className="primary sht-wide" onClick={() => closeThen(onShowSeed!)}>
            {t("Zapsat 12 slov")}
          </button>
        ) : (
          <button type="button" className="primary sht-wide" onClick={() => closeThen(onClose)}>
            {t("Rozumím")}
          </button>
        )}
        {backupFirst && (
          <button type="button" className="sht-link" onClick={() => closeThen(onClose)}>
            {t("Později")}
          </button>
        )}
        {/* Backed up already: the words are still what the installed app asks for, so they stay one tap away. */}
        {variant === "wallet" && !needsSeed && onShowSeed && (
          <button type="button" className="sht-link" onClick={() => closeThen(onShowSeed)}>
            {t("Zobrazit seed")}
          </button>
        )}
        {onContinueInBrowser && (
          <button type="button" className="sht-link" onClick={() => closeThen(onContinueInBrowser)}>
            {t("Pokračovat v prohlížeči")}
          </button>
        )}
        {onNever && (
          <button type="button" className="sht-link" onClick={() => closeThen(onNever)}>
            {t("Nepřipomínat")}
          </button>
        )}
      </Screen>
    </Sheet>
  );
}

// A schematic iPhone in iOS's own light look (like a photo of the phone, whatever the app theme). One scene per step,
// keyed by the step so its choreography (the tap, the menu, the sheet) replays on every visit.
function PhoneDemo({
  step,
  replay,
}: {
  step: number;
  replay: number;
}) {
  const t = useT();
  const lang = useLang();
  return (
    <div className="ias-phone" aria-hidden="true">
      <div className="ias-screen" key={`${step}-${replay}`} data-step={step}>
        {step < 3 && (
          <>
            <MiniHome />
            <div className="ias-bar">
              <span className="ias-bar-btn">
                <svg viewBox="0 0 24 24">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </span>
              <span className="ias-bar-url">spendrr.app</span>
              <span className="ias-bar-btn ias-bar-more">
                <span className="ias-dots">
                  <i />
                  <i />
                  <i />
                </span>
                {step === 0 && <span className="ias-tap ias-tap--more" />}
              </span>
            </div>
          </>
        )}

        {/* Steps 1 to 3 are drawn at the phone's real size in points (390 wide), laid out from screenshots of iOS 26
            Safari on an iPhone, then scaled down like MiniHome. */}
        {step === 0 && (
          <div className="ias-os">
            <div className="ias-menu">
              <span className="ias-menu-row ias-menu-row--target">
                <Ico d={SHARE} />
                {t("Sdílet")}
                <span className="ias-tap ias-tap--share" />
              </span>
              <span className="ias-menu-row">
                <Ico d={BOOKMARK} />
                {t("Přidat do sbírky Záložky")}
              </span>
              <span className="ias-menu-row">
                <Ico d={BOOK_OPEN} />
                {t("Přidat záložku do…")}
              </span>
              <hr />
              <span className="ias-menu-row">
                <Ico d={PLUS} />
                {t("Nový panel")}
              </span>
              <span className="ias-menu-row">
                <Ico d={HAND} />
                {t("Nový anonymní panel")}
              </span>
              <hr />
              <span className="ias-menu-foot">
                <span>
                  <Ico d={BOOK_OPEN} />
                  {t("Záložky")}
                </span>
                <span>
                  <Ico d={COPY} />
                  {t("Všechny panely")}
                </span>
              </span>
            </div>
          </div>
        )}

        {step === 1 && (
          <>
            <div className="ias-dim" />
            <div className="ias-os">
              {/* Opens half height; "Zobrazit další" grows it to full height and shows the list with the target. */}
              <div className="ias-share">
                <span className="ias-share-x">
                  <Ico d={X} />
                </span>
                <div className="ias-share-head">
                  <span className="ias-share-icon">
                    <img src="/apple-touch-icon.png" alt="" />
                  </span>
                  <span className="ias-share-title">
                    {/* The page title, as Safari shows it. */}
                    <b>self-custodial Bitcoin wallet</b>
                    <i>spendrr.app</i>
                    <em>
                      {t("Volby")}
                      <Ico d={CHEVRON_RIGHT} />
                    </em>
                  </span>
                </div>
                <hr className="ias-share-sep1" />
                {/* Share targets differ per phone: plain tiles, only "Více" is the same everywhere. */}
                <div className="ias-share-apps">
                  <span>
                    <i />
                    <b />
                  </span>
                  <span>
                    <i />
                    <b />
                  </span>
                  <span>
                    <i className="is-more">
                      <Ico d={ELLIPSIS} />
                    </i>
                    {t("Více")}
                  </span>
                </div>
                <hr className="ias-share-sep2" />
                <div className="ias-share-actions">
                  <span>
                    <i>
                      <Ico d={COPY} />
                    </i>
                    {t("Kopírovat")}
                  </span>
                  <span>
                    <i>
                      <Ico d={BOOKMARK} />
                    </i>
                    {t("Přidat do sbírky Záložky")}
                  </span>
                  <span>
                    <i>
                      <Ico d={GLASSES} />
                    </i>
                    {t("Přidat do seznamu četby")}
                  </span>
                  <span className="ias-share-more">
                    <i>
                      <Ico d={CHEVRON_DOWN} />
                      <span className="ias-tap ias-tap--more2" />
                    </i>
                    <span className="ias-swap">
                      <b>{t("Zobrazit další")}</b>
                      <b>{t("Zobrazit méně")}</b>
                    </span>
                  </span>
                </div>
                <div className="ias-share-list">
                  <span>
                    <Ico d={BOOK_OPEN} />
                    {t("Přidat záložku do…")}
                  </span>
                  <span>
                    <Ico d={STAR} />
                    {t("Přidat do oblíbených")}
                  </span>
                  <span>
                    <Ico d={FILE_SEARCH} />
                    {t("Hledat na stránce")}
                  </span>
                  <span className="ias-share-target">
                    <Ico d={SQUARE_PLUS} />
                    {t("Přidat na plochu")}
                    <span className="ias-tap ias-tap--add" />
                  </span>
                </div>
                <div className="ias-share-list ias-share-list--2">
                  <span>
                    <Ico d={PEN_LINE} />
                    {t("Anotovat")}
                  </span>
                  <span>
                    <Ico d={PRINTER} />
                    {t("Tisknout")}
                  </span>
                </div>
                <span className="ias-share-edit">{t("Upravit akce")}</span>
              </div>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <div className="ias-dim" />
            <div className="ias-os">
              <div className="ias-confirm">
                <div className="ias-confirm-head">
                  <span className="ias-confirm-close">
                    <Ico d={X} />
                  </span>
                  <b>{t("Přidat na plochu")}</b>
                  <span className="ias-confirm-add">
                    {t("Přidat")}
                    <span className="ias-tap ias-tap--confirm" />
                  </span>
                </div>
                {/* Safari fills the name from apple-mobile-web-app-title (index.html), editable, with a clear button. */}
                <div className="ias-confirm-app">
                  <img src="/apple-touch-icon.png" alt="" />
                  <span className="ias-confirm-name">
                    Spendrr
                    <i>
                      <Ico d={X} />
                    </i>
                  </span>
                  <span className="ias-confirm-url">https://spendrr.app/</span>
                </div>
                <div className="ias-confirm-toggle">
                  {t("Otevřít jako webovou aplikaci")}
                  <span className="ias-switch" />
                </div>
                {/* iOS's note under the switch: the English wording is from a simulator screenshot; the Czech one was never
                    seen, so it is drawn as lines rather than guessed. */}
                {lang === "en" ? (
                  <p className="ias-confirm-note">
                    An icon will be added to your Home Screen so you can quickly access this website.
                  </p>
                ) : (
                  <div className="ias-confirm-note">
                    <i />
                    <i className="is-short" />
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {step === 3 && (
          <div className="ias-home">
            <div className="ias-home-grid">
              {HOME_APPS.map((app) => (
                <span key={app.name} className="ias-cell">
                  <HomeApp app={app} />
                  <i>{t(app.name)}</i>
                </span>
              ))}
              <span className="ias-cell ias-app-new">
                <img src="/apple-touch-icon.png" alt="" />
                <i>Spendrr</i>
              </span>
            </div>
            <span className="ias-home-search">
              <Ico d={SEARCH} />
              {t("Hledat")}
            </span>
            <div className="ias-dock">
              {DOCK_APPS.map((app) => (
                <HomeApp key={app.name} app={app} />
              ))}
            </div>
          </div>
        )}
        <div className="ias-os">
          <StatusBar light={step === 3} />
        </div>
      </div>
      <div className="ias-island" />
    </div>
  );
}

// The Spendrr home screen behind Safari's bar, as exp/dashboard-proposal draws it: the 3D mark and the avatar (Profil)
// in the header, balance, Přijmout / scan / Odeslat, recent activity, the Zprávy | Nastavení dock. Drawn at a real
// 390 px phone width in the light theme's default colours, then scaled down to the drawn phone. Static.
function MiniHome() {
  const t = useT();
  const lang = useLang();
  const n = (v: number) => v.toLocaleString(localeFor(lang));
  return (
    <div className="ias-mini">
      <img className="ias-mini-mark" src={headerMarkInk} alt="" />
      <span className="ias-mini-me">
        {/* A seed that draws an orange fox. */}
        <Avatar seed="spendrr1503" size={40} dark={false} />
      </span>
      <div className="ias-mini-balance">
        <b>{btcSymbolOn() ? withUnit(n(21000), true) : n(21000)}</b>
        {!btcSymbolOn() && <span>sats</span>}
      </div>
      <div className="ias-mini-fiat">≈ 19,74 €</div>
      <div className="ias-mini-actions">
        <span className="ias-mini-btn">
          <svg viewBox="0 0 24 24">
            <path d="M17 7 7 17" />
            <path d="M15.5 17H7V8.5" />
          </svg>
          {t("Přijmout")}
        </span>
        <span className="ias-mini-scan">
          <svg viewBox="0 0 24 24">
            <path d="M4 8V6a2 2 0 0 1 2-2h2M20 8V6a2 2 0 0 0-2-2h-2M4 16v2a2 2 0 0 0 2 2h2M20 16v2a2 2 0 0 1-2 2h-2" />
            <rect x="9" y="9" width="6" height="6" rx="1" />
          </svg>
        </span>
        <span className="ias-mini-btn">
          {t("Odeslat")}
          <svg viewBox="0 0 24 24">
            <path d="M7 17 17 7" />
            <path d="M8.5 7H17v8.5" />
          </svg>
        </span>
      </div>
      <div className="ias-mini-heading">
        {t("Nedávná aktivita")}
        <span>{t("Zobrazit vše")}</span>
      </div>
      <div className="ias-mini-card">
        <MiniRow incoming kind={t("Přijato")} at={new Date(2026, 10, 24, 16, 49)} amount={`+${n(527)}`} />
        <MiniRow incoming kind={t("Přijato")} at={new Date(2026, 10, 24, 12, 34)} amount={`+${n(1499)}`} />
      </div>
      <nav className="ias-mini-bar">
        <span>
          <ChatGlyph />
          {t("Zprávy")}
        </span>
        <i />
        <span>
          <GearIcon />
          {t("Nastavení")}
        </span>
      </nav>
    </div>
  );
}

function MiniRow({ incoming = false, kind, at, amount }: { incoming?: boolean; kind: string; at: Date; amount: string }) {
  const lang = useLang();
  const locale = localeFor(lang);
  const when = `${at.toLocaleDateString(locale, { day: "numeric", month: "numeric" })} ${at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}`;
  return (
    <div className="ias-mini-row">
      <span className={`ias-mini-ico${incoming ? " is-in" : ""}`}>
        <svg viewBox="0 0 24 24">
          {incoming ? (
            <>
              <path d="M7 7L17 17" />
              <path d="M17 9.5V17H9.5" />
            </>
          ) : (
            <>
              <path d="M7 17L17 7" />
              <path d="M9.5 7H17V14.5" />
            </>
          )}
        </svg>
      </span>
      <span className="ias-mini-text">
        <b>{kind}</b>
        <i>{when}</i>
      </span>
      <b className={`ias-mini-amount${incoming ? " is-in" : ""}`}>
        {btcSymbolOn() ? withUnit(amount, true) : amount}
        {!btcSymbolOn() && <span> sats</span>}
      </b>
    </div>
  );
}

// Stand-in apps for the Home Screen in iOS's default look: coloured glossy tiles. The symbols are Lucide (ISC,
// https://lucide.dev, copied from lucide-icons/lucide main) and the colours plain, not Apple's artwork. The dock has
// no labels, as on iOS.
type HomeAppDef = {
  name: string;
  bg: string;
  fg?: string;
  glyph: string[];
  circles?: [number, number, number][];
  rects?: [number, number, number, number, number][];
};
const CALENDAR = { glyph: ["M8 2v3", "M16 2v3", "M3 9h18"], rects: [[3, 3, 18, 18, 2]] as [number, number, number, number, number][] };
const COMPASS = {
  glyph: ["m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"],
  circles: [[12, 12, 10]] as [number, number, number][],
};
const HOME_APPS: HomeAppDef[] = [
  { name: "Počasí", bg: "linear-gradient(180deg, #5cb8ff, #2a6fe8)", glyph: ["M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"] },
  { name: "Kalendář", bg: "#fff", fg: "#ff3b30", ...CALENDAR },
  { name: "Fotky", bg: "#fff", fg: "#ff9500", glyph: ["m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"], rects: [[3, 3, 18, 18, 2]], circles: [[9, 9, 2]] },
  {
    name: "Fotoaparát", bg: "linear-gradient(180deg, #d1d1d6, #8e8e93)", fg: "#1c1c1e",
    glyph: [
      "M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z",
    ],
    circles: [[12, 13, 3]],
  },
  {
    name: "Mapy", bg: "linear-gradient(180deg, #6fdc8c, #2fb35a)",
    glyph: ["M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"],
    circles: [[12, 10, 3]],
  },
  {
    name: "Knihy", bg: "linear-gradient(180deg, #ffb340, #ff8a00)",
    glyph: [
      "M12 5v16",
      "M20.001 19A2 2 0 0022 17V5a2 2 0 00-1.999-2L16 3.002A5 5 0 0012 5a5 5 0 00-4-2H4a2 2 0 00-2 2v12a2 2 0 001.999 2H8a5 5 0 014 2 5 5 0 014-2z",
    ],
  },
  { name: "Hodiny", bg: "#1c1c1e", glyph: ["M12 6v6l4 2"], circles: [[12, 12, 10]] },
];
const DOCK_APPS: HomeAppDef[] = [
  {
    name: "phone", bg: "linear-gradient(180deg, #6fe07f, #2fbf4f)",
    glyph: [
      "M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384",
    ],
  },
  { name: "safari", bg: "#fff", fg: "#0a84ff", ...COMPASS },
  {
    name: "messages", bg: "linear-gradient(180deg, #6fe07f, #2fbf4f)",
    glyph: [
      "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
    ],
  },
  { name: "mail", bg: "linear-gradient(180deg, #5cb8ff, #1f6fe5)", glyph: ["m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"], rects: [[2, 4, 20, 16, 2]] },
];

function HomeApp({ app }: { app: HomeAppDef }) {
  return (
    <span className="ias-app" style={{ background: app.bg, color: app.fg ?? "#fff" }}>
      {/* The svg fills the tile and the viewBox pads the 24-unit glyph to 11 px: a smaller svg centred in the tile
          sat on a half pixel and was snapped up and left. */}
      <svg viewBox="-9.8 -9.8 43.6 43.6">
        {app.glyph.map((d, i) => (
          <path key={i} d={d} />
        ))}
        {app.circles?.map(([cx, cy, r], i) => <circle key={`c${i}`} cx={cx} cy={cy} r={r} />)}
        {app.rects?.map(([x, y, w, h, rx], i) => <rect key={`r${i}`} x={x} y={y} width={w} height={h} rx={rx} />)}
      </svg>
    </span>
  );
}
