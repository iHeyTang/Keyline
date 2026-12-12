import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, MatterSummary } from "../../packages/agent/protocol.ts";
import { selectAgentMatters, type AgentMatterItem } from "../shared/agent-matters";
import {
  SidebarChevronRightGlyph,
  SidebarRefreshGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { formatRelativeDay } from "./DocumentSidebar";
import { MATTER_PHASE_META } from "./PaperclipViews";

export interface UsePartnerTasksExtensionOptions {
  agentId?: string;
  matters: MatterSummary[];
  agentsById: Map<string, AgentProfile>;
  activeTaskId?: string | null;
  taskOpenSeq?: number;
  fullscreen: boolean;
  active: boolean;
  onSelectTask?: (taskId: string | null) => void;
  onRefreshTasks?: () => void;
  onCreateTask?: (assigneeId?: string) => void;
  onDeleteTask?: (matter: MatterSummary) => void;
  renderTaskDetail?: (
    taskId: string,
    opts: {
      compact: boolean;
      onBack?: () => void;
      switcherTasks?: AgentMatterItem[];
      onSelectSwitcherTask?: (nextTaskId: string) => void;
      onCreateTask?: () => void;
    },
  ) => ReactNode;
}

export function usePartnerTasksExtension({
  agentId,
  matters,
  agentsById,
  activeTaskId,
  taskOpenSeq,
  fullscreen,
  active,
  onSelectTask,
  onRefreshTasks,
  onCreateTask,
  onDeleteTask,
  renderTaskDetail,
}: UsePartnerTasksExtensionOptions): ConversationSidebarExtension {
  const [uncontrolledTaskId, setUncontrolledTaskId] = useState<string | null>(null);
  const [inlineTaskOpen, setInlineTaskOpen] = useState(() => Boolean(activeTaskId && active));
  const [taskRoleFilter, setTaskRoleFilter] = useState<"all" | "owner" | "participant">("all");

  const selectedTaskId = activeTaskId !== undefined ? activeTaskId : uncontrolledTaskId;
  const setSelectedTaskId = useCallback((nextId: string | null) => {
    if (onSelectTask) onSelectTask(nextId);
    else setUncontrolledTaskId(nextId);
  }, [onSelectTask]);

  const prevAgentRef = useRef(agentId ?? "");
  useEffect(() => {
    const nextKey = agentId ?? "";
    if (prevAgentRef.current !== nextKey) {
      prevAgentRef.current = nextKey;
      setUncontrolledTaskId(null);
      setTaskRoleFilter("all");
      setInlineTaskOpen(false);
    }
  }, [agentId]);

  const prevTaskOpenSeqRef = useRef(taskOpenSeq ?? 0);
  useEffect(() => {
    const seq = taskOpenSeq ?? 0;
    if (seq !== prevTaskOpenSeqRef.current) {
      prevTaskOpenSeqRef.current = seq;
      if (activeTaskId) {
        setInlineTaskOpen(true);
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

  useEffect(() => {
    if (!fullscreen || !active || selectedTaskId) return;
    const firstId = filteredAgentMatters[0]?.matter.task.id ?? agentMatters[0]?.matter.task.id ?? null;
    if (firstId) {
      setSelectedTaskId(firstId);
    }
  }, [fullscreen, active, selectedTaskId, filteredAgentMatters, agentMatters, setSelectedTaskId]);

  const handleTaskClick = useCallback((nextTaskId: string) => {
    setSelectedTaskId(nextTaskId);
    setInlineTaskOpen(true);
  }, [setSelectedTaskId]);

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
              由该伙伴负责或参与协助的后台任务会自动汇总在这里。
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
              const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
              const owner = agentsById.get(matter.ownerAgentId);
              const isSelected = isSplitView && effectiveTaskId === matter.task.id;
              const metaParts: string[] = [phaseMeta.label];
              if (matter.progressTotal > 1) {
                metaParts.push(`${matter.progressDone}/${matter.progressTotal}`);
              }
              if (role === "participant" && owner) {
                metaParts.push(`由 ${owner.name} 负责`);
              }
              metaParts.push(formatRelativeDay(matter.task.updatedAt));
              return (
                <li
                  key={matter.task.id}
                  className="pp-ws-file-row pp-ws-task-row"
                  data-selected={isSelected || undefined}
                >
                  <button
                    type="button"
                    className="pp-ws-file-main pp-ws-task-main"
                    onClick={() => handleTaskClick(matter.task.id)}
                    title={matter.task.title}
                  >
                    <span
                      className="pp-dot pp-ws-task-dot"
                      data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone}
                      aria-hidden="true"
                    />
                    <span className="pp-ws-file-copy pp-ws-task-copy">
                      <span className="pp-ws-task-top">
                        <span className="pp-ws-task-title">{matter.task.title}</span>
                        <span className="pp-ws-role-badge" data-role={role}>
                          {role === "owner" ? "负责人" : "参与"}
                        </span>
                      </span>
                      <span className="pp-ws-file-meta pp-ws-task-meta">
                        {metaParts.join(" · ")}
                      </span>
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
                      onClick={() => handleTaskClick(matter.task.id)}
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
    onReselect: () => setInlineTaskOpen(false),
    onEscape: () => {
      if (!fullscreen && inlineTaskOpen) {
        setInlineTaskOpen(false);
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
          <div className="pp-ws-split-preview pp-ws-split-preview-flush">
            {effectiveTaskId && renderTaskDetail ? (
              renderTaskDetail(effectiveTaskId, { compact: false })
            ) : (
              <div className="pp-ws-preview-placeholder">
                <div className="pp-ws-empty-title">选择一个任务查看详情</div>
                <p className="pp-ws-empty-desc">点击左侧任意任务，即可在此直接查看进展、子任务与继续追问。</p>
              </div>
            )}
          </div>
        </div>
      ) : inlineTaskOpen && selectedTaskId && renderTaskDetail ? (
        <div className="pp-ws-inline-preview">
          {renderTaskDetail(selectedTaskId, {
            compact: true,
            onBack: () => setInlineTaskOpen(false),
            switcherTasks: agentMatters,
            onSelectSwitcherTask: (nextId) => setSelectedTaskId(nextId),
            onCreateTask: onCreateTask ? () => onCreateTask(agentId) : undefined,
          })}
        </div>
      ) : (
        <div className="pp-ws-body">
          {renderTasksListContent(false)}
        </div>
      )
    ),
  }), [
    agentMatters,
    fullscreen,
    inlineTaskOpen,
    onRefreshTasks,
    renderTasksListContent,
    effectiveTaskId,
    renderTaskDetail,
    selectedTaskId,
    setSelectedTaskId,
    onCreateTask,
    agentId,
  ]);
}
