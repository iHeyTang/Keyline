import { usePublishSidebarSource, type WorkbenchSource } from "./workbench-context";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useDeskSideColumnSlot } from "./DeskHeader";
import { Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/tooltip.css";
import { useI18n } from "../shared/i18n";
import {
  CONVERSATION_STREAM_MIN_WIDTH,
  evaluateSidebarDragCollapse,
} from "./pane-layout";
import {
  BLANK_SIDEBAR_EXTENSION_ID,
  getActiveSidebarTab,
  isBlankSidebarTab,
  type SidebarTabGroupState,
  type SidebarTabInstance,
} from "./conversation-sidebar-tabs";
import { SidebarBlankTabLauncher, inferExtensionIcon } from "./SidebarBlankTabLauncher";

export type SidebarExtensionIconKind =
  | "sidechat"
  | "overview"
  | "files"
  | "wiki"
  | "tasks"
  | "partners"
  | "memory"
  | "browser"
  | "tools"
  | "terminal"
  | "plugin"
  | "resource"
  | "blank";

export interface SidebarLauncherRecommendation {
  id: string;
  title: string;
  subtitle: string;
  icon: SidebarExtensionIconKind | "doc" | "file" | "globe";
  tone?: "warn" | "accent" | "default";
  keywords?: string;
  onSelect: () => void;
}

export interface ConversationSidebarExtensionContext {
  open: boolean;
  active: boolean;
  fullscreen: boolean;
  isSplitView: boolean;
  usesExternalHeader: boolean;
  tab?: SidebarTabInstance;
}

export interface ConversationSidebarExtension {
  /** Undefined uses the visible panel, null opts out (e.g. an empty browser). */
  workbenchSource?: WorkbenchSource | null;
  id: string;
  label: string;
  /** Icon used in dynamic tab pills and the blank New Tab launcher. */
  icon?: SidebarExtensionIconKind;
  /** Optional keyboard shortcut badge (e.g. "⌘J") shown in the launcher tile. */
  shortcutHint?: string;
  /** Group inside the blank New Tab launcher ("primary" shown in Open grid; "plugin" tucked under extra plugins). */
  launcherGroup?: "primary" | "plugin";
  /** Keep the tab pane mounted (hidden) while open in the background tab strip. */
  keepAlive?: boolean;
  badge?: number;
  statusDot?: {
    tone: "warn" | "ready" | "busy";
    label: string;
  };
  onReselect?: () => void;
  onEscape?: () => boolean;
  resolveTabLabel?: (tab: SidebarTabInstance) => string;
  /** Leading icon slot renderer for a tab instance (e.g. webpage favicon, file-type icon, task status, partner avatar, tool/plugin icon). Returning null/undefined falls back to `SidebarExtensionGlyph`. */
  renderTabIcon?: (tab: SidebarTabInstance) => ReactNode;
  resolveTabStatusDot?: (tab: SidebarTabInstance) => ConversationSidebarExtension["statusDot"];
  resolveTabWorkbenchSource?: (tab: SidebarTabInstance, ctx: ConversationSidebarExtensionContext) => WorkbenchSource | null | undefined;
  onTabReselect?: (tab: SidebarTabInstance) => void;
  onTabEscape?: (tab: SidebarTabInstance) => boolean;
  renderHeaderActions?: (ctx: ConversationSidebarExtensionContext) => ReactNode;
  renderContent: (ctx: ConversationSidebarExtensionContext) => ReactNode;
}

export interface ConversationSidebarProps {
  onWorkbenchSourceChange?: (source: WorkbenchSource | null) => void;
  contextLabel: string;
  extensions: readonly ConversationSidebarExtension[];
  activeExtensionId?: string;
  onActiveExtensionChange?: (id: string) => void;
  /** When supplied, renders Codex/Antigravity-style closable instance tabs with a blank New Tab launcher and inline '+' button. */
  tabGroup?: SidebarTabGroupState;
  onSelectTab?: (tabId: string) => void;
  onNewTab?: () => void;
  onCloseTab?: (tabId: string) => void;
  onOpenExtensionInTab?: (extensionId: string) => void;
  onOpenUrlInTab?: (url: string) => void;
  launcherRecommendations?: readonly SidebarLauncherRecommendation[];
  launcherFocusNonce?: number;
  /** Renders a dedicated 42px window-aligned topbar inside the right column (default true). Set false only for compact embedded inline headers. */
  topbarHeader?: boolean;
  /** Whether the sidebar drawer is currently open (kept mounted while false for smooth collapse animation). */
  open?: boolean;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  onWidthChange?: (nextWidth: number) => void;
  onResizingChange?: (resizing: boolean) => void;
  onResetWidth?: () => void;
  /** Called when the user drags the sidebar narrow enough past minWidth to collapse it. */
  onCollapse?: () => void;
  /** Optional raw drag width (px) below which releasing collapses the sidebar. */
  collapseThreshold?: number;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

export function SidebarExtensionGlyph({
  kind,
  size = 13.5,
}: {
  kind: SidebarExtensionIconKind;
  size?: number;
}) {
  switch (kind) {
    case "blank":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.6" y="2.6" width="4.4" height="4.4" rx="1.1" />
          <rect x="9" y="2.6" width="4.4" height="4.4" rx="1.1" />
          <rect x="2.6" y="9" width="4.4" height="4.4" rx="1.1" />
          <rect x="9" y="9" width="4.4" height="4.4" rx="1.1" />
        </svg>
      );
    case "sidechat":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.4a5.4 5.4 0 0 0-4.7 8.05L2.4 13.6l3.2-.85A5.4 5.4 0 1 0 8 2.4Z" />
          <path d="M8 5.6v4.4M5.8 7.8h4.4" />
        </svg>
      );
    case "overview":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.4" y="2.4" width="11.2" height="11.2" rx="2.2" />
          <path d="M5.2 5.8h5.6M5.2 8.2h5.6M5.2 10.6h3.4" />
        </svg>
      );
    case "files":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
        </svg>
      );
    case "wiki":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 3.2h3.8A2.2 2.2 0 0 1 9 5.4v7.8a1.7 1.7 0 0 0-1.7-1.7H3V3.2Z" />
          <path d="M13 3.2H9.2A2.2 2.2 0 0 0 7 5.4v7.8a1.7 1.7 0 0 1 1.7-1.7H13V3.2Z" />
        </svg>
      );
    case "tasks":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
          <path d="M5.5 8.1 7.2 9.8 10.7 6.2" />
        </svg>
      );
    case "partners":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.8 4.4A1.9 1.9 0 0 1 4.7 2.5h6.6a1.9 1.9 0 0 1 1.9 1.9v5a1.9 1.9 0 0 1-1.9 1.9H6.7l-2.6 2.1v-2.1h-.1a1.2 1.2 0 0 1-1.2-1.2V4.4Z" />
        </svg>
      );
    case "memory":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
          <path d="M12.6 11.2v2.4M11.4 12.4h2.4" />
        </svg>
      );
    case "browser":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8h10.8M8 2.4c1.5 1.55 2.3 3.5 2.3 5.6S9.5 12.05 8 13.6C6.5 12.05 5.7 10.1 5.7 8S6.5 3.95 8 2.4Z" />
        </svg>
      );
    case "tools":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.4" y="2.4" width="4.6" height="4.6" rx="1.1" />
          <rect x="9" y="2.4" width="4.6" height="4.6" rx="1.1" />
          <rect x="2.4" y="9" width="4.6" height="4.6" rx="1.1" />
          <path d="M11.3 9.2v4.2M9.2 11.3h4.2" />
        </svg>
      );
    case "terminal":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="2.8" width="12" height="10.4" rx="2" />
          <path d="m4.8 6.3 2.1 1.7-2.1 1.7M8.3 9.7h2.9" />
        </svg>
      );
    case "resource":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="m8 2.4 5.4 3-5.4 3-5.4-3 5.4-3Z" />
          <path d="m2.6 8.2 5.4 3 5.4-3M2.6 10.8 8 13.8l5.4-3" />
        </svg>
      );
    case "plugin":
    default:
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6.4 3.4a1.4 1.4 0 1 1 2.8 0v.8h2.2a1.2 1.2 0 0 1 1.2 1.2v2.1h-.8a1.4 1.4 0 1 0 0 2.8h.8v2.1a1.2 1.2 0 0 1-1.2 1.2H4.6a1.2 1.2 0 0 1-1.2-1.2V5.4a1.2 1.2 0 0 1 1.2-1.2h1.8v-.8Z" />
        </svg>
      );
  }
}

