import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

const DeskHeaderSlotContext = createContext<HTMLElement | null>(null);

export function DeskHeaderProvider({
  slot,
  children,
}: {
  slot: HTMLElement | null;
  children: ReactNode;
}) {
  return (
    <DeskHeaderSlotContext.Provider value={slot}>
      {children}
    </DeskHeaderSlotContext.Provider>
  );
}

export interface DeskHeaderProps {
  leading?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}

/**
 * Declares the active view's title and view-specific entry actions inside
 * Keyline's unified top window header bar. All non-interactive space across
 * the entire top bar remains a continuous native macOS window drag region.
 */
export function DeskHeader({
  leading,
  title,
  badge,
  subtitle,
  actions,
}: DeskHeaderProps) {
  const slot = useContext(DeskHeaderSlotContext);
  if (!slot) return null;

  return createPortal(
    <>
      {leading && <div className="pp-shell-header-leading">{leading}</div>}
      <div className="pp-shell-title-group">
        <div className="pp-shell-title-row">
          <h1 className="pp-shell-title">{title}</h1>
          {badge}
        </div>
        {subtitle && <p className="pp-shell-subtitle">{subtitle}</p>}
      </div>
      <div className="pp-shell-drag-spacer" data-tauri-drag-region aria-hidden="true" />
      {actions && <div className="pp-shell-header-actions">{actions}</div>}
    </>,
    slot,
  );
}
