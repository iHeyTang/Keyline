import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, TaskProject } from "../../packages/agent/protocol.ts";
import { PartnerAvatar } from "./PartnerAvatar";
import {
  computeTaskFilterPopoverPosition,
  countActiveTaskRailFilters,
  toggleTaskRailFilterValue,
  type PopoverPositionStyle,
  type TaskRailSourceFilter,
} from "./task-rail-filter-model";
import { useI18n } from "../shared/i18n";

export interface TaskRailFilterPopoverProps {
  projectFilter: string;
  agentFilter: string;
  sourceFilter?: TaskRailSourceFilter;
  activeProjects: TaskProject[];
  archivedProjects: TaskProject[];
  activeAgents: AgentProfile[];
  hideProjectSection?: boolean;
  onProjectFilterChange: (value: string) => void;
  onAgentFilterChange: (value: string) => void;
  onSourceFilterChange?: (value: TaskRailSourceFilter) => void;
  onCreateProject?: () => void;
  onEditProject?: (project: TaskProject) => void;
}

function CheckMark() {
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

function EditPencilIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1L6 12l-3 .8.8-3 7.5-7.3Z" />
    </svg>
  );
}

export function TaskRailFilterPopover({
  projectFilter,
  agentFilter,
  sourceFilter = "all",
  activeProjects,
  archivedProjects,
  activeAgents,
  hideProjectSection = false,
  onProjectFilterChange,
  onAgentFilterChange,
  onSourceFilterChange,
  onCreateProject,
  onEditProject,
}: TaskRailFilterPopoverProps) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PopoverPositionStyle>({
    top: 64,
    left: 16,
    maxHeight: 420,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const activeCount = countActiveTaskRailFilters(projectFilter, agentFilter, {
    ignoreProject: hideProjectSection,
    sourceFilter,
  });
  const hasAnyProjects = !hideProjectSection
    && (activeProjects.length > 0 || archivedProjects.length > 0 || projectFilter !== "all");

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    setPosition(
      computeTaskFilterPopoverPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleResize = () => updatePosition();
    const handleBlur = () => setOpen(false);

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [open, updatePosition]);

  const handleReset = () => {
    if (!hideProjectSection) {
      onProjectFilterChange("all");
    }
    onAgentFilterChange("all");
    onSourceFilterChange?.("all");
  };

  const tooltipLabel = activeCount > 0
    ? tr("筛选（已选 {count} 项）", "Filter ({count} selected)", { count: activeCount })
    : tr("筛选任务", "Filter tasks");

  const renderProjectRow = (proj: TaskProject, archived = false) => {
    const isSelected = projectFilter === proj.id;
    return (
      <div
        key={proj.id}
        className="pp-task-filter-row"
        data-active={isSelected || undefined}
        data-muted={archived || undefined}
      >
        <button
          type="button"
          className="pp-task-filter-item"
          role="menuitemradio"
          aria-checked={isSelected}
          onClick={() => onProjectFilterChange(toggleTaskRailFilterValue(projectFilter, proj.id))}
        >
          <span
            className="pp-project-dot-xs"
            style={{ background: proj.color, opacity: archived ? 0.55 : 1 }}
            aria-hidden="true"
          />
          <span className="pp-task-filter-label" title={proj.name}>
            {archived ? tr("已归档 · {name}", "Archived · {name}", { name: proj.name }) : proj.name}
          </span>
          {isSelected && <CheckMark />}
        </button>
        {onEditProject && (
          <button
            type="button"
            className="pp-task-filter-row-edit"
            aria-label={tr("编辑项目 {name}", "Edit project {name}", { name: proj.name })}
            title={tr("项目设置", "Project settings")}
            onClick={(event) => {
              event.stopPropagation();
              setOpen(false);
              onEditProject(proj);
            }}
          >
            <EditPencilIcon />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <Tooltip
        content={tooltipLabel}
        placement="down"
        renderAnchor={(anchorProps) => (
          <button
            {...anchorProps}
            ref={triggerRef}
            type="button"
            className="pp-task-rail-filter-trigger"
            aria-label={tooltipLabel}
            aria-haspopup="menu"
            aria-expanded={open}
            data-open={open || undefined}
            data-active={activeCount > 0 || undefined}
            onClick={() => setOpen((prev) => !prev)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M2.5 4.25h11" />
              <path d="M4.5 8h7" />
              <path d="M6.5 11.75h3" />
            </svg>
            {activeCount > 0 && (
              <span className="pp-task-rail-filter-badge" aria-hidden="true">
                {activeCount}
              </span>
            )}
          </button>
        )}
      />

      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          className="pp-task-filter-popover"
          role="menu"
          aria-label={tr("任务筛选", "Task filters")}
          style={{
            top: position.top,
            left: position.left,
            maxHeight: position.maxHeight,
          }}
        >
          <div className="pp-task-filter-head">
            <span className="pp-task-filter-head-title">{tr("筛选任务", "Filter tasks")}</span>
            {activeCount > 0 && (
              <button
                type="button"
                className="pp-task-filter-reset"
                onClick={handleReset}
              >
                {tr("重置", "Reset")}
              </button>
            )}
          </div>

          <div className="pp-task-filter-scroll">
            {hasAnyProjects && (
              <div className="pp-task-filter-section">
                <div className="pp-task-filter-section-label">{tr("项目", "Projects")}</div>
                <button
                  type="button"
                  className="pp-task-filter-item"
                  role="menuitemradio"
                  aria-checked={projectFilter === "all"}
                  data-active={projectFilter === "all" || undefined}
                  onClick={() => onProjectFilterChange("all")}
                >
                  <span className="pp-task-filter-label">{tr("全部项目", "All Projects")}</span>
                  {projectFilter === "all" && <CheckMark />}
                </button>
                <button
                  type="button"
                  className="pp-task-filter-item"
                  role="menuitemradio"
                  aria-checked={projectFilter === "unassigned"}
                  data-active={projectFilter === "unassigned" || undefined}
                  onClick={() => onProjectFilterChange(toggleTaskRailFilterValue(projectFilter, "unassigned"))}
                >
                  <span className="pp-task-filter-label">{tr("未分类", "Unassigned")}</span>
                  {projectFilter === "unassigned" && <CheckMark />}
                </button>
                {activeProjects.map((proj) => renderProjectRow(proj, false))}
                {archivedProjects.map((proj) => renderProjectRow(proj, true))}
              </div>
            )}

            {activeAgents.length > 0 && (
              <div className="pp-task-filter-section" data-divided={hasAnyProjects || undefined}>
                <div className="pp-task-filter-section-label">{tr("伙伴", "Partners")}</div>
                <button
                  type="button"
                  className="pp-task-filter-item"
                  role="menuitemradio"
                  aria-checked={agentFilter === "all"}
                  data-active={agentFilter === "all" || undefined}
                  onClick={() => onAgentFilterChange("all")}
                >
                  <span className="pp-task-filter-label">{tr("全部伙伴", "All Partners")}</span>
                  {agentFilter === "all" && <CheckMark />}
                </button>
                {activeAgents.map((ag) => {
                  const isSelected = agentFilter === ag.id;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      className="pp-task-filter-item"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      data-active={isSelected || undefined}
                      onClick={() => onAgentFilterChange(toggleTaskRailFilterValue(agentFilter, ag.id))}
                    >
                      <PartnerAvatar agent={ag} size="xs" />
                      <span className="pp-task-filter-label" title={ag.name}>{ag.name}</span>
                      {isSelected && <CheckMark />}
                    </button>
                  );
                })}
              </div>
            )}

            {onSourceFilterChange && (
              <div className="pp-task-filter-section" data-divided={(hasAnyProjects || activeAgents.length > 0) || undefined}>
                <div className="pp-task-filter-section-label">{tr("来源", "Source")}</div>
                {([
                  { value: "all", label: tr("全部来源", "All Sources") },
                  { value: "manual", label: tr("手动任务", "Manual Tasks") },
                  { value: "automated", label: tr("定时与自动化", "Scheduled & Automated") },
                ] as const).map((option) => {
                  const isSelected = sourceFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className="pp-task-filter-item"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      data-active={isSelected || undefined}
                      onClick={() => onSourceFilterChange(
                        toggleTaskRailFilterValue(sourceFilter, option.value) as TaskRailSourceFilter,
                      )}
                    >
                      <span className="pp-task-filter-label">{option.label}</span>
                      {isSelected && <CheckMark />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {onCreateProject && !hideProjectSection && (
            <div className="pp-task-filter-foot">
              <button
                type="button"
                className="pp-task-filter-create"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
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
                <span>{tr("新建项目", "New Project")}</span>
              </button>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
