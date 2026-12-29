import { useEffect, useRef, useState, type CSSProperties } from "react";
import { fetchOnchainFees, fetchTipBlock, getLastKnownFees, getLastKnownTipBlock, type OnchainFees, type TipBlock } from "../lib/send/fees";
import { fetchBtcRates, formatFiat, satsToFiat } from "../lib/price";
import { getFiatCurrency } from "../lib/currency";
import { localeFor, tf, useLang, useT } from "../lib/i18n";
import { useMotionOn } from "../lib/ui/motion";
import { useDesignVersion } from "../lib/ui/designVersion";
import { dialPosition, feeLevel, type FeeLevel } from "../lib/send/feeLevel";
import { blockWaits, brickPile, MAX_BRICKS, NETWORK_FRESH_MS } from "../lib/send/blockWaits";

// Live low/medium/high onchain fee estimates. Deliberately fetched via the
// same-origin /api/fees/recommended proxy (src/lib/send/fees.ts, worker/index.ts)
// rather than wallet.onchainWallet.feeRates() — that call would go through
// the wallet Worker's single FIFO queue, which Dashboard's own background
// refresh cycle (8s Ark watch, 30s onchain poll — still running underneath
// even while Settings is open, see ARCHITECTURE.md) keeps busy enough that a fee
// lookup queued behind it can lose the race against its own timeout, even
// though the upstream API itself answers instantly. This path never touches
// that queue. Refreshes every 30s while mounted, which is only while the
// user is actually looking at the Settings menu — SettingsMenu unmounts on
// navigating to any other section (see Settings.tsx's `{section === "..."
// && ...}` branches), so this stops polling on its own the moment it's not
// visible.
// A typical one-input, two-output payment, for the footer's "what would a
// payment cost now" line.
const TYPICAL_PAYMENT_VB = 140;
// Consensus block weight limit: the mined block's fill is weight / this.
const MAX_BLOCK_WEIGHT = 4_000_000;

// Fee rates can be fractional (sub-1 sat/vB); show one decimal only there.
function formatFeeRate(rate: number): string {
  return rate < 10 && !Number.isInteger(rate) ? rate.toFixed(1) : String(Math.round(rate));
}

function useNetworkFees() {
  const [rates, setRates] = useState<OnchainFees | null>(getLastKnownFees);
  const [tip, setTip] = useState<TipBlock | null>(getLastKnownTipBlock);
  const [error, setError] = useState(false);
  const [tipError, setTipError] = useState(false);
  // When the rates last came from the network; 0 for the stored ones.
  const [ratesAt, setRatesAt] = useState(0);
  const [btcRate, setBtcRate] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Height the widget was showing before the latest tip, so only a block that
  // actually arrived while looking plays the entrance (not the first paint).
  const [enteringHeight, setEnteringHeight] = useState<number | null>(null);
  const shownHeight = useRef<number | null>(tip?.height ?? null);
  const currency = getFiatCurrency();

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      setNow(Date.now());
      fetchOnchainFees()
        .then((fees) => {
          if (cancelled) return;
          setRates(fees);
          setRatesAt(Date.now());
          setError(false);
        })
        .catch(() => {
          if (!cancelled) setError(true);
        });
      fetchTipBlock()
        .then((block) => {
          if (cancelled) return;
          if (shownHeight.current !== null && block.height > shownHeight.current) setEnteringHeight(block.height);
          shownHeight.current = block.height;
          setTip(block);
          setTipError(false);
        })
        .catch(() => {
          if (!cancelled) setTipError(true);
        });
      fetchBtcRates()
        .then((r) => {
          if (!cancelled) setBtcRate(r[currency]);
        })
        .catch(() => {});
    };
    load();
    // Fees and blocks move on a scale of minutes and every poll is two Worker
    // requests, so a minute, and none while the page is hidden (coming back
    // loads at once).
    const tick = () => {
      if (!document.hidden) load();
    };
    const interval = setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [currency]);

  return { rates, ratesAt, tip, error, tipError, btcRate, now, enteringHeight, currency };
}

function blockAge(t: ReturnType<typeof useT>, tip: TipBlock, now: number): string {
  const age = Math.max(0, Math.floor(now / 1000 - tip.timestamp));
  if (age < 60) return tf(t("před {n} s"), { n: age });
  if (age < 3600) return tf(t("před {n} min"), { n: Math.floor(age / 60) });
  return tf(t("před {n} h"), { n: Math.floor(age / 3600) });
}

