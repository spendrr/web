import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { Movement } from "@secondts/bark";
import { type WalletClient } from "../../lib/wallet/bark";
import { isRefreshMovement } from "../../lib/maintenance/refreshHistory";
import { fetchBtcPriceHistory, fetchBtcRates, formatFiat, satsToFiat, type PriceRange } from "../../lib/price";
import { type FiatCurrency } from "../../lib/currency";
import { useMotionOn } from "../../lib/ui/motion";
import { localeFor, tf, useLang, useT, type Lang } from "../../lib/i18n";
import { formatAddressValue } from "../../lib/send/movementAddress";
import { isPendingLightningSend } from "../../lib/send/lightningTracker";
import {
  withTimeout,
  WALLET_CALL_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
} from "../../lib/wallet/walletCall";
import { useDesignVersion } from "../../lib/ui/designVersion";
import { Screen, Sheet, useSheetClose } from "../sheet/PaySheet";
import { amountScaleClass } from "../../lib/ui/amountScale";
import { isLnAddressCandidate, lnCandidates, lnMovementOf, useLnComment, useLnPayers } from "../../lib/names/lnComments";
import { usePayerNames } from "../../lib/names/usePayerNames";
import { payerOf } from "../../lib/names/payerNotes";
import { useChatPayments, type ChatPaymentInfo } from "../../lib/chat/chatHistory";
import Avatar from "../Avatar";
import { rememberedPhoto } from "../../lib/names/photo";
import { NAME_DOMAIN } from "../../lib/names/handle";
import {
  HistoryReceiveIcon,
  HistorySendIcon,
  HistoryRefreshIcon,
  HistoryIcon,
  CloseIcon,
  ClockIcon,
  StatusCheckIcon,
  HistoryIconRing,
  ConfirmCheckIcon,
} from "../dashboard/icons";
import { useBtcSymbol, withUnit } from "../../lib/ui/unitSymbol";
import { Sats } from "../ui/Sats";
import { SheetCopyRow } from "../dashboard/CopyRow";
import SheetClose from "../sheet/SheetClose";
import { useChat } from "../../lib/chat/chatClient";
import { flyFrom, flyInto, type FaceFlight } from "../../lib/ui/faceFlight";
import { isOutgoing, paymentPerson, type PaymentPerson } from "../../lib/names/paymentPerson";
import { percentText } from "../../lib/ui/percent";
import EmptyNote from "../ui/EmptyNote";
import "../InfoRow.css";

/* ---------- History ---------- */

const KIND_NAMES: Record<string, string> = {
  receive: "Přijato",
  send: "Odesláno",
  send_onchain: "Odesláno on-chain",
  arkoor: "Ark platba",
  lightning: "Lightning",
  lightning_send: "Lightning platba",
  lightning_receive: "Lightning příjem",
  board: "Vklad na Ark",
  round: "Refresh",
  refresh: "Refresh",
  offboard: "Výstup na chain",
  exit: "Nouzový exit",
};

// Kinds titled by direction in the v2 detail. Board is how an on-chain
// receive reaches the balance ("Přijmout on-chain platbu"), so it counts;
// offboard, exit and refresh move the user's own money and keep their name.
const PAYMENT_KINDS = new Set([
  "receive",
  "send",
  "send_onchain",
  "arkoor",
  "lightning",
  "lightning_send",
  "lightning_receive",
  "board",
]);

// The kind the history classifies a movement by. bark's subsystemKind is only
// unique within its subsystem: an exit is `bark.exit` / "start" (bark-0.7.0
// subsystem/mod.rs, ExitMovement::Exit), so it used to show as "start".
function movementKind(m: { subsystemName: string; subsystemKind: string }): string {
  if (m.subsystemName === "bark.exit") return "exit";
  return m.subsystemKind;
}

function historyKindName(kind: string, t: (cs: string) => string): string {
  const cs = KIND_NAMES[kind];
  return cs ? t(cs) : kind;
}

// Confirmed/pending only means anything for movements that actually involve
// a real on-chain broadcast — arkoor/Lightning/round/refresh settle
// off-chain, near-instantly, and have no comparable "waiting for
// confirmations" state a user would recognize. board is included alongside
// the obviously-onchain kinds because it's an on-chain funding tx too (the
// SDK's ArkInfo.feeSchedule carries requiredBoardConfirmations for exactly
// this wait).
const ONCHAIN_STATUS_KINDS = new Set(["send_onchain", "board", "offboard", "exit"]);

// Movement.status is a bare, undocumented `string` in the SDK's own
// .d.ts (same situation as metadataJson below). The three values here
// aren't documented anywhere either, but they're the only ones present as
// adjacent string constants in the WASM binary next to "Invalid
// MovementStatus: " — i.e. the Rust side's serde enum itself only ever
// produces one of these three, so defaulting anything else to "confirmed"
// isn't actually reachable in practice.
type OnchainStatusTone = "pending" | "confirmed" | "failed";

function onchainStatusTone(status: string): OnchainStatusTone {
  if (status === "pending") return "pending";
  if (status === "failed") return "failed";
  return "confirmed";
}

// Every other movement's status, which used to be shown as the SDK's raw
// English string ("successful"). bark-0.7.0 has exactly these four.
function movementStatusLabel(status: string, t: (cs: string) => string): string {
  if (status === "pending") return t("Probíhá");
  if (status === "successful") return t("Dokončeno");
  if (status === "failed") return t("Selhalo");
  if (status === "canceled") return t("Zrušeno");
  return status;
}

// The tone a history row shows. A failed or canceled movement of ANY kind is
// "failed": its effective balance change is 0, so without this a failed send
// reads as a green "+0 sats" receive. Pending/confirmed only exist for the
// on-chain kinds (ONCHAIN_STATUS_KINDS).
function movementRowTone(m: { subsystemName: string; subsystemKind: string; status: string }): OnchainStatusTone | null {
  if (m.status === "failed" || m.status === "canceled") return "failed";
  return ONCHAIN_STATUS_KINDS.has(movementKind(m)) ? onchainStatusTone(m.status) : null;
}

// `long`: the detail sheet has room for the full wording; the row tag has to stay short.
function onchainStatusLabel(tone: OnchainStatusTone, t: (cs: string) => string, long = false): string {
  if (tone === "pending") return long ? t("Čeká na potvrzení") : t("Nepotvrzeno");
  if (tone === "failed") return t("Selhalo");
  return t("Potvrzeno");
}

