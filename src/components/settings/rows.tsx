// What every Settings page is made of: a card, its name above it, and rows that lead somewhere.
import type { ReactNode } from "react";
import { Chevron } from "../ui/glyphs";

export function SettingsGroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      {title && <h2 className="settings-section-title">{title}</h2>}
      <div className="settings-group">{children}</div>
    </section>
  );
}

// What it is and, at the right, the state it is in. `sub` only where the name alone would not say enough.
export function NavRow({
  label,
  sub,
  value,
  alert = false,
  danger = false,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  sub?: string;
  value?: string;
  // The state needs the user.
  alert?: boolean;
  danger?: boolean;
  icon?: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`settings-item${danger ? " settings-item--danger" : ""}`} disabled={disabled} onClick={onClick}>
      <span className="settings-lead">
        {icon}
        <span className="settings-item-text">
          <span>{label}</span>
          {sub && <span className="settings-item-sub">{sub}</span>}
        </span>
      </span>
      <span className="settings-item-end">
        {value && <span className={`settings-item-value${alert ? " is-alert" : ""}`}>{value}</span>}
        <Chevron />
      </span>
    </button>
  );
}
