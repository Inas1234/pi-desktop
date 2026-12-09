import type { ReactNode } from "react";

/** The title, one-line description and optional actions at the top of a settings pane. */
export function PaneHeader({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="settings-heading">
      <div>
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}

/** One setting: label and helper text on the left, its control on the right. */
export function SettingRow({
  label,
  hint,
  labelId,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  labelId?: string;
  children?: ReactNode;
}) {
  return (
    <div className="setting-row">
      <span>
        <strong id={labelId}>{label}</strong>
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </div>
  );
}
