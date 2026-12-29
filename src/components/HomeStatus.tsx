// The one line under the balance (homeStatus.ts decides what is in it) and the sheet with the rest. The slot keeps its
// height when it is empty, so Přijmout, the scanner and Odeslat are always where the thumb left them.
import { withUnit } from "../lib/ui/unitSymbol";
import { useEffect, useState, type ReactNode } from "react";
import { localeFor, tf, useLang, useT } from "../lib/i18n";
import type { HomeStatusItem } from "../lib/home/homeStatus";
import { WarningIcon } from "./BannerIcons";
import { ClockIcon, OnchainIcon } from "./dashboard/icons";
import { CoinsIcon, ExitIcon, SeedEyeIcon, ShieldIcon, TimerIcon } from "./SettingsIcons";
import { Sheet, useSheetClose } from "./sheet/PaySheet";
import "./setup/SetupSheet.css";
import SheetClose from "./sheet/SheetClose";
import { Chevron } from "./ui/glyphs";
import "./HomeStatus.css";

export interface HomeStatusCopy {
  // The exit's own line, the money beside it (exitCopy.ts, exitHomeLine; both already mind a hidden balance) and
  // whether that money is waiting to be claimed.
  exitLine: string;
  exitSide: string | null;
  exitReady: boolean;
  exitNeedsFees: boolean;
  // refreshFeeWarningText().
  refreshFeeLine: string;
  boardMinSats: number | null;
  setupDone: number;
  setupTotal: number;
}

export interface HomeStatusActions {
  onExit: () => void;
  onBoard: () => void;
  onBackup: () => void;
  onSetup: () => void;
  onCoins: () => void;
}

interface Row {
  key: string;
  tone: HomeStatusItem["tone"];
  icon: ReactNode;
  title: string;
  side?: string;
  // A button on the row, for what is worth one tap.
  action?: { label: string; run: () => void };
  // Where the whole row leads.
  open?: () => void;
}

