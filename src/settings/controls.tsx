import type { InputHTMLAttributes, ReactNode } from "react";
import { Card, CapsuleSelect, TextField, type CapsuleSelectProps } from "../../packages/ui/index.js";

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

export function SettingsGroup({ title, children, className = "" }: {
  title?: string;
  children: ReactNode;
  className?: string;
}) {
  const surface = <Card className={`settings-group ${className}`}>{children}</Card>;
  if (!title) return surface;
  return (
    <section className="settings-section">
      <h2>{title}</h2>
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

export function SettingsSwitch({ className = "", ...props }:
  Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">
) {
  return <input {...props} className={`settings-switch ${className}`} type="checkbox" role="switch" />;
}