// A row that just arrived grows out of nothing (height, padding, border, shadow and opacity from zero) so the rows below glide
// down instead of jumping by a whole row. Measured, then animated with WAAPI: CSS cannot animate to `height: auto`, and a wrapper
// element would change the row's siblings for every selector that counts on `.history-item:last-child`.
const revealedRows = new WeakSet<HTMLElement>();
const REVEAL_MS = 540;
// Symmetric, so the last pixels of a grow or shrink do not creep. Shared by the arrival and the exit so their heights always sum to a constant.
const REVEAL_EASING = "cubic-bezier(0.45, 0, 0.45, 1)";
function revealRow(el: HTMLElement, done: () => void): void {
  if (revealedRows.has(el)) return;
  revealedRows.add(el);
  if (typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    done();
    return;
  }
  const h = el.getBoundingClientRect().height;
  const gap = el.parentElement ? parseFloat(getComputedStyle(el.parentElement).rowGap) || 0 : 0;
  el.style.overflow = "hidden";
  const anim = el.animate(
    [
      {
        height: "0px",
        minHeight: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
        marginBottom: `${-gap}px`,
        boxShadow: "none",
        opacity: 0,
      },
      // Opacity trails the height so the row is not at full colour while it is still thin.
      { opacity: 0.6, offset: 0.55 },
      { height: `${h}px`, opacity: 1 },
    ],
    { duration: REVEAL_MS, easing: REVEAL_EASING },
  );
  const end = () => {
    el.style.overflow = "";
    done();
  };
  anim.onfinish = end;
  anim.oncancel = end;
}

// The row pushed off the end of the home list (it shows only the newest few) shrinks away at the same pace the new one grows in,
// so the list keeps its height and the last row does not just vanish.
const leftRows = new WeakSet<HTMLElement>();
function leaveRow(el: HTMLElement, done: () => void): void {
  if (leftRows.has(el)) return;
  leftRows.add(el);
  if (typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    done();
    return;
  }
  const h = el.getBoundingClientRect().height;
  const gap = el.parentElement ? parseFloat(getComputedStyle(el.parentElement).rowGap) || 0 : 0;
  // The row above loses its bottom border once this one is gone (it becomes the last row); take that pixel out of the list
  // gradually, with this row's margin, so the box does not jump by it at the end.
  const prev = el.previousElementSibling;
  const prevBorder = prev ? parseFloat(getComputedStyle(prev).borderBottomWidth) || 0 : 0;
  el.style.overflow = "hidden";
  el.style.pointerEvents = "none";
  const anim = el.animate(
    [
      { height: `${h}px`, opacity: 1 },
      { opacity: 0.6, offset: 0.45 },
      {
        height: "0px",
        minHeight: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
        marginBottom: `${-gap - prevBorder}px`,
        boxShadow: "none",
        opacity: 0,
      },
    ],
    { duration: REVEAL_MS, easing: REVEAL_EASING, fill: "forwards" },
  );
  // The divider above it would sit right on the box's own bottom border once this row is thin: fade it out instead of changing
  // any height (a changed border width made the whole list jump by a pixel).
  const fade = prev?.animate([{ borderBottomColor: "transparent" }], {
    duration: REVEAL_MS,
    easing: REVEAL_EASING,
    fill: "forwards",
  });
  // The fade holds its end colour only while this row is leaving; left running it would hide that divider for good.
  const end = () => {
    fade?.cancel();
    done();
  };
  anim.onfinish = end;
  anim.oncancel = end;
}

// Memoized so this doesn't redo its work (and its own `selected` detail
// modal doesn't get remounted) every time Dashboard re-renders for an
// unrelated reason (e.g. the syncing spinner toggling) — only when the
// `history` array reference actually changes, which fetchBalanceAndHistory
// now only does when the fetched data is actually different.
// Buckets a movement's createdAt into its local calendar day — used only by
// the grouped "Zobrazit vše" view (groupByDate), never the recent-activity
// list on the home screen, so each date's card matches what a person would
// call "today"/"yesterday" in their own timezone rather than UTC.
function dayBucketKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

// label is the day's heading, sub the lighter right side: for Dnes/Včera the
// plain date, otherwise the date itself is the label and sub is the weekday.
function dayGroupHeader(d: Date, t: (cs: string) => string, lang: Lang): { label: string; sub: string } {
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86_400_000);
  // The year only when it is not this one.
  const dateStr = d.toLocaleDateString(localeFor(lang), {
    day: "numeric",
    month: "long",
    ...(d.getFullYear() === new Date().getFullYear() ? null : { year: "numeric" }),
  });
  if (diffDays === 0) return { label: t("Dnes"), sub: dateStr };
  if (diffDays === 1) return { label: t("Včera"), sub: dateStr };
  return { label: dateStr, sub: d.toLocaleDateString(localeFor(lang), { weekday: "long" }) };
}

// The detail's times: a date in words, the year only when it is not this one.
function fullTime(iso: string, lang: Lang): string {
  const d = new Date(iso);
  return d.toLocaleString(localeFor(lang), {
    day: "numeric",
    month: "long",
    ...(d.getFullYear() === new Date().getFullYear() ? null : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

type PayTarget = { destination: string; amountSats?: number };

// "9:56", "9:56 AM": an hour without the leading zero, as people write it.
const rowTime = (d: Date, lang: Lang) => d.toLocaleTimeString(localeFor(lang), { hour: "numeric", minute: "2-digit" });

// A signed amount with a real minus sign, as wide as the plus.
function signedSats(n: number, lang: Lang): string {
  return `${n > 0 ? "+" : n < 0 ? "\u2212" : ""}${Math.abs(n).toLocaleString(localeFor(lang))}`;
}

// Home list: the row says when in words a person uses ("Dnes 10:31", "Včera 09:43", "26. 11. 10:23"),
// since that list has no day headers and a bare time reads as today.
function rowDayTime(d: Date, t: (cs: string) => string, lang: Lang): string {
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86_400_000);
  const time = rowTime(d, lang);
  if (diffDays === 0) return `${t("Dnes")} ${time}`;
  if (diffDays === 1) return `${t("Včera")} ${time}`;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString(localeFor(lang), sameYear ? { day: "numeric", month: "numeric" } : { day: "numeric", month: "numeric", year: "numeric" });
  return `${date} ${time}`;
}

// Beside a note there is room for one word about when: the time today, the day before that.
function rowShortTime(d: Date, t: (cs: string) => string, lang: Lang): string {
  const { label } = dayGroupHeader(d, t, lang);
  return label === t("Dnes") ? rowTime(d, lang) : label;
}

// Motion design: the home list staggers in only on the first history read of
// a page load, not every time Home is shown again.
// How long a row takes to turn from "Přijato" into a person (design-v2.css, .just-named), and a little over.
const NAMED_MS = 700;

let homeListStaggered = false;

// The list before its first read: the shape of what is coming. It waits a moment itself (CSS), so a quick read never
// shows it.
export function HistorySkeleton() {
  return (
    <div className="panel history-list history-skeleton" aria-hidden="true">
      <div className="history-home-bundle">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="history-skeleton-row">
            <span className="history-skeleton-face" />
            <span className="history-skeleton-text">
              <span />
              <span />
            </span>
            <span className="history-skeleton-sum" />
          </div>
        ))}
      </div>
    </div>
  );
}

