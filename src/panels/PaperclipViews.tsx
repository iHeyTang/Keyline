import { useMemo, useState } from "react";
import { Button, Switch } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import type {
  AgentProfile, ApprovalRequest, DecisionOption, GoalRecord,
  MatterPhase, MatterSummary, RuntimeProviderRecord, TaskSchedule,
} from "../../packages/agent/protocol.ts";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { AgentPreferences } from "../settings/AgentPreferences";
import { AiPreferences, ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { DeskHeader } from "./DeskHeader";
import { readAgentModelOverride } from "./runtime-provider-picker";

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
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function agentCode(agent: AgentProfile): string {
  if (agent.name.trim()) return agentMonogram(agent.name);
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

export const MATTER_PHASE_META: Record<MatterPhase, { label: string; tone: "busy" | "warn" | "ready" | "muted" }> = {
  triaged: { label: "已立项", tone: "busy" },
  planning: { label: "规划中", tone: "busy" },
  running: { label: "推进中", tone: "busy" },
  recovering: { label: "排查中", tone: "busy" },
  needs_boss: { label: "待拍板", tone: "warn" },
  finalizing: { label: "汇总中", tone: "busy" },
  completed: { label: "已完成", tone: "ready" },
  cancelled: { label: "已终止", tone: "muted" },
};

function MatterStatusGlyph({ phase }: { phase: MatterPhase }) {
  if (phase === "completed") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="ready" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M5.2 8.2 7.1 10.1 10.9 6.1" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (phase === "needs_boss") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="warn" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M5.3 8h5.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (phase === "cancelled") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="muted" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
      </svg>
    );
  }
  return (
    <svg className="pp-subtask-status-icon" data-tone="busy" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" strokeDasharray="3.2 2.4" />
      <circle cx="8" cy="8" r="2.1" fill="currentColor" />
    </svg>
  );
}

