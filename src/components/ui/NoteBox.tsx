// A short note in an outline with its label on the border: advice, or (warn) something the person accepts by going on.
import type { ReactNode } from "react";
import "./NoteBox.css";

export default function NoteBox({ label, warn = false, children }: { label: string; warn?: boolean; children: ReactNode }) {
  return (
    <p className={`ui-note${warn ? " is-warn" : ""}`}>
      <span className="ui-note-tab">{label}</span>
      {children}
    </p>
  );
}
