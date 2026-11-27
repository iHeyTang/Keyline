import type { InputHTMLAttributes, ReactNode } from "react";
import { Card, CapsuleSelect, TextField, type CapsuleSelectProps } from "../../packages/ui/index.js";

export { Switch as SettingsSwitch } from "../../packages/ui/index.js";

export function SettingsHeading({ id, title, description, actions }: {
  id?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="settings-heading">
      <div className="settings-heading-copy">
        <h1 id={id}>{title}</h1>
        {description && <p className="settings-heading-description">{description}</p>}
      </div>
      {actions && <div className="settings-heading-actions">{actions}</div>}
    </header>
  );
}

export function SettingsGroup({ title, actions, children, className = "" }: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const surface = <Card className={`settings-group ${className}`}>{children}</Card>;
  if (!title) return surface;
  return (
    <section className="settings-section">
      {actions
        ? <div className="settings-section-heading"><h2>{title}</h2>{actions}</div>
        : <h2>{title}</h2>}
      {surface}
    </section>
  );
}

export function SettingsRow({ label, htmlFor, description, children, className = "" }: {
  label: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`settings-row ${className}`}>
      <div className="settings-row-copy">
        {htmlFor
          ? <label className="settings-row-label" htmlFor={htmlFor}>{label}</label>
          : <span className="settings-row-label">{label}</span>}
        {description && <div className="settings-row-description">{description}</div>}
      </div>
      {children != null && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

export function SettingsInput({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <TextField {...props} className={`settings-control ${className}`} />;
}

export function SettingsSelect({ className = "", ...props }: Omit<CapsuleSelectProps, "variant">) {
  return <CapsuleSelect {...props} variant="compact" className={`settings-select ${className}`} />;
}
