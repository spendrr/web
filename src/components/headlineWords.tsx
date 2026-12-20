import { Fragment } from "react";

// One span per word so the headline can land word by word; `from` keeps the stagger running across both lines.
export function words(text: string, from: number) {
  const parts = text.split(" ");
  return parts.map((w, i) => (
    <Fragment key={i}>
      <span className="wl-w" style={{ ["--w" as string]: from + i }}>
        {w}
      </span>
      {i < parts.length - 1 ? " " : null}
    </Fragment>
  ));
}
