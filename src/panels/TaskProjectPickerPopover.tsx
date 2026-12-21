import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import {
  formatProjectMoveConfirmPrompt,
} from "../shared/task-action-confirm";
import {
  computeContextMenuPosition,
  computeProjectPickerPopoverPosition,
  isSameTaskProject,
  normalizeTaskProjectId,
  selectMoveTargetProjects,
  type FloatingMenuPosition,
  type PointLike,
} from "./task-project-move-model";

export interface TaskProjectPickerPopoverProps {
  open: boolean;
  /** Anchor element (for button-triggered popovers). */
  anchorEl?: HTMLElement | null;
  /** Viewport pointer point (for right-click context menus). */
  anchorPoint?: PointLike | null;
  align?: "start" | "end";
  /** Accessible menu label. */
  ariaLabel?: string;
  /** Header text for the project list section. */
  sectionTitle?: string;
  currentProjectId?: string | null;
  projects: TaskProject[];
  busy?: boolean;
  /** When task actions are present, the project picker opens from a menu item. */
  leadingActions?: ReactNode;
  /** Separate final group for destructive task actions. */
  trailingActions?: ReactNode;
  onSelectProject: (projectId: string | null) => void;
  onCreateProject?: () => void;
  onClose: () => void;
}

function PickerCheckMark() {
  return (
    <svg
      className="pp-task-filter-check"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.6 11.5 12.8 4.8" />
    </svg>
  );
}

