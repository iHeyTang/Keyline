import { createContext, useContext, type CSSProperties, type ReactNode } from "react";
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

export interface DeskHeaderSidePane {
  open: boolean;
  width: number;
  fullscreen?: boolean;
  onSlotChange: (el: HTMLDivElement | null) => void;
}

export interface DeskHeaderProps {
  leading?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  /** Group 1: Follows the primary content/conversation stream (pushed left when right sidebar opens). */
  actions?: ReactNode;
  /** Group 3 host: Aligned with the right sidebar (only mounted while open). */
  sidePane?: DeskHeaderSidePane;
  /** Group 2: Fixed at the far right of the topbar regardless of sidebar state. */
  pinnedActions?: ReactNode;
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
  sidePane,
  pinnedActions,
}: DeskHeaderProps) {
  const slot = useContext(DeskHeaderSlotContext);
  if (!slot) return null;

  const sideOpen = Boolean(sidePane?.open);
  const sideFullscreen = Boolean(sideOpen && sidePane?.fullscreen);
  const sideStyle = sideOpen && !sideFullscreen && sidePane?.width
    ? ({ "--pp-header-side-width": `${sidePane.width}px` } as CSSProperties)
    : undefined;

  return createPortal(
    <>
      {!sideFullscreen && (
        <div
          className="pp-shell-main-head"
          data-side-open={sideOpen || undefined}
          data-has-pinned={Boolean(pinnedActions) || undefined}
        >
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
        </div>
      )}

      {sideOpen && sidePane ? (
        <div
          className="pp-shell-side-shell"
          data-fullscreen={sideFullscreen || undefined}
          style={sideStyle}
        >
          <div
            className="pp-shell-side-slot"
            ref={sidePane.onSlotChange}
            data-tauri-drag-region
          />
          {pinnedActions && (
            <div className="pp-shell-pinned-actions" data-in-side="true">
              {pinnedActions}
            </div>
          )}
        </div>
      ) : (
        pinnedActions && (
          <div className="pp-shell-pinned-actions">
            {pinnedActions}
          </div>
        )
      )}
    </>,
    slot,
  );
}
