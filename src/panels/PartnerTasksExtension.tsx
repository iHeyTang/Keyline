import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, MatterSummary } from "../../packages/agent/protocol.ts";
import { selectAgentMatters } from "../shared/agent-matters";
import {
  formatWaitingSummary,
  getMatterCurrentStateLine,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "../shared/matter-disposition";
import {
  SidebarChevronRightGlyph,
  SidebarRefreshGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { formatRelativeDay } from "./DocumentSidebar";
import { MATTER_PHASE_META, MatterStatusGlyph } from "./PaperclipViews";

export interface UsePartnerTasksExtensionOptions {
  agentId?: string;
  matters: MatterSummary[];
  agentsById: Map<string, AgentProfile>;
  activeTaskId?: string | null;
  taskOpenSeq?: number;
  fullscreen: boolean;
  active: boolean;
  onSelectTask?: (taskId: string | null) => void;
  onOpenTaskInWorkbench?: (taskId: string) => void;
  onRefreshTasks?: () => void;
  onCreateTask?: (assigneeId?: string) => void;
  onDeleteTask?: (matter: MatterSummary) => void;
}

/**
 * Partner sidebar Tasks extension — intentionally read-only status & handoff overview.
 * Eliminates the dual-composer split-brain on the Partner screen; opening a task jumps
 * cleanly to the unified 「任务」 workbench detail stream.
 */
export function usePartnerTasksExtension({
  agentId,
  matters,
  agentsById,
  activeTaskId,
  taskOpenSeq,
  fullscreen,
  active,
  onSelectTask,
  onOpenTaskInWorkbench,
  onRefreshTasks,
  onCreateTask,
  onDeleteTask,
}: UsePartnerTasksExtensionOptions): ConversationSidebarExtension {
  const [uncontrolledTaskId, setUncontrolledTaskId] = useState<string | null>(null);
  const [inlinePreviewOpen, setInlinePreviewOpen] = useState(() => Boolean(activeTaskId && active));
  const [taskRoleFilter, setTaskRoleFilter] = useState<"all" | "owner" | "participant">("all");

  const selectedTaskId = activeTaskId !== undefined ? activeTaskId : uncontrolledTaskId;
  const setSelectedTaskId = useCallback((nextId: string | null) => {
    if (onSelectTask) onSelectTask(nextId);
    else setUncontrolledTaskId(nextId);
  }, [onSelectTask]);

  const mattersById = useMemo(
    () => new Map(matters.map((m) => [m.task.id, m])),
    [matters],
  );

  const prevAgentRef = useRef(agentId ?? "");
  useEffect(() => {
    const nextKey = agentId ?? "";
    if (prevAgentRef.current !== nextKey) {
      prevAgentRef.current = nextKey;
      setUncontrolledTaskId(null);
      setTaskRoleFilter("all");
      setInlinePreviewOpen(false);
    }
  }, [agentId]);

  const prevTaskOpenSeqRef = useRef(taskOpenSeq ?? 0);
  useEffect(() => {
    const seq = taskOpenSeq ?? 0;
    if (seq !== prevTaskOpenSeqRef.current) {
      prevTaskOpenSeqRef.current = seq;
      if (activeTaskId) {
        setInlinePreviewOpen(true);
      }
    }
  }, [taskOpenSeq, activeTaskId]);

  const agentMatters = useMemo(
    () => selectAgentMatters(matters, agentId),
    [matters, agentId],
  );
  const ownerMatterCount = useMemo(
    () => agentMatters.filter((item) => item.role === "owner").length,
    [agentMatters],
  );
  const participantMatterCount = agentMatters.length - ownerMatterCount;
  const filteredAgentMatters = useMemo(() => {
    if (taskRoleFilter === "all") return agentMatters;
    return agentMatters.filter((item) => item.role === taskRoleFilter);
  }, [agentMatters, taskRoleFilter]);

  useEffect(() => {
    if (taskRoleFilter === "owner" && ownerMatterCount === 0) {
      setTaskRoleFilter("all");
    } else if (taskRoleFilter === "participant" && participantMatterCount === 0) {
      setTaskRoleFilter("all");
    }
  }, [taskRoleFilter, ownerMatterCount, participantMatterCount]);

  const effectiveTaskId = selectedTaskId
    ?? filteredAgentMatters[0]?.matter.task.id
    ?? agentMatters[0]?.matter.task.id
    ?? null;

  const selectedItem = useMemo(
    () => agentMatters.find((item) => item.matter.task.id === effectiveTaskId) ?? null,
    [agentMatters, effectiveTaskId],
  );

  const handleTaskClick = useCallback((nextTaskId: string, isSplitView: boolean) => {
    if (!isSplitView && onOpenTaskInWorkbench) {
      onOpenTaskInWorkbench(nextTaskId);
      return;
    }
    setSelectedTaskId(nextTaskId);
    setInlinePreviewOpen(true);
  }, [onOpenTaskInWorkbench, setSelectedTaskId]);

  const renderReadOnlyTaskPreview = useCallback((taskId: string, compact: boolean) => {
    const entry = agentMatters.find((item) => item.matter.task.id === taskId);
    const matter = entry?.matter ?? mattersById.get(taskId);
    if (!matter) return null;
    const state = resolveMatterInteractionState(matter);
    const owner = agentsById.get(matter.ownerAgentId);
    const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
    const sidebarStatus = resolveMatterSidebarStatus(matter, phaseMeta.label);
    const dispLabel = sidebarStatus.statusLabel === "新回复" ? "新回复 · 待处理" : sidebarStatus.statusLabel;
    const dispTone = sidebarStatus.statusTone;
    const stateLine = state === "waiting"
      ? formatWaitingSummary(matter.waitingMeta, mattersById)
      : getMatterCurrentStateLine(matter);

    return (
      <div className="pp-partner-task-preview">
        {compact && (
          <div className="pp-partner-task-preview-top">
            <button
              type="button"
              className="pp-text-link"
              onClick={() => setInlinePreviewOpen(false)}
            >
              ← 返回列表
            </button>
          </div>
        )}
        <div className="pp-partner-task-preview-card">
          <div className="pp-partner-task-preview-head">
            <span className="pp-phase-pill" data-tone={dispTone}>
              {dispTone === "done" ? (
                <svg className="pp-phase-pill-check" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3.4 8.3 6.5 11.4 12.6 4.8" />
                </svg>
              ) : (
                <span className="pp-dot" data-state={dispTone === "muted" ? "offline" : dispTone} />
              )}
              <span>{dispLabel}</span>
            </span>
            <span className="pp-partner-task-preview-time">
              {formatRelativeDay(matter.lastDeliveredAt ?? matter.task.updatedAt)}
            </span>
          </div>
          <h4 className="pp-partner-task-preview-title">{matter.task.title}</h4>
          <p className="pp-partner-task-preview-state">{stateLine}</p>
          <div className="pp-partner-task-preview-meta">
            <span>负责人：{owner?.name ?? "自动指派"}</span>
            {matter.progressTotal > 1 && (
              <span>进度：{matter.progressDone}/{matter.progressTotal}</span>
            )}
            {matter.artifactCount > 0 && (
              <span>产物：{matter.artifactCount} 项</span>
            )}
          </div>
          <p className="pp-partner-task-preview-hint">
            为避免与伙伴直聊混淆，任务的追问、确认与搁置操作统一在「任务」中进行。
          </p>
          {onOpenTaskInWorkbench && (
            <div className="pp-partner-task-preview-actions">
              <button
                type="button"
                className="pp-btn-primary"
                onClick={() => onOpenTaskInWorkbench(matter.task.id)}
              >
                在「任务」中打开 →
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }, [agentMatters, agentsById, mattersById, onOpenTaskInWorkbench]);

  const renderTasksListContent = useCallback((isSplitView: boolean) => (
    <>
      {ownerMatterCount > 0 && participantMatterCount > 0 && (
        <div className="pp-ws-task-filters" role="group" aria-label="按参与角色筛选任务">
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "all" || undefined}
            onClick={() => setTaskRoleFilter("all")}
          >
            全部 {agentMatters.length}
          </button>
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "owner" || undefined}
            onClick={() => setTaskRoleFilter("owner")}
          >
            负责 {ownerMatterCount}
          </button>
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "participant" || undefined}
            onClick={() => setTaskRoleFilter("participant")}
          >
            参与 {participantMatterCount}
          </button>
        </div>
      )}
      <div className="pp-ws-list-scroll">
        {filteredAgentMatters.length === 0 ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">暂无参与的任务</div>
            <p className="pp-ws-empty-desc">
              由该伙伴负责或参与协助的后台任务会以只读状态卡汇总在这里，点击可前往「任务」继续处理。
            </p>
            {onCreateTask && (
              <div className="pp-ws-empty-actions">
                <Button variant="glass" size="small" onClick={() => onCreateTask(agentId)}>
                  + 新建任务
                </Button>
              </div>
            )}
          </div>
        ) : (
          <ul className="pp-ws-file-list pp-ws-task-list" role="list" aria-label="参与的任务列表">
            {filteredAgentMatters.map(({ matter, role }) => {
              const state = resolveMatterInteractionState(matter);
              const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
              const sidebarStatus = resolveMatterSidebarStatus(matter, phaseMeta.label);
              const owner = agentsById.get(matter.ownerAgentId);
              const isSelected = isSplitView && effectiveTaskId === matter.task.id;
              const stateLine = getMatterCurrentStateLine(matter);
              const metaParts: string[] = [];
              if (!sidebarStatus.railTag) {
                metaParts.push(sidebarStatus.statusLabel);
              }
              if (matter.progressTotal > 1) {
                metaParts.push(`${matter.progressDone}/${matter.progressTotal}`);
              }
              if (role === "participant" && owner) {
                metaParts.push(`由 ${owner.name} 负责`);
              }
              metaParts.push(formatRelativeDay(matter.lastDeliveredAt ?? matter.task.updatedAt));
              return (
                <li
                  key={matter.task.id}
                  className="pp-ws-file-row pp-ws-task-row"
                  data-selected={isSelected || undefined}
                  data-closed={state === "closed" || undefined}
                >
                  <button
                    type="button"
                    className="pp-ws-file-main pp-ws-task-main"
                    onClick={() => handleTaskClick(matter.task.id, isSplitView)}
                    title={`${matter.task.title} — ${stateLine}`}
                  >
                    <span className="pp-ws-task-glyph" aria-hidden="true">
                      <MatterStatusGlyph kind={sidebarStatus.iconKind} />
                    </span>
                    <span className="pp-ws-file-copy pp-ws-task-copy">
                      <span className="pp-ws-task-top">
                        <span className="pp-ws-task-title">{matter.task.title}</span>
                        <span className="pp-ws-role-badge" data-role={role}>
                          {role === "owner" ? "负责人" : "参与"}
                        </span>
                      </span>
                      <span className="pp-ws-file-meta pp-ws-task-meta">
                        {sidebarStatus.railTag && (
                          <span className="pp-task-rail-tag" data-tone={sidebarStatus.railTag.tone}>
                            {sidebarStatus.railTag.label}
                          </span>
                        )}
                        <span className="pp-ws-task-meta-text">{metaParts.join(" · ")}</span>
                      </span>
                      <span className="pp-ws-task-state-excerpt">{stateLine}</span>
                    </span>
                  </button>
                  <div className="pp-ws-row-trail">
                    {onDeleteTask && (
                      <Tooltip content="删除任务" placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-ws-row-action pp-ws-row-action-destructive"
                          aria-label={`删除任务 ${matter.task.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteTask(matter);
                          }}
                        >
                          <svg
                            aria-hidden="true"
                            width="13.5"
                            height="13.5"
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                          </svg>
                        </button>
                      )} />
                    )}
                    <button
                      type="button"
                      className="pp-ws-file-chevron-btn"
                      tabIndex={-1}
                      aria-hidden="true"
                      onClick={() => handleTaskClick(matter.task.id, isSplitView)}
                    >
                      <SidebarChevronRightGlyph />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  ), [
    ownerMatterCount,
    participantMatterCount,
    taskRoleFilter,
    agentMatters.length,
    filteredAgentMatters,
    onCreateTask,
    agentId,
    agentsById,
    effectiveTaskId,
    handleTaskClick,
    onDeleteTask,
  ]);

  return useMemo<ConversationSidebarExtension>(() => ({
    id: "tasks",
    label: "任务",
    badge: agentMatters.length,
    onReselect: () => setInlinePreviewOpen(false),
    onEscape: () => {
      if (!fullscreen && inlinePreviewOpen) {
        setInlinePreviewOpen(false);
        return true;
      }
      return false;
    },
    renderHeaderActions: ({ usesExternalHeader }) => (
      onRefreshTasks ? (
        <Tooltip content="刷新" placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
            aria-label="刷新任务列表"
            onClick={onRefreshTasks}
          >
            <SidebarRefreshGlyph />
          </button>
        )} />
      ) : null
    ),
    renderContent: ({ isSplitView }) => (
      isSplitView ? (
        <div className="pp-ws-split">
          <div className="pp-ws-split-list">
            {renderTasksListContent(true)}
          </div>
          <div className="pp-ws-split-preview">
            {selectedItem ? (
              renderReadOnlyTaskPreview(selectedItem.matter.task.id, false)
            ) : (
              <div className="pp-ws-preview-placeholder">
                <div className="pp-ws-empty-title">选择一个任务查看概要</div>
                <p className="pp-ws-empty-desc">此处仅展示只读状态摘要，点击「在任务中打开」可继续处理。</p>
              </div>
            )}
          </div>
        </div>
      ) : inlinePreviewOpen && selectedTaskId ? (
        <div className="pp-ws-body">
          {renderReadOnlyTaskPreview(selectedTaskId, true)}
        </div>
      ) : (
        <div className="pp-ws-body">
          {renderTasksListContent(false)}
        </div>
      )
    ),
  }), [
    agentMatters.length,
    fullscreen,
    inlinePreviewOpen,
    onRefreshTasks,
    renderTasksListContent,
    renderReadOnlyTaskPreview,
    selectedItem,
    selectedTaskId,
  ]);
}
