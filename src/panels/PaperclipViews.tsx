import { invoke } from "@tauri-apps/api/core";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Button, CapsuleSelect, Switch, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { extractPlaybookVariables, playbookSlashLabel } from "../../packages/agent/composer-commands.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type {
  AgentProfile, ApprovalRequest, Channel, DecisionOption, FolderWatcher, InboxItem,
  MatterDisposition, MatterPhase, MatterSummary, MatterWaitingMeta, QuickAction, RuntimePreset, RuntimeProviderRecord, ScheduleRunHistoryItem, TaskProject, TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { ExternalChannelLink, PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { AutomationNLComposer } from "./AutomationNLComposer";
import { filterPlaybooks } from "../shared/partner-presets";
import {
  formatWaitingSummary,
  getMatterCurrentStateLine,
  isMatterUnseen,
  partitionMyTurnMatters,
  resolveMatterDisposition,
  selectExternalPendingInboxItems,
  type TasksWorkbenchView,
} from "../shared/matter-disposition";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { NotificationsPreferences } from "../settings/NotificationsPreferences";
import { ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { SystemPermissionsPreferences } from "../settings/SystemPermissionsPreferences";
import { DeskHeader } from "./DeskHeader";
import { DeskListSidebar, DeskListSidebarToggle, useDeskListSidebar } from "./DeskListSidebar";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { PartnerAvatar } from "./PartnerAvatar";
import { readAgentModelOverride } from "./runtime-provider-picker";
import { ApprovalDetailBlock } from "./ComposerApprovalDock";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  resolveApprovalOptions,
  resolveInboxItemSource,
  type ApprovalResolveExtra,
} from "../shared/approval-presentation";

const AgentRuntimeSettings = lazy(() => import("../settings/AgentRuntimeSettings"));
const AgentSkills = lazy(() => import("../settings/AgentSkills"));
const BrowserSettings = lazy(() =>
  import("../settings/BrowserSettings").then(({ BrowserSettings }) => ({ default: BrowserSettings })),
);
const DesktopPetSettings = lazy(() =>
  import("../settings/DesktopPetSettings").then(({ DesktopPetSettings }) => ({ default: DesktopPetSettings })),
);

export type SettingsPageId =
  | "runtimes"
  | "skills"
  | "browser"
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
  onResolve: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<void> | void;
  onOpenMatter?: (rootTaskId: string) => void;
}) {
  const [note, setNote] = useState("");
  const [rememberPreference, setRememberPreference] = useState(false);
  const [busy, setBusy] = useState(false);
  const meta = useMemo(() => extractApprovalDetailSummary(approval), [approval]);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState(meta.initialDraftText);

  useEffect(() => {
    setDraftText(meta.initialDraftText);
    setEditingDraft(false);
    setNote("");
    setRememberPreference(false);
    setBusy(false);
  }, [approval.id, meta.initialDraftText]);

  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? "操作审批";
  const options = useMemo(
    () => resolveApprovalOptions(approval, "批准执行", "驳回"),
    [approval],
  );
  const choiceListOptions = useMemo(
    () => (meta.shouldRenderChoiceList && !compact
      ? orderDecisionChoicesForList(approval.options ?? options, meta.recommendedOptionId)
      : []),
    [approval.options, compact, meta.recommendedOptionId, meta.shouldRenderChoiceList, options],
  );
  const externalDraftText = meta.isConnectorExternalSend && !compact && meta.initialDraftText
    ? meta.initialDraftText
    : undefined;
  const summaryText = externalDraftText ?? approval.summary;

  const triggerOption = async (opt: DecisionOption) => {
    if (busy) return;
    setBusy(true);
    const isReject = isRejectApprovalOption(opt);
    const resolvedNote = meta.isConnectorExternalSend
      ? (editingDraft && draftText.trim() && draftText.trim() !== meta.initialDraftText ? draftText.trim() : undefined)
      : (note.trim() || undefined);
    const extra: ApprovalResolveExtra | undefined = !compact && meta.canRememberPreference && rememberPreference
      ? { rememberPreference: true }
      : undefined;
    try {
      await onResolve(approval.id, isReject ? "rejected" : "approved", opt.id, resolvedNote, extra);
      setNote("");
      setRememberPreference(false);
      setEditingDraft(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pp-decision-card" data-compact={compact || undefined}>
      <div className="pp-decision-head">
        <div className="pp-decision-title-wrap">
          <span className="pp-dot" data-state="warn" />
          <span className="pp-decision-title">{approval.title}</span>
        </div>
        <div className="pp-decision-meta">
          <span className="pp-approval-pill is-warn">{kindLabel}</span>
          {meta.questionKindLabel && approval.actionKind === "owner_escalation" && (
            <span className="pp-approval-pill is-accent">{meta.questionKindLabel}</span>
          )}
          {meta.reversibilityLabel && !compact && (
            <span className={meta.reversibility === "one_way" ? "pp-approval-pill is-warn" : "pp-approval-pill"}>
              {meta.reversibilityLabel}
            </span>
          )}
          {meta.engineLabel && !compact && (
            <span className="pp-approval-pill is-mono">{meta.engineLabel}</span>
          )}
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

      {meta.recommendation && (
        <div className="pp-decision-recommendation">
          <span className="pp-decision-rec-kicker">推荐建议</span>
          <span className="pp-decision-rec-text">{meta.recommendation}</span>
        </div>
      )}

      {meta.isConnectorExternalSend && !compact ? (
        <div className="pp-decision-draft-box">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
            <span style={{ fontSize: 11.5, color: "var(--muted)", fontWeight: 500 }}>即将发送的外部正文</span>
            <button
              type="button"
              className="pp-text-link"
              disabled={busy}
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
              disabled={busy}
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

      <ApprovalDetailBlock approval={approval} meta={meta} compact={compact} />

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

      {!compact && !meta.isConnectorExternalSend && (
        <>
          <input
            type="text"
            className="pp-decision-note-input"
            value={note}
            disabled={busy}
            placeholder="可选：补充说明或拒绝理由（会反馈给伙伴）…"
            onChange={(e) => setNote(e.target.value)}
          />
          {meta.canRememberPreference && (
            <label className="pp-decision-remember-row">
              <input
                type="checkbox"
                checked={rememberPreference}
                disabled={busy}
                onChange={(e) => setRememberPreference(e.target.checked)}
              />
              <span>记住我的选择，以后同类情况默认按此处理</span>
            </label>
          )}
        </>
      )}

      {choiceListOptions.length > 0 ? (
        <div className="pp-decision-choice-list" role="group" aria-label="可选方案">
          {choiceListOptions.map((opt) => {
            const isRec = opt.id === meta.recommendedOptionId;
            const isReject = isRejectApprovalOption(opt);
            return (
              <button
                key={opt.id}
                type="button"
                className="pp-decision-choice-item"
                data-recommended={isRec ? "true" : undefined}
                data-destructive={isReject ? "true" : undefined}
                disabled={busy}
                onClick={() => { void triggerOption(opt); }}
              >
                <span className="pp-decision-choice-head">
                  <span className="pp-decision-choice-label">{busy ? "提交中…" : opt.label}</span>
                  {isRec && <span className="pp-decision-rec-pill">推荐</span>}
                </span>
                {opt.description && (
                  <span className="pp-decision-choice-desc">{opt.description}</span>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="pp-decision-options">
          {options.map((opt) => (
            opt.tone === "primary" ? (
              <button
                key={opt.id}
                type="button"
                className="pp-btn-primary"
                disabled={busy}
                title={opt.description}
                onClick={() => { void triggerOption(opt); }}
              >
                {busy ? "提交中…" : (opt.id === meta.recommendedOptionId ? `推荐 · ${opt.label}` : opt.label)}
              </button>
            ) : (
              <Button
                key={opt.id}
                variant="glass"
                disabled={busy}
                data-destructive={opt.tone === "destructive" ? "" : undefined}
                title={opt.description}
                onClick={() => { void triggerOption(opt); }}
              >
                {opt.label}
              </Button>
            )
          ))}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
   1. Tasks View — Collapsible Project/Space Sidebar + Airy Task Tree
   ============================================================================ */

function shortFolderTail(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return normalized || rawPath;
}

export function TasksView({
  matters,
  projects = [],
  agents,
  channels = [],
  externalChannelLinks = [],
  inboxItems = [],
  schedules,
  watchers = [],
  playbooks = [],
  connectors = [],
  approvals,
  workbenchView = "my_turn",
  onWorkbenchViewChange,
  agentFilter = "all",
  onAgentFilterChange,
  projectFilter = "all",
  onProjectFilterChange,
  onCreateProject,
  onEditProject,
  onToggleProjectArchived,
  onMoveMatterToProject,
  onOpenMatterXray,
  onOpenChannel,
  onSetMatterDisposition,
  onTriggerMatterNextAction,
  onRequestWaitMatter,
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
  onCreatePlaybook,
  onEditPlaybook,
  onRunPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  activeChannelId,
  onAutomationApplied,
  onFineTuneAutomationDraft,
}: {
  matters: MatterSummary[];
  projects?: TaskProject[];
  agents: AgentProfile[];
  channels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  inboxItems?: InboxItem[];
  schedules: TaskSchedule[];
  watchers?: FolderWatcher[];
  playbooks?: QuickAction[];
  connectors?: PartnerConnectorRecord[];
  approvals: ApprovalRequest[];
  workbenchView?: TasksWorkbenchView;
  onWorkbenchViewChange?: (view: TasksWorkbenchView) => void;
  agentFilter?: string;
  onAgentFilterChange?: (agentId: string) => void;
  projectFilter?: string;
  onProjectFilterChange?: (projectId: string) => void;
  onCreateProject?: () => void;
  onEditProject?: (project: TaskProject) => void;
  onToggleProjectArchived?: (project: TaskProject) => Promise<void> | void;
  onMoveMatterToProject?: (matterId: string, projectId: string | null) => Promise<void> | void;
  onOpenMatterXray: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string; queueIds?: string[] }) => void;
  onOpenChannel?: (target: { channelId?: string; agentId?: string; approvalId?: string; documentId?: string }) => void;
  onSetMatterDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onTriggerMatterNextAction?: (rootTaskId: string, actionId: string) => Promise<void> | void;
  onRequestWaitMatter?: (matter: MatterSummary) => void;
  onDeleteMatter?: (matter: MatterSummary) => void;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => void;
  onCreateTask: (assigneeId?: string, projectId?: string) => void;
  onCreateSchedule: (projectId?: string) => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<void> | void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onCreateWatcher?: (projectId?: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onCreatePlaybook?: (agentId?: string) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction, projectId?: string) => void;
  activeChannelId?: string;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
}) {
  const [localWorkbenchView, setLocalWorkbenchView] = useState<TasksWorkbenchView>(workbenchView);
  const currentView = onWorkbenchViewChange ? workbenchView : localWorkbenchView;
  const setCurrentView = onWorkbenchViewChange ?? setLocalWorkbenchView;
  const [showClosedInProject, setShowClosedInProject] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [localAgentFilter, setLocalAgentFilter] = useState<string>("all");
  const [localProjectFilter, setLocalProjectFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [expandedMatters, setExpandedMatters] = useState<Set<string>>(() => new Set());
  const [expandedScheduleId, setExpandedScheduleId] = useState<string | null>(null);
  const [scheduleHistoryMap, setScheduleHistoryMap] = useState<Record<string, ScheduleRunHistoryItem[]>>({});
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [scanningWatcherId, setScanningWatcherId] = useState<string | null>(null);
  const [confirmDeletePlaybookId, setConfirmDeletePlaybookId] = useState<string | null>(null);
  const [deletingPlaybookId, setDeletingPlaybookId] = useState<string | null>(null);
  const [moveMenuMatterId, setMoveMenuMatterId] = useState<string | null>(null);
  const [draggingMatterId, setDraggingMatterId] = useState<string | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const moveMenuRef = useRef<HTMLDivElement | null>(null);

  const taskListRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.taskRailOpen",
  });
  const [tasksLayoutRef, tasksLayoutWidth] = useContainerWidth<HTMLDivElement>();

  const tasksPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: tasksLayoutWidth,
      centerMin: 400,
      left: {
        open: taskListRail.open,
        desired: taskListRail.width,
        min: 200,
        max: 360,
      },
    }),
    [tasksLayoutWidth, taskListRail.open, taskListRail.width],
  );

  useEffect(() => {
    if (!moveMenuMatterId) return;
    const onPointerDown = (event: MouseEvent) => {
      if (moveMenuRef.current && !moveMenuRef.current.contains(event.target as Node)) {
        setMoveMenuMatterId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoveMenuMatterId(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moveMenuMatterId]);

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
  const currentProjectFilter = onProjectFilterChange ? projectFilter : localProjectFilter;
  const setCurrentProjectFilter = onProjectFilterChange ?? setLocalProjectFilter;

  const toggleMatterExpanded = (matterId: string) => {
    setExpandedMatters((prev) => {
      const next = new Set(prev);
      if (next.has(matterId)) next.delete(matterId);
      else next.add(matterId);
      return next;
    });
  };

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const channelsById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const externalChannelLinksById = useMemo(
    () => new Map(externalChannelLinks.map((link) => [link.channelId, link])),
    [externalChannelLinks],
  );
  const mattersById = useMemo(() => new Map(matters.map((m) => [m.task.id, m])), [matters]);
  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);

  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);
  const archivedProjectIds = useMemo(() => new Set(archivedProjects.map((p) => p.id)), [archivedProjects]);

  const effectiveProjectFilter = (
    currentProjectFilter === "all"
    || currentProjectFilter === "unassigned"
    || projectsById.has(currentProjectFilter)
  )
    ? currentProjectFilter
    : "all";
  const selectedProject = (effectiveProjectFilter !== "all" && effectiveProjectFilter !== "unassigned")
    ? projectsById.get(effectiveProjectFilter)
    : undefined;
  const activeProjectIdForCreate = selectedProject && !selectedProject.archived ? selectedProject.id : undefined;

  useEffect(() => {
    if (selectedProject?.archived && !showArchivedProjects) {
      setShowArchivedProjects(true);
    }
  }, [selectedProject?.archived, showArchivedProjects]);

  const effectiveAgentFilter = currentAgentFilter !== "all" && activeAgents.some((a) => a.id === currentAgentFilter)
    ? currentAgentFilter
    : "all";
  const activeFilterAgent = effectiveAgentFilter !== "all" ? agentsById.get(effectiveAgentFilter) : undefined;

  const isOpenMatter = (m: MatterSummary) => resolveMatterDisposition(m) !== "closed";

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const externalPendingInboxItems = useMemo(
    () => selectExternalPendingInboxItems(inboxItems, matters),
    [inboxItems, matters],
  );

  // Live counts for left rail (always computed from full matters array so sidebar badges stay accurate)
  const railCounts = useMemo(() => {
    let myTurnMatters = 0;
    let unseenMatters = 0;
    let inProgress = 0;
    let waiting = 0;
    let closed = 0;
    let allOpen = 0;
    let unassignedOpen = 0;
    let unassignedTotal = 0;
    const byProjectOpen: Record<string, number> = {};
    const byProjectTotal: Record<string, number> = {};
    for (const m of matters) {
      const pid = m.task.projectId;
      const disp = resolveMatterDisposition(m);
      const open = disp !== "closed";
      const inArchivedProject = Boolean(pid && archivedProjectIds.has(pid));
      if (disp === "needs_action") {
        myTurnMatters += 1;
        if (isMatterUnseen(m)) unseenMatters += 1;
      } else if (disp === "in_progress") {
        inProgress += 1;
      } else if (disp === "waiting") {
        waiting += 1;
      } else {
        closed += 1;
      }
      if (!inArchivedProject || open) {
        if (open) allOpen += 1;
      }
      if (!pid || !projectsById.has(pid)) {
        unassignedTotal += 1;
        if (open) unassignedOpen += 1;
      } else {
        byProjectTotal[pid] = (byProjectTotal[pid] ?? 0) + 1;
        if (open) byProjectOpen[pid] = (byProjectOpen[pid] ?? 0) + 1;
      }
    }
    return {
      myTurnTotal: myTurnMatters + externalPendingInboxItems.length,
      unseenTotal: unseenMatters + externalPendingInboxItems.length,
      inProgress,
      waiting,
      closed,
      allOpen,
      unassignedOpen,
      unassignedTotal,
      byProjectOpen,
      byProjectTotal,
    };
  }, [matters, archivedProjectIds, projectsById, externalPendingInboxItems.length]);

  const filteredActiveProjects = useMemo(() => {
    if (!normalizedQuery) return activeProjects;
    return activeProjects.filter((p) => (
      p.name.toLowerCase().includes(normalizedQuery)
      || p.description.toLowerCase().includes(normalizedQuery)
      || (p.defaultCwd?.toLowerCase().includes(normalizedQuery) ?? false)
    ));
  }, [activeProjects, normalizedQuery]);

  const filteredArchivedProjects = useMemo(() => {
    if (!normalizedQuery) return archivedProjects;
    return archivedProjects.filter((p) => (
      p.name.toLowerCase().includes(normalizedQuery)
      || p.description.toLowerCase().includes(normalizedQuery)
    ));
  }, [archivedProjects, normalizedQuery]);

  // Global workbench views (my_turn / in_progress / waiting / closed) span all projects;
  // "all" respects the selected project / unassigned filter.
  const isGlobalWorkbenchView = currentView === "my_turn"
    || currentView === "in_progress"
    || currentView === "waiting"
    || currentView === "closed";

  const projectScopedMatters = useMemo(() => {
    if (isGlobalWorkbenchView) {
      return matters;
    }
    if (effectiveProjectFilter === "unassigned") {
      return matters.filter((m) => !m.task.projectId || !projectsById.has(m.task.projectId));
    }
    if (effectiveProjectFilter !== "all") {
      return matters.filter((m) => m.task.projectId === effectiveProjectFilter);
    }
    return matters.filter((m) => {
      const pid = m.task.projectId;
      if (pid && archivedProjectIds.has(pid) && !isOpenMatter(m)) return false;
      return true;
    });
  }, [matters, isGlobalWorkbenchView, effectiveProjectFilter, projectsById, archivedProjectIds]);

  const agentScopedMatters = useMemo(() => {
    let list = projectScopedMatters;
    if (effectiveAgentFilter !== "all") {
      list = list.filter(
        (m) => m.ownerAgentId === effectiveAgentFilter || m.collaboratorIds.includes(effectiveAgentFilter),
      );
    }
    if (normalizedQuery) {
      list = list.filter((m) => {
        const projName = m.task.projectId ? (projectsById.get(m.task.projectId)?.name ?? "") : "";
        const ownerName = agentsById.get(m.ownerAgentId)?.name ?? "";
        const stateLine = getMatterCurrentStateLine(m);
        return (
          m.task.title.toLowerCase().includes(normalizedQuery)
          || m.task.text.toLowerCase().includes(normalizedQuery)
          || stateLine.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
          || ownerName.toLowerCase().includes(normalizedQuery)
        );
      });
    }
    return list;
  }, [projectScopedMatters, effectiveAgentFilter, normalizedQuery, projectsById, agentsById]);

  const myTurnPartition = useMemo(
    () => partitionMyTurnMatters(agentScopedMatters),
    [agentScopedMatters],
  );
  const inProgressMatters = useMemo(
    () => agentScopedMatters.filter((m) => resolveMatterDisposition(m) === "in_progress"),
    [agentScopedMatters],
  );
  const waitingMatters = useMemo(
    () => agentScopedMatters.filter((m) => resolveMatterDisposition(m) === "waiting"),
    [agentScopedMatters],
  );
  const closedMatters = useMemo(
    () => agentScopedMatters
      .filter((m) => resolveMatterDisposition(m) === "closed")
      .sort((a, b) => (b.closedAt ?? b.task.updatedAt) - (a.closedAt ?? a.task.updatedAt)),
    [agentScopedMatters],
  );
  const myTurnQueueIds = useMemo(
    () => myTurnPartition.allMyTurn.map((m) => m.task.id),
    [myTurnPartition.allMyTurn],
  );

  const scopedExternalPending = useMemo(() => {
    let list = externalPendingInboxItems;
    if (effectiveAgentFilter !== "all") {
      list = list.filter((item) => item.agentId === effectiveAgentFilter);
    }
    if (normalizedQuery) {
      list = list.filter((item) => (
        item.title.toLowerCase().includes(normalizedQuery)
        || item.summary.toLowerCase().includes(normalizedQuery)
      ));
    }
    return list;
  }, [externalPendingInboxItems, effectiveAgentFilter, normalizedQuery]);

  const filteredSchedules = useMemo(() => {
    return schedules.filter((s) => {
      if (effectiveProjectFilter === "unassigned") {
        if (s.projectId && projectsById.has(s.projectId)) return false;
      } else if (effectiveProjectFilter !== "all") {
        if (s.projectId !== effectiveProjectFilter) return false;
      } else if (s.projectId && archivedProjectIds.has(s.projectId) && !s.enabled) {
        return false;
      }
      if (effectiveAgentFilter !== "all" && s.targetAgentId !== effectiveAgentFilter) return false;
      if (normalizedQuery) {
        const projName = s.projectId ? (projectsById.get(s.projectId)?.name ?? "") : "";
        return (
          s.title.toLowerCase().includes(normalizedQuery)
          || s.text.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
        );
      }
      return true;
    });
  }, [schedules, effectiveProjectFilter, effectiveAgentFilter, normalizedQuery, projectsById, archivedProjectIds]);

  const filteredWatchers = useMemo(() => {
    return watchers.filter((w) => {
      if (effectiveProjectFilter === "unassigned") {
        if (w.projectId && projectsById.has(w.projectId)) return false;
      } else if (effectiveProjectFilter !== "all") {
        if (w.projectId !== effectiveProjectFilter) return false;
      } else if (w.projectId && archivedProjectIds.has(w.projectId) && !w.enabled) {
        return false;
      }
      if (effectiveAgentFilter !== "all" && w.targetAgentId !== effectiveAgentFilter) return false;
      if (normalizedQuery) {
        const projName = w.projectId ? (projectsById.get(w.projectId)?.name ?? "") : "";
        return (
          w.title.toLowerCase().includes(normalizedQuery)
          || w.folderPath.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
        );
      }
      return true;
    });
  }, [watchers, effectiveProjectFilter, effectiveAgentFilter, normalizedQuery, projectsById, archivedProjectIds]);

  const filteredPlaybooks = useMemo(
    () => filterPlaybooks(playbooks, {
      query: searchQuery,
      agentId: effectiveAgentFilter,
    }),
    [playbooks, searchQuery, effectiveAgentFilter],
  );

  const playbooksById = useMemo(() => new Map(playbooks.map((p) => [p.id, p])), [playbooks]);
  const connectorsByBindingId = useMemo(
    () => new Map(connectors.map((c) => [c.binding.id, c])),
    [connectors],
  );

  const visibleMatterIds = useMemo(() => new Set(agentScopedMatters.map((m) => m.task.id)), [agentScopedMatters]);
  const filteredApprovals = useMemo(() => {
    return approvals.filter((ap) => {
      if (effectiveAgentFilter !== "all" && ap.agentId !== effectiveAgentFilter) return false;
      if (currentView === "my_turn") return true;
      if (!ap.rootTaskId) return false;
      if (!isGlobalWorkbenchView && effectiveProjectFilter !== "all" && !visibleMatterIds.has(ap.rootTaskId)) return false;
      return true;
    });
  }, [approvals, effectiveAgentFilter, currentView, isGlobalWorkbenchView, effectiveProjectFilter, visibleMatterIds]);

  const pendingPlanItems = useMemo(
    () => inboxItems.filter((item) => {
      if (item.status !== "pending" || item.kind !== "plan_review" || !item.document) return false;
      if (effectiveAgentFilter !== "all" && item.agentId !== effectiveAgentFilter) return false;
      return true;
    }),
    [inboxItems, effectiveAgentFilter],
  );

  const headerTitle = currentView === "my_turn"
    ? "待我处理"
    : currentView === "in_progress"
      ? "推进中"
      : currentView === "waiting"
        ? "等待中"
        : currentView === "closed"
          ? "已完成"
          : currentView === "automations"
            ? "自动化"
            : effectiveProjectFilter === "all"
              ? "全部任务"
              : effectiveProjectFilter === "unassigned"
                ? "未分类"
                : (selectedProject?.name ?? "任务");

  const runQuickDisposition = async (matterId: string, disp: MatterDisposition) => {
    if (!onSetMatterDisposition || busyActionKey) return;
    const key = `${matterId}:${disp}`;
    setBusyActionKey(key);
    try {
      await onSetMatterDisposition(matterId, disp);
    } finally {
      setBusyActionKey((curr) => (curr === key ? null : curr));
    }
  };

  const runQuickNextAction = async (matterId: string, actionId: string) => {
    if (!onTriggerMatterNextAction || busyActionKey) return;
    const key = `${matterId}:action:${actionId}`;
    setBusyActionKey(key);
    try {
      await onTriggerMatterNextAction(matterId, actionId);
    } finally {
      setBusyActionKey((curr) => (curr === key ? null : curr));
    }
  };

  const handleDragStartMatter = (event: DragEvent<HTMLDivElement>, matterId: string) => {
    if (!onMoveMatterToProject) return;
    setDraggingMatterId(matterId);
    event.dataTransfer.effectAllowed = "move";
    try {
      event.dataTransfer.setData("text/x-keyline-matter-id", matterId);
      event.dataTransfer.setData("text/plain", matterId);
    } catch { /* ignore */ }
  };

  const handleDragOverTarget = (event: DragEvent<HTMLElement>, key: string) => {
    if (!onMoveMatterToProject) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropTargetKey !== key) setDropTargetKey(key);
  };

  const handleDropOnTarget = (event: DragEvent<HTMLElement>, targetProjectId: string | null) => {
    if (!onMoveMatterToProject) return;
    event.preventDefault();
    const matterId = event.dataTransfer.getData("text/x-keyline-matter-id") || draggingMatterId;
    setDropTargetKey(null);
    setDraggingMatterId(null);
    if (!matterId) return;
    void onMoveMatterToProject(matterId, targetProjectId);
  };

  const selectedProjectDefaultAgent = selectedProject?.defaultAgentId
    ? agentsById.get(selectedProject.defaultAgentId)
    : undefined;
  const showProjectContextStrip = Boolean(
    !isGlobalWorkbenchView && selectedProject && (
      selectedProject.description.trim()
      || selectedProject.defaultCwd
      || selectedProjectDefaultAgent
      || selectedProject.archived
    ),
  );

  const automationCount = filteredPlaybooks.length + filteredSchedules.length + filteredWatchers.length;

  const renderWorkbenchMatterRow = (
    matter: MatterSummary,
    opts: { queueIds?: string[]; showQuickActions?: boolean; hideClosedPill?: boolean } = {},
  ) => {
    const owner = agentsById.get(matter.ownerAgentId);
    const matterProject = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const subtasksPreview = matter.subtasksPreview ?? [];
    const hasSubtasks = subtasksPreview.length > 0;
    const isExpanded = hasSubtasks && expandedMatters.has(matter.task.id);
    const isMoveMenuOpen = moveMenuMatterId === matter.task.id;
    const showProjectChip = Boolean(matterProject && (isGlobalWorkbenchView || effectiveProjectFilter === "all"));
    const canAssignProject = Boolean(onMoveMatterToProject && (activeProjects.length > 0 || matterProject));
    const disp = resolveMatterDisposition(matter);
    const unseen = isMatterUnseen(matter);
    const stateLine = disp === "waiting"
      ? formatWaitingSummary(matter.waitingMeta, mattersById)
      : getMatterCurrentStateLine(matter);
    const inlineNextActions = (matter.handoffBrief?.nextActions ?? [])
      .filter((a) => a.kind === "followup" || a.kind === "review")
      .slice(0, 2);

    const statusPill = (() => {
      if (disp === "needs_action") {
        if (matter.pendingDecisionCount > 0 || matter.matterPhase === "needs_boss") {
          return { label: "待拍板", tone: "warn" as const };
        }
        if (matter.matterPhase === "interrupted") {
          return { label: "已中断", tone: "warn" as const };
        }
        if (unseen) {
          return { label: "新回复", tone: "accent" as const };
        }
        return {
          label: matter.lastViewedAt ? `已看未处理 · ${formatShortTime(matter.lastViewedAt)}` : "已看未处理",
          tone: "muted" as const,
        };
      }
      if (disp === "waiting") return { label: "等待中", tone: "muted" as const };
      if (disp === "closed") return opts.hideClosedPill ? null : { label: "已完成", tone: "ready" as const };
      return MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
    })();

    const openDetail = () => onOpenMatterXray(matter.task.id, opts.queueIds ? { queueIds: opts.queueIds } : undefined);

    return (
      <div
        key={matter.task.id}
        className="pp-matter-tree-group pp-wb-row-group"
        data-expanded={isExpanded || undefined}
        data-disposition={disp}
        data-unseen={unseen || undefined}
      >
        <div
          className="pp-wb-row"
          role="button"
          tabIndex={0}
          data-dragging={draggingMatterId === matter.task.id || undefined}
          data-unseen={unseen || undefined}
          draggable={Boolean(onMoveMatterToProject)}
          onDragStart={(e) => handleDragStartMatter(e, matter.task.id)}
          onDragEnd={() => {
            setDraggingMatterId(null);
            setDropTargetKey(null);
          }}
          onClick={openDetail}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openDetail();
            }
          }}
        >
          <span className="pp-wb-row-glyph" aria-hidden="true">
            <MatterStatusGlyph phase={matter.matterPhase} />
          </span>

          <div className="pp-wb-row-body">
            <div className="pp-wb-row-head">
              <div className="pp-wb-row-title-group">
                <span className="pp-wb-row-title">{matter.task.title}</span>
                {statusPill && (
                  <span className="pp-wb-status-pill" data-tone={statusPill.tone}>{statusPill.label}</span>
                )}
                {showProjectChip && matterProject && (
                  <span className="pp-matter-project-pill">
                    <span className="pp-project-dot-xs" style={{ background: matterProject.color }} aria-hidden="true" />
                    <span>{matterProject.name}</span>
                  </span>
                )}
              </div>

              <div className="pp-wb-row-right" onClick={(e) => e.stopPropagation()}>
                {hasSubtasks && (
                  <Tooltip
                    content={isExpanded ? "收起子任务" : "展开子任务"}
                    placement="down"
                    delay="slow"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-subtask-expand-pill"
                        data-expanded={isExpanded || undefined}
                        aria-expanded={isExpanded}
                        aria-label={isExpanded ? `收起 ${matter.task.title} 的子任务` : `展开 ${matter.task.title} 的 ${subtasksPreview.length} 项子任务`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleMatterExpanded(matter.task.id);
                        }}
                      >
                        <svg className="pp-subtask-expand-chevron" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4.3 2.5 7.8 6 4.3 9.5" />
                        </svg>
                        <span>
                          {matter.progressTotal > 1
                            ? `${matter.progressDone}/${matter.progressTotal}`
                            : `${subtasksPreview.length} 项`}
                        </span>
                      </button>
                    )}
                  />
                )}

                <span className="pp-wb-row-meta">
                  <span className="pp-matter-owner">{owner?.name ?? "自动指派"}</span>
                  <span className="pp-matter-time">{formatShortTime(matter.lastDeliveredAt ?? matter.task.updatedAt)}</span>
                </span>

                {disp === "closed" && onSetMatterDisposition && (
                  <Tooltip content="重新打开任务" placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-matter-row-action"
                      aria-label={`重新打开任务 ${matter.task.title}`}
                      disabled={Boolean(busyActionKey)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runQuickDisposition(matter.task.id, "needs_action");
                      }}
                    >
                      <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3.2 7.5A4.8 4.8 0 1 1 4.6 11" />
                        <path d="M3.2 4.1v3.4h3.4" />
                      </svg>
                    </button>
                  )} />
                )}

                {canAssignProject && (
                  <div
                    className="pp-matter-move-anchor"
                    ref={isMoveMenuOpen ? moveMenuRef : undefined}
                  >
                    <Tooltip content="移动到项目" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-matter-row-action"
                        data-open={isMoveMenuOpen || undefined}
                        aria-haspopup="menu"
                        aria-expanded={isMoveMenuOpen}
                        aria-label={`修改任务「${matter.task.title}」的所属项目`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMoveMenuMatterId((curr) => (curr === matter.task.id ? null : matter.task.id));
                        }}
                      >
                        <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.2 4.3A1.3 1.3 0 0 1 3.5 3h2.8l1.2 1.3h5A1.3 1.3 0 0 1 13.8 5.6v6.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
                        </svg>
                      </button>
                    )} />
                    {isMoveMenuOpen && (
                      <div className="pp-matter-move-menu" role="menu" aria-label="选择所属项目">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={!matterProject}
                          className="pp-matter-move-option"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMoveMenuMatterId(null);
                            void onMoveMatterToProject!(matter.task.id, null);
                          }}
                        >
                          <span className="pp-project-dot-xs pp-project-dot-empty" aria-hidden="true" />
                          <span className="pp-matter-move-label">未分类</span>
                          {!matterProject && <span className="pp-matter-move-check">✓</span>}
                        </button>
                        {activeProjects.map((proj) => {
                          const checked = matterProject?.id === proj.id;
                          return (
                            <button
                              key={proj.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              className="pp-matter-move-option"
                              onClick={(e) => {
                                e.stopPropagation();
                                setMoveMenuMatterId(null);
                                void onMoveMatterToProject!(matter.task.id, proj.id);
                              }}
                            >
                              <span className="pp-project-dot-xs" style={{ background: proj.color }} aria-hidden="true" />
                              <span className="pp-matter-move-label">{proj.name}</span>
                              {checked && <span className="pp-matter-move-check">✓</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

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
            </div>

            {stateLine && (
              <div className="pp-wb-row-summary">
                <span className="pp-wb-row-summary-text">{stateLine}</span>
                {matter.artifactCount > 0 && (
                  <span className="pp-wb-row-artifact-meta">· {matter.artifactCount} 个产物</span>
                )}
              </div>
            )}

            {opts.showQuickActions && (disp === "needs_action" || disp === "waiting") && (
              <div className="pp-wb-row-actions" onClick={(e) => e.stopPropagation()}>
                {disp === "needs_action" && inlineNextActions.map((act) => {
                  const isBusy = busyActionKey === `${matter.task.id}:action:${act.id}`;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      className="pp-wb-action-chip"
                      data-tone={act.tone === "primary" ? "primary" : undefined}
                      disabled={Boolean(busyActionKey)}
                      title={act.description || act.prompt}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runQuickNextAction(matter.task.id, act.id);
                      }}
                    >
                      <span>{isBusy ? "派发中…" : `▶ ${act.label}`}</span>
                    </button>
                  );
                })}
                {disp === "needs_action" && onRequestWaitMatter && (
                  <button
                    type="button"
                    className="pp-wb-action-chip"
                    disabled={Boolean(busyActionKey)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestWaitMatter(matter);
                    }}
                  >
                    搁置
                  </button>
                )}
                {disp === "waiting" && onSetMatterDisposition && (
                  <button
                    type="button"
                    className="pp-wb-action-chip"
                    data-tone="primary"
                    disabled={Boolean(busyActionKey)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void runQuickDisposition(matter.task.id, "needs_action");
                    }}
                  >
                    恢复待处理
                  </button>
                )}
                {(disp === "needs_action" || disp === "waiting") && onSetMatterDisposition && (
                  <button
                    type="button"
                    className="pp-wb-action-chip"
                    data-tone="ready"
                    disabled={Boolean(busyActionKey)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void runQuickDisposition(matter.task.id, "closed");
                    }}
                  >
                    {busyActionKey === `${matter.task.id}:closed` ? "处理中…" : "标记完成"}
                  </button>
                )}
              </div>
            )}
          </div>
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
                  onClick={() => onOpenMatterXray(matter.task.id, opts.queueIds ? { queueIds: opts.queueIds } : undefined)}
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
  };

  return (
    <div className="pp-view-shell">
      <DeskHeader
        leading={(
          <DeskListSidebarToggle
            open={taskListRail.open}
            onToggle={taskListRail.toggle}
            label="项目与场景栏"
          />
        )}
        title={headerTitle}
        badge={!isGlobalWorkbenchView && selectedProject ? (
          <span className="pp-task-header-project-badge">
            <span className="pp-project-dot-sm" style={{ background: selectedProject.color }} aria-hidden="true" />
            {selectedProject.archived && <span className="pp-phase-pill">已归档</span>}
          </span>
        ) : undefined}
        actions={currentView === "automations" ? (
          <div className="pp-header-action-group">
            {selectedProject && onEditProject && (
              <Button variant="glass" onClick={() => onEditProject(selectedProject)}>项目设置</Button>
            )}
            {onCreatePlaybook && (
              <Button variant="glass" onClick={() => onCreatePlaybook(activeFilterAgent?.id)}>+ 新建流程</Button>
            )}
            {onCreateWatcher && (
              <Button variant="glass" onClick={() => onCreateWatcher(activeProjectIdForCreate)}>+ 文件夹监听</Button>
            )}
            <Button variant="glass" onClick={() => onCreateSchedule(activeProjectIdForCreate)}>+ 新建定时任务</Button>
          </div>
        ) : (
          <div className="pp-header-action-group">
            {!isGlobalWorkbenchView && selectedProject && onEditProject && (
              <Button variant="glass" onClick={() => onEditProject(selectedProject)}>项目设置</Button>
            )}
            <Button
              variant="glass"
              onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}
            >
              + 新建任务
            </Button>
          </div>
        )}
      />

      <div ref={tasksLayoutRef} className="pp-tasks-split-layout">
        <DeskListSidebar
          open={taskListRail.open}
          width={tasksPaneLayout.leftWidth}
          minWidth={200}
          maxWidth={tasksPaneLayout.maxLeft}
          resizing={taskListRail.resizing}
          onResizeWidth={taskListRail.setWidth}
          onResetWidth={taskListRail.resetWidth}
          onResizingChange={taskListRail.setResizing}
          ariaLabel="任务视图与项目列表"
          header={(
            <label className="pp-chat-search">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.6" />
                <path d="m10.7 10.7 2.8 2.8" />
              </svg>
              <input
                type="text"
                value={searchQuery}
                aria-label={currentView === "automations" ? "搜索流程、定时或监听" : "搜索任务、进展或项目"}
                placeholder={currentView === "automations" ? "搜索流程、定时或监听…" : "搜索任务、进展或项目…"}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <Tooltip content="清空搜索" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-chat-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery("")}
                  >
                    ×
                  </button>
                )} />
              )}
            </label>
          )}
        >
          <div className="pp-conv-group">
            <div className="pp-rail-group-head">
              <span>视图</span>
            </div>
            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "my_turn" ? "true" : undefined}
              onClick={() => setCurrentView("my_turn")}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.5 9.2 4 3.6a1.1 1.1 0 0 1 1.05-.8h5.9a1.1 1.1 0 0 1 1.05.8l1.5 5.6v3.1a1.1 1.1 0 0 1-1.1 1.1H3.6a1.1 1.1 0 0 1-1.1-1.1V9.2Z" />
                <path d="M2.6 9.2h3.1l1 1.6h2.6l1-1.6h3.1" />
              </svg>
              <span className="pp-project-rail-name">待我处理</span>
              {railCounts.myTurnTotal > 0 && (
                <span
                  className="pp-project-rail-count"
                  data-tone={railCounts.unseenTotal > 0 ? "warn" : undefined}
                >
                  {railCounts.myTurnTotal}
                </span>
              )}
            </button>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "in_progress" ? "true" : undefined}
              onClick={() => setCurrentView("in_progress")}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="5.6" />
                <path d="M6.8 5.6 10.6 8 6.8 10.4V5.6Z" />
              </svg>
              <span className="pp-project-rail-name">推进中</span>
              {railCounts.inProgress > 0 && (
                <span className="pp-project-rail-count">{railCounts.inProgress}</span>
              )}
            </button>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "waiting" ? "true" : undefined}
              onClick={() => setCurrentView("waiting")}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="5.6" />
                <path d="M6.5 5.8v4.4M9.5 5.8v4.4" />
              </svg>
              <span className="pp-project-rail-name">等待中</span>
              {railCounts.waiting > 0 && (
                <span className="pp-project-rail-count" data-muted="true">{railCounts.waiting}</span>
              )}
            </button>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "automations" ? "true" : undefined}
              onClick={() => setCurrentView("automations")}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12.6 8A4.6 4.6 0 1 1 11.2 4.7L12.8 6.2" />
                <path d="M12.8 3.2v3h-3" />
              </svg>
              <span className="pp-project-rail-name">自动化</span>
              {automationCount > 0 && (
                <span className="pp-project-rail-count" data-muted="true">{automationCount}</span>
              )}
            </button>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "closed" ? "true" : undefined}
              onClick={() => setCurrentView("closed")}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="5.6" />
                <path d="m5.5 8.2 1.7 1.7 3.4-3.6" />
              </svg>
              <span className="pp-project-rail-name">已完成</span>
              {railCounts.closed > 0 && (
                <span className="pp-project-rail-count" data-muted="true">{railCounts.closed}</span>
              )}
            </button>
          </div>

          <div className="pp-conv-group pp-project-rail-section">
            <div className="pp-rail-group-head">
              <span>项目与场景</span>
              {onCreateProject && (
                <Button variant="text" size="small" onClick={onCreateProject}>
                  + 新建
                </Button>
              )}
            </div>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "all" && effectiveProjectFilter === "all" ? "true" : undefined}
              onClick={() => {
                setCurrentProjectFilter("all");
                setCurrentView("all");
              }}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="2.2" y="2.5" width="11.6" height="11" rx="2.4" />
                <path d="M5.4 8.2 7.2 10l3.5-3.8" />
              </svg>
              <span className="pp-project-rail-name">全部任务</span>
              {railCounts.allOpen > 0 && (
                <span className="pp-project-rail-count" data-muted="true">{railCounts.allOpen}</span>
              )}
            </button>

            <button
              type="button"
              className="pp-project-rail-row"
              aria-current={currentView === "all" && effectiveProjectFilter === "unassigned" ? "true" : undefined}
              data-drop-target={dropTargetKey === "unassigned" || undefined}
              onClick={() => {
                setCurrentProjectFilter("unassigned");
                setCurrentView("all");
              }}
              onDragOver={(e) => handleDragOverTarget(e, "unassigned")}
              onDragLeave={() => setDropTargetKey((curr) => (curr === "unassigned" ? null : curr))}
              onDrop={(e) => handleDropOnTarget(e, null)}
            >
              <svg className="pp-project-rail-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.6 9.3 4 4.2A1.4 1.4 0 0 1 5.35 3.2h5.3A1.4 1.4 0 0 1 12 4.2l1.4 5.1v2.5a1.3 1.3 0 0 1-1.3 1.3H3.9a1.3 1.3 0 0 1-1.3-1.3V9.3Z" />
                <path d="M2.7 9.3h3.2l.9 1.5h2.4l.9-1.5h3.2" />
              </svg>
              <span className="pp-project-rail-name">未分类</span>
              {railCounts.unassignedOpen > 0 ? (
                <span className="pp-project-rail-count">{railCounts.unassignedOpen}</span>
              ) : railCounts.unassignedTotal > 0 ? (
                <span className="pp-project-rail-count" data-muted="true">{railCounts.unassignedTotal}</span>
              ) : null}
            </button>

            {filteredActiveProjects.length === 0 ? (
              normalizedQuery ? (
                <div className="pp-project-rail-empty">无匹配项目</div>
              ) : (
                <div className="pp-project-rail-empty-card">
                  <p>按项目或业务场景分类任务，同一团队的伙伴可跨项目协同并自动带入场景背景。</p>
                  {onCreateProject && (
                    <Button variant="glass" size="small" onClick={onCreateProject}>
                      + 新建第一个项目
                    </Button>
                  )}
                </div>
              )
            ) : (
              filteredActiveProjects.map((project) => {
                const openNum = railCounts.byProjectOpen[project.id] ?? 0;
                const totalNum = railCounts.byProjectTotal[project.id] ?? 0;
                const isSelected = currentView === "all" && effectiveProjectFilter === project.id;
                return (
                  <div key={project.id} className="pp-project-rail-row-wrap">
                    <button
                      type="button"
                      className="pp-project-rail-row"
                      aria-current={isSelected ? "true" : undefined}
                      data-drop-target={dropTargetKey === project.id || undefined}
                      title={project.description || project.name}
                      onClick={() => {
                        setCurrentProjectFilter(project.id);
                        setCurrentView("all");
                      }}
                      onDragOver={(e) => handleDragOverTarget(e, project.id)}
                      onDragLeave={() => setDropTargetKey((curr) => (curr === project.id ? null : curr))}
                      onDrop={(e) => handleDropOnTarget(e, project.id)}
                    >
                      <span className="pp-project-dot" style={{ background: project.color }} aria-hidden="true" />
                      <span className="pp-project-rail-name">{project.name}</span>
                      {openNum > 0 ? (
                        <span className="pp-project-rail-count">{openNum}</span>
                      ) : totalNum > 0 ? (
                        <span className="pp-project-rail-count" data-muted="true">{totalNum}</span>
                      ) : null}
                    </button>
                    {onEditProject && (
                      <Tooltip content="项目设置" placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-project-rail-edit-btn"
                          aria-label={`编辑项目 ${project.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditProject(project);
                          }}
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
                            <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
                            <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
                          </svg>
                        </button>
                      )} />
                    )}
                  </div>
                );
              })
            )}
          </div>

          {filteredArchivedProjects.length > 0 && (
            <div className="pp-conv-group pp-project-rail-section">
              <button
                type="button"
                className="pp-project-archived-toggle"
                aria-expanded={showArchivedProjects}
                onClick={() => setShowArchivedProjects((v) => !v)}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {showArchivedProjects ? <path d="M2.5 4.3 6 7.8l3.5-3.5" /> : <path d="M4.3 2.5 7.8 6 4.3 9.5" />}
                </svg>
                <span>已归档项目</span>
                <span className="pp-project-rail-count" data-muted="true">{filteredArchivedProjects.length}</span>
              </button>
              {showArchivedProjects && filteredArchivedProjects.map((project) => {
                const totalNum = railCounts.byProjectTotal[project.id] ?? 0;
                const isSelected = currentView === "all" && effectiveProjectFilter === project.id;
                return (
                  <div key={project.id} className="pp-project-rail-row-wrap">
                    <button
                      type="button"
                      className="pp-project-rail-row"
                      data-archived="true"
                      aria-current={isSelected ? "true" : undefined}
                      title={project.description || project.name}
                      onClick={() => {
                        setCurrentProjectFilter(project.id);
                        setCurrentView("all");
                      }}
                    >
                      <span className="pp-project-dot" style={{ background: project.color, opacity: 0.45 }} aria-hidden="true" />
                      <span className="pp-project-rail-name">{project.name}</span>
                      {totalNum > 0 && (
                        <span className="pp-project-rail-count" data-muted="true">{totalNum}</span>
                      )}
                    </button>
                    {onEditProject && (
                      <Tooltip content="项目设置" placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-project-rail-edit-btn"
                          aria-label={`编辑已归档项目 ${project.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditProject(project);
                          }}
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
                            <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
                            <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
                          </svg>
                        </button>
                      )} />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </DeskListSidebar>

      <section className="pp-stage" aria-label="任务列表">
        {showProjectContextStrip && selectedProject && (
          <div className="pp-project-context-bar">
            <div className="pp-project-context-main">
              {selectedProject.description.trim() && (
                <p className="pp-project-context-desc">{selectedProject.description.trim()}</p>
              )}
              {(selectedProject.defaultCwd || selectedProjectDefaultAgent || selectedProject.archived) && (
                <div className="pp-project-context-meta">
                  {selectedProject.defaultCwd && (
                    <span className="pp-project-meta-chip pp-mono" title={selectedProject.defaultCwd}>
                      目录 · {shortFolderTail(selectedProject.defaultCwd)}
                    </span>
                  )}
                  {selectedProjectDefaultAgent && (
                    <span className="pp-project-meta-chip">
                      默认伙伴 · {selectedProjectDefaultAgent.name}
                    </span>
                  )}
                  {selectedProject.archived && (
                    <span className="pp-project-meta-chip" data-tone="muted">
                      该项目已归档
                    </span>
                  )}
                </div>
              )}
            </div>
            {selectedProject.archived && onToggleProjectArchived && (
              <Button
                variant="glass"
                size="small"
                onClick={() => { void onToggleProjectArchived(selectedProject); }}
              >
                恢复项目
              </Button>
            )}
          </div>
        )}

        {/* Clean Minimalist Sub-Navigation Bar */}
        <div className="pp-subnav-bar">
          <div className="pp-wb-subnav-summary">
            {currentView === "my_turn" ? (
              <span>
                {(() => {
                  const parts: string[] = [];
                  const unseenTotal = myTurnPartition.unseen.length + scopedExternalPending.length;
                  if (unseenTotal > 0) parts.push(`${unseenTotal} 项新动态`);
                  if (myTurnPartition.viewedPending.length > 0) parts.push(`${myTurnPartition.viewedPending.length} 项已看未处理`);
                  if (railCounts.inProgress > 0) parts.push(`${railCounts.inProgress} 项后台推进中`);
                  return parts.join(" · ") || "当前没有待处理事项";
                })()}
              </span>
            ) : currentView === "in_progress" ? (
              <span>{inProgressMatters.length > 0 ? `${inProgressMatters.length} 项任务正在后台推进` : "暂无推进中的任务"}</span>
            ) : currentView === "waiting" ? (
              <span>{waitingMatters.length > 0 ? `${waitingMatters.length} 项等待中，条件满足或到点后自动提醒` : "暂无等待中的任务"}</span>
            ) : currentView === "closed" ? (
              <span>{closedMatters.length > 0 ? `${closedMatters.length} 项已完成` : "暂无已完成的任务"}</span>
            ) : currentView === "automations" ? (
              <span>常用流程、定时计划与文件夹监听</span>
            ) : (
              <span>
                {(() => {
                  const parts: string[] = [];
                  if (myTurnPartition.allMyTurn.length > 0) parts.push(`${myTurnPartition.allMyTurn.length} 项待处理`);
                  if (inProgressMatters.length > 0) parts.push(`${inProgressMatters.length} 项推进中`);
                  if (waitingMatters.length > 0) parts.push(`${waitingMatters.length} 项等待中`);
                  if (parts.length === 0 && closedMatters.length > 0) parts.push(`${closedMatters.length} 项已完成`);
                  return parts.join(" · ") || "暂无任务";
                })()}
              </span>
            )}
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
        {currentView === "automations" ? (
          <div className="pp-scroll">
            <div className="pp-scroll-centered pp-automation-stack">
              {onAutomationApplied && onFineTuneAutomationDraft && (
                <AutomationNLComposer
                  activeProjectId={activeProjectIdForCreate}
                  channelId={activeChannelId}
                  onAutomationApplied={onAutomationApplied}
                  onFineTuneAutomationDraft={onFineTuneAutomationDraft}
                />
              )}

              <div className="pp-automation-section">
                <div className="pp-automation-head">
                  <div>
                    <h3 className="pp-automation-title">常用流程（/指令）</h3>
                    <p className="pp-automation-desc">
                      将高频提示词沉淀为 /指令，随时在对话、快速启动器、系统右键、定时任务与文件夹监听中一键复用。
                    </p>
                  </div>
                  {onCreatePlaybook && (
                    <button
                      type="button"
                      className="pp-text-link"
                      onClick={() => onCreatePlaybook(activeFilterAgent?.id)}
                    >
                      + 新建流程
                    </button>
                  )}
                </div>
                {filteredPlaybooks.length === 0 ? (
                  normalizedQuery ? (
                    <div className="pp-empty-note">
                      <span>没有找到包含「{searchQuery.trim()}」的常用流程。</span>
                      <button
                        type="button"
                        className="pp-text-link pp-empty-note-action"
                        onClick={() => setSearchQuery("")}
                      >
                        清空搜索
                      </button>
                    </div>
                  ) : activeFilterAgent ? (
                    <div className="pp-empty-note">
                      <span>「{activeFilterAgent.name}」暂无专属常用流程。</span>
                      <button
                        type="button"
                        className="pp-text-link pp-empty-note-action"
                        onClick={() => setCurrentAgentFilter("all")}
                      >
                        查看全部伙伴
                      </button>
                      {onCreatePlaybook && (
                        <button
                          type="button"
                          className="pp-text-link pp-empty-note-action"
                          onClick={() => onCreatePlaybook(activeFilterAgent.id)}
                        >
                          + 为 TA 新建流程
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="pp-playbook-empty">
                      <p className="pp-playbook-empty-copy">
                        还没有常用流程。将高频指令存为 <code>/指令</code> 后，可在对话输入框、⌘K 启动器、系统右键随境菜单、定时任务与文件夹监听中直接唤起。
                      </p>
                      {onCreatePlaybook && (
                        <Button
                          variant="glass"
                          size="small"
                          onClick={() => onCreatePlaybook()}
                        >
                          + 新建第一个常用流程
                        </Button>
                      )}
                    </div>
                  )
                ) : (
                  <div className="pp-section-card">
                    {filteredPlaybooks.map((pb) => {
                      const pbAgent = pb.agentId ? agentsById.get(pb.agentId) : undefined;
                      const pbVars = extractPlaybookVariables(pb.promptTemplate ?? "");
                      const pbModeLabel = pb.defaultMode === "task" ? "后台任务" : "对话";
                      const excerpt = pb.description?.trim()
                        || pb.promptTemplate?.replace(/\s+/g, " ").trim()
                        || "";
                      const isConfirmingDelete = confirmDeletePlaybookId === pb.id;
                      const isDeleting = deletingPlaybookId === pb.id;
                      return (
                        <div key={pb.id} className="pp-schedule-row-group">
                          <div className="pp-list-row pp-playbook-row">
                            <div className="pp-row-lead pp-playbook-row-lead">
                              <span className="pp-playbook-row-mark" aria-hidden="true">/</span>
                              <div className="pp-row-copy">
                                <span className="pp-row-title-line">
                                  <span className="pp-row-title">{pb.title}</span>
                                  <span className="pp-auto-badge pp-playbook-slug-pill">
                                    {playbookSlashLabel(pb)}
                                  </span>
                                  <span className="pp-auto-badge">{pbModeLabel}</span>
                                  {pb.showInContext && (
                                    <span className="pp-auto-badge pp-playbook-context-pill">随境</span>
                                  )}
                                </span>
                                <span className="pp-row-sub">
                                  {pbAgent ? pbAgent.name : "跟随当前伙伴"}
                                  {excerpt ? ` · ${excerpt}` : ""}
                                </span>
                                {pbVars.length > 0 && (
                                  <div className="pp-playbook-row-vars" aria-label="流程参数">
                                    {pbVars.map((varName) => (
                                      <span key={varName} className="pp-playbook-var-chip">
                                        {`{{${varName}}}`}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="pp-row-trail pp-playbook-row-actions">
                              {isConfirmingDelete ? (
                                <span className="pp-playbook-delete-confirm">
                                  <button
                                    type="button"
                                    className="pp-text-link"
                                    disabled={isDeleting}
                                    onClick={() => setConfirmDeletePlaybookId(null)}
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    className="pp-text-link"
                                    data-destructive="true"
                                    disabled={isDeleting}
                                    onClick={() => {
                                      if (!onDeletePlaybook) return;
                                      setDeletingPlaybookId(pb.id);
                                      void Promise.resolve(onDeletePlaybook(pb.id))
                                        .finally(() => {
                                          setDeletingPlaybookId((curr) => (curr === pb.id ? null : curr));
                                          setConfirmDeletePlaybookId((curr) => (curr === pb.id ? null : curr));
                                        });
                                    }}
                                  >
                                    {isDeleting ? "删除中…" : "确认删除"}
                                  </button>
                                </span>
                              ) : (
                                <>
                                  {onRunPlaybook && (
                                    <button
                                      type="button"
                                      className="pp-text-link pp-playbook-run-link"
                                      onClick={() => onRunPlaybook(pb)}
                                    >
                                      运行
                                    </button>
                                  )}
                                  {onPlaybookToSchedule && (
                                    <button
                                      type="button"
                                      className="pp-text-link"
                                      onClick={() => onPlaybookToSchedule(pb, activeProjectIdForCreate)}
                                    >
                                      设为定时
                                    </button>
                                  )}
                                  {onEditPlaybook && (
                                    <button
                                      type="button"
                                      className="pp-text-link"
                                      onClick={() => onEditPlaybook(pb)}
                                    >
                                      编辑
                                    </button>
                                  )}
                                  {onDeletePlaybook && (
                                    <button
                                      type="button"
                                      className="pp-text-link"
                                      data-destructive="true"
                                      onClick={() => setConfirmDeletePlaybookId(pb.id)}
                                    >
                                      删除
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="pp-automation-section">
                <div className="pp-automation-head">
                  <div>
                    <h3 className="pp-automation-title">定时计划</h3>
                    <p className="pp-automation-desc">按周期自动唤醒伙伴，可绑定 /Playbook、仅在有变化时提醒并推送到飞书或钉钉。</p>
                  </div>
                </div>
                {filteredSchedules.length === 0 ? (
                  <div className="pp-empty-note">
                    {selectedProject ? (
                      <>
                        <span>「{selectedProject.name}」暂无定时任务。</span>
                        <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => onCreateSchedule(activeProjectIdForCreate)}>
                          + 为此项目新建定时任务
                        </button>
                      </>
                    ) : activeFilterAgent ? (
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
                      const linkedProject = s.projectId ? projectsById.get(s.projectId) : undefined;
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
                                  {linkedProject && effectiveProjectFilter === "all" && (
                                    <span className="pp-auto-badge pp-auto-badge-project">
                                      <span className="pp-project-dot-xs" style={{ background: linkedProject.color }} aria-hidden="true" />
                                      {linkedProject.name}
                                    </span>
                                  )}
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
                    <button type="button" className="pp-text-link" onClick={() => onCreateWatcher(activeProjectIdForCreate)}>
                      + 新建监听
                    </button>
                  )}
                </div>
                {filteredWatchers.length === 0 ? (
                  <div className="pp-empty-note">
                    {selectedProject
                      ? `「${selectedProject.name}」暂无文件夹监听规则。`
                      : "暂无文件夹监听规则。开启后仅处理新增文件，不会重复扫描历史旧文件。"}
                  </div>
                ) : (
                  <div className="pp-section-card">
                    {filteredWatchers.map((w) => {
                      const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
                      const linkedPlaybook = w.playbookId ? playbooksById.get(w.playbookId) : undefined;
                      const linkedConnector = w.notifyConnectorBindingId
                        ? connectorsByBindingId.get(w.notifyConnectorBindingId)
                        : undefined;
                      const linkedProject = w.projectId ? projectsById.get(w.projectId) : undefined;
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
                                  {linkedProject && effectiveProjectFilter === "all" && (
                                    <span className="pp-auto-badge pp-auto-badge-project">
                                      <span className="pp-project-dot-xs" style={{ background: linkedProject.color }} aria-hidden="true" />
                                      {linkedProject.name}
                                    </span>
                                  )}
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
          <div className="pp-wb-scroll">
            {/* Pending Decisions & Plan Reviews (Top of My Turn or Scoped Project View) */}
            {filteredApprovals.length > 0 && (currentView === "my_turn" || currentView === "all") && (
              <div className="pp-wb-section">
                <div className="pp-wb-section-head">
                  <span className="pp-dot" data-state="warn" aria-hidden="true" />
                  <h3 className="pp-wb-section-title">待拍板与授权</h3>
                  <span className="pp-wb-section-count">{filteredApprovals.length}</span>
                </div>
                <div className="pp-decision-stack">
                  {filteredApprovals.map((ap) => {
                    const apAgent = agentsById.get(ap.agentId);
                    const matchingInboxItem = inboxItems.find((i) => i.approval?.id === ap.id);
                    const source = matchingInboxItem
                      ? resolveInboxItemSource(matchingInboxItem, {
                          channelsById,
                          externalChannelLinksById,
                          mattersById,
                          agentsById,
                        })
                      : null;
                    return (
                      <div key={ap.id} className="pp-wb-approval-wrap">
                        {source && source.kind !== "task" && source.target && onOpenChannel && (
                          <div className="pp-wb-approval-origin-bar">
                            <span>来源：{source.fullLabel}</span>
                            <button
                              type="button"
                              className="pp-text-link"
                              onClick={() => {
                                if (source.target && source.target.type !== "task") {
                                  onOpenChannel(source.target);
                                }
                              }}
                            >
                              {source.actionLabel} →
                            </button>
                          </div>
                        )}
                        <DecisionCard
                          approval={ap}
                          agent={apAgent}
                          onResolve={onResolveApproval}
                          onOpenMatter={ap.rootTaskId ? ((rootId) => onOpenMatterXray(rootId, { approvalId: ap.id })) : undefined}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {pendingPlanItems.length > 0 && currentView === "my_turn" && (
              <div className="pp-wb-section">
                <div className="pp-wb-section-head">
                  <span className="pp-dot" data-state="busy" aria-hidden="true" />
                  <h3 className="pp-wb-section-title">待审方案</h3>
                  <span className="pp-wb-section-count">{pendingPlanItems.length}</span>
                </div>
                <div className="pp-wb-plan-list">
                  {pendingPlanItems.map((item) => {
                    const source = resolveInboxItemSource(item, {
                      channelsById,
                      externalChannelLinksById,
                      mattersById,
                      agentsById,
                    });
                    const planAgent = item.agentId ? agentsById.get(item.agentId) : undefined;
                    return (
                      <div key={item.id} className="pp-wb-plan-card">
                        <div className="pp-wb-plan-copy">
                          <div className="pp-wb-plan-title">{item.document?.title ?? item.title}</div>
                          <div className="pp-wb-plan-sub">
                            {planAgent ? `${planAgent.name} · ` : ""}{source.fullLabel} · {item.summary}
                          </div>
                        </div>
                        <Button
                          variant="glass"
                          size="small"
                          onClick={() => {
                            if (source.target?.type === "task") {
                              onOpenMatterXray(source.target.rootTaskId, { documentId: source.target.documentId });
                            } else if (source.target && onOpenChannel) {
                              onOpenChannel(source.target);
                            }
                          }}
                        >
                          审阅方案 →
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {currentView === "my_turn" ? (
              myTurnPartition.allMyTurn.length === 0 && filteredApprovals.length === 0 && pendingPlanItems.length === 0 ? (
                <div className="pp-wb-empty-state">
                  <div className="pp-wb-empty-title">
                    {normalizedQuery ? `没有找到包含「${searchQuery.trim()}」的待处理任务` : "目前没有待处理任务"}
                  </div>
                  <p className="pp-wb-empty-desc">
                    {normalizedQuery
                      ? "换个关键词试试，或清空搜索条件。"
                      : railCounts.inProgress > 0
                        ? `当前还有 ${railCounts.inProgress} 件任务正由伙伴在后台推进，完成后会自动回到这里。`
                        : "派发新任务后，伙伴交付或需要拍板时都会汇聚到这里。"}
                  </p>
                  <div className="pp-wb-empty-actions">
                    {normalizedQuery ? (
                      <Button variant="glass" size="small" onClick={() => setSearchQuery("")}>清空搜索</Button>
                    ) : (
                      <>
                        {railCounts.inProgress > 0 && (
                          <Button variant="glass" size="small" onClick={() => setCurrentView("in_progress")}>
                            查看推进中 ({railCounts.inProgress})
                          </Button>
                        )}
                        <Button variant="glass" size="small" onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}>
                          + 新建任务
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {myTurnPartition.unseen.length > 0 && (
                    <div className="pp-wb-section">
                      <div className="pp-wb-section-head">
                        <span className="pp-dot" data-state="warn" aria-hidden="true" />
                        <h3 className="pp-wb-section-title">新动态</h3>
                        <span className="pp-wb-section-count">{myTurnPartition.unseen.length}</span>
                        <span className="pp-wb-section-hint">刚回复、待确认或刚被唤醒</span>
                      </div>
                      <div className="pp-wb-list">
                        {myTurnPartition.unseen.map((matter) =>
                          renderWorkbenchMatterRow(matter, { queueIds: myTurnQueueIds, showQuickActions: true }),
                        )}
                      </div>
                    </div>
                  )}

                  {myTurnPartition.viewedPending.length > 0 && (
                    <div className="pp-wb-section">
                      <div className="pp-wb-section-head">
                        <span className="pp-dot" data-state="ready" aria-hidden="true" />
                        <h3 className="pp-wb-section-title">已看未处理</h3>
                        <span className="pp-wb-section-count">{myTurnPartition.viewedPending.length}</span>
                        <span className="pp-wb-section-hint">看过但尚未标记完成或派发下一步</span>
                      </div>
                      <div className="pp-wb-list">
                        {myTurnPartition.viewedPending.map((matter) =>
                          renderWorkbenchMatterRow(matter, { queueIds: myTurnQueueIds, showQuickActions: true }),
                        )}
                      </div>
                    </div>
                  )}
                </>
              )
            ) : currentView === "in_progress" ? (
              inProgressMatters.length === 0 ? (
                <div className="pp-empty-note" style={{ marginTop: 32 }}>
                  {normalizedQuery ? (
                    <>
                      <span>没有找到包含「{searchQuery.trim()}」的推进中任务。</span>
                      <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => setSearchQuery("")}>清空搜索</button>
                    </>
                  ) : "当前没有正在后台运行的任务。"}
                </div>
              ) : (
                <div className="pp-wb-section">
                  <div className="pp-wb-list">
                    {inProgressMatters.map((matter) => renderWorkbenchMatterRow(matter))}
                  </div>
                </div>
              )
            ) : currentView === "waiting" ? (
              waitingMatters.length === 0 ? (
                <div className="pp-empty-note" style={{ marginTop: 32 }}>
                  {normalizedQuery ? (
                    <>
                      <span>没有找到包含「{searchQuery.trim()}」的等待中任务。</span>
                      <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => setSearchQuery("")}>清空搜索</button>
                    </>
                  ) : "暂无等待中的任务。在任意任务上点「搁置」可设前置任务依赖或定时提醒。"}
                </div>
              ) : (
                <div className="pp-wb-section">
                  <div className="pp-wb-list">
                    {waitingMatters.map((matter) =>
                      renderWorkbenchMatterRow(matter, { showQuickActions: true }),
                    )}
                  </div>
                </div>
              )
            ) : currentView === "closed" ? (
              closedMatters.length === 0 ? (
                <div className="pp-empty-note" style={{ marginTop: 32 }}>
                  {normalizedQuery ? "没有找到匹配的已完成任务。" : "暂无已完成任务。确认完成后点击「标记完成」会归档到这里。"}
                </div>
              ) : (
                <div className="pp-wb-section">
                  <div className="pp-wb-list">
                    {closedMatters.map((matter) =>
                      renderWorkbenchMatterRow(matter, { hideClosedPill: true }),
                    )}
                  </div>
                </div>
              )
            ) : (
              /* Project / All Tasks Board — Grouped by Status */
              myTurnPartition.allMyTurn.length === 0 && inProgressMatters.length === 0 && waitingMatters.length === 0 && closedMatters.length === 0 ? (
                <div className="pp-empty-note" style={{ marginTop: 32 }}>
                  {normalizedQuery ? (
                    <>
                      <span>没有找到包含「{searchQuery.trim()}」的任务。</span>
                      <button type="button" className="pp-text-link pp-empty-note-action" onClick={() => setSearchQuery("")}>清空搜索</button>
                    </>
                  ) : selectedProject ? (
                    <>
                      <span>「{selectedProject.name}」下暂无任务。</span>
                      {!selectedProject.archived && (
                        <button
                          type="button"
                          className="pp-text-link pp-empty-note-action"
                          onClick={() => onCreateTask(activeFilterAgent?.id, selectedProject.id)}
                        >
                          + 在此项目新建任务
                        </button>
                      )}
                    </>
                  ) : (
                    "暂无任务。点击右上角「+ 新建任务」或在「伙伴」中交代需求。"
                  )}
                </div>
              ) : (
                <>
                  {myTurnPartition.allMyTurn.length > 0 && (
                    <div className="pp-wb-section">
                      <div className="pp-wb-section-head">
                        <span className="pp-dot" data-state="warn" aria-hidden="true" />
                        <h3 className="pp-wb-section-title">待我处理</h3>
                        <span className="pp-wb-section-count">{myTurnPartition.allMyTurn.length}</span>
                      </div>
                      <div className="pp-wb-list">
                        {myTurnPartition.allMyTurn.map((matter) =>
                          renderWorkbenchMatterRow(matter, { queueIds: myTurnQueueIds, showQuickActions: true }),
                        )}
                      </div>
                    </div>
                  )}

                  {inProgressMatters.length > 0 && (
                    <div className="pp-wb-section">
                      <div className="pp-wb-section-head">
                        <span className="pp-dot" data-state="busy" aria-hidden="true" />
                        <h3 className="pp-wb-section-title">推进中</h3>
                        <span className="pp-wb-section-count">{inProgressMatters.length}</span>
                      </div>
                      <div className="pp-wb-list">
                        {inProgressMatters.map((matter) => renderWorkbenchMatterRow(matter))}
                      </div>
                    </div>
                  )}

                  {waitingMatters.length > 0 && (
                    <div className="pp-wb-section">
                      <div className="pp-wb-section-head">
                        <span className="pp-dot" data-state="offline" aria-hidden="true" />
                        <h3 className="pp-wb-section-title">等待中</h3>
                        <span className="pp-wb-section-count">{waitingMatters.length}</span>
                      </div>
                      <div className="pp-wb-list">
                        {waitingMatters.map((matter) =>
                          renderWorkbenchMatterRow(matter, { showQuickActions: true }),
                        )}
                      </div>
                    </div>
                  )}

                  {closedMatters.length > 0 && (() => {
                    const hasOpenInView = myTurnPartition.allMyTurn.length > 0
                      || inProgressMatters.length > 0
                      || waitingMatters.length > 0;
                    const closedExpanded = !hasOpenInView || showClosedInProject;
                    return (
                      <div className="pp-wb-section">
                        {hasOpenInView ? (
                          <button
                            type="button"
                            className="pp-wb-closed-toggle"
                            aria-expanded={closedExpanded}
                            onClick={() => setShowClosedInProject((v) => !v)}
                          >
                            <svg
                              className="pp-wb-closed-chevron"
                              data-expanded={closedExpanded || undefined}
                              width="12"
                              height="12"
                              viewBox="0 0 12 12"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M4.3 2.5 7.8 6 4.3 9.5" />
                            </svg>
                            <span>已完成</span>
                            <span className="pp-wb-section-count">{closedMatters.length}</span>
                          </button>
                        ) : (
                          <div className="pp-wb-section-head">
                            <span className="pp-dot" data-state="ready" aria-hidden="true" />
                            <h3 className="pp-wb-section-title">已完成</h3>
                            <span className="pp-wb-section-count">{closedMatters.length}</span>
                          </div>
                        )}
                        {closedExpanded && (
                          <div className="pp-wb-list">
                            {closedMatters.map((matter) =>
                              renderWorkbenchMatterRow(matter, { hideClosedPill: true }),
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </>
              )
            )}
          </div>
        )}
      </section>
      </div>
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
                            {a.description || a.roleTitle || "自定义伙伴"}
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
              <Tooltip content="关闭详情" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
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
              )} />
            </div>

            <p className="pp-insp-desc">
              {selectedAgent.description || selectedAgent.roleTitle || "自定义伙伴。"}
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
   3. Integrated Settings View — Master-Detail Sidebar + Clean Paper Sheet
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
      { id: "browser", label: "浏览器", summary: "统一管理内置浏览器的搜索引擎、书签栏、常用网站、Chrome 导入与会话数据。" },
    ],
  },
  {
    title: "系统交互",
    items: [
      { id: "shortcuts", label: "快捷键", summary: "自定义闪派指令框与全局框选截屏的系统快捷键。" },
      { id: "context", label: "随境 · 截屏 · 快答", summary: "配置随境手势与随境/截屏/闪派快答的承接伙伴。" },
      { id: "notifications", label: "通知与提醒", summary: "管理系统横幅通知，并指定审批超时后的唯一手机远程拍板渠道与延时。" },
      { id: "desktop-pet", label: "桌面宠物", summary: "管理 Keyline 独立悬浮桌宠的常驻开关、启动显示与专属形象。" },
      { id: "permissions", label: "系统权限", summary: "统一查看并管理麦克风、语音识别、屏幕录制、辅助功能、输入监控与通知授权。" },
    ],
  },
];

const ALL_SETTINGS_ITEMS: readonly SettingsNavItem[] = SETTINGS_GROUPS.flatMap((group) => group.items);

function SettingsNavIcon({ kind }: { kind: SettingsPageId }) {
  switch (kind) {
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
    case "browser":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8h10.8M8 2.4c1.55 1.5 2.4 3.45 2.4 5.6S9.55 12.1 8 13.6C6.45 12.1 5.6 10.15 5.6 8S6.45 3.9 8 2.4Z" />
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
  pendingRuntimeLoginRequest,
  onConsumePendingRuntimeLogin,
}: {
  page: SettingsPageId;
  onChangePage: (next: SettingsPageId) => void;
  backLabel?: string;
  onBack?: () => void;
  pendingRuntimeLoginRequest?: { preset: RuntimePreset; nonce: number } | null;
  onConsumePendingRuntimeLogin?: () => void;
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
              {activePage === "runtimes" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">正在读取执行引擎…</p>}>
                    <AgentRuntimeSettings
                      pendingLoginRequest={pendingRuntimeLoginRequest}
                      onConsumePendingLogin={onConsumePendingRuntimeLogin}
                    />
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
              {activePage === "browser" && (
                <Suspense fallback={<p className="settings-note" role="status">正在读取浏览器设置…</p>}>
                  <BrowserSettings />
                </Suspense>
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
