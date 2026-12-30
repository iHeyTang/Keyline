import { createContext, useContext, useMemo, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";

interface DeskHeaderContextValue {
  headerSlot: HTMLElement | null;
  sideColumnSlot: HTMLElement | null;
  pinnedSlot: HTMLElement | null;
  contentColumnWidth: number;
}

const DeskHeaderSlotContext = createContext<DeskHeaderContextValue>({
  headerSlot: null,
  sideColumnSlot: null,
  pinnedSlot: null,
  contentColumnWidth: 0,
});

export function useDeskHeaderSlot(): HTMLElement | null {
  return useContext(DeskHeaderSlotContext).headerSlot;
}

export function useDeskSideColumnSlot(): HTMLElement | null {
  return useContext(DeskHeaderSlotContext).sideColumnSlot;
}

export function useDeskContentWidth(): number {
  return useContext(DeskHeaderSlotContext).contentColumnWidth;
}

export function DeskHeaderProvider({
  slot,
  sideColumnSlot = null,
  pinnedSlot = null,
  contentColumnWidth = 0,
  children,
}: {
  slot: HTMLElement | null;
  sideColumnSlot?: HTMLElement | null;
  pinnedSlot?: HTMLElement | null;
  contentColumnWidth?: number;
  children: ReactNode;
}) {
  const value = useMemo<DeskHeaderContextValue>(
    () => ({
      headerSlot: slot,
      sideColumnSlot,
      pinnedSlot,
      contentColumnWidth,
    }),
    [slot, sideColumnSlot, pinnedSlot, contentColumnWidth],
  );
  return (
    <DeskHeaderSlotContext.Provider value={value}>
      {children}
    </DeskHeaderSlotContext.Provider>
  );
}

export interface DeskHeaderProps {
  leading?: ReactNode;
  title?: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  /** Optional portal host replacing the default title + drag spacer inside `.pp-shell-main-head` (e.g. browser tab strip). */
  onMainSlotChange?: (el: HTMLDivElement | null) => void;
  /** Primary column header actions (stay inside the left/main column topbar). */
  actions?: ReactNode;
  /** Whether the right side column is currently open (adjusts right padding for pinned toggle). */
  sideOpen?: boolean;
  /** Whether the right side column is currently covering the workspace in fullscreen mode. */
  sideFullscreen?: boolean;
  /** Fixed at the top-right corner of the workspace column regardless of right sidebar state. */
  pinnedActions?: ReactNode;
  /** Optional ref for observing the main header width above the conversation stream. */
  mainHeadRef?: Ref<HTMLDivElement>;
  /** Marks the main header as compact when the conversation stream is narrowed. */
  compact?: boolean;
}

/**
 * Declares the active view's title and view-specific entry actions inside
 * Keyline's primary column topbar. All non-interactive space across the topbar
 * remains a continuous native macOS window drag region.
 */
export function DeskHeader({
  leading,
  title,
  badge,
  subtitle,
  onMainSlotChange,
  actions,
  sideOpen = false,
  sideFullscreen = false,
  pinnedActions,
  mainHeadRef,
  compact = false,
}: DeskHeaderProps) {
  const { headerSlot, pinnedSlot } = useContext(DeskHeaderSlotContext);
  if (!headerSlot) return null;

  const isSideFullscreen = Boolean(sideOpen && sideFullscreen);
  const pinnedTarget = pinnedSlot ?? headerSlot;

  return (
    <>
      {createPortal(
        <div
          ref={mainHeadRef}
          className="pp-shell-main-head"
          data-side-open={sideOpen || undefined}
          data-side-fullscreen={isSideFullscreen || undefined}
          data-has-pinned={Boolean(pinnedActions) || undefined}
          data-compact={compact || undefined}
          aria-hidden={isSideFullscreen || undefined}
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
        </div>,
        headerSlot,
      )}
      {pinnedActions && createPortal(
        <div className="pp-shell-pinned-actions">
          {pinnedActions}
        </div>,
        pinnedTarget,
      )}
    </>
  );
}
