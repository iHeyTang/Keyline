import { createContext, useContext, type CSSProperties, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";

const DeskHeaderSlotContext = createContext<HTMLElement | null>(null);

export function useDeskHeaderSlot(): HTMLElement | null {
  return useContext(DeskHeaderSlotContext);
}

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
  resizing?: boolean;
  onSlotChange: (el: HTMLDivElement | null) => void;
}

export interface DeskHeaderProps {
  leading?: ReactNode;
  title?: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  /** Optional portal host replacing the default title + drag spacer inside `.pp-shell-main-head` (e.g. browser tab strip). */
  onMainSlotChange?: (el: HTMLDivElement | null) => void;
  /** Group 1: Follows the primary content/conversation stream (pushed left when right sidebar opens). */
  actions?: ReactNode;
  /** Group 3 host: Aligned with the right sidebar; animates smoothly open/closed in sync with the drawer. */
  sidePane?: DeskHeaderSidePane;
  /** Group 2: Fixed at the far right of the topbar regardless of sidebar state. */
  pinnedActions?: ReactNode;
  /** Optional ref for observing the main header width above the conversation stream. */
  mainHeadRef?: Ref<HTMLDivElement>;
  /** Marks the main header as compact when the conversation stream is narrowed. */
  compact?: boolean;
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
  onMainSlotChange,
  actions,
  sidePane,
  pinnedActions,
  mainHeadRef,
  compact = false,
}: DeskHeaderProps) {
  const slot = useContext(DeskHeaderSlotContext);
  if (!slot) return null;

  const sideOpen = Boolean(sidePane?.open);
  const sideFullscreen = Boolean(sideOpen && sidePane?.fullscreen);
  const sideResizing = Boolean(sidePane?.resizing);
  const sideStyle = sidePane?.width
    ? ({ "--pp-header-side-width": `${sidePane.width}px` } as CSSProperties)
    : undefined;

  return createPortal(
    <>
      <div
        ref={mainHeadRef}
        className="pp-shell-main-head"
        data-side-open={sideOpen || undefined}
        data-side-fullscreen={sideFullscreen || undefined}
        data-has-pinned={Boolean(pinnedActions) || undefined}
        data-resizing={sideResizing || undefined}
        data-compact={compact || undefined}
        aria-hidden={sideFullscreen || undefined}
      >
        {leading && <div className="pp-shell-header-leading">{leading}</div>}
        {onMainSlotChange ? (
          <div
            className="pp-shell-main-slot"
            ref={onMainSlotChange}
            data-tauri-drag-region
          />
        ) : (
          <>
            <div className="pp-shell-title-group">
              <div className="pp-shell-title-row">
                <h1 className="pp-shell-title">{title}</h1>
                {badge}
              </div>
              {subtitle && <p className="pp-shell-subtitle">{subtitle}</p>}
            </div>
            <div className="pp-shell-drag-spacer" data-tauri-drag-region aria-hidden="true" />
          </>
        )}
        {actions && <div className="pp-shell-header-actions">{actions}</div>}
      </div>

      {sidePane && (
        <div
          className="pp-shell-side-shell"
          data-open={sideOpen || undefined}
          data-fullscreen={sideFullscreen || undefined}
          data-resizing={sideResizing || undefined}
          data-has-pinned={Boolean(pinnedActions) || undefined}
          style={sideStyle}
          aria-hidden={!sideOpen || undefined}
        >
          <div
            className="pp-shell-side-slot"
            ref={sidePane.onSlotChange}
            data-tauri-drag-region
          />
        </div>
      )}

      {pinnedActions && (
        <div className="pp-shell-pinned-actions">
          {pinnedActions}
        </div>
      )}
    </>,
    slot,
  );
}