export default function HomeStatus({
  items,
  copy,
  actions,
  hidden,
}: {
  items: HomeStatusItem[];
  copy: HomeStatusCopy;
  actions: HomeStatusActions;
  // The balance is swiped away: no amount here either.
  hidden: boolean;
}) {
  const t = useT();
  const lang = useLang();
  const [open, setOpen] = useState(false);

  const num = (n: number) => (hidden ? "•••" : n.toLocaleString(localeFor(lang)));
  const amount = (key: string, sats: number | undefined) => tf(t(key), { amount: num(sats ?? 0) });

  const rowOf = (i: HomeStatusItem): Row => {
    const base = { key: i.key, tone: i.tone };
    switch (i.key) {
      case "exit-alert":
      case "exit":
        return {
          ...base,
          icon: i.key === "exit-alert" ? <WarningIcon /> : <ExitIcon />,
          title: copy.exitLine,
          side: copy.exitSide ?? undefined,
          action: { label: copy.exitReady ? t("Vyzvednout") : t("Detail"), run: actions.onExit },
        };
      case "refresh-fee":
        return { ...base, icon: <WarningIcon />, title: copy.refreshFeeLine, action: { label: "Exit", run: actions.onExit } };
      case "unrefreshable":
        return { ...base, icon: <WarningIcon />, title: amount("{amount} sats nejde obnovit", i.amountSats), open: actions.onCoins };
      case "arrived":
        return {
          ...base,
          icon: <OnchainIcon />,
          title: amount("Přišlo {amount} sats", i.amountSats),
          action: { label: t("Přijmout"), run: actions.onBoard },
        };
      case "backup":
        return { ...base, icon: <SeedEyeIcon />, title: t("Chybí záloha"), action: { label: t("Zálohovat"), run: actions.onBackup } };
      case "exit-done":
        return { ...base, icon: <ExitIcon />, title: t("Nouzový exit dokončen"), side: i.amountSats ? withUnit(num(i.amountSats)) : undefined, open: actions.onExit };
      case "exit-onchain": {
        const confirmed = i.amountSats ?? 0;
        const pending = i.pendingSats ?? 0;
        return {
          ...base,
          icon: <OnchainIcon />,
          title: tf(t(copy.exitNeedsFees ? "On-chain na poplatky: {amount}" : "On-chain navíc: {amount}"), {
            amount: withUnit(num(confirmed || pending)),
          }),
          // Unconfirmed money pays no fee yet.
          side: !pending ? undefined : confirmed ? tf(t("{amount} čeká"), { amount: num(pending) }) : t("nepotvrzeno"),
        };
      }
      case "exit-outside":
        return { ...base, icon: <CoinsIcon />, title: amount("{amount} sats mimo exit", i.amountSats), side: t("jde přidat"), open: actions.onExit };
      case "on-the-way":
        return { ...base, icon: <ClockIcon />, title: amount("{amount} sats na cestě", i.amountSats), side: t("nepotvrzeno") };
      case "below-minimum":
        return {
          ...base,
          icon: <OnchainIcon />,
          title: amount("{amount} sats na blockchainu", i.amountSats),
          side: tf(t("aspoň {min}"), { min: (copy.boardMinSats ?? 0).toLocaleString(localeFor(lang)) }),
        };
      case "in-round":
        return { ...base, icon: <CoinsIcon />, title: amount("{amount} sats se obnovuje", i.amountSats), side: t("zatím zamčeno") };
      case "to-refresh":
        return { ...base, icon: <CoinsIcon />, title: amount("{amount} sats čeká na obnovu", i.amountSats), side: t("mimo zůstatek") };
      case "scheduled":
        return { ...base, icon: <CoinsIcon />, title: amount("{amount} sats se brzy obnoví", i.amountSats), side: t("v zůstatku") };
      case "fallback-source":
        return { ...base, icon: <TimerIcon />, title: t("Záložní zdroj dat"), side: "mempool.space" };
      case "setup":
        return {
          ...base,
          icon: <ShieldIcon />,
          title: t("Dokončit nastavení"),
          side: tf(t("{done} z {total}"), { done: copy.setupDone, total: copy.setupTotal }),
          open: actions.onSetup,
        };
    }
  };

  const rows = items.map(rowOf);
  const first = rows[0];
  const rest = rows.length - 1;
  const tap = rest > 0 ? () => setOpen(true) : first?.open;
  // Nothing left to list: the sheet goes with its last row.
  const empty = rows.length === 0;
  useEffect(() => {
    if (empty) setOpen(false);
  }, [empty]);

  const main = first && (
    <>
      <span className="hst-icon" aria-hidden="true">
        {first.icon}
      </span>
      <span className="hst-text">
        <span className="hst-title">{first.title}</span>
        {/* Beside a button the line is short, so what belongs to it goes under it. */}
        {first.action && first.side && <span className="hst-under">{first.side}</span>}
      </span>
      {rest > 0 ? (
        <span className="hst-side" aria-label={tf(t("a další: {n}"), { n: rest })}>
          +{rest}
        </span>
      ) : (
        first.side && !first.action && <span className="hst-side">{first.side}</span>
      )}
      {tap && !first.action && <Chevron />}
    </>
  );

  return (
    <>
      {/* The live region is the line alone, never the dialog it opens. */}
      <div className="hst" role="status">
        {first && (
          // Keyed by what it says, so a new line fades in instead of swapping letters in place.
          <div key={first.key} className={`hst-line is-${first.tone}${first.action ? " has-action" : ""}`}>
            {tap ? (
              <button type="button" className="hst-main" onClick={tap} aria-haspopup={rest > 0 ? "dialog" : undefined}>
                {main}
              </button>
            ) : (
              <div className="hst-main">{main}</div>
            )}
            {first.action && (
              <button type="button" className="hst-do" onClick={first.action.run}>
                {first.action.label}
                <Chevron />
              </button>
            )}
          </div>
        )}
      </div>
      {open && !empty && <StatusSheet rows={rows} onClose={() => setOpen(false)} />}
    </>
  );
}

function StatusSheet({ rows, onClose }: { rows: Row[]; onClose: () => void }) {
  const t = useT();
  const { closing, closeThen } = useSheetClose();
  const close = () => closeThen(onClose);
  // What a row opens is a sheet or a page of its own: this one leaves first.
  const leaveFor = (then: () => void) => () =>
    closeThen(() => {
      onClose();
      then();
    });
  return (
    <Sheet closing={closing} onBackdrop={close} screenKey="home-status">
      <div className="sus hst-sheet">
        <SheetClose onClick={close} />
        <h2 className="sht-title">{t("Probíhá")}</h2>
        <ul className="sus-list">
          {rows.map((r) => {
            const content = (
              <>
                <span className="hst-icon" aria-hidden="true">
                  {r.icon}
                </span>
                <span className="sus-title">{r.title}</span>
                {r.side && <span className="sus-why">{r.side}</span>}
              </>
            );
            return (
              <li key={r.key} className={`sus-row is-${r.tone}`}>
                {r.open ? (
                  <button type="button" className="sus-tap" onClick={leaveFor(r.open)}>
                    {content}
                    <Chevron />
                  </button>
                ) : (
                  <div className="sus-static">
                    {content}
                    {r.action && (
                      <button type="button" className="hst-do" onClick={leaveFor(r.action.run)}>
                        {r.action.label}
                        <Chevron />
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Sheet>
  );
}
