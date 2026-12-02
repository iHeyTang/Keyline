import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ActionCapsule, Button, Card, Modal, SegmentedCapsule, Switch, Tooltip,
} from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentProfile, ApprovalRequest, Artifact, BackgroundTask,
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

const WORKSPACE_POLICY_SHORT: Record<WorkspacePolicy, string> = {
  isolated_dir: "自动隔离",
  git_worktree: "自动隔离",
  shared: "直写目录",
};

const GOAL_STATUS_LABELS: Record<GoalRecord["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  completed: "已完成",
  archived: "已归档",
};

const CADENCE_LABELS: Record<TaskSchedule["cadence"], string> = {
  once: "单次",
  daily: "每日",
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
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function agentCode(agent: AgentProfile): string {
  const slug = agent.slug.replace(/[^a-z0-9]/gi, "").toUpperCase();
  if (slug === "COORDINATOR") return "PM";
  if (slug === "CODER") return "RD";
  if (slug === "REVIEWER") return "QA";
  if (slug === "GENERAL") return "AI";
  if (slug === "VIDEO") return "VD";
  if (slug === "PPT") return "PT";
  return slug.slice(0, 2) || "AG";
}

function runtimeShortLabel(provider?: RuntimeProviderRecord): string {
  if (!provider) return "API";
  if (provider.kind === "builtin_api") return "API";
  if (provider.preset === "codex") return "CODEX";
  if (provider.preset === "claude") return "CLAUDE";
  if (provider.preset === "gemini") return "GEMINI";
  return provider.name.slice(0, 8).toUpperCase();
}

function AgentCapsule({ agent, state }: { agent: AgentProfile; state: "busy" | "ready" | "offline" }) {
  return (
    <span className="pp-agent-capsule" data-state={state} aria-hidden="true">
      <span className="pp-dot" data-state={state} />
      <span>{agentCode(agent)}</span>
    </span>
  );
}

/* ============================================================================
   1. Dashboard View — Paperclip Telemetry Strip + Hairline Control Cards
   ============================================================================ */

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
        <div className="pp-page-head-copy">
          <h1 className="pp-page-title">总览</h1>
          <p className="pp-page-sub">全局追踪目标推进、任务执行、高风险审批与团队在线状态</p>
        </div>
        <div className="pp-page-actions">
          <ActionCapsule role="group" aria-label="快捷创建">
            <Button variant="capsule" onClick={onOpenNewGoal}>新建目标</Button>
            <Button variant="filled" onClick={() => onOpenNewTask()}>+ 派发任务</Button>
          </ActionCapsule>
        </div>
      </header>

      {/* Unified Paperclip KPI Telemetry Bar */}
      <Card className="pp-kpi-strip">
        <button type="button" className="pp-kpi-cell" onClick={() => onNavigate("tasks")}>
          <span className="pp-kpi-label">活跃任务</span>
          <span className="pp-kpi-value" data-tone={activeTasks.length > 0 ? "accent" : undefined}>
            {activeTasks.length}
          </span>
          <span className="pp-kpi-meta">共 {tasks.length} 项记录</span>
        </button>
        <button type="button" className="pp-kpi-cell" onClick={() => onNavigate("dashboard")}>
          <span className="pp-kpi-label">待你审批</span>
          <span className="pp-kpi-value" data-tone={approvals.length > 0 ? "warn" : undefined}>
            {approvals.length}
          </span>
          <span className="pp-kpi-meta">{approvals.length > 0 ? "需要人工拍板" : "无阻塞审批"}</span>
        </button>
        <button type="button" className="pp-kpi-cell" onClick={() => onNavigate("team")}>
          <span className="pp-kpi-label">在编团队</span>
          <span className="pp-kpi-value">{agents.length}</span>
          <span className="pp-kpi-meta">
            {activeRunCounts.total > 0 ? `${activeRunCounts.total} 个执行中` : "全部待命就绪"}
          </span>
        </button>
        <button type="button" className="pp-kpi-cell" onClick={() => onNavigate("tasks")}>
          <span className="pp-kpi-label">进行中目标</span>
          <span className="pp-kpi-value">{activeGoals.length}</span>
          <span className="pp-kpi-meta">累计 {goals.length} 个目标</span>
        </button>
      </Card>

      <div className="pp-dashboard-columns">
        {/* Left: Governance Queue + Active Tasks */}
        <div className="pp-dashboard-col">
          <section className="pp-section">
            <div className="pp-section-head">
              <h2>审批队列</h2>
              <span className="pp-section-meta">{approvals.length}</span>
            </div>
            <Card className="pp-list-card">
              {approvals.length === 0 ? (
                <div className="pp-empty-card">
                  暂无待审批的高风险写入，团队正在安全隔离区自主推进。
                </div>
              ) : (
                approvals.map((ap) => {
                  const agent = agentsById.get(ap.agentId);
                  return (
                    <div key={ap.id} className="pp-list-row">
                      <span className="pp-dot" data-state="warn" />
                      <div className="pp-list-row-main">
                        <span className="pp-list-row-title">{ap.title}</span>
                        <span className="pp-list-row-sub">
                          {agent?.name ?? ap.agentId} · {ap.actionKind} · {formatShortTime(ap.createdAt)}
                        </span>
                      </div>
                      <div className="pp-list-row-trail">
                        <ActionCapsule>
                          <Button variant="filled" onClick={() => onResolveApproval(ap.id, "approved")}>批准</Button>
                          <Button variant="capsule" onClick={() => onResolveApproval(ap.id, "rejected")}>驳回</Button>
                        </ActionCapsule>
                      </div>
                    </div>
                  );
                })
              )}
            </Card>
          </section>

          <section className="pp-section">
            <div className="pp-section-head">
              <h2>运行与排队任务</h2>
              <Button variant="text" onClick={() => onNavigate("tasks")}>全部任务 →</Button>
            </div>
            <Card className="pp-list-card">
              {activeTasks.length === 0 ? (
                <div className="pp-empty-card">
                  当前没有运行中的任务，点击右上角「+ 派发任务」或使用全局闪派框快速下达指令。
                </div>
              ) : (
                activeTasks.slice(0, 8).map((task) => {
                  const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                  const goal = task.goalId ? goalsById.get(task.goalId) : undefined;
                  return (
                    <button key={task.id} type="button" className="pp-list-row"
                      onClick={() => onInspectTask(task.id)}>
                      <span className="pp-dot" data-state={task.status === "running" ? "busy" : "ready"} />
                      <div className="pp-list-row-main">
                        <span className="pp-list-row-title">{task.title}</span>
                        <span className="pp-list-row-sub">
                          {assignee ? `@${assignee.slug}` : "通用助手"}
                          {goal ? ` · ${goal.title}` : ""}
                        </span>
                      </div>
                      <div className="pp-list-row-trail">
                        <AgentTaskStatus status={task.status} />
                        <span className="pp-mono">{formatShortTime(task.updatedAt)}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </Card>
          </section>
        </div>

        {/* Right: Live Team Status + Activity Feed */}
        <div className="pp-dashboard-col">
          <section className="pp-section">
            <div className="pp-section-head">
              <h2>团队状态</h2>
              <Button variant="text" onClick={() => onNavigate("team")}>管理团队 →</Button>
            </div>
            <Card className="pp-list-card">
              {agents.map((a) => {
                const p = providersById.get(a.runtimeProviderId);
                const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
                const state: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
                return (
                  <button key={a.id} type="button" className="pp-list-row"
                    onClick={() => onOpenAgentChat(a.id)}>
                    <AgentCapsule agent={a} state={state} />
                    <div className="pp-list-row-main">
                      <span className="pp-list-row-title">{a.name}</span>
                      <span className="pp-list-row-sub">
                        {a.roleTitle ?? `@${a.slug}`} · {runtimeShortLabel(p)}
                      </span>
                    </div>
                    <div className="pp-list-row-trail">
                      <span className="pp-tag" data-tone={busy ? "accent" : p?.available ? "positive" : undefined}>
                        {busy ? "执行中" : p?.available ? "待命" : "离线"}
                      </span>
                    </div>
                  </button>
                );
              })}
            </Card>
          </section>

          <section className="pp-section">
            <div className="pp-section-head">
              <h2>实时动态</h2>
              <span className="pp-section-meta">{activity.length}</span>
            </div>
            <Card className="pp-list-card">
              {activity.length === 0 ? (
                <div className="pp-empty-card">派发第一条任务后，所有执行、审校与审批动态将在此实时记录。</div>
              ) : (
                activity.slice(0, 10).map((item) => (
                  <div key={item.id} className="pp-activity-row">
                    <span className="pp-dot" data-state={item.kind === "approval" ? "warn" : item.kind === "review" ? "ready" : "busy"} />
                    <div className="pp-activity-body">
                      <span className="pp-activity-title">{item.title}</span>
                      {item.detail && <span className="pp-activity-detail">{item.detail}</span>}
                    </div>
                    <span className="pp-activity-time">{formatShortTime(item.createdAt)}</span>
                  </div>
                ))
              )}
            </Card>
          </section>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
   2. Goals & Tasks View — Progress Cards + Linear/Paperclip Split Inspector
   ============================================================================ */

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
  onSelectTask: (taskId: string | null) => void;
  onOpenNewGoal: () => void;
  onEditGoal: (goal: GoalRecord) => void;
  onToggleGoalStatus: (goal: GoalRecord) => void;
  onDeleteGoal: (goalId: string) => void;
  onOpenNewTask: (assigneeId?: string, goalId?: string) => void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onLoadLogs: (runId: string) => void;
  onLoadReviews: (taskId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "completed" | "failed">("all");
  const [goalFilter, setGoalFilter] = useState<string>("all");
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);

  const filteredTasks = useMemo(() => tasks.filter((t) => {
    if (goalFilter !== "all" && t.goalId !== goalFilter) return false;
    if (statusFilter === "active") return t.status === "running" || t.status === "queued";
    if (statusFilter === "completed") return t.status === "completed";
    if (statusFilter === "failed") return t.status === "failed" || t.status === "stopped" || t.status === "interrupted";
    return true;
  }), [tasks, statusFilter, goalFilter]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? filteredTasks[0] ?? null,
    [tasks, selectedTaskId, filteredTasks],
  );

  const selectedLogs = selectedTask?.runId ? logsByRun[selectedTask.runId] : undefined;
  const selectedReviews = selectedTask ? reviewsByTask[selectedTask.id] : undefined;

  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div className="pp-page-head-copy">
          <h1 className="pp-page-title">目标与任务</h1>
          <p className="pp-page-sub">按目标追踪交付进度，实时检查任务依赖、审校历史与运行产物</p>
        </div>
        <div className="pp-page-actions">
          <ActionCapsule role="group" aria-label="目标与任务操作">
            <Button variant="capsule" onClick={onOpenNewGoal}>新建目标</Button>
            <Button variant="filled"
              onClick={() => onOpenNewTask(undefined, goalFilter !== "all" ? goalFilter : undefined)}>
              + 派发任务
            </Button>
          </ActionCapsule>
        </div>
      </header>

      {/* Goals Strip */}
      <section className="pp-section">
        <div className="pp-section-head">
          <h2>目标进度</h2>
          {goalFilter !== "all" && (
            <Button variant="text" onClick={() => setGoalFilter("all")}>显示全部目标</Button>
          )}
        </div>
        {goals.length === 0 ? (
          <Card className="pp-empty-card">
            还没有设定目标。点击右上角「新建目标」把多个任务归组到同一个交付目标下。
          </Card>
        ) : (
          <div className="pp-goals-strip">
            {goals.map((g) => {
              const owner = g.ownerAgentId ? agentsById.get(g.ownerAgentId) : undefined;
              const pct = g.totalTasks > 0 ? Math.round((g.completedTasks / g.totalTasks) * 100) : 0;
              const selected = goalFilter === g.id;
              return (
                <Card key={g.id} className="pp-goal-card" data-selected={selected || undefined}
                  onClick={() => setGoalFilter(selected ? "all" : g.id)}>
                  <div className="pp-goal-head">
                    <span className="pp-goal-title">{g.title}</span>
                    <span className="pp-tag" data-tone={g.status === "completed" ? "positive" : "accent"}>
                      {GOAL_STATUS_LABELS[g.status]}
                    </span>
                  </div>
                  {g.description && <div className="pp-goal-desc">{g.description}</div>}
                  <div className="pp-progress-bar" aria-label={`进度 ${pct}%`}>
                    <div className="pp-progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="pp-goal-foot">
                    <span className="pp-mono">
                      {g.completedTasks}/{g.totalTasks} · {owner ? `@${owner.slug}` : "未指派"}
                    </span>
                    <ActionCapsule onClick={(e) => e.stopPropagation()}>
                      <Button variant="capsule" onClick={() => onEditGoal(g)}>编辑</Button>
                      <Button variant="capsule" onClick={() => onToggleGoalStatus(g)}>
                        {g.status === "completed" ? "重启" : "完成"}
                      </Button>
                      <Button variant="capsule" data-destructive="" onClick={() => onDeleteGoal(g.id)}>删除</Button>
                    </ActionCapsule>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      {/* Split View: Task List + Sticky Task Inspector */}
      <section className="pp-tasks-split">
        <div className="pp-tasks-main">
          <div className="pp-tasks-toolbar">
            <SegmentedCapsule aria-label="按任务状态筛选">
              {([
                ["all", "全部"],
                ["active", "进行中"],
                ["completed", "已完成"],
                ["failed", "失败/停止"],
              ] as const).map(([key, label]) => (
                <Button key={key} variant="capsule" aria-pressed={statusFilter === key}
                  onClick={() => setStatusFilter(key)}>
                  {label}
                </Button>
              ))}
            </SegmentedCapsule>
            <span className="pp-section-meta">{filteredTasks.length} 项</span>
          </div>

          <Card className="pp-list-card">
            {filteredTasks.length === 0 ? (
              <div className="pp-empty-card">当前筛选条件下暂无任务记录。</div>
            ) : (
              filteredTasks.map((task) => {
                const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                const goal = task.goalId ? goalsById.get(task.goalId) : undefined;
                const isSelected = selectedTask?.id === task.id;
                const dotState = task.status === "running" ? "busy"
                  : task.status === "completed" ? "ready"
                  : task.status === "failed" ? "error" : "warn";
                return (
                  <button key={task.id} type="button" className="pp-list-row"
                    aria-selected={isSelected}
                    onClick={() => {
                      onSelectTask(task.id);
                      if (task.runId && !logsByRun[task.runId]) onLoadLogs(task.runId);
                      if (!reviewsByTask[task.id]) onLoadReviews(task.id);
                    }}>
                    <span className="pp-dot" data-state={dotState} />
                    <div className="pp-list-row-main">
                      <span className="pp-list-row-title">{task.title}</span>
                      <span className="pp-list-row-sub">
                        {assignee ? `${assignee.name} (@${assignee.slug})` : "通用助手"}
                        {goal ? ` · ${goal.title}` : ""}
                        {task.dependsOn?.length ? ` · ${task.dependsOn.length} 项前置` : ""}
                      </span>
                    </div>
                    <div className="pp-list-row-trail">
                      <AgentTaskStatus status={task.status} />
                      <span className="pp-mono">{formatShortTime(task.updatedAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
          </Card>
        </div>

        {/* Sticky Paperclip Inspector */}
        <Card layer="raised" className="pp-inspector">
          {!selectedTask ? (
            <div className="pp-empty-card">点击左侧任意任务查看指令、审校记录、运行日志与交付产物。</div>
          ) : (
            <>
              <div className="pp-inspector-head">
                <h3 className="pp-inspector-title">{selectedTask.title}</h3>
                <AgentTaskStatus status={selectedTask.status} />
              </div>

              <div className="pp-inspector-kv">
                <div className="pp-kv-item">
                  <span className="pp-kv-key">负责人</span>
                  <span className="pp-kv-val">
                    {selectedTask.assigneeAgentId
                      ? (agentsById.get(selectedTask.assigneeAgentId)?.name ?? selectedTask.assigneeAgentId)
                      : "通用助手"}
                  </span>
                </div>
                <div className="pp-kv-item">
                  <span className="pp-kv-key">审校人</span>
                  <span className="pp-kv-val">
                    {selectedTask.reviewerAgentId
                      ? (agentsById.get(selectedTask.reviewerAgentId)?.name ?? selectedTask.reviewerAgentId)
                      : "无"}
                  </span>
                </div>
                <div className="pp-kv-item">
                  <span className="pp-kv-key">所属目标</span>
                  <span className="pp-kv-val">
                    {selectedTask.goalId ? (goalsById.get(selectedTask.goalId)?.title ?? "—") : "未归组"}
                  </span>
                </div>
                <div className="pp-kv-item">
                  <span className="pp-kv-key">前置依赖</span>
                  <span className="pp-kv-val">
                    {selectedTask.dependsOn?.length ? `${selectedTask.dependsOn.length} 项` : "无"}
                  </span>
                </div>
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

              <ActionCapsule role="group" aria-label="任务控制">
                {(selectedTask.status === "running" || selectedTask.status === "queued") && (
                  <Button variant="capsule" data-destructive="" onClick={() => onStopTask(selectedTask.id)}>停止</Button>
                )}
                {(selectedTask.status === "failed" || selectedTask.status === "stopped" || selectedTask.status === "interrupted") && (
                  <Button variant="filled" onClick={() => onRetryTask(selectedTask.id)}>重试</Button>
                )}
                {selectedTask.runId && (
                  <Button variant="capsule" onClick={() => onLoadLogs(selectedTask.runId!)}>运行日志</Button>
                )}
                <Button variant="capsule" onClick={() => onLoadReviews(selectedTask.id)}>审校记录</Button>
              </ActionCapsule>

              {(artifactsByTask[selectedTask.id] ?? []).length > 0 && (
                <div className="pp-inspector-block">
                  <div className="pp-inspector-label">交付产物</div>
                  {(artifactsByTask[selectedTask.id] ?? []).map((art) => (
                    <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                  ))}
                </div>
              )}

              {selectedReviews && selectedReviews.length > 0 && (
                <div className="pp-inspector-block">
                  <div className="pp-inspector-label">审校历史 ({selectedReviews.length})</div>
                  {selectedReviews.map((rev) => (
                    <div key={rev.id} className="pp-review-item">
                      <div className="pp-goal-head">
                        <span className="pp-mono">第 {rev.round} 轮 · {rev.verdict}</span>
                        <span className="pp-mono">{formatShortTime(rev.createdAt)}</span>
                      </div>
                      {rev.summary && <div className="pp-inspector-text">{rev.summary}</div>}
                    </div>
                  ))}
                </div>
              )}

              {selectedLogs && selectedLogs.length > 0 && (
                <div className="pp-inspector-block">
                  <div className="pp-inspector-label">CLI 实时日志 ({selectedLogs.length})</div>
                  <pre className="pp-log-box">
                    {selectedLogs.slice(-60).map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                  </pre>
                </div>
              )}
            </>
          )}
        </Card>
      </section>

      <Modal open={Boolean(previewArtifact)} title={previewArtifact?.name ?? ""}
        onCancel={() => setPreviewArtifact(null)}>
        {previewArtifact && <AgentArtifactPreview artifact={previewArtifact} onOpenLink={onOpenLink} />}
      </Modal>
    </div>
  );
}

/* ============================================================================
   3. Team & Org Chart View — Compact Runtime Strip + Paperclip Tree + Heartbeats
   ============================================================================ */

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
  const [teamTab, setTeamTab] = useState<"org" | "heartbeats">("org");
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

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

  const renderAgentCard = (a: AgentProfile) => {
    const p = providersById.get(a.runtimeProviderId);
    const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
    const state: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
    const capLabel = a.extensionIds.includes("*") ? "全能力" : `${a.extensionIds.length} 能力`;
    const routeLabel = a.contextRules?.enabled === false
      ? "随境停用"
      : a.contextRules?.resources?.length
        ? a.contextRules.resources.map((r) => RESOURCE_LABELS[r]).join(" · ")
        : "全资源通用";

    return (
      <Card key={a.id} className="pp-org-card">
        <div className="pp-org-card-top">
          <div className="pp-org-identity">
            <AgentCapsule agent={a} state={state} />
            <div className="pp-org-name-wrap">
              <span className="pp-org-name">{a.name}</span>
              <span className="pp-mono">@{a.slug}</span>
            </div>
          </div>
          {a.roleTitle && <span className="pp-tag">{a.roleTitle}</span>}
        </div>

        {a.description && <div className="pp-org-desc">{a.description}</div>}

        <div className="pp-org-specs">
          <span className="pp-spec-chip">{runtimeShortLabel(p)}</span>
          <span className="pp-spec-chip">{WORKSPACE_POLICY_SHORT[a.workspacePolicy]}</span>
          <span className="pp-spec-chip">{capLabel}</span>
        </div>

        <div className="pp-org-foot">
          <span className="pp-org-route" title={`右键随境响应：${routeLabel}`}>
            随境 · {routeLabel}
          </span>
          <ActionCapsule role="group" aria-label={`${a.name} 快捷操作`}>
            <Button variant="capsule" onClick={() => onOpenAgentChat(a.id)}>对话</Button>
            <Button variant="capsule" onClick={() => onOpenNewTask(a.id)}>派单</Button>
            <Button variant="capsule" onClick={() => onEditAgent(a)}>配置</Button>
          </ActionCapsule>
        </div>
      </Card>
    );
  };

  const readyCount = providers.filter((p) => p.available).length;

  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div className="pp-page-head-copy">
          <h1 className="pp-page-title">团队与执行器</h1>
          <p className="pp-page-sub">组织汇报关系、右键资源路由规则、本机 CLI 执行引擎与心跳值守</p>
        </div>
        <div className="pp-page-actions">
          <ActionCapsule role="group" aria-label="团队操作">
            <Button variant="capsule" disabled={probing} onClick={onDiscoverCli}>
              {probing ? "扫描中…" : "扫描本机 CLI"}
            </Button>
            <Button variant="filled" onClick={() => onCreateAgent()}>+ 新建智能体</Button>
          </ActionCapsule>
        </div>
      </header>

      {cliFeedback && (
        <div className="pp-feedback-banner" data-tone={cliFeedback.tone}>{cliFeedback.text}</div>
      )}

      {/* Sleek Unified Runtime Strip (replaces bulky square boxes) */}
      <section className="pp-section">
        <div className="pp-section-head">
          <h2>执行引擎</h2>
          <span className="pp-section-meta">{readyCount}/{providers.length} 就绪</span>
        </div>
        <Card className="pp-runtime-strip">
          {providers.map((p) => (
            <div key={p.id} className="pp-runtime-cell">
              <div className="pp-runtime-copy">
                <div className="pp-runtime-name">
                  <span className="pp-dot" data-state={p.available ? "ready" : "offline"} />
                  <span>{p.name}</span>
                </div>
                <div className="pp-runtime-detail" title={p.command ?? undefined}>
                  {p.kind === "builtin_api"
                    ? "Keyline 内置 API"
                    : [p.detectedVersion, p.command].filter(Boolean).join(" · ") || "未检测到"}
                </div>
              </div>
              {p.available && (
                <Tooltip content={`使用 ${p.name} 新建智能体`}
                  renderAnchor={(props) => (
                    <Button {...props} variant="glass" iconOnly size="small"
                      aria-label={`使用 ${p.name} 新建智能体`}
                      onClick={() => onCreateAgent(p)}>
                      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                        <path d="M6 2.2v7.6M2.2 6h7.6" />
                      </svg>
                    </Button>
                  )} />
              )}
            </div>
          ))}
        </Card>
      </section>

      {/* Segmented Liquid Glass Tab Switcher: Org Chart | Heartbeats */}
      <div className="pp-tasks-toolbar">
        <SegmentedCapsule aria-label="团队视图切换">
          <Button variant="capsule" aria-pressed={teamTab === "org"} onClick={() => setTeamTab("org")}>
            组织架构 ({agents.length})
          </Button>
          <Button variant="capsule" aria-pressed={teamTab === "heartbeats"} onClick={() => setTeamTab("heartbeats")}>
            定时心跳 ({schedules.length})
          </Button>
        </SegmentedCapsule>
        {teamTab === "heartbeats" && (
          <Button variant="glass" onClick={onCreateSchedule}>+ 新建巡检</Button>
        )}
      </div>

      {teamTab === "org" ? (
        <section className="pp-org-tree" aria-label="AI 团队组织架构">
          {topLevel.map((manager) => {
            const reports = reportsByManager.get(manager.id) ?? [];
            return (
              <div key={manager.id} className="pp-org-branch">
                {renderAgentCard(manager)}
                {reports.length > 0 && (
                  <div className="pp-org-children">
                    {reports.map((member) => (
                      <div key={member.id} className="pp-org-child-wrap">
                        {renderAgentCard(member)}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ) : (
        <Card className="pp-list-card">
          {schedules.length === 0 ? (
            <div className="pp-empty-card">
              暂无定时巡检心跳。点击右上角「+ 新建巡检」为任意智能体配置每日/每周自动值守。
            </div>
          ) : (
            schedules.map((s) => {
              const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
              return (
                <div key={s.id} className="pp-list-row">
                  <span className="pp-dot" data-state={s.enabled ? "ready" : "offline"} />
                  <div className="pp-list-row-main">
                    <span className="pp-list-row-title">{s.title}</span>
                    <span className="pp-list-row-sub">
                      {CADENCE_LABELS[s.cadence]} · {target ? `${target.name} (@${target.slug})` : "通用助手"}
                      {s.nextAt ? ` · 下次 ${new Date(s.nextAt).toLocaleString("zh-CN")}` : ""}
                    </span>
                  </div>
                  <div className="pp-list-row-trail">
                    <Switch checked={s.enabled} aria-label={`启停 ${s.title}`}
                      onChange={(e) => onToggleSchedule(s.id, e.target.checked)} />
                    <Button variant="text" data-destructive="" onClick={() => onDeleteSchedule(s.id)}>删除</Button>
                  </div>
                </div>
              );
            })
          )}
        </Card>
      )}
    </div>
  );
}

/* ============================================================================
   4. Capabilities Connector View — Keyline Native Switch + Extension Artwork
   ============================================================================ */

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
  const enabledCount = capabilities.filter((c) => c.enabled).length;

  return (
    <div className="pp-page">
      <header className="pp-page-head">
        <div className="pp-page-head-copy">
          <h1 className="pp-page-title">能力连接器</h1>
          <p className="pp-page-sub">
            所有 Keyline 本地能力已内嵌为 Agent 底层工具，共 {enabledCount}/{capabilities.length} 项启用
          </p>
        </div>
        <div className="pp-page-actions">
          <ActionCapsule role="group" aria-label="能力连接器操作">
            <Button variant="capsule" onClick={onImportCapability}>导入能力包…</Button>
            <Button variant="capsule" onClick={() => { void invoke("show_settings").catch(() => {}); }}>
              系统设置
            </Button>
          </ActionCapsule>
        </div>
      </header>

      {capabilities.length === 0 ? (
        <Card className="pp-empty-card">未检测到已安装的桌面能力连接器。</Card>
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
                      <span className="pp-cap-title">{cap.title}</span>
                      <span className="pp-mono">{cap.id}</span>
                    </div>
                  </div>
                  <div className="pp-cap-controls">
                    {risky && <span className="pp-tag" data-tone="warn">写入需审批</span>}
                    <Switch checked={cap.enabled} aria-label={`启用 ${cap.title}`}
                      onChange={(e) => onToggleEnabled(cap.id, e.target.checked)} />
                  </div>
                </div>

                <div className="pp-cap-grants">
                  {agents.map((a) => {
                    const wildcard = a.extensionIds.includes("*");
                    const granted = wildcard || a.extensionIds.includes(cap.id);
                    return (
                      <button key={a.id} type="button" className="pp-grant-chip"
                        data-granted={granted || undefined}
                        disabled={!cap.enabled}
                        title={wildcard ? `${a.name} 当前拥有全部能力权限，点击切换为按需显式授权` : `点击切换 ${a.name} 调用权限`}
                        onClick={() => onToggleAgentAccess(a, cap.id, !granted)}>
                        {granted ? "✓ " : ""}{a.name}
                      </button>
                    );
                  })}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
