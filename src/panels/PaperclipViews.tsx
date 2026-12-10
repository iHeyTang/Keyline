import { invoke } from "@tauri-apps/api/core";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Button, CapsuleSelect, Switch, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type {
  AgentProfile, ApprovalRequest, DecisionOption, FolderWatcher,
  MatterPhase, MatterSummary, QuickAction, RuntimeProviderRecord, ScheduleRunHistoryItem, TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { AiPreferences, ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { SystemPermissionsPreferences } from "../settings/SystemPermissionsPreferences";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { fetchSystemPermissions } from "../shared/system-permissions";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { DeskHeader } from "./DeskHeader";
import { PartnerAvatar } from "./PartnerAvatar";
import { readAgentModelOverride } from "./runtime-provider-picker";

const AgentRuntimeSettings = lazy(() => import("../settings/AgentRuntimeSettings"));
const AgentSkills = lazy(() => import("../settings/AgentSkills"));
const ExtensionManager = lazy(() =>
  import("../settings/ExtensionManager").then(({ ExtensionManager }) => ({ default: ExtensionManager })),
);
const DesktopPetSettings = lazy(() =>
  import("../settings/DesktopPetSettings").then(({ DesktopPetSettings }) => ({ default: DesktopPetSettings })),
);

export type SettingsPageId =
  | "runtimes"
  | "skills"
  | "extensions"
  | "ai"
  | "shortcuts"
  | "context"
  | "notifications"
  | "desktop-pet"
  | "permissions";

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
  if (!provider) return "未绑定引擎";
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  if (provider.preset === "codex") return ver ? `Codex ${ver}` : "Codex CLI";
  if (provider.preset === "claude") return ver ? `Claude ${ver}` : "Claude Code";
  if (provider.preset === "gemini") return ver ? `Gemini ${ver}` : "Gemini CLI";
  if (provider.preset === "dsh") return ver ? `DeepSeek ${ver}` : "DeepSeek Harness";
  const entry = findRuntimeCatalogEntry(provider);
  if (entry) return ver ? `${entry.shortName} ${ver}` : entry.shortName;
  return provider.name;
}

export const MATTER_PHASE_META: Record<MatterPhase, { label: string; tone: "busy" | "warn" | "ready" | "muted" }> = {
  triaged: { label: "已立项", tone: "busy" },
  planning: { label: "规划中", tone: "busy" },
  running: { label: "推进中", tone: "busy" },
  recovering: { label: "排查中", tone: "busy" },
  needs_boss: { label: "待确认", tone: "warn" },
  finalizing: { label: "汇总中", tone: "busy" },
  completed: { label: "已完成", tone: "ready" },
  interrupted: { label: "已中断", tone: "warn" },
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
  if (phase === "interrupted") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="warn" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M6.4 5.5v5M9.6 5.5v5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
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
  const isExternalSend = approval.actionKind === "external_send"
    && typeof approval.detail?.endpointId === "string"
    && Boolean(approval.detail.endpointId.trim())
    && typeof approval.detail?.externalChatId === "string"
    && Boolean(approval.detail.externalChatId.trim());
  const initialDraftText = isExternalSend && typeof approval.detail?.text === "string"
    ? approval.detail.text.trim()
    : "";
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState(initialDraftText);

  useEffect(() => {
    setDraftText(initialDraftText);
    setEditingDraft(false);
    setNote("");
  }, [approval.id, initialDraftText]);

  const baseOptions: DecisionOption[] = approval.options?.length
    ? approval.options
    : [
        { id: "approve", label: "批准执行", tone: "primary" },
        { id: "reject", label: "驳回", tone: "destructive" },
      ];
  const options: DecisionOption[] = isExternalSend && !baseOptions.some((opt) => opt.id === "approve_and_auto_send")
    ? [
        ...baseOptions.filter((opt) => opt.tone !== "destructive" && opt.id !== "reject" && opt.id !== "decline"),
        {
          id: "approve_and_auto_send",
          label: "批准并以后自动发送",
          description: "发送本次回复，并将该连接改为自动发送（后续不再审批）",
          tone: "default",
        },
        ...baseOptions.filter((opt) => opt.tone === "destructive" || opt.id === "reject" || opt.id === "decline"),
      ]
    : baseOptions;
  const externalDraftText = isExternalSend && !compact && initialDraftText ? initialDraftText : undefined;
  const summaryText = externalDraftText ?? approval.summary;

  const detailMetaLines: string[] = [];
  if (approval.detail && typeof approval.detail === "object") {
    const d = approval.detail as Record<string, unknown>;
    const engineName = typeof d.engine === "string" && d.engine.trim()
      ? d.engine.trim()
      : (typeof d.runtimeName === "string" && d.runtimeName.trim() ? d.runtimeName.trim() : "");
    if (engineName && !compact) detailMetaLines.push(`引擎：${engineName}`);
    if (typeof d.command === "string" && d.command.trim()) {
      const cmd = d.command.trim();
      detailMetaLines.push(`命令：${compact && cmd.length > 140 ? `${cmd.slice(0, 139)}…` : cmd}`);
    }
    if (typeof d.networkHost === "string" && d.networkHost.trim()) {
      detailMetaLines.push(`主机：${d.networkHost.trim()}`);
    }
    if (typeof d.cwd === "string" && d.cwd.trim() && (!compact || !d.command)) {
      detailMetaLines.push(`目录：${d.cwd.trim()}`);
    }
    if (Array.isArray(d.paths) && d.paths.length > 0) {
      const pList = d.paths.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      if (pList.length > 0) {
        detailMetaLines.push(`路径：${pList.slice(0, compact ? 2 : 5).join(", ")}${pList.length > (compact ? 2 : 5) ? ` 等 ${pList.length} 项` : ""}`);
      }
    }
    if (approval.actionKind === "cross_channel_history") {
      if (typeof d.requestedPlatform === "string") detailMetaLines.push(`目标渠道：${d.requestedPlatform}`);
      if (typeof d.query === "string" && d.query.trim()) detailMetaLines.push(`检索词：${d.query.trim()}`);
    } else if (approval.actionKind === "extension_write") {
      if (typeof d.extensionId === "string") detailMetaLines.push(`扩展：${d.extensionId}`);
    }
    if (!compact && typeof d.toolName === "string" && d.toolName.trim() && !d.command) {
      detailMetaLines.push(`工具：${d.toolName.trim()}`);
    }
  }

  const triggerOption = (opt: DecisionOption) => {
    const isReject = opt.id === "cancel" || opt.id === "reject" || opt.id === "decline" || opt.tone === "destructive";
    const resolvedNote = isExternalSend
      ? (editingDraft && draftText.trim() && draftText.trim() !== initialDraftText ? draftText.trim() : undefined)
      : (note.trim() || undefined);
    onResolve(approval.id, isReject ? "rejected" : "approved", opt.id, resolvedNote);
    setNote("");
    setEditingDraft(false);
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

      {isExternalSend && !compact ? (
        <div className="pp-decision-draft-box">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
            <span style={{ fontSize: 11.5, color: "var(--muted)", fontWeight: 500 }}>即将发送的外部正文</span>
            <button
              type="button"
              className="pp-text-link"
              onClick={() => setEditingDraft((v) => !v)}
            >
              {editingDraft ? "完成编辑" : "编辑发送正文"}
            </button>
          </div>
          {editingDraft ? (
            <textarea
              className="keyline-input pp-decision-note-input"
              rows={4}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              style={{ width: "100%", resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
            />
          ) : (
            <p className="pp-decision-summary">{draftText || summaryText}</p>
          )}
        </div>
      ) : (
        summaryText && <p className="pp-decision-summary">{summaryText}</p>
      )}

      {detailMetaLines.length > 0 && (
        <div className="pp-mono" style={{ fontSize: 11.5, color: "var(--muted)", padding: "6px 8px", borderRadius: 8, background: "var(--surface-soft, rgba(127,127,127,0.08))", display: "flex", flexDirection: "column", gap: 2 }}>
          {detailMetaLines.map((line, idx) => <span key={idx}>{line}</span>)}
        </div>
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

      {!compact && !isExternalSend && (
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

export function TasksView({
  matters,
  agents,
  schedules,
  watchers = [],
  playbooks = [],
  connectors = [],
  approvals,
  agentFilter = "all",
  onAgentFilterChange,
  onOpenMatterXray,
  onDeleteMatter,
  onResolveApproval,
  onCreateTask,
  onCreateSchedule,
  onEditSchedule,
  onRunScheduleNow,
  onToggleSchedule,
  onDeleteSchedule,
  onCreateWatcher,
  onEditWatcher,
  onToggleWatcher,
  onDeleteWatcher,
  onScanWatcherNow,
}: {
  matters: MatterSummary[];
  agents: AgentProfile[];
  schedules: TaskSchedule[];
  watchers?: FolderWatcher[];
  playbooks?: QuickAction[];
  connectors?: PartnerConnectorRecord[];
  approvals: ApprovalRequest[];
  agentFilter?: string;
  onAgentFilterChange?: (agentId: string) => void;
  onOpenMatterXray: (rootTaskId: string) => void;
  onDeleteMatter?: (matter: MatterSummary) => void;
  onResolveApproval: (id: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => void;
  onCreateTask: (assigneeId?: string) => void;
  onCreateSchedule: () => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<void> | void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onCreateWatcher?: () => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
}) {
  const [phaseFilter, setPhaseFilter] = useState<"all" | "active" | "completed" | "scheduled">("all");
  const [localAgentFilter, setLocalAgentFilter] = useState<string>("all");
  const [expandedMatters, setExpandedMatters] = useState<Set<string>>(() => new Set());
  const [expandedScheduleId, setExpandedScheduleId] = useState<string | null>(null);
  const [scheduleHistoryMap, setScheduleHistoryMap] = useState<Record<string, ScheduleRunHistoryItem[]>>({});
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [scanningWatcherId, setScanningWatcherId] = useState<string | null>(null);

  const toggleScheduleHistory = (scheduleId: string) => {
    if (expandedScheduleId === scheduleId) {
      setExpandedScheduleId(null);
      return;
    }
    setExpandedScheduleId(scheduleId);
    setLoadingHistoryId(scheduleId);
    void invoke<ScheduleRunHistoryItem[]>("agent_workspace_rpc", {
      method: "schedule_history",
      args: { scheduleId, limit: 12 },
    })
      .then((items) => {
        setScheduleHistoryMap((prev) => ({
          ...prev,
          [scheduleId]: Array.isArray(items) ? items : [],
        }));
      })
      .catch(() => {
        setScheduleHistoryMap((prev) => ({ ...prev, [scheduleId]: prev[scheduleId] ?? [] }));
      })
      .finally(() => {
        setLoadingHistoryId((curr) => (curr === scheduleId ? null : curr));
      });
  };

  const currentAgentFilter = onAgentFilterChange ? agentFilter : localAgentFilter;
  const setCurrentAgentFilter = onAgentFilterChange ?? setLocalAgentFilter;

  const toggleMatterExpanded = (matterId: string) => {
    setExpandedMatters((prev) => {
      const next = new Set(prev);
      if (next.has(matterId)) next.delete(matterId);
      else next.add(matterId);
      return next;
    });
  };

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);

  const effectiveAgentFilter = currentAgentFilter !== "all" && activeAgents.some((a) => a.id === currentAgentFilter)
    ? currentAgentFilter
    : "all";
  const activeFilterAgent = effectiveAgentFilter !== "all" ? agentsById.get(effectiveAgentFilter) : undefined;

  const isActiveMatter = (m: MatterSummary) => (
    m.matterPhase === "triaged"
    || m.matterPhase === "planning"
    || m.matterPhase === "running"
    || m.matterPhase === "recovering"
    || m.matterPhase === "finalizing"
    || m.matterPhase === "needs_boss"
    || m.matterPhase === "interrupted"
    || m.pendingDecisionCount > 0
  );

  const agentScopedMatters = useMemo(() => {
    if (effectiveAgentFilter === "all") return matters;
    return matters.filter(
      (m) => m.ownerAgentId === effectiveAgentFilter || m.collaboratorIds.includes(effectiveAgentFilter),
    );
  }, [matters, effectiveAgentFilter]);

  const filteredSchedules = useMemo(() => {
    if (effectiveAgentFilter === "all") return schedules;
    return schedules.filter((s) => s.targetAgentId === effectiveAgentFilter);
  }, [schedules, effectiveAgentFilter]);

  const filteredWatchers = useMemo(() => {
    if (effectiveAgentFilter === "all") return watchers;
    return watchers.filter((w) => w.targetAgentId === effectiveAgentFilter);
  }, [watchers, effectiveAgentFilter]);

  const playbooksById = useMemo(() => new Map(playbooks.map((p) => [p.id, p])), [playbooks]);
  const connectorsByBindingId = useMemo(
    () => new Map(connectors.map((c) => [c.binding.id, c])),
    [connectors],
  );

  const filteredApprovals = useMemo(() => {
    if (effectiveAgentFilter === "all") return approvals;
    return approvals.filter((ap) => ap.agentId === effectiveAgentFilter);
  }, [approvals, effectiveAgentFilter]);

  const activeCount = useMemo(
    () => agentScopedMatters.filter((m) => isActiveMatter(m)).length,
    [agentScopedMatters],
  );

  const filteredMatters = useMemo(() => agentScopedMatters.filter((m) => {
    if (phaseFilter === "active") return isActiveMatter(m);
    if (phaseFilter === "completed") return m.matterPhase === "completed" || m.matterPhase === "cancelled";
    return true;
  }), [agentScopedMatters, phaseFilter]);

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="任务"
        actions={phaseFilter === "scheduled" ? (
          <div className="pp-header-action-group">
            {onCreateWatcher && (
              <Button variant="glass" onClick={onCreateWatcher}>+ 文件夹监听</Button>
            )}
            <Button variant="glass" onClick={onCreateSchedule}>+ 新建定时任务</Button>
          </div>
        ) : (
          <Button variant="glass" onClick={() => onCreateTask(activeFilterAgent?.id)}>+ 新建任务</Button>
        )}
      />

      <section className="pp-stage" aria-label="任务列表">
        {/* Clean Minimalist Sub-Navigation Tabs */}
        <div className="pp-subnav-bar">
          <div className="pp-filter-tabs" role="tablist" aria-label="筛选任务">
            {([
              ["all", "全部", 0],
              ["active", "进行中", activeCount],
              ["completed", "已完成", 0],
              ["scheduled", "定时与自动", filteredSchedules.length + filteredWatchers.length],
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

          <div className="pp-subnav-tools">
            {activeAgents.length > 0 && (
              <CapsuleSelect
                variant="compact"
                className="pp-subnav-select"
                aria-label="按伙伴筛选任务"
                selectedLabel={activeFilterAgent ? activeFilterAgent.name : "全部伙伴"}
                value={effectiveAgentFilter}
                onChange={(e) => setCurrentAgentFilter(e.target.value)}
              >
                <option value="all">全部伙伴</option>
                {activeAgents.map((ag) => (
                  <option key={ag.id} value={ag.id}>{ag.name}</option>
                ))}
              </CapsuleSelect>
            )}
          </div>
        </div>

        {/* Main Scroll Area */}
        {phaseFilter === "scheduled" ? (
          <div className="pp-scroll">
            <div className="pp-scroll-centered pp-automation-stack">
              <div className="pp-automation-section">
                <div className="pp-automation-head">
                  <div>
                    <h3 className="pp-automation-title">定时计划</h3>
                    <p className="pp-automation-desc">按周期自动唤醒伙伴，可绑定 /Playbook、仅在有变化时提醒并推送到飞书或钉钉。</p>
                  </div>
                </div>
                {filteredSchedules.length === 0 ? (
                  <div className="pp-empty-note">
                    {activeFilterAgent ? (
                      <>
                        <span>「{activeFilterAgent.name}」暂无定时任务。</span>
                        <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => setCurrentAgentFilter("all")}>
                          查看全部伙伴
                        </button>
                      </>
                    ) : (
                      "暂无定时任务。点击右上角「+ 新建定时任务」配置例行自动执行。"
                    )}
                  </div>
                ) : (
                  <div className="pp-section-card">
                    {filteredSchedules.map((s) => {
                      const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
                      const linkedPlaybook = s.playbookId ? playbooksById.get(s.playbookId) : undefined;
                      const linkedConnector = s.notifyConnectorBindingId
                        ? connectorsByBindingId.get(s.notifyConnectorBindingId)
                        : undefined;
                      const historyOpen = expandedScheduleId === s.id;
                      const historyItems = scheduleHistoryMap[s.id] ?? [];
                      const isHistoryLoading = loadingHistoryId === s.id;
                      const isRunningNow = runningScheduleId === s.id;
                      return (
                        <div key={s.id} className="pp-schedule-row-group">
                          <div className="pp-list-row">
                            <div className="pp-row-lead">
                              <span className="pp-dot" data-state={s.enabled ? "ready" : "offline"} />
                              <div className="pp-row-copy">
                                <span className="pp-row-title-line">
                                  <span className="pp-row-title">{s.title}</span>
                                  {linkedPlaybook && (
                                    <span className="pp-auto-badge">
                                      /{linkedPlaybook.slashSlug || linkedPlaybook.title}
                                    </span>
                                  )}
                                  {linkedConnector && (
                                    <span className="pp-auto-badge">
                                      推送 · {linkedConnector.endpoint.label}
                                    </span>
                                  )}
                                  {s.onlyNotifyOnChange && (
                                    <span className="pp-auto-badge">仅变化提醒</span>
                                  )}
                                </span>
                                <span className="pp-row-sub">
                                  {describeScheduleRule(s)} · {target ? target.name : "自动指派"}
                                  {s.enabled && s.nextAt ? ` · 下次 ${formatNextRunLabel(s.nextAt)}` : " · 已暂停"}
                                  {s.lastSkippedUnchangedAt ? " · 最近一次无变化已静默" : ""}
                                </span>
                              </div>
                            </div>
                            <div className="pp-row-trail">
                              {onRunScheduleNow && (
                                <button
                                  type="button"
                                  className="pp-text-link"
                                  disabled={isRunningNow}
                                  onClick={() => {
                                    setRunningScheduleId(s.id);
                                    void Promise.resolve(onRunScheduleNow(s.id))
                                      .finally(() => setRunningScheduleId((curr) => (curr === s.id ? null : curr)));
                                  }}
                                >
                                  {isRunningNow ? "派发中…" : "立即试跑"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="pp-text-link"
                                onClick={() => toggleScheduleHistory(s.id)}
                              >
                                {historyOpen ? "收起记录" : "记录"}
                              </button>
                              {onEditSchedule && (
                                <button
                                  type="button"
                                  className="pp-text-link"
                                  onClick={() => onEditSchedule(s)}
                                >
                                  编辑
                                </button>
                              )}
                              <Switch checked={s.enabled} aria-label={`启停 ${s.title}`}
                                onChange={(e) => onToggleSchedule(s.id, e.target.checked)} />
                              <button type="button" className="pp-text-link" data-destructive="true"
                                onClick={() => onDeleteSchedule(s.id)}>删除</button>
                            </div>
                          </div>
                          {historyOpen && (
                            <div className="pp-schedule-history">
                              {isHistoryLoading ? (
                                <div className="pp-schedule-history-empty">正在读取执行记录…</div>
                              ) : historyItems.length === 0 ? (
                                <div className="pp-schedule-history-empty">
                                  暂无执行记录，可点击「立即试跑」验证效果。
                                </div>
                              ) : (
                                historyItems.map((item) => {
                                  const phaseInfo = item.matterPhase
                                    ? MATTER_PHASE_META[item.matterPhase]
                                    : undefined;
                                  const tone = phaseInfo?.tone
                                    ?? (item.status === "completed" ? "ready" : item.status === "failed" ? "error" : item.status === "running" ? "busy" : "muted");
                                  const statusLabel = phaseInfo?.label
                                    ?? (item.status === "completed" ? "已完成" : item.status === "failed" ? "失败" : item.status === "running" ? "执行中" : "已停止");
                                  return (
                                    <button
                                      key={item.id}
                                      type="button"
                                      className="pp-schedule-history-row"
                                      onClick={() => onOpenMatterXray(item.id)}
                                    >
                                      <span className="pp-dot" data-state={tone === "muted" ? "offline" : tone} />
                                      <span className="pp-schedule-history-time pp-mono">
                                        {new Date(item.scheduledAt ?? item.createdAt).toLocaleString("zh-CN")}
                                      </span>
                                      <span className="pp-schedule-history-status">{statusLabel}</span>
                                      {item.error && <span className="pp-schedule-history-err">{item.error}</span>}
                                      <span className="pp-schedule-history-open">查看详情 →</span>
                                    </button>
                                  );
                                })
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="pp-automation-section">
                <div className="pp-automation-head">
                  <div>
                    <h3 className="pp-automation-title">文件夹自动监听</h3>
                    <p className="pp-automation-desc">监控本地目录（如发票、合同或下载文件夹），新文件落地即自动交给伙伴处理并汇报。</p>
                  </div>
                  {onCreateWatcher && (
                    <button type="button" className="pp-text-link" onClick={onCreateWatcher}>
                      + 新建监听
                    </button>
                  )}
                </div>
                {filteredWatchers.length === 0 ? (
                  <div className="pp-empty-note">
                    暂无文件夹监听规则。开启后仅处理新增文件，不会重复扫描历史旧文件。
                  </div>
                ) : (
                  <div className="pp-section-card">
                    {filteredWatchers.map((w) => {
                      const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
                      const linkedPlaybook = w.playbookId ? playbooksById.get(w.playbookId) : undefined;
                      const linkedConnector = w.notifyConnectorBindingId
                        ? connectorsByBindingId.get(w.notifyConnectorBindingId)
                        : undefined;
                      const isScanning = scanningWatcherId === w.id;
                      const extLabel = w.extensions.length > 0 ? w.extensions.join(" ") : "全部文件";
                      return (
                        <div key={w.id} className="pp-schedule-row-group">
                          <div className="pp-list-row">
                            <div className="pp-row-lead">
                              <span className="pp-dot" data-state={w.enabled ? "ready" : "offline"} />
                              <div className="pp-row-copy">
                                <span className="pp-row-title-line">
                                  <span className="pp-row-title">{w.title}</span>
                                  <span className="pp-auto-badge">{extLabel}</span>
                                  {linkedPlaybook && (
                                    <span className="pp-auto-badge">
                                      /{linkedPlaybook.slashSlug || linkedPlaybook.title}
                                    </span>
                                  )}
                                  {linkedConnector && (
                                    <span className="pp-auto-badge">
                                      推送 · {linkedConnector.endpoint.label}
                                    </span>
                                  )}
                                </span>
                                <span className="pp-row-sub">
                                  <span className="pp-mono">{w.folderPath}</span>
                                  {" · "}
                                  {target ? target.name : "总秘书"}
                                  {w.triggerCount > 0
                                    ? ` · 已自动处理 ${w.triggerCount} 个文件${w.lastFileName ? `（最近：${w.lastFileName}）` : ""}`
                                    : w.enabled ? " · 监听中，等待新文件" : " · 已暂停"}
                                </span>
                              </div>
                            </div>
                            <div className="pp-row-trail">
                              {onScanWatcherNow && w.enabled && (
                                <button
                                  type="button"
                                  className="pp-text-link"
                                  disabled={isScanning}
                                  onClick={() => {
                                    setScanningWatcherId(w.id);
                                    void Promise.resolve(onScanWatcherNow(w.id))
                                      .finally(() => setScanningWatcherId((curr) => (curr === w.id ? null : curr)));
                                  }}
                                >
                                  {isScanning ? "扫描中…" : "立即扫描"}
                                </button>
                              )}
                              {onEditWatcher && (
                                <button
                                  type="button"
                                  className="pp-text-link"
                                  onClick={() => onEditWatcher(w)}
                                >
                                  编辑
                                </button>
                              )}
                              {onToggleWatcher && (
                                <Switch
                                  checked={w.enabled}
                                  aria-label={`启停监听 ${w.title}`}
                                  onChange={(e) => onToggleWatcher(w.id, e.target.checked)}
                                />
                              )}
                              {onDeleteWatcher && (
                                <button
                                  type="button"
                                  className="pp-text-link"
                                  data-destructive="true"
                                  onClick={() => onDeleteWatcher(w.id)}
                                >
                                  删除
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflowY: "auto" }}>
            {/* Pending Decisions (Rendered at Top When Attention Is Needed) */}
            {filteredApprovals.length > 0 && (phaseFilter === "all" || phaseFilter === "active") && (
              <div style={{ padding: "16px 32px 8px" }}>
                <div className="pp-decision-stack">
                  {filteredApprovals.map((ap) => (
                    <DecisionCard
                      key={ap.id}
                      approval={ap}
                      agent={agentsById.get(ap.agentId)}
                      onResolve={onResolveApproval}
                      onOpenMatter={(rootId) => onOpenMatterXray(rootId)}
                    />
                  ))}
                </div>
              </div>
            )}

            {filteredMatters.length === 0 ? (
              <div className="pp-empty-note" style={{ marginTop: 32 }}>
                {activeFilterAgent ? (
                  <>
                    <span>「{activeFilterAgent.name}」暂无参与的任务。</span>
                    <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => setCurrentAgentFilter("all")}>
                      查看全部任务
                    </button>
                  </>
                ) : (
                  "暂无任务。点击右上角「+ 新建任务」或在「对话」中交代需求。"
                )}
              </div>
            ) : (
              <>
                <div className="pp-task-table-head" aria-hidden="true">
                  <span>任务</span>
                  <div className="pp-task-table-head-right">
                    <span>负责人</span>
                    <span style={{ minWidth: 34, textAlign: "right" }}>更新</span>
                    {onDeleteMatter && <span className="pp-matter-delete-head-spacer" />}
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
                            onClick={() => onOpenMatterXray(matter.task.id)}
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
                          {onDeleteMatter && (
                            <Tooltip content="删除任务" placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-matter-row-delete"
                                aria-label={`删除任务 ${matter.task.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDeleteMatter(matter);
                                }}
                              >
                                <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                                  stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                                </svg>
                              </button>
                            )} />
                          )}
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
                                  onClick={() => onOpenMatterXray(matter.task.id)}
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
  onOpenMatterXray: (rootTaskId: string) => void;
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
        title="伙伴"
        actions={(
          <Button variant="glass" onClick={() => onCreateAgent()}>
            + 新建伙伴
          </Button>
        )}
      />

      <div className="pp-master-detail" data-inspector-open={selectedAgent ? "true" : "false"}>
        <section className="pp-stage" aria-label="我的伙伴列表">
          <div className="pp-scroll">
            <div className="pp-scroll-centered">
              {agents.length === 0 ? (
                <div className="pp-empty-note">
                  还没有伙伴。点击右上角「+ 新建伙伴」添加。
                </div>
              ) : (
                <div className="pp-section-card" role="listbox" aria-label="我的伙伴列表">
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
                        <PartnerAvatar
                          agent={a}
                          size="sm"
                          animated={busy}
                          scene={busy ? "tooling" : "idle"}
                          dotState={state}
                        />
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
                  点开上方伙伴可自定义名字与人格，或点击右上角「+ 新建伙伴」组建你的专属协作团队。
                </div>
              )}
            </div>
          </div>
        </section>

        {selectedAgent && (
          <aside className="pp-inspector-pane" aria-label="伙伴详情">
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
                        onClick={() => onOpenMatterXray(m.task.id)}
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
   4. Integrated Settings View — Master-Detail Sidebar + Clean Paper Sheet
   ============================================================================ */

interface SettingsNavItem {
  id: SettingsPageId;
  label: string;
  summary: string;
}

const SETTINGS_GROUPS: readonly { title: string; items: readonly SettingsNavItem[] }[] = [
  {
    title: "引擎与能力",
    items: [
      { id: "runtimes", label: "执行引擎", summary: "安装、登录并管理外部 CLI / ACP 执行引擎与自定义命令。" },
      { id: "skills", label: "技能", summary: "启用内置技能或导入自定义 SKILL.md 扩展伙伴能力。" },
      { id: "extensions", label: "扩展管理", summary: "导入、启停与管理原生 Keyline 扩展及其本地数据。" },
      { id: "ai", label: "扩展 AI 接口（可选）", summary: "仅用于翻译等独立扩展的辅助模型配置与界面主语言。" },
    ],
  },
  {
    title: "系统交互",
    items: [
      { id: "shortcuts", label: "快捷键", summary: "自定义闪派指令框与全局框选截屏的系统快捷键。" },
      { id: "context", label: "随境 · 截屏 · 快答", summary: "配置随境手势与随境/截屏/闪派快答的承接智能体。" },
      { id: "notifications", label: "通知与提醒", summary: "管理后台交付完成、待拍板审批与紧急消息的系统横幅通知。" },
      { id: "desktop-pet", label: "桌面宠物", summary: "管理 Keyline 独立悬浮桌宠的常驻开关、启动显示与专属形象。" },
      { id: "permissions", label: "系统权限", summary: "统一查看并管理麦克风、语音识别、屏幕录制、辅助功能、输入监控与通知授权。" },
    ],
  },
];

const ALL_SETTINGS_ITEMS: readonly SettingsNavItem[] = SETTINGS_GROUPS.flatMap((group) => group.items);

function NotificationsPreferences({ onOpenPermissions }: { onOpenPermissions: () => void }) {
  const caps = usePlatformCapabilities();
  const [enabled, setEnabled] = useState(true);
  const [permDenied, setPermDenied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    const refreshPerm = () => {
      void fetchSystemPermissions()
        .then((snap) => {
          if (!mounted || !snap?.supported) return;
          const item = snap.items.find((entry) => entry.kind === "notifications");
          setPermDenied(item?.status === "denied");
        })
        .catch(() => {});
    };
    refreshPerm();
    window.addEventListener("focus", refreshPerm);
    void invoke<{ enabled: boolean }>("desktop_notification_settings")
      .then((prefs) => {
        if (mounted && prefs && typeof prefs.enabled === "boolean") setEnabled(prefs.enabled);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      window.removeEventListener("focus", refreshPerm);
    };
  }, []);

  return (
    <section className="settings-page">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>系统横幅通知</h3>
          {notice && <span className="pp-set-hint">{notice}</span>}
        </div>
        <div className="pp-set-card">
          {caps.nativeNotifications ? (
            <>
              <div className="pp-set-row">
                <div className="pp-set-label-wrap">
                  <label className="pp-set-label" htmlFor="settings-notifications-enabled">开启系统通知提醒</label>
                  <span className="pp-set-hint">任务交付完成、出现待拍板审批或收到紧急外部消息时，在后台弹出系统横幅并支持点击直达。</span>
                </div>
                <div className="pp-set-control" style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={!enabled || testing}
                    onClick={() => {
                      setTesting(true);
                      setError("");
                      void invoke("desktop_notification_test")
                        .then(() => {
                          setNotice("已发送测试通知");
                          window.setTimeout(() => setNotice((curr) => (curr === "已发送测试通知" ? "" : curr)), 2200);
                        })
                        .catch((failure) => setError(typeof failure === "string" ? failure : "发送测试通知失败。"))
                        .finally(() => setTesting(false));
                    }}
                  >
                    {testing ? "发送中…" : "发送测试通知"}
                  </Button>
                  <Switch
                    id="settings-notifications-enabled"
                    checked={enabled}
                    aria-label="开启系统通知提醒"
                    onChange={(event) => {
                      const next = event.target.checked;
                      setEnabled(next);
                      setError("");
                      void invoke<{ enabled: boolean }>("desktop_notification_set_enabled", { enabled: next })
                        .then((saved) => {
                          if (saved) setEnabled(saved.enabled);
                          setNotice(next ? "已开启系统通知" : "已关闭系统通知");
                          window.setTimeout(() => setNotice((curr) => (curr === (next ? "已开启系统通知" : "已关闭系统通知") ? "" : curr)), 1800);
                        })
                        .catch((failure) => setError(typeof failure === "string" ? failure : "保存通知设置失败。"));
                    }}
                  />
                </div>
              </div>
              {enabled && permDenied && (
                <div style={{ padding: "8px 12px 2px" }}>
                  <PermissionPromptBanner kind="notifications" onGranted={() => setPermDenied(false)} />
                </div>
              )}
              <div className="pp-set-row">
                <span className="pp-set-label">通知权限状态</span>
                <div className="pp-set-control">
                  <Button variant="text" size="small" onClick={onOpenPermissions}>
                    前往「系统权限」查看 →
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <div className="pp-set-row">
              <div className="pp-set-label-wrap">
                <span className="pp-set-label">当前平台暂不支持原生系统横幅通知</span>
                <span className="pp-set-hint">任务交付与待拍板状态会在指挥台、系统托盘和桌面宠物中实时提示。</span>
              </div>
            </div>
          )}
        </div>
        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}

function SettingsNavIcon({ kind }: { kind: SettingsPageId }) {
  switch (kind) {
    case "ai":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
        </svg>
      );
    case "runtimes":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2" />
          <path d="m5.2 6.4 1.8 1.6-1.8 1.6M8.3 9.6h2.4" />
        </svg>
      );
    case "skills":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4 2.5 5.3 8 8.2l5.5-2.9L8 2.4Z" />
          <path d="M2.5 8.1 8 11l5.5-2.9" />
          <path d="M2.5 10.9 8 13.8l5.5-2.9" />
        </svg>
      );
    case "extensions":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
          <path d="M11.25 9v4.5M9 11.25h4.5" />
        </svg>
      );
    case "shortcuts":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 6.2V4.4a1.6 1.6 0 1 0-1.6 1.6h6.8a1.6 1.6 0 1 0-1.6-1.6v7.2a1.6 1.6 0 1 0 1.6-1.6H4.6a1.6 1.6 0 1 0 1.6 1.6V6.2Z" />
        </svg>
      );
    case "context":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2" />
          <path d="M2.2 6h11.6" />
          <path d="M5.2 9.4h5.6" />
        </svg>
      );
    case "notifications":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4a3.6 3.6 0 0 1 3.6 3.6v2.6l1.1 1.7H3.3l1.1-1.7V6A3.6 3.6 0 0 1 8 2.4Z" />
          <path d="M6.6 12.2a1.4 1.4 0 0 0 2.8 0" />
        </svg>
      );
    case "desktop-pet":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4c3.4 0 5.6 2.1 5.6 5.6S11.4 13.6 8 13.6 2.4 11.5 2.4 8 4.6 2.4 8 2.4Z" />
          <circle cx="6.2" cy="7.5" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="9.8" cy="7.5" r="0.8" fill="currentColor" stroke="none" />
          <path d="M6.3 10.1c.5.5 1.1.8 1.7.8s1.2-.3 1.7-.8" />
        </svg>
      );
    case "permissions":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Z" />
          <path d="m5.8 8.1 1.5 1.5 3-3.1" />
        </svg>
      );
  }
}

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
  const activePage: SettingsPageId = ALL_SETTINGS_ITEMS.some((item) => item.id === page) ? page : "runtimes";
  const activeMeta = ALL_SETTINGS_ITEMS.find((item) => item.id === activePage) ?? ALL_SETTINGS_ITEMS[0]!;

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
      <div className="pp-settings-layout">
        <aside className="pp-settings-rail" aria-label="系统设置分类">
          <nav className="pp-settings-rail-scroll">
            {SETTINGS_GROUPS.map((group) => (
              <div key={group.title} className="pp-settings-nav-group">
                <div className="pp-settings-nav-title">{group.title}</div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="pp-settings-nav-item"
                    aria-current={activePage === item.id ? "page" : undefined}
                    onClick={() => onChangePage(item.id)}
                  >
                    <SettingsNavIcon kind={item.id} />
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </aside>

        <section className="pp-settings-stage" aria-label={activeMeta.label}>
          <div className="pp-settings-scroll">
            <div className="pp-settings-body">
              <header className="pp-settings-page-head">
                <h2>{activeMeta.label}</h2>
              </header>
              {activePage === "ai" && <AiPreferences />}
              {activePage === "runtimes" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">正在读取执行引擎…</p>}>
                    <AgentRuntimeSettings />
                  </Suspense>
                </section>
              )}
              {activePage === "skills" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">正在读取技能…</p>}>
                    <AgentSkills />
                  </Suspense>
                </section>
              )}
              {activePage === "extensions" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">正在读取扩展…</p>}>
                    <ExtensionManager embedded />
                  </Suspense>
                </section>
              )}
              {activePage === "shortcuts" && <ShortcutPreferences />}
              {activePage === "context" && (
                <ContextPreferences onOpenPermissions={() => onChangePage("permissions")} />
              )}
              {activePage === "notifications" && (
                <NotificationsPreferences onOpenPermissions={() => onChangePage("permissions")} />
              )}
              {activePage === "permissions" && <SystemPermissionsPreferences />}
              {activePage === "desktop-pet" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">正在加载桌面宠物设定…</p>}>
                    <DesktopPetSettings onOpenNotifications={() => onChangePage("notifications")} />
                  </Suspense>
                </section>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
