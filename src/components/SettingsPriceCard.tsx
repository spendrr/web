import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { fetchBtcPriceHistory, fetchBtcRates, formatFiat, type PricePoint } from "../lib/price";
import type { FiatCurrency } from "../lib/currency";
import { useT } from "../lib/i18n";
import { readPriceSnapshot, storePrice, storePriceHistory } from "../lib/ui/priceSnapshot";
import { percentText } from "../lib/ui/percent";
import "./SettingsPriceCard.css";

const SPARK_W = 100;
const SPARK_H = 40;

function sparkPath(points: PricePoint[]): string {
  const values = points.map((p) => p.v);
  const min = Math.min(...values);
  const range = Math.max(...values) - min || 1;
  return points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * SPARK_W;
      const y = SPARK_H - 2 - ((p.v - min) / range) * (SPARK_H - 4);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

// Settings' way into the price sheet: the current price, the last 30 days and their change. `children` are further
// rows of the same card. It paints the stored copy first and keeps its height while the network answers, so
// nothing below it moves. Mount it with key={currency}.
export default function SettingsPriceCard({
  currency,
  onOpen,
  children,
}: {
  currency: FiatCurrency;
  onOpen: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const [stored] = useState(() => readPriceSnapshot(currency));
  const [price, setPrice] = useState(stored.price);
  const [history, setHistory] = useState(stored.history);
  // The live price did not come: a stored number is dimmed, a missing one stops pulsing.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetchBtcRates()
      .then((r) => {
        if (cancelled) return;
        setPrice(r[currency]);
        storePrice(currency, r[currency]);
      })
      // The sheet reports its own errors.
      .catch(() => !cancelled && setFailed(true));
    fetchBtcPriceHistory(currency, "30d")
      .then((h) => {
        if (cancelled) return;
        setHistory(h);
        storePriceHistory(currency, h);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [currency]);
  const points = history && history.length > 1 ? history : null;
  const changePct = points ? ((points[points.length - 1].v - points[0].v) / points[0].v) * 100 : null;
  const trend = changePct === null || changePct >= 0 ? "up" : "down";
  const line = points ? sparkPath(points) : "";

  return (
    <div className="settings-group">
      <button type="button" className={`set-price ${trend}`} onClick={onOpen}>
        <span className="set-price-label">{t("Kurz a převodník")}</span>
        <span className="set-price-head">
          {price !== null ? (
            <span className={`set-price-value${failed ? " stale" : ""}`} style={{ "--ch": formatFiat(price, currency).length } as CSSProperties}>
              {formatFiat(price, currency)}
            </span>
          ) : failed ? (
            <span className="set-price-value stale">–</span>
          ) : (
            <span className="set-price-value set-price-skeleton" aria-label={t("Načítám cenu")} />
          )}
          {changePct !== null && (
            <span className="set-price-change">
              <span>
                {changePct >= 0 ? "▲" : "▼"} {percentText(changePct)}
              </span>
              <span className="set-price-range">{t("30 dní")}</span>
            </span>
          )}
        </span>
        {/* Always there, so the card does not grow when the history arrives. */}
        <svg className={`set-price-spark${stored.history ? "" : " arriving"}`} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden="true">
          {points && (
            <>
              <path className="set-price-fill" d={`${line} L${SPARK_W},${SPARK_H} L0,${SPARK_H} Z`} />
              <path className="set-price-line" d={line} />
            </>
          )}
        </svg>
      </button>
      {children}
    </div>
  );
}