function FeesError() {
  const t = useT();
  return (
    <div className="settings-group fee-widget">
      <div className="settings-label">
        <span>{t("Poplatky v síti")}</span>
      </div>
      <p className="muted small" style={{ padding: "0 16px 14px" }}>
        {t("Nepodařilo se načíst poplatky.")}
      </p>
    </div>
  );
}

// mempool.space-style blocks. The three tiers are drawn as pending blocks
// whose fill is the tier's rate relative to "Vysoká" (a picture of how the
// rates compare, not of mempool fullness, which this endpoint doesn't give);
// the last mined block behind the dashed line is filled by its real weight.
function FeeBlocks() {
  const t = useT();
  const lang = useLang();
  const motionOn = useMotionOn();
  const { rates, tip, error, btcRate, now, enteringHeight, currency } = useNetworkFees();

  if (!rates && error) return <FeesError />;

  const tiers = [
    { label: "Nízká", rate: rates?.low, eta: "~hodiny", reco: false },
    { label: "Střední", rate: rates?.medium, eta: "~30 min", reco: true },
    { label: "Vysoká", rate: rates?.high, eta: "~10 min", reco: false },
  ];
  const high = rates?.high ?? 0;
  const fillOf = (rate: number | undefined) =>
    rate === undefined || high <= 0 ? 0 : Math.min(1, Math.max(0.18, rate / high));
  const emptyPct = (fill: number) => `${Math.round((1 - fill) * 100)}%`;

  const locale = localeFor(lang);
  const paymentSats = rates ? Math.round(rates.medium * TYPICAL_PAYMENT_VB) : null;
  const ageText = tip ? blockAge(t, tip, now) : "";
  const entering = motionOn && tip !== null && tip.height === enteringHeight;

  return (
    <div className="settings-group fee-widget">
      <div className="settings-label">
        <span>{t("Poplatky v síti")}</span>
      </div>
      <div className="mp-strip">
        <div className={`mp-row${entering ? " mp-shift" : ""}`} key={entering ? `shift-${tip!.height}` : "row"}>
          {tiers.map((tier) => (
            <div className={`mp-col${tier.reco ? " reco" : ""}`} key={tier.label}>
              <div className="mp-label">{t(tier.label)}</div>
              <div className="mp-block" style={{ "--mp-e": emptyPct(fillOf(tier.rate)) } as CSSProperties}>
                <div className="mp-top" />
                <div className="mp-side" />
                <div className="mp-front">
                  <span className="mp-fee">{tier.rate === undefined ? "…" : formatFeeRate(tier.rate)}</span>
                  <span className="mp-unit">sat/vB</span>
                  <span className="mp-eta">{t(tier.eta)}</span>
                </div>
              </div>
            </div>
          ))}
          <div className="mp-divider" aria-hidden="true" />
          {tip && (
            <div className={`mp-col mined${entering ? " mp-enter" : ""}`} key={tip.height}>
              <div className="mp-label">{tip.height.toLocaleString(locale)}</div>
              <div
                className="mp-block"
                style={{ "--mp-e": emptyPct(Math.min(1, tip.weight / MAX_BLOCK_WEIGHT)) } as CSSProperties}
              >
                <div className="mp-top" />
                <div className="mp-side" />
                <div className="mp-front">
                  <span className="mp-eta">{ageText}</span>
                  <span className="mp-unit">{tip.txCount.toLocaleString(locale)} tx</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="mp-foot">
        <span>{t("Běžná platba")}</span>
        {paymentSats !== null && (
          <span className="mp-foot-cost">
            ≈ {paymentSats.toLocaleString(locale)} sat
            {btcRate !== null && ` · ${formatFiat(satsToFiat(paymentSats, btcRate), currency)}`}
          </span>
        )}
      </div>
    </div>
  );
}

// How expensive the network is right now, as a dial on a log scale. The
// lit ticks span the slowest to the fastest rate, the needle is the middle one.
const DIAL_MAX = 300;
const DIAL_TICKS = 46;
const DIAL_LABELS = [1, 3, 10, 30, 100, 300];

function DialScale({ rates }: { rates: OnchainFees | null }) {
  return (
    <>
        <div className="fee-dial-ticks" aria-hidden="true">
          {Array.from({ length: DIAL_TICKS }, (_, i) => {
            const at = (i / (DIAL_TICKS - 1)) * 100;
            // Half a tick of slack, so a range narrower than the spacing still lights one.
            const slack = 50 / (DIAL_TICKS - 1);
            const on =
              rates !== null &&
              at >= dialPosition(rates.low, DIAL_MAX) - slack &&
              at <= dialPosition(rates.high, DIAL_MAX) + slack;
            return <i key={i} className={on ? "on" : undefined} style={{ left: `${at}%` }} />;
          })}
          {rates && <span className="fee-dial-needle" style={{ left: `${dialPosition(rates.medium, DIAL_MAX)}%` }} />}
        </div>
        <div className="fee-dial-scale" aria-hidden="true">
          {DIAL_LABELS.map((v) => (
            <span key={v} style={{ left: `${dialPosition(v, DIAL_MAX)}%` }}>
              {v}
            </span>
          ))}
        </div>
    </>
  );
}

// Beta: the wait for the next block over the latest ones, and what a payment
// costs. The dial joins in only once a payment costs enough to think about.
const DIAL_FROM_RATE = 10; // sat/vB
const FEE_WORDS: Record<FeeLevel, string> = { low: "nízký", normal: "normální", high: "vysoký" };

function NetworkCard() {
  const t = useT();
  const lang = useLang();
  const motionOn = useMotionOn();
  const net = useNetworkFees();
  const { btcRate, enteringHeight, currency } = net;
  const [clock, setNow] = useState(() => Date.now());
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  const now = Math.max(clock, net.now);
  // The stored rates may stand in while the new ones load, not once they failed.
  const rates = net.error && now - net.ratesAt > NETWORK_FRESH_MS ? null : net.rates;
  const tip = net.tip && now - net.tip.at <= NETWORK_FRESH_MS ? net.tip : null;
  if (!rates && !tip && net.error && net.tipError) return <FeesError />;

  const locale = localeFor(lang);
  const waits = tip ? blockWaits(tip.recent.length ? tip.recent : [tip], now / 1000) : [];
  const running = waits.at(-1);
  // A picked block leaves the chart as new ones come.
  const shown = waits.find((w) => w.height !== null && w.height === picked) ?? running;
  const duration = (sec: number) => {
    const m = Math.floor(sec / 60);
    if (m < 1) return t("pod minutu");
    return m < 60 ? tf(t("{n} min"), { n: m }) : tf(t("{h} h {m} min"), { h: Math.floor(m / 60), m: m % 60 });
  };

  const level = rates && feeLevel(rates.medium);
  const sats = rates && Math.round(rates.medium * TYPICAL_PAYMENT_VB);
  const cost =
    sats === null
      ? null
      : btcRate !== null
        ? formatFiat(satsToFiat(sats, btcRate), currency)
        : `${sats.toLocaleString(locale)} sat`;

  return (
    <div className="settings-group net-card">
      <div className="net-label">
        {shown && shown.height !== null
          ? tf(t("Na blok {n} se čekalo"), { n: shown.height.toLocaleString(locale) })
          : t("Na další blok se čeká")}
      </div>
      <div className="net-head">
        <span className="net-value">{shown ? duration(shown.sec) : net.tipError ? "–" : "…"}</span>
        <span className="net-usual">{t("obvykle 10 min")}</span>
      </div>
      {!tip && !net.tipError && <div className="net-bricks loading" />}
      {waits.length > 1 && (
        <div
          className={`net-bricks${motionOn && tip?.height === enteringHeight ? " entering" : ""}`}
          key={tip?.height}
          style={{ gridTemplateColumns: `repeat(${waits.length}, 1fr)` }}
        >
          {waits.map((w) => {
            const pile = brickPile(w);
            const on = w.height !== null && w.height === shown?.height;
            return (
              <button
                type="button"
                key={w.height ?? "next"}
                className={w.height === null ? "next" : on ? "sel" : undefined}
                aria-pressed={on}
                aria-label={`${
                  w.height === null
                    ? t("Na další blok se čeká")
                    : tf(t("Na blok {n} se čekalo"), { n: w.height.toLocaleString(locale) })
                } ${duration(w.sec)}`}
                onClick={() => setPicked(on ? null : w.height)}
              >
                {Array.from({ length: pile.bricks }, (_, i) => (
                  <i key={i} className={pile.cut && i === MAX_BRICKS - 2 ? "cut" : undefined} />
                ))}
                {pile.part !== null && (
                  <i className="part">
                    <b style={{ width: `${Math.max(12, pile.part * 100)}%` }} />
                  </i>
                )}
              </button>
            );
          })}
        </div>
      )}
      {rates && rates.medium > DIAL_FROM_RATE && (
        <div className="net-dial">
          <DialScale rates={rates} />
        </div>
      )}
      <div className="net-fee">
        <span>{t("On-chain poplatek")}</span>
        <span>{level ? `${t(FEE_WORDS[level])} · ${cost}` : net.error ? "–" : "…"}</span>
      </div>
    </div>
  );
}

export default function NetworkFeesWidget() {
  return useDesignVersion() === "v2" ? <NetworkCard /> : <FeeBlocks />;
}
