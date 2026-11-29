// "Nastavení peněženky" (issue #285, design prototype, not wired into the app yet). One sheet, every step on it as a
// tappable row (chevron while open, check once done), and one "Pokračovat" that opens the next open step. Lightning
// address first, the reason most people set the wallet up. See docs/setup-sheet-design.md.
import { useT } from "../../lib/i18n";
import {
  isSetupFinished,
  nextSetupStep,
  setupHomeRow,
  type SetupStep,
  type SetupStepId,
} from "../../lib/setup/setupSteps";
import { Sheet, useSheetClose } from "../sheet/PaySheet";
import "./SetupSheet.css";


// Lucide icons (ISC, https://lucide.dev), copied from lucide-icons/lucide main: zap, scroll-text, smartphone, bell,
// lock-keyhole, plus chevron-right and check for the row ends. All on their 24 grid.
function StepIcon({ id }: { id: SetupStepId }) {
  return (
    <svg className="sus-icon" viewBox="0 0 24 24" aria-hidden="true">
      {id === "ln" && (
        <path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z" />
      )}
      {id === "seed" && (
        <>
          <path d="M15 12h-5" />
          <path d="M15 8h-5" />
          <path d="M19 17V5a2 2 0 0 0-2-2H4" />
          <path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />
        </>
      )}
      {id === "install" && (
        <>
          <rect x="6" y="2" width="12" height="20" rx="2" ry="2" />
          <path d="M12 18h.01" />
        </>
      )}
      {id === "notify" && (
        <>
          <path d="M10.268 21a2 2 0 0 0 3.464 0" />
          <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
        </>
      )}
      {id === "password" && (
        <>
          <circle cx="12" cy="16" r="1" />
          <rect x="3" y="10" width="18" height="12" rx="2" />
          <path d="M7 10V7a5 5 0 0 1 10 0v3" />
        </>
      )}
    </svg>
  );
}

export default function SetupSheet({
  steps,
  lnAddress,
  onAction,
  onClose,
}: {
  steps: SetupStep[];
  // name@spendrr.app once it exists, shown on its row instead of the title.
  lnAddress: string | null;
  // Opens the step's own flow (name picker, seed words, install steps, permission prompt, password).
  onAction: (id: SetupStepId) => void;
  onClose: () => void;
}) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const close = () => closeThen(onClose);

  const title = (step: SetupStep): string => {
    switch (step.id) {
      case "ln":
        return t("Lightning adresa");
      case "seed":
        return t("Záloha 12 slov");
      case "install":
        return step.kind === "home" ? t("Appka na ploše") : t("Trvalé úložiště");
      // Named by what protects the money; the sheet behind it also turns on payment notifications.
      case "notify":
        return t("Připomínka expirace");
      case "password":
        return t("Heslo");
    }
  };
  // Why a step cannot be done yet, where its chevron would be.
  const blocked: Partial<Record<SetupStepId, string>> = {
    install: t("po záloze"),
    notify: t("až z plochy"),
  };

  // "Pokračovat" always leads to the first open step in order, so the Lightning address comes first.
  const next = nextSetupStep(steps);
  const finished = isSetupFinished(steps);

  return (
    <Sheet closing={closing} onBackdrop={close} screenKey="setup">
      <div className="sus">
        <h2 className="sht-title">{t("Nastavení peněženky")}</h2>
        <ul className="sus-list">
          {steps.map((s) => {
            const label = s.id === "ln" && s.state === "done" && lnAddress ? lnAddress : title(s);
            return (
              <li key={s.id} className={`sus-row is-${s.state}`}>
                {s.state === "todo" ? (
                  <button type="button" className="sus-tap" onClick={() => onAction(s.id)}>
                    <StepIcon id={s.id} />
                    <span className="sus-title">{label}</span>
                    <svg className="sus-chevron" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m9 18 6-6-6-6" />
                    </svg>
                  </button>
                ) : (
                  <div className="sus-static">
                    <StepIcon id={s.id} />
                    <span className="sus-title">{label}</span>
                    {s.state === "done" ? (
                      <svg className="sus-check" viewBox="0 0 24 24" role="img" aria-label={t("Hotovo")}>
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    ) : s.state === "blocked" ? (
                      <span className="sus-why">{blocked[s.id]}</span>
                    ) : s.state === "unavailable" ? (
                      <span className="sus-why">{t("nelze zapnout")}</span>
                    ) : null}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {next ? (
          <>
            <button type="button" className="primary sht-wide" onClick={() => onAction(next.id)}>
              {t("Pokračovat")}
            </button>
            <button type="button" className="sht-link" onClick={close}>
              {t("Později")}
            </button>
          </>
        ) : finished ? (
          <button type="button" className="primary sht-wide" onClick={close}>
            {t("Hotovo")}
          </button>
        ) : (
          // Only blocked steps left: nothing to do now, and not "Hotovo" either.
          <button type="button" className="secondary sht-wide" onClick={close}>
            {t("Zavřít")}
          </button>
        )}
      </div>
    </Sheet>
  );
}

// The home screen line, where the "Chybí záloha" banner is today. While the seed is not backed up it says so and its
// button opens the backup itself; otherwise it opens the sheet (setupHomeRow).
export function SetupRow({
  steps,
  onOpen,
  onBackup,
}: {
  steps: SetupStep[];
  onOpen: () => void;
  onBackup: () => void;
}) {
  const t = useT();
  const row = setupHomeRow(steps);
  if (!row) return null;
  const backup = row.kind === "backup";
  return (
    <div className={`setup-row${backup ? " is-warn" : ""}`}>
      <strong>{backup ? t("Chybí záloha") : t("Nastavení nedokončené")}</strong>
      <button type="button" className="secondary small setup-row-btn" onClick={backup ? onBackup : onOpen}>
        {backup ? t("Zálohovat") : t("Dokončit")}
      </button>
    </div>
  );
}
