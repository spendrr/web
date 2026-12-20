import { useT } from "../lib/i18n";
import { Screen, Sheet, useSheetClose } from "./sheet/PaySheet";
import "./GuideSheet.css";

// Settings → Poznej Spendrr: the home screen's gestures on one sheet, opened only by the user. One line each, in the
// setup sheet's row style. Icons are Lucide paths (bitcoin, arrow-left-right, eye-off, gift, link).
const GESTURES = [
  {
    title: "Kurz a převodník",
    how: "Klepni 2× na logo",
    icon: (
      <path d="M11.767 19.089c4.924.868 6.14-6.025 1.216-6.894m-1.216 6.894L5.86 18.047m5.908 1.042-.347 1.97m1.563-8.864c4.924.869 6.14-6.025 1.215-6.893m-1.215 6.893-3.94-.694m5.155-6.2L8.29 4.26m5.908 1.042.348-1.97M7.48 20.364l3.126-17.727" />
    ),
  },
  {
    title: "Změnit měnu",
    how: "Klepni na zůstatek",
    icon: <path d="M8 3 4 7l4 4M4 7h16m-4 14 4-4-4-4m4 4H4" />,
  },
  {
    title: "Skrýt zůstatek",
    how: "Přejeď po něm",
    icon: (
      <>
        <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
        <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
        <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
        <path d="m2 2 20 20" />
      </>
    ),
  },
  {
    title: "Poslat dárkem",
    how: "Podrž Odeslat",
    icon: (
      <>
        <rect x="3" y="8" width="18" height="4" rx="1" />
        <path d="M12 8v13m7-9v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" />
        <path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5" />
      </>
    ),
  },
  {
    title: "Vyžádat platbu",
    how: "Podrž Přijmout",
    icon: (
      <>
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </>
    ),
  },
];

// `onRead` is the button; closing any other way leaves the row in Settings.
export default function GuideSheet({ onClose, onRead }: { onClose: () => void; onRead: () => void }) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const close = () => closeThen(onClose);

  return (
    <Sheet closing={closing} onBackdrop={close} screenKey="guide">
      <Screen>
        <h2 className="sht-title gde-heading">{t("Poznej Spendrr")}</h2>
        <ul className="gde-list">
          {GESTURES.map(({ title, how, icon }) => (
            <li key={title}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {icon}
              </svg>
              <span className="gde-title">{t(title)}</span>
              <span className="gde-how">{t(how)}</span>
            </li>
          ))}
        </ul>
        <button type="button" className="secondary sht-wide" onClick={() => closeThen(onRead)}>
          {t("Chápu")}
        </button>
      </Screen>
    </Sheet>
  );
}
