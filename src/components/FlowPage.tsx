// A step before there is a wallet to show (new password, seed words, import), laid out like the unlock screen: a mark, a
// heading and a line of text at the same height in every step, so one step turns into the next without a jump. `foot`
// stays at the bottom of the screen, for a step with nothing to type: with a keyboard up the button belongs right under
// the last field.
import type { FormEvent, ReactNode } from "react";
import { useT } from "../lib/i18n";
import { BackGlyph } from "./ui/glyphs";
import "./PageHeader.css";
import "./FlowPage.css";

export default function FlowPage({
  mark,
  title,
  lead,
  onBack,
  onSubmit,
  foot,
  children,
}: {
  mark: ReactNode;
  title: string;
  lead?: ReactNode;
  onBack?: () => void;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
  foot?: ReactNode;
  children?: ReactNode;
}) {
  const t = useT();
  const inner = (
    <>
      {onBack && (
        <button type="button" className="page-back flow-back" onClick={onBack} aria-label={t("Zpět")}>
          <BackGlyph />
        </button>
      )}
      <div className="flow-body">
        <div className="flow-mark">{mark}</div>
        <h1>{title}</h1>
        {lead && <p className="flow-lead">{lead}</p>}
        {children}
      </div>
      {foot && <div className="flow-foot">{foot}</div>}
    </>
  );
  return onSubmit ? (
    <form className="flow" onSubmit={onSubmit}>
      {inner}
    </form>
  ) : (
    <div className="flow">{inner}</div>
  );
}

// The door key: what the twelve words are. door-key-icon.svg, supplied by the project owner (2026-11-01), the outline
// is thinned by the mask (3 units off every edge) and the colour comes from the text. Per the site it comes from, its
// icons may be used in commercial projects without attribution (as quoted by the owner; the file itself carries no
// licence).
export function KeyMark() {
  return (
    <span className="sht-mark bk-mark" aria-hidden="true">
      <svg viewBox="0 0 118.74 122.88">
        <defs>
          <mask id="bk-key-thin">
            <path d="M70,9.81c.14.13.27.26.4.4a34.29,34.29,0,0,1-.21,48.19l-.06.07L100,88.38h0L111.62,100h0l7.12,7.12-11.62,11.61L100,111.62,88.74,122.88,77.12,111.26,88.38,100l-6.14-6.14-13,13L57.65,95.21l13-13L58.47,70.09l-.07.06A34.22,34.22,0,0,1,10,21.75L21.75,10A34.28,34.28,0,0,1,70,9.81ZM61.31,34.2a15.32,15.32,0,0,0-4.47-10.87h0a15.45,15.45,0,0,0-21.76,0L23.32,35.07A15.39,15.39,0,0,0,45.08,56.83L56.83,45.08A15.35,15.35,0,0,0,61.31,34.2Z" fill="#fff" stroke="#000" strokeWidth="6" strokeLinejoin="round" />
          </mask>
        </defs>
        <rect width="118.74" height="122.88" fill="currentColor" mask="url(#bk-key-thin)" />
      </svg>
    </span>
  );
}
