// The way out in a sheet's corner, when the bottom belongs to what can be done there.
import { useT } from "../../lib/i18n";
import { CloseGlyph } from "../ui/glyphs";
import "./PaySheet.css";

export default function SheetClose({ onClick, label, disabled }: { onClick: () => void; label?: string; disabled?: boolean }) {
  const t = useT();
  return (
    <button type="button" className="sht-x" onClick={onClick} disabled={disabled} aria-label={label ?? t("Zavřít")}>
      <CloseGlyph />
    </button>
  );
}
