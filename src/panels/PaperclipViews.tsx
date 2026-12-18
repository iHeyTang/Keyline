import { invoke } from "@tauri-apps/api/core";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Button, Menu, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type {
  AgentProfile, ApprovalRequest, BackgroundTask, Channel, DecisionOption, FolderWatcher, GitHubWatcher, InboxItem,
  MatterDisposition, MatterPhase, MatterSummary, MatterWaitingMeta, PlatformEndpoint, QuickAction, RuntimePreset, RuntimeProviderRecord, TaskProject, TaskSchedule, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { filterPlaybooksForProject, selectToolsForProjectToolbox } from "../shared/capability-scope";
import { createImeCompositionGuard } from "../shared/ime-guard";
import { ProjectToolsView, type ProjectToolsLaunchRequest } from "./ProjectToolsView";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { ConnectorPlatform, ExternalChannelLink, PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { AutomationCenterView } from "./AutomationCenterView";
import {
  filterAutomationTriggeredMatters,
  formatAutomationRuleKey,
  mergeAutomationTriggeredMatters,
  parseAutomationRuleKey,
  sortUnifiedAutomationRules,
  type AutomationStageViewMode,
} from "./automation-view-model";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
export { MatterStatusGlyph };
import {
  canMarkMatterComplete,
  canShelveMatter,
  formatWaitingSummary,
  getMatterCurrentStateLine,
  isMatterUnseen,
  partitionTaskRailMatters,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  resolveMatterStatusIconKind,
  selectExternalPendingInboxItems,
} from "../shared/matter-disposition";
import { NotificationsPreferences } from "../settings/NotificationsPreferences";
import { ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { SystemPermissionsPreferences } from "../settings/SystemPermissionsPreferences";
import { DeskHeader } from "./DeskHeader";
import { ProjectWikiHeaderButton } from "./DeskHeaderActionBar";
import { resolveStageContextProject } from "./desk-header-actions";
import {
  DeskListSidebar,
  DeskListSidebarToggle,
  DeskRailItem,
  DeskRailSectionHeader,
  useDeskListSidebar,
} from "./DeskListSidebar";
import { isMobileWebViewport } from "../shared/mobile-web";
import {
  clampTaskRailToolsMaxHeight,
  computeBottomToolsPaneDragHeight,
  DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT,
  readTaskRailToolsMaxHeight,
  writeTaskRailToolsMaxHeight,
} from "./task-rail-split-model";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { PartnerAvatar } from "./PartnerAvatar";
import { readAgentModelOverride } from "./runtime-provider-picker";
import { ApprovalDetailBlock } from "./ComposerApprovalDock";
import { ApprovalRichText } from "./ApprovalRichText";
import { SecretBlindInputForm } from "./SecretBlindInputForm";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  resolveApprovalOptions,
  resolveInboxItemSource,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
} from "../shared/approval-presentation";
import { StreamCard, StreamCardPill } from "../shared/StreamCard";
import { isActiveMatterPhase } from "../shared/matter-thread-order";
import { TaskRailFilterPopover } from "./TaskRailFilterPopover";
import { TaskProjectPickerPopover } from "./TaskProjectPickerPopover";
import { TaskActionConfirmPopover } from "./TaskActionConfirmPopover";
import type { TaskConfirmActionKind } from "../shared/task-action-confirm";
import { buildTaskRailFilterChips } from "./task-rail-filter-model";
import type { DraggingTaskPayload } from "./useTaskProjectDrag";
import { ProjectWikiView, type ProjectWikiRevealRequest } from "./ProjectWikiView";
import { GeneralPreferences } from "../settings/GeneralPreferences";
import { useI18n, tr, trFor, type ResolvedLocale } from "../shared/i18n";

const AccountSettings = lazy(() =>
  import("../settings/AccountSettings").then(({ AccountSettings }) => ({ default: AccountSettings })),
);
const AgentRuntimeSettings = lazy(() => import("../settings/AgentRuntimeSettings"));
const AgentSkills = lazy(() => import("../settings/AgentSkills"));
const ConnectionsSettings = lazy(() =>
  import("../settings/ConnectionsSettings").then(({ ConnectionsSettings }) => ({ default: ConnectionsSettings })),
);
const BrowserSettings = lazy(() =>
  import("../settings/BrowserSettings").then(({ BrowserSettings }) => ({ default: BrowserSettings })),
);
const DesktopPetSettings = lazy(() =>
  import("../settings/DesktopPetSettings").then(({ DesktopPetSettings }) => ({ default: DesktopPetSettings })),
);
const DynamicIslandSettings = lazy(() =>
  import("../settings/DynamicIslandSettings").then(({ DynamicIslandSettings }) => ({ default: DynamicIslandSettings })),
);
const UsageAnalyticsPreferences = lazy(() =>
  import("../settings/UsageBackupSettings").then(({ UsageAnalyticsPreferences }) => ({ default: UsageAnalyticsPreferences })),
);
const CloudSyncPreferences = lazy(() =>
  import("../settings/CloudSyncSettings").then(({ CloudSyncPreferences }) => ({ default: CloudSyncPreferences })),
);
const BackupAndDeeplinkPreferences = lazy(() =>
  import("../settings/UsageBackupSettings").then(({ BackupAndDeeplinkPreferences }) => ({ default: BackupAndDeeplinkPreferences })),
);
const SecurityAuditSettings = lazy(() =>
  import("../settings/SecurityAuditSettings").then(({ SecurityAuditSettings }) => ({ default: SecurityAuditSettings })),
);
const PluginsSettings = lazy(() =>
  import("../settings/PluginsSettings").then(({ PluginsSettings }) => ({ default: PluginsSettings })),
);
const AppearanceSettings = lazy(() =>
  import("../settings/AppearanceSettings").then(({ AppearanceSettings }) => ({ default: AppearanceSettings })),
);

export type SettingsPageId =
  | "general"
  | "account"
  | "runtimes"
  | "skills"
  | "plugins"
  | "connections"
  | "browser"
  | "appearance"
  | "shortcuts"
  | "context"
  | "notifications"
  | "desktop-pet"
  | "dynamic-island"
  | "permissions"
  | "security"
  | "usage"
  | "sync"
  | "backup";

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
  if (diff < 60_000) return tr("刚刚", "Just now");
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
  if (!provider) return tr("未绑定引擎", "No runtime bound");
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  if (provider.preset === "codex") return ver ? `Codex ${ver}` : "Codex CLI";
  if (provider.preset === "claude") return ver ? `Claude ${ver}` : "Claude Code";
  if (provider.preset === "gemini") return ver ? `Gemini ${ver}` : "Gemini CLI";
  if (provider.preset === "dsh") return ver ? `DeepSeek ${ver}` : "DeepSeek Harness";
  const entry = findRuntimeCatalogEntry(provider);
  if (entry) return ver ? `${entry.shortName} ${ver}` : entry.shortName;
  return provider.name;
}

export { MATTER_PHASE_META } from "../shared/matter-phase-meta";
import { MATTER_PHASE_META } from "../shared/matter-phase-meta";

export function DecisionCard({
  approval,
  agent,
  contextTitle,
  compact = false,
  onResolve,
  onOpenMatter,
  onOpenLink,
}: {
  approval: ApprovalRequest;
  agent?: AgentProfile;
  contextTitle?: string | null;
  compact?: boolean;
  onResolve: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onOpenMatter?: (rootTaskId: string) => void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr, locale } = useI18n();
  const [note, setNote] = useState("");
  const [rememberPreference, setRememberPreference] = useState(false);
  const [busy, setBusy] = useState(false);
  const meta = useMemo(() => extractApprovalDetailSummary(approval), [approval, locale]);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState(meta.initialDraftText);

  useEffect(() => {
    setDraftText(meta.initialDraftText);
    setEditingDraft(false);
    setNote("");
    setRememberPreference(false);
    setBusy(false);
  }, [approval.id, meta.initialDraftText]);

  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? tr("操作审批", "Action Approval");
  const displayTitle = formatApprovalDisplayTitle(approval, { contextTitle });
  const options = useMemo(
    () => resolveApprovalOptions(approval, tr("批准执行", "Approve"), tr("驳回", "Reject")),
    [approval, tr],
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
  const hideSummaryInExplainBlock = Boolean(
    !meta.isConnectorExternalSend
    && summaryText
    && (meta.interceptionReason || meta.riskSignals.length > 0 || meta.aiExplanation?.status === "ready")
    && (meta.aiExplanation?.status === "ready" || (meta.instantSummary && summaryText.trim() === meta.instantSummary.trim())),
  );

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
      const outcome = await onResolve(approval.id, isReject ? "rejected" : "approved", opt.id, resolvedNote, extra);
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        return;
      }
      setNote("");
      setRememberPreference(false);
      setEditingDraft(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <StreamCard
      category="decision"
      tone="attention"
      size="fill"
      compact={compact}
      className="pp-decision-stream-card"
    >
      <div className="pp-decision-head">
        <div className="pp-decision-meta">
          <StreamCardPill tone="warn">{kindLabel}</StreamCardPill>
          {meta.questionKindLabel && approval.actionKind === "owner_escalation" && (
            <StreamCardPill tone="accent">{meta.questionKindLabel}</StreamCardPill>
          )}
          {meta.reversibilityLabel && !compact && (
            <StreamCardPill tone={meta.reversibility === "one_way" ? "warn" : "muted"}>
              {meta.reversibilityLabel}
            </StreamCardPill>
          )}
          {meta.engineLabel && !compact && (
            <StreamCardPill tone="neutral">{meta.engineLabel}</StreamCardPill>
          )}
          <span className="pp-mono">{agent ? agent.name : approval.agentId}</span>
          <span>·</span>
          <span className="pp-mono">{formatShortTime(approval.createdAt)}</span>
          {approval.rootTaskId && onOpenMatter && (
            <button
              type="button"
              className="pp-text-link pp-decision-open-matter"
              onClick={() => onOpenMatter(approval.rootTaskId!)}
            >
              {tr("查看任务 →", "View Task →")}
            </button>
          )}
        </div>
        <div className="pp-decision-title-wrap">
          <span className="pp-dot" data-state="warn" />
          <span className="pp-decision-title">{displayTitle}</span>
        </div>
      </div>

      {meta.recommendation && (
        <div className="pp-decision-recommendation" data-keyline-selectable="">
          <span className="pp-decision-rec-kicker">{tr("推荐建议", "Recommendation")}</span>
          <span className="pp-decision-rec-text">
            <ApprovalRichText text={meta.recommendation} onOpenLink={onOpenLink} />
          </span>
        </div>
      )}

      {meta.isConnectorExternalSend && !compact ? (
        <div className="pp-decision-draft-box">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
            <span style={{ fontSize: 11.5, color: "var(--muted)", fontWeight: 500 }}>{tr("即将发送的外部正文", "Outgoing message body")}</span>
            <button
              type="button"
              className="pp-text-link"
              disabled={busy}
              onClick={() => setEditingDraft((v) => !v)}
            >
              {editingDraft ? tr("完成编辑", "Done editing") : tr("编辑发送正文", "Edit message")}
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
            <p className="pp-decision-summary" data-keyline-selectable="">
              <ApprovalRichText text={draftText || summaryText || ""} onOpenLink={onOpenLink} />
            </p>
          )}
        </div>
      ) : (
        summaryText && !hideSummaryInExplainBlock && (
          <p className="pp-decision-summary" data-keyline-selectable="">
            <ApprovalRichText text={summaryText} onOpenLink={onOpenLink} />
          </p>
        )
      )}

      {approval.actionKind === "secret_input" && meta.secretInput && !compact ? (
        <SecretBlindInputForm
          approval={approval}
          secretMeta={meta.secretInput}
          onCancel={async () => { await onResolve(approval.id, "rejected", "cancel"); }}
          onOpenLink={onOpenLink}
        />
      ) : (
        <>
          <ApprovalDetailBlock approval={approval} meta={meta} compact={compact} onOpenLink={onOpenLink} />

          {!compact && approval.attempted && approval.attempted.length > 0 && (
            <details className="pp-decision-attempted" data-keyline-selectable="">
              <summary>
                {tr(
                  "负责人已尝试 {count} 次排查恢复",
                  approval.attempted.length === 1
                    ? "Lead tried {count} recovery attempt"
                    : "Lead tried {count} recovery attempts",
                  { count: approval.attempted.length },
                )}
              </summary>
              <ul>
                {approval.attempted.map((item, idx) => (
                  <li key={idx}><ApprovalRichText text={item} onOpenLink={onOpenLink} /></li>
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
                placeholder={tr("可选：补充说明或拒绝理由（会反馈给伙伴）…", "Optional: add a note or rejection reason (sent to the partner)…")}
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
                  <span>{tr("记住我的选择，以后同类情况默认按此处理", "Remember my choice and apply it by default to similar cases")}</span>
                </label>
              )}
            </>
          )}

          {choiceListOptions.length > 0 ? (
            <div className="pp-decision-choice-list" role="group" aria-label={tr("可选方案", "Available options")}>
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
                      <span className="pp-decision-choice-label">{busy ? tr("提交中…", "Submitting…") : opt.label}</span>
                      {isRec && <span className="pp-decision-rec-pill">{tr("推荐", "Recommended")}</span>}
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
                    {busy
                      ? tr("提交中…", "Submitting…")
                      : (opt.id === meta.recommendedOptionId
                        ? tr("推荐 · {label}", "Recommended · {label}", { label: opt.label })
                        : opt.label)}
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
        </>
      )}
    </StreamCard>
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

export const TasksView = memo(function TasksView({
  matters,
  projects = [],
  tools = [],
  playbooks = [],
  agents,
  channels = [],
  externalChannelLinks = [],
  inboxItems = [],
  schedules,
  watchers = [],
  githubWatchers = [],
  connectors = [],
  endpoints = [],
  approvals: _approvals,
  selectedMatterId = null,
  onSelectMatter,
  showAutomations = false,
  onShowAutomationsChange,
  showWiki = false,
  onShowWikiChange,
  showTools = false,
  onShowToolsChange,
  projectToolsLaunchRequest = null,
  activeCompanionToolId = null,
  onSelectProjectTool,
  onOpenProjectShortcuts,
  onOpenProjectToolsMove,
  wikiRevealRequest = null,
  onConsumeWikiRevealRequest,
  onOpenLink,
  onCreateTaskFromWiki,
  onCreateMicroTool,
  onGeneralizeMicroTool,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onMovePlaybookProject,
  onToolsChanged,
  onProjectsChanged,
  projectScopedBySidebar = false,
  revealListSeq = 0,
  renderMatterDetail,
  agentFilter = "all",
  onAgentFilterChange,
  projectFilter = "all",
  onProjectFilterChange,
  onCreateProject,
  onCreateProjectForMatter,
  onEditProject,
  onBootstrapProject,
  onToggleProjectArchived,
  onOpenMatterXray,
  onOpenChannel,
  onSetMatterDisposition,
  onRequestWaitMatter,
  onMoveMatterToProject,
  onRenameMatter,
  onDeleteMatter,
  draggingMatterId = null,
  onTaskRowPointerDown,
  consumeSuppressedTaskClick,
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
  onCreateGitHubWatcher,
  onEditGitHubWatcher,
  onToggleGitHubWatcher,
  onDeleteGitHubWatcher,
  onPollGitHubWatcherNow,
  activeChannelId,
  onAutomationApplied,
  onFineTuneAutomationDraft,
  emptyGuide,
}: {
  matters: MatterSummary[];
  projects?: TaskProject[];
  tools?: ToolRegistryRecord[];
  playbooks?: QuickAction[];
  agents: AgentProfile[];
  channels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  inboxItems?: InboxItem[];
  schedules: TaskSchedule[];
  watchers?: FolderWatcher[];
  githubWatchers?: GitHubWatcher[];
  connectors?: PartnerConnectorRecord[];
  endpoints?: PlatformEndpoint[];
  approvals: ApprovalRequest[];
  selectedMatterId?: string | null;
  onSelectMatter?: (rootTaskId: string) => void;
  showAutomations?: boolean;
  onShowAutomationsChange?: (show: boolean) => void;
  showWiki?: boolean;
  onShowWikiChange?: (show: boolean) => void;
  showTools?: boolean;
  onShowToolsChange?: (show: boolean) => void;
  projectToolsLaunchRequest?: ProjectToolsLaunchRequest | null;
  activeCompanionToolId?: string | null;
  onSelectProjectTool?: (projectId: string, toolId: string, mode: "companion" | "stage") => void;
  onOpenProjectShortcuts?: (projectId: string) => void;
  onOpenProjectToolsMove?: (projectId: string) => void;
  wikiRevealRequest?: ProjectWikiRevealRequest | null;
  onConsumeWikiRevealRequest?: () => void;
  onOpenLink?: (url: string) => void;
  onCreateTaskFromWiki?: (opts: { projectId: string; initialText: string }) => void;
  onCreateMicroTool?: (projectId: string) => void;
  onGeneralizeMicroTool?: (tool: ToolRegistryRecord, sourceProject: TaskProject) => void;
  onCreatePlaybook?: (projectId: string) => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onToolsChanged?: () => void;
  onProjectsChanged?: () => void;
  projectScopedBySidebar?: boolean;
  revealListSeq?: number;
  renderMatterDetail?: (
    matterId: string,
    ctx: {
      sidebarToggle: ReactNode;
      headerActions?: ReactNode;
      onToggleProjectWiki?: (project: TaskProject) => void;
      projectWikiActive?: boolean;
      fallbackMatter?: MatterSummary;
      onBack?: () => void;
    },
  ) => ReactNode;
  agentFilter?: string;
  onAgentFilterChange?: (agentId: string) => void;
  projectFilter?: string;
  onProjectFilterChange?: (projectId: string) => void;
  onCreateProject?: () => void;
  onCreateProjectForMatter?: (matterId: string) => void;
  onEditProject?: (project: TaskProject) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onToggleProjectArchived?: (project: TaskProject) => Promise<void> | void;
  onOpenMatterXray: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string; queueIds?: string[] }) => void;
  onOpenChannel?: (target: { channelId?: string; agentId?: string; approvalId?: string; documentId?: string }) => void;
  onSetMatterDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onRequestWaitMatter?: (matter: MatterSummary) => void;
  onMoveMatterToProject?: (matterId: string, projectId: string | null) => Promise<void> | void;
  onRenameMatter?: (matterId: string, title: string) => Promise<void> | void;
  onDeleteMatter?: (matter: MatterSummary) => void;
  draggingMatterId?: string | null;
  onTaskRowPointerDown?: (matter: DraggingTaskPayload, event: ReactPointerEvent<HTMLElement>) => void;
  consumeSuppressedTaskClick?: () => boolean;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onCreateTask: (assigneeId?: string, projectId?: string) => void;
  onCreateSchedule: (projectId?: string) => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (scheduleId: string, opts?: { skipNavigate?: boolean }) => Promise<BackgroundTask | void> | void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onCreateWatcher?: (projectId?: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onCreateGitHubWatcher?: (projectId?: string) => void;
  onEditGitHubWatcher?: (watcher: GitHubWatcher) => void;
  onToggleGitHubWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteGitHubWatcher?: (watcherId: string) => void;
  onPollGitHubWatcherNow?: (watcherId: string) => Promise<void> | void;
  activeChannelId?: string;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
  emptyGuide?: ReactNode;
}) {
  const { tr, locale } = useI18n();
  const [localShowAutomations, setLocalShowAutomations] = useState(showAutomations);
  const automationsActive = onShowAutomationsChange ? showAutomations : localShowAutomations;
  const setAutomationsActive = onShowAutomationsChange ?? setLocalShowAutomations;

  const [localShowWiki, setLocalShowWiki] = useState(showWiki);
  const wikiActive = onShowWikiChange ? showWiki : localShowWiki;
  const setWikiActive = onShowWikiChange ?? setLocalShowWiki;
  const [inPlaceWikiProjectId, setInPlaceWikiProjectId] = useState<string | null>(null);

  const [localShowTools, setLocalShowTools] = useState(showTools);
  const toolsActive = onShowToolsChange ? showTools : localShowTools;
  const setToolsActive = onShowToolsChange ?? setLocalShowTools;
  const [activeProjectToolsStageTab, setActiveProjectToolsStageTab] = useState<string | null>(null);
  const [projectCapMenuOpen, setProjectCapMenuOpen] = useState(false);
  const [selectedRailAutomationKey, setSelectedRailAutomationKey] = useState<string | null>(null);
  const [automationStageView, setAutomationStageView] = useState<AutomationStageViewMode>("tasks");
  const [automationDetailMatterId, setAutomationDetailMatterId] = useState<string | null>(null);
  const [fetchedAutomationScopeMatters, setFetchedAutomationScopeMatters] = useState<MatterSummary[]>([]);
  const [fetchedAutomationRuleMatters, setFetchedAutomationRuleMatters] = useState<MatterSummary[]>([]);
  const [loadingAutomationMatters, setLoadingAutomationMatters] = useState(false);
  const [automationFetchNonce, setAutomationFetchNonce] = useState(0);

  const [toolsMaxHeight, setToolsMaxHeight] = useState<number>(() => readTaskRailToolsMaxHeight());
  const [toolsSplitResizing, setToolsSplitResizing] = useState(false);
  const railSplitBodyRef = useRef<HTMLDivElement>(null);
  const toolsPaneRef = useRef<HTMLDivElement>(null);
  const toolsSplitDragRef = useRef<{
    startY: number;
    startHeight: number;
    currentHeight: number;
    containerHeight: number;
    moved: boolean;
    rafId: number;
  } | null>(null);

  const handleToolsSplitPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const containerHeight = Math.round(railSplitBodyRef.current?.getBoundingClientRect().height ?? 0);
    const renderedTop = Math.round(toolsPaneRef.current?.getBoundingClientRect().height ?? toolsMaxHeight);
    const startHeight = clampTaskRailToolsMaxHeight(renderedTop, containerHeight);
    toolsSplitDragRef.current = {
      startY: e.clientY,
      startHeight,
      currentHeight: startHeight,
      containerHeight,
      moved: false,
      rafId: 0,
    };
    setToolsSplitResizing(true);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  }, [toolsMaxHeight]);

  const handleToolsSplitPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = toolsSplitDragRef.current;
    if (!drag) return;
    if (Math.abs(e.clientY - drag.startY) >= 2) {
      drag.moved = true;
    }
    const next = computeBottomToolsPaneDragHeight(
      drag.startHeight,
      drag.startY,
      e.clientY,
      drag.containerHeight,
    );
    if (next === drag.currentHeight) return;
    drag.currentHeight = next;
    if (drag.rafId === 0) {
      drag.rafId = requestAnimationFrame(() => {
        if (!toolsSplitDragRef.current) return;
        toolsSplitDragRef.current.rafId = 0;
        railSplitBodyRef.current?.style.setProperty(
          "--pp-task-rail-tools-max-height",
          `${toolsSplitDragRef.current.currentHeight}px`,
        );
      });
    }
  }, []);

  const finishToolsSplitResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = toolsSplitDragRef.current;
    if (!drag) return;
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    const { currentHeight: finalHeight, moved } = drag;
    toolsSplitDragRef.current = null;
    if (moved) {
      railSplitBodyRef.current?.style.setProperty("--pp-task-rail-tools-max-height", `${finalHeight}px`);
      setToolsMaxHeight(finalHeight);
      writeTaskRailToolsMaxHeight(finalHeight);
    }
    setToolsSplitResizing(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const resetToolsMaxHeight = useCallback(() => {
    const containerHeight = Math.round(railSplitBodyRef.current?.getBoundingClientRect().height ?? 0);
    const next = clampTaskRailToolsMaxHeight(DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT, containerHeight);
    railSplitBodyRef.current?.style.setProperty("--pp-task-rail-tools-max-height", `${next}px`);
    setToolsMaxHeight(next);
    writeTaskRailToolsMaxHeight(next);
  }, []);

  useEffect(() => () => {
    if (toolsSplitDragRef.current) {
      if (toolsSplitDragRef.current.rafId !== 0) cancelAnimationFrame(toolsSplitDragRef.current.rafId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, []);

  const [selectedExternalItemId, setSelectedExternalItemId] = useState<string | null>(null);
  const [waitingOpenOverride, setWaitingOpenOverride] = useState<boolean | null>(null);
  const [closedOpenOverride, setClosedOpenOverride] = useState<boolean | null>(null);

  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [movePopover, setMovePopover] = useState<{ matterId: string; anchorEl: HTMLElement } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ matterId: string; x: number; y: number } | null>(null);
  const [confirmPopover, setConfirmPopover] = useState<{
    matterId: string;
    kind: TaskConfirmActionKind;
    anchorEl?: HTMLElement;
    anchorPoint?: { x: number; y: number };
  } | null>(null);
  const [renamingMatter, setRenamingMatter] = useState<{ matterId: string; value: string; original: string } | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCommitLockRef = useRef(false);
  const renameImeGuardRef = useRef(createImeCompositionGuard());
  const closeMovePopover = useCallback(() => setMovePopover(null), []);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const closeConfirmPopover = useCallback(() => setConfirmPopover(null), []);
  const toggleRailActionConfirm = useCallback(
    (matterId: string, kind: TaskConfirmActionKind, anchorEl: HTMLElement) => {
      setMovePopover(null);
      setContextMenu(null);
      setConfirmPopover((curr) => (
        curr?.matterId === matterId && curr.kind === kind && curr.anchorEl === anchorEl
          ? null
          : { matterId, kind, anchorEl }
      ));
    },
    [],
  );

  useEffect(() => {
    if (!renamingMatter?.matterId) return;
    const raf = requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [renamingMatter?.matterId]);

  const startRenameMatter = useCallback((matter: MatterSummary) => {
    if (!onRenameMatter) return;
    renameCommitLockRef.current = false;
    setRenamingMatter({
      matterId: matter.task.id,
      value: matter.task.title,
      original: matter.task.title,
    });
  }, [onRenameMatter]);

  const cancelRenameMatter = useCallback(() => {
    renameCommitLockRef.current = true;
    setRenamingMatter(null);
  }, []);

  const commitRenameMatter = useCallback(async (target: { matterId: string; value: string; original: string }) => {
    if (renameCommitLockRef.current) return;
    renameCommitLockRef.current = true;
    const trimmed = target.value.trim();
    setRenamingMatter(null);
    if (!onRenameMatter || !trimmed || trimmed === target.original) return;
    setBusyActionKey(`rename:${target.matterId}`);
    try {
      await Promise.resolve(onRenameMatter(target.matterId, trimmed));
    } finally {
      setBusyActionKey(null);
    }
  }, [onRenameMatter]);
  const [localAgentFilter, setLocalAgentFilter] = useState<string>("all");
  const [localProjectFilter, setLocalProjectFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [createAutoMenuOpen, setCreateAutoMenuOpen] = useState(false);

  const taskListRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.taskRailOpen",
    defaultWidth: 268,
  });
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq !== prevRevealSeqRef.current) {
      prevRevealSeqRef.current = revealListSeq;
      if (!isMobileWebViewport()) {
        taskListRail.setOpen(true);
      }
    }
  }, [revealListSeq, taskListRail]);

  const [tasksLayoutRef, tasksLayoutWidth] = useContainerWidth<HTMLDivElement>();

  const tasksPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: tasksLayoutWidth,
      centerMin: 400,
      left: {
        open: taskListRail.open,
        desired: taskListRail.width,
        min: 210,
        max: 380,
      },
    }),
    [tasksLayoutWidth, taskListRail.open, taskListRail.width],
  );

  const currentAgentFilter = onAgentFilterChange ? agentFilter : localAgentFilter;
  const setCurrentAgentFilter = onAgentFilterChange ?? setLocalAgentFilter;
  const currentProjectFilter = onProjectFilterChange ? projectFilter : localProjectFilter;
  const setCurrentProjectFilter = onProjectFilterChange ?? setLocalProjectFilter;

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

  const effectiveAgentFilter = currentAgentFilter !== "all" && activeAgents.some((a) => a.id === currentAgentFilter)
    ? currentAgentFilter
    : "all";
  const activeFilterAgent = effectiveAgentFilter !== "all" ? agentsById.get(effectiveAgentFilter) : undefined;

  const isOpenMatter = (m: MatterSummary) => resolveMatterInteractionState(m) !== "closed";
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const externalPendingInboxItems = useMemo(
    () => selectExternalPendingInboxItems(inboxItems, matters),
    [inboxItems, matters],
  );

  const projectScopedMatters = useMemo(() => {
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
  }, [matters, effectiveProjectFilter, projectsById, archivedProjectIds]);

  const projectScopedMatterIds = useMemo(
    () => new Set(projectScopedMatters.map((m) => m.task.id)),
    [projectScopedMatters],
  );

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

  const railPartition = useMemo(
    () => partitionTaskRailMatters(agentScopedMatters),
    [agentScopedMatters],
  );
  const waitingMatters = railPartition.waiting;
  const closedMatters = railPartition.closed;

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

  const filteredGitHubWatchers = useMemo(() => {
    return githubWatchers.filter((gw) => {
      if (effectiveProjectFilter === "unassigned") {
        if (gw.projectId && projectsById.has(gw.projectId)) return false;
      } else if (effectiveProjectFilter !== "all") {
        if (gw.projectId !== effectiveProjectFilter) return false;
      } else if (gw.projectId && archivedProjectIds.has(gw.projectId) && !gw.enabled) {
        return false;
      }
      if (effectiveAgentFilter !== "all" && gw.targetAgentId !== effectiveAgentFilter) return false;
      if (normalizedQuery) {
        const projName = gw.projectId ? (projectsById.get(gw.projectId)?.name ?? "") : "";
        return (
          gw.title.toLowerCase().includes(normalizedQuery)
          || gw.repo.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
        );
      }
      return true;
    });
  }, [githubWatchers, effectiveProjectFilter, effectiveAgentFilter, normalizedQuery, projectsById, archivedProjectIds]);

  const connectorsByBindingId = useMemo(
    () => new Map(connectors.map((c) => [c.binding.id, c])),
    [connectors],
  );
  const endpointsById = useMemo(
    () => new Map(endpoints.map((ep) => [ep.id, ep])),
    [endpoints],
  );

  const unifiedAutomationRules = useMemo(
    () => sortUnifiedAutomationRules(filteredSchedules, filteredWatchers, filteredGitHubWatchers),
    [filteredSchedules, filteredWatchers, filteredGitHubWatchers],
  );
  const focusedAutomationRule = useMemo(
    () => (selectedRailAutomationKey
      ? unifiedAutomationRules.find((r) => r.id === selectedRailAutomationKey) ?? null
      : null),
    [selectedRailAutomationKey, unifiedAutomationRules],
  );
  const focusedAutomationRuleTitle = useMemo(() => {
    if (!focusedAutomationRule) return null;
    if (focusedAutomationRule.kind === "signal_flow") return focusedAutomationRule.flow.title;
    if (focusedAutomationRule.kind === "schedule") return focusedAutomationRule.schedule.title;
    if (focusedAutomationRule.kind === "watcher") return focusedAutomationRule.watcher.title;
    return focusedAutomationRule.githubWatcher.title;
  }, [focusedAutomationRule]);

  const prevAutomationProjectFilterRef = useRef(effectiveProjectFilter);
  useEffect(() => {
    if (prevAutomationProjectFilterRef.current === effectiveProjectFilter) return;
    prevAutomationProjectFilterRef.current = effectiveProjectFilter;
    setSelectedRailAutomationKey(null);
    setAutomationDetailMatterId(null);
    setAutomationStageView("tasks");
  }, [effectiveProjectFilter]);

  useEffect(() => {
    if (!automationsActive && automationDetailMatterId !== null) {
      setAutomationDetailMatterId(null);
    }
  }, [automationsActive, automationDetailMatterId]);

  useEffect(() => {
    if (selectedRailAutomationKey && !focusedAutomationRule) {
      setSelectedRailAutomationKey(null);
      setAutomationDetailMatterId(null);
    }
  }, [selectedRailAutomationKey, focusedAutomationRule]);

  useEffect(() => {
    if (!automationsActive || !selectedProject) return;
    let cancelled = false;
    const parsedRule = parseAutomationRuleKey(selectedRailAutomationKey);
    const projectArg = effectiveProjectFilter === "unassigned"
      ? "__unassigned__"
      : (effectiveProjectFilter !== "all" ? effectiveProjectFilter : undefined);

    setLoadingAutomationMatters(true);
    const scopeReq = invoke<MatterSummary[]>("agent_workspace_rpc", {
      method: "automation_tasks_list",
      args: {
        ...(projectArg ? { projectId: projectArg } : {}),
        limit: 100,
      },
    }).catch(() => [] as MatterSummary[]);

    const ruleReq = parsedRule
      ? invoke<MatterSummary[]>("agent_workspace_rpc", {
          method: "automation_tasks_list",
          args: {
            ...(projectArg ? { projectId: projectArg } : {}),
            ruleKind: parsedRule.kind,
            ruleId: parsedRule.ruleId,
            limit: 80,
          },
        }).catch(() => [] as MatterSummary[])
      : Promise.resolve([] as MatterSummary[]);

    void Promise.all([scopeReq, ruleReq]).then(([scopeItems, ruleItems]) => {
      if (cancelled) return;
      setFetchedAutomationScopeMatters(Array.isArray(scopeItems) ? scopeItems : []);
      setFetchedAutomationRuleMatters(Array.isArray(ruleItems) ? ruleItems : []);
      setLoadingAutomationMatters(false);
    });

    return () => {
      cancelled = true;
    };
  }, [automationsActive, effectiveProjectFilter, selectedRailAutomationKey, automationFetchNonce, matters.length]);

  const validProjectIdSet = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const agentNamesById = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const projectNamesById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const automationRuleTitlesByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of schedules) map.set(formatAutomationRuleKey("schedule", s.id), s.title);
    for (const w of watchers) map.set(formatAutomationRuleKey("watcher", w.id), w.title);
    for (const gw of githubWatchers) map.set(formatAutomationRuleKey("github_watcher", gw.id), gw.title);
    return map;
  }, [schedules, watchers, githubWatchers]);

  const mergedAutomationMatters = useMemo(
    () => mergeAutomationTriggeredMatters(
      matters,
      [...fetchedAutomationScopeMatters, ...fetchedAutomationRuleMatters],
    ),
    [matters, fetchedAutomationScopeMatters, fetchedAutomationRuleMatters],
  );
  const allScopedAutomationMatters = useMemo(
    () => filterAutomationTriggeredMatters({
      matters: mergedAutomationMatters,
      selectedRuleKey: null,
      projectFilter: effectiveProjectFilter,
      validProjectIds: validProjectIdSet,
      agentFilter: effectiveAgentFilter,
      searchQuery,
      ruleTitlesByKey: automationRuleTitlesByKey,
      agentNamesById,
      projectNamesById,
    }),
    [
      mergedAutomationMatters,
      effectiveProjectFilter,
      validProjectIdSet,
      effectiveAgentFilter,
      searchQuery,
      automationRuleTitlesByKey,
      agentNamesById,
      projectNamesById,
    ],
  );
  const triggeredAutomationMatters = useMemo(
    () => filterAutomationTriggeredMatters({
      matters: allScopedAutomationMatters,
      selectedRuleKey: focusedAutomationRule?.id ?? null,
    }),
    [allScopedAutomationMatters, focusedAutomationRule],
  );
  const automationMattersById = useMemo(() => {
    const map = new Map<string, MatterSummary>(mattersById);
    for (const m of mergedAutomationMatters) {
      if (!map.has(m.task.id)) map.set(m.task.id, m);
    }
    return map;
  }, [mattersById, mergedAutomationMatters]);

  const openAutomationMatterDetail = useCallback((matterId: string) => {
    if (renderMatterDetail && onSelectMatter) {
      setAutomationDetailMatterId(matterId);
      onSelectMatter(matterId);
    } else {
      onOpenMatterXray(matterId);
    }
  }, [renderMatterDetail, onSelectMatter, onOpenMatterXray]);

  const runScheduleInAutomation = useCallback(async (
    scheduleId: string,
    opts?: { focusRule?: boolean },
  ) => {
    if (!onRunScheduleNow) return;
    const created = await Promise.resolve(onRunScheduleNow(scheduleId, { skipNavigate: true }));
    setAutomationFetchNonce((n) => n + 1);
    if (opts?.focusRule) {
      if (wikiActive) setWikiActive(false);
      setInPlaceWikiProjectId(null);
      if (toolsActive) setToolsActive(false);
      setSelectedRailAutomationKey(formatAutomationRuleKey("schedule", scheduleId));
      setAutomationStageView("tasks");
      setAutomationsActive(true);
    }
    if (created && typeof created === "object" && "id" in created && created.id) {
      openAutomationMatterDetail(created.id);
    }
  }, [onRunScheduleNow, wikiActive, setWikiActive, toolsActive, setToolsActive, setAutomationsActive, openAutomationMatterDetail]);

  const scanWatcherInAutomation = useCallback(async (watcherId: string) => {
    if (!onScanWatcherNow) return;
    await Promise.resolve(onScanWatcherNow(watcherId));
    setAutomationFetchNonce((n) => n + 1);
  }, [onScanWatcherNow]);

  const pollGitHubWatcherInAutomation = useCallback(async (watcherId: string) => {
    if (!onPollGitHubWatcherNow) return;
    await Promise.resolve(onPollGitHubWatcherNow(watcherId));
    setAutomationFetchNonce((n) => n + 1);
  }, [onPollGitHubWatcherNow]);

  const projectToolboxSelection = useMemo(
    () => (selectedProject ? selectToolsForProjectToolbox(tools, selectedProject.id).allTools : []),
    [selectedProject, tools],
  );
  const projectEnabledTools = useMemo(
    () => projectToolboxSelection.filter((t) => t.enabled),
    [projectToolboxSelection],
  );
  const projectDisabledTools = useMemo(
    () => projectToolboxSelection.filter((t) => !t.enabled),
    [projectToolboxSelection],
  );
  const projectPlaybooks = useMemo(
    () => (selectedProject ? filterPlaybooksForProject(playbooks, selectedProject.id) : []),
    [selectedProject, playbooks],
  );
  const projectRailAutomations = useMemo(() => {
    if (!selectedProject) return [];
    const items: Array<{
      key: string;
      id: string;
      kind: "schedule" | "watcher" | "github_watcher";
      title: string;
      enabled: boolean;
      runLabel: string;
      onRunNow?: () => Promise<void> | void;
    }> = [
      ...filteredSchedules.map((s) => ({
        key: formatAutomationRuleKey("schedule", s.id),
        id: s.id,
        kind: "schedule" as const,
        title: s.title.trim() || s.text.trim() || tr("定时任务", "Scheduled Task"),
        enabled: s.enabled,
        runLabel: tr("立即运行", "Run Now"),
        ...(onRunScheduleNow ? { onRunNow: () => runScheduleInAutomation(s.id, { focusRule: true }) } : {}),
      })),
      ...filteredWatchers.map((w) => ({
        key: formatAutomationRuleKey("watcher", w.id),
        id: w.id,
        kind: "watcher" as const,
        title: w.title.trim() || shortFolderTail(w.folderPath) || tr("文件夹监听", "Folder Watcher"),
        enabled: w.enabled,
        runLabel: tr("立即扫描", "Scan Now"),
        ...(onScanWatcherNow ? { onRunNow: () => scanWatcherInAutomation(w.id) } : {}),
      })),
      ...filteredGitHubWatchers.map((gw) => ({
        key: formatAutomationRuleKey("github_watcher", gw.id),
        id: gw.id,
        kind: "github_watcher" as const,
        title: gw.title.trim() || gw.repo.trim() || tr("GitHub 监听", "GitHub Watcher"),
        enabled: gw.enabled,
        runLabel: tr("立即检查", "Check Now"),
        ...(onPollGitHubWatcherNow ? { onRunNow: () => pollGitHubWatcherInAutomation(gw.id) } : {}),
      })),
    ];
    items.sort((a, b) => (a.enabled === b.enabled ? 0 : a.enabled ? -1 : 1));
    return items;
  }, [
    selectedProject,
    filteredSchedules,
    filteredWatchers,
    filteredGitHubWatchers,
    onRunScheduleNow,
    onScanWatcherNow,
    onPollGitHubWatcherNow,
    runScheduleInAutomation,
    scanWatcherInAutomation,
    pollGitHubWatcherInAutomation,
    tr,
  ]);
  const openTasksCount = scopedExternalPending.length + railPartition.activeOrdered.length;
  const totalVisibleTasks = openTasksCount + waitingMatters.length + closedMatters.length;

  const firstMatterId = railPartition.activeOrdered[0]?.task.id
    ?? waitingMatters[0]?.task.id
    ?? closedMatters[0]?.task.id
    ?? null;

  const selectedExternalItem = useMemo(
    () => (selectedExternalItemId ? scopedExternalPending.find((item) => item.id === selectedExternalItemId) ?? null : null),
    [scopedExternalPending, selectedExternalItemId],
  );

  useEffect(() => {
    if (!wikiActive) setInPlaceWikiProjectId(null);
  }, [wikiActive]);

  useEffect(() => {
    setInPlaceWikiProjectId(null);
  }, [effectiveProjectFilter]);

  useEffect(() => {
    if (wikiRevealRequest?.projectId) {
      setInPlaceWikiProjectId(wikiRevealRequest.projectId);
    }
  }, [wikiRevealRequest?.nonce, wikiRevealRequest?.projectId]);

  const underlyingMatter = useMemo(() => {
    if (automationsActive && selectedProject && automationDetailMatterId) {
      return automationMattersById.get(automationDetailMatterId);
    }
    if (selectedMatterId && projectScopedMatterIds.has(selectedMatterId)) {
      return mattersById.get(selectedMatterId);
    }
    if (!selectedExternalItem && scopedExternalPending.length === 0 && firstMatterId) {
      return mattersById.get(firstMatterId);
    }
    return undefined;
  }, [
    automationsActive,
    selectedProject,
    automationDetailMatterId,
    automationMattersById,
    selectedMatterId,
    projectScopedMatterIds,
    mattersById,
    selectedExternalItem,
    scopedExternalPending.length,
    firstMatterId,
  ]);

  const wikiStageProject = useMemo(
    () => resolveStageContextProject({
      subjectKind: underlyingMatter ? "matter" : "empty",
      matterProjectId: underlyingMatter?.task.projectId,
      matterLoaded: Boolean(underlyingMatter),
      scopedProjectId: selectedProject?.id,
      wikiOverrideProjectId: inPlaceWikiProjectId,
      projectsById,
    }),
    [underlyingMatter, selectedProject?.id, inPlaceWikiProjectId, projectsById],
  );

  const activeStage:
    | { kind: "wiki"; project: TaskProject }
    | { kind: "tools"; project: TaskProject }
    | { kind: "automations" }
    | { kind: "external"; item: InboxItem }
    | { kind: "matter"; matterId: string }
    | { kind: "empty" } = useMemo(() => {
    if (wikiActive && wikiStageProject) return { kind: "wiki", project: wikiStageProject };
    if (toolsActive && selectedProject) return { kind: "tools", project: selectedProject };
    if (automationsActive && selectedProject) return { kind: "automations" };
    if (selectedExternalItem) return { kind: "external", item: selectedExternalItem };
    if (selectedMatterId && projectScopedMatterIds.has(selectedMatterId)) {
      return { kind: "matter", matterId: selectedMatterId };
    }
    if (scopedExternalPending.length > 0) {
      return { kind: "external", item: scopedExternalPending[0]! };
    }
    if (firstMatterId) {
      return { kind: "matter", matterId: firstMatterId };
    }
    return { kind: "empty" };
  }, [wikiActive, wikiStageProject, toolsActive, selectedProject, automationsActive, selectedExternalItem, selectedMatterId, projectScopedMatterIds, scopedExternalPending, firstMatterId]);

  const toggleProjectWiki = useCallback((targetProject: TaskProject) => {
    if (wikiActive && wikiStageProject?.id === targetProject.id) {
      setWikiActive(false);
      setInPlaceWikiProjectId(null);
      return;
    }
    setInPlaceWikiProjectId(targetProject.id);
    setWikiActive(true);
  }, [wikiActive, wikiStageProject?.id, setWikiActive]);

  const effectiveMatterId = activeStage.kind === "matter" ? activeStage.matterId : null;

  const prevSelectedMatterIdRef = useRef<string | null>(selectedMatterId);
  useEffect(() => {
    const prev = prevSelectedMatterIdRef.current;
    prevSelectedMatterIdRef.current = selectedMatterId;
    if (automationDetailMatterId && prev === automationDetailMatterId && selectedMatterId === null) {
      setAutomationDetailMatterId(null);
      setAutomationFetchNonce((n) => n + 1);
      return;
    }
    if (!selectedMatterId || selectedMatterId === prev) return;
    if (selectedExternalItemId !== null) {
      setSelectedExternalItemId(null);
    }
    if (
      searchQuery
      && projectScopedMatterIds.has(selectedMatterId)
      && !agentScopedMatters.some((m) => m.task.id === selectedMatterId)
    ) {
      setSearchQuery("");
    }
  }, [selectedMatterId, automationDetailMatterId, selectedExternalItemId, searchQuery, projectScopedMatterIds, agentScopedMatters]);

  useEffect(() => {
    if (effectiveMatterId && effectiveMatterId !== selectedMatterId && onSelectMatter) {
      onSelectMatter(effectiveMatterId);
    }
  }, [effectiveMatterId, selectedMatterId, onSelectMatter]);

  const prevEffectiveMatterIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!effectiveMatterId || effectiveMatterId === prevEffectiveMatterIdRef.current) {
      prevEffectiveMatterIdRef.current = effectiveMatterId;
      return;
    }
    prevEffectiveMatterIdRef.current = effectiveMatterId;
    const m = mattersById.get(effectiveMatterId);
    if (m && resolveMatterInteractionState(m) === "closed") {
      setClosedOpenOverride(true);
    }
  }, [effectiveMatterId, mattersById]);

  const handleSelectMatterItem = (matterId: string) => {
    setSelectedExternalItemId(null);
    setAutomationDetailMatterId(null);
    setInPlaceWikiProjectId(null);
    if (automationsActive) setAutomationsActive(false);
    if (wikiActive) setWikiActive(false);
    if (toolsActive) setToolsActive(false);
    if (onSelectMatter) onSelectMatter(matterId);
    else onOpenMatterXray(matterId);
  };

  const handleSelectExternalItem = (itemId: string) => {
    setAutomationDetailMatterId(null);
    setInPlaceWikiProjectId(null);
    if (automationsActive) setAutomationsActive(false);
    if (wikiActive) setWikiActive(false);
    if (toolsActive) setToolsActive(false);
    setSelectedExternalItemId(itemId);
  };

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

  const runQuickMoveProject = async (matterId: string, targetProjectId: string | null) => {
    if (!onMoveMatterToProject || busyActionKey) return;
    const key = `${matterId}:project:${targetProjectId ?? "unassigned"}`;
    setBusyActionKey(key);
    try {
      await onMoveMatterToProject(matterId, targetProjectId);
    } finally {
      setBusyActionKey((curr) => (curr === key ? null : curr));
    }
  };

  const canCreateProjectFromPicker = Boolean(onCreateProjectForMatter || onCreateProject);

  const renderSidebarMatterItem = (matter: MatterSummary) => {
    const owner = agentsById.get(matter.ownerAgentId);
    const matterProject = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const state = resolveMatterInteractionState(matter);
    const needsAttentionBold = state === "awaiting_approval" || isMatterUnseen(matter);
    const isSelected = activeStage.kind === "matter" && activeStage.matterId === matter.task.id;
    const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
    const canMoveProject = Boolean(
      onMoveMatterToProject && (activeProjects.length > 0 || matter.task.projectId || canCreateProjectFromPicker),
    );
    const isMovePopoverOpen = movePopover?.matterId === matter.task.id;
    const isContextMenuOpen = contextMenu?.matterId === matter.task.id;
    const isConfirmPopoverOpen = confirmPopover?.matterId === matter.task.id;
    const isMenuOpen = isMovePopoverOpen || isContextMenuOpen || isConfirmPopoverOpen;
    const isDraggingRow = draggingMatterId === matter.task.id;

    const sidebarStatus = resolveMatterSidebarStatus(matter, phaseMeta.label);
    const statusTag = sidebarStatus.railTag;

    const subtitleText = (() => {
      if (state === "waiting") {
        return formatWaitingSummary(matter.waitingMeta, mattersById);
      }
      const wakeAsync = (matter.activeAsyncCommands ?? []).filter((c) => c.wakeOnComplete);
      const wakeWatches = (matter.activeWakeupWatches ?? []).filter((w) => w.status === "active");
      const hasRunningSubtask = Boolean(matter.subtasksPreview?.some((s) => s.status === "running" || s.status === "queued"));
      if (state === "in_progress" && wakeAsync.length > 0 && matter.task.status !== "running" && !hasRunningSubtask) {
        return wakeAsync.length === 1
          ? tr("后台执行：{label}（完成后自动续跑）", "Running in background: {label} (auto-resumes when done)", { label: wakeAsync[0]!.label })
          : tr("后台执行 {count} 项命令（完成后自动续跑）", "Running {count} background commands (auto-resumes when done)", { count: wakeAsync.length });
      }
      if (state === "in_progress" && wakeWatches.length > 0 && matter.task.status !== "running" && !hasRunningSubtask) {
        return wakeWatches.length === 1
          ? tr("等待唤醒：{label}（命中后自动续跑）", "Waiting to wake: {label} (auto-resumes on match)", { label: wakeWatches[0]!.label })
          : tr("等待唤醒 {count} 项监听（命中后自动续跑）", "Waiting on {count} watches (auto-resumes on match)", { count: wakeWatches.length });
      }
      const bits: string[] = [];
      if (owner?.name) bits.push(owner.name);
      if (effectiveProjectFilter === "all" && matterProject) bits.push(matterProject.name);
      if (state === "closed" && matter.artifactCount > 0) {
        bits.push(
          tr(
            "{count} 产物",
            matter.artifactCount === 1 ? "{count} artifact" : "{count} artifacts",
            { count: matter.artifactCount },
          ),
        );
      }
      return bits.join(" · ") || getMatterCurrentStateLine(matter);
    })();

    const isRenamingRow = renamingMatter?.matterId === matter.task.id;

    return (
      <div
        key={matter.task.id}
        className="pp-task-rail-item"
        role="button"
        tabIndex={0}
        aria-selected={isSelected}
        data-selected={isSelected || undefined}
        data-unseen={needsAttentionBold || undefined}
        data-waiting={state === "waiting" || undefined}
        data-closed={state === "closed" || undefined}
        data-menu-open={isMenuOpen || undefined}
        data-renaming={isRenamingRow || undefined}
        data-dragging-task={isDraggingRow || undefined}
        onPointerDown={(e) => {
          if (isRenamingRow) return;
          if (onTaskRowPointerDown && activeProjects.length > 0) {
            onTaskRowPointerDown(
              { id: matter.task.id, title: matter.task.title, projectId: matter.task.projectId ?? null },
              e,
            );
          }
        }}
        onClick={() => {
          if (isRenamingRow) return;
          if (consumeSuppressedTaskClick?.()) return;
          handleSelectMatterItem(matter.task.id);
        }}
        onContextMenu={(e) => {
          if (isRenamingRow) return;
          if (!canMoveProject && !onSetMatterDisposition && !onRequestWaitMatter && !onRenameMatter && !onDeleteMatter) return;
          e.preventDefault();
          setMovePopover(null);
          setConfirmPopover(null);
          setContextMenu({ matterId: matter.task.id, x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || isRenamingRow) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelectMatterItem(matter.task.id);
          }
        }}
      >
        <span className="pp-task-rail-glyph" aria-hidden="true">
          <MatterStatusGlyph kind={resolveMatterStatusIconKind(matter)} />
        </span>

        <div className="pp-task-rail-copy">
          <div className="pp-task-rail-top">
            {isRenamingRow && renamingMatter ? (
              <input
                ref={renameInputRef}
                type="text"
                className="pp-task-rail-rename-input"
                aria-label={tr("重命名任务", "Rename task")}
                data-no-task-drag="true"
                maxLength={240}
                value={renamingMatter.value}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => {
                  const value = e.target.value;
                  setRenamingMatter((curr) => (curr && curr.matterId === matter.task.id ? { ...curr, value } : curr));
                }}
                onCompositionStart={() => renameImeGuardRef.current.onCompositionStart()}
                onCompositionEnd={(e) => renameImeGuardRef.current.onCompositionEnd(e)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (renameImeGuardRef.current.shouldIgnoreKeyDown(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitRenameMatter(renamingMatter);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelRenameMatter();
                  }
                }}
                onBlur={() => {
                  renameImeGuardRef.current.onBlur();
                  void commitRenameMatter(renamingMatter);
                }}
              />
            ) : (
              <span className="pp-task-rail-title">{matter.task.title}</span>
            )}
            {!isRenamingRow && (
              <span className="pp-task-rail-time">
                {formatShortTime(matter.lastDeliveredAt ?? matter.task.updatedAt)}
              </span>
            )}
          </div>
          <div className="pp-task-rail-sub">
            {statusTag && (
              <span className="pp-task-rail-tag" data-tone={statusTag.tone}>{statusTag.label}</span>
            )}
            <span className="pp-task-rail-meta-text">{subtitleText}</span>
          </div>
        </div>

        <div
          className="pp-task-rail-hover-actions"
          data-no-task-drag="true"
          onClick={(e) => e.stopPropagation()}
        >
          {canMoveProject && (
            <Tooltip
              content={matterProject
                ? tr("移动到项目（当前：{name}）", "Move to project (current: {name})", { name: matterProject.name })
                : tr("移动到项目", "Move to project")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-task-rail-icon-btn"
                  data-open={isMovePopoverOpen || undefined}
                  aria-label={tr("将「{title}」移动到项目", "Move \"{title}\" to project", { title: matter.task.title })}
                  aria-haspopup="menu"
                  aria-expanded={isMovePopoverOpen}
                  disabled={Boolean(busyActionKey)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setContextMenu(null);
                    setConfirmPopover(null);
                    const anchorEl = e.currentTarget;
                    setMovePopover((curr) => (
                      curr?.matterId === matter.task.id ? null : { matterId: matter.task.id, anchorEl }
                    ));
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.2 4.4c0-.66.54-1.2 1.2-1.2h2.7l1.35 1.4h5.15c.66 0 1.2.54 1.2 1.2v5.8c0 .66-.54 1.2-1.2 1.2H3.4c-.66 0-1.2-.54-1.2-1.2V4.4Z" />
                    <path d="M6.3 8.7h3.8m0 0-1.35-1.35M10.1 8.7l-1.35 1.35" />
                  </svg>
                </button>
              )}
            />
          )}
          {canShelveMatter(state) && onSetMatterDisposition && (
            <Tooltip content={tr("搁置任务", "Shelve task")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-task-rail-icon-btn"
                data-tone="warn"
                data-open={(isConfirmPopoverOpen && confirmPopover?.kind === "shelve") || undefined}
                aria-label={tr("搁置任务 {title}", "Shelve task {title}", { title: matter.task.title })}
                aria-haspopup="dialog"
                aria-expanded={isConfirmPopoverOpen && confirmPopover?.kind === "shelve"}
                disabled={Boolean(busyActionKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRailActionConfirm(matter.task.id, "shelve", e.currentTarget);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.7" />
                  <path d="M8 5v3.1l2.1 1.2" />
                </svg>
              </button>
            )} />
          )}
          {state === "waiting" && onSetMatterDisposition && (
            <Tooltip content={tr("恢复处理", "Resume task")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-task-rail-icon-btn"
                data-tone="busy"
                data-open={(isConfirmPopoverOpen && confirmPopover?.kind === "resume") || undefined}
                aria-label={tr("恢复处理 {title}", "Resume task {title}", { title: matter.task.title })}
                aria-haspopup="dialog"
                aria-expanded={isConfirmPopoverOpen && confirmPopover?.kind === "resume"}
                disabled={Boolean(busyActionKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRailActionConfirm(matter.task.id, "resume", e.currentTarget);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5.5 3.6 12.2 8l-6.7 4.4V3.6Z" />
                </svg>
              </button>
            )} />
          )}
          {canMarkMatterComplete(state) && onSetMatterDisposition && (
            <Tooltip content={tr("标记完成", "Mark complete")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-task-rail-icon-btn"
                data-tone="ready"
                data-open={(isConfirmPopoverOpen && confirmPopover?.kind === "complete") || undefined}
                aria-label={tr("标记完成 {title}", "Mark complete {title}", { title: matter.task.title })}
                aria-haspopup="dialog"
                aria-expanded={isConfirmPopoverOpen && confirmPopover?.kind === "complete"}
                disabled={Boolean(busyActionKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRailActionConfirm(matter.task.id, "complete", e.currentTarget);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m3.5 8.5 3 3 6-6.5" />
                </svg>
              </button>
            )} />
          )}
          {state === "closed" && onSetMatterDisposition && (
            <Tooltip content={tr("重新打开", "Reopen")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-task-rail-icon-btn"
                data-open={(isConfirmPopoverOpen && confirmPopover?.kind === "reopen") || undefined}
                aria-label={tr("重新打开 {title}", "Reopen {title}", { title: matter.task.title })}
                aria-haspopup="dialog"
                aria-expanded={isConfirmPopoverOpen && confirmPopover?.kind === "reopen"}
                disabled={Boolean(busyActionKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRailActionConfirm(matter.task.id, "reopen", e.currentTarget);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3.2 7.5A4.8 4.8 0 1 1 4.6 11" />
                  <path d="M3.2 4.1v3.4h3.4" />
                </svg>
              </button>
            )} />
          )}
          {onDeleteMatter && (
            <Tooltip content={tr("删除任务", "Delete task")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-task-rail-icon-btn"
                data-destructive="true"
                aria-label={tr("删除任务 {title}", "Delete task {title}", { title: matter.task.title })}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteMatter(matter);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                </svg>
              </button>
            )} />
          )}
        </div>
      </div>
    );
  };

  const sidebarToggle = (
    <DeskListSidebarToggle
      open={taskListRail.open}
      onToggle={taskListRail.toggle}
      label={tr("任务列表", "Task list")}
    />
  );

  const projectWikiHeaderButton = selectedProject ? (
    <ProjectWikiHeaderButton
      project={selectedProject}
      active={activeStage.kind === "wiki" && activeStage.project.id === selectedProject.id}
      onToggle={() => toggleProjectWiki(selectedProject)}
    />
  ) : null;

  const waitingGroupExpanded = waitingOpenOverride ?? (openTasksCount === 0 || Boolean(normalizedQuery));
  const closedGroupExpanded = closedOpenOverride ?? ((openTasksCount === 0 && waitingMatters.length === 0) || Boolean(normalizedQuery));
  const hideProjectFilterChrome = Boolean(projectScopedBySidebar && selectedProject);
  const activeFilterChips = useMemo(
    () => buildTaskRailFilterChips({
      projectFilter: effectiveProjectFilter,
      agentFilter: effectiveAgentFilter,
      selectedProject,
      activeFilterAgent,
      hideProjectChip: hideProjectFilterChrome,
    }),
    [activeFilterAgent, effectiveAgentFilter, effectiveProjectFilter, hideProjectFilterChrome, selectedProject, locale],
  );

  return (
    <div className="pp-view-shell">
      {activeStage.kind === "wiki" && (
        <DeskHeader
          leading={sidebarToggle}
          title={tr("{name} · 资料库", "{name} · Wiki", { name: activeStage.project.name })}
          badge={(
            <span className="pp-phase-pill">
              <span className="pp-project-dot-xs" style={{ background: activeStage.project.color }} aria-hidden="true" />
              <span>AGENTS.md & Wiki</span>
            </span>
          )}
          actions={(
            <ProjectWikiHeaderButton
              project={activeStage.project}
              active
              onToggle={() => toggleProjectWiki(activeStage.project)}
            />
          )}
        />
      )}

      {activeStage.kind === "automations" && !automationDetailMatterId && (
        <DeskHeader
          leading={sidebarToggle}
          title={
            automationStageView === "config"
              ? (selectedProject
                ? tr("{name} · 自动化配置", "{name} · Automation Rules", { name: selectedProject.name })
                : tr("自动化配置", "Automation Rules"))
              : focusedAutomationRuleTitle
                ? focusedAutomationRuleTitle
                : (selectedProject
                  ? tr("{name} · 自动化", "{name} · Automations", { name: selectedProject.name })
                  : tr("自动化", "Automations"))
          }
          badge={
            automationStageView === "tasks" && focusedAutomationRuleTitle && selectedProject ? (
              <span className="pp-phase-pill">
                <span className="pp-project-dot-xs" style={{ background: selectedProject.color }} aria-hidden="true" />
                <span>{selectedProject.name}</span>
              </span>
            ) : undefined
          }
          actions={(
            <div className="pp-header-action-group">
              <SegmentedCapsule aria-label={tr("自动化视图模式", "Automation view mode")}>
                <Button
                  variant="capsule"
                  aria-pressed={automationStageView === "tasks"}
                  onClick={() => setAutomationStageView("tasks")}
                >
                  {tr("运行任务", "Task Runs")}
                </Button>
                <Button
                  variant="capsule"
                  aria-pressed={automationStageView === "config"}
                  onClick={() => setAutomationStageView("config")}
                >
                  {tr("规则配置", "Rules")}
                </Button>
              </SegmentedCapsule>
              {(onCreateWatcher || onCreateGitHubWatcher) ? (
                <Menu
                  open={createAutoMenuOpen}
                  onOpenChange={setCreateAutoMenuOpen}
                  label={tr("新建自动化规则", "New automation rule")}
                  placement="down"
                  align="end"
                  contentClassName="pp-auto-create-menu"
                  groups={[
                    {
                      actions: [
                        {
                          title: tr("定时执行", "Scheduled Run"),
                          onSelect: () => onCreateSchedule(activeProjectIdForCreate),
                        },
                        ...(onCreateWatcher ? [{
                          title: tr("文件夹有新文件时", "When a new file arrives in a folder"),
                          onSelect: () => onCreateWatcher(activeProjectIdForCreate),
                        }] : []),
                        ...(onCreateGitHubWatcher ? [{
                          title: tr("GitHub 仓库有新 Issue / PR 时", "When a GitHub repo gets a new Issue / PR"),
                          onSelect: () => onCreateGitHubWatcher(activeProjectIdForCreate),
                        }] : []),
                      ],
                    },
                  ]}
                  renderAnchor={(props) => (
                    <Button {...props} variant="glass">{tr("+ 新建", "+ New")}</Button>
                  )}
                />
              ) : (
                <Button variant="glass" onClick={() => onCreateSchedule(activeProjectIdForCreate)}>{tr("+ 新建", "+ New")}</Button>
              )}
              {projectWikiHeaderButton}
            </div>
          )}
        />
      )}

      {activeStage.kind === "external" && (
        <DeskHeader
          leading={sidebarToggle}
          title={activeStage.item.title}
          badge={(
            <span className="pp-phase-pill" data-tone="warn">
              <span className="pp-dot" data-state="warn" />
              <span>{activeStage.item.kind === "decision" ? tr("待拍板", "Needs Decision") : tr("待审方案", "Plan Review")}</span>
            </span>
          )}
          actions={projectWikiHeaderButton ?? undefined}
        />
      )}

      {activeStage.kind === "empty" && (
        <DeskHeader
          leading={sidebarToggle}
          title={selectedProject ? selectedProject.name : tr("任务", "Tasks")}
          actions={projectWikiHeaderButton ?? undefined}
        />
      )}

      <div ref={tasksLayoutRef} className="pp-tasks-split-layout">
        <DeskListSidebar
          open={taskListRail.open}
          width={tasksPaneLayout.leftWidth}
          minWidth={210}
          maxWidth={tasksPaneLayout.maxLeft}
          resizing={taskListRail.resizing}
          onResizeWidth={taskListRail.setWidth}
          onResetWidth={taskListRail.resetWidth}
          onResizingChange={taskListRail.setResizing}
          onRequestClose={() => taskListRail.setOpen(false)}
          ariaLabel={tr("任务分组列表", "Grouped task list")}
          bodyLayout="split"
          header={(
            <div className="pp-task-rail-header">
              <div className="pp-task-rail-search-row">
                <label className="pp-chat-search">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                    <circle cx="7.2" cy="7.2" r="4.6" />
                    <path d="m10.7 10.7 2.8 2.8" />
                  </svg>
                  <input
                    type="text"
                    value={searchQuery}
                    aria-label={tr("搜索任务", "Search tasks")}
                    placeholder={tr("搜索任务…", "Search tasks…")}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <Tooltip content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-chat-search-clear"
                        aria-label={tr("清空搜索", "Clear search")}
                        onClick={() => setSearchQuery("")}
                      >
                        ×
                      </button>
                    )} />
                  )}
                </label>

                <TaskRailFilterPopover
                  projectFilter={effectiveProjectFilter}
                  agentFilter={effectiveAgentFilter}
                  activeProjects={activeProjects}
                  archivedProjects={archivedProjects}
                  activeAgents={activeAgents}
                  hideProjectSection={hideProjectFilterChrome}
                  onProjectFilterChange={setCurrentProjectFilter}
                  onAgentFilterChange={setCurrentAgentFilter}
                  onCreateProject={onCreateProject}
                  onEditProject={onEditProject}
                />

                <Tooltip
                  content={selectedProject
                    ? tr("在「{name}」新建任务", "New task in \"{name}\"", { name: selectedProject.name })
                    : tr("新建任务", "New task")}
                  placement="down"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
                      aria-label={selectedProject
                        ? tr("在「{name}」新建任务", "New task in \"{name}\"", { name: selectedProject.name })
                        : tr("新建任务", "New task")}
                      onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}
                    >
                      <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                        <path d="M8 3.2v9.6M3.2 8h9.6" />
                      </svg>
                    </button>
                  )}
                />
              </div>

              {activeFilterChips.length > 0 && (
                <div className="pp-task-rail-active-filters" aria-label={tr("当前生效的筛选条件", "Active filters")}>
                  {activeFilterChips.map((chip) => (
                    <span key={chip.id} className="pp-task-rail-filter-chip" title={chip.title}>
                      {chip.color && (
                        <span
                          className="pp-project-dot-xs"
                          style={{ background: chip.color }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="pp-task-rail-filter-chip-label">{chip.label}</span>
                      <button
                        type="button"
                        className="pp-task-rail-filter-chip-clear"
                        aria-label={tr("移除筛选 {label}", "Remove filter {label}", { label: chip.label })}
                        onClick={() => {
                          if (chip.id === "project") {
                            setCurrentProjectFilter("all");
                          } else {
                            setCurrentAgentFilter("all");
                          }
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {selectedProject?.archived && onToggleProjectArchived && (
                <div className="pp-task-rail-proj-note">
                  <span className="pp-project-dot-xs" style={{ background: selectedProject.color }} aria-hidden="true" />
                  <span className="pp-task-rail-proj-note-text">{tr("已归档项目", "Archived project")}</span>
                  <button
                    type="button"
                    className="pp-text-link"
                    onClick={() => { void onToggleProjectArchived(selectedProject); }}
                  >
                    {tr("恢复", "Restore")}
                  </button>
                </div>
              )}
            </div>
          )}
        >
          <div
            ref={railSplitBodyRef}
            className="pp-task-rail-split-body"
            data-resizing={toolsSplitResizing || undefined}
            style={{ "--pp-task-rail-tools-max-height": `${toolsMaxHeight}px` } as CSSProperties}
          >
            <div
              className="pp-task-rail-tasks-pane"
              role="region"
              aria-label={selectedProject ? tr("{name} 任务", "{name} tasks", { name: selectedProject.name }) : tr("任务", "Tasks")}
            >
              {totalVisibleTasks === 0 ? (
                <div className="pp-task-rail-empty">
                  {normalizedQuery || effectiveAgentFilter !== "all" || (!hideProjectFilterChrome && effectiveProjectFilter !== "all") ? (
                    <>
                      <span>{tr("没有匹配的任务", "No matching tasks")}</span>
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          setSearchQuery("");
                          setCurrentAgentFilter("all");
                          if (!hideProjectFilterChrome) setCurrentProjectFilter("all");
                        }}
                      >
                        {tr("清空筛选", "Clear filters")}
                      </button>
                    </>
                  ) : (
                    <>
                      <span>{tr("还没有任务", "No tasks yet")}</span>
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}
                      >
                        {tr("+ 新建任务", "+ New Task")}
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <div className="pp-task-rail-groups">
                  {openTasksCount > 0 && (
                    <div className="pp-task-rail-group-list">
                      {scopedExternalPending.map((item) => {
                        const isSelected = activeStage.kind === "external" && activeStage.item.id === item.id;
                        const source = resolveInboxItemSource(item, {
                          channelsById,
                          externalChannelLinksById,
                          mattersById,
                          agentsById,
                        });
                        return (
                          <div
                            key={item.id}
                            className="pp-task-rail-item"
                            role="button"
                            tabIndex={0}
                            aria-selected={isSelected}
                            data-selected={isSelected || undefined}
                            data-unseen="true"
                            onClick={() => handleSelectExternalItem(item.id)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSelectExternalItem(item.id);
                              }
                            }}
                          >
                            <span className="pp-task-rail-glyph" aria-hidden="true">
                              <MatterStatusGlyph kind="decision" />
                            </span>
                            <div className="pp-task-rail-copy">
                              <div className="pp-task-rail-top">
                                <span className="pp-task-rail-title">{item.title}</span>
                                <span className="pp-task-rail-time">{formatShortTime(item.updatedAt)}</span>
                              </div>
                              <div className="pp-task-rail-sub">
                                <span className="pp-task-rail-tag" data-tone="warn">
                                  {item.kind === "decision" ? tr("待拍板", "Needs Decision") : tr("待审方案", "Plan Review")}
                                </span>
                                <span className="pp-task-rail-meta-text">{source.fullLabel}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {railPartition.activeOrdered.map(renderSidebarMatterItem)}
                    </div>
                  )}

                  {waitingMatters.length > 0 && (
                    <div
                      className="pp-rail-group pp-task-rail-group pp-task-rail-waiting-group"
                      data-has-open={openTasksCount > 0 || undefined}
                      data-separated={openTasksCount > 0 || undefined}
                    >
                      <DeskRailSectionHeader
                        title={tr("已搁置", "Shelved")}
                        count={waitingMatters.length}
                        collapsible
                        expanded={waitingGroupExpanded}
                        className="pp-task-rail-closed-toggle pp-task-rail-waiting-toggle"
                        titleClassName="pp-task-rail-group-title"
                        onToggle={() => setWaitingOpenOverride(!waitingGroupExpanded)}
                      />
                      {waitingGroupExpanded && (
                        <div className="pp-task-rail-group-list">
                          {waitingMatters.map(renderSidebarMatterItem)}
                        </div>
                      )}
                    </div>
                  )}

                  {closedMatters.length > 0 && (
                    <div
                      className="pp-rail-group pp-task-rail-group pp-task-rail-closed-group"
                      data-has-open={(openTasksCount > 0 || waitingMatters.length > 0) || undefined}
                      data-separated={(openTasksCount > 0 && waitingMatters.length === 0) || undefined}
                    >
                      <DeskRailSectionHeader
                        title={tr("已完成", "Completed")}
                        count={closedMatters.length}
                        collapsible
                        expanded={closedGroupExpanded}
                        className="pp-task-rail-closed-toggle"
                        titleClassName="pp-task-rail-group-title"
                        onToggle={() => setClosedOpenOverride(!closedGroupExpanded)}
                      />
                      {closedGroupExpanded && (
                        <div className="pp-task-rail-group-list">
                          {closedMatters.map(renderSidebarMatterItem)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {selectedProject && (() => {
              const hasCapabilityRows = projectEnabledTools.length > 0
                || projectPlaybooks.length > 0
                || projectRailAutomations.length > 0;
              const totalCapabilityCount = projectEnabledTools.length
                + projectPlaybooks.length
                + projectRailAutomations.length;

              const openProjectAutomations = (
                focusKey?: string,
                mode: AutomationStageViewMode = "tasks",
              ) => {
                setInPlaceWikiProjectId(null);
                if (wikiActive) setWikiActive(false);
                if (toolsActive) setToolsActive(false);
                setSelectedRailAutomationKey(focusKey ?? null);
                setAutomationStageView(mode);
                setAutomationDetailMatterId(null);
                setAutomationsActive(true);
              };

              const openFullToolboxStage = (toolId?: string) => {
                setInPlaceWikiProjectId(null);
                if (wikiActive) setWikiActive(false);
                if (automationsActive) setAutomationsActive(false);
                if (toolId && onSelectProjectTool) {
                  onSelectProjectTool(selectedProject.id, toolId, "stage");
                } else {
                  setToolsActive(true);
                }
              };

              const addMenuGroups = [
                {
                  label: tr("工具与指令", "Tools & Quick Actions"),
                  actions: [
                    ...(onCreateMicroTool ? [{
                      title: tr("让伙伴制作小工具", "Ask a Partner to Build a Micro-Tool"),
                      onSelect: () => onCreateMicroTool(selectedProject.id),
                    }] : []),
                    ...(onCreatePlaybook ? [{
                      title: tr("新建项目快捷指令", "New Project Quick Action"),
                      onSelect: () => onCreatePlaybook(selectedProject.id),
                    }] : []),
                    {
                      title: tr("从日常工具移入或导入…", "Move or Import from Daily Tools…"),
                      onSelect: () => {
                        if (onOpenProjectToolsMove) {
                          onOpenProjectToolsMove(selectedProject.id);
                        } else {
                          openFullToolboxStage();
                        }
                      },
                    },
                    ...(projectDisabledTools.length > 0 ? [{
                      title: tr("查看已停用工具（{count}）", "View disabled tools ({count})", { count: projectDisabledTools.length }),
                      onSelect: () => openFullToolboxStage(projectDisabledTools[0]?.id),
                    }] : []),
                  ],
                },
                {
                  label: tr("自动化规则", "Automation Rules"),
                  actions: [
                    {
                      title: tr("定时执行", "Scheduled Run"),
                      onSelect: () => onCreateSchedule(selectedProject.id),
                    },
                    ...(onCreateWatcher ? [{
                      title: tr("文件夹有新文件时", "When a new file arrives in a folder"),
                      onSelect: () => onCreateWatcher(selectedProject.id),
                    }] : []),
                    ...(onCreateGitHubWatcher ? [{
                      title: tr("GitHub 仓库有新 Issue / PR 时", "When a GitHub repo gets a new Issue / PR"),
                      onSelect: () => onCreateGitHubWatcher(selectedProject.id),
                    }] : []),
                    ...(projectRailAutomations.length > 0 ? [{
                      title: tr("管理全部规则（{count}）", "Manage all rules ({count})", { count: projectRailAutomations.length }),
                      onSelect: () => openProjectAutomations(undefined, "config"),
                    }] : []),
                  ],
                },
              ];

              return (
                <>
                  {hasCapabilityRows ? (
                    <div
                      className="pp-task-rail-split-handle"
                      role="separator"
                      aria-orientation="horizontal"
                      aria-label={tr("拖拽调节任务和工具与自动化分区高度", "Drag to resize tasks and tools & automations panes")}
                      title={tr("拖拽调节分区高度，双击恢复默认", "Drag to resize panes; double-click to reset")}
                      data-dragging={toolsSplitResizing || undefined}
                      onPointerDown={handleToolsSplitPointerDown}
                      onPointerMove={handleToolsSplitPointerMove}
                      onPointerUp={finishToolsSplitResize}
                      onPointerCancel={finishToolsSplitResize}
                      onDoubleClick={resetToolsMaxHeight}
                    />
                  ) : (
                    <div className="pp-task-rail-static-divider" aria-hidden="true" />
                  )}

                  <div
                    ref={toolsPaneRef}
                    className="pp-task-rail-tools-pane"
                    data-has-items={hasCapabilityRows || undefined}
                    role="region"
                    aria-label={tr("{name} 工具与自动化", "{name} Tools & Automations", { name: selectedProject.name })}
                  >
                    <div className="pp-task-rail-tools-head">
                      <span className="pp-task-rail-tools-label">
                        <span className="pp-task-rail-group-title">{tr("工具与自动化", "Tools & Automations")}</span>
                        {totalCapabilityCount > 0 && (
                          <span className="pp-rail-section-count">{totalCapabilityCount}</span>
                        )}
                      </span>

                      <Menu
                        open={projectCapMenuOpen}
                        onOpenChange={setProjectCapMenuOpen}
                        label={tr("为「{name}」添加工具或自动化", "Add tools or automations to \"{name}\"", { name: selectedProject.name })}
                        placement="up"
                        align="end"
                        contentClassName="pp-auto-create-menu"
                        groups={addMenuGroups}
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-task-rail-tools-add-btn"
                            data-open={projectCapMenuOpen || undefined}
                            title={tr("添加工具、快捷指令或自动化", "Add tool, quick action, or automation")}
                            aria-label={tr("为「{name}」添加工具或自动化", "Add tools or automations to \"{name}\"", { name: selectedProject.name })}
                          >
                            <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                              <path d="M8 3.2v9.6M3.2 8h9.6" />
                            </svg>
                          </button>
                        )}
                      />
                    </div>

                    {hasCapabilityRows && (
                      <div className="pp-task-rail-tools-scroll">
                        <div className="pp-rail-list pp-task-rail-tools-list">
                          {projectEnabledTools.map((tool) => {
                            const isCompanionOpen = activeStage.kind === "matter" && activeCompanionToolId === tool.id;
                            const isStageActive = activeStage.kind === "tools"
                              && activeProjectToolsStageTab === tool.id;
                            const isActive = isCompanionOpen || isStageActive;
                            return (
                              <DeskRailItem
                                key={tool.id}
                                compact
                                className="pp-task-rail-tool-row"
                                actionsClassName="pp-task-rail-tool-actions"
                                active={isActive}
                                ariaPressed={activeStage.kind === "matter" ? isCompanionOpen : undefined}
                                ariaCurrent={isStageActive ? "page" : undefined}
                                title={activeStage.kind === "matter"
                                  ? (isCompanionOpen
                                    ? tr("收起「{title}」侧栏", "Collapse \"{title}\" side panel", { title: tool.title })
                                    : tr("在当前会话右侧并排打开「{title}」", "Open \"{title}\" alongside the current thread", { title: tool.title }))
                                  : tr("打开「{title}」", "Open \"{title}\"", { title: tool.title })}
                                icon={(
                                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
                                  </svg>
                                )}
                                label={tool.title}
                                trailing={isCompanionOpen ? (
                                  <span
                                    className="pp-task-rail-tool-live-dot"
                                    style={{ background: selectedProject.color }}
                                    aria-hidden="true"
                                  />
                                ) : undefined}
                                onClick={() => {
                                  if (onSelectProjectTool) {
                                    onSelectProjectTool(
                                      selectedProject.id,
                                      tool.id,
                                      activeStage.kind === "matter" ? "companion" : "stage",
                                    );
                                  } else {
                                    openFullToolboxStage();
                                  }
                                }}
                                hoverActions={!isStageActive ? (
                                  <Tooltip content={tr("打开完整页与工具设置", "Open full page & tool settings")} placement="up" delay="slow" renderAnchor={(props) => (
                                    <button
                                      {...props}
                                      type="button"
                                      className="pp-rail-action-btn"
                                      aria-label={tr("配置 {title}", "Configure {title}", { title: tool.title })}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        openFullToolboxStage(tool.id);
                                      }}
                                    >
                                      <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                        <circle cx="3.5" cy="8" r="1.2" />
                                        <circle cx="8" cy="8" r="1.2" />
                                        <circle cx="12.5" cy="8" r="1.2" />
                                      </svg>
                                    </button>
                                  )} />
                                ) : undefined}
                              />
                            );
                          })}

                          {projectPlaybooks.length > 0 && (() => {
                            const shortcutsRowActive = activeStage.kind === "tools" && activeProjectToolsStageTab === "shortcuts";
                            return (
                              <DeskRailItem
                                compact
                                className="pp-task-rail-tool-row"
                                active={shortcutsRowActive}
                                ariaCurrent={shortcutsRowActive ? "page" : undefined}
                                title={tr(
                                  "查看「{name}」的 {count} 条项目快捷指令",
                                  projectPlaybooks.length === 1
                                    ? "View {count} project quick action in \"{name}\""
                                    : "View {count} project quick actions in \"{name}\"",
                                  { name: selectedProject.name, count: projectPlaybooks.length },
                                )}
                                icon={<span className="pp-task-rail-tool-slash">/</span>}
                                label={tr("快捷指令", "Quick Actions")}
                                trailing={(
                                  <span className="pp-rail-section-count">{projectPlaybooks.length}</span>
                                )}
                                onClick={() => {
                                  if (onOpenProjectShortcuts) {
                                    onOpenProjectShortcuts(selectedProject.id);
                                  } else {
                                    openFullToolboxStage();
                                  }
                                }}
                              />
                            );
                          })()}

                          {projectRailAutomations.map((rule) => {
                            const isAutoActive = activeStage.kind === "automations"
                              && automationStageView === "tasks"
                              && selectedRailAutomationKey === rule.key;
                            return (
                              <DeskRailItem
                                key={rule.key}
                                compact
                                className="pp-task-rail-tool-row"
                                actionsClassName="pp-task-rail-tool-actions"
                                active={isAutoActive}
                                muted={!rule.enabled}
                                ariaCurrent={isAutoActive ? "page" : undefined}
                                title={tr(
                                  "{title}（{status} · 点击查看拉起的任务）",
                                  "{title} ({status} · Click to view triggered tasks)",
                                  {
                                    title: rule.title,
                                    status: rule.enabled ? tr("运行中", "Active") : tr("已暂停", "Paused"),
                                  },
                                )}
                                icon={rule.kind === "schedule" ? (
                                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12.6 8A4.6 4.6 0 1 1 11.2 4.7L12.8 6.2" />
                                    <path d="M12.8 3.2v3h-3" />
                                  </svg>
                                ) : rule.kind === "watcher" ? (
                                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M2.2 4.6A1.3 1.3 0 0 1 3.5 3.3h2.6l1.3 1.3h5.1a1.3 1.3 0 0 1 1.3 1.3v5.5a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.6Z" />
                                  </svg>
                                ) : (
                                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="5" cy="4" r="1.6" />
                                    <circle cx="5" cy="12" r="1.6" />
                                    <circle cx="11.5" cy="6.2" r="1.6" />
                                    <path d="M5 5.6v4.8M11.5 7.8c0 2-1.8 2.8-4.9 2.8" />
                                  </svg>
                                )}
                                label={rule.title}
                                trailing={(
                                  <span
                                    className="pp-task-rail-auto-dot"
                                    data-enabled={rule.enabled || undefined}
                                    aria-hidden="true"
                                  />
                                )}
                                onClick={() => openProjectAutomations(rule.key, "tasks")}
                                hoverActions={rule.enabled && rule.onRunNow ? (
                                  <Tooltip content={rule.runLabel} placement="up" delay="slow" renderAnchor={(props) => (
                                    <button
                                      {...props}
                                      type="button"
                                      className="pp-rail-action-btn"
                                      aria-label={`${rule.runLabel} ${rule.title}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void rule.onRunNow?.();
                                      }}
                                    >
                                      <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                        <path d="M4.6 3.1a.6.6 0 0 1 .9-.5l7.4 4.9a.6.6 0 0 1 0 1l-7.4 4.9a.6.6 0 0 1-.9-.5V3.1Z" />
                                      </svg>
                                    </button>
                                  )} />
                                ) : undefined}
                              />
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        </DeskListSidebar>

      <section
        className="pp-tasks-md-stage"
        aria-label={activeStage.kind === "wiki"
          ? tr("项目资料库", "Project Wiki")
          : activeStage.kind === "tools"
            ? tr("项目工具箱", "Project Toolbox")
            : tr("任务详情区", "Task details")}
      >
        {activeStage.kind === "wiki" ? (
          <ProjectWikiView
            project={activeStage.project}
            revealRequest={wikiRevealRequest}
            onConsumeRevealRequest={onConsumeWikiRevealRequest}
            onOpenLink={onOpenLink ?? (() => {})}
            onBootstrapProject={onBootstrapProject}
            onCreateTaskFromDoc={onCreateTaskFromWiki}
            onProjectsChanged={onProjectsChanged}
          />
        ) : activeStage.kind === "tools" ? (
          <ProjectToolsView
            key={activeStage.project.id}
            project={activeStage.project}
            projects={projects}
            tools={tools}
            playbooks={playbooks}
            agents={agents}
            sidebarToggle={sidebarToggle}
            headerExtraActions={projectWikiHeaderButton}
            launchRequest={projectToolsLaunchRequest}
            onEditProject={onEditProject}
            onCreateMicroTool={(pid) => onCreateMicroTool?.(pid)}
            onGeneralizeMicroTool={onGeneralizeMicroTool}
            onCreatePlaybook={onCreatePlaybook}
            onRunPlaybook={onRunPlaybook}
            onEditPlaybook={onEditPlaybook}
            onDeletePlaybook={onDeletePlaybook}
            onPlaybookToSchedule={onPlaybookToSchedule}
            onMovePlaybookProject={onMovePlaybookProject}
            onToolsChanged={onToolsChanged}
            onOpenLink={onOpenLink}
            onActiveTabChange={setActiveProjectToolsStageTab}
          />
        ) : activeStage.kind === "matter" && renderMatterDetail ? (
          renderMatterDetail(activeStage.matterId, {
            sidebarToggle,
            onToggleProjectWiki: toggleProjectWiki,
            projectWikiActive: false,
          })
        ) : activeStage.kind === "external" ? (() => {
          const item = activeStage.item;
          const itemAgent = item.agentId ? agentsById.get(item.agentId) : undefined;
          const source = resolveInboxItemSource(item, {
            channelsById,
            externalChannelLinksById,
            mattersById,
            agentsById,
          });
          return (
            <div className="pp-scroll">
              <div className="pp-scroll-centered pp-wb-external-stage">
                <div className="pp-wb-approval-origin-bar">
                  <span>{tr("来源：{source}", "Source: {source}", { source: source.fullLabel })}</span>
                  {source.target && source.target.type !== "task" && onOpenChannel && (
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
                  )}
                </div>
                {item.kind === "decision" && item.approval ? (
                  <DecisionCard
                    approval={item.approval}
                    agent={itemAgent}
                    contextTitle={source.kind === "task" ? source.name : undefined}
                    onResolve={onResolveApproval}
                    onOpenMatter={item.approval.rootTaskId ? ((rootId) => handleSelectMatterItem(rootId)) : undefined}
                    onOpenLink={onOpenLink}
                  />
                ) : (
                  <div className="pp-wb-plan-card">
                    <div className="pp-wb-plan-copy">
                      <div className="pp-wb-plan-title">{item.document?.title ?? item.title}</div>
                      <div className="pp-wb-plan-sub">
                        {itemAgent ? `${itemAgent.name} · ` : ""}{item.summary}
                      </div>
                    </div>
                    {source.target && (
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
                        {tr("审阅方案 →", "Review Plan →")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })() : activeStage.kind === "automations" ? (
          automationDetailMatterId && renderMatterDetail ? (() => {
            const backLabel = focusedAutomationRuleTitle
              ?? (selectedProject
                ? tr("{name} · 自动化", "{name} · Automations", { name: selectedProject.name })
                : tr("自动化", "Automations"));
            const detailIndex = triggeredAutomationMatters.findIndex((m) => m.task.id === automationDetailMatterId);
            const prevMatter = detailIndex > 0 ? triggeredAutomationMatters[detailIndex - 1] : undefined;
            const nextMatter = detailIndex >= 0 && detailIndex < triggeredAutomationMatters.length - 1
              ? triggeredAutomationMatters[detailIndex + 1]
              : undefined;
            const automationDetailLeading = (
              <div className="pp-auto-detail-leading">
                {sidebarToggle}
                <Tooltip content={tr("返回「{label}」任务列表 (Esc)", "Back to \"{label}\" tasks (Esc)", { label: backLabel })} placement="down" delay="slow" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-auto-back-btn"
                    onClick={() => setAutomationDetailMatterId(null)}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9.8 3.6 5.4 8l4.4 4.4" />
                    </svg>
                    <span className="pp-auto-back-label">{backLabel}</span>
                  </button>
                )} />
                {detailIndex >= 0 && triggeredAutomationMatters.length > 1 && (
                  <div className="pp-queue-stepper" aria-label={tr("自动化运行记录切换", "Switch automation runs")}>
                    <button
                      type="button"
                      className="pp-queue-stepper-btn"
                      disabled={!prevMatter}
                      title={tr("较新一次运行", "Newer run")}
                      aria-label={tr("较新一次运行", "Newer run")}
                      onClick={() => { if (prevMatter) openAutomationMatterDetail(prevMatter.task.id); }}
                    >
                      ↑
                    </button>
                    <span className="pp-queue-stepper-count pp-mono">
                      {detailIndex + 1}/{triggeredAutomationMatters.length}
                    </span>
                    <button
                      type="button"
                      className="pp-queue-stepper-btn"
                      disabled={!nextMatter}
                      title={tr("较早一次运行", "Older run")}
                      aria-label={tr("较早一次运行", "Older run")}
                      onClick={() => { if (nextMatter) openAutomationMatterDetail(nextMatter.task.id); }}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </div>
            );
            return renderMatterDetail(automationDetailMatterId, {
              sidebarToggle: automationDetailLeading,
              onToggleProjectWiki: toggleProjectWiki,
              projectWikiActive: false,
              fallbackMatter: automationMattersById.get(automationDetailMatterId),
              onBack: () => setAutomationDetailMatterId(null),
            });
          })() : (
            <AutomationCenterView
              viewMode={automationStageView}
              onViewModeChange={(mode) => {
                setAutomationStageView(mode);
                setAutomationDetailMatterId(null);
              }}
              selectedRuleKey={focusedAutomationRule?.id ?? null}
              onSelectRuleKey={(ruleKey) => {
                setSelectedRailAutomationKey(ruleKey);
                setAutomationDetailMatterId(null);
              }}
              triggeredMatters={triggeredAutomationMatters}
              allScopedAutomationMatters={allScopedAutomationMatters}
              loadingTriggeredMatters={loadingAutomationMatters}
              schedules={filteredSchedules}
              watchers={filteredWatchers}
              githubWatchers={filteredGitHubWatchers}
              agentsById={agentsById}
              projectsById={projectsById}
              mattersById={automationMattersById}
              connectorsByBindingId={connectorsByBindingId}
              endpointsById={endpointsById}
              selectedProject={selectedProject}
              effectiveProjectFilter={effectiveProjectFilter}
              activeProjectIdForCreate={activeProjectIdForCreate}
              activeChannelId={activeChannelId}
              activeFilterAgent={activeFilterAgent}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery("")}
              onClearAgentFilter={() => setCurrentAgentFilter("all")}
              onToggleSchedule={onToggleSchedule}
              onDeleteSchedule={onDeleteSchedule}
              onEditSchedule={onEditSchedule}
              onRunScheduleNow={onRunScheduleNow ? (scheduleId) => runScheduleInAutomation(scheduleId) : undefined}
              onToggleWatcher={onToggleWatcher}
              onDeleteWatcher={onDeleteWatcher}
              onEditWatcher={onEditWatcher}
              onScanWatcherNow={onScanWatcherNow ? (watcherId) => scanWatcherInAutomation(watcherId) : undefined}
              onToggleGitHubWatcher={onToggleGitHubWatcher}
              onDeleteGitHubWatcher={onDeleteGitHubWatcher}
              onEditGitHubWatcher={onEditGitHubWatcher}
              onPollGitHubWatcherNow={onPollGitHubWatcherNow ? (watcherId) => pollGitHubWatcherInAutomation(watcherId) : undefined}
              onOpenAutomationMatter={openAutomationMatterDetail}
              onAutomationApplied={onAutomationApplied}
              onFineTuneAutomationDraft={onFineTuneAutomationDraft}
            />
          )
        ) : (
          <div className="pp-wb-empty-state">
            <div className="pp-wb-empty-title">
              {normalizedQuery
                ? tr("没有找到包含「{query}」的任务", "No tasks matching \"{query}\"", { query: searchQuery.trim() })
                : tr("还没有任务", "No tasks yet")}
            </div>
            <p className="pp-wb-empty-desc">
              {normalizedQuery
                ? tr("换个关键词试试，或清空筛选条件。", "Try another keyword or clear the filters.")
                : tr("新建后台任务或和伙伴沟通后，所有任务的进展与交付都会汇聚在这里。", "Create a background task or chat with a partner — all progress and deliverables will appear here.")}
            </p>
            <div className="pp-wb-empty-actions">
              {normalizedQuery ? (
                <Button variant="glass" size="small" onClick={() => setSearchQuery("")}>{tr("清空搜索", "Clear Search")}</Button>
              ) : (
                <>
                  <Button variant="glass" size="small" onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}>
                    {tr("+ 新建任务", "+ New Task")}
                  </Button>
                  {selectedProject && onBootstrapProject && activeAgents.length > 0 && (
                    <Button
                      variant="glass"
                      size="small"
                      onClick={() => { void onBootstrapProject(selectedProject); }}
                    >
                      {tr("AI 自动初始化项目", "Auto-Initialize Project with AI")}
                    </Button>
                  )}
                  {selectedProject && (
                    <Button
                      variant="glass"
                      size="small"
                      onClick={() => {
                        if (automationsActive) setAutomationsActive(false);
                        if (toolsActive) setToolsActive(false);
                        setWikiActive(true);
                      }}
                    >
                      {tr("编辑 AGENTS.md / 资料库", "Edit AGENTS.md / Wiki")}
                    </Button>
                  )}
                </>
              )}
            </div>
            {!normalizedQuery && !selectedProject && emptyGuide && (
              <div style={{ marginTop: 22, width: "100%", display: "flex", justifyContent: "center" }}>
                {emptyGuide}
              </div>
            )}
          </div>
        )}
      </section>
      </div>

      {(() => {
        const moveMatter = movePopover ? mattersById.get(movePopover.matterId) : undefined;
        if (!movePopover || !moveMatter || !onMoveMatterToProject) return null;
        return (
          <TaskProjectPickerPopover
            open
            anchorEl={movePopover.anchorEl}
            align="end"
            ariaLabel={tr("将「{title}」移动到项目", "Move \"{title}\" to project", { title: moveMatter.task.title })}
            sectionTitle={tr("移动到项目", "Move to project")}
            currentProjectId={moveMatter.task.projectId ?? null}
            projects={projects}
            busy={Boolean(busyActionKey)}
            onSelectProject={(projectId) => {
              void runQuickMoveProject(moveMatter.task.id, projectId);
            }}
            onCreateProject={
              onCreateProjectForMatter
                ? () => onCreateProjectForMatter(moveMatter.task.id)
                : onCreateProject
            }
            onClose={closeMovePopover}
          />
        );
      })()}

      {(() => {
        const ctxMatter = contextMenu ? mattersById.get(contextMenu.matterId) : undefined;
        if (!contextMenu || !ctxMatter) return null;
        const ctxState = resolveMatterInteractionState(ctxMatter);
        const showMoveSection = Boolean(
          onMoveMatterToProject && (activeProjects.length > 0 || ctxMatter.task.projectId || canCreateProjectFromPicker),
        );
        const canCloseCtx = canMarkMatterComplete(ctxState);
        const canShelveCtx = canShelveMatter(ctxState);
        const leadingActions = (
          <>
            {onRenameMatter && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  closeContextMenu();
                  startRenameMatter(ctxMatter);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L6.2 12l-3.1.9.9-3.1 7.3-7.3Z" />
                </svg>
                <span className="pp-task-filter-label">{tr("重命名", "Rename")}</span>
              </button>
            )}
            {canShelveCtx && onSetMatterDisposition && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  const pt = { x: contextMenu.x, y: contextMenu.y };
                  closeContextMenu();
                  setConfirmPopover({ matterId: ctxMatter.task.id, kind: "shelve", anchorPoint: pt });
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.7" />
                  <path d="M8 5v3.1l2.1 1.2" />
                </svg>
                <span className="pp-task-filter-label">{tr("搁置任务", "Shelve task")}</span>
              </button>
            )}
            {canShelveCtx && onRequestWaitMatter && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  closeContextMenu();
                  onRequestWaitMatter(ctxMatter);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3.2 4.8h9.6M3.2 8h6.2M3.2 11.2h4.2" />
                  <circle cx="11.6" cy="10.8" r="2.2" />
                </svg>
                <span className="pp-task-filter-label">{tr("设置搁置条件…", "Set shelve condition…")}</span>
              </button>
            )}
            {ctxState === "waiting" && onSetMatterDisposition && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  const pt = { x: contextMenu.x, y: contextMenu.y };
                  closeContextMenu();
                  setConfirmPopover({ matterId: ctxMatter.task.id, kind: "resume", anchorPoint: pt });
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5.5 3.6 12.2 8l-6.7 4.4V3.6Z" />
                </svg>
                <span className="pp-task-filter-label">{tr("恢复处理", "Resume task")}</span>
              </button>
            )}
            {ctxState === "waiting" && onRequestWaitMatter && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  closeContextMenu();
                  onRequestWaitMatter(ctxMatter);
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.7" />
                  <path d="M8 5v3.1l2.1 1.2" />
                </svg>
                <span className="pp-task-filter-label">{tr("修改搁置条件", "Edit shelve condition")}</span>
              </button>
            )}
            {canCloseCtx && onSetMatterDisposition && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  const pt = { x: contextMenu.x, y: contextMenu.y };
                  closeContextMenu();
                  setConfirmPopover({ matterId: ctxMatter.task.id, kind: "complete", anchorPoint: pt });
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m3.5 8.5 3 3 6-6.5" />
                </svg>
                <span className="pp-task-filter-label">{tr("标记完成", "Mark complete")}</span>
              </button>
            )}
            {ctxState === "closed" && onSetMatterDisposition && (
              <button
                type="button"
                className="pp-task-filter-item"
                role="menuitem"
                disabled={Boolean(busyActionKey)}
                onClick={() => {
                  const pt = { x: contextMenu.x, y: contextMenu.y };
                  closeContextMenu();
                  setConfirmPopover({ matterId: ctxMatter.task.id, kind: "reopen", anchorPoint: pt });
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3.2 7.5A4.8 4.8 0 1 1 4.6 11" />
                  <path d="M3.2 4.1v3.4h3.4" />
                </svg>
                <span className="pp-task-filter-label">{tr("重新打开", "Reopen")}</span>
              </button>
            )}
          </>
        );
        const hasLeading = Boolean(
          onRenameMatter
          || (onRequestWaitMatter && (canShelveCtx || ctxState === "waiting"))
          || (onSetMatterDisposition && (canCloseCtx || ctxState === "waiting" || ctxState === "closed")),
        );
        const trailingActions = onDeleteMatter ? (
          <button
            type="button"
            className="pp-task-filter-item pp-task-move-destructive"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => {
              closeContextMenu();
              onDeleteMatter(ctxMatter);
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
            </svg>
            <span className="pp-task-filter-label">{tr("删除任务", "Delete task")}</span>
          </button>
        ) : undefined;
        return (
          <TaskProjectPickerPopover
            open
            anchorPoint={{ x: contextMenu.x, y: contextMenu.y }}
            ariaLabel={tr("任务操作：{title}", "Task actions: {title}", { title: ctxMatter.task.title })}
            sectionTitle={tr("移动到项目", "Move to project")}
            currentProjectId={showMoveSection ? (ctxMatter.task.projectId ?? null) : null}
            projects={showMoveSection ? projects : []}
            busy={Boolean(busyActionKey)}
            leadingActions={hasLeading ? leadingActions : undefined}
            trailingActions={trailingActions}
            onSelectProject={(projectId) => {
              if (!showMoveSection) return;
              void runQuickMoveProject(ctxMatter.task.id, projectId);
            }}
            onCreateProject={
              showMoveSection
                ? (onCreateProjectForMatter
                  ? () => onCreateProjectForMatter(ctxMatter.task.id)
                  : onCreateProject)
                : undefined
            }
            onClose={closeContextMenu}
          />
        );
      })()}

      {(() => {
        const confirmMatter = confirmPopover ? mattersById.get(confirmPopover.matterId) : undefined;
        if (!confirmPopover || !confirmMatter || !onSetMatterDisposition) return null;
        return (
          <TaskActionConfirmPopover
            open
            kind={confirmPopover.kind}
            isActive={isActiveMatterPhase(confirmMatter.matterPhase)}
            taskTitle={confirmMatter.task.title}
            anchorEl={confirmPopover.anchorEl ?? null}
            anchorPoint={confirmPopover.anchorPoint ?? null}
            align="end"
            busy={Boolean(busyActionKey)}
            onConfirm={async () => {
              if (confirmPopover.kind === "shelve") {
                await runQuickDisposition(confirmMatter.task.id, "waiting");
              } else if (confirmPopover.kind === "complete") {
                await runQuickDisposition(confirmMatter.task.id, "closed");
              } else {
                await runQuickDisposition(confirmMatter.task.id, "needs_action");
              }
            }}
            onSecondaryAction={
              confirmPopover.kind === "shelve" && onRequestWaitMatter
                ? () => onRequestWaitMatter(confirmMatter)
                : undefined
            }
            onClose={closeConfirmPopover}
          />
        );
      })()}
    </div>
  );
});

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
  const { tr } = useI18n();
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
        title={tr("伙伴", "Partners")}
        actions={(
          <Button variant="glass" onClick={() => onCreateAgent()}>
            {tr("+ 新建伙伴", "+ New Partner")}
          </Button>
        )}
      />

      <div className="pp-master-detail" data-inspector-open={selectedAgent ? "true" : "false"}>
        <section className="pp-stage" aria-label={tr("我的伙伴列表", "My partners list")}>
          <div className="pp-scroll">
            <div className="pp-scroll-centered">
              {agents.length === 0 ? (
                <div className="pp-empty-note">
                  {tr("还没有伙伴。点击右上角「+ 新建伙伴」添加。", "No partners yet. Click \"+ New Partner\" in the top right to add one.")}
                </div>
              ) : (
                <div className="pp-section-card" role="listbox" aria-label={tr("我的伙伴列表", "My partners list")}>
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
                            {a.description || a.roleTitle || tr("自定义伙伴", "Custom Partner")}
                          </div>
                        </div>
                        {state !== "ready" && (
                          <div className="pp-agent-row-trail">
                            <span className="pp-agent-state-label" data-state={state}>
                              {busy && <span className="pp-dot" data-state="busy" />}
                              <span>{busy ? tr("工作中", "Working") : tr("未就绪", "Not Ready")}</span>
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
                  {tr("点开上方伙伴可自定义名字与人格，或点击右上角「+ 新建伙伴」组建你的专属协作团队。", "Click the partner above to customize their name and persona, or click \"+ New Partner\" in the top right to build your own team.")}
                </div>
              )}
            </div>
          </div>
        </section>

        {selectedAgent && (
          <aside className="pp-inspector-pane" aria-label={tr("伙伴详情", "Partner details")}>
            <div className="pp-insp-top">
              <div>
                <h2 className="pp-insp-title">{selectedAgent.name}</h2>
                <div className="pp-insp-sub">
                  {selectedAgent.roleTitle || runtimeShortLabel(selectedProvider)}
                  {selectedState !== "ready" ? ` · ${selectedBusy ? tr("工作中", "Working") : tr("引擎未就绪", "Runtime not ready")}` : ""}
                </div>
              </div>
              <Tooltip content={tr("关闭详情", "Close details")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-icon-close-btn"
                  aria-label={tr("关闭详情", "Close details")}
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
              {selectedAgent.description || selectedAgent.roleTitle || tr("自定义伙伴。", "Custom partner.")}
            </p>

            <div className="pp-insp-actions">
              <button type="button" className="pp-btn-primary"
                onClick={() => onOpenAgentChat(selectedAgent.id)}>
                {tr("开始对话", "Start Chat")}
              </button>
              <Button variant="glass" onClick={() => onOpenNewTask(selectedAgent.id)}>
                {tr("派发任务", "Assign Task")}
              </Button>
            </div>

            <div className="pp-insp-group">
              <div className="pp-insp-heading">
                <span>{tr("参与的任务", "Involved Tasks")}</span>
                {selectedAgentMatters.length > 0 && (
                  <span className="pp-mono">{selectedAgentMatters.length}</span>
                )}
              </div>
              {selectedAgentMatters.length === 0 ? (
                <div className="pp-row-sub" style={{ padding: "2px 0" }}>
                  {tr("暂无负责中的任务", "No assigned tasks yet")}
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
              <div className="pp-insp-heading">{tr("配置", "Configuration")}</div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">{tr("引擎", "Runtime")}</span>
                <span className="pp-kv-val pp-mono">{runtimeShortLabel(selectedProvider)}</span>
              </div>
              {readAgentModelOverride(selectedAgent) && (
                <div className="pp-kv-row">
                  <span className="pp-kv-key">{tr("模型", "Model")}</span>
                  <span className="pp-kv-val pp-mono">{readAgentModelOverride(selectedAgent)}</span>
                </div>
              )}
              <div className="pp-kv-row">
                <span className="pp-kv-key">{tr("记忆", "Memory")}</span>
                <span className="pp-kv-val">
                  {selectedAgent.memoryMode === "shared_global"
                    ? tr("共享全局记忆", "Shared global memory")
                    : selectedAgent.memoryMode === "private_only"
                      ? tr("仅私有记忆", "Private memory only")
                      : tr("读全局 · 写私有", "Read global · Write private")}
                </span>
              </div>
              <div className="pp-kv-row">
                <span className="pp-kv-key">{tr("工作区", "Workspace")}</span>
                <span className="pp-kv-val">
                  {selectedAgent.workspacePolicy === "shared"
                    ? tr("直接访问原目录", "Direct access to workspace")
                    : tr("安全隔离", "Isolated sandbox")}
                </span>
              </div>
            </div>

            <div className="pp-insp-foot">
              {confirmDeleteId === selectedAgent.id ? (
                <div className="pp-toolbar-inline">
                  <span className="pp-row-sub">{tr("确认移除？", "Remove this partner?")}</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button variant="text" size="small" disabled={deleting}
                      onClick={() => setConfirmDeleteId(null)}>
                      {tr("取消", "Cancel")}
                    </Button>
                    <Button variant="glass" size="small" data-destructive="" disabled={deleting}
                      onClick={() => { void handleConfirmDelete(selectedAgent.id); }}>
                      {deleting ? tr("移除中…", "Removing…") : tr("确认", "Confirm")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="pp-toolbar-inline">
                  <Button variant="glass" onClick={() => onEditAgent(selectedAgent)}>
                    {tr("编辑设定…", "Edit Settings…")}
                  </Button>
                  {canDeleteSelected && (
                    <button
                      type="button"
                      className="pp-text-link"
                      data-destructive="true"
                      onClick={() => setConfirmDeleteId(selectedAgent.id)}
                    >
                      {tr("移除", "Remove")}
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

function getSettingsGroups(locale: ResolvedLocale): readonly { title: string; items: readonly SettingsNavItem[] }[] {
  const t = (zh: string, en: string) => trFor(locale, zh, en);
  return [
    {
      title: t("通用与账号", "General & Account"),
      items: [
        { id: "general", label: t("通用", "General"), summary: t("管理界面语言与通用显示偏好。", "Manage display language and general interface preferences.") },
        { id: "account", label: t("Keyline 账号", "Keyline Account"), summary: t("管理统一的 Keyline 云账号、已登录设备与同事工位，以及跨设备协作状态。", "Manage your unified Keyline Cloud account, signed-in devices, workstations, and cross-device collaboration.") },
      ],
    },
    {
      title: t("引擎与能力", "Runtimes & Capabilities"),
      items: [
        { id: "runtimes", label: t("执行引擎", "Runtimes"), summary: t("安装、登录并管理外部 CLI / ACP 执行引擎与自定义命令。", "Install, authenticate, and manage external CLI / ACP execution runtimes and custom commands.") },
        { id: "skills", label: t("技能", "Skills"), summary: t("启用内置技能或导入自定义 SKILL.md 扩展伙伴能力。", "Enable built-in skills or import custom SKILL.md packages to extend partner capabilities.") },
        { id: "plugins", label: t("能力插件", "Plugins"), summary: t("按需安装与管理 .kplugin 能力插件（交互终端、Worktree 环境与端口隔离、外部连接器等）。", "Install and manage .kplugin capability plugins (interactive terminal, worktree environments & ports, external connectors, etc.).") },
        { id: "connections", label: t("外部连接", "Connections"), summary: t("在软件层统一管理 GitHub、飞书、微信等三方账号与机器人连接（支持同平台多实例）。", "Manage third-party accounts and bot connections such as GitHub, Feishu, and WeChat across multiple instances.") },
        { id: "browser", label: t("浏览器", "Browser"), summary: t("统一管理内置浏览器的搜索引擎、书签栏、常用网站、Chrome 导入与会话数据。", "Manage the embedded browser's search engine, bookmarks bar, top sites, Chrome import, and session data.") },
      ],
    },
    {
      title: t("系统交互", "System & Interaction"),
      items: [
        { id: "appearance", label: t("外观与主题", "Appearance & Themes"), summary: t("独立切换浅色/深色外观、挑选内置配色方案，或打造并导入导出自定义主题。", "Switch light/dark appearance, pick built-in color schemes, or design and import/export custom themes.") },
        { id: "shortcuts", label: t("快捷键", "Hotkeys"), summary: t("自定义浮窗闪派与截屏闪派的系统快捷键。", "Customize global hotkeys for Launcher Dispatch and Screenshot Dispatch.") },
        { id: "context", label: t("闪派", "Quick Dispatch"), summary: t("统一管理右键、截屏、浮窗三种闪派形态、默认承接伙伴与展示内容。", "Configure Context Panel, Screenshot, and Launcher dispatch modes, default partner routing, and visible actions.") },
        { id: "notifications", label: t("通知与提醒", "Notifications"), summary: t("管理系统横幅通知，并指定审批超时后的唯一手机远程拍板渠道与延时。", "Manage system banner notifications and remote mobile approval fallback channels.") },
        { id: "dynamic-island", label: t("灵动岛", "Dynamic Island"), summary: t("管理贴合刘海的全局灵动岛开关、悬停交互、模块布局排序及插件扩展槽位。", "Manage the notch-hugging Dynamic Island visibility, hover behavior, module layout, and plugin widget slots.") },
        { id: "desktop-pet", label: t("桌面宠物", "Desktop Pet"), summary: t("管理 Keyline 独立悬浮桌宠的常驻开关、启动显示与专属形象。", "Manage the floating Keyline Desktop Pet visibility, launch behavior, and avatar.") },
        { id: "permissions", label: t("系统权限", "System Permissions"), summary: t("统一查看并管理麦克风、语音识别、屏幕录制、辅助功能、输入监控与通知授权。", "View and manage microphone, speech recognition, screen recording, accessibility, input monitoring, and notification permissions.") },
        { id: "security", label: t("安全沙箱与审计", "Security & Audit"), summary: t("管理「帮我批准」动态策略、已记住的持久授权、内核级硬沙箱与统一安全审计时间线。", "Manage adaptive approval policies, persistent grants, kernel-level sandbox, and the unified security audit timeline.") },
      ],
    },
    {
      title: t("数据与生态", "Data & Ecosystem"),
      items: [
        { id: "sync", label: t("云同步", "Cloud Sync"), summary: t("通过已登录的 Keyline 账号开启官方云同步，或使用 iCloud、坚果云、Dropbox、自建云盘在多台电脑间自动同步。", "Enable official Keyline Cloud Sync or automatically sync across devices via iCloud, Nutstore, Dropbox, or WebDAV.") },
        { id: "usage", label: t("用量统计", "Usage"), summary: t("按执行引擎、伙伴、项目与日期查看 Token 消耗与调用次数统计。", "Inspect token usage and invocation metrics by runtime, partner, project, and date.") },
        { id: "backup", label: t("备份与恢复", "Backup & Restore"), summary: t("手动导出或还原本地备份、管理自动时光机，以及在遇到问题时导出排错日志。", "Export or restore local backups, manage automatic snapshots, and export diagnostic logs.") },
      ],
    },
  ];
}

function SettingsNavIcon({ kind }: { kind: SettingsPageId }) {
  switch (kind) {
    case "general":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8h10.8M8 2.4c1.55 1.5 2.4 3.45 2.4 5.6S9.55 12.1 8 13.6C6.45 12.1 5.6 10.15 5.6 8S6.45 3.9 8 2.4Z" />
        </svg>
      );
    case "account":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="5.4" r="2.6" />
          <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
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
    case "plugins":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 2.6v2.2M9.8 2.6v2.2M4 4.8h8v3.1a4 4 0 0 1-8 0V4.8ZM8 11.9v1.9" />
        </svg>
      );
    case "connections":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.4 9.6 9.6 6.4" />
          <path d="M7.2 4.8 8.6 3.4a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
          <path d="M8.8 11.2 7.4 12.6a2.6 2.6 0 1 1-3.7-3.7l1.4-1.4" />
        </svg>
      );
    case "browser":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8h10.8M8 2.4c1.55 1.5 2.4 3.45 2.4 5.6S9.55 12.1 8 13.6C6.45 12.1 5.6 10.15 5.6 8S6.45 3.9 8 2.4Z" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c1 0 1.6-.6 1.6-1.35 0-.42-.18-.72-.38-.96-.2-.24-.32-.5-.32-.84a1.1 1.1 0 0 1 1.1-1.1h1.25A2.55 2.55 0 0 0 13.8 7c0-2.65-2.6-4.8-5.8-4.8Z" />
          <circle cx="5.4" cy="7.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="7.4" cy="5.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="10.2" cy="5.6" r="0.7" fill="currentColor" stroke="none" />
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
    case "dynamic-island":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="4.2" width="12" height="7.6" rx="3.8" />
          <circle cx="5.4" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <path d="M8.5 8h2.6" />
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
    case "usage":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 13V8.5M8 13V3.5M13 13V6.5" />
        </svg>
      );
    case "sync":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.5 11.8h7.1a2.6 2.6 0 0 0 .35-5.18A4 4 0 0 0 4.3 5.9a2.4 2.4 0 0 0 .2 5.9Z" />
          <path d="M6.4 9.5 8 7.9l1.6 1.6M8 7.9v3.6" />
        </svg>
      );
    case "backup":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3" width="11" height="3.2" rx="1" />
          <path d="M3.5 6.2v6.1a1.2 1.2 0 0 0 1.2 1.2h6.6a1.2 1.2 0 0 0 1.2-1.2V6.2" />
          <path d="M6.6 9.4h2.8" />
        </svg>
      );
    case "security":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Z" />
          <path d="M6.2 8.2 7.5 9.5l2.5-2.7" />
        </svg>
      );
  }
}

export function SettingsView({
  page,
  onChangePage,
  backLabel,
  onBack,
  onOpenShortcuts,
  onContentVisibilityChanged,
  pendingRuntimeLoginRequest,
  onConsumePendingRuntimeLogin,
  pendingConnectorConnectRequest,
  onConsumePendingConnectorConnect,
  onRequestConnectorConnect,
  onOpenMarketplace,
}: {
  page: SettingsPageId;
  onChangePage: (next: SettingsPageId) => void;
  backLabel?: string;
  onBack?: () => void;
  onOpenShortcuts?: () => void;
  onContentVisibilityChanged?: () => void;
  pendingRuntimeLoginRequest?: { preset: RuntimePreset; nonce: number } | null;
  onConsumePendingRuntimeLogin?: () => void;
  pendingConnectorConnectRequest?: { platform: ConnectorPlatform; nonce: number } | null;
  onConsumePendingConnectorConnect?: () => void;
  onRequestConnectorConnect?: (platform: ConnectorPlatform) => void;
  onOpenMarketplace?: (kind?: string) => void;
}) {
  const { locale, tr } = useI18n();
  const settingsGroups = useMemo(() => getSettingsGroups(locale), [locale]);
  const allSettingsItems = useMemo(() => settingsGroups.flatMap((group) => group.items), [settingsGroups]);
  const activePage: SettingsPageId = allSettingsItems.some((item) => item.id === page) ? page : "runtimes";
  const activeMeta = allSettingsItems.find((item) => item.id === activePage) ?? allSettingsItems[0]!;

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title={tr("设置", "Settings")}
        leading={onBack ? (
          <Button variant="text" size="small" onClick={onBack}>
            ← {backLabel || tr("返回", "Back")}
          </Button>
        ) : undefined}
      />
      <div className="pp-settings-layout">
        <aside className="pp-settings-rail" aria-label={tr("系统设置分类", "Settings categories")}>
          <nav className="pp-settings-rail-scroll">
            {settingsGroups.map((group) => (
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
              {activePage === "general" && <GeneralPreferences />}
              {activePage === "account" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取 Keyline 账号…", "Loading Keyline Account…")}</p>}>
                  <AccountSettings onOpenCloudSync={() => onChangePage("sync")} />
                </Suspense>
              )}
              {activePage === "runtimes" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取执行引擎…", "Loading Runtimes…")}</p>}>
                    <AgentRuntimeSettings
                      pendingLoginRequest={pendingRuntimeLoginRequest}
                      onConsumePendingLogin={onConsumePendingRuntimeLogin}
                    />
                  </Suspense>
                </section>
              )}
              {activePage === "skills" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取技能…", "Loading Skills…")}</p>}>
                    <AgentSkills />
                  </Suspense>
                </section>
              )}
              {activePage === "plugins" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取能力插件…", "Loading Plugins…")}</p>}>
                  <PluginsSettings
                    onConnectPlatform={onRequestConnectorConnect}
                    onOpenMarketplace={onOpenMarketplace ? () => onOpenMarketplace("plugin") : undefined}
                  />
                </Suspense>
              )}
              {activePage === "connections" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取外部连接…", "Loading Connections…")}</p>}>
                  <ConnectionsSettings
                    onOpenNotifications={() => onChangePage("notifications")}
                    onOpenPlugins={() => onChangePage("plugins")}
                    pendingConnectRequest={pendingConnectorConnectRequest}
                    onConsumePendingConnect={onConsumePendingConnectorConnect}
                  />
                </Suspense>
              )}
              {activePage === "browser" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取浏览器设置…", "Loading Browser Settings…")}</p>}>
                  <BrowserSettings />
                </Suspense>
              )}
              {activePage === "appearance" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取外观与主题…", "Loading Appearance & Themes…")}</p>}>
                  <AppearanceSettings />
                </Suspense>
              )}
              {activePage === "shortcuts" && <ShortcutPreferences />}
              {activePage === "context" && (
                <ContextPreferences
                  onOpenPermissions={() => onChangePage("permissions")}
                  onOpenShortcuts={onOpenShortcuts}
                  onOpenShortcutKeys={() => onChangePage("shortcuts")}
                  onContentVisibilityChanged={onContentVisibilityChanged}
                />
              )}
              {activePage === "notifications" && (
                <NotificationsPreferences
                  onOpenPermissions={() => onChangePage("permissions")}
                  onOpenConnections={() => onChangePage("connections")}
                />
              )}
              {activePage === "permissions" && <SystemPermissionsPreferences />}
              {activePage === "security" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载安全沙箱与审计日志…", "Loading Security Sandbox & Audit Logs…")}</p>}>
                  <SecurityAuditSettings />
                </Suspense>
              )}
              {activePage === "dynamic-island" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载灵动岛设定…", "Loading Dynamic Island Settings…")}</p>}>
                    <DynamicIslandSettings
                      onOpenNotifications={() => onChangePage("notifications")}
                      onOpenPlugins={() => onChangePage("plugins")}
                    />
                  </Suspense>
                </section>
              )}
              {activePage === "desktop-pet" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载桌面宠物设定…", "Loading Desktop Pet Settings…")}</p>}>
                    <DesktopPetSettings onOpenNotifications={() => onChangePage("notifications")} />
                  </Suspense>
                </section>
              )}
              {activePage === "sync" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取云同步设置…", "Loading Cloud Sync Settings…")}</p>}>
                  <CloudSyncPreferences onOpenAccount={() => onChangePage("account")} />
                </Suspense>
              )}
              {activePage === "usage" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取用量统计…", "Loading Usage Analytics…")}</p>}>
                  <UsageAnalyticsPreferences />
                </Suspense>
              )}
              {activePage === "backup" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取备份与调用配置…", "Loading Backup & Deep-link Settings…")}</p>}>
                  <BackupAndDeeplinkPreferences />
                </Suspense>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