function SubtaskStatusGlyph({ status }: { status: string }) {
  if (status === "completed") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="ready" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M5.2 8.2 7.1 10.1 10.9 6.1" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === "failed" || status === "interrupted") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="error" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M5.3 8h5.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "running") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="busy" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" strokeDasharray="3.2 2.4" />
        <circle cx="8" cy="8" r="2.1" fill="currentColor" />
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
              查看任务 →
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
          placeholder="可选：附一句补充要求…"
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
   1. Tasks View — Paperclip-Aligned Single-Column Airy Task Tree
   ============================================================================ */

export function GoalsTasksView({
  goals,
  matters,
  agents,
  schedules,
  approvals,
  onOpenMatterXray,
  onResolveApproval,
  onOpenNewGoal,
  onEditGoal,
  onToggleGoalStatus,
  onDeleteGoal,
  onCreateSchedule,
  onToggleSchedule,
  onDeleteSchedule,
}: {
  goals: GoalRecord[];
  matters: MatterSummary[];
  agents: AgentProfile[];
  schedules: TaskSchedule[];
  approvals: ApprovalRequest[];
  onOpenMatterXray: (rootTaskId: string, tab?: "overview" | "dag" | "handoff") => void;
  onResolveApproval: (id: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => void;
  onOpenNewGoal: () => void;
  onEditGoal: (goal: GoalRecord) => void;
  onToggleGoalStatus: (goal: GoalRecord) => void;
  onDeleteGoal: (goalId: string) => void;
  onCreateSchedule: () => void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
}) {
  const [phaseFilter, setPhaseFilter] = useState<"all" | "needs_boss" | "active" | "completed" | "scheduled">("all");
  const [goalFilter, setGoalFilter] = useState<string>("all");
  const [expandedMatters, setExpandedMatters] = useState<Set<string>>(() => new Set());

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

  const filteredMatters = useMemo(() => matters.filter((m) => {
    if (goalFilter !== "all" && m.task.goalId !== goalFilter) return false;
    if (phaseFilter === "needs_boss") return m.matterPhase === "needs_boss" || m.pendingDecisionCount > 0;
    if (phaseFilter === "active") return isActivePhase(m.matterPhase);
    if (phaseFilter === "completed") return m.matterPhase === "completed" || m.matterPhase === "cancelled";
    return true;
  }), [matters, phaseFilter, goalFilter]);

  const activeGoal = goalFilter !== "all" ? goalsById.get(goalFilter) : undefined;

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="任务"
        actions={phaseFilter === "scheduled" ? (
          <Button variant="glass" onClick={onCreateSchedule}>+ 新建定时任务</Button>
        ) : (
          <Button variant="glass" onClick={onOpenNewGoal}>新建目标</Button>
        )}
      />

      <section className="pp-stage" aria-label="任务列表">
        {/* Clean Minimalist Sub-Navigation Tabs */}
        <div className="pp-subnav-bar">
          <div className="pp-filter-tabs" role="tablist" aria-label="筛选任务">
            {([
              ["all", "全部", 0],
              ["needs_boss", "待拍板", Math.max(needsBossCount, approvals.length)],
              ["active", "进行中", activeCount],
              ["completed", "已完成", 0],
              ["scheduled", "定时任务", schedules.length],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className="pp-filter-tab"
                aria-selected={phaseFilter === key}
                onClick={() => setPhaseFilter(key)}
              >
                <span>{label}</span>
                {count > 0 && <span className="pp-filter-count">{count}</span>}
              </button>
            ))}
          </div>

          {activeGoal && (
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button type="button" className="pp-text-link" onClick={() => onEditGoal(activeGoal)}>编辑目标</button>
              <button type="button" className="pp-text-link" onClick={() => onToggleGoalStatus(activeGoal)}>
                {activeGoal.status === "completed" ? "重启" : "标记完成"}
              </button>
              <button type="button" className="pp-text-link" data-destructive="true" onClick={() => {
                onDeleteGoal(activeGoal.id);
                setGoalFilter("all");
              }}>
                删除
              </button>
              <button type="button" className="pp-text-link" onClick={() => setGoalFilter("all")}>清除筛选</button>
            </div>
          )}
        </div>

        {/* Optional Lightweight Goal Filter Chips (Only Rendered When User Created Goals) */}
        {phaseFilter !== "scheduled" && goals.length > 0 && (
          <div className="pp-goals-strip" aria-label="按目标筛选">
            {goals.map((g) => {
              const pct = g.totalTasks > 0 ? Math.round((g.completedTasks / g.totalTasks) * 100) : 0;
              const selected = goalFilter === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  className="pp-goal-chip"
                  data-selected={selected || undefined}
                  onClick={() => setGoalFilter(selected ? "all" : g.id)}
                >
                  <span>{g.title}</span>
                  <span className="pp-goal-chip-pct">{pct}%</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Main Scroll Area */}
        {phaseFilter === "scheduled" ? (
          <div className="pp-scroll">
            <div className="pp-scroll-centered">
              {schedules.length === 0 ? (
                <div className="pp-empty-note">
                  暂无定时任务。点击右上角「+ 新建定时任务」配置例行自动执行。
                </div>
              ) : (
                <div className="pp-section-card">
                  {schedules.map((s) => {
                    const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
                    return (
                      <div key={s.id} className="pp-list-row">
                        <div className="pp-row-lead">
                          <span className="pp-dot" data-state={s.enabled ? "ready" : "offline"} />
                          <div className="pp-row-copy">
                            <span className="pp-row-title">{s.title}</span>
                            <span className="pp-row-sub">
                              {CADENCE_LABELS[s.cadence]} · {target ? target.name : "自动指派"}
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
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflowY: "auto" }}>
            {/* Pending Boss Decisions (Only Rendered When Urgent) */}
            {approvals.length > 0 && (phaseFilter === "all" || phaseFilter === "needs_boss") && (
              <div style={{ padding: "16px 32px 8px" }}>
                <div className="pp-decision-stack">
                  {approvals.map((ap) => (
                    <DecisionCard
                      key={ap.id}
                      approval={ap}
                      agent={agentsById.get(ap.agentId)}
                      onResolve={onResolveApproval}
                      onOpenMatter={(rootId) => onOpenMatterXray(rootId, "overview")}
                    />
                  ))}
                </div>
              </div>
            )}

            {filteredMatters.length === 0 ? (
              <div className="pp-empty-note" style={{ marginTop: 32 }}>
                暂无任务。点击左侧「新建任务」或在「对话」中交代需求。
              </div>
            ) : (
              <>
                <div className="pp-task-table-head" aria-hidden="true">
                  <span>任务</span>
                  <div className="pp-task-table-head-right">
                    <span>负责人</span>
                    <span style={{ minWidth: 34, textAlign: "right" }}>更新</span>
                  </div>
                </div>
                <div className="pp-task-list-body">
                  {filteredMatters.map((matter) => {
                    const owner = agentsById.get(matter.ownerAgentId);
                    const subtasksPreview = matter.subtasksPreview ?? [];
                    const hasSubtasks = subtasksPreview.length > 0;
                    const isExpanded = hasSubtasks && expandedMatters.has(matter.task.id);

                    return (
                      <div key={matter.task.id} className="pp-matter-tree-group">
                        <div className="pp-matter-row-wrap">
                          {hasSubtasks ? (
                            <button
                              type="button"
                              className="pp-tree-chevron"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? `收起 ${matter.task.title} 的子任务` : `展开 ${matter.task.title} 的 ${subtasksPreview.length} 项子任务`}
                              onClick={() => toggleMatterExpanded(matter.task.id)}
                            >
                              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                {isExpanded ? <path d="M2.5 4.3 6 7.8l3.5-3.5" /> : <path d="M4.3 2.5 7.8 6 4.3 9.5" />}
                              </svg>
                            </button>
                          ) : (
                            <span className="pp-tree-chevron-spacer" aria-hidden="true" />
                          )}
                          <button
                            type="button"
                            className="pp-matter-row"
                            onClick={() => onOpenMatterXray(matter.task.id, "overview")}
                          >
                            <MatterStatusGlyph phase={matter.matterPhase} />
                            <div className="pp-matter-copy">
                              <div className="pp-matter-top">
                                <span className="pp-matter-title">{matter.task.title}</span>
                              </div>
                              <div className="pp-matter-meta">
                                {matter.progressTotal > 1 && (
                                  <span className="pp-matter-progress-pill">
                                    {matter.progressDone}/{matter.progressTotal}
                                  </span>
                                )}
                                <span className="pp-matter-owner">{owner?.name ?? "自动指派"}</span>
                                <span className="pp-matter-time">{formatShortTime(matter.task.updatedAt)}</span>
                              </div>
                            </div>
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
                                  {subAgent && (
                                    <span className="pp-subtask-tree-agent">{subAgent.name}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   2. Experts View — Serene Flat User-Owned Agents List + On-Demand Hairline Drawer
   ============================================================================ */

export function TeamOrgView({
  agents,
  providers,
  matters,
  activeRunCounts,
  onCreateAgent,
  onEditAgent,
  onDeleteAgent,
  onOpenAgentChat,
  onOpenNewTask,
  onOpenMatterXray,
}: {
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  matters: MatterSummary[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  onCreateAgent: (provider?: RuntimeProviderRecord) => void;
  onEditAgent: (agent: AgentProfile) => void;
  onDeleteAgent: (agentId: string) => Promise<void> | void;
  onOpenAgentChat: (agentId: string) => void;
  onOpenNewTask: (agentId: string) => void;
  onOpenMatterXray: (rootTaskId: string, tab?: "overview" | "dag" | "handoff") => void;
}) {
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const selectedAgent = useMemo(
    () => (selectedAgentId ? agentsById.get(selectedAgentId) : undefined) ?? null,
    [agentsById, selectedAgentId],
  );
  const selectedProvider = selectedAgent ? providersById.get(selectedAgent.runtimeProviderId) : undefined;
  const selectedBusy = selectedAgent ? (activeRunCounts.byAgent[selectedAgent.id] ?? 0) > 0 : false;
  const selectedState: "busy" | "ready" | "offline" = selectedBusy ? "busy" : selectedProvider?.available ? "ready" : "offline";
  const canDeleteSelected = Boolean(selectedAgent && selectedAgent.id !== "agent:general");

  const selectedAgentMatters = useMemo(() => {
    if (!selectedAgent) return [];
    return matters
      .filter((m) => m.ownerAgentId === selectedAgent.id || m.collaboratorIds.includes(selectedAgent.id))
      .slice(0, 6);
  }, [matters, selectedAgent]);

  const handleConfirmDelete = async (agentId: string) => {
    setDeleting(true);
    try {
      await onDeleteAgent(agentId);
      setConfirmDeleteId(null);
      if (selectedAgentId === agentId) setSelectedAgentId("");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="专家"
        actions={(
          <Button variant="glass" onClick={() => onCreateAgent()}>
            + 新建专家
          </Button>
        )}
      />

      <div className="pp-master-detail" data-inspector-open={selectedAgent ? "true" : "false"}>
        <section className="pp-stage" aria-label="我的智能体列表">
          <div className="pp-scroll">
            <div className="pp-scroll-centered">
              {agents.length === 0 ? (
                <div className="pp-empty-note">
                  还没有智能体。点击右上角「+ 新建专家」添加。
                </div>
              ) : (
                <div className="pp-section-card" role="listbox" aria-label="我的智能体列表">
                  {agents.map((a) => {
                    const p = providersById.get(a.runtimeProviderId);
                    const busy = (activeRunCounts.byAgent[a.id] ?? 0) > 0;
                    const state: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
                    const isSelected = selectedAgent?.id === a.id;

                    return (
                      <button
                        key={a.id}
                        type="button"
                        role="option"
                        className="pp-agent-row"
                        aria-selected={isSelected}
                        onClick={() => {
                          setSelectedAgentId((prev) => (prev === a.id ? "" : a.id));
                          setConfirmDeleteId(null);
                        }}
                      >
                        <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                          <span>{agentCode(a)}</span>
                          <span className="pp-conv-dot" data-state={state} />
                        </span>
                        <div className="pp-agent-row-copy">
                          <div className="pp-agent-row-top">
                            <span className="pp-agent-row-name">{a.name}</span>
                          </div>
                          <div className="pp-agent-row-role">
                            {a.description || a.roleTitle || "自定义智能体"}
                          </div>
                        </div>
                        {state !== "ready" && (
                          <div className="pp-agent-row-trail">
                            <span className="pp-agent-state-label" data-state={state}>
                              {busy && <span className="pp-dot" data-state="busy" />}
                              <span>{busy ? "工作中" : "未就绪"}</span>
                            </span>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              {agents.length === 1 && (
                <div className="pp-empty-note" style={{ paddingTop: 20 }}>
                  点开上方智能体可自定义名字与人格，或点击右上角「+ 新建专家」组建你的专属协作团队。
                </div>
              )}
            </div>
          </div>
        </section>

        {selectedAgent && (
          <aside className="pp-inspector-pane" aria-label="专家详情">
            <div className="pp-insp-top">
              <div>
                <h2 className="pp-insp-title">{selectedAgent.name}</h2>
                <div className="pp-insp-sub">
                  {selectedAgent.roleTitle || runtimeShortLabel(selectedProvider)}
                  {selectedState !== "ready" ? ` · ${selectedBusy ? "工作中" : "引擎未就绪"}` : ""}
                </div>
              </div>
              <button
                type="button"
                className="pp-icon-close-btn"
                aria-label="关闭详情"
                onClick={() => {
                  setSelectedAgentId("");
                  setConfirmDeleteId(null);
                }}
              >
                ×
              </button>
            </div>

            <p className="pp-insp-desc">
              {selectedAgent.description || selectedAgent.roleTitle || "自定义智能体。"}
            </p>

            <div className="pp-insp-actions">
              <button type="button" className="pp-btn-primary"
                onClick={() => onOpenAgentChat(selectedAgent.id)}>
                开始对话
              </button>
              <Button variant="glass" onClick={() => onOpenNewTask(selectedAgent.id)}>
                派发任务
              </Button>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">
                <span>参与的任务</span>
                {selectedAgentMatters.length > 0 && (
                  <span className="pp-mono">{selectedAgentMatters.length}</span>
                )}
              </div>
              {selectedAgentMatters.length === 0 ? (
                <div className="pp-row-sub" style={{ padding: "2px 0" }}>
                  暂无负责中的任务
                </div>
              ) : (
                <div className="pp-xray-list">
                  {selectedAgentMatters.map((m) => {
                    const pm = MATTER_PHASE_META[m.matterPhase] ?? MATTER_PHASE_META.running;
                    return (
                      <button
                        key={m.task.id}
                        type="button"
                        className="pp-agent-task-item"
                        onClick={() => onOpenMatterXray(m.task.id, "overview")}
                      >
                        <span className="pp-dot" data-state={pm.tone === "muted" ? "offline" : pm.tone} />
                        <span className="pp-agent-task-title">{m.task.title}</span>
                        {m.progressTotal > 1 && (
                          <span className="pp-mono">{m.progressDone}/{m.progressTotal}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">配置</div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">引擎</span>
                <span className="pp-kv-val pp-mono">{runtimeShortLabel(selectedProvider)}</span>
              </div>
              {readAgentModelOverride(selectedAgent) && (
                <div className="pp-kv-row">
                  <span className="pp-kv-key">模型</span>
                  <span className="pp-kv-val pp-mono">{readAgentModelOverride(selectedAgent)}</span>
                </div>
              )}
              <div className="pp-kv-row">
                <span className="pp-kv-key">记忆</span>
                <span className="pp-kv-val">
                  {selectedAgent.memoryMode === "shared_global"
                    ? "共享全局记忆"
                    : selectedAgent.memoryMode === "private_only"
                      ? "仅私有记忆"
                      : "读全局 · 写私有"}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">工作区</span>
                <span className="pp-kv-val">
                  {selectedAgent.workspacePolicy === "shared" ? "直接访问原目录" : "安全隔离"}
                </span>
              </div>
            </div>

            <div className="pp-insp-foot">
              {confirmDeleteId === selectedAgent.id ? (
                <div className="pp-toolbar-inline">
                  <span className="pp-row-sub">确认移除？</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button variant="text" size="small" disabled={deleting}
                      onClick={() => setConfirmDeleteId(null)}>
                      取消
                    </Button>
                    <Button variant="glass" size="small" data-destructive="" disabled={deleting}
                      onClick={() => { void handleConfirmDelete(selectedAgent.id); }}>
                      {deleting ? "移除中…" : "确认"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="pp-toolbar-inline">
                  <Button variant="glass" onClick={() => onEditAgent(selectedAgent)}>
                    编辑设定…
                  </Button>
                  {canDeleteSelected && (
                    <button
                      type="button"
                      className="pp-text-link"
                      data-destructive="true"
                      onClick={() => setConfirmDeleteId(selectedAgent.id)}
                    >
                      移除
                    </button>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
   3. Capabilities Connector View (Legacy Standalone Export Kept Compatible)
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
  const selectedCap = capabilities.find((c) => c.id === selectedCapId) ?? capabilities[0] ?? null;

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="能力"
        actions={<Button variant="glass" onClick={onImportCapability}>导入能力包…</Button>}
      />
      <div className="pp-master-detail">
        <section className="pp-stage">
          <div className="pp-scroll">
            {capabilities.length === 0 ? (
              <div className="pp-empty-note">未检测到已安装的桌面能力连接器。</div>
            ) : (
              <div className="pp-section-card">
                {capabilities.map((cap) => {
                  const risky = cap.requiresApproval || RISKY_EXTENSION_IDS.has(cap.id);
                  const isSelected = selectedCap?.id === cap.id;
                  return (
                    <div key={cap.id} className="pp-list-row"
                      style={{
                        cursor: "pointer",
                        background: isSelected ? "var(--pp-row-selected)" : undefined,
                        opacity: cap.enabled ? 1 : 0.56,
                      }}
                      onClick={() => setSelectedCapId(cap.id)}>
                      <div className="pp-row-lead">
                        <span className="pp-cap-icon" aria-hidden="true">
                          <ExtensionIcon dataUrl={cap.iconDataUrl} />
                        </span>
                        <div className="pp-row-copy">
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span className="pp-row-title">{cap.title}</span>
                            {risky && <span className="pp-warn-mono">需审批</span>}
                          </div>
                          <span className="pp-row-sub pp-mono">{cap.id}</span>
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
            <div className="pp-empty-note">选择左侧任意能力查看授权。</div>
          ) : (
            <>
              <div className="pp-insp-top">
                <h2 className="pp-insp-title">{selectedCap.title}</h2>
                <Switch checked={selectedCap.enabled} aria-label={`启停 ${selectedCap.title}`}
                  onChange={(e) => onToggleEnabled(selectedCap.id, e.target.checked)} />
              </div>
              <div className="pp-mono pp-insp-sub">{selectedCap.id}</div>

              <div className="pp-insp-group">
                <div className="pp-insp-heading">成员授权</div>
                {agents.map((a) => {
                  const wildcard = a.extensionIds.includes("*");
                  const granted = wildcard || a.extensionIds.includes(selectedCap.id);
                  return (
                    <div key={a.id} className="pp-kv-row">
                      <span style={{ color: "var(--keyline-text-primary)" }}>{a.name}</span>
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
   4. Integrated Settings View — Clean Paper Sheet + Minimal Sub-Nav Tabs
   ============================================================================ */

const SETTINGS_TABS: readonly [SettingsPageId, string][] = [
  ["ai", "AI 服务"],
  ["agent", "Agent"],
  ["shortcuts", "快捷键"],
  ["context", "随境面板"],
];

export function SettingsView({
  page,
  onChangePage,
  backLabel,
  onBack,
}: {
  page: SettingsPageId;
  onChangePage: (next: SettingsPageId) => void;
  backLabel?: string;
  onBack?: () => void;
}) {
  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="设置"
        leading={onBack ? (
          <Button variant="text" size="small" onClick={onBack}>
            ← {backLabel || "返回"}
          </Button>
        ) : undefined}
      />
      <section className="pp-settings-stage" aria-label="系统设置">
        <div className="pp-subnav-bar">
          <div className="pp-filter-tabs" role="tablist" aria-label="系统设置分类">
            {SETTINGS_TABS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                className="pp-filter-tab"
                aria-selected={page === id}
                onClick={() => onChangePage(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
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
