// Wording for the unilateral exit, shared by the home card and the exit
// screen in Settings so the two never describe the same state differently.
// Everything here reads exitModel.ts's view; nothing guesses on its own.
import { blocksToApproxDuration } from "../lib/ui/blocks";
import { localeFor, tf, type Lang } from "../lib/i18n";
import type { ExitCoinView, ExitOverview } from "../lib/exit/exitModel";
import { withUnit } from "../lib/ui/unitSymbol";
import type { ExitActionErrorCode } from "../lib/exit/exitActions";
import type { ExitTracker } from "../lib/exit/useExitTracker";

type T = (s: string) => string;

export function formatSats(n: number, lang: Lang): string {
  return withUnit(n.toLocaleString(localeFor(lang)));
}

// Czech count forms: 1, 2 to 4, and the rest (0, 5+).
export function czechCountForm(n: number): "one" | "few" | "many" {
  return n === 1 ? "one" : n >= 2 && n <= 4 ? "few" : "many";
}

export function blocksLabel(blocks: number, t: T, lang: Lang): string {
  const form = czechCountForm(blocks);
  const key = form === "one" ? "{blocks} blok, {duration}" : form === "few" ? "{blocks} bloky, {duration}" : "{blocks} bloků, {duration}";
  return tf(t(key), {
    blocks: blocks.toLocaleString(localeFor(lang)),
    duration: blocksToApproxDuration(blocks, lang),
  });
}

// Confirmed / all distinct exit transactions of this exit (exitModel.ts).
export function txProgress(o: ExitOverview): { confirmed: number; total: number } {
  return o.txProgress;
}

// Where the exit is, in one short line.
export function homeHeadline(o: ExitOverview, t: T, lang: Lang): string {
  switch (o.stage) {
    case "ready":
      return tf(t("{amount} k vyzvednutí"), { amount: formatSats(o.claimableSats, lang) });
    case "preparing":
      return t("Chystám první transakci");
    case "broadcasting": {
      const p = txProgress(o);
      return tf(t("Na blockchain: potvrzeno {done} z {total}"), { done: p.confirmed, total: p.total });
    }
    case "timelock":
      return o.lastReadyInBlocks !== null && o.lastReadyInBlocks > 0
        ? tf(t("Časový zámek, zbývá {left}"), { left: blocksToApproxDuration(o.lastReadyInBlocks, lang) })
        : t("Zámek skončil, čekám na blok");
    case "claiming":
      return t("Vyzvednutí čeká na potvrzení");
    default:
      return "";
  }
}

// The exit on Home: one line, what threatens it first, then where it is, and the money in it beside that line, since
// it is out of the balance for as long as the exit runs. `alert` puts it above everything else there. With the balance
// hidden no amount is named, but a warning always is.
export function exitHomeLine(
  tracker: Pick<ExitTracker, "overview" | "feesMissing" | "error">,
  t: T,
  lang: Lang,
  hidden = false,
): { line: string; side: string | null; alert: boolean; ready: boolean } {
  const o = tracker.overview;
  const ready = o.stage === "ready";
  // liveSats, not balance.pendingExitSats: that one only counts coins whose exit already confirmed, and reads 0
  // whenever bark's exit lock is busy (try_pending_total).
  const sats = (n: number) => (hidden ? "••• sats" : formatSats(n, lang));
  const claim = tf(t("{amount} k vyzvednutí"), { amount: sats(o.claimableSats) });
  // What the button beside the line acts on, or else all of it.
  const side = ready ? claim : o.liveSats > 0 ? sats(o.liveSats) : null;
  // Coins still getting on-chain close to their expiry (exitModel.ts).
  if (o.expiryRiskSats > 0 && o.firstExpiryInBlocks !== null) {
    return {
      line:
        o.firstExpiryInBlocks > 0
          ? tf(t("Spěchá: mince vyprší za {left}"), { left: blocksToApproxDuration(o.firstExpiryInBlocks, lang) })
          : t("Mince vypršely, exit nestihl blockchain"),
      side,
      alert: true,
      ready,
    };
  }
  if (tracker.feesMissing) return { line: t("Stojí: chybí on-chain na poplatky"), side, alert: true, ready };
  if (tracker.error) return { line: t("Kontrola selhala, zkouším znovu"), side, alert: false, ready };
  if (ready) return { line: claim, side: null, alert: false, ready };
  return { line: homeHeadline(o, t, lang) || t("Nouzový exit"), side, alert: false, ready };
}

