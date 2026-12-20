import type { InputHTMLAttributes, ReactNode } from "react";
import { Card, CapsuleSelect, TextField, Tooltip, type CapsuleSelectProps } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";

export { Switch as SettingsSwitch } from "../../packages/ui/index.js";

export function SettingsInfoTip({
  content,
  label,
  placement = "down",
}: {
  content: string;
  label?: string;
  placement?: "up" | "down";
}) {
  const { tr } = useI18n();
  const resolvedLabel = label ?? tr("查看说明", "View details");
  return (
    <Tooltip
      content={content}
      placement={placement}
      delay="instant"
      className="settings-info-tip"
      renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="settings-info-tip-btn"
          aria-label={resolvedLabel}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <svg
            width="13.5"
            height="13.5"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6.1" />
            <path d="M8 7.3v3.5" />
            <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
          </svg>
        </button>
      )}
    />
  );
}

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

export function SettingsGroup({ title, actions, children, className = "", "data-settings-target": target }: {
  "data-settings-target"?: string;
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const surface = <Card className={`settings-group ${className}`} data-settings-target={title ? undefined : target}>{children}</Card>;
  if (!title) return surface;
  return (
    <section className="settings-section" data-settings-target={target}>
      <div className="settings-section-heading">
        <h2>{title}</h2>
        {actions}
      </div>
      {surface}
    </section>
  );
}

export function SettingsRow({ label, htmlFor, description, tooltip, children, className = "", "data-settings-target": target }: {
  "data-settings-target"?: string;
  label: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  tooltip?: string;
  children?: ReactNode;
  className?: string;
}) {
  const labelNode = htmlFor
    ? <label className="settings-row-label" htmlFor={htmlFor}>{label}</label>
    : <span className="settings-row-label">{label}</span>;
  return (
    <div className={`settings-row ${className}`} data-settings-target={target}>
      <div className="settings-row-copy">
        {tooltip ? (
          <div className="settings-row-label-wrap">
            {labelNode}
            <SettingsInfoTip content={tooltip} />
          </div>
        ) : labelNode}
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
