// A list with nothing in it yet: what it is for, as a quiet icon, and one line.
import type { ReactNode } from "react";
import "./EmptyNote.css";

export default function EmptyNote({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="ui-empty">
      <span className="ui-empty-icon" aria-hidden="true">
        {icon}
      </span>
      <p>{children}</p>
    </div>
  );
}