export const HistoryPanel = memo(function HistoryPanel({
  history,
  wholeHistory,
  currency,
  balanceHidden,
  wallet,
  groupByDate = false,
  stagger,
  onMessage,
  onPay,
}: {
  history: Movement[];
  // Every payment, also when `history` is only the latest: a message or a name is matched among them all (surePairs).
  wholeHistory: Movement[];
  currency: FiatCurrency;
  balanceHidden: boolean;
  wallet: WalletClient;
  groupByDate?: boolean;
  // Motion design: the home list's rows come in one after another, once per
  // page load, when the first history read lands.
  stagger?: "first-load";
  // What a person's payment offers: their conversation, and the Send form filled in for them.
  onMessage?: (peer: string) => void;
  onPay?: (target: PayTarget) => void;
}) {
  const t = useT();
  const lang = useLang();
  const btc = useBtcSymbol();
  const [selected, setSelected] = useState<Movement | null>(null);
  const { contacts } = useChat();
  const chatPayments = useChatPayments(history);
  const payers = usePayerNames();
  // A Lightning payer's own words, so never the title or an avatar: those are for people we can vouch for.
  const lnPayers = useLnPayers();
  const isBeta = useDesignVersion() === "v2";
  const [flyingIds, setFlyingIds] = useState<Set<number>>(() => new Set());
  const seenIdsRef = useRef<Set<number>>(new Set());
  const prevHistoryRef = useRef<Movement[]>([]);
  const [leaving, setLeaving] = useState<Movement[]>([]);
  // history starts as [] before the first fetch resolves, so the first
  // *non-empty* history is still an initial load settling in, not a fresh
  // arrival — stays false until that happens, so nothing flies in on mount.
  const settledRef = useRef(false);

  // Layout effect: the arrival has to be known before the browser paints the new row, or it shows at full height for a frame and
  // then collapses into its reveal (the passive effect ran after the first paint).
  useLayoutEffect(() => {
    const prevHistory = prevHistoryRef.current;
    prevHistoryRef.current = history;
    if (!settledRef.current) {
      seenIdsRef.current = new Set(history.map((m) => m.id));
      if (history.length > 0) settledRef.current = true;
      return;
    }
    const freshlyArrived = history.filter((m) => !seenIdsRef.current.has(m.id)).map((m) => m.id);
    seenIdsRef.current = new Set(history.map((m) => m.id));
    // Home list only: a row pushed off the end by a newer one leaves gradually instead of vanishing.
    const dropped = groupByDate ? [] : prevHistory.filter((m) => !seenIdsRef.current.has(m.id));
    if (dropped.length > 0 && freshlyArrived.length > 0) setLeaving((prev) => [...prev, ...dropped]);
    if (freshlyArrived.length > 0) {
      setFlyingIds((prev) => new Set([...prev, ...freshlyArrived]));
    }
  }, [history, groupByDate]);

  // Plays the arrow -> checkmark (holds 2s) -> arrow flourish exactly once,
  // the moment a row's own onchain status flips pending -> confirmed while
  // this list is mounted — never on initial load (toneSettledRef mirrors
  // settledRef above) and never for a row that loads already confirmed.
  const [justConfirmedIds, setJustConfirmedIds] = useState<Set<number>>(() => new Set());
  const prevToneRef = useRef<Map<number, OnchainStatusTone | null>>(new Map());
  const toneSettledRef = useRef(false);

  useEffect(() => {
    const toneFor = (m: Movement): OnchainStatusTone | null => movementRowTone(m);

    if (!toneSettledRef.current) {
      prevToneRef.current = new Map(history.map((m) => [m.id, toneFor(m)]));
      if (history.length > 0) toneSettledRef.current = true;
      return;
    }
    const nextTones = new Map<number, OnchainStatusTone | null>();
    const newlyConfirmed: number[] = [];
    for (const m of history) {
      const tone = toneFor(m);
      if (prevToneRef.current.get(m.id) === "pending" && tone === "confirmed") {
        newlyConfirmed.push(m.id);
      }
      nextTones.set(m.id, tone);
    }
    prevToneRef.current = nextTones;
    if (newlyConfirmed.length > 0) {
      setJustConfirmedIds((prev) => new Set([...prev, ...newlyConfirmed]));
    }
  }, [history]);

  // Who it was can turn out a moment after the row is there (payerNotes.ts, a chat note): the sign then gives way to
  // the face and the plain word to the name, instead of both jumping. By movement id, with the word that was shown.
  const [justNamed, setJustNamed] = useState<ReadonlyMap<number, string>>(() => new Map());
  const shownRef = useRef<ReadonlyMap<number, { title: string; named: boolean }>>(new Map());
  const shown = new Map<number, { title: string; named: boolean }>();
  // After every render and before its paint, so the finished row is never seen first.
  useLayoutEffect(() => {
    const before = shownRef.current;
    shownRef.current = shown;
    const found = [...shown].filter(([id, now]) => now.named && before.get(id)?.named === false);
    if (found.length === 0) return;
    setJustNamed((prev) => new Map([...prev, ...found.map(([id]) => [id, before.get(id)!.title] as const)]));
    window.setTimeout(() => {
      setJustNamed((prev) => new Map([...prev].filter(([id]) => !found.some(([f]) => f === id))));
    }, NAMED_MS);
  });

  const motionOn = useMotionOn();
  const [staggering, setStaggering] = useState(false);
  const staggerCheckedRef = useRef(false);
  // Layout effect: the class has to be on before the rows' first paint, or
  // they flash in fully and then jump back to invisible.
  useLayoutEffect(() => {
    if (staggerCheckedRef.current || !stagger || !motionOn || history.length === 0) return;
    staggerCheckedRef.current = true;
    if (homeListStaggered) return;
    homeListStaggered = true;
    setStaggering(true);
  }, [stagger, motionOn, history.length]);
  // Dropped once played, so a row that arrives later gets its own reveal only.
  useEffect(() => {
    if (!staggering) return;
    const timer = window.setTimeout(() => setStaggering(false), 1200);
    return () => window.clearTimeout(timer);
  }, [staggering]);

  // history arrives newest-first (see fetchBalanceAndHistory's ordering
  // comment) — bucketing in a single pass over it preserves that order
  // instead of re-sorting, so the day groups themselves stay newest-first too.
  const dayGroups = useMemo(() => {
    if (!groupByDate) return null;
    const groups: { key: string; label: string; sub: string; items: Movement[] }[] = [];
    const indexByKey = new Map<string, number>();
    for (const m of history) {
      const d = new Date(m.createdAt);
      const key = dayBucketKey(d);
      let idx = indexByKey.get(key);
      if (idx === undefined) {
        idx = groups.length;
        indexByKey.set(key, idx);
        const { label, sub } = dayGroupHeader(d, t, lang);
        groups.push({ key, label, sub, items: [] });
      }
      groups[idx].items.push(m);
    }
    return groups;
  }, [groupByDate, history, t, lang]);

  // The rows are unmounted while the list is empty, so an exit started before that would never finish.
  if (history.length === 0 && leaving.length > 0) setLeaving([]);
  if (history.length === 0) {
    return (
      <div className="panel">
        <EmptyNote icon={<HistoryIcon />}>{t("Zatím žádné transakce.")}</EmptyNote>
      </div>
    );
  }
  // One row, the same on Home and in the full list: who, or what happened, and
  // when. dateInHeader drops the day, which the group's heading already says.
  // How it was paid (Ark, Lightning) is left to the detail.
  let rowIndex = 0;
  const renderRow = (m: Movement, { dateInHeader, leavingRow = false }: { dateInHeader: boolean; leavingRow?: boolean }) => {
    const staggerIndex = rowIndex++;
    const positive = m.effectiveBalanceSats >= 0;
    const flying = flyingIds.has(m.id);
    // Confirmed/pending only rendered for movements where it means
    // something (see ONCHAIN_STATUS_KINDS) — showing it on Ark/Lightning
    // rows would just be noise since those settle off-chain with nothing
    // resembling a confirmation wait.
    const statusTone = movementRowTone(m);
    const failed = statusTone === "failed";
    const canceled = m.status === "canceled";
    // The title already says "Platba selhala" / "Platba zrušena" for these, so the status tag would only repeat it.
    const titleSaysFailed = failed && !isRefreshMovement(m) && PAYMENT_KINDS.has(movementKind(m));
    // The whole-row tint is for on-chain movements; a failed Ark/Lightning payment
    // is already marked by its cross, struck amount and tag.
    const tinted = statusTone && statusTone !== "confirmed" && ONCHAIN_STATUS_KINDS.has(movementKind(m));
    // A paid refresh still waiting for its round gets a "Probíhá" tag.
    const pendingTag =
      isRefreshMovement(m) && m.status === "pending"
        ? t("Probíhá")
        : isPendingLightningSend(m)
          ? t("Zpracovává se")
          : null;
    const justConfirmed = justConfirmedIds.has(m.id);
    // A failed movement moved nothing: show what was attempted, struck out, or
    // nothing when that is unknown.
    const attemptedSats = failed ? m.intendedBalanceSats : 0;
    const amountEl = balanceHidden ? (
      <div className="amount amount-dots">• • • •</div>
    ) : failed ? (
      attemptedSats !== 0 ? <div className="amount amount-failed">{withUnit(signedSats(attemptedSats, lang), btc)}</div> : null
    ) : (
      <div className={positive ? "amount positive" : "amount negative"}>
        <Sats text={signedSats(m.effectiveBalanceSats, lang)} unitClass="history-unit" />
      </div>
    );
    const createdAt = new Date(m.createdAt);
    const kind = movementKind(m);
    const refresh = isRefreshMovement(m);
    const payment = !refresh && PAYMENT_KINDS.has(kind);
    const chatInfo = payment ? chatPayments.get(m.id) : undefined;
    const person = payment && !failed && !LIGHTNING_KINDS.has(kind) && !m.lightningInvoice ? paymentPerson(m, chatInfo, contacts, undefined, payerOf(m, payers)) : null;
    const title = refresh
      ? t("Obnova mincí")
      : failed && payment
        ? canceled
          ? t("Platba zrušena")
          : t("Platba selhala")
        : // Not "sent": it may still fail.
          isPendingLightningSend(m)
          ? t("Odchozí platba")
          : person
          ? person.title
          : payment && kind !== "board"
            ? positive
              ? t("Přijato")
              : t("Odesláno")
            : historyKindName(kind, t);
    const lnPayer = isBeta && !person && !failed && payment ? lnPayers[m.id] : null;
    const words = chatInfo?.note ?? lnPayer?.name ?? lnPayer?.identifier;
    const wasTitle = justNamed.get(m.id);
    if (!leavingRow) shown.set(m.id, { title, named: !!person?.seed && !failed });
    const when = dateInHeader
      ? rowTime(createdAt, lang)
      : words
        ? rowShortTime(createdAt, t, lang)
        : rowDayTime(createdAt, t, lang);
    return (
      <button
        key={m.id}
        type="button"
        {...(leavingRow ? { tabIndex: -1, "aria-hidden": true } : null)}
        ref={
          leavingRow
            ? (el) => {
                if (el) leaveRow(el, () => setLeaving((prev) => prev.filter((x) => x.id !== m.id)));
              }
            : flying
            ? (el) => {
                if (el)
                  revealRow(el, () =>
                    setFlyingIds((prev) => {
                      if (!prev.has(m.id)) return prev;
                      const next = new Set(prev);
                      next.delete(m.id);
                      return next;
                    }),
                  );
              }
            : undefined
        }
        className={`history-item${tinted ? ` history-item--${statusTone}` : ""}`}
        style={staggering ? ({ "--i": staggerIndex } as CSSProperties) : undefined}
        onClick={(e) => {
          if (person?.seed) flyFrom(e.currentTarget.querySelector(".history-icon"));
          setSelected(m);
        }}
      >
        <div
          className={`history-icon${failed ? " is-failed" : person?.seed ? " is-person" : ""}${statusTone === "pending" ? " is-pending" : ""}${justConfirmed ? " just-confirmed" : ""}${wasTitle ? " just-named" : ""}`}
        >
          {statusTone === "pending" && <HistoryIconRing tone={statusTone} disc={!person?.seed} />}
          {person?.seed && !failed ? (
            <>
              <Avatar seed={person.seed} photo={person.handle ? rememberedPhoto(person.handle, person.seed) : undefined} size={40} />
              {wasTitle && (
                <span className="history-icon-arrow-layer" aria-hidden="true">
                  {positive ? <HistoryReceiveIcon /> : <HistorySendIcon />}
                </span>
              )}
            </>
          ) : (
            <span className="history-icon-arrow-layer">
              {failed ? <CloseIcon /> : isRefreshMovement(m) ? <HistoryRefreshIcon /> : positive ? <HistoryReceiveIcon /> : <HistorySendIcon />}
            </span>
          )}
          {statusTone && (
            <span className="history-icon-check-layer">
              <ConfirmCheckIcon
                onAnimationEnd={() =>
                  setJustConfirmedIds((prev) => {
                    if (!prev.has(m.id)) return prev;
                    const next = new Set(prev);
                    next.delete(m.id);
                    return next;
                  })
                }
              />
            </span>
          )}
        </div>
        <div className="history-info">
          <div className="history-kind history-kind--home">
            {wasTitle ? (
              <span className="history-name-swap">
                <span>{title}</span>
                <span aria-hidden="true">{wasTitle}</span>
              </span>
            ) : (
              title
            )}
          </div>
          <div className="muted small history-sub history-sub--home">
            <span className="history-note">{words ? `${words} · ${when}` : when}</span>
          </div>
        </div>
        {statusTone && titleSaysFailed ? (
          amountEl
        ) : statusTone ? (
          <div className="history-amount-col">
            {amountEl}
            <span className={`onchain-status-tag onchain-status-tag--${statusTone}`}>
              {statusTone === "confirmed" && <StatusCheckIcon />}
              {statusTone === "pending" && <ClockIcon />}
              {statusTone === "failed" && <CloseIcon />}
              {canceled ? t("Zrušeno") : onchainStatusLabel(statusTone, t)}
            </span>
          </div>
        ) : pendingTag ? (
          <div className="history-amount-col">
            {amountEl}
            <span className="onchain-status-tag onchain-status-tag--pending">
              <ClockIcon />
              {pendingTag}
            </span>
          </div>
        ) : (
          amountEl
        )}
      </button>
    );
  };

  return (
    <div
      className={`panel history-list${dayGroups ? " history-list--grouped" : ""}${staggering ? " history-list--stagger" : ""}`}
    >
      {dayGroups ? (
        dayGroups.map((g) => (
          <div className="history-day-group" key={g.key}>
            <div className="history-day-header">
              <span className="history-day-label">{g.label}</span>
              <span className="history-day-count">{g.sub}</span>
            </div>
            <div className="history-day-rows">{g.items.map((m) => renderRow(m, { dateInHeader: true }))}</div>
          </div>
        ))
      ) : (
        <div className="history-home-bundle">
          {history.map((m) => renderRow(m, { dateInHeader: false }))}
          {leaving
            .filter((m) => !history.some((h) => h.id === m.id))
            .map((m) => renderRow(m, { dateInHeader: false, leavingRow: true }))}
        </div>
      )}
      {selected && (
        <TxDetailModal
          movement={selected}
          currency={currency}
          balanceHidden={balanceHidden}
          wallet={wallet}
          chatInfo={chatPayments.get(selected.id)}
          history={wholeHistory}
          onMessage={onMessage}
          onPay={onPay}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
});

// Lightning movements settle through internal Ark VTXOs, not a real
// on-chain/Ark counterparty address — sentToAddresses/receivedOnAddresses
// for these kinds hold that internal plumbing, not anything meaningful to
// show the user (the Faktura/Payment hash rows already cover it). Checking
// subsystemKind alone isn't enough — a payment made to a Lightning address
// or LNURL can come back with a kind outside this set (e.g. "arkoor") while
// still carrying the invoice in sentToAddresses, duplicating the Faktura
// row with the same value under "Adresa" too. Whether m.lightningInvoice is
// populated is the more reliable signal, so it's checked alongside the kind.
const LIGHTNING_KINDS = new Set(["lightning", "lightning_send", "lightning_receive"]);

// Best-effort, decorative context, not a precise accounting figure — finds
// the closest point in a price-history series (range picked below by the
// movement's age) to when the movement happened and compares it to the
// series' own most recent point (rather than a separate live rates() call,
// so both sides come from the same CoinGecko series and can't disagree due
// to timing/source differences). Null whenever there's nothing useful to
// show: still loading, the fetch failed, or the movement predates the
// oldest point the chosen range actually has (more than a day past the
// edge, so a movement from yesterday doesn't get compared against a much
// older price just because that happened to be the closest sample).
// `undefined` while still loading, so the v2 sheet can hold the row's place
// instead of it popping in late; `null` once there is nothing to show.
// `then` is the price at the payment (the same closest point), which the v2
// sheet uses to show what the payment was worth at the time.
type BtcSincePayment = { pct: number; then: number };

function useBtcSincePayment(txTimeMs: number, currency: FiatCurrency): BtcSincePayment | null | undefined {
  const [pct, setPct] = useState<BtcSincePayment | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setPct(undefined);
    // Pick the shortest range that still comfortably covers the transaction,
    // not always "1y" — CoinGecko only returns daily buckets above 90 days
    // (see price.ts's RANGE_DAYS/interval comment), so for a payment from the
    // last few hours the "closest" and "latest" daily points collapse into
    // the same day and the comparison is either ~0% or not ready in time.
    // 7d/3m stay inside CoinGecko's <=90-day auto-hourly bucketing, giving a
    // real nearby comparison point instead. Thresholds sit a few days inside
    // each range's edge so a payment doesn't land right at the boundary
    // where the oldest-point guard below could reject it.
    const ageMs = Date.now() - txTimeMs;
    const range: PriceRange = ageMs < 6 * 24 * 60 * 60 * 1000 ? "7d" : ageMs < 80 * 24 * 60 * 60 * 1000 ? "3m" : "1y";
    fetchBtcPriceHistory(currency, range)
      .then((points) => {
        if (cancelled) return;
        const oldest = points[0];
        if (!oldest || txTimeMs < oldest.t - 24 * 60 * 60 * 1000) return setPct(null);
        let closest = points[0];
        for (const p of points) {
          if (Math.abs(p.t - txTimeMs) < Math.abs(closest.t - txTimeMs)) closest = p;
        }
        const latest = points[points.length - 1];
        if (closest.v <= 0) return setPct(null);
        setPct({ pct: ((latest.v - closest.v) / closest.v) * 100, then: closest.v });
      })
      .catch(() => {
        // Best-effort — just don't show the badge.
        if (!cancelled) setPct(null);
      });
    return () => {
      cancelled = true;
    };
  }, [txTimeMs, currency]);
  return pct;
}

// Movement.metadataJson is undocumented by the SDK (bare `string` in
// bark_ffi_wasm.d.ts, one opaque shape per subsystem) and unparsed anywhere
// else in this app. Rather than committing to one exact field name we can't
// verify against a real mainnet Movement, this tries every plausible key
// name found in the WASM binary's own Rust struct field strings
// (offboard_txid for send-onchain, funding_txid for board/incoming, plus
// generic fallbacks) and only returns a value that's actually
// txid-shaped (64 hex chars) — so a wrong/missing key just means nothing
// shows, never a wrong or garbage value labeled as a txid.
const ONCHAIN_TXID_KEYS = ["offboard_txid", "funding_txid", "broadcast_txid", "exit_txid", "txid"];

function extractOnchainTxid(metadataJson: string): string | null {
  try {
    const data: unknown = JSON.parse(metadataJson);
    if (typeof data !== "object" || data === null) return null;
    for (const key of ONCHAIN_TXID_KEYS) {
      const value = (data as Record<string, unknown>)[key];
      if (typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)) return value;
    }
  } catch {
    // Not JSON, or a shape this doesn't recognize — degrade silently.
  }
  return null;
}

