import { Fragment, useMemo, useState } from "react";
import { Button, Modal, SegmentedCapsule, Switch } from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact,
  DecisionOption, GoalRecord, MatterPhase, MatterSummary, MatterXray,
  RuntimeProviderRecord, TaskSchedule, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { AgentPreferences } from "../settings/AgentPreferences";
import { AiPreferences, ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";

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

export function agentCode(agent: AgentProfile): string {
  const slug = agent.slug.replace(/[^a-z0-9]/gi, "").toUpperCase();
  if (slug === "COORDINATOR") return "PM";
  if (slug === "CODER") return "RD";
  if (slug === "REVIEWER") return "QA";
  if (slug === "GENERAL") return "AI";
  if (slug === "VIDEO") return "VD";
  if (slug === "PPT") return "PT";
  return slug.slice(0, 2) || "AG";
}

const AGENT_TONES = ["general", "coordinator", "coder", "ppt", "video", "reviewer"] as const;

export function agentTone(agent?: AgentProfile): string {
  if (!agent) return "general";
  const slug = agent.slug.toLowerCase();
  if ((AGENT_TONES as readonly string[]).includes(slug)) return slug;
  let hash = 0;
  for (let i = 0; i < slug.length; i++) hash = (hash * 31 + slug.charCodeAt(i)) | 0;
  return AGENT_TONES[Math.abs(hash) % AGENT_TONES.length]!;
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

export const MATTER_PHASE_META: Record<MatterPhase, { label: string; tone: "busy" | "warn" | "ready" | "muted" }> = {
  triaged: { label: "已立项", tone: "busy" },
  planning: { label: "规划分工中", tone: "busy" },
  running: { label: "推进中", tone: "busy" },
  recovering: { label: "负责人排查中", tone: "busy" },
  needs_boss: { label: "待你拍板", tone: "warn" },
  finalizing: { label: "汇总交付中", tone: "busy" },
  completed: { label: "已完成", tone: "ready" },
  cancelled: { label: "已终止", tone: "muted" },
};

const MAIL_KIND_LABELS: Record<string, string> = {
  delegate: "任务委派",
  question: "内部求助",
  answer: "内部答复",
  handoff: "产物交接",
  review_request: "提交审校",
  review_verdict: "审校结论",
  status: "进度同步",
  failure_report: "异常回报",
  recovery_action: "负责人自救",
  escalation: "呈报老板",
  boss_instruction: "老板指示",
};

const SUBTASK_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "受阻",
  stopped: "已停止",
  interrupted: "中断",
};

function SubtaskStatusGlyph({ status }: { status: string }) {
  if (status === "completed") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="ready" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.2 8.2 7.1 10.1 10.9 6.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === "failed" || status === "interrupted") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="error" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.3 8h5.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "running") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="busy" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3.2 2.4" />
        <circle cx="8" cy="8" r="2.3" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg className="pp-subtask-status-icon" data-tone="muted" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function DecisionCard({
  approval,
  agent,
  compact = false,
  onResolve,
  onOpenMatter,
}: {
  approval: ApprovalRequest;
  agent?: AgentProfile;
  compact?: boolean;
  onResolve: (approvalId: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => void;
  onOpenMatter?: (rootTaskId: string) => void;
}) {
  const [note, setNote] = useState("");
  const options: DecisionOption[] = approval.options?.length
    ? approval.options
    : [
        { id: "approve", label: "批准执行", tone: "primary" },
        { id: "reject", label: "驳回", tone: "destructive" },
      ];

  const triggerOption = (opt: DecisionOption) => {
    const isReject = opt.id === "cancel" || opt.id === "reject" || opt.tone === "destructive";
    onResolve(approval.id, isReject ? "rejected" : "approved", opt.id, note.trim() || undefined);
    setNote("");
  };

  return (
    <div className="pp-decision-card" data-compact={compact || undefined}>
      <div className="pp-decision-head">
        <div className="pp-decision-title-wrap">
          <span className="pp-dot" data-state="warn" />
          <span className="pp-decision-title">{approval.title}</span>
        </div>
        <div className="pp-decision-meta">
          <span className="pp-mono">{agent ? agent.name : approval.agentId}</span>
          <span>·</span>
          <span className="pp-mono">{formatShortTime(approval.createdAt)}</span>
          {approval.rootTaskId && onOpenMatter && (
            <button type="button" className="pp-text-link" onClick={() => onOpenMatter(approval.rootTaskId!)}>
              查看事项 →
            </button>
          )}
        </div>
      </div>

      {approval.summary && (
        <p className="pp-decision-summary">{approval.summary}</p>
      )}

      {!compact && approval.attempted && approval.attempted.length > 0 && (
        <details className="pp-decision-attempted">
          <summary>负责人已尝试 {approval.attempted.length} 次内部自救</summary>
          <ul>
            {approval.attempted.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </details>
      )}

      {!compact && (
        <input
          type="text"
          className="pp-decision-note-input"
          value={note}
          placeholder="可选：附一句补充要求给负责人…"
          onChange={(e) => setNote(e.target.value)}
        />
      )}

      <div className="pp-decision-options">
        {options.map((opt) => (
          opt.tone === "primary" ? (
            <button
              key={opt.id}
              type="button"
              className="pp-btn-primary"
              title={opt.description}
              onClick={() => triggerOption(opt)}
            >
              {opt.label}
            </button>
          ) : (
            <Button
              key={opt.id}
              variant="glass"
              data-destructive={opt.tone === "destructive" ? "" : undefined}
              title={opt.description}
              onClick={() => triggerOption(opt)}
            >
              {opt.label}
            </Button>
          )
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
   1. Boss Matters View — Top-Level Matters ONLY + Structured Decision Cards +
      Lead Owner Brief & On-Demand Backstage Preview
   ============================================================================ */

export function GoalsTasksView({
  goals,
  matters,
  agents,
  providers,
  approvals,
  activity,
  probing,
  selectedTaskId,
  xrayByMatter,
  onSelectTask,
  onOpenMatterXray,
  onLoadXray,
  onDiscoverCli,
  onResolveApproval,
  onInstructMatter,
  onOpenNewGoal,
  onEditGoal,
  onToggleGoalStatus,
  onDeleteGoal,
  onOpenNewTask,
  onStopTask,
  onRetryTask,
  onOpenLink,
}: {
  goals: GoalRecord[];
  matters: MatterSummary[];
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
  activity: ActivityFeedItem[];
  probing: boolean;
  selectedTaskId: string | null;
  xrayByMatter: Record<string, MatterXray>;
  onSelectTask: (taskId: string | null) => void;
  onOpenMatterXray: (rootTaskId: string, tab?: "overview" | "dag" | "handoff") => void;
  onLoadXray: (rootTaskId: string) => void;
  onDiscoverCli: () => void;
  onResolveApproval: (id: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => void;
  onInstructMatter: (rootTaskId: string, instruction: string) => Promise<void> | void;
  onOpenNewGoal: () => void;
  onEditGoal: (goal: GoalRecord) => void;
  onToggleGoalStatus: (goal: GoalRecord) => void;
  onDeleteGoal: (goalId: string) => void;
  onOpenNewTask: (assigneeId?: string, goalId?: string) => void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [phaseFilter, setPhaseFilter] = useState<"all" | "needs_boss" | "active" | "completed">("all");
  const [goalFilter, setGoalFilter] = useState<string>("all");
  const [expandedMatters, setExpandedMatters] = useState<Set<string>>(() => new Set());
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [instructionText, setInstructionText] = useState("");
  const [instructing, setInstructing] = useState(false);

  const toggleMatterExpanded = (matterId: string) => {
    setExpandedMatters((prev) => {
      const next = new Set(prev);
      if (next.has(matterId)) next.delete(matterId);
      else next.add(matterId);
      return next;
    });
  };

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);

  const isActivePhase = (phase: MatterPhase) =>
    phase === "triaged" || phase === "planning" || phase === "running" || phase === "recovering" || phase === "finalizing";

  const needsBossCount = useMemo(
    () => matters.filter((m) => m.matterPhase === "needs_boss" || m.pendingDecisionCount > 0).length,
    [matters],
  );
  const activeCount = useMemo(
    () => matters.filter((m) => isActivePhase(m.matterPhase)).length,
    [matters],
  );
  const recoveringCount = useMemo(
    () => matters.filter((m) => m.matterPhase === "recovering").length,
    [matters],
  );
  const completedCount = useMemo(
    () => matters.filter((m) => m.matterPhase === "completed").length,
    [matters],
  );
  const readyRuntimes = providers.filter((p) => p.available).length;

  const filteredMatters = useMemo(() => matters.filter((m) => {
    if (goalFilter !== "all" && m.task.goalId !== goalFilter) return false;
    if (phaseFilter === "needs_boss") return m.matterPhase === "needs_boss" || m.pendingDecisionCount > 0;
    if (phaseFilter === "active") return isActivePhase(m.matterPhase);
    if (phaseFilter === "completed") return m.matterPhase === "completed" || m.matterPhase === "cancelled";
    return true;
  }), [matters, phaseFilter, goalFilter]);

  const selectedMatter = useMemo(
    () => matters.find((m) => m.task.id === selectedTaskId) ?? filteredMatters[0] ?? null,
    [matters, selectedTaskId, filteredMatters],
  );
  const activeGoal = goalFilter !== "all" ? goalsById.get(goalFilter) : undefined;
  const selectedXray = selectedMatter ? xrayByMatter[selectedMatter.task.id] : undefined;
  const selectedPendingDecisions = useMemo(() => {
    if (!selectedMatter) return [];
    const fromXray = selectedXray?.decisions.filter((d) => d.status === "pending");
    if (fromXray) return fromXray;
    return approvals.filter((a) => a.rootTaskId === selectedMatter.task.id || a.taskId === selectedMatter.task.id);
  }, [selectedMatter, selectedXray, approvals]);

  const sendInstruction = async () => {
    if (!selectedMatter || !instructionText.trim() || instructing) return;
    setInstructing(true);
    try {
      await onInstructMatter(selectedMatter.task.id, instructionText.trim());
      setInstructionText("");
    } finally {
      setInstructing(false);
    }
  };

  return (
    <div className="pp-view-shell">
      <div className="pp-master-detail">
        <section className="pp-stage">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-copy">
              <h1 className="pp-pane-head-title">任务总览</h1>
              <p className="pp-pane-head-sub">
                {activeGoal
                  ? `${activeGoal.title} · ${activeGoal.completedTasks}/${activeGoal.totalTasks} 项已完成`
                  : `共 ${matters.length} 件顶层事项 · ${activeCount} 件推进中${approvals.length > 0 ? ` · ${approvals.length} 项待你拍板` : ""}`}
              </p>
            </div>
            <div className="pp-pane-head-actions">
              <Button variant="glass" onClick={onOpenNewGoal}>新建目标</Button>
              <button type="button" className="pp-btn-primary"
                onClick={() => onOpenNewTask(undefined, goalFilter !== "all" ? goalFilter : undefined)}>
                + 交代新任务
              </button>
            </div>
          </header>
          <div className="pp-scroll">
            {/* Compact Frosted Boss Metrics Strip */}
            <div className="pp-metrics-grid">
              <button type="button" className="pp-metric-tile" onClick={() => setPhaseFilter("needs_boss")}>
                <span className="pp-metric-label">待你拍板</span>
                <span className="pp-metric-num" data-tone={needsBossCount > 0 || approvals.length > 0 ? "warn" : undefined}>
                  {Math.max(needsBossCount, approvals.length)}
                </span>
              </button>
              <button type="button" className="pp-metric-tile" onClick={() => setPhaseFilter("active")}>
                <span className="pp-metric-label">推进中</span>
                <span className="pp-metric-num" data-tone={activeCount > 0 ? "accent" : undefined}>
                  {activeCount}
                </span>
              </button>
              <button type="button" className="pp-metric-tile" onClick={() => setPhaseFilter("active")}>
                <span className="pp-metric-label">负责人排查中</span>
                <span className="pp-metric-num">{recoveringCount}</span>
              </button>
              <button type="button" className="pp-metric-tile" onClick={() => setPhaseFilter("completed")}>
                <span className="pp-metric-label">已完成</span>
                <span className="pp-metric-num">{completedCount}</span>
              </button>
            </div>

            {/* Structured Boss Decision Cards Queue */}
            {approvals.length > 0 && (
              <div>
                <div className="pp-section-label">
                  <span>需要你拍板</span>
                  <span className="pp-mono">{approvals.length}</span>
                </div>
                <div className="pp-decision-stack">
                  {approvals.map((ap) => (
                    <DecisionCard
                      key={ap.id}
                      approval={ap}
                      agent={agentsById.get(ap.agentId)}
                      onResolve={onResolveApproval}
                      onOpenMatter={(rootId) => {
                        onSelectTask(rootId);
                        onLoadXray(rootId);
                      }}
                    />
                  ))}
                </div>
              </div>
            )}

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

            {/* Strictly Top-Level Matters List (ZERO Flat Subtasks!) */}
            <div>
              <div className="pp-toolbar-inline" style={{ marginBottom: 10 }}>
                <SegmentedCapsule aria-label="按事项状态筛选">
                  {([
                    ["all", "全部事项"],
                    ["needs_boss", "待拍板"],
                    ["active", "进行中"],
                    ["completed", "已完成"],
                  ] as const).map(([key, label]) => (
                    <Button key={key} variant="capsule" aria-pressed={phaseFilter === key}
                      onClick={() => setPhaseFilter(key)}>
                      {label}
                    </Button>
                  ))}
                </SegmentedCapsule>
                <span className="pp-mono">{filteredMatters.length} 件</span>
              </div>

              <div className="pp-section-card">
                {filteredMatters.length === 0 ? (
                  <div className="pp-empty-note">
                    暂无符合条件的任务。点击左上角「+ 新建任务」或在「对话」页交代需求，复杂任务会自动立项并在这里按父子层级追踪进度。
                  </div>
                ) : (
                  filteredMatters.map((matter) => {
                    const owner = agentsById.get(matter.ownerAgentId);
                    const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
                    const isSelected = selectedMatter?.task.id === matter.task.id;
                    const pct = matter.progressTotal > 0
                      ? Math.round((matter.progressDone / matter.progressTotal) * 100)
                      : (matter.matterPhase === "completed" ? 100 : 0);
                    const subtasksPreview = matter.subtasksPreview ?? [];
                    const hasSubtasks = subtasksPreview.length > 0;
                    const isExpanded = hasSubtasks && expandedMatters.has(matter.task.id);

                    return (
                      <div key={matter.task.id} className="pp-matter-tree-group">
                        <div className="pp-matter-row-wrap" data-selected={isSelected || undefined}>
                          {hasSubtasks ? (
                            <button
                              type="button"
                              className="pp-tree-chevron"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? `收起 ${matter.task.title} 的子任务` : `展开 ${matter.task.title} 的 ${subtasksPreview.length} 项子任务`}
                              title={isExpanded ? "收起子任务" : `展开 ${subtasksPreview.length} 项子任务`}
                              onClick={() => toggleMatterExpanded(matter.task.id)}
                            >
                              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                {isExpanded ? <path d="M2.5 4.3 6 7.8l3.5-3.5" /> : <path d="M4.3 2.5 7.8 6 4.3 9.5" />}
                              </svg>
                            </button>
                          ) : (
                            <span className="pp-tree-chevron-spacer" aria-hidden="true" />
                          )}
                          <button
                            type="button"
                            className="pp-matter-row"
                            aria-selected={isSelected}
                            onClick={() => {
                              onSelectTask(matter.task.id);
                              onLoadXray(matter.task.id);
                            }}
                            onDoubleClick={() => onOpenMatterXray(matter.task.id, "overview")}
                          >
                            <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(owner)} aria-hidden="true">
                              <span>{owner ? agentCode(owner) : "PM"}</span>
                            </span>
                            <div className="pp-matter-copy">
                              <div className="pp-matter-top">
                                <span className="pp-row-title">{matter.task.title}</span>
                                <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                                  <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                                  <span>{phaseMeta.label}</span>
                                </span>
                              </div>
                              <div className="pp-matter-meta">
                                <span>负责人：{owner?.name ?? "总控"}</span>
                                {matter.collaboratorIds.length > 0 && (
                                  <span>· +{matter.collaboratorIds.length} 位协助</span>
                                )}
                                {hasSubtasks && (
                                  <span>· {subtasksPreview.length} 项子任务</span>
                                )}
                                <span>· {matter.bossSummary}</span>
                              </div>
                              <div className="pp-matter-progress-line">
                                <div className="pp-progress-bar">
                                  <div className="pp-progress-fill" data-tone={phaseMeta.tone} style={{ width: `${pct}%` }} />
                                </div>
                                <span className="pp-mono">{matter.progressDone}/{matter.progressTotal}</span>
                                <span className="pp-mono">{formatShortTime(matter.task.updatedAt)}</span>
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            className="pp-matter-open-btn"
                            title="进入任务对话与详情"
                            onClick={() => onOpenMatterXray(matter.task.id, "overview")}
                          >
                            对话 →
                          </button>
                        </div>

                        {isExpanded && (
                          <div className="pp-subtask-tree-list" role="group" aria-label={`${matter.task.title} 的子任务`}>
                            {subtasksPreview.map((sub) => {
                              const subAgent = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
                              return (
                                <button
                                  key={sub.id}
                                  type="button"
                                  className="pp-subtask-tree-row"
                                  onClick={() => onOpenMatterXray(matter.task.id, "dag")}
                                >
                                  <SubtaskStatusGlyph status={sub.status} />
                                  <span className="pp-subtask-tree-title">{sub.title}</span>
                                  {sub.taskKind === "review" && (
                                    <span className="pp-dag-review-pill">审校</span>
                                  )}
                                  <span className="pp-subtask-tree-agent">
                                    {subAgent?.name ?? "专家"}
                                  </span>
                                  <span className="pp-mono pp-subtask-tree-state">
                                    {SUBTASK_STATUS_LABELS[sub.status] ?? sub.status}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Right Pane: Lead Owner Brief + On-Demand Backstage Details Preview */}
        <aside className="pp-inspector-pane" aria-label="事项简报与详情透视">
          {!selectedMatter ? (
            <>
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
                  <span>最近幕后动态</span>
                  <span className="pp-mono">{activity.length}</span>
                </div>
                {activity.length === 0 ? (
                  <div className="pp-empty-note" style={{ textAlign: "left", padding: "8px 0" }}>
                    新建任务或在「对话」页交代需求后，负责人的推进与交付进度将在这里实时同步。
                  </div>
                ) : (
                  <div className="pp-timeline">
                    {activity.slice(0, 10).map((item) => (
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
            </>
          ) : (() => {
            const owner = agentsById.get(selectedMatter.ownerAgentId);
            const phaseMeta = MATTER_PHASE_META[selectedMatter.matterPhase] ?? MATTER_PHASE_META.running;
            const pct = selectedMatter.progressTotal > 0
              ? Math.round((selectedMatter.progressDone / selectedMatter.progressTotal) * 100)
              : 0;
            const collaborators = selectedMatter.collaboratorIds
              .map((id) => agentsById.get(id)?.name)
              .filter(Boolean);
            const deliverables = selectedXray?.artifacts ?? selectedMatter.task.result?.artifacts ?? [];
            const subtasks = selectedXray?.subtasks ?? [];
            const edges = selectedXray?.edges ?? [];
            const timeline = selectedXray?.timeline ?? [];
            const subtaskById = new Map(subtasks.map((s) => [s.id, s]));

            return (
              <>
                <div className="pp-insp-top">
                  <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                    <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                    <span>{phaseMeta.label}</span>
                  </span>
                  <span className="pp-mono">{formatShortTime(selectedMatter.task.updatedAt)}</span>
                </div>
                <h3 className="pp-insp-title">{selectedMatter.task.title}</h3>

                <div className="pp-insp-group">
                  <div className="pp-insp-heading">
                    <span>牵头负责人与总进度</span>
                    <span className="pp-mono">{selectedMatter.progressDone}/{selectedMatter.progressTotal} ({pct}%)</span>
                  </div>
                  <div className="pp-progress-bar" style={{ marginBottom: 8 }}>
                    <div className="pp-progress-fill" data-tone={phaseMeta.tone} style={{ width: `${pct}%` }} />
                  </div>
                  <div className="pp-kv-row">
                    <span className="pp-kv-key">牵头人</span>
                    <span className="pp-kv-val">{owner?.name ?? selectedMatter.ownerAgentId}</span>
                  </div>
                  <div className="pp-kv-row">
                    <span className="pp-kv-key">协助专家</span>
                    <span className="pp-kv-val">{collaborators.length ? collaborators.join("、") : "负责人独立推进"}</span>
                  </div>
                  <div className="pp-insp-callout">{selectedMatter.bossSummary}</div>
                </div>

                {selectedPendingDecisions.length > 0 && (
                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">待你拍板</div>
                    <div className="pp-decision-stack">
                      {selectedPendingDecisions.map((ap) => (
                        <DecisionCard
                          key={ap.id}
                          approval={ap}
                          agent={agentsById.get(ap.agentId)}
                          onResolve={onResolveApproval}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {selectedMatter.task.result?.text && (
                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">负责人交付摘要</div>
                    <div className="pp-insp-callout">{selectedMatter.task.result.text}</div>
                  </div>
                )}

                {deliverables.length > 0 && (
                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">交付产物 ({deliverables.length})</div>
                    {deliverables.map((art) => (
                      <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                    ))}
                  </div>
                )}

                {/* Boss Follow-up Instruction to Lead Owner */}
                {selectedMatter.matterPhase !== "cancelled" && (
                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">给负责人补充指示</div>
                    <div className="pp-instruct-box">
                      <textarea
                        rows={2}
                        className="pp-instruct-input"
                        value={instructionText}
                        placeholder={`直接补充要求给 ${owner?.name ?? "牵头负责人"}…`}
                        onChange={(e) => setInstructionText(e.target.value)}
                      />
                      <button
                        type="button"
                        className="pp-btn-primary"
                        disabled={!instructionText.trim() || instructing}
                        onClick={() => { void sendInstruction(); }}
                      >
                        {instructing ? "发送中…" : "传达给负责人"}
                      </button>
                    </div>
                  </div>
                )}

                <div className="pp-insp-actions" style={{ marginTop: 10, marginBottom: 4 }}>
                  <button
                    type="button"
                    className="pp-btn-primary"
                    onClick={() => onOpenMatterXray(selectedMatter.task.id, "overview")}
                  >
                    进入任务对话与详情 →
                  </button>
                  <Button
                    variant="glass"
                    onClick={() => onOpenMatterXray(selectedMatter.task.id, "dag")}
                  >
                    DAG 依赖图
                  </Button>
                </div>

                {/* Collapsed-by-Default On-Demand X-Ray Preview */}
                <details
                  className="pp-xray-disclosure"
                  onToggle={(e) => {
                    if (e.currentTarget.open && !selectedXray) onLoadXray(selectedMatter.task.id);
                  }}
                >
                  <summary>
                    快速预览幕后（{selectedMatter.subtaskCount} 子任务 · {edges.length} 依赖 · {timeline.length} 协作）
                  </summary>
                  <div className="pp-xray-body">
                    <div className="pp-toolbar-inline" style={{ marginBottom: 4 }}>
                      <button type="button" className="pp-text-link" onClick={() => onOpenMatterXray(selectedMatter.task.id, "dag")}>
                        展开完整 DAG 图 →
                      </button>
                      <button type="button" className="pp-text-link" onClick={() => onOpenMatterXray(selectedMatter.task.id, "handoff")}>
                        完整 Handoff 实录 →
                      </button>
                    </div>
                    <div className="pp-insp-heading">子任务与依赖关系</div>
                    {subtasks.length === 0 ? (
                      <div className="pp-empty-note" style={{ textAlign: "left", padding: "6px 0" }}>
                        当前由牵头负责人直接执行，未拆分子任务。
                      </div>
                    ) : (
                      <div className="pp-xray-list">
                        {subtasks.map((sub) => {
                          const subAgent = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
                          const deps = edges
                            .filter((e) => e.toTaskId === sub.id)
                            .map((e) => subtaskById.get(e.fromTaskId)?.title)
                            .filter(Boolean);
                          return (
                            <div key={sub.id} className="pp-xray-subtask">
                              <div className="pp-xray-subtask-top">
                                <span className="pp-row-title">{sub.title}</span>
                                <span className="pp-mono">{SUBTASK_STATUS_LABELS[sub.status] ?? sub.status}</span>
                              </div>
                              <div className="pp-xray-subtask-meta">
                                <span>{subAgent?.name ?? "专家"}</span>
                                {deps.length > 0 && <span>· 依赖：{deps.join("、")}</span>}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="pp-insp-heading" style={{ marginTop: 12 }}>Agent 沟通与 Handoff 实录</div>
                    {timeline.length === 0 ? (
                      <div className="pp-empty-note" style={{ textAlign: "left", padding: "6px 0" }}>
                        暂无内部协作与交接记录。
                      </div>
                    ) : (
                      <div className="pp-xray-list">
                        {timeline.map((ev) => {
                          const from = ev.fromAgentId ? agentsById.get(ev.fromAgentId)?.name : "老板";
                          const to = ev.toAgentId ? agentsById.get(ev.toAgentId)?.name : undefined;
                          return (
                            <div key={ev.id} className="pp-xray-event">
                              <div className="pp-xray-subtask-top">
                                <span className="pp-mono">{MAIL_KIND_LABELS[ev.subKind] ?? ev.subKind}</span>
                                <span className="pp-mono">{formatShortTime(ev.at)}</span>
                              </div>
                              <div className="pp-xray-event-title">{ev.title}</div>
                              <div className="pp-xray-subtask-meta">
                                {from}{to ? ` → ${to}` : ""}
                              </div>
                              {ev.body && <div className="pp-xray-event-body">{ev.body}</div>}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </details>

                <div className="pp-insp-foot">
                  <div className="pp-insp-actions" style={{ marginBottom: 8 }}>
                    {isActivePhase(selectedMatter.matterPhase) && (
                      <Button variant="glass" data-destructive=""
                        onClick={() => onStopTask(selectedMatter.task.id)}>停止事项</Button>
                    )}
                    {(selectedMatter.matterPhase === "cancelled" || selectedMatter.task.status === "failed" || selectedMatter.task.status === "stopped") && (
                      <button type="button" className="pp-btn-primary"
                        onClick={() => onRetryTask(selectedMatter.task.id)}>重启推进</button>
                    )}
                    <Button variant="glass" onClick={() => onLoadXray(selectedMatter.task.id)}>刷新详情</Button>
                  </div>
                </div>
              </>
            );
          })()}
        </aside>
      </div>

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
  onSetSecretary,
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
  onSetSecretary: (agentId: string) => void;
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
            {a.isSecretary && <span className="pp-secretary-pill">总秘书</span>}
            <span className="pp-mono">@{a.slug}</span>
          </div>
          <div className="pp-agent-row-role">{a.roleTitle || a.description || "专职智能体"}</div>
        </div>
        <span className="pp-mono">{runtimeShortLabel(p)}</span>
      </button>
    );
  };

  return (
    <div className="pp-view-shell">
      <div className="pp-master-detail">
        <section className="pp-stage">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-copy">
              <h1 className="pp-pane-head-title">团队架构</h1>
              <div className="pp-pane-head-sub">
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
            <div className="pp-pane-head-actions">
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

            <h2 className="pp-insp-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span>{selectedAgent.name}</span>
              {selectedAgent.isSecretary && <span className="pp-secretary-pill">总秘书</span>}
            </h2>
            <div className="pp-mono pp-insp-sub">
              @{selectedAgent.slug}{selectedAgent.roleTitle ? ` · ${selectedAgent.roleTitle}` : ""}
            </div>
            <p className="pp-insp-desc">
              {selectedAgent.description || "专职 AI 成员，在独立安全隔离区内自主执行任务。"}
            </p>

            <div className="pp-insp-actions">
              {!selectedAgent.isSecretary ? (
                <button type="button" className="pp-btn-primary"
                  onClick={() => onSetSecretary(selectedAgent.id)}>设为总秘书</button>
              ) : (
                <button type="button" className="pp-btn-primary"
                  onClick={() => onOpenAgentChat(selectedAgent.id)}>进入秘书台</button>
              )}
              <Button variant="glass" onClick={() => onOpenNewTask(selectedAgent.id)}>交代事项</Button>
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
    <div className="pp-view-shell">
      <div className="pp-master-detail">
        <section className="pp-stage">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-copy">
              <h1 className="pp-pane-head-title">工具与能力</h1>
              <p className="pp-pane-head-sub">
                人机共用桌面工具与能力连接器，共 {enabledCount}/{capabilities.length} 项启用
              </p>
            </div>
            <div className="pp-pane-head-actions">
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
    <div className="pp-view-shell">
      <section className="pp-settings-stage" aria-label="系统设置">
        <header className="pp-pane-head">
          <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
          <div className="pp-pane-head-copy">
            <h1 className="pp-pane-head-title">系统设置</h1>
            <p className="pp-pane-head-sub">{currentTab[2]}</p>
          </div>
          <div className="pp-pane-head-actions">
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
    </div>
  );
}