export function SidebarRefreshGlyph({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={spinning ? "pp-ws-spin" : undefined}
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.45-3.6L13.2 5.8" />
      <path d="M13.2 2.8v3h-3" />
    </svg>
  );
}

export function SidebarFinderGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

export function SidebarChevronRightGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.2 3.7 10.5 8l-4.3 4.3" />
    </svg>
  );
}

export function SidebarArrowLeftGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12.5 8H3.8M7.5 4.2 3.7 8l3.8 3.8" />
    </svg>
  );
}

export function SidebarSettingsGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
    </svg>
  );
}

export function SidebarOpenFullGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 12 12 4M4.8 4H12v7.2" />
    </svg>
  );
}

export function SidebarInlineBackButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip content={label} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-ws-preview-back"
        aria-label={label}
        onClick={onClick}
      >
        <SidebarArrowLeftGlyph />
      </button>
    )} />
  );
}

function ExpandFullscreenGlyph({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg
      aria-hidden="true"
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.4 2.8v3.6H2.8M9.6 13.2V9.6h3.6M2.8 2.8l3.6 3.6M13.2 13.2l-3.6-3.6" />
    </svg>
  ) : (
    <svg
      aria-hidden="true"
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.6 2.8h3.6v3.6M6.4 13.2H2.8V9.6M13.2 2.8l-4 4M2.8 13.2l4-4" />
    </svg>
  );
}

