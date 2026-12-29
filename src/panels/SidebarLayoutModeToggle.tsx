import { Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import type { SidebarLayoutMode } from "./sidebar-layout-mode";

export function SidebarLayoutModeGlyph({ mode }: { mode: SidebarLayoutMode }) {
  if (mode === "single") {
    // Shows target dual-sidebar layout (2 left rails + main pane)
    return (
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="2.75" width="12" height="10.5" rx="2.1" />
        <path d="M5.25 2.75v10.5" />
        <path d="M8.75 2.75v10.5" />
      </svg>
    );
  }
  // Shows target single-sidebar layout (1 unified left rail + wide main pane)
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        d="M2.65 4.85c0-1.05.45-1.45 1.45-1.45h2.4v9.2H4.1c-1 0-1.45-.4-1.45-1.45v-6.3Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="none"
      />
      <rect x="2" y="2.75" width="12" height="10.5" rx="2.1" />
      <path d="M6.5 2.75v10.5" />
    </svg>
  );
}

export function SidebarLayoutModeToggle({
  mode,
  onToggle,
  placement = "down",
  className = "pp-sidebar-layout-toggle",
}: {
  mode: SidebarLayoutMode;
  onToggle: () => void;
  placement?: "up" | "down" | "right";
  className?: string;
}) {
  const { tr } = useI18n();
  const label = mode === "single"
    ? tr("切换为双侧栏模式（导航与任务分栏）", "Switch to Dual Sidebars (Navigation + Task List)")
    : tr("切换为单侧栏模式（空间与任务合并）", "Switch to Single Sidebar (Unified Spaces & Tasks)");

  return (
    <Tooltip
      content={label}
      placement={placement}
      renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className={className}
          data-sidebar-layout-mode={mode}
          aria-label={label}
          aria-pressed={mode === "single"}
          onClick={onToggle}
        >
          <SidebarLayoutModeGlyph mode={mode} />
        </button>
      )}
    />
  );
}