export function waitingForLabel(c: ExitCoinView, t: T): string {
  switch (c.waitingFor) {
    case "fee":
      return t("čeká na zaplacení poplatku z on-chain zůstatku");
    case "previous-step":
      return t("čeká na potvrzení předchozí transakce");
    case "verify":
      return t("ověřuje předchozí transakce");
    default:
      return t("odesláno, čeká na potvrzení v bloku");
  }
}

// One line per coin in the details list.
export function coinLine(c: ExitCoinView, t: T, lang: Lang): string {
  switch (c.phase) {
    case "preparing":
      return t("Připravuje se první transakce");
    case "broadcasting":
      return tf(t("Transakce {done} z {total} potvrzeno · {waiting}"), {
        done: c.txConfirmed ?? 0,
        total: c.txTotal ?? 0,
        waiting: waitingForLabel(c, t),
      });
    case "timelock":
      return c.blocksLeft !== null && c.blocksLeft > 0
        ? tf(t("Časový zámek: zbývá {left}"), { left: blocksLabel(c.blocksLeft, t, lang) })
        : t("Časový zámek skončil, peněženka to potvrdí s dalším blokem");
    case "claimable":
      return t("Připraveno k vyzvednutí");
    case "claim-sent":
      return t("Vyzvednutí odesláno, peněženka ho zatím nevidí");
    case "claiming":
      return t("Vyzvednutí čeká na potvrzení v bloku");
    case "claimed":
      return c.claimBlock !== null
        ? tf(t("Vyzvednuto v bloku {height}"), { height: c.claimBlock.toLocaleString(localeFor(lang)) })
        : t("Vyzvednuto");
    case "aborted":
      return t("Přerušeno: mince byla utracena jinak, než se exit dostal na blockchain");
    case "swept":
      return t("Selhalo: část exitu utratil na blockchainu někdo jiný");
    case "canceled":
      return t("Zrušeno, mince zůstala v Ark");
  }
}

export function exitActionErrorText(code: ExitActionErrorCode, t: T): string {
  switch (code) {
    case "no-vault":
      return t("Trezor nenalezen.");
    case "wrong-password":
      return t("Nesprávné heslo.");
    case "no-address":
      return t("Není nastavená cílová adresa. Nastav ji níž v „Cílová adresa“.");
    case "invalid-address":
      return t("Neplatná bitcoinová adresa.");
    case "unverified-address":
      return t(
        "Cílová adresa není potvrzená, takže nejde ověřit, že ji nikdo nezměnil. Zadej ji prosím znovu.",
      );
    case "address-mismatch":
      return t(
        "Uložená cílová adresa neodpovídá té, kterou jsi potvrdil. Mohla být změněna mimo appku. NEODESÍLEJ a nastav ji prosím znovu.",
      );
    case "tag-failed":
      return t("Adresu se nepodařilo zabezpečit. Zkus to prosím znovu.");
    case "nothing-to-claim":
      return t("Teď není co vyzvednout.");
    case "claim-in-progress":
      return t("Výplata už běží.");
    case "round-inputs-unknown":
      return t("Nepodařilo se zjistit, které mince jsou právě v obnově, tak exit nespouštím. Zkus to za chvíli znovu.");
    case "coins-changed":
      return t("Mince se mezitím změnily. Zkontroluj novou částku.");
  }
}

export { explorerTxUrl } from "../lib/network";