export interface ConversationSidebarToggleProps {
  open: boolean;
  onToggle: () => void;
  ariaLabelOpen?: string;
  ariaLabelClose?: string;
  attentionDot?: boolean;
}

export function ConversationSidebarToggle({
  open,
  onToggle,
  ariaLabelOpen,
  ariaLabelClose,
  attentionDot = false,
}: ConversationSidebarToggleProps) {
  const { tr } = useI18n();
  const resolvedOpenLabel = ariaLabelOpen ?? tr("展开侧栏", "Expand sidebar");
  const resolvedCloseLabel = ariaLabelClose ?? tr("收起侧栏", "Collapse sidebar");
  return (
    <Tooltip content={open ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar")} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-topbar-icon-btn"
        data-active={open || undefined}
        aria-pressed={open}
        aria-label={open ? resolvedCloseLabel : resolvedOpenLabel}
        onClick={onToggle}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {open && (
            <path
              d="M10.25 3.4h1.3c1.05 0 1.55.45 1.55 1.55v6.1c0 1.1-.5 1.55-1.55 1.55h-1.3V3.4Z"
              fill="currentColor"
              fillOpacity="0.16"
              stroke="none"
            />
          )}
          <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.2" />
          <path d="M10.25 2.75v10.5" />
        </svg>
        {attentionDot && !open && (
          <span className="pp-topbar-btn-dot" aria-hidden="true" />
        )}
      </button>
    )} />
  );
}

export interface ConversationSidebarDrawerProps {
  open: boolean;
  fullscreen?: boolean;
  resizing?: boolean;
  width?: number;
  hasPinnedToggle?: boolean;
  children: ReactNode;
}

export function ConversationSidebarDrawer({
  open,
  fullscreen = false,
  resizing = false,
  width,
  hasPinnedToggle = true,
  children,
}: ConversationSidebarDrawerProps) {
  const sideColumnSlot = useDeskSideColumnSlot();
  const drawerStyle = width
    ? ({ "--pp-ws-sidebar-width": `${width}px` } as CSSProperties)
    : undefined;
  const drawerNode = (
    <div
      className="pp-ws-drawer"
      data-open={open || undefined}
      data-fullscreen={(open && fullscreen) || undefined}
      data-resizing={resizing || undefined}
      data-has-pinned={hasPinnedToggle || undefined}
      style={drawerStyle}
      aria-hidden={!open || undefined}
    >
      {children}
    </div>
  );
  return sideColumnSlot ? createPortal(drawerNode, sideColumnSlot) : drawerNode;
}

export interface UseConversationSidebarOptions {
  widthStorageKey: string;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  defaultExtensionId: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  activeExtensionId?: string;
  onActiveExtensionChange?: (extensionId: string) => void;
}

export function useConversationSidebar({
  widthStorageKey,
  defaultWidth = 360,
  minWidth = 280,
  maxWidth = Number.POSITIVE_INFINITY,
  defaultExtensionId,
  open: controlledOpen,
  onOpenChange,
  activeExtensionId: controlledExtensionId,
  onActiveExtensionChange,
}: UseConversationSidebarOptions) {
  const [open, setOpenState] = useState(false);
  const [activeExtensionId, setActiveExtensionIdState] = useState(defaultExtensionId);
  const [fullscreen, setFullscreen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [width, setWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(widthStorageKey));
      if (Number.isFinite(saved) && saved >= minWidth && (!Number.isFinite(maxWidth) || saved <= maxWidth)) {
        return Math.round(saved);
      }
    } catch { /* ignore */ }
    return defaultWidth;
  });

  const resolvedOpen = controlledOpen ?? open;
  const resolvedExtensionId = controlledExtensionId ?? activeExtensionId;

  const setOpen = useCallback((nextOpen: boolean) => {
    if (onOpenChange) onOpenChange(nextOpen);
    else setOpenState(nextOpen);
    if (!nextOpen) setFullscreen(false);
  }, [onOpenChange]);

  const setActiveExtensionId = useCallback((nextId: string) => {
    if (onActiveExtensionChange) onActiveExtensionChange(nextId);
    else setActiveExtensionIdState(nextId);
  }, [onActiveExtensionChange]);

  const openExtension = useCallback((extensionId: string) => {
    setActiveExtensionId(extensionId);
    setOpen(true);
  }, [setActiveExtensionId, setOpen]);

  const persistWidth = useCallback((nextWidth: number, ceiling = maxWidth) => {
    const upper = typeof ceiling === "number" && Number.isFinite(ceiling)
      ? Math.max(minWidth, ceiling)
      : Number.POSITIVE_INFINITY;
    const clamped = Math.round(Math.max(minWidth, Math.min(upper, nextWidth)));
    setWidth(clamped);
    try {
      localStorage.setItem(widthStorageKey, String(clamped));
    } catch { /* ignore */ }
  }, [maxWidth, minWidth, widthStorageKey]);

  const resetWidth = useCallback((ceiling = maxWidth) => {
    persistWidth(defaultWidth, ceiling);
  }, [defaultWidth, maxWidth, persistWidth]);

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => !prev);
  }, []);

  return {
    open: resolvedOpen,
    setOpen,
    activeExtensionId: resolvedExtensionId,
    setActiveExtensionId,
    openExtension,
    fullscreen,
    setFullscreen,
    toggleFullscreen,
    resizing,
    setResizing,
    width,
    persistWidth,
    resetWidth,
  };
}

