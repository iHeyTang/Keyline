import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Card, SegmentedCapsule } from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentProfile, ApprovalRequest, Artifact, BackgroundTask, Channel,
  GoalRecord, RuntimeProviderRecord, TaskReview, TaskSchedule, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentTaskStatus } from "./AgentTasks";

export interface CapabilityItem {
  id: string;
  title: string;
  enabled: boolean;
  iconDataUrl?: string;
  description?: string;
  requiresApproval?: boolean;
}

export interface CliLogEntry {
  seq: number;
  stream: string;
  line: string;
  createdAt: number;
}

const WORKSPACE_POLICY_LABELS: Record<WorkspacePolicy, string> = {
  isolated_dir: "安全隔离（自动）",
  git_worktree: "安全隔离（自动）",
  shared: "直接修改原目录",
};

const GOAL_STATUS_LABELS: Record<GoalRecord["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  completed: "已完成",
  archived: "已归档",
};

const CADENCE_LABELS: Record<TaskSchedule["cadence"], string> = {
  once: "单次",
  daily: "每天",
  weekly: "每周",
};

const RISKY_EXTENSION_IDS = new Set([
  "keyline.hosts",
  "keyline.homebrew",
  "keyline.mole",
  "keyline.local-files",
]);

function formatShortTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function DashboardView({
  goals,
  tasks,
  agents,
  providers,
  approvals,
  activity,
  activeRunCounts,
  onResolveApproval,
  onOpenNewGoal,
  onOpenNewTask,
  onOpenAgentChat,
  onInspectTask,
  onNavigate,
}: {
  goals: GoalRecord[];
  tasks: BackgroundTask[];
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
  activity: ActivityFeedItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  onResolveApproval: (id: string, status: "approved" | "rejected") => void;
  onOpenNewGoal: () => void;
  onOpenNewTask: (assigneeId?: string, goalId?: string) => void;
  onOpenAgentChat: (agentId: string) => void;
  onInspectTask: (taskId: string) => void;
  onNavigate: (section: "dashboard" | "tasks" | "chat" | "team" | "capabilities") => void;
}) {
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);
  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status === "running" || t.status === "queued"),
    [tasks],
  );
  const activeGoals = useMemo(() => goals.filter((g) => g.status === "active"), [goals]);

  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div>
          <h1 className="pp-page-title">指挥台总览</h1>
          <p className="pp-page-sub">全局追踪目标推进、任务执行、高风险审批与团队状态</p>
        </div>
        <div className="pp-page-actions">
          <Button variant="capsule" size="small" onClick={onOpenNewGoal}>+ 新建目标</Button>
          <Button variant="filled" size="small" onClick={() => onOpenNewTask()}>+ 派发任务</Button>
        </div>
      </header>

      <div className="pp-kpi-grid">
        <button type="button" className="pp-kpi-card" onClick={() => onNavigate("tasks")}>
          <span className="pp-kpi-label">运行 / 排队任务</span>
          <span className="pp-kpi-value" data-accent={activeTasks.length > 0 || undefined}>{activeTasks.length}</span>
          <span className="pp-kpi-meta">总计 {tasks.length} 项记录</span>
        </button>
        <button type="button" className="pp-kpi-card" onClick={() => onNavigate("dashboard")}>
          <span className="pp-kpi-label">待你审批</span>
          <span className="pp-kpi-value" data-warn={approvals.length > 0 || undefined}>{approvals.length}</span>
          <span className="pp-kpi-meta">{approvals.length > 0 ? "需人工确认后继续" : "当前无阻塞审批"}</span>
        </button>
        <button type="button" className="pp-kpi-card" onClick={() => onNavigate("team")}>
          <span className="pp-kpi-label">在编智能体</span>
          <span className="pp-kpi-value">{agents.length}</span>
          <span className="pp-kpi-meta">{activeRunCounts.total > 0 ? `${activeRunCounts.total} 个正在执行` : "全部待命就绪"}</span>
        </button>
        <button type="button" className="pp-kpi-card" onClick={() => onNavigate("tasks")}>
          <span className="pp-kpi-label">活跃目标</span>
          <span className="pp-kpi-value">{activeGoals.length}</span>
          <span className="pp-kpi-meta">累计 {goals.length} 个目标</span>
        </button>
      </div>

      <div className="pp-dashboard-columns">
        {/* Left: Approvals + Active Tasks */}
        <div className="pp-dashboard-col">
          <section className="pp-section">
            <div className="pp-section-head">
              <h2>需要你拍板</h2>
              <span className="pp-section-count">{approvals.length}</span>
            </div>
            {approvals.length === 0 ? (
              <div className="pp-empty-box">暂无待审批的高风险操作，AI 团队正在安全隔离区内自主推进。</div>
            ) : (
              <div className="pp-stack">
                {approvals.map((ap) => {
                  const agent = agentsById.get(ap.agentId);
                  return (
                    <Card key={ap.id} className="pp-card">
                      <div className="pp-card-head">
                        <span className="pp-card-title">{ap.title}</span>
                        <span className="pp-pill" data-tone="warn">{ap.actionKind}</span>
                      </div>
                      <div className="pp-card-meta">
                        发起者：{agent?.name ?? ap.agentId} · {formatShortTime(ap.createdAt)}
                      </div>
                      <div className="pp-card-actions">
                        <Button variant="filled" size="small" onClick={() => onResolveApproval(ap.id, "approved")}>批准执行</Button>
                        <Button variant="text" size="small" onClick={() => onResolveApproval(ap.id, "rejected")}>驳回</Button>
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </section>

          <section className="pp-section">
            <div className="pp-section-head">
              <h2>正在进行的任务</h2>
              <Button variant="text" size="small" onClick={() => onNavigate("tasks")}>查看全部 →</Button>
            </div>
            {activeTasks.length === 0 ? (
              <div className="pp-empty-box">当前没有运行中的任务，点击右上角「+ 派发任务」或使用全局闪派框下达指令。</div>
            ) : (
              <div className="pp-stack">
                {activeTasks.slice(0, 8).map((task) => {
                  const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                  const goal = task.goalId ? goalsById.get(task.goalId) : undefined;
                  return (
                    <button key={task.id} type="button" className="pp-task-row" onClick={() => onInspectTask(task.id)}>
                      <div className="pp-task-row-main">
                        <span className="pp-task-row-title">{task.title}</span>
                        <span className="pp-task-row-meta">
                          {assignee?.name ?? "通用助手"}
                          {goal ? ` · 目标「${goal.title}」` : ""}
                        </span>
                      </div>
                      <AgentTaskStatus status={task.status} mode={task.mode} />
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right: Team Live Status + Activity Feed */}
        <div className="pp-dashboard-col">
          <section className="pp-section">
            <div className="pp-section-head">
              <h2>团队实况</h2>
              <Button variant="text" size="small" onClick={() => onNavigate("team")}>组织管理 →</Button>
            </div>
            <div className="pp-stack">
              {agents.map((a) => {
                const p = providersById.get(a.runtimeProviderId);
                const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
                return (
                  <div key={a.id} className="pp-agent-mini-row">
                    <span className="pp-status-dot" data-state={busy ? "busy" : p?.available ? "ready" : "offline"} />
                    <div className="pp-agent-mini-info">
                      <div className="pp-agent-mini-name">
                        <span>{a.name}</span>
                        <span className="pp-muted">@{a.slug}</span>
                      </div>
                      <div className="pp-agent-mini-meta">
                        {a.roleTitle || a.description} · {p?.name ?? a.runtimeProviderId}
                      </div>
                    </div>
                    <div className="pp-agent-mini-actions">
                      <Button variant="text" size="small" onClick={() => onOpenAgentChat(a.id)}>对话</Button>
                      <Button variant="text" size="small" onClick={() => onOpenNewTask(a.id)}>派单</Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="pp-section">
            <div className="pp-section-head">
              <h2>最近活动流</h2>
              <span className="pp-section-count">{activity.length}</span>
            </div>
            {activity.length === 0 ? (
              <div className="pp-empty-box">尚无协作动态，派发首个任务后将在此实时记录执行与审校轨迹。</div>
            ) : (
              <div className="pp-activity-list">
                {activity.slice(0, 14).map((item) => {
                  const agent = item.agentId ? agentsById.get(item.agentId) : undefined;
                  return (
                    <div key={item.id} className="pp-activity-row"
                      onClick={() => { if (item.taskId) onInspectTask(item.taskId); }}
                      data-clickable={Boolean(item.taskId) || undefined}>
                      <span className="pp-activity-tag" data-kind={item.kind}>
                        {item.kind === "task" ? "任务" : item.kind === "approval" ? "审批" : item.kind === "review" ? "审校" : "协同"}
                      </span>
                      <div className="pp-activity-copy">
                        <div className="pp-activity-title">{item.title}</div>
                        <div className="pp-activity-meta">
                          {agent ? `${agent.name} · ` : ""}{item.status} · {formatShortTime(item.createdAt)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

export function GoalsTasksView({
  goals,
  tasks,
  agents,
  selectedTaskId,
  logsByRun,
  reviewsByTask,
  artifactsByTask,
  onSelectTask,
  onOpenNewGoal,
  onEditGoal,
  onToggleGoalStatus,
  onDeleteGoal,
  onOpenNewTask,
  onStopTask,
  onRetryTask,
  onLoadLogs,
  onLoadReviews,
  onOpenLink,
}: {
  goals: GoalRecord[];
  tasks: BackgroundTask[];
  agents: AgentProfile[];
  selectedTaskId: string | null;
  logsByRun: Record<string, CliLogEntry[]>;
  reviewsByTask: Record<string, TaskReview[]>;
  artifactsByTask: Record<string, Artifact[]>;
  onSelectTask: (id: string | null) => void;
  onOpenNewGoal: () => void;
  onEditGoal: (goal: GoalRecord) => void;
  onToggleGoalStatus: (goal: GoalRecord) => void;
  onDeleteGoal: (id: string) => void;
  onOpenNewTask: (assigneeId?: string, goalId?: string) => void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onLoadLogs: (runId: string) => void;
  onLoadReviews: (taskId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [selectedGoalId, setSelectedGoalId] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "completed" | "failed">("all");
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (selectedGoalId !== "all" && t.goalId !== selectedGoalId) return false;
      if (statusFilter === "active") return t.status === "running" || t.status === "queued";
      if (statusFilter === "completed") return t.status === "completed";
      if (statusFilter === "failed") return t.status === "failed" || t.status === "stopped" || t.status === "interrupted";
      return true;
    });
  }, [tasks, selectedGoalId, statusFilter]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? filteredTasks[0] ?? null,
    [tasks, selectedTaskId, filteredTasks],
  );

  return (
    <div className="pp-page pp-page-split">
      <div className="pp-page-main">
        <header className="pp-page-head">
          <div>
            <h1 className="pp-page-title">目标与任务</h1>
            <p className="pp-page-sub">以高层目标牵引多智能体任务流水线、依赖编排与交付审校</p>
          </div>
          <div className="pp-page-actions">
            <Button variant="capsule" size="small" onClick={onOpenNewGoal}>+ 新建目标</Button>
            <Button variant="filled" size="small"
              onClick={() => onOpenNewTask(undefined, selectedGoalId === "all" ? undefined : selectedGoalId)}>
              + 派发任务
            </Button>
          </div>
        </header>

        {/* Goals strip */}
        <section className="pp-goals-strip" aria-label="目标列表">
          <button type="button" className="pp-goal-card" data-selected={selectedGoalId === "all" || undefined}
            onClick={() => setSelectedGoalId("all")}>
            <div className="pp-goal-card-head">
              <span className="pp-goal-title">全部任务</span>
              <span className="pp-pill">{tasks.length}</span>
            </div>
            <div className="pp-goal-meta">跨所有目标与频道的全局任务视图</div>
          </button>
          {goals.map((g) => {
            const owner = g.ownerAgentId ? agentsById.get(g.ownerAgentId) : undefined;
            const pct = g.totalTasks > 0 ? Math.round((g.completedTasks / g.totalTasks) * 100) : 0;
            return (
              <div key={g.id} className="pp-goal-card" data-selected={selectedGoalId === g.id || undefined}
                onClick={() => setSelectedGoalId(g.id)}>
                <div className="pp-goal-card-head">
                  <span className="pp-goal-title">{g.title}</span>
                  <span className="pp-pill" data-tone={g.status === "completed" ? "positive" : g.status === "active" ? "accent" : undefined}>
                    {GOAL_STATUS_LABELS[g.status]}
                  </span>
                </div>
                <div className="pp-goal-progress">
                  <div className="pp-goal-progress-bar" style={{ width: `${pct}%` }} />
                </div>
                <div className="pp-goal-foot">
                  <span>{owner ? `负责：${owner.name}` : "未指派"} · {g.completedTasks}/{g.totalTasks} 完成</span>
                  <span className="pp-goal-ops" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="pp-inline-link" onClick={() => onToggleGoalStatus(g)}>
                      {g.status === "completed" ? "重启" : "完成"}
                    </button>
                    <button type="button" className="pp-inline-link" onClick={() => onEditGoal(g)}>编辑</button>
                    <button type="button" className="pp-inline-link" onClick={() => onDeleteGoal(g.id)}>删</button>
                  </span>
                </div>
              </div>
            );
          })}
        </section>

        {/* Filter bar */}
        <div className="pp-filter-row">
          <SegmentedCapsule aria-label="任务状态筛选">
            <Button variant="capsule" aria-pressed={statusFilter === "all"} onClick={() => setStatusFilter("all")}>全部</Button>
            <Button variant="capsule" aria-pressed={statusFilter === "active"} onClick={() => setStatusFilter("active")}>进行中</Button>
            <Button variant="capsule" aria-pressed={statusFilter === "completed"} onClick={() => setStatusFilter("completed")}>已完成</Button>
            <Button variant="capsule" aria-pressed={statusFilter === "failed"} onClick={() => setStatusFilter("failed")}>失败/停止</Button>
          </SegmentedCapsule>
          <span className="pp-muted">{filteredTasks.length} 项任务</span>
        </div>

        {/* Task List */}
        {filteredTasks.length === 0 ? (
          <div className="pp-empty-box">该筛选下暂无任务，点击右上角「+ 派发任务」分配给团队成员执行。</div>
        ) : (
          <div className="pp-stack">
            {filteredTasks.map((task) => {
              const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
              const reviewer = task.reviewerAgentId ? agentsById.get(task.reviewerAgentId) : undefined;
              const goal = task.goalId ? goalsById.get(task.goalId) : undefined;
              const active = selectedTask?.id === task.id;
              return (
                <button key={task.id} type="button" className="pp-task-row"
                  data-selected={active || undefined}
                  onClick={() => { setPreviewArtifact(null); onSelectTask(task.id); }}>
                  <div className="pp-task-row-main">
                    <span className="pp-task-row-title">{task.title}</span>
                    <span className="pp-task-row-meta">
                      {assignee?.name ?? "通用助手"}
                      {reviewer ? ` · 审校 ${reviewer.name} (${task.reviewRound ?? 0}/${task.maxReviewRounds ?? 3})` : ""}
                      {goal ? ` · 目标「${goal.title}」` : ""}
                      {" · "}{formatShortTime(task.updatedAt)}
                    </span>
                  </div>
                  <AgentTaskStatus status={task.status} mode={task.mode} />
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Right Task Inspector */}
      <aside className="pp-inspector" aria-label="任务详情">
        {previewArtifact ? (
          <div className="pp-inspector-inner">
            <div className="pp-inspector-head">
              <Button variant="text" size="small" onClick={() => setPreviewArtifact(null)}>← 返回任务详情</Button>
              <span className="pp-inspector-title">{previewArtifact.name}</span>
            </div>
            <AgentArtifactPreview key={previewArtifact.id} artifact={previewArtifact} onOpenLink={onOpenLink} />
          </div>
        ) : !selectedTask ? (
          <div className="pp-empty-box">选择左侧任意任务，即可检视指令说明、审校结论、CLI 实时日志与交付产物。</div>
        ) : (
          <div className="pp-inspector-inner">
            <div className="pp-inspector-head">
              <h2 className="pp-inspector-title">{selectedTask.title}</h2>
              <AgentTaskStatus status={selectedTask.status} mode={selectedTask.mode} />
            </div>
            <div className="pp-inspector-meta">
              <div>负责：{selectedTask.assigneeAgentId ? (agentsById.get(selectedTask.assigneeAgentId)?.name ?? selectedTask.assigneeAgentId) : "通用助手"}</div>
              {selectedTask.reviewerAgentId && (
                <div>审校：{agentsById.get(selectedTask.reviewerAgentId)?.name ?? selectedTask.reviewerAgentId}（第 {selectedTask.reviewRound ?? 0}/{selectedTask.maxReviewRounds ?? 3} 轮）</div>
              )}
              {selectedTask.goalId && goalsById.has(selectedTask.goalId) && (
                <div>所属目标：{goalsById.get(selectedTask.goalId)?.title}</div>
              )}
              {selectedTask.dependsOn && selectedTask.dependsOn.length > 0 && (
                <div>前置依赖：{selectedTask.dependsOn.length} 项任务</div>
              )}
            </div>

            <div className="pp-inspector-block">
              <div className="pp-inspector-label">任务指令</div>
              <div className="pp-inspector-text">{selectedTask.text}</div>
            </div>

            {selectedTask.result?.text && (
              <div className="pp-inspector-block">
                <div className="pp-inspector-label">交付摘要</div>
                <div className="pp-inspector-text">{selectedTask.result.text}</div>
              </div>
            )}

            {selectedTask.error && (
              <div className="pp-inspector-block">
                <div className="pp-inspector-label">错误信息</div>
                <div className="keyline-error-text">{selectedTask.error}</div>
              </div>
            )}

            <div className="pp-card-actions">
              {(selectedTask.status === "running" || selectedTask.status === "queued") && (
                <Button variant="text" size="small" onClick={() => onStopTask(selectedTask.id)}>停止任务</Button>
              )}
              {(selectedTask.status === "failed" || selectedTask.status === "stopped" || selectedTask.status === "interrupted") && (
                <Button variant="capsule" size="small" onClick={() => onRetryTask(selectedTask.id)}>重试任务</Button>
              )}
              {selectedTask.runId && (
                <Button variant="text" size="small" onClick={() => onLoadLogs(selectedTask.runId!)}>查看运行日志</Button>
              )}
              <Button variant="text" size="small" onClick={() => onLoadReviews(selectedTask.id)}>刷新审校记录</Button>
            </div>

            {(artifactsByTask[selectedTask.id] ?? []).length > 0 && (
              <div className="pp-inspector-block">
                <div className="pp-inspector-label">交付产物</div>
                <div className="pp-stack">
                  {(artifactsByTask[selectedTask.id] ?? []).map((art) => (
                    <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                  ))}
                </div>
              </div>
            )}

            {(reviewsByTask[selectedTask.id] ?? []).length > 0 && (
              <div className="pp-inspector-block">
                <div className="pp-inspector-label">审校记录</div>
                <div className="pp-stack">
                  {(reviewsByTask[selectedTask.id] ?? []).map((rv) => (
                    <div key={rv.id} className="pp-log-box">
                      <strong>第 {rv.round} 轮 · {rv.verdict}</strong>
                      {rv.summary && <div>{rv.summary}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {selectedTask.runId && (logsByRun[selectedTask.runId] ?? []).length > 0 && (
              <div className="pp-inspector-block">
                <div className="pp-inspector-label">执行日志</div>
                <pre className="pp-cli-log">
                  {(logsByRun[selectedTask.runId] ?? []).map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                </pre>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}

export function TeamOrgView({
  agents,
  providers,
  schedules,
  activeRunCounts,
  probing,
  cliFeedback,
  onDiscoverCli,
  onCreateAgent,
  onEditAgent,
  onOpenAgentChat,
  onOpenNewTask,
  onCreateSchedule,
  onToggleSchedule,
  onDeleteSchedule,
}: {
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  schedules: TaskSchedule[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  probing: boolean;
  cliFeedback: { tone: "success" | "error"; text: string } | null;
  onDiscoverCli: () => void;
  onCreateAgent: (provider?: RuntimeProviderRecord) => void;
  onEditAgent: (agent: AgentProfile) => void;
  onOpenAgentChat: (agentId: string) => void;
  onOpenNewTask: (agentId: string) => void;
  onCreateSchedule: () => void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
}) {
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  // Build 2-level Paperclip org chart (Leaders/Independent -> Direct Reports)
  const topLevel = useMemo(
    () => agents.filter((a) => !a.reportsToAgentId || !agentsById.has(a.reportsToAgentId)),
    [agents, agentsById],
  );
  const reportsByManager = useMemo(() => {
    const map = new Map<string, AgentProfile[]>();
    for (const a of agents) {
      if (a.reportsToAgentId && agentsById.has(a.reportsToAgentId)) {
        const list = map.get(a.reportsToAgentId) ?? [];
        list.push(a);
        map.set(a.reportsToAgentId, list);
      }
    }
    return map;
  }, [agents, agentsById]);

  const renderAgentCard = (a: AgentProfile, nested = false) => {
    const p = providersById.get(a.runtimeProviderId);
    const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
    const capLabel = a.extensionIds.includes("*")
      ? "全部能力"
      : `${a.extensionIds.length} 项能力`;
    const ruleSummary = a.contextRules?.enabled === false
      ? "随境路由已停用"
      : a.contextRules?.resources?.length
        ? `随境响应：${a.contextRules.resources.map((r) => RESOURCE_LABELS[r]).join(" · ")}`
        : "随境响应：通用";
    return (
      <Card key={a.id} className={`pp-org-card ${nested ? "pp-org-card-nested" : ""}`}>
        <div className="pp-card-head">
          <div className="pp-org-card-title-row">
            <span className="pp-status-dot" data-state={busy ? "busy" : p?.available ? "ready" : "offline"} />
            <span className="pp-card-title">{a.name}</span>
            <span className="pp-muted">@{a.slug}</span>
          </div>
          {a.roleTitle && <span className="pp-pill" data-tone="accent">{a.roleTitle}</span>}
        </div>
        {a.description && <div className="pp-card-desc">{a.description}</div>}
        <div className="pp-card-meta">
          执行器：{p?.name ?? a.runtimeProviderId} ({p?.available ? "就绪" : "未就绪"}) · {WORKSPACE_POLICY_LABELS[a.workspacePolicy]} · {capLabel}
        </div>
        <div className="pp-card-meta">{ruleSummary}</div>
        <div className="pp-card-actions">
          <Button variant="capsule" size="small" onClick={() => onEditAgent(a)}>编辑设定与规则</Button>
          <Button variant="text" size="small" onClick={() => onOpenAgentChat(a.id)}>对话</Button>
          <Button variant="text" size="small" onClick={() => onOpenNewTask(a.id)}>派发任务</Button>
        </div>
      </Card>
    );
  };

  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div>
          <h1 className="pp-page-title">团队与执行器</h1>
          <p className="pp-page-sub">管理 AI 组织结构、汇报关系、随境资源路由规则与本机 CLI 执行引擎</p>
        </div>
        <div className="pp-page-actions">
          <Button variant="capsule" size="small" disabled={probing} onClick={onDiscoverCli}>
            {probing ? "扫描中…" : "扫描本地 CLI"}
          </Button>
          <Button variant="filled" size="small" onClick={() => onCreateAgent()}>+ 新建智能体</Button>
        </div>
      </header>

      {cliFeedback && (
        <div className="pp-feedback-banner" data-tone={cliFeedback.tone}>{cliFeedback.text}</div>
      )}

      {/* Local Runtime Providers */}
      <section className="pp-section">
        <div className="pp-section-head">
          <h2>执行引擎 ({providers.filter((p) => p.available).length}/{providers.length} 可用)</h2>
        </div>
        <div className="pp-runtime-grid">
          {providers.map((p) => (
            <div key={p.id} className="pp-runtime-card">
              <div className="pp-card-head">
                <span className="pp-org-card-title-row">
                  <span className="pp-status-dot" data-state={p.available ? "ready" : "offline"} />
                  <span className="pp-card-title">{p.name}</span>
                </span>
                <span className="pp-pill" data-tone={p.available ? "positive" : undefined}>{p.available ? "就绪" : "未就绪"}</span>
              </div>
              <div className="pp-card-meta">
                {p.kind === "builtin_api" ? "Keyline 内置模型服务" : [p.detectedVersion, p.command].filter(Boolean).join(" · ") || "本地执行器"}
              </div>
              {p.available && (
                <div className="pp-card-actions">
                  <Button variant="text" size="small" onClick={() => onCreateAgent(p)}>以此引擎新建角色</Button>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Org Hierarchy */}
      <section className="pp-section">
        <div className="pp-section-head">
          <h2>组织架构 ({agents.length})</h2>
        </div>
        <div className="pp-org-tree">
          {topLevel.map((manager) => {
            const reports = reportsByManager.get(manager.id) ?? [];
            return (
              <div key={manager.id} className="pp-org-branch">
                {renderAgentCard(manager, false)}
                {reports.length > 0 && (
                  <div className="pp-org-children">
                    {reports.map((member) => renderAgentCard(member, true))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Heartbeats / Schedules */}
      <section className="pp-section">
        <div className="pp-section-head">
          <h2>定时巡检 / 心跳值守 ({schedules.length})</h2>
          <Button variant="capsule" size="small" onClick={onCreateSchedule}>+ 新建巡检</Button>
        </div>
        {schedules.length === 0 ? (
          <div className="pp-empty-box">暂无定时巡检任务，可为任意智能体配置每日/每周自动值守（如代码体检、日程总结、信息整理）。</div>
        ) : (
          <div className="pp-stack">
            {schedules.map((s) => {
              const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
              return (
                <Card key={s.id} className="pp-card">
                  <div className="pp-card-head">
                    <span className="pp-card-title">{s.title}</span>
                    <span className="pp-pill" data-tone={s.enabled ? "positive" : undefined}>
                      {CADENCE_LABELS[s.cadence]} · {s.enabled ? "运行中" : "已暂停"}
                    </span>
                  </div>
                  <div className="pp-card-meta">
                    执行角色：{target?.name ?? "通用助手"}
                    {s.nextAt ? ` · 下次执行 ${new Date(s.nextAt).toLocaleString("zh-CN")}` : ""}
                  </div>
                  <div className="pp-card-actions">
                    <Button variant="text" size="small" onClick={() => onToggleSchedule(s.id, !s.enabled)}>
                      {s.enabled ? "暂停" : "启用"}
                    </Button>
                    <Button variant="text" size="small" onClick={() => onDeleteSchedule(s.id)}>删除</Button>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function CapabilitiesView({
  capabilities,
  agents,
  onToggleEnabled,
  onToggleAgentAccess,
  onImportCapability,
}: {
  capabilities: CapabilityItem[];
  agents: AgentProfile[];
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onToggleAgentAccess: (agent: AgentProfile, extensionId: string, grant: boolean) => void;
  onImportCapability: () => void;
}) {
  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div>
          <h1 className="pp-page-title">能力连接器</h1>
          <p className="pp-page-sub">原 Keyline 桌面小工具已内嵌为 Agent 可调用的底层能力，在此统一控制启停与各角色授权</p>
        </div>
        <div className="pp-page-actions">
          <Button variant="capsule" size="small" onClick={onImportCapability}>导入能力包…</Button>
          <Button variant="text" size="small" onClick={() => { void invoke("show_settings").catch(() => {}); }}>系统设置</Button>
        </div>
      </header>

      {capabilities.length === 0 ? (
        <div className="pp-empty-box">未检测到已安装的桌面能力连接器。</div>
      ) : (
        <div className="pp-cap-grid">
          {capabilities.map((cap) => {
            const risky = cap.requiresApproval || RISKY_EXTENSION_IDS.has(cap.id);
            return (
              <Card key={cap.id} className="pp-cap-card" data-disabled={!cap.enabled || undefined}>
                <div className="pp-cap-head">
                  <div className="pp-cap-id-row">
                    <span className="pp-cap-icon" aria-hidden="true">
                      <ExtensionIcon dataUrl={cap.iconDataUrl} />
                    </span>
                    <div className="pp-cap-titles">
                      <span className="pp-card-title">{cap.title}</span>
                      <span className="pp-muted">{cap.id}</span>
                    </div>
                  </div>
                  <div className="pp-cap-head-right">
                    {risky && <span className="pp-pill" data-tone="warn">写入需审批</span>}
                    <Button variant={cap.enabled ? "capsule" : "text"} size="small"
                      onClick={() => onToggleEnabled(cap.id, !cap.enabled)}>
                      {cap.enabled ? "已启用" : "已停用"}
                    </Button>
                  </div>
                </div>

                <div className="pp-cap-grants">
                  <span className="pp-cap-grants-label">授权调用角色：</span>
                  <div className="pp-cap-chips">
                    {agents.map((a) => {
                      const wildcard = a.extensionIds.includes("*");
                      const granted = wildcard || a.extensionIds.includes(cap.id);
                      return (
                        <button key={a.id} type="button" className="pp-grant-chip"
                          data-granted={granted || undefined}
                          disabled={!cap.enabled}
                          title={wildcard ? `${a.name} 当前拥有全部能力权限，点击将改为显式授权` : `点击切换 ${a.name} 的调用权限`}
                          onClick={() => onToggleAgentAccess(a, cap.id, !granted)}>
                          {granted ? "✓ " : ""}{a.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