// Movement (from wallet.history()) carries no block height, confirmation
// count, or on-chain fee — those live in a different subsystem entirely
// (wallet.onchainWallet, the BDK-backed sub-wallet), keyed by txid rather
// than by movement id. This looks up the matching WalletTransaction (via the
// txid recovered from metadataJson) to fill that gap for onchain-kind
// movements (board/send_onchain/offboard/exit) — same data Settings →
// "On-chain transakce" already shows, just surfaced where a user actually
// looks for it. Scoped to onchain-kind movements like the rest of
// ONCHAIN_STATUS_KINDS handling.
// `undefined` while looking, `null` when this wallet's own on-chain history
// doesn't have the transaction (an on-chain send is built by the Ark server,
// so it usually isn't there) or the lookup failed.
type OnchainTxDetail = { inBlock: boolean; confirmations: number | null; onchainFeeSats: number | undefined };

function useOnchainTxDetail(
  wallet: WalletClient,
  txid: string | null,
  enabled: boolean,
): OnchainTxDetail | null | undefined {
  const active = enabled && txid !== null;
  const [detail, setDetail] = useState<OnchainTxDetail | null | undefined>(active ? undefined : null);
  useEffect(() => {
    setDetail(active ? undefined : null);
    if (!active) return;
    let cancelled = false;
    (async () => {
      try {
        const [txs, tip] = await Promise.all([
          withTimeout(wallet.onchainWallet.transactions(), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE),
          withTimeout(wallet.onchainWallet.tipHeight(), WALLET_CALL_TIMEOUT_MS, TIMEOUT_MESSAGE).catch(() => null),
        ]);
        if (cancelled) return;
        const tx = txs.find((candidate) => candidate.txid === txid);
        if (!tx) return setDetail(null);
        const confirmations = tx.confirmation && tip !== null ? Math.max(1, tip - tx.confirmation.height + 1) : null;
        setDetail({ inBlock: !!tx.confirmation, confirmations, onchainFeeSats: tx.onchainFeeSats });
      } catch {
        // Best-effort diagnostic detail — just don't show it.
        if (!cancelled) setDetail(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [wallet, txid, active]);
  return detail;
}

// A payment opened from its chat bubble: the same detail, with what the chat
// knows about it worked out against the whole history.
export function ChatTxDetail({ history, ...props }: Parameters<typeof TxDetailModal>[0] & { history: readonly Movement[] }) {
  const chatPayments = useChatPayments(history);
  return <TxDetailModal {...props} history={history} chatInfo={chatPayments.get(props.movement.id)} />;
}

function TxDetailModal({
  movement: m,
  currency,
  balanceHidden,
  wallet,
  chatInfo,
  history,
  onMessage,
  onPay,
  onClose,
}: {
  movement: Movement;
  currency: FiatCurrency;
  balanceHidden: boolean;
  wallet: WalletClient;
  chatInfo?: ChatPaymentInfo;
  history?: readonly Movement[];
  // Left out where they lead nowhere new: no "Napsat" inside the conversation itself.
  onMessage?: (peer: string) => void;
  onPay?: (target: PayTarget) => void;
  onClose: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const { contacts } = useChat();
  const isBeta = useDesignVersion() === "v2";
  // A failed or canceled movement moved nothing (effective change 0), so its
  // direction is the attempted one, as in the history row.
  const failed = m.status === "failed" || m.status === "canceled";
  const positive = !isOutgoing(m);
  // A message the payer attached to a Lightning-address payment. That
  // payment arrives as a plain Ark receive, so it is found by amount and time
  // among the incoming ones. Usually already on the device (useLnCommentSync).
  // One whose payer is known by @name was no such payment: nothing to ask about.
  const payers = usePayerNames();
  const candidates = useMemo(() => lnCandidates(history ?? [], payers), [history, payers]);
  const lnComment = useLnComment(wallet, isLnAddressCandidate(m) && !payerOf(m, payers) ? lnMovementOf(m) : undefined, candidates);
  const noAddresses = LIGHTNING_KINDS.has(movementKind(m)) || !!m.lightningInvoice;
  const sentTo = noAddresses ? [] : m.sentToAddresses;
  // This wallet's own address, not the sender's.
  const receivedOn = noAddresses ? [] : m.receivedOnAddresses;
  const txTimeMs = new Date(m.completedAt ?? m.createdAt).getTime();
  const sincePayment = useBtcSincePayment(txTimeMs, currency);
  const btcChangePct = sincePayment === undefined ? undefined : (sincePayment?.pct ?? null);
  const onchainTxid = extractOnchainTxid(m.metadataJson);
  const isOnchainKind = ONCHAIN_STATUS_KINDS.has(movementKind(m));
  const onchainDetail = useOnchainTxDetail(wallet, onchainTxid, isOnchainKind);
  // A payment is titled by its direction (PAYMENT_KINDS).
  const isPayment = PAYMENT_KINDS.has(movementKind(m)) && !isRefreshMovement(m);
  const person = isPayment && !noAddresses ? paymentPerson(m, chatInfo, contacts, undefined, payerOf(m, payers)) : null;
  const lnPayers = useLnPayers();
  const lnPayer = isBeta && !person && isPayment && !failed ? lnPayers[m.id] : null;
  const title =
    isRefreshMovement(m)
      ? t("Obnova mincí")
      : isPayment
        ? failed
          ? m.status === "canceled"
            ? t("Platba zrušena")
            : t("Platba selhala")
          : positive
            ? t("Příchozí platba")
            : t("Odchozí platba")
        : historyKindName(movementKind(m), t);
  // What the status row may honestly claim about an on-chain movement. The
  // SDK calling it "successful" doesn't say whether the transaction is in a
  // block, so "Potvrzeno" is only shown when this wallet's own on-chain
  // history confirms it. A send the Ark server built isn't in that history:
  // it reads "Odesláno", which is all that is known.
  const onchainTone = onchainStatusTone(m.status);
  const statusCell = (() => {
    if (isPendingLightningSend(m)) return <strong>{t("Zpracovává se")}</strong>;
    if (!isOnchainKind) return <strong>{movementStatusLabel(m.status, t)}</strong>;
    if (onchainTone !== "confirmed") return <strong>{onchainStatusLabel(onchainTone, t, true)}</strong>;
    if (onchainDetail === undefined) return <span className="txd-skeleton" aria-label={t("Načítám…")} />;
    if (onchainDetail === null) {
      return <strong>{m.effectiveBalanceSats < 0 ? t("Odesláno") : movementStatusLabel(m.status, t)}</strong>;
    }
    if (!onchainDetail.inBlock) return <strong>{onchainStatusLabel("pending", t, true)}</strong>;
    if (onchainDetail.confirmations !== null) {
      return (
        <strong>{tf(t("{n} potvrzení"), { n: onchainDetail.confirmations.toLocaleString(localeFor(lang)) })}</strong>
      );
    }
    return <strong>{onchainStatusLabel("confirmed", t)}</strong>;
  })();
  // An arkoor payment is instant and a Lightning one usually settles within
  // seconds, so both times would read the same: then one row, just "Čas".
  // Its subsystem is "bark.arkoor", the kind is just send/receive.
  const showCreated = !(
    m.completedAt &&
    (m.subsystemName === "bark.arkoor" ||
      m.subsystemKind === "arkoor" ||
      Math.abs(new Date(m.completedAt).getTime() - new Date(m.createdAt).getTime()) < 60_000)
  );
  const summary = (
    <div className="confirm-summary">
      <div className="info-row">
        <span>{t("Stav")}</span>
        {statusCell}
      </div>
      {m.offchainFeeSats > 0 ? (
        <div className="info-row">
          <span>{t("Poplatek")}</span>
          <strong>{withUnit(m.offchainFeeSats.toLocaleString(localeFor(lang)))}</strong>
        </div>
      ) : (
        isOnchainKind &&
        onchainDetail?.onchainFeeSats !== undefined && (
          <div className="info-row">
            <span>{t("Poplatek")}</span>
            <strong>{withUnit(onchainDetail.onchainFeeSats.toLocaleString(localeFor(lang)))}</strong>
          </div>
        )
      )}
      {showCreated && (
        <div className="info-row">
          <span>{t("Vytvořeno")}</span>
          <strong>{fullTime(m.createdAt, lang)}</strong>
        </div>
      )}
      {m.completedAt && (
        <div className="info-row">
          <span>{showCreated ? t("Dokončeno") : t("Čas")}</span>
          <strong>{fullTime(m.completedAt, lang)}</strong>
        </div>
      )}
      {!balanceHidden && !failed && btcChangePct !== null && (
        <div className="info-row">
          <span>{t("Cena BTC od té doby")}</span>
          {btcChangePct === undefined ? (
            <span className="txd-skeleton" aria-label={t("Načítám…")} />
          ) : (
            // Under half a tenth it is shown as 0,0: neither up nor down.
            <strong className={`txd-value-in${Math.abs(btcChangePct) < 0.05 ? "" : btcChangePct > 0 ? " txd-up" : " txd-down"}`}>
              {Math.abs(btcChangePct) < 0.05 ? "" : btcChangePct > 0 ? "+" : "\u2212"}
              {percentText(btcChangePct)}
            </strong>
          )}
        </div>
      )}
      {chatInfo?.note && (
        <div className="info-row txd-note-row">
          <span>{t("Zpráva")}</span>
          <strong className="txd-note">{chatInfo.note}</strong>
        </div>
      )}
      {lnPayer && (
        <div className="info-row txd-note-row">
          <span>{t("Odesílatel")}</span>
          <span className="txd-payer">
            <strong>{lnPayer.name ?? lnPayer.identifier}</strong>
            {lnPayer.name && lnPayer.identifier && <span className="txd-payer-sub">{lnPayer.identifier}</span>}
            <span className="txd-payer-sub">{t("neověřeno")}</span>
          </span>
        </div>
      )}
      {!(isBeta && chatInfo?.note) && lnComment && (
        <div className="info-row txd-note-row">
          <span>{t("Zpráva")}</span>
          <strong className="txd-note">{lnComment}</strong>
        </div>
      )}
      {sentTo.map((addr, i) => (
        <SheetCopyRow key={`s${i}`} label={t("Adresa")} value={formatAddressValue(addr)} />
      ))}
      {receivedOn.map((addr, i) => (
        <SheetCopyRow key={`r${i}`} label={t("Přijato na")} value={formatAddressValue(addr)} />
      ))}
      {m.paymentHash && <SheetCopyRow label="Payment hash" value={m.paymentHash} />}
      {m.lightningInvoice && <SheetCopyRow label={t("Faktura")} value={m.lightningInvoice} />}
      {onchainTxid && <SheetCopyRow label="Txid" value={onchainTxid} />}
    </div>
  );
  return (
    <TxDetailSheet
      movement={m}
      title={title}
      currency={currency}
      balanceHidden={balanceHidden}
      sincePayment={sincePayment}
      summary={summary}
      person={person}
      onMessage={onMessage}
      onPay={onPay}
      onClose={onClose}
    />
  );
}

// The payment detail in the shared sheet: who, how much, and what can be done
// about it. Everything else sits in the card between.
function TxDetailSheet({
  movement: m,
  title,
  currency,
  balanceHidden,
  sincePayment,
  summary,
  person,
  onMessage,
  onPay,
  onClose,
}: {
  movement: Movement;
  title: string;
  currency: FiatCurrency;
  balanceHidden: boolean;
  sincePayment: BtcSincePayment | null | undefined;
  summary: ReactNode;
  person: PaymentPerson | null;
  onMessage?: (peer: string) => void;
  onPay?: (target: PayTarget) => void;
  onClose: () => void;
}) {
  const btc = useBtcSymbol();
  const t = useT();
  const lang = useLang();
  const { closing, closeThen } = useSheetClose();
  const faceRef = useRef<HTMLSpanElement>(null);
  // Found out while the sheet is open: comes in softly over the plain title.
  const [personAtOpen] = useState(person !== null);
  const personRef = useRef<HTMLDivElement>(null);
  const arrived = !personAtOpen && person !== null;
  // By how much the sheet grows for them, so the close button can ride on its top edge.
  useLayoutEffect(() => {
    const el = personRef.current;
    const was = el?.querySelector<HTMLElement>(".txd-was");
    if (arrived && el && was) el.closest<HTMLElement>(".txd")?.style.setProperty("--grown", `${el.offsetHeight - was.offsetHeight}px`);
  }, [arrived]);
  const flight = useRef<FaceFlight | null>(null);
  // Before the first paint, so the avatar is never seen in two places.
  useLayoutEffect(() => {
    if (faceRef.current) flight.current = flyInto(faceRef.current);
    return () => {
      flight.current?.drop();
      flight.current = null;
    };
  }, []);
  const close = () => {
    flight.current?.back();
    closeThen(onClose);
  };
  // To another screen: the row is about to go, so nothing flies back to it.
  const leaveFor = (then: () => void) => () =>
    closeThen(() => {
      onClose();
      then();
    });
  const [rate, setRate] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchBtcRates()
      .then((r) => {
        if (!cancelled) setRate(r[currency]);
      })
      .catch(() => {
        // Best-effort, the fiat line just stays hidden.
      });
    return () => {
      cancelled = true;
    };
  }, [currency]);
  const failed = m.status === "failed" || m.status === "canceled";
  // What was meant to arrive: the fee is on top of it (Movement.intendedBalanceSats).
  const paid = Math.abs(m.intendedBalanceSats) || Math.abs(m.effectiveBalanceSats);
  // Not while it is still on its way: "again" would be a second payment.
  const canPay = !!person?.payTo && !!onPay && m.status !== "pending";
  const canMessage = !!person?.peer && !!onMessage;
  // A failed movement moved nothing: the headline is what was attempted, struck out.
  const sats = failed ? m.intendedBalanceSats : m.effectiveBalanceSats;
  const sign = sats > 0 ? "+" : sats < 0 ? "\u2212" : "";
  // Worth at the time of the payment when the price history has it, else
  // today's value, and the line says which: under a historical amount a bare
  // "≈ 224 Kč" reads as what it was worth then.
  const fiat =
    sats === 0 || failed || sincePayment === undefined
      ? null
      : sincePayment !== null
        ? { text: formatFiat(satsToFiat(Math.abs(sats), sincePayment.then), currency), note: t("v době platby") }
        : rate !== null
          ? { text: formatFiat(satsToFiat(Math.abs(sats), rate), currency), note: t("dnes") }
          : null;
  return (
    <Sheet closing={closing} onBackdrop={close} screenKey="tx" className={arrived ? "txd-grows-up" : undefined}>
      <Screen className="txd">
        <SheetClose onClick={close} />
        {person ? (
          <div ref={personRef} className={`txd-person${arrived ? " is-arriving" : ""}`}>
            {arrived && (
              <span className="txd-was" aria-hidden="true">
                {title}
              </span>
            )}
            {person.seed && (
              <span ref={faceRef} className="txd-face">
                <Avatar seed={person.seed} photo={person.handle ? rememberedPhoto(person.handle, person.seed) : undefined} size={72} />
              </span>
            )}
            <h2 className="txd-kind">
              {person.handle && person.title === `@${person.handle}` ? (
                <>
                  {person.handle}
                  <span className="txd-domain">@{NAME_DOMAIN}</span>
                </>
              ) : (
                person.title
              )}
            </h2>
            {/* A nickname is the user's own word for them; the name the money went to stays in sight. */}
            {person.handle && person.title !== `@${person.handle}` && (
              <p className="txd-handle">
                {person.handle}@{NAME_DOMAIN}
              </p>
            )}
            {failed && <p className="txd-state">{title}</p>}
          </div>
        ) : (
          <h2 className="txd-kind">{title}</h2>
        )}
        {balanceHidden ? (
          <div className="balance-value balance-dots txd-dots">• • • • • •</div>
        ) : (
          <div className="txd-hero">
            <div className={`txd-amount ${failed ? "txd-amount--failed" : sats >= 0 ? "txd-amount--in" : "txd-amount--out"}${amountScaleClass(sats)}`}>
              <span className="txd-amount-num">
                {sign}
                {btc && "₿"}
                {Math.abs(sats).toLocaleString(localeFor(lang))}
              </span>
              {!btc && <span className="txd-amount-unit">sats</span>}
            </div>
            {sats !== 0 && !failed && (
              <div className="balance-fiat txd-fiat">
                {fiat !== null && (
                  <span className="txd-value-in">
                    ≈ {fiat.text} <span className="txd-fiat-note">{fiat.note}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        <div className="txd-card">{summary}</div>
        {(canMessage || canPay) && (
          <div className="sht-actions">
            {canMessage && (
              <button type="button" className="secondary" onClick={leaveFor(() => onMessage!(person!.peer!))}>
                {t("Napsat zprávu")}
              </button>
            )}
            {canPay && (
              <button
                type="button"
                className="primary"
                onClick={leaveFor(() => onPay!({ destination: person!.payTo!, ...(paid > 0 ? { amountSats: paid } : {}) }))}
              >
                {t("Poslat znovu")}
              </button>
            )}
          </div>
        )}
      </Screen>
    </Sheet>
  );
}
