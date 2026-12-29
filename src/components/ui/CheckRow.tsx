// A box to tick with its words beside it. The input keeps the app-wide field style off (App.css makes every input a
// full-width box), so this has to come with whatever screen uses it.
import type { ReactNode } from "react";
import "./CheckRow.css";

export default function CheckRow({
  checked,
  onChange,
  disabled,
  danger = false,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  // Ticking it accepts a risk.
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <label className={`ui-check${danger ? " is-danger" : ""}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}
