import { Fragment, useMemo, useState, type FormEvent, type RefObject } from "react";
import { Button, Modal, SegmentedCapsule, Switch } from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact, BackgroundTask,
  GoalRecord, RuntimeProviderRecord, TaskReview, TaskSchedule, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { AgentPreferences } from "../settings/AgentPreferences";
import { AiPreferences, ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentGlyph } from "./AgentGlyph";
import { AgentTaskStatus } from "./AgentTasks";

export type SettingsPageId = "shortcuts" | "context" | "ai" | "agent";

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
  isolated_dir: "自动安全隔离",
  git_worktree: "自动安全隔离",
  shared: "直写原目录",
};

const MEMORY_MODE_SHORT: Record<AgentMemoryMode, string> = {
  read_global_write_private: "读全局 · 写私有",
  private_only: "完全隔离",
  shared_global: "共享全局",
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
  if (!provider) return "Keyline API";
  if (provider.kind === "builtin_api") return "Keyline API";
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  if (provider.preset === "codex") return ver ? `Codex ${ver}` : "Codex CLI";
  if (provider.preset === "claude") return ver ? `Claude ${ver}` : "Claude Code";
  if (provider.preset === "gemini") return ver ? `Gemini ${ver}` : "Gemini CLI";
  return provider.name;
}

function AgentCapsule({ agent, state }: { agent: AgentProfile; state: "busy" | "ready" | "offline" }) {
  return (
    <span className="pp-capsule" aria-hidden="true">
      <span className="pp-dot" data-state={state} />
      <span>{agentCode(agent)}</span>
    </span>
  );
}

/* ============================================================================
   1. Dashboard View — Inline Glass Dispatch + 2-Col Roster + Runtime & Activity Rail
   ============================================================================ */

