import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import {
  formatHeaderFolderTail,
  partitionDeskHeaderActions,
  type DeskHeaderActionDescriptor,
} from "./desk-header-actions";

export interface DeskHeaderActionItem extends DeskHeaderActionDescriptor {
  /** Optional custom inline renderer (e.g. project picker pill or icon+label Wiki toggle). */
  renderInline?: () => ReactNode;
}

export function ProjectWikiHeaderButton({
  project,
  active,
  onToggle,
}: {
  project: TaskProject;
  active: boolean;
  onToggle: () => void;
}) {
  const { tr } = useI18n();
  const tooltip = active
    ? tr("关闭「{name}」资料库", "Close \"{name}\" Wiki", { name: project.name })
    : project.defaultCwd
      ? tr("项目资料库 · {path}", "Project Wiki · {path}", { path: formatHeaderFolderTail(project.defaultCwd) })
      : tr("项目资料库（AGENTS.md & Wiki）", "Project Wiki (AGENTS.md & Wiki)");

  return (
    <Tooltip
      content={tooltip}
      placement="down"
      renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="pp-topbar-icon-btn pp-topbar-wiki-btn"
          aria-current={active ? "page" : undefined}
          aria-pressed={active}
          data-active={active || undefined}
          onClick={onToggle}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3.2 2.8h7.4A1.6 1.6 0 0 1 12.2 4.4v8.8H4.6a1.4 1.4 0 0 1-1.4-1.4V2.8Z" />
            <path d="M12.2 13.2H4.6a1.4 1.4 0 0 1 0-2.8h7.6" />
          </svg>
          <span className="pp-topbar-wiki-label">{tr("资料库", "Wiki")}</span>
        </button>
      )}
    />
  );
}

export interface DeskHeaderActionBarProps {
  actions: readonly DeskHeaderActionItem[];
  compact?: boolean;
  badges?: ReactNode;
  extraActions?: ReactNode;
  /** Optional compact context summary rendered at the top of the `⋮` overflow menu when header items are folded. */
  overflowHeader?: ReactNode;
  /** Optional attention dot tone on the `⋮` button when an urgent alert chip was folded into the overflow menu. */
  overflowAttentionTone?: "warn" | "error" | null;
  overflowTooltip?: string;
  overflowMenuLabel?: string;
  overflowOpen?: boolean;
  onOverflowOpenChange?: (open: boolean) => void;
  overflowTriggerRef?: RefObject<HTMLButtonElement | null>;
  onBeforeOverflowToggle?: () => void;
}

export function DeskHeaderActionBar({
  actions,
  compact = false,
  badges,
  extraActions,
  overflowHeader,
  overflowAttentionTone = null,
  overflowTooltip,
  overflowMenuLabel,
  overflowOpen: controlledOverflowOpen,
  onOverflowOpenChange,
  overflowTriggerRef,
  onBeforeOverflowToggle,
}: DeskHeaderActionBarProps) {
  const { tr } = useI18n();
  const [uncontrolledOverflowOpen, setUncontrolledOverflowOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const internalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = overflowTriggerRef ?? internalTriggerRef;

  const overflowOpen = controlledOverflowOpen ?? uncontrolledOverflowOpen;
  const setOverflowOpen = (next: boolean) => {
    if (onOverflowOpenChange) onOverflowOpenChange(next);
    else setUncontrolledOverflowOpen(next);
  };

  const { inline, overflow } = useMemo(
    () => partitionDeskHeaderActions(actions, { compact }),
    [actions, compact],
  );

  const hasOverflowContent = overflow.length > 0 || Boolean(overflowHeader);

  useEffect(() => {
    if (!hasOverflowContent && overflowOpen) {
      setOverflowOpen(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasOverflowContent]);

  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOverflowOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overflowOpen]);

  const inlinePrimaryAndPlugin = inline.filter((item) => item.group !== "context");
  const inlineContext = inline.filter((item) => item.group === "context");

  const renderDefaultInline = (item: DeskHeaderActionItem) => {
    const btn = (
      <Button
        variant="glass"
        disabled={item.disabled}
        aria-haspopup={item.ariaHaspopup}
        aria-expanded={item.ariaExpanded}
        aria-pressed={item.pressed}
        onClick={(e) => { item.onSelect(e.currentTarget); }}
      >
        {item.label}
      </Button>
    );
    if (!item.tooltip) return btn;
    return (
      <Tooltip
        content={item.tooltip}
        placement="down"
        renderAnchor={(props) => (
          <Button
            {...props}
            variant="glass"
            disabled={item.disabled}
            aria-haspopup={item.ariaHaspopup}
            aria-expanded={item.ariaExpanded}
            aria-pressed={item.pressed}
            onClick={(e) => { item.onSelect(e.currentTarget); }}
          >
            {item.label}
          </Button>
        )}
      />
    );
  };

  const resolvedOverflowTooltip = overflowTooltip ?? tr("更多任务操作", "More task actions");
  const resolvedOverflowMenuLabel = overflowMenuLabel ?? tr("任务操作", "Task actions");

  const overflowMenuNode = hasOverflowContent ? (
    <div className="pp-header-more" ref={wrapRef}>
      <Tooltip
        content={resolvedOverflowTooltip}
        placement="down"
        renderAnchor={(props) => (
          <button
            {...props}
            ref={triggerRef}
            type="button"
            className="pp-topbar-icon-btn"
            data-active={overflowOpen || undefined}
            aria-label={resolvedOverflowTooltip}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            onClick={() => {
              onBeforeOverflowToggle?.();
              setOverflowOpen(!overflowOpen);
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="8" cy="4.25" r="1.05" />
              <circle cx="8" cy="8" r="1.05" />
              <circle cx="8" cy="11.75" r="1.05" />
            </svg>
            {overflowAttentionTone && (
              <span className="pp-topbar-overflow-dot" data-tone={overflowAttentionTone} aria-hidden="true" />
            )}
          </button>
        )}
      />
      {overflowOpen && (
        <div className="pp-header-menu" role="menu" aria-label={resolvedOverflowMenuLabel}>
          {overflowHeader && (
            <>
              <div className="pp-header-menu-summary">{overflowHeader}</div>
              {overflow.length > 0 && <div className="pp-header-menu-sep" role="separator" />}
            </>
          )}
          {overflow.map((item, idx) => (
            <div key={item.id} style={{ display: "contents" }}>
              {item.dividerBefore && idx > 0 && (
                <div className="pp-header-menu-sep" role="separator" />
              )}
              <button
                type="button"
                role="menuitem"
                className={item.tone === "danger" ? "pp-header-menu-item pp-header-menu-item-danger" : "pp-header-menu-item"}
                disabled={item.disabled}
                onClick={() => {
                  setOverflowOpen(false);
                  item.onSelect(triggerRef.current);
                }}
              >
                <span className="pp-header-menu-copy">
                  <span className="pp-header-menu-title">{item.menuLabel ?? item.label}</span>
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      {inlinePrimaryAndPlugin.map((item) => (
        <span key={item.id} style={{ display: "contents" }}>
          {item.renderInline ? item.renderInline() : renderDefaultInline(item)}
        </span>
      ))}

      {badges}

      {inlineContext.map((item) => (
        <span key={item.id} style={{ display: "contents" }}>
          {item.renderInline ? item.renderInline() : renderDefaultInline(item)}
        </span>
      ))}

      {extraActions}

      {overflowMenuNode}
    </>
  );
}