export function TaskProjectPickerPopover({
  open,
  anchorEl = null,
  anchorPoint = null,
  align = "end",
  ariaLabel,
  sectionTitle,
  currentProjectId = null,
  projects,
  busy = false,
  leadingActions,
  trailingActions,
  onSelectProject,
  onCreateProject,
  onClose,
}: TaskProjectPickerPopoverProps) {
  const { tr } = useI18n();
  const resolvedAriaLabel = ariaLabel ?? tr("移动到项目", "Move to project");
  const resolvedSectionTitle = sectionTitle ?? tr("移动到项目", "Move to project");
  const popoverRef = useRef<HTMLDivElement>(null);
  const moveButtonRef = useRef<HTMLButtonElement>(null);
  const restoreMoveFocus = useRef(false);
  const [choosingProject, setChoosingProject] = useState(false);
  const hasActions = Boolean(leadingActions || trailingActions);
  const showActions = hasActions && !choosingProject;
  const [pendingTarget, setPendingTarget] = useState<{ projectId: string | null; name: string | null } | null>(null);
  const [position, setPosition] = useState<FloatingMenuPosition>({
    left: 16,
    top: 64,
    maxHeight: 360,
    placement: "down",
  });

  const normalizedCurrentId = normalizeTaskProjectId(currentProjectId);

  useEffect(() => {
    if (!open) {
      setPendingTarget(null);
      setChoosingProject(false);
    }
  }, [open, normalizedCurrentId]);
  const targetProjects = useMemo(
    () => selectMoveTargetProjects(projects, normalizedCurrentId),
    [projects, normalizedCurrentId],
  );
  const hasProjectSection = targetProjects.length > 0 || Boolean(normalizedCurrentId) || Boolean(onCreateProject);

  const updatePosition = useCallback(() => {
    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const confirmExtraHeight = pendingTarget ? 68 : 0;
    const estimatedHeight = showActions ? 210 : Math.min(
      400,
      72 + targetProjects.length * 32 + (onCreateProject ? 38 : 0) + confirmExtraHeight,
    );
    if (anchorPoint) {
      setPosition(
        computeContextMenuPosition(anchorPoint, viewport, {
          menuWidth: 236,
          estimatedHeight,
          maxMenuHeight: 420,
        }),
      );
      return;
    }
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      setPosition(
        computeProjectPickerPopoverPosition(rect, viewport, {
          popoverWidth: 236,
          estimatedHeight,
          maxPopoverHeight: 400,
          align,
        }),
      );
    }
  }, [align, anchorEl, anchorPoint, showActions, onCreateProject, pendingTarget, targetProjects.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  const backToActions = useCallback(() => {
    restoreMoveFocus.current = true;
    setPendingTarget(null);
    setChoosingProject(false);
  }, []);

  useLayoutEffect(() => {
    if (!open || !hasActions) return;
    const target = restoreMoveFocus.current ? moveButtonRef.current
      : popoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    restoreMoveFocus.current = false;
    target?.focus({ preventScroll: true });
  }, [open, hasActions, showActions]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl && anchorEl.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || (choosingProject && event.key === "ArrowLeft")) {
        event.preventDefault();
        event.stopPropagation();
        if (pendingTarget) {
          setPendingTarget(null);
          return;
        }
        if (choosingProject) {
          backToActions();
          return;
        }
        onClose();
        anchorEl?.focus({ preventScroll: true });
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const surface = popoverRef.current;
      if (!surface) return;
      const items = Array.from(
        surface.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)'),
      );
      if (items.length === 0) return;
      event.preventDefault();
      const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "Home" || (event.key === "ArrowDown" && activeIdx === -1)) {
        items[0]?.focus();
        return;
      }
      if (event.key === "End" || (event.key === "ArrowUp" && activeIdx === -1)) {
        items[items.length - 1]?.focus();
        return;
      }
      const delta = event.key === "ArrowUp" ? -1 : 1;
      items[(activeIdx + delta + items.length) % items.length]?.focus();
    };
    const handleResize = () => updatePosition();
    const handleBlur = () => onClose();
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      onClose();
    };

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchorEl, onClose, open, pendingTarget, updatePosition, choosingProject, backToActions]);

  if (!open || typeof document === "undefined") return null;

  const handleChooseProject = (nextProjectId: string | null, nextProjectName: string | null) => {
    if (isSameTaskProject(normalizedCurrentId, nextProjectId)) {
      setPendingTarget(null);
      onClose();
      return;
    }
    setPendingTarget({ projectId: nextProjectId, name: nextProjectName });
  };

  const handleConfirmProjectMove = () => {
    if (!pendingTarget || busy) return;
    const nextProjectId = pendingTarget.projectId;
    setPendingTarget(null);
    onClose();
    onSelectProject(nextProjectId);
  };

  return createPortal(
    <div
      ref={popoverRef}
      className="pp-task-filter-popover pp-task-move-popover"
      role="menu"
      aria-label={choosingProject ? resolvedSectionTitle : resolvedAriaLabel}
      data-placement={position.placement}
      data-context-menu={showActions || undefined}
      style={{
        left: position.left,
        ...(position.top !== undefined ? { top: position.top } : {}),
        ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
        maxHeight: position.maxHeight,
      }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {choosingProject ? (
        <button
          type="button"
          className="pp-task-filter-item"
          role="menuitem"
          aria-label={tr("返回任务操作", "Back to task actions")}
          onClick={backToActions}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 3.5 5.5 8l4.5 4.5" />
          </svg>
          <span className="pp-task-filter-label">{resolvedSectionTitle}</span>
        </button>
      ) : !showActions && (
        <div className="pp-task-filter-head">
          <span className="pp-task-filter-head-title">{resolvedSectionTitle}</span>
        </div>
      )}

      <div className="pp-task-filter-scroll">
        {showActions && leadingActions && (
          <div className="pp-task-filter-section">
            {leadingActions}
          </div>
        )}

        {showActions && hasProjectSection && (
          <button
            ref={moveButtonRef}
            type="button"
            role="menuitem"
            className="pp-task-filter-item"
            disabled={busy}
            onClick={() => setChoosingProject(true)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") {
                e.preventDefault();
                setChoosingProject(true);
              }
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.2 4.4c0-.66.54-1.2 1.2-1.2h2.7l1.35 1.4h5.15c.66 0 1.2.54 1.2 1.2v5.8c0 .66-.54 1.2-1.2 1.2H3.4c-.66 0-1.2-.54-1.2-1.2V4.4Z" />
              <path d="M6.3 8.7h3.8m0 0-1.35-1.35M10.1 8.7l-1.35 1.35" />
            </svg>
            <span className="pp-task-filter-label">{resolvedSectionTitle}</span>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
        )}
        {!showActions && hasProjectSection && (
          <div className="pp-task-filter-section">
            <button
              type="button"
              className="pp-task-filter-item"
              role="menuitemradio"
              aria-checked={normalizedCurrentId === null}
              data-active={normalizedCurrentId === null || undefined}
              data-pending={(pendingTarget !== null && pendingTarget.projectId === null) || undefined}
              disabled={busy}
              onClick={() => handleChooseProject(null, null)}
            >
              <span className="pp-task-move-unassigned-dot" aria-hidden="true" />
              <span className="pp-task-filter-label">{tr("未分类", "Uncategorized")}</span>
              {normalizedCurrentId === null && <PickerCheckMark />}
              {pendingTarget !== null && pendingTarget.projectId === null && (
                <span className="pp-task-move-pending-tag">{tr("待确认", "Pending")}</span>
              )}
            </button>
            {targetProjects.map((proj) => {
              const isSelected = normalizedCurrentId === proj.id;
              const isPending = pendingTarget !== null && pendingTarget.projectId === proj.id;
              return (
                <button
                  key={proj.id}
                  type="button"
                  className="pp-task-filter-item"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  data-active={isSelected || undefined}
                  data-pending={isPending || undefined}
                  data-muted={proj.archived || undefined}
                  disabled={busy}
                  onClick={() => handleChooseProject(proj.id, proj.name)}
                >
                  <span
                    className="pp-project-dot-xs"
                    style={{ background: proj.color, opacity: proj.archived ? 0.55 : 1 }}
                    aria-hidden="true"
                  />
                  <span className="pp-task-filter-label" title={proj.name}>
                    {proj.archived
                      ? tr("{name}（已归档）", "{name} (Archived)", { name: proj.name })
                      : proj.name}
                  </span>
                  {isSelected && <PickerCheckMark />}
                  {isPending && <span className="pp-task-move-pending-tag">{tr("待确认", "Pending")}</span>}
                </button>
              );
            })}
          </div>
        )}

        {showActions && trailingActions && (
          <div className="pp-task-filter-section" data-divided={Boolean(leadingActions || hasProjectSection) || undefined}>
            {trailingActions}
          </div>
        )}
      </div>

      {pendingTarget ? (
        <div className="pp-task-move-confirm" role="region" aria-label={tr("确认移动项目", "Confirm project move")}>
          <div className="pp-task-move-confirm-prompt" title={formatProjectMoveConfirmPrompt(pendingTarget.name)}>
            {formatProjectMoveConfirmPrompt(pendingTarget.name)}
          </div>
          <div className="pp-task-move-confirm-actions">
            <button
              type="button"
              className="pp-task-confirm-btn"
              disabled={busy}
              onClick={() => setPendingTarget(null)}
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="pp-task-confirm-btn pp-task-confirm-btn-primary"
              data-tone="accent"
              disabled={busy}
              onClick={handleConfirmProjectMove}
            >
              {pendingTarget.projectId === null
                ? tr("确认移出", "Confirm removal")
                : tr("确认移入", "Confirm move")}
            </button>
          </div>
        </div>
      ) : !showActions && onCreateProject ? (
        <div className="pp-task-filter-foot">
          <button
            type="button"
            className="pp-task-filter-create"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              onClose();
              onCreateProject();
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M8 3.2v9.6M3.2 8h9.6" />
            </svg>
            <span>{tr("新建项目并移入", "New project & move")}</span>
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