export function DashboardView({
  goals,
  tasks,
  agents,
  providers,
  approvals,
  activity,
  activeRunCounts,
  probing,
  quickInputRef,
  onDiscoverCli,
  onQuickDispatch,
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
  probing: boolean;
  quickInputRef?: RefObject<HTMLInputElement | null>;
  onDiscoverCli: () => void;
  onQuickDispatch: (text: string) => Promise<void>;
  onResolveApproval: (id: string, status: "approved" | "rejected") => void;
  onOpenNewGoal: () => void;
  onOpenNewTask: (assigneeId?: string, goalId?: string) => void;
  onOpenAgentChat: (agentId: string) => void;
  onInspectTask: (taskId: string) => void;
  onNavigate: (section: "dashboard" | "tasks" | "chat" | "team" | "capabilities" | "settings") => void;
}) {
  const [quickText, setQuickText] = useState("");
  const [dispatching, setDispatching] = useState(false);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);
  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status === "running" || t.status === "queued"),
    [tasks],
  );
  const shownTasks = activeTasks.length > 0 ? activeTasks.slice(0, 6) : tasks.slice(0, 4);
  const activeGoals = useMemo(() => goals.filter((g) => g.status === "active"), [goals]);
  const readyRuntimes = providers.filter((p) => p.available).length;

  async function submitQuick(event: FormEvent) {
    event.preventDefault();
    const trimmed = quickText.trim();
    if (!trimmed || dispatching) return;
    setDispatching(true);
    try {
      await onQuickDispatch(trimmed);
      setQuickText("");
    } finally {
      setDispatching(false);
    }
  }

  return (
    <div className="pp-master-detail">
      <section className="pp-stage">
        <header className="pp-topbar">
          <div className="pp-topbar-copy">
            <h1 className="pp-topbar-title">总览</h1>
            <p className="pp-topbar-sub">
              <span className="pp-dot" data-state={approvals.length > 0 ? "warn" : "ready"} />
              <span>{approvals.length > 0 ? `${approvals.length} 项高风险写入待批` : "无待批写入"}</span>
              <span className="pp-runtime-sep">·</span>
              <span>{activeTasks.length > 0 ? `${activeTasks.length} 项任务推进中` : "团队待命就绪"}</span>
            </p>
          </div>
          <div className="pp-topbar-actions">
            <Button variant="glass" onClick={onOpenNewGoal}>新建目标</Button>
            <button type="button" className="pp-btn-primary" onClick={() => onOpenNewTask()}>
              + 派发任务
            </button>
          </div>
        </header>

        <div className="pp-scroll">
          {/* Inline Glass Command Input — Same DNA as Quick Dispatch Bar */}
          <form className="pp-inline-dispatch" onSubmit={(e) => { void submitQuick(e); }}>
            <span className="pp-inline-dispatch-glyph" aria-hidden="true"><AgentGlyph size={18} /></span>
            <input
              ref={quickInputRef}
              value={quickText}
              aria-label="向 AI 团队下达目标或任务"
              placeholder="下达新目标或派发任务，输入 @coder / @ppt / @coordinator 指定成员…"
              disabled={dispatching}
              onChange={(e) => setQuickText(e.target.value)}
            />
            <button type="submit" className="pp-btn-primary" disabled={dispatching || !quickText.trim()}>
              {dispatching ? "派发中…" : "派单"} <ShortcutKeys keys={["↵"]} aria-hidden />
            </button>
          </form>

          {/* Compact Frosted Metric Tiles */}
          <div className="pp-metrics-grid">
            <button type="button" className="pp-metric-tile" onClick={() => onNavigate("tasks")}>
              <span className="pp-metric-label">活跃任务</span>
              <span className="pp-metric-num" data-tone={activeTasks.length > 0 ? "accent" : undefined}>
                {activeTasks.length}
              </span>
            </button>
            <button type="button" className="pp-metric-tile" onClick={() => onNavigate("dashboard")}>
              <span className="pp-metric-label">待你审批</span>
              <span className="pp-metric-num" data-tone={approvals.length > 0 ? "warn" : undefined}>
                {approvals.length}
              </span>
            </button>
            <button type="button" className="pp-metric-tile" onClick={() => onNavigate("team")}>
              <span className="pp-metric-label">在线成员</span>
              <span className="pp-metric-num">{agents.length}</span>
            </button>
            <button type="button" className="pp-metric-tile" onClick={() => onNavigate("tasks")}>
              <span className="pp-metric-label">进行中目标</span>
              <span className="pp-metric-num">{activeGoals.length}</span>
            </button>
          </div>

          {/* Approvals only occupy space when there is actual work waiting */}
          {approvals.length > 0 && (
            <div>
              <div className="pp-section-label">
                <span>需要你拍板</span>
                <span className="pp-mono">{approvals.length}</span>
              </div>
              <div className="pp-section-card">
                {approvals.map((ap) => {
                  const agent = agentsById.get(ap.agentId);
                  return (
                    <div key={ap.id} className="pp-list-row">
                      <div className="pp-row-lead">
                        <span className="pp-dot" data-state="warn" />
                        <div className="pp-row-copy">
                          <span className="pp-row-title">{ap.title}</span>
                          <span className="pp-row-sub">
                            由 {agent ? `@${agent.slug}` : ap.agentId} 发起 · {ap.actionKind} · {formatShortTime(ap.createdAt)}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <button type="button" className="pp-btn-primary"
                          onClick={() => onResolveApproval(ap.id, "approved")}>批准</button>
                        <Button variant="glass" onClick={() => onResolveApproval(ap.id, "rejected")}>驳回</Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Active or Recent Tasks (only renders when tasks exist — zero barren empty rectangles!) */}
          {shownTasks.length > 0 && (
            <div>
              <div className="pp-section-label">
                <span>{activeTasks.length > 0 ? "正在推进的任务" : "最近任务"}</span>
                <button type="button" className="pp-text-link" onClick={() => onNavigate("tasks")}>全部任务 →</button>
              </div>
              <div className="pp-section-card">
                {shownTasks.map((task) => {
                  const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                  const goal = task.goalId ? goalsById.get(task.goalId) : undefined;
                  const dotState = task.status === "running" ? "busy"
                    : task.status === "completed" ? "ready"
                    : task.status === "failed" ? "error" : "warn";
                  return (
                    <button key={task.id} type="button" className="pp-list-row"
                      onClick={() => onInspectTask(task.id)}>
                      <div className="pp-row-lead">
                        <span className="pp-dot" data-state={dotState} />
                        <div className="pp-row-copy">
                          <span className="pp-row-title">{task.title}</span>
                          <span className="pp-row-sub">
                            {assignee ? `@${assignee.slug}` : "@general"}
                            {goal ? ` · ${goal.title}` : ""}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <AgentTaskStatus status={task.status} />
                        <span className="pp-mono">{formatShortTime(task.updatedAt)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Symmetric 2-Column Frosted Glass Agent Grid */}
          <div>
            <div className="pp-section-label">
              <span>AI 团队成员</span>
              <button type="button" className="pp-text-link" onClick={() => onNavigate("team")}>组织架构与规则 →</button>
            </div>
            <div className="pp-roster-grid">
              {agents.map((a) => {
                const p = providersById.get(a.runtimeProviderId);
                const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
                const state: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
                return (
                  <button key={a.id} type="button" className="pp-roster-tile"
                    onClick={() => onOpenAgentChat(a.id)}>
                    <AgentCapsule agent={a} state={state} />
                    <div className="pp-roster-copy">
                      <div className="pp-roster-name">
                        <span>{a.name}</span>
                        <span className="pp-mono">@{a.slug}</span>
                      </div>
                      <div className="pp-roster-role">{a.roleTitle || a.description || "专职智能体"}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Purposeful Right Rail: Local Runtime Engines + Live Activity Timeline */}
      <aside className="pp-inspector-pane" aria-label="引擎与动态">
        <div className="pp-insp-group">
          <div className="pp-insp-heading">
            <span>本机执行引擎 ({readyRuntimes}/{providers.length})</span>
            <button type="button" className="pp-text-link" disabled={probing} onClick={onDiscoverCli}>
              {probing ? "扫描中…" : "刷新"}
            </button>
          </div>
          {providers.map((p) => (
            <div key={p.id} className="pp-kv-row">
              <span className="pp-row-lead" style={{ gap: 7 }}>
                <span className="pp-dot" data-state={p.available ? "ready" : "offline"} />
                <span style={{ fontWeight: 500, color: "var(--keyline-text-primary)" }}>{p.name}</span>
              </span>
              <span className="pp-mono">
                {p.kind === "builtin_api"
                  ? "内置"
                  : p.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? (p.available ? "就绪" : "离线")}
              </span>
            </div>
          ))}
        </div>

        <div className="pp-insp-group">
          <div className="pp-insp-heading">
            <span>最近动态</span>
            <span className="pp-mono">{activity.length}</span>
          </div>
          {activity.length === 0 ? (
            <div className="pp-empty-note" style={{ textAlign: "left", padding: "8px 0" }}>
              在上方输入第一条指令后，所有执行与审校记录将在此实时更新。
            </div>
          ) : (
            <div className="pp-timeline">
              {activity.slice(0, 12).map((item) => (
                <div key={item.id} className="pp-timeline-item">
                  <div className="pp-timeline-title">{item.title}</div>
                  <div className="pp-timeline-meta">
                    {item.detail ? `${item.detail} · ` : ""}{formatShortTime(item.createdAt)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}

/* ============================================================================
   2. Goals & Tasks View — Progress Strip + Hairline Table + Right Inspector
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
  const activeGoal = goalFilter !== "all" ? goalsById.get(goalFilter) : undefined;
  const selectedLogs = selectedTask?.runId ? logsByRun[selectedTask.runId] : undefined;
  const selectedReviews = selectedTask ? reviewsByTask[selectedTask.id] : undefined;

  return (
    <div className="pp-master-detail">
      <section className="pp-stage">
        <header className="pp-topbar">
          <div className="pp-topbar-copy">
            <h1 className="pp-topbar-title">目标与任务</h1>
            <p className="pp-topbar-sub">
              {activeGoal
                ? `${activeGoal.title} · ${activeGoal.completedTasks}/${activeGoal.totalTasks} 已完成`
                : `共 ${goals.length} 个目标 · ${tasks.length} 项任务记录`}
            </p>
          </div>
          <div className="pp-topbar-actions">
            <Button variant="glass" onClick={onOpenNewGoal}>新建目标</Button>
            <button type="button" className="pp-btn-primary"
              onClick={() => onOpenNewTask(undefined, goalFilter !== "all" ? goalFilter : undefined)}>
              + 派发任务
            </button>
          </div>
        </header>

        <div className="pp-scroll">
          {goals.length > 0 && (
            <div>
              <div className="pp-section-label">
                <span>目标进度</span>
                {goalFilter !== "all" && (
                  <button type="button" className="pp-text-link" onClick={() => setGoalFilter("all")}>显示全部</button>
                )}
              </div>
              <div className="pp-goals-row">
                {goals.map((g) => {
                  const pct = g.totalTasks > 0 ? Math.round((g.completedTasks / g.totalTasks) * 100) : 0;
                  const selected = goalFilter === g.id;
                  return (
                    <div key={g.id} className="pp-goal-pill-card" data-selected={selected || undefined}
                      onClick={() => setGoalFilter(selected ? "all" : g.id)}>
                      <div className="pp-insp-top" style={{ marginBottom: 0 }}>
                        <span className="pp-row-title">{g.title}</span>
                        <span className="pp-mono">{pct}%</span>
                      </div>
                      <div className="pp-progress-bar">
                        <div className="pp-progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="pp-toolbar-inline">
                        <span className="pp-mono">{g.completedTasks}/{g.totalTasks} · {GOAL_STATUS_LABELS[g.status]}</span>
                        <div onClick={(e) => e.stopPropagation()} style={{ display: "flex", gap: 2 }}>
                          <button type="button" className="pp-text-link" onClick={() => onEditGoal(g)}>编辑</button>
                          <button type="button" className="pp-text-link" onClick={() => onToggleGoalStatus(g)}>
                            {g.status === "completed" ? "重启" : "完成"}
                          </button>
                          <button type="button" className="pp-text-link" data-destructive="true"
                            onClick={() => onDeleteGoal(g.id)}>删除</button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="pp-toolbar-inline" style={{ marginBottom: 10 }}>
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
              <span className="pp-mono">{filteredTasks.length} 项</span>
            </div>

            <div className="pp-section-card">
              {filteredTasks.length === 0 ? (
                <div className="pp-empty-note">当前筛选条件下暂无任务记录。</div>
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
                      <div className="pp-row-lead">
                        <span className="pp-dot" data-state={dotState} />
                        <div className="pp-row-copy">
                          <span className="pp-row-title">{task.title}</span>
                          <span className="pp-row-sub">
                            {assignee ? `@${assignee.slug}` : "@general"}
                            {goal ? ` · ${goal.title}` : ""}
                            {task.dependsOn?.length ? ` · ${task.dependsOn.length} 项前置` : ""}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <AgentTaskStatus status={task.status} />
                        <span className="pp-mono">{formatShortTime(task.updatedAt)}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </section>

      <aside className="pp-inspector-pane" aria-label="任务详情检查器">
        {!selectedTask ? (
          <div className="pp-empty-note">点击左侧任意任务查看指令、审校记录、运行日志与交付产物。</div>
        ) : (
          <>
            <div className="pp-insp-top">
              <AgentTaskStatus status={selectedTask.status} />
              <span className="pp-mono">{formatShortTime(selectedTask.updatedAt)}</span>
            </div>
            <h3 className="pp-insp-title">{selectedTask.title}</h3>

            <div className="pp-insp-group">
              <div className="pp-kv-row">
                <span className="pp-kv-key">负责人</span>
                <span className="pp-kv-val pp-mono">
                  {selectedTask.assigneeAgentId
                    ? `@${agentsById.get(selectedTask.assigneeAgentId)?.slug ?? selectedTask.assigneeAgentId}`
                    : "@general"}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">审校人</span>
                <span className="pp-kv-val">
                  {selectedTask.reviewerAgentId
                    ? (agentsById.get(selectedTask.reviewerAgentId)?.name ?? selectedTask.reviewerAgentId)
                    : "无"}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">所属目标</span>
                <span className="pp-kv-val">
                  {selectedTask.goalId ? (goalsById.get(selectedTask.goalId)?.title ?? "—") : "未归组"}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">前置依赖</span>
                <span className="pp-kv-val">{selectedTask.dependsOn?.length ? `${selectedTask.dependsOn.length} 项` : "无"}</span>
              </div>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">任务指令</div>
              <div className="pp-insp-callout">{selectedTask.text}</div>
            </div>

            {selectedTask.result?.text && (
              <div className="pp-insp-group">
                <div className="pp-insp-heading">交付摘要</div>
                <div className="pp-insp-callout">{selectedTask.result.text}</div>
              </div>
            )}

            {selectedTask.error && (
              <div className="pp-insp-group">
                <div className="pp-insp-heading">错误信息</div>
                <div className="pp-insp-callout keyline-error-text">{selectedTask.error}</div>
              </div>
            )}

            {(artifactsByTask[selectedTask.id] ?? []).length > 0 && (
              <div className="pp-insp-group">
                <div className="pp-insp-heading">交付产物</div>
                {(artifactsByTask[selectedTask.id] ?? []).map((art) => (
                  <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                ))}
              </div>
            )}

            {selectedReviews && selectedReviews.length > 0 && (
              <div className="pp-insp-group">
                <div className="pp-insp-heading">审校历史 ({selectedReviews.length})</div>
                {selectedReviews.map((rev) => (
                  <div key={rev.id} className="pp-review-item">
                    <div className="pp-toolbar-inline">
                      <span className="pp-mono">第 {rev.round} 轮 · {rev.verdict}</span>
                      <span className="pp-mono">{formatShortTime(rev.createdAt)}</span>
                    </div>
                    {rev.summary && <div style={{ fontSize: 12, color: "var(--keyline-text-secondary)" }}>{rev.summary}</div>}
                  </div>
                ))}
              </div>
            )}

            {selectedLogs && selectedLogs.length > 0 && (
              <div className="pp-insp-group">
                <div className="pp-insp-heading">CLI 运行日志 ({selectedLogs.length})</div>
                <pre className="pp-log-box">
                  {selectedLogs.slice(-60).map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                </pre>
              </div>
            )}

            <div className="pp-insp-foot">
              <div className="pp-insp-actions" style={{ marginBottom: 8 }}>
                {(selectedTask.status === "running" || selectedTask.status === "queued") && (
                  <Button variant="glass" data-destructive=""
                    onClick={() => onStopTask(selectedTask.id)}>停止任务</Button>
                )}
                {(selectedTask.status === "failed" || selectedTask.status === "stopped" || selectedTask.status === "interrupted") && (
                  <button type="button" className="pp-btn-primary"
                    onClick={() => onRetryTask(selectedTask.id)}>重试任务</button>
                )}
                {selectedTask.runId && (
                  <Button variant="glass" onClick={() => onLoadLogs(selectedTask.runId!)}>刷新日志</Button>
                )}
              </div>
              <Button variant="glass" onClick={() => onLoadReviews(selectedTask.id)}>刷新审校记录</Button>
            </div>
          </>
        )}
      </aside>

      <Modal open={Boolean(previewArtifact)} title={previewArtifact?.name ?? ""}
        onCancel={() => setPreviewArtifact(null)}>
        {previewArtifact && <AgentArtifactPreview artifact={previewArtifact} onOpenLink={onOpenLink} />}
      </Modal>
    </div>
  );
}

/* ============================================================================
   3. Team Org View — Clean Tree Rows + Right Native Agent Inspector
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
  const [selectedAgentId, setSelectedAgentId] = useState<string>("agent:coder");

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

  const selectedAgent = useMemo(
    () => agentsById.get(selectedAgentId) ?? agents[0] ?? null,
    [agentsById, selectedAgentId, agents],
  );
  const selectedProvider = selectedAgent ? providersById.get(selectedAgent.runtimeProviderId) : undefined;
  const selectedBusy = selectedAgent ? (activeRunCounts.byAgent[selectedAgent.id] ?? 0) > 0 : false;
  const selectedState: "busy" | "ready" | "offline" = selectedBusy ? "busy" : selectedProvider?.available ? "ready" : "offline";

  const renderAgentRow = (a: AgentProfile) => {
    const p = providersById.get(a.runtimeProviderId);
    const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
    const state: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
    const isSelected = selectedAgent?.id === a.id;

    return (
      <button key={a.id} type="button" className="pp-agent-row"
        aria-selected={isSelected}
        onClick={() => setSelectedAgentId(a.id)}>
        <AgentCapsule agent={a} state={state} />
        <div className="pp-agent-row-copy">
          <div className="pp-agent-row-top">
            <span className="pp-agent-row-name">{a.name}</span>
            <span className="pp-mono">@{a.slug}</span>
          </div>
          <div className="pp-agent-row-role">{a.roleTitle || a.description || "专职智能体"}</div>
        </div>
        <span className="pp-mono">{runtimeShortLabel(p)}</span>
      </button>
    );
  };

  return (
    <div className="pp-master-detail">
      <section className="pp-stage">
        <header className="pp-topbar">
          <div className="pp-topbar-copy">
            <h1 className="pp-topbar-title">团队架构</h1>
            <div className="pp-topbar-sub">
              {providers.map((p, idx) => (
                <Fragment key={p.id}>
                  {idx > 0 && <span className="pp-runtime-sep">·</span>}
                  <button type="button" className="pp-runtime-inline"
                    title={p.available ? `点击使用 ${p.name} 新建成员` : `${p.name} 未检测到`}
                    onClick={() => { if (p.available) onCreateAgent(p); }}>
                    <span className="pp-dot" data-state={p.available ? "ready" : "offline"} />
                    <span>{runtimeShortLabel(p)}</span>
                  </button>
                </Fragment>
              ))}
            </div>
          </div>
          <div className="pp-topbar-actions">
            <Button variant="glass" disabled={probing} onClick={onDiscoverCli}>
              {probing ? "扫描中…" : "扫描 CLI"}
            </Button>
            <button type="button" className="pp-btn-primary" onClick={() => onCreateAgent()}>
              + 新建成员
            </button>
          </div>
        </header>

        <div className="pp-scroll">
          {cliFeedback && (
            <div className="pp-feedback-banner" data-tone={cliFeedback.tone}>{cliFeedback.text}</div>
          )}

          <div className="pp-toolbar-inline">
            <SegmentedCapsule aria-label="团队视图切换">
              <Button variant="capsule" aria-pressed={teamTab === "org"} onClick={() => setTeamTab("org")}>
                汇报层级 ({agents.length})
              </Button>
              <Button variant="capsule" aria-pressed={teamTab === "heartbeats"} onClick={() => setTeamTab("heartbeats")}>
                定时心跳 ({schedules.length})
              </Button>
            </SegmentedCapsule>
            {teamTab === "heartbeats" ? (
              <Button variant="glass" onClick={onCreateSchedule}>+ 新建巡检</Button>
            ) : (
              <span className="pp-mono">点击成员在右侧检视与配置</span>
            )}
          </div>

          {teamTab === "org" ? (
            <div className="pp-tree-list" role="tree" aria-label="AI 团队汇报层级">
              {topLevel.map((manager) => {
                const reports = reportsByManager.get(manager.id) ?? [];
                return (
                  <div key={manager.id}>
                    {renderAgentRow(manager)}
                    {reports.length > 0 && (
                      <div className="pp-tree-branch">
                        {reports.map(renderAgentRow)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="pp-section-card">
              {schedules.length === 0 ? (
                <div className="pp-empty-note">暂无定时巡检心跳。点击右上角「+ 新建巡检」配置每日/每周自动值守。</div>
              ) : (
                schedules.map((s) => {
                  const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
                  return (
                    <div key={s.id} className="pp-list-row">
                      <div className="pp-row-lead">
                        <span className="pp-dot" data-state={s.enabled ? "ready" : "offline"} />
                        <div className="pp-row-copy">
                          <span className="pp-row-title">{s.title}</span>
                          <span className="pp-row-sub">
                            {CADENCE_LABELS[s.cadence]} · {target ? `@${target.slug}` : "@general"}
                            {s.nextAt ? ` · 下次 ${new Date(s.nextAt).toLocaleString("zh-CN")}` : ""}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <Switch checked={s.enabled} aria-label={`启停 ${s.title}`}
                          onChange={(e) => onToggleSchedule(s.id, e.target.checked)} />
                        <button type="button" className="pp-text-link" data-destructive="true"
                          onClick={() => onDeleteSchedule(s.id)}>删除</button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </section>

      <aside className="pp-inspector-pane" aria-label="智能体属性检查器">
        {!selectedAgent ? (
          <div className="pp-empty-note">选择左侧任意智能体查看详细设定与随境路由规则。</div>
        ) : (
          <>
            <div className="pp-insp-top">
              <AgentCapsule agent={selectedAgent} state={selectedState} />
              <span className="pp-mono">
                {selectedBusy ? "执行中" : selectedProvider?.available ? "待命就绪" : "执行器离线"}
              </span>
            </div>

            <h2 className="pp-insp-title">{selectedAgent.name}</h2>
            <div className="pp-mono pp-insp-sub">
              @{selectedAgent.slug}{selectedAgent.roleTitle ? ` · ${selectedAgent.roleTitle}` : ""}
            </div>
            <p className="pp-insp-desc">
              {selectedAgent.description || "专职 AI 成员，在独立安全隔离区内自主执行任务。"}
            </p>

            <div className="pp-insp-actions">
              <button type="button" className="pp-btn-primary"
                onClick={() => onOpenAgentChat(selectedAgent.id)}>立即对话</button>
              <Button variant="glass" onClick={() => onOpenNewTask(selectedAgent.id)}>派发任务</Button>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">运行参数</div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">执行引擎</span>
                <span className="pp-kv-val pp-mono">{runtimeShortLabel(selectedProvider)}</span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">工作区保护</span>
                <span className="pp-kv-val">{WORKSPACE_POLICY_SHORT[selectedAgent.workspacePolicy]}</span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">记忆隔离</span>
                <span className="pp-kv-val">{MEMORY_MODE_SHORT[selectedAgent.memoryMode]}</span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">授权能力</span>
                <span className="pp-kv-val">
                  {selectedAgent.extensionIds.includes("*") ? "全部桌面能力" : `${selectedAgent.extensionIds.length} 项能力`}
                </span>
              </div>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">右键随境路由规则</div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">响应状态</span>
                <span className="pp-kv-val">{selectedAgent.contextRules?.enabled === false ? "已停用" : "已启用"}</span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">响应资源</span>
                <span className="pp-kv-val">
                  {selectedAgent.contextRules?.resources?.length
                    ? selectedAgent.contextRules.resources.map((r) => RESOURCE_LABELS[r]).join(" · ")
                    : "通用"}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">文件后缀</span>
                <span className="pp-kv-val pp-mono">
                  {selectedAgent.contextRules?.extensions?.length
                    ? selectedAgent.contextRules.extensions.join(", ")
                    : "任意"}
                </span>
              </div>
              {selectedAgent.contextRules?.actionLabel && (
                <div className="pp-insp-callout">
                  默认随境动作：「{selectedAgent.contextRules.actionLabel}」
                </div>
              )}
            </div>

            <div className="pp-insp-foot">
              <Button variant="glass" onClick={() => onEditAgent(selectedAgent)}>
                编辑角色与规则…
              </Button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/* ============================================================================
   4. Capabilities Connector View — Clean Grouped List + Right Permission Switches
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
  const [selectedCapId, setSelectedCapId] = useState<string>("");
  const enabledCount = capabilities.filter((c) => c.enabled).length;
  const selectedCap = capabilities.find((c) => c.id === selectedCapId) ?? capabilities[0] ?? null;

  return (
    <div className="pp-master-detail">
      <section className="pp-stage">
        <header className="pp-topbar">
          <div className="pp-topbar-copy">
            <h1 className="pp-topbar-title">能力连接器</h1>
            <p className="pp-topbar-sub">
              原 Keyline 桌面工具全部内嵌为底层能力，共 {enabledCount}/{capabilities.length} 项启用
            </p>
          </div>
          <div className="pp-topbar-actions">
            <Button variant="glass" onClick={onImportCapability}>导入能力包…</Button>
          </div>
        </header>

        <div className="pp-scroll">
          {capabilities.length === 0 ? (
            <div className="pp-section-card"><div className="pp-empty-note">未检测到已安装的桌面能力连接器。</div></div>
          ) : (
            <div className="pp-section-card">
              {capabilities.map((cap) => {
                const risky = cap.requiresApproval || RISKY_EXTENSION_IDS.has(cap.id);
                const isSelected = selectedCap?.id === cap.id;
                const grantedAgents = agents.filter((a) => a.extensionIds.includes("*") || a.extensionIds.includes(cap.id));
                return (
                  <div key={cap.id} className="pp-list-row"
                    style={{
                      cursor: "pointer",
                      background: isSelected ? "var(--pp-row-selected)" : undefined,
                      opacity: cap.enabled ? 1 : 0.58,
                    }}
                    onClick={() => setSelectedCapId(cap.id)}>
                    <div className="pp-row-lead">
                      <span className="pp-cap-icon" aria-hidden="true">
                        <ExtensionIcon dataUrl={cap.iconDataUrl} />
                      </span>
                      <div className="pp-row-copy">
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span className="pp-row-title">{cap.title}</span>
                          {risky && <span className="pp-warn-mono">写入需审批</span>}
                        </div>
                        <span className="pp-row-sub pp-mono">
                          {cap.id} · 已授权 {grantedAgents.length} 位成员
                        </span>
                      </div>
                    </div>
                    <div className="pp-row-trail" onClick={(e) => e.stopPropagation()}>
                      <Switch checked={cap.enabled} aria-label={`启停 ${cap.title}`}
                        onChange={(e) => onToggleEnabled(cap.id, e.target.checked)} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <aside className="pp-inspector-pane" aria-label="能力授权管理">
        {!selectedCap ? (
          <div className="pp-empty-note">点击左侧任意能力查看并管理各智能体的调用授权。</div>
        ) : (
          <>
            <div className="pp-insp-top">
              <span className="pp-cap-icon" aria-hidden="true">
                <ExtensionIcon dataUrl={selectedCap.iconDataUrl} />
              </span>
              <Switch checked={selectedCap.enabled} aria-label={`启停 ${selectedCap.title}`}
                onChange={(e) => onToggleEnabled(selectedCap.id, e.target.checked)} />
            </div>
            <h2 className="pp-insp-title">{selectedCap.title}</h2>
            <div className="pp-mono pp-insp-sub">{selectedCap.id}</div>

            <div className="pp-insp-group">
              <div className="pp-kv-row">
                <span className="pp-kv-key">全局状态</span>
                <span className="pp-kv-val">{selectedCap.enabled ? "已启用" : "已停用"}</span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">安全策略</span>
                <span className="pp-kv-val">
                  {(selectedCap.requiresApproval || RISKY_EXTENSION_IDS.has(selectedCap.id)) ? "高风险写入需人工审批" : "安全自动调用"}
                </span>
              </div>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">成员调用授权</div>
              {agents.map((a) => {
                const wildcard = a.extensionIds.includes("*");
                const granted = wildcard || a.extensionIds.includes(selectedCap.id);
                return (
                  <div key={a.id} className="pp-kv-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 500, color: "var(--keyline-text-primary)" }}>{a.name}</div>
                      <div className="pp-mono">@{a.slug}{wildcard ? " · 全权限" : ""}</div>
                    </div>
                    <Switch checked={granted} disabled={!selectedCap.enabled}
                      aria-label={`授权 ${a.name} 调用 ${selectedCap.title}`}
                      onChange={(e) => onToggleAgentAccess(a, selectedCap.id, e.target.checked)} />
                  </div>
                );
              })}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/* ============================================================================
   5. Integrated Settings View — Unified Full-Window Liquid Glass Settings
   ============================================================================ */

const SETTINGS_TABS: readonly [SettingsPageId, string, string][] = [
  ["shortcuts", "快捷键", "配置全局唤出闪派指令框与进入指挥台的快捷键"],
  ["context", "随境面板", "配置右键长按触发随境智能体路由手势"],
  ["ai", "AI 服务", "配置默认模型服务商、API 密钥与主语言"],
  ["agent", "Agent 设置", "配置模型覆盖、本机 CLI 执行引擎、轻脑与技能"],
];

export function SettingsView({
  page,
  onChangePage,
}: {
  page: SettingsPageId;
  onChangePage: (next: SettingsPageId) => void;
}) {
  const currentTab = SETTINGS_TABS.find(([id]) => id === page) ?? SETTINGS_TABS[0]!;

  return (
    <section className="pp-settings-stage" aria-label="系统设置">
      <header className="pp-topbar">
        <div className="pp-topbar-copy">
          <h1 className="pp-topbar-title">系统设置</h1>
          <p className="pp-topbar-sub">{currentTab[2]}</p>
        </div>
        <div className="pp-topbar-actions">
          <SegmentedCapsule aria-label="系统设置分类">
            {SETTINGS_TABS.map(([id, label]) => (
              <Button key={id} variant="capsule" aria-pressed={page === id}
                onClick={() => onChangePage(id)}>
                {label}
              </Button>
            ))}
          </SegmentedCapsule>
        </div>
      </header>

      <div className="pp-scroll">
        <div className="pp-settings-body">
          {page === "shortcuts" && <ShortcutPreferences />}
          {page === "context" && <ContextPreferences />}
          {page === "ai" && <AiPreferences />}
          {page === "agent" && <AgentPreferences onOpenAi={() => onChangePage("ai")} />}
        </div>
      </div>
    </section>
  );
}
