// The top of every page under Home: a round back button and the page's name, always in the same place. Home alone has
// the logo and the avatar.
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useT } from "../lib/i18n";
import { BackGlyph } from "./ui/glyphs";
import "./PageHeader.css";

export default function PageHeader({
  title,
  onBack,
  onBackPointerDown,
  backLabel,
  children,
}: {
  title: ReactNode;
  // Left out for a page that is always there (Activity beside the wallet on a big screen).
  onBack?: () => void;
  onBackPointerDown?: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  backLabel?: string;
  // Buttons at the right end.
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <header className="page-header">
      {onBack && (
        <button type="button" className="page-back" onClick={onBack} onPointerDown={onBackPointerDown} aria-label={backLabel ?? t("Zpět")}>
          <BackGlyph />
        </button>
      )}
      <h1 className="page-title">{title}</h1>
      {children}
    </header>
  );
}