const isMacPlatform = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");

export type SidebarTabShortcutAction =
  | "new-tab"
  | "focus-launcher"
  | "close-tab"
  | "collapse-sidebar"
  | null;

export function resolveSidebarTabShortcutAction(options: {
  key: "t" | "w";
  insideSidebar: boolean;
  fullscreen: boolean;
  isEditableTarget: boolean;
  isLauncherInput: boolean;
  isSoleBlankTab: boolean;
  hasActiveTab: boolean;
  canNewTab: boolean;
  canCloseTab: boolean;
  canCollapse: boolean;
}): SidebarTabShortcutAction {
  if (!options.insideSidebar && !options.fullscreen) return null;
  if (options.isEditableTarget && !options.isLauncherInput) return null;
  if (options.key === "t") {
    if (options.isSoleBlankTab) return "focus-launcher";
    return options.canNewTab ? "new-tab" : null;
  }
  if (!options.hasActiveTab) return null;
  if (options.isSoleBlankTab && options.canCollapse) return "collapse-sidebar";
  return options.canCloseTab ? "close-tab" : null;
}

export const ConversationSidebar = memo(function ConversationSidebar({
  onWorkbenchSourceChange,
  contextLabel,
  extensions,
  activeExtensionId: controlledExtensionId,
  onActiveExtensionChange,
  tabGroup,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onOpenExtensionInTab,
  onOpenUrlInTab,
  launcherRecommendations,
  launcherFocusNonce = 0,
  topbarHeader = true,
  open = true,
  width,
  minWidth = 280,
  maxWidth,
  onWidthChange,
  onResizingChange,
  onResetWidth,
  onCollapse,
  collapseThreshold,
  fullscreen = false,
  onToggleFullscreen,
}: ConversationSidebarProps) {
  const { tr } = useI18n();
  const [uncontrolledExtId, setUncontrolledExtId] = useState<string>(extensions[0]?.id ?? "");
  const [internalFocusNonce, setInternalFocusNonce] = useState(0);
  const tabbedMode = Boolean(tabGroup);

  const extensionsById = useMemo(
    () => new Map(extensions.map((ext) => [ext.id, ext])),
    [extensions],
  );

  const activeTab = useMemo(
    () => (tabGroup ? getActiveSidebarTab(tabGroup) : null),
    [tabGroup],
  );

  const requestedId = tabbedMode
    ? (activeTab?.extensionId ?? BLANK_SIDEBAR_EXTENSION_ID)
    : (controlledExtensionId ?? uncontrolledExtId);

  const activeExtension = useMemo(() => {
    if (tabbedMode) {
      if (!activeTab || isBlankSidebarTab(activeTab)) return null;
      return extensionsById.get(activeTab.extensionId) ?? null;
    }
    return extensionsById.get(requestedId) ?? extensions[0] ?? null;
  }, [tabbedMode, activeTab, extensionsById, requestedId, extensions]);

  const resolvedActiveId = tabbedMode
    ? (activeTab?.id ?? "")
    : (activeExtension?.id ?? "");
  const activeTabRef = useRef<HTMLDivElement | HTMLButtonElement | null>(null);

  // The action area can grow after a tool opens, narrowing the tabs even if
  // the selected tab and sidebar width are unchanged. Only scroll this row.
  useLayoutEffect(() => {
    const tab = activeTabRef.current;
    const row = tab?.parentElement;
    if (!open || !tab || !row) return;
    const revealTab = () => {
      const bounds = row.getBoundingClientRect();
      const selected = tab.getBoundingClientRect();
      if (!bounds.width) return;
      if (selected.left < bounds.left) row.scrollLeft -= Math.ceil(bounds.left - selected.left);
      else if (selected.right > bounds.right) row.scrollLeft += Math.ceil(selected.right - bounds.right);
    };
    revealTab();
    const observer = new ResizeObserver(revealTab);
    observer.observe(row);
    return () => observer.disconnect();
  }, [open, resolvedActiveId, topbarHeader, tabGroup?.tabs.length]);

  const selectExtension = useCallback((nextId: string) => {
    if (onActiveExtensionChange) onActiveExtensionChange(nextId);
    else setUncontrolledExtId(nextId);
  }, [onActiveExtensionChange]);

  const asideRef = useRef<HTMLElement>(null);
  const isSplitView = Boolean(fullscreen);
  const canResize = Boolean(onWidthChange && !fullscreen);
  const usesExternalHeader = topbarHeader !== false;

  const activeExtensionCtx = useMemo<ConversationSidebarExtensionContext>(() => ({
    open,
    active: true,
    fullscreen,
    isSplitView,
    usesExternalHeader,
    ...(activeTab ? { tab: activeTab } : {}),
  }), [open, fullscreen, isSplitView, usesExternalHeader, activeTab]);

  const publishedSource = useMemo<WorkbenchSource | null>(() => {
    if (!open || !activeExtension) return null;
    if (tabbedMode && activeTab && activeExtension.resolveTabWorkbenchSource) {
      const custom = activeExtension.resolveTabWorkbenchSource(activeTab, activeExtensionCtx);
      if (custom !== undefined) return custom;
    }
    if (activeExtension.workbenchSource === undefined) {
      const label = tabbedMode && activeTab
        ? (activeExtension.resolveTabLabel?.(activeTab) ?? activeTab.title ?? activeExtension.label)
        : activeExtension.label;
      return {
        key: tabbedMode && activeTab ? activeTab.id : activeExtension.id,
        label,
        kind: activeExtension.id.split(":")[0],
      };
    }
    return activeExtension.workbenchSource;
  }, [open, activeExtension, tabbedMode, activeTab, activeExtensionCtx]);

  usePublishSidebarSource(asideRef, publishedSource, onWorkbenchSourceChange);

  const dragStateRef = useRef<{
    pointerId: number;
    oldCursor: string;
    oldUserSelect: string;
    startX: number;
    startWidth: number;
    currentWidth: number;
    collapsePending: boolean;
    drawerEl: HTMLElement | null;
    rafId: number;
  } | null>(null);
  const [draggingResize, setDraggingResize] = useState(false);
  const [collapsePending, setCollapsePending] = useState(false);

  const isSoleBlankTab = Boolean(
    tabbedMode && tabGroup && tabGroup.tabs.length === 1 && isBlankSidebarTab(tabGroup.tabs[0]),
  );

  // Hand off focus to the blank launcher search input when closing tabs collapses the strip
  // back to the sole blank state so keyboard focus never drops to document.body.
  const prevSoleBlankRef = useRef(isSoleBlankTab);
  useEffect(() => {
    const wasSoleBlank = prevSoleBlankRef.current;
    prevSoleBlankRef.current = isSoleBlankTab;
    if (open && !wasSoleBlank && isSoleBlankTab) {
      setInternalFocusNonce((n) => n + 1);
    }
  }, [open, isSoleBlankTab]);

  const triggerNewTab = useCallback(() => {
    if (isSoleBlankTab) {
      setInternalFocusNonce((n) => n + 1);
      return;
    }
    if (!onNewTab) return;
    onNewTab();
    setInternalFocusNonce((n) => n + 1);
  }, [isSoleBlankTab, onNewTab]);

  // Escape & tabbed shortcuts (⌘T new tab, ⌘W close active tab when sidebar is focused outside browser/inputs)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        if (asideRef.current?.querySelector('[data-ws-popover="open"]')) return;
        if (
          document.fullscreenElement
          || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement
        ) {
          return;
        }
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (fullscreen && onToggleFullscreen) {
          e.preventDefault();
          e.stopPropagation();
          onToggleFullscreen();
          return;
        }
        const handled = tabbedMode && activeTab && activeExtension?.onTabEscape
          ? activeExtension.onTabEscape(activeTab)
          : activeExtension?.onEscape?.();
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      if (!tabbedMode) return;
      const mod = isMacPlatform ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!mod || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== "t" && key !== "w") return;

      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.closest(".eb-shell") || activeEl?.tagName === "IFRAME") return;
      const targetEl = (e.target as HTMLElement | null) ?? activeEl;
      const insideSidebar = Boolean(
        (activeEl && asideRef.current?.contains(activeEl))
        || (targetEl && asideRef.current?.contains(targetEl)),
      );
      const isEditableEl = (el: HTMLElement | null): boolean => Boolean(
        el && (
          el.tagName === "INPUT"
          || el.tagName === "TEXTAREA"
          || el.tagName === "SELECT"
          || el.isContentEditable
          || el.closest("[contenteditable='true'], [contenteditable='']")
        ),
      );
      const isLauncherInput = Boolean(
        insideSidebar && (activeEl?.classList.contains("pp-ws-launcher-input") || targetEl?.classList.contains("pp-ws-launcher-input")),
      );
      const action = resolveSidebarTabShortcutAction({
        key,
        insideSidebar,
        fullscreen,
        isEditableTarget: isEditableEl(targetEl) || isEditableEl(activeEl),
        isLauncherInput,
        isSoleBlankTab,
        hasActiveTab: Boolean(activeTab),
        canNewTab: Boolean(onNewTab),
        canCloseTab: Boolean(onCloseTab),
        canCollapse: Boolean(onCollapse),
      });
      if (!action) return;
      e.preventDefault();
      if (action === "focus-launcher") {
        setInternalFocusNonce((n) => n + 1);
      } else if (action === "new-tab") {
        triggerNewTab();
      } else if (action === "collapse-sidebar") {
        onCollapse?.();
      } else if (action === "close-tab" && activeTab) {
        onCloseTab?.(activeTab.id);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    open,
    fullscreen,
    onToggleFullscreen,
    activeExtension,
    tabbedMode,
    activeTab,
    isSoleBlankTab,
    onCollapse,
    onNewTab,
    onCloseTab,
    triggerNewTab,
  ]);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!onWidthChange || fullscreen || e.button !== 0 || dragStateRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const currentWidth = Math.round(asideRef.current?.getBoundingClientRect().width ?? width ?? 360);
    const drawerEl = asideRef.current?.closest<HTMLElement>(".pp-ws-drawer") ?? null;
    dragStateRef.current = {
      pointerId: e.pointerId,
      oldCursor: document.body.style.cursor,
      oldUserSelect: document.body.style.userSelect,
      startX: e.clientX,
      startWidth: currentWidth,
      currentWidth,
      collapsePending: false,
      drawerEl,
      rafId: 0,
    };
    setCollapsePending(false);
    setDraggingResize(true);
    onResizingChange?.(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onWidthChange, onResizingChange, fullscreen, width]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !onWidthChange) return;
    const delta = drag.startX - e.clientX;
    const rawWidth = drag.startWidth + delta;
    const fallbackMax = Math.max(minWidth, Math.round(window.innerWidth - CONVERSATION_STREAM_MIN_WIDTH));
    const ceiling = typeof maxWidth === "number" && Number.isFinite(maxWidth)
      ? Math.max(minWidth, Math.round(maxWidth))
      : fallbackMax;
    const next = Math.round(Math.max(minWidth, Math.min(ceiling, rawWidth)));
    if (onCollapse) {
      const nextPending = evaluateSidebarDragCollapse({
        rawWidth,
        minWidth,
        currentlyPending: drag.collapsePending,
        collapseThreshold,
      });
      if (nextPending !== drag.collapsePending) {
        drag.collapsePending = nextPending;
        setCollapsePending(nextPending);
      }
    }
    if (next === drag.currentWidth) return;
    drag.currentWidth = next;
    if (drag.drawerEl) {
      if (drag.rafId === 0) {
        drag.rafId = requestAnimationFrame(() => {
          const active = dragStateRef.current;
          if (!active) return;
          active.rafId = 0;
          active.drawerEl?.style.setProperty("--pp-ws-sidebar-width", `${active.currentWidth}px`);
        });
      }
    } else {
      onWidthChange(next);
    }
  }, [collapseThreshold, maxWidth, minWidth, onCollapse, onWidthChange]);

  const finishResizeDrag = useCallback((e?: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || (e && drag.pointerId !== e.pointerId)) return;
    const isCommit = e?.type === "pointerup";
    if (isCommit) handleResizePointerMove(e);
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    const shouldCollapse = Boolean(isCommit && drag.collapsePending && onCollapse);
    dragStateRef.current = null;
    document.body.style.cursor = drag.oldCursor;
    document.body.style.userSelect = drag.oldUserSelect;
    drag.drawerEl?.style.setProperty(
      "--pp-ws-sidebar-width",
      `${shouldCollapse ? drag.startWidth : drag.currentWidth}px`,
    );
    setCollapsePending(false);
    setDraggingResize(false);
    onResizingChange?.(false);
    if (shouldCollapse) {
      onCollapse?.();
    } else if (!drag.collapsePending) {
      onWidthChange?.(drag.currentWidth);
    }
    if (e?.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [handleResizePointerMove, onCollapse, onResizingChange, onWidthChange]);

  // Width limits and callbacks may change mid-drag. Only finish on a real
  // interruption, never because a parent supplied an updated callback.
  const finishRef = useRef(finishResizeDrag);
  finishRef.current = finishResizeDrag;
  useEffect(() => {
    if (!open || !canResize) return;
    const stop = () => finishRef.current();
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      stop();
    };
  }, [open, canResize]);

  const openExtensionIdSet = useMemo(() => {
    if (!tabGroup) return undefined;
    const set = new Set<string>();
    for (const tab of tabGroup.tabs) {
      if (!isBlankSidebarTab(tab)) set.add(tab.extensionId);
    }
    return set;
  }, [tabGroup]);

  const handleTabAuxClick = useCallback((e: ReactMouseEvent, tabId: string, canClose: boolean) => {
    if (e.button === 1 && canClose && onCloseTab) {
      e.preventDefault();
      onCloseTab(tabId);
    }
  }, [onCloseTab]);

  const newTabTooltip = isMacPlatform
    ? tr("新标签页 ⌘T", "New Tab ⌘T")
    : tr("新标签页 Ctrl+T", "New Tab Ctrl+T");

  const barControls = (
    <>
      {tabbedMode && tabGroup ? (
        isSoleBlankTab ? (
          !usesExternalHeader ? <span aria-hidden="true" /> : null
        ) : (
        <div className="pp-ws-tabs-group">
          <div
            className="pp-ws-tabs"
            data-mode="tabbed"
            role="tablist"
            aria-label={tr("侧栏标签页", "Sidebar tabs")}
          >
            {tabGroup.tabs.map((tab) => {
              const isSelected = tab.id === resolvedActiveId;
              const blank = isBlankSidebarTab(tab);
              const ext = blank ? null : extensionsById.get(tab.extensionId) ?? null;
              const label = blank
                ? tr("新标签页", "New Tab")
                : (ext?.resolveTabLabel?.(tab) ?? tab.title ?? ext?.label ?? tab.extensionId);
              const iconKind: SidebarExtensionIconKind = blank
                ? "blank"
                : ext
                  ? inferExtensionIcon(ext)
                  : "plugin";
              const customTabIcon = !blank ? ext?.renderTabIcon?.(tab) : null;
              const hasCustomTabIcon = customTabIcon !== null && customTabIcon !== undefined && customTabIcon !== false;
              const canClose = Boolean(onCloseTab);
              const tabStatusDot = !blank
                ? (ext?.resolveTabStatusDot ? ext.resolveTabStatusDot(tab) : ext?.statusDot)
                : undefined;

              return (
                <div
                  key={tab.id}
                  ref={isSelected ? (el) => { activeTabRef.current = el; } : undefined}
                  className="pp-ws-tab-pill"
                  data-active={isSelected || undefined}
                  data-blank={blank || undefined}
                  onAuxClick={(e) => handleTabAuxClick(e, tab.id, canClose)}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="pp-ws-tab-pill-main"
                    title={label}
                    onClick={() => {
                      if (isSelected && ext) {
                        if (ext.onTabReselect) ext.onTabReselect(tab);
                        else ext.onReselect?.();
                      }
                      onSelectTab?.(tab.id);
                    }}
                  >
                    <span
                      className="pp-ws-tab-pill-icon"
                      data-slot-custom={hasCustomTabIcon ? "true" : undefined}
                      aria-hidden="true"
                    >
                      {hasCustomTabIcon ? customTabIcon : <SidebarExtensionGlyph kind={iconKind} size={13} />}
                    </span>
                    <span className="pp-ws-tab-pill-label">{label}</span>
                    {!blank && label === ext?.label && typeof ext?.badge === "number" && ext.badge > 0 && (
                      <span className="pp-ws-tab-num">{ext.badge}</span>
                    )}
                    {!blank && tabStatusDot && (
                      <span
                        className="pp-dot"
                        data-state={tabStatusDot.tone}
                        aria-label={tabStatusDot.label}
                      />
                    )}
                  </button>
                  {canClose && (
                    <button
                      type="button"
                      className="pp-ws-tab-close"
                      aria-label={tr("关闭标签页 {label}", "Close tab {label}", { label })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab?.(tab.id);
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                        <path d="M3 3 9 9M9 3 3 9" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {onNewTab && (
            <Tooltip content={newTabTooltip} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-ws-tab-add"
                aria-label={tr("新标签页", "New Tab")}
                onClick={triggerNewTab}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
              </button>
            )} />
          )}
        </div>
        )
      ) : (
        <div className="pp-ws-tabs" role="tablist" aria-label={tr("侧栏扩展", "Sidebar extensions")}>
          {extensions.map((ext) => {
            const isSelected = ext.id === resolvedActiveId;
            return (
              <button
                key={ext.id}
                ref={isSelected ? (el) => { activeTabRef.current = el; } : undefined}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className="pp-ws-tab"
                onClick={() => {
                  if (isSelected) {
                    ext.onReselect?.();
                  }
                  selectExtension(ext.id);
                }}
              >
                <span>{ext.label}</span>
                {typeof ext.badge === "number" && ext.badge > 0 && (
                  <span className="pp-ws-tab-num">{ext.badge}</span>
                )}
                {ext.statusDot && (
                  <span
                    className="pp-dot"
                    data-state={ext.statusDot.tone}
                    aria-label={ext.statusDot.label}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {usesExternalHeader && (
        <div className="pp-shell-drag-spacer" data-tauri-drag-region aria-hidden="true" />
      )}

      <div className="pp-ws-bar-actions">
        {activeExtension?.renderHeaderActions?.(activeExtensionCtx)}
        {onToggleFullscreen && (
          <Tooltip content={fullscreen ? tr("退出全屏 (Esc)", "Exit fullscreen (Esc)") : tr("全屏展开", "Expand fullscreen")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              data-ws-fullscreen-btn="true"
              data-active={fullscreen || undefined}
              aria-pressed={fullscreen}
              aria-label={fullscreen ? tr("退出全屏", "Exit fullscreen") : tr("全屏展开", "Expand fullscreen")}
              onClick={onToggleFullscreen}
            >
              <ExpandFullscreenGlyph expanded={fullscreen} />
            </button>
          )} />
        )}
      </div>
    </>
  );

  const renderBody = () => {
    if (!tabbedMode || !tabGroup) {
      return activeExtension?.renderContent(activeExtensionCtx) ?? null;
    }

    return (
      <div className="pp-ws-tab-stage">
        {tabGroup.tabs.map((tab) => {
          const isActive = tab.id === resolvedActiveId;
          if (isBlankSidebarTab(tab)) {
            if (!isActive || !open) return null;
            return (
              <div key={tab.id} className="pp-ws-tab-pane">
                <SidebarBlankTabLauncher
                  extensions={extensions}
                  recommendations={launcherRecommendations}
                  activeTabIds={openExtensionIdSet}
                  autoFocusNonce={launcherFocusNonce + internalFocusNonce}
                  onSelectExtension={(extensionId) => onOpenExtensionInTab?.(extensionId)}
                  onOpenUrl={onOpenUrlInTab}
                />
              </div>
            );
          }

          const ext = extensionsById.get(tab.extensionId);
          if (!ext) {
            if (!isActive || !open) return null;
            return (
              <div key={tab.id} className="pp-ws-tab-pane">
                <SidebarBlankTabLauncher
                  extensions={extensions}
                  recommendations={launcherRecommendations}
                  activeTabIds={openExtensionIdSet}
                  autoFocusNonce={launcherFocusNonce + internalFocusNonce}
                  onSelectExtension={(extensionId) => onOpenExtensionInTab?.(extensionId)}
                  onOpenUrl={onOpenUrlInTab}
                />
              </div>
            );
          }

          const shouldMount = isActive || Boolean(ext.keepAlive);
          if (!shouldMount) return null;

          const tabCtx: ConversationSidebarExtensionContext = {
            open,
            active: isActive,
            fullscreen,
            isSplitView,
            usesExternalHeader,
            tab,
          };

          return (
            <div
              key={tab.id}
              className="pp-ws-tab-pane"
              hidden={!isActive}
              aria-hidden={!isActive || undefined}
            >
              {ext.renderContent(tabCtx)}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <aside
      ref={asideRef}
      className="pp-ws-sidebar"
      data-fullscreen={fullscreen || undefined}
      data-split={isSplitView || undefined}
      data-tabbed={tabbedMode || undefined}
      data-collapse-pending={collapsePending || undefined}
      aria-label={tr("{contextLabel} 侧栏", "{contextLabel} sidebar", { contextLabel })}
    >
      {canResize && (
        <div
          className="pp-ws-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={tr("拖拽调节侧栏宽度", "Drag to resize sidebar width")}
          title={onCollapse
            ? tr("拖拽调节宽度，继续向右拖可收起，双击恢复默认", "Drag to resize, keep dragging right to collapse, double-click to reset")
            : tr("拖拽调节宽度，双击恢复默认", "Drag to resize, double-click to reset")}
          data-dragging={draggingResize || undefined}
          data-collapse-pending={collapsePending || undefined}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResizeDrag}
          onPointerCancel={finishResizeDrag}
          onLostPointerCapture={finishResizeDrag}
          onDoubleClick={() => onResetWidth?.()}
        />
      )}

      {collapsePending && (
        <div className="pp-ws-collapse-hint" role="status" aria-live="polite">
          <span className="pp-ws-collapse-hint-pill">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5.5 3.5 10 8l-4.5 4.5" />
              <path d="M11.5 3.5v9" />
            </svg>
            <span>{tr("松开收起", "Release to collapse")}</span>
          </span>
        </div>
      )}

      {usesExternalHeader ? (
        <header className="pp-ws-topbar" data-tauri-drag-region>
          {barControls}
        </header>
      ) : (
        <div className="pp-ws-inline-bar">
          {barControls}
        </div>
      )}

      {renderBody()}
    </aside>
  );
});
