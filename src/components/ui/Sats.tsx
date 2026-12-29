import { useBtcSymbol, withUnit } from "../../lib/ui/unitSymbol";

// An amount shown big, from its already formatted number: "1,234 sats" with a small unit behind it, or "₿1,234",
// where the symbol is one more digit (its font has the digits' height and weight). Text in a line uses withUnit.
export function Sats({ text, unitClass }: { text: string; unitClass?: string }) {
  const btc = useBtcSymbol();
  if (btc) return <>{withUnit(text, true)}</>;
  return (
    <>
      {text} <span className={unitClass}>sats</span>
    </>
  );
}
