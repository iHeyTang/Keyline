import type { TemplateInspectTarget } from "./TemplateRemixModal";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Button, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type {
  AgentProfile, ApprovalRequest, Channel, DecisionOption, InboxItem,
  MatterDisposition, MatterPhase, MatterSummary, MatterWaitingMeta, QuickAction, RuntimePreset, RuntimeProviderRecord, TaskProject,
} from "../../packages/agent/protocol.ts";
import { filterPlaybooksForProject } from "../shared/capability-scope";
import { createImeCompositionGuard } from "../shared/ime-guard";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import type { ConnectorPlatform, ExternalChannelLink } from "../../packages/agent/connectors/types.ts";
import { MatterStatusGlyph, PauseCircleGlyph } from "../shared/MatterStatusGlyph";
export { MatterStatusGlyph };
import {
  canMarkMatterComplete,
  computeProjectNavActivityMap,
  formatProjectNavStatusSummary,
  isAutomatedMatter,
  isCollapsedAutomationMatter,
  isPartnerSetupPending,
  canShelveMatter,
  formatWaitingSummary,
  getMatterCurrentStateLine,
  isMatterUnseen,
  partitionTaskRailMatters,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  selectExternalPendingInboxItems,
  splitTaskRailActiveMatters,
} from "../shared/matter-disposition";
import { matterAttention, pendingByMatter } from "../shared/matter-attention";
import { NotificationsPreferences } from "../settings/NotificationsPreferences";
import { ContextPreferences } from "../settings/Preferences";
import { ShortcutPreferences } from "../settings/ShortcutPreferences";
import { useWindowsCategories, useWindowsWorkspaceLayout } from "./windows-workspace";
import { DeskHeader, useDeskContentWidth } from "./DeskHeader";
import { ProjectWikiHeaderButton } from "./DeskHeaderActionBar";
import { resolveStageContextProject } from "./desk-header-actions";
import {
  DeskListSidebar,
  DeskListSidebarToggle,
  DeskRailItem,
  DeskRailSectionHeader,
  useDeskListSidebar,
} from "./DeskListSidebar";
import { isMobileWebViewport, useMobileWebViewport } from "../shared/mobile-web";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { isSameTaskProject } from "./task-project-move-model";
import {
  partitionMattersForUnifiedTree,
  readExpandedSpaceMap,
  resolveUnifiedSpaceExpanded,
  writeExpandedSpaceMap,
  type ResolvedSidebarLayoutMode,
} from "./sidebar-layout-mode";
import { PartnerAvatar } from "./PartnerAvatar";
import { TaskProjectLabel } from "./TaskProjectLabel";
import { TaskRailPreview, type TaskRailPreviewAction } from "./TaskRailPreview";
import { readAgentModelOverride } from "./runtime-provider-picker";
import { ApprovalDetailBlock, ApprovalMessageDraft, ApprovalReviewReason } from "./ComposerApprovalDock";
import { ApprovalRichText } from "./ApprovalRichText";
import { SecretBlindInputForm } from "./SecretBlindInputForm";
import {
  APPROVAL_ACTION_KIND_LABELS,
  CUSTOM_DECISION_OPTION_ID,
  approvalDraftState,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  isBrowserFileUploadApproval,
  isBrowserFormSubmitApproval,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  resolveApprovalOptions,
  resolveInboxItemSource,
  shouldHideApprovalSummaryInExplainBlock,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
} from "../shared/approval-presentation";
import { StreamCard, StreamCardPill } from "../shared/StreamCard";
import { isActiveMatterPhase } from "../shared/matter-thread-order";
import { TaskRailFilterPopover } from "./TaskRailFilterPopover";
import { TaskProjectPickerPopover } from "./TaskProjectPickerPopover";
import { TaskActionConfirmPopover } from "./TaskActionConfirmPopover";
import type { TaskConfirmActionKind } from "../shared/task-action-confirm";
import { buildTaskRailFilterChips, type TaskRailSourceFilter } from "./task-rail-filter-model";
import type { DraggingTaskPayload } from "./useTaskProjectDrag";
import { ProjectWikiView, type ProjectWikiRevealRequest } from "./ProjectWikiView";
import { GeneralPreferences, type LocalWorkspaceSettings } from "../settings/GeneralPreferences";
import { useI18n, tr } from "../shared/i18n";
import { SettingsRail, useSettingsJump } from "../settings/SettingsRail";
import {
  getSettingsGroups,
  resolveAccountTab,
  resolveDataTab,
  resolveDesktopTab,
  resolveExtensionsTab,
  resolveSettingsLocation,
  type SettingsLocation,
  type SettingsPageId,
} from "../settings/settings-navigation";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";

const AccountSettings = lazy(() =>
  import("../settings/AccountSettings").then(({ AccountSettings }) => ({ default: AccountSettings })),
);
const ServiceSettings = lazy(() => import("../settings/ServiceSettings"));
const AgentRuntimeSettings = lazy(() => import("../settings/AgentRuntimeSettings"));
const AgentSkills = lazy(() => import("../settings/AgentSkills"));
const SpaceSkillsPanel = lazy(() =>
  import("../shared/SkillsManagerPanel").then(({ SkillsManagerPanel }) => ({ default: SkillsManagerPanel })),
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
const BackupAndDeeplinkPreferences = lazy(() =>
  import("../settings/UsageBackupSettings").then(({ BackupAndDeeplinkPreferences }) => ({ default: BackupAndDeeplinkPreferences })),
);
const SecurityAuditSettings = lazy(() =>
  import("../settings/SecurityAuditSettings").then(({ SecurityAuditSettings }) => ({ default: SecurityAuditSettings })),
);
const PluginsSettings = lazy(() =>
  import("../settings/PluginsSettings").then(({ PluginsSettings }) => ({ default: PluginsSettings })),
);
const McpServersSettings = lazy(() => import("../settings/McpServersSettings"));
const AppearanceSettings = lazy(() =>
  import("../settings/AppearanceSettings").then(({ AppearanceSettings }) => ({ default: AppearanceSettings })),
);

export type { SettingsPageId } from "../settings/settings-navigation";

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
  const [busyOptionId, setBusyOptionId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [otherFocused, setOtherFocused] = useState(false);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const noteImeRef = useRef(createImeCompositionGuard());
  const meta = useMemo(() => extractApprovalDetailSummary(approval), [approval, locale]);
  const [draftText, setDraftText] = useState(meta.initialDraftText);

  useEffect(() => {
    setDraftText(meta.initialDraftText);
    setNote("");
    setRememberPreference(false);
    setBusy(false);
    setBusyOptionId(null);
    setSubmitError("");
    setOtherFocused(false);
  }, [approval.id, meta.initialDraftText]);

  useEffect(() => {
    if (!compact && meta.shouldRenderChoiceList && !(approval.options?.length)) {
      noteInputRef.current?.focus();
    }
  }, [approval.id, approval.options?.length, compact, meta.shouldRenderChoiceList]);

  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? tr("操作审批", "Action Approval");
  const displayTitle = formatApprovalDisplayTitle(approval, { contextTitle });
  const options = useMemo(
    () => resolveApprovalOptions(approval, tr("批准执行", "Approve"), tr("驳回", "Reject")),
    [approval, tr],
  );
  const hasChoiceList = meta.shouldRenderChoiceList && !compact;
  const choiceListOptions = useMemo(
    () => (hasChoiceList
      ? orderDecisionChoicesForList(approval.options ?? [], meta.recommendedOptionId)
      : []),
    [approval.options, hasChoiceList, meta.recommendedOptionId],
  );
  const externalDraftText = meta.isConnectorExternalSend && !compact && meta.initialDraftText
    ? meta.initialDraftText
    : undefined;
  const summaryText = externalDraftText ?? approval.summary;
  const hideSummaryInExplainBlock = shouldHideApprovalSummaryInExplainBlock(approval, meta, summaryText);

  const draft = approvalDraftState(meta, draftText, note);
  const triggerOption = async (opt: DecisionOption) => {
    if (busy || (draft.empty && !isRejectApprovalOption(opt))) return;
    setBusy(true);
    setBusyOptionId(opt.id);
    setSubmitError("");
    const isReject = isRejectApprovalOption(opt);
    const resolvedNote = hasChoiceList || (isReject && meta.isConnectorExternalSend) ? undefined : draft.note;
    const extra: ApprovalResolveExtra = {
      inlineError: true,
      ...(!compact && meta.canRememberPreference && rememberPreference ? { rememberPreference: true } : {}),
    };
    try {
      const outcome = await onResolve(approval.id, isReject ? "rejected" : "approved", opt.id, resolvedNote, extra);
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        setSubmitError(outcome.error || tr("提交审批失败，请稍后重试。", "Failed to submit approval. Please try again."));
        return;
      }
      setNote("");
      setRememberPreference(false);
      setSubmitError("");
    } catch (failure) {
      setSubmitError(
        failure instanceof Error && failure.message
          ? failure.message
          : (typeof failure === "string" && failure.trim()
            ? failure.trim()
            : tr("提交审批失败，请稍后重试。", "Failed to submit approval. Please try again.")),
      );
    } finally {
      setBusy(false);
      setBusyOptionId(null);
    }
  };

  const triggerCustomDecision = async () => {
    const customText = note.trim();
    if (busy || !customText || !meta.supportsCustomDecision) return;
    setBusy(true);
    setBusyOptionId(CUSTOM_DECISION_OPTION_ID);
    setSubmitError("");
    const extra: ApprovalResolveExtra = {
      inlineError: true,
      ...(!compact && meta.canRememberPreference && rememberPreference ? { rememberPreference: true } : {}),
    };
    try {
      const outcome = await onResolve(approval.id, "approved", CUSTOM_DECISION_OPTION_ID, customText, extra);
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        setSubmitError(outcome.error || tr("提交拍板失败，请稍后重试。", "Failed to submit decision. Please try again."));
        return;
      }
      setNote("");
      setRememberPreference(false);
      setSubmitError("");
    } catch (failure) {
      setSubmitError(
        failure instanceof Error && failure.message
          ? failure.message
          : (typeof failure === "string" && failure.trim()
            ? failure.trim()
            : tr("提交拍板失败，请稍后重试。", "Failed to submit decision. Please try again.")),
      );
    } finally {
      setBusy(false);
      setBusyOptionId(null);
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

      <ApprovalReviewReason reason={meta.reviewEscalationReason} />

      {meta.recommendation && (
        <div className="pp-decision-recommendation" data-keyline-selectable="">
          <span className="pp-decision-rec-kicker">{tr("推荐建议", "Recommendation")}</span>
          <span className="pp-decision-rec-text">
            <ApprovalRichText text={meta.recommendation} onOpenLink={onOpenLink} />
          </span>
        </div>
      )}

      {meta.isConnectorExternalSend && !compact ? (
        <ApprovalMessageDraft
          key={approval.id}
          text={draftText}
          fallback={summaryText ?? ""}
          files={meta.outboundFileNames}
          empty={draft.empty}
          busy={busy}
          onChange={setDraftText}
          onOpenLink={onOpenLink}
        />
      ) : (
        summaryText
        && !hideSummaryInExplainBlock
        && !(isBrowserFileUploadApproval(approval) && Boolean(meta.browserFileUpload?.files.length)) && (
          <p className="pp-decision-summary" data-keyline-selectable="">
            {isBrowserFormSubmitApproval(approval) || isBrowserFileUploadApproval(approval)
              ? summaryText
              : <ApprovalRichText text={summaryText} onOpenLink={onOpenLink} />}
          </p>
        )
      )}

      {approval.actionKind === "secret_input" && meta.secretInput && !compact ? (
        <SecretBlindInputForm
          approval={approval}
          secretMeta={meta.secretInput}
          onCancel={() => onResolve(approval.id, "rejected", "cancel", undefined, { inlineError: true })}
          onOpenLink={onOpenLink}
        />
      ) : (
        <>
          <ApprovalDetailBlock approval={approval} meta={meta} compact={compact} showReviewReason={false} onOpenLink={onOpenLink} />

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

          {hasChoiceList && (
            <div className="pp-decision-choice-list" role="group" aria-label={tr("可选方案", "Available options")}>
              {choiceListOptions.map((opt) => {
                const isRec = opt.id === meta.recommendedOptionId;
                const isReject = isRejectApprovalOption(opt);
                const isThisOptionBusy = busy && busyOptionId === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className="pp-decision-choice-item"
                    data-recommended={isRec ? "true" : undefined}
                    data-destructive={isReject ? "true" : undefined}
                    disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                    onClick={() => { void triggerOption(opt); }}
                  >
                    <span className="pp-decision-choice-head">
                      <span className="pp-decision-choice-label">{isThisOptionBusy ? tr("提交中…", "Submitting…") : opt.label}</span>
                      {isRec && <span className="pp-decision-rec-pill">{tr("推荐", "Recommended")}</span>}
                    </span>
                    {opt.description && (
                      <span className="pp-decision-choice-desc">{opt.description}</span>
                    )}
                  </button>
                );
              })}

              {meta.supportsCustomDecision && (
                <div
                  className="pp-decision-choice-item pp-decision-other-item"
                  data-active={(otherFocused || Boolean(note.trim())) ? "true" : undefined}
                  data-disabled={busy ? "true" : undefined}
                  onClick={() => {
                    if (!busy) noteInputRef.current?.focus();
                  }}
                >
                  <span className="pp-decision-choice-head">
                    <span className="pp-decision-choice-label">{tr("其他", "Other")}</span>
                    {!otherFocused && !note.trim() && (
                      <span className="pp-decision-other-hint">{tr("按自己的想法填写", "Write your own answer")}</span>
                    )}
                  </span>
                  <div className="pp-decision-other-row">
                    <input
                      ref={noteInputRef}
                      type="text"
                      className="pp-decision-other-input"
                      value={note}
                      disabled={busy}
                      placeholder={tr("输入你的想法或要求，回车即可提交…", "Type your thoughts or instructions, press Enter to submit…")}
                      onFocus={() => setOtherFocused(true)}
                      onBlur={() => {
                        noteImeRef.current.onBlur();
                        setOtherFocused(false);
                      }}
                      onCompositionStart={() => noteImeRef.current.onCompositionStart()}
                      onCompositionEnd={(e) => noteImeRef.current.onCompositionEnd(e)}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        if (noteImeRef.current.shouldIgnoreKeyDown(e)) return;
                        if (!note.trim() || busy) return;
                        e.preventDefault();
                        void triggerCustomDecision();
                      }}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    {(otherFocused || Boolean(note.trim())) && (
                      <button
                        type="button"
                        className="pp-btn-primary pp-decision-other-submit"
                        disabled={busy || !note.trim()}
                        onMouseDown={(e) => { e.preventDefault(); }}
                        onClick={(e) => {
                          e.stopPropagation();
                          void triggerCustomDecision();
                        }}
                      >
                        {busy && busyOptionId === CUSTOM_DECISION_OPTION_ID
                          ? tr("提交中…", "Submitting…")
                          : tr("提交", "Submit")}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {submitError && (
            <div className="pp-approval-dock-error pp-decision-card-error" role="alert">
              <span className="pp-approval-dock-error-text">{submitError}</span>
              <button
                type="button"
                className="pp-approval-dock-error-close"
                aria-label={tr("关闭错误提示", "Dismiss error")}
                onClick={() => setSubmitError("")}
              >
                ×
              </button>
            </div>
          )}

          {!compact && !meta.isConnectorExternalSend && (
            <>
              {!hasChoiceList && (
                <input
                  ref={noteInputRef}
                  type="text"
                  className="pp-decision-note-input"
                  value={note}
                  disabled={busy}
                  placeholder={tr("可选：补充说明或拒绝理由（会反馈给伙伴）…", "Optional: add a note or rejection reason (sent to the partner)…")}
                  onChange={(e) => setNote(e.target.value)}
                />
              )}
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

          {!hasChoiceList && (
            <div className="pp-decision-options">
              {options.map((opt) => {
                const isThisOptionBusy = busy && busyOptionId === opt.id;
                return opt.tone === "primary" ? (
                  <button
                    key={opt.id}
                    type="button"
                    className="pp-btn-primary"
                    disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                    title={opt.description}
                    onClick={() => { void triggerOption(opt); }}
                  >
                    {isThisOptionBusy
                      ? tr("提交中…", "Submitting…")
                      : (opt.id === meta.recommendedOptionId
                        ? tr("推荐 · {label}", "Recommended · {label}", { label: opt.label })
                        : opt.label)}
                  </button>
                ) : (
                  <Button
                    key={opt.id}
                    variant="glass"
                    disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                    data-destructive={opt.tone === "destructive" ? "" : undefined}
                    title={opt.description}
                    onClick={() => { void triggerOption(opt); }}
                  >
                    {isThisOptionBusy ? tr("提交中…", "Submitting…") : opt.label}
                  </Button>
                );
              })}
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

type TaskRailPopup = {
  matterId: string;
  kind: "menu" | Exclude<TaskConfirmActionKind, "stop">;
} & (
  | { anchorEl: HTMLElement; anchorPoint?: never }
  | { anchorPoint: { x: number; y: number }; anchorEl?: never }
);

function useTaskRailRowKit({
  projects,
  activeProjects,
  projectsById,
  agentsById,
  mattersById,
  providersById,
  pendingApprovalsByMatter,
  effectiveProjectFilter,
  selectedMatterId,
  draggingMatterId,
  onSelectMatterItem,
  onTaskRowPointerDown,
  consumeSuppressedTaskClick,
  onSetMatterDisposition,
  onCompleteMatters,
  onRequestWaitMatter,
  onMoveMatterToProject,
  onRenameMatter,
  onDeleteMatter,
  onCreateProject,
  onCreateProjectForMatter,
}: {
  projects: TaskProject[];
  activeProjects: readonly TaskProject[];
  projectsById: ReadonlyMap<string, TaskProject>;
  agentsById: ReadonlyMap<string, AgentProfile>;
  mattersById: Map<string, MatterSummary>;
  providersById?: ReadonlyMap<string, RuntimeProviderRecord>;
  pendingApprovalsByMatter: ReadonlyMap<string, ApprovalRequest>;
  effectiveProjectFilter: string;
  selectedMatterId: string | null;
  draggingMatterId: string | null;
  onSelectMatterItem: (matterId: string) => void;
  onTaskRowPointerDown?: (matter: DraggingTaskPayload, event: ReactPointerEvent<HTMLElement>) => void;
  consumeSuppressedTaskClick?: () => boolean;
  onSetMatterDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onCompleteMatters?: (rootTaskIds: readonly string[]) => Promise<void> | void;
  onRequestWaitMatter?: (matter: MatterSummary) => void;
  onMoveMatterToProject?: (matterId: string, projectId: string | null) => Promise<void> | void;
  onRenameMatter?: (matterId: string, title: string) => Promise<void> | void;
  onDeleteMatter?: (matter: MatterSummary) => void;
  onCreateProject?: () => void;
  onCreateProjectForMatter?: (matterId: string) => void;
}) {
  const { tr } = useI18n();
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [railPopup, setRailPopup] = useState<TaskRailPopup | null>(null);
  const closeRailPopup = useCallback(() => setRailPopup(null), []);
  const [renamingMatter, setRenamingMatter] = useState<{ matterId: string; value: string; original: string } | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCommitLockRef = useRef(false);
  const renameImeGuardRef = useRef(createImeCompositionGuard());
  const previewIdPrefix = useId();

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

  const runCompleteAutomatedMatters = async (matterIds: readonly string[]) => {
    if ((!onCompleteMatters && !onSetMatterDisposition) || busyActionKey || matterIds.length === 0) return;
    const key = matterIds.length === 1 ? `auto:${matterIds[0]}:closed` : "batch:automated:closed";
    setBusyActionKey(key);
    try {
      if (onCompleteMatters) {
        await onCompleteMatters(matterIds);
      } else if (onSetMatterDisposition) {
        for (const id of matterIds) {
          await onSetMatterDisposition(id, "closed");
        }
      }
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

  const taskMenuOptions = (matter: MatterSummary, state = resolveMatterInteractionState(matter)) => {
    const canMove = Boolean(
      onMoveMatterToProject && (activeProjects.length > 0 || matter.task.projectId || canCreateProjectFromPicker),
    );
    const setupPending = isPartnerSetupPending(matter);
    const canComplete = !setupPending && canMarkMatterComplete(state);
    const canShelve = !setupPending && canShelveMatter(state);
    const canResume = !setupPending && state === "waiting";
    const canReopen = !setupPending && state === "closed";
    const hasLeading = Boolean(
      onRenameMatter
      || (onRequestWaitMatter && (canShelve || canResume))
      || (onSetMatterDisposition && (canComplete || canShelve || canResume || canReopen)),
    );
    return { canMove, canComplete, canShelve, canResume, canReopen, hasLeading };
  };

  const renderMatterItemWithOptions = (
    matter: MatterSummary,
    opts?: { hideProjectLabel?: boolean; compactTree?: boolean },
  ) => {
    const project = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const rowProject = opts?.hideProjectLabel ? undefined : (effectiveProjectFilter === "all" ? project : undefined);
    const state = resolveMatterInteractionState(matter);
    const needsAttentionBold = state === "awaiting_approval" || isMatterUnseen(matter);
    const isSelected = selectedMatterId === matter.task.id;
    const { canMove, hasLeading } = taskMenuOptions(matter, state);
    const hasMenu = canMove || hasLeading || Boolean(onDeleteMatter);
    const isMenuOpen = railPopup?.matterId === matter.task.id;
    const isDraggingRow = draggingMatterId === matter.task.id;

    const sidebarStatus = resolveMatterSidebarStatus(matter);
    const statusTag = sidebarStatus.railTag;
    const attention = matterAttention(matter, pendingApprovalsByMatter.get(matter.task.id));

    const subtitleText = (() => {
      if (attention) return attention.text;
      if (state === "waiting") {
        return formatWaitingSummary(matter.waitingMeta, mattersById);
      }
      if (sidebarStatus.backgroundActivity === "subagent") {
        const wakeSubagents = (matter.activeAsyncSubagents ?? []).filter((s) => s.wakeOnComplete);
        if (wakeSubagents.length === 1) {
          const only = wakeSubagents[0]!;
          return tr("{engine} 子代理：{title}（完成后自动续跑）", "{engine} sub-agent: {title} (auto-resumes when done)", {
            engine: only.providerName,
            title: only.title,
          });
        }
        if (wakeSubagents.length > 1) {
          return tr("后台执行 {count} 个子代理（完成后自动续跑）", "Running {count} sub-agents (auto-resumes when done)", {
            count: wakeSubagents.length,
          });
        }
      }
      if (sidebarStatus.backgroundActivity === "command") {
        const wakeAsync = (matter.activeAsyncCommands ?? []).filter((c) => c.wakeOnComplete);
        if (wakeAsync.length > 0) {
          return wakeAsync.length === 1
            ? tr("后台执行：{label}（完成后自动续跑）", "Running in background: {label} (auto-resumes when done)", { label: wakeAsync[0]!.label })
            : tr("后台执行 {count} 项命令（完成后自动续跑）", "Running {count} background commands (auto-resumes when done)", { count: wakeAsync.length });
        }
      }
      if (sidebarStatus.backgroundActivity === "wakeup") {
        const wakeWatches = (matter.activeWakeupWatches ?? []).filter((w) => w.status === "active");
        if (wakeWatches.length > 0) {
          return wakeWatches.length === 1
            ? tr("等待唤醒：{label}（命中后自动续跑）", "Waiting to wake: {label} (auto-resumes on match)", { label: wakeWatches[0]!.label })
            : tr("等待唤醒 {count} 项监听（命中后自动续跑）", "Waiting on {count} watches (auto-resumes on match)", { count: wakeWatches.length });
        }
      }
      if (state === "closed" && matter.artifactCount > 0) {
        return tr(
          "{count} 产物",
          matter.artifactCount === 1 ? "{count} artifact" : "{count} artifacts",
          { count: matter.artifactCount },
        );
      }
      return state === "in_progress" && matter.hasActiveTaskWork ? "" : getMatterCurrentStateLine(matter);
    })();

    const isRenamingRow = renamingMatter?.matterId === matter.task.id;
    const previewId = railPopup || draggingMatterId || isRenamingRow ? undefined : `${previewIdPrefix}-${matter.task.id}`;
    const timestamp = <span className="pp-task-rail-time">{formatShortTime(matter.lastDeliveredAt ?? matter.task.updatedAt)}</span>;
    const isCollapsedAutomatedRow = isCollapsedAutomationMatter(matter);
    const previewQuickAction: TaskRailPreviewAction | undefined = (() => {
      if (!isCollapsedAutomatedRow) return undefined;
      if (state === "needs_review" && canMarkMatterComplete(state) && !isPartnerSetupPending(matter) && (onCompleteMatters || onSetMatterDisposition)) {
        return {
          label: tr("确认完成", "Mark complete"),
          busy: Boolean(busyActionKey),
          onClick: () => { void runCompleteAutomatedMatters([matter.task.id]); },
        };
      }
      if (state === "awaiting_approval" && !isSelected) {
        return {
          label: tr("前往确认", "Review decision"),
          tone: "warn",
          onClick: () => onSelectMatterItem(matter.task.id),
        };
      }
      return undefined;
    })();
    const previewSecondaryAction: TaskRailPreviewAction | undefined = (
      isCollapsedAutomatedRow && previewQuickAction && state === "needs_review" && !isSelected
    ) ? {
      label: tr("打开查看", "Open"),
      onClick: () => onSelectMatterItem(matter.task.id),
    } : undefined;

    const isCompactTree = Boolean(opts?.compactTree);
    const compactStatusId = isCompactTree ? `${previewIdPrefix}-${matter.task.id}-status` : undefined;
    const titleDescribedBy = [compactStatusId, previewId].filter(Boolean).join(" ") || undefined;
    const trailingSlot = isCompactTree && state !== "closed"
      ? (
        <span
          className="pp-unified-task-status"
          data-tone={sidebarStatus.iconTone}
          title={hasMenu ? undefined : sidebarStatus.statusLabel}
          aria-hidden="true"
        >
          <MatterStatusGlyph kind={sidebarStatus.iconKind} />
        </span>
      )
      : timestamp;

    return (
      <div
        key={matter.task.id}
        className={isCompactTree ? "pp-task-rail-item pp-unified-tree-task keyline-tooltip-anchor" : "pp-task-rail-item keyline-tooltip-anchor"}
        data-placement="right"
        role="group"
        aria-label={matter.task.title}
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
          onSelectMatterItem(matter.task.id);
        }}
        onContextMenu={(e) => {
          if (isRenamingRow || !hasMenu) return;
          e.preventDefault();
          setRailPopup({ kind: "menu", matterId: matter.task.id, anchorPoint: { x: e.clientX, y: e.clientY } });
        }}
      >
        {!isCompactTree && (
          <span className="pp-task-rail-glyph" aria-hidden="true">
            <MatterStatusGlyph kind={sidebarStatus.iconKind} />
          </span>
        )}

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
              <span
                className="pp-task-rail-title"
                role="button"
                tabIndex={0}
                aria-describedby={titleDescribedBy}
                aria-current={isSelected || undefined}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectMatterItem(matter.task.id);
                  }
                }}
              >{matter.task.title}</span>
            )}
            {!isRenamingRow && (hasMenu ? (
              <button
                type="button"
                className="pp-task-rail-more"
                data-no-task-drag="true"
                aria-label={tr("更多任务操作：{title}", "More task actions: {title}", { title: matter.task.title })}
                aria-haspopup="menu"
                aria-expanded={isMenuOpen && railPopup.kind === "menu"}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  const anchorEl = e.currentTarget;
                  setRailPopup((current) => current?.anchorEl === anchorEl
                    ? null
                    : { kind: "menu", matterId: matter.task.id, anchorEl });
                }}
              >
                {trailingSlot}
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3.5" cy="8" r="1.2" />
                  <circle cx="8" cy="8" r="1.2" />
                  <circle cx="12.5" cy="8" r="1.2" />
                </svg>
              </button>
            ) : trailingSlot)}
          </div>
          {isCompactTree && compactStatusId && (
            <span id={compactStatusId} className="pp-sr-only">{sidebarStatus.statusLabel}</span>
          )}
          {!isCompactTree && (
            <span className="pp-task-rail-sub">
              {(matter as { sourceDeviceName?: string; sourceDeviceOffline?: boolean }).sourceDeviceName && (
                <span
                  className="pp-task-rail-tag"
                  data-tone={(matter as { sourceDeviceOffline?: boolean }).sourceDeviceOffline ? "muted" : "neutral"}
                  data-device-tag="true"
                >
                  {(matter as { sourceDeviceOffline?: boolean }).sourceDeviceOffline
                    ? tr("{name} · 离线缓存", "{name} · Cached", {
                        name: (matter as { sourceDeviceName?: string }).sourceDeviceName!,
                      })
                    : (matter as { sourceDeviceName?: string }).sourceDeviceName}
                </span>
              )}
              {rowProject && <TaskProjectLabel project={rowProject} />}
              {statusTag && (
                <span className="pp-task-rail-tag" data-tone={statusTag.tone}>{statusTag.label}</span>
              )}
              <span className="pp-task-rail-meta-text">{subtitleText}</span>
            </span>
          )}
        </div>
        {previewId && (
          <TaskRailPreview
            id={previewId}
            matter={matter}
            project={project}
            subtitle={subtitleText}
            quickAction={previewQuickAction}
            secondaryAction={previewSecondaryAction}
            agentsById={agentsById}
            providersById={providersById}
          />
        )}
      </div>
    );
  };

  const railPopupNode = (() => {
    if (!railPopup) return null;
    const ctxMatter = mattersById.get(railPopup.matterId);
    if (!ctxMatter) return null;
    const { kind, anchorEl, anchorPoint } = railPopup;
    if (kind !== "menu") {
      if (!onSetMatterDisposition) return null;
      return (
        <TaskActionConfirmPopover
          open
          kind={kind}
          isActive={isActiveMatterPhase(ctxMatter.matterPhase)}
          taskTitle={ctxMatter.task.title}
          anchorEl={anchorEl}
          anchorPoint={anchorPoint}
          busy={Boolean(busyActionKey)}
          onConfirm={() => runQuickDisposition(ctxMatter.task.id,
            kind === "shelve" ? "waiting" : kind === "complete" ? "closed" : "needs_action")}
          onSecondaryAction={kind === "shelve" && onRequestWaitMatter
            ? () => onRequestWaitMatter(ctxMatter)
            : undefined}
          onClose={closeRailPopup}
        />
      );
    }
    const { canMove, canComplete, canShelve, canResume, canReopen, hasLeading } = taskMenuOptions(ctxMatter);
    const confirmAction = (action: Exclude<TaskRailPopup["kind"], "menu">) => {
      setRailPopup({ ...railPopup, kind: action });
    };
    const leadingActions = (
      <>
        {canComplete && onSetMatterDisposition && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => confirmAction("complete")}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m3.5 8.5 3 3 6-6.5" />
            </svg>
            <span className="pp-task-filter-label">{tr("标记完成", "Mark complete")}</span>
          </button>
        )}
        {canShelve && onSetMatterDisposition && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => confirmAction("shelve")}
          >
            <PauseCircleGlyph size={13} />
            <span className="pp-task-filter-label">{tr("搁置任务", "Shelve task")}</span>
          </button>
        )}
        {canShelve && !onSetMatterDisposition && onRequestWaitMatter && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => {
              closeRailPopup();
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
        {canResume && onSetMatterDisposition && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => confirmAction("resume")}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5.5 3.6 12.2 8l-6.7 4.4V3.6Z" />
            </svg>
            <span className="pp-task-filter-label">{tr("恢复处理", "Resume task")}</span>
          </button>
        )}
        {canResume && onRequestWaitMatter && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => {
              closeRailPopup();
              onRequestWaitMatter(ctxMatter);
            }}
          >
            <PauseCircleGlyph size={13} />
            <span className="pp-task-filter-label">{tr("修改搁置条件", "Edit shelve condition")}</span>
          </button>
        )}
        {canReopen && onSetMatterDisposition && (
          <button
            type="button"
            className="pp-task-filter-item"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => confirmAction("reopen")}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3.2 7.5A4.8 4.8 0 1 1 4.6 11" />
              <path d="M3.2 4.1v3.4h3.4" />
            </svg>
            <span className="pp-task-filter-label">{tr("重新打开", "Reopen")}</span>
          </button>
        )}
        {onRenameMatter && (
          <button
            type="button"
            className="pp-task-filter-item pp-task-rail-rename"
            role="menuitem"
            disabled={Boolean(busyActionKey)}
            onClick={() => {
              closeRailPopup();
              startRenameMatter(ctxMatter);
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L6.2 12l-3.1.9.9-3.1 7.3-7.3Z" />
            </svg>
            <span className="pp-task-filter-label">{tr("重命名", "Rename")}</span>
          </button>
        )}
      </>
    );
    const trailingActions = onDeleteMatter ? (
      <button
        type="button"
        className="pp-task-filter-item pp-task-move-destructive"
        role="menuitem"
        disabled={Boolean(busyActionKey)}
        onClick={() => {
          closeRailPopup();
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
        key={ctxMatter.task.id}
        anchorEl={anchorEl}
        anchorPoint={anchorPoint}
        ariaLabel={tr("任务操作：{title}", "Task actions: {title}", { title: ctxMatter.task.title })}
        sectionTitle={tr("移动到项目", "Move to project")}
        currentProjectId={canMove ? (ctxMatter.task.projectId ?? null) : null}
        projects={canMove ? projects : []}
        busy={Boolean(busyActionKey)}
        leadingActions={hasLeading ? leadingActions : undefined}
        trailingActions={trailingActions}
        onSelectProject={(projectId) => {
          if (!canMove) return;
          void runQuickMoveProject(ctxMatter.task.id, projectId);
        }}
        onCreateProject={
          canMove
            ? (onCreateProjectForMatter
              ? () => onCreateProjectForMatter(ctxMatter.task.id)
              : onCreateProject)
            : undefined
        }
        onClose={closeRailPopup}
      />
    );
  })();

  return {
    busyActionKey,
    previewIdPrefix,
    runCompleteAutomatedMatters,
    renderMatterItemWithOptions,
    railPopupNode,
  };
}

export const UnifiedSidebarTasksTree = memo(function UnifiedSidebarTasksTree({
  matters,
  providersById,
  projects = [],
  agents,
  channels = [],
  sideChatChannels = [],
  externalChannelLinks = [],
  inboxItems = [],
  approvals,
  activeMatterId = null,
  activeExternalItemId = null,
  activeSpaceStageProjectId = null,
  agentFilter = "all",
  onAgentFilterChange,
  projectFilter = "all",
  onProjectFilterChange,
  taskDropHoverProjectId = null,
  draggingTaskCurrentProjectId = null,
  draggingMatterId = null,
  onTaskRowPointerDown,
  consumeSuppressedTaskClick,
  onSelectMatter,
  onSelectExternalItem,
  onOpenMatterXray,
  onCreateProject,
  onCreateProjectForMatter,
  onEditProject,
  onToggleProjectArchived,
  onSetMatterDisposition,
  onCompleteMatters,
  onRequestWaitMatter,
  onMoveMatterToProject,
  onRenameMatter,
  onDeleteMatter,
  onCreateTask,
}: {
  matters: MatterSummary[];
  providersById?: ReadonlyMap<string, RuntimeProviderRecord>;
  projects?: TaskProject[];
  agents: AgentProfile[];
  channels?: Channel[];
  sideChatChannels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  inboxItems?: InboxItem[];
  approvals: ApprovalRequest[];
  activeMatterId?: string | null;
  activeExternalItemId?: string | null;
  activeSpaceStageProjectId?: string | null;
  agentFilter?: string;
  onAgentFilterChange?: (agentId: string) => void;
  projectFilter?: string;
  onProjectFilterChange?: (projectId: string) => void;
  taskDropHoverProjectId?: string | null;
  draggingTaskCurrentProjectId?: string | null;
  draggingMatterId?: string | null;
  onTaskRowPointerDown?: (matter: DraggingTaskPayload, event: ReactPointerEvent<HTMLElement>) => void;
  consumeSuppressedTaskClick?: () => boolean;
  onSelectMatter: (rootTaskId: string) => void;
  onSelectExternalItem: (itemId: string) => void;
  onOpenMatterXray: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string; artifactId?: string; queueIds?: string[]; sideChatChannelId?: string }) => void;
  onCreateProject?: () => void;
  onCreateProjectForMatter?: (matterId: string) => void;
  onEditProject?: (project: TaskProject) => void;
  onToggleProjectArchived?: (project: TaskProject) => Promise<void> | void;
  onSetMatterDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onCompleteMatters?: (rootTaskIds: readonly string[]) => Promise<void> | void;
  onRequestWaitMatter?: (matter: MatterSummary) => void;
  onMoveMatterToProject?: (matterId: string, projectId: string | null) => Promise<void> | void;
  onRenameMatter?: (matterId: string, title: string) => Promise<void> | void;
  onDeleteMatter?: (matter: MatterSummary) => void;
  onCreateTask: (assigneeId?: string, projectId?: string) => void;
}) {
  const { tr, locale } = useI18n();
  const [localAgentFilter, setLocalAgentFilter] = useState<string>("all");
  const [localProjectFilter, setLocalProjectFilter] = useState<string>("all");
  const [sourceFilter, setSourceFilter] = useState<TaskRailSourceFilter>("all");
  const taskSearchRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const [expandedSpaceOverrides, setExpandedSpaceOverrides] = useState<Record<string, boolean>>(() => readExpandedSpaceMap());
  const [spaceWaitingOpen, setSpaceWaitingOpen] = useState<Record<string, boolean>>({});
  const [spaceClosedOpen, setSpaceClosedOpen] = useState<Record<string, boolean>>({});
  const [unassignedGroupOpen, setUnassignedGroupOpen] = useState<boolean | null>(null);
  const [unifiedArchivedOpen, setUnifiedArchivedOpen] = useState(false);

  const toggleUnifiedSpaceExpanded = useCallback((projectId: string, currentlyExpanded: boolean) => {
    setExpandedSpaceOverrides((prev) => {
      const next = { ...prev, [projectId]: !currentlyExpanded };
      writeExpandedSpaceMap(next);
      return next;
    });
  }, []);

  const currentAgentFilter = onAgentFilterChange ? agentFilter : localAgentFilter;
  const setCurrentAgentFilter = onAgentFilterChange ?? setLocalAgentFilter;
  const currentProjectFilter = onProjectFilterChange ? projectFilter : localProjectFilter;
  const setCurrentProjectFilter = onProjectFilterChange ?? setLocalProjectFilter;

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const channelsById = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const c of channels) map.set(c.id, c);
    for (const sc of sideChatChannels) map.set(sc.id, sc);
    return map;
  }, [channels, sideChatChannels]);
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

  const effectiveAgentFilter = currentAgentFilter !== "all" && activeAgents.some((a) => a.id === currentAgentFilter)
    ? currentAgentFilter
    : "all";
  const activeFilterAgent = effectiveAgentFilter !== "all" ? agentsById.get(effectiveAgentFilter) : undefined;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const standardMatters = useMemo(
    () => matters.filter((m) => m.task.matterRole !== "global_lobby"),
    [matters],
  );
  const pendingApprovalsByMatter = useMemo(() => pendingByMatter(approvals), [approvals]);
  const agentScopedMatters = useMemo(() => {
    let list = standardMatters;
    if (effectiveAgentFilter !== "all") {
      list = list.filter(
        (m) => m.ownerAgentId === effectiveAgentFilter || m.collaboratorIds.includes(effectiveAgentFilter),
      );
    }
    if (sourceFilter === "manual") {
      list = list.filter((m) => !isCollapsedAutomationMatter(m));
    } else if (sourceFilter === "automated") {
      list = list.filter((m) => isAutomatedMatter(m));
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
          || matterAttention(m, pendingApprovalsByMatter.get(m.task.id))?.text.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
          || ownerName.toLowerCase().includes(normalizedQuery)
        );
      });
    }
    return list;
  }, [standardMatters, effectiveAgentFilter, sourceFilter, normalizedQuery, projectsById, agentsById, pendingApprovalsByMatter, locale]);

  const railPartition = useMemo(
    () => partitionTaskRailMatters(agentScopedMatters),
    [agentScopedMatters],
  );
  const waitingMatters = railPartition.waiting;

  const externalPendingInboxItems = useMemo(
    () => selectExternalPendingInboxItems(inboxItems, matters),
    [inboxItems, matters],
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
        || resolveInboxItemSource(item, {
          channelsById, externalChannelLinksById, mattersById, agentsById,
        }).fullLabel.toLowerCase().includes(normalizedQuery)
      ));
    }
    return list;
  }, [externalPendingInboxItems, effectiveAgentFilter, normalizedQuery, channelsById, externalChannelLinksById, mattersById, agentsById, locale]);

  const activeRailSplit = useMemo(
    () => splitTaskRailActiveMatters(railPartition.activeOrdered),
    [railPartition.activeOrdered],
  );
  const primaryActiveMatters = sourceFilter === "automated"
    ? railPartition.activeOrdered
    : activeRailSplit.primary;
  const closedMatters = useMemo(() => {
    if (sourceFilter !== "all") return railPartition.closed;
    return railPartition.closed.filter((m) => !isCollapsedAutomationMatter(m));
  }, [railPartition.closed, sourceFilter]);

  const projectNavActivity = useMemo(
    () => computeProjectNavActivityMap(matters),
    [matters],
  );
  const unifiedPartitions = useMemo(
    () => partitionMattersForUnifiedTree({
      projects,
      primaryActiveMatters,
      waitingMatters,
      closedMatters,
    }),
    [projects, primaryActiveMatters, waitingMatters, closedMatters],
  );
  const defaultExpandedProjectId = useMemo(() => {
    if (selectedProject && !selectedProject.archived) return selectedProject.id;
    const firstActiveSpace = activeProjects.find((p) => (unifiedPartitions.byProjectId.get(p.id)?.active.length ?? 0) > 0);
    return firstActiveSpace?.id ?? activeProjects[0]?.id ?? null;
  }, [unifiedPartitions, selectedProject, activeProjects]);

  const totalVisibleTasks = scopedExternalPending.length
    + primaryActiveMatters.length
    + waitingMatters.length
    + closedMatters.length;

  const prevActiveMatterIdRef = useRef<string | null>(activeMatterId);
  useEffect(() => {
    if (!activeMatterId || activeMatterId === prevActiveMatterIdRef.current) {
      return;
    }
    prevActiveMatterIdRef.current = activeMatterId;
    if (
      mattersById.has(activeMatterId)
      && !agentScopedMatters.some((m) => m.task.id === activeMatterId)
    ) {
      if (searchQuery) setSearchQuery("");
      if (sourceFilter !== "all") setSourceFilter("all");
    }
    const m = mattersById.get(activeMatterId);
    const mState = m ? resolveMatterInteractionState(m) : null;
    if (mState === "closed") {
      const bucketKey = m?.task.projectId && projectsById.has(m.task.projectId)
        ? m.task.projectId
        : "__unassigned__";
      if (bucketKey === "__unassigned__") setUnassignedGroupOpen(true);
      setSpaceClosedOpen((prev) => (prev[bucketKey] ? prev : { ...prev, [bucketKey]: true }));
    } else if (mState === "waiting") {
      const bucketKey = m?.task.projectId && projectsById.has(m.task.projectId)
        ? m.task.projectId
        : "__unassigned__";
      if (bucketKey === "__unassigned__") setUnassignedGroupOpen(true);
      setSpaceWaitingOpen((prev) => (prev[bucketKey] ? prev : { ...prev, [bucketKey]: true }));
    }
    if (m?.task.projectId && projectsById.has(m.task.projectId)) {
      const targetPid = m.task.projectId;
      if (archivedProjectIds.has(targetPid)) {
        setUnifiedArchivedOpen(true);
      }
      setExpandedSpaceOverrides((prev) => {
        if (prev[targetPid] !== false) return prev;
        const next = { ...prev, [targetPid]: true };
        writeExpandedSpaceMap(next);
        return next;
      });
    } else if (m) {
      setUnassignedGroupOpen((prev) => (prev === false ? true : prev));
    }
  }, [activeMatterId, mattersById, agentScopedMatters, searchQuery, sourceFilter, projectsById, archivedProjectIds]);

  const handleSelectMatterItem = (matterId: string) => {
    const target = mattersById.get(matterId);
    const nextProj = target?.task.projectId && projectsById.has(target.task.projectId)
      ? target.task.projectId
      : "all";
    if (nextProj !== effectiveProjectFilter) {
      setCurrentProjectFilter(nextProj);
    }
    onSelectMatter(matterId);
  };

  const handleSelectExternalItem = (itemId: string) => {
    const matched = scopedExternalPending.find((item) => item.id === itemId);
    if (matched) {
      const source = resolveInboxItemSource(matched, {
        channelsById,
        externalChannelLinksById,
        mattersById,
        agentsById,
      });
      if (source.kind === "side_chat" && source.target?.type === "task") {
        onOpenMatterXray(source.target.rootTaskId, {
          ...(source.target.sideChatChannelId ? { sideChatChannelId: source.target.sideChatChannelId } : {}),
          ...(source.target.approvalId ? { approvalId: source.target.approvalId } : {}),
          ...(source.target.documentId ? { documentId: source.target.documentId } : {}),
        });
        return;
      }
    }
    onSelectExternalItem(itemId);
  };

  const {
    previewIdPrefix,
    renderMatterItemWithOptions,
    railPopupNode,
  } = useTaskRailRowKit({
    projects,
    activeProjects,
    projectsById,
    agentsById,
    mattersById,
    providersById,
    pendingApprovalsByMatter,
    effectiveProjectFilter,
    selectedMatterId: activeMatterId,
    draggingMatterId,
    onSelectMatterItem: handleSelectMatterItem,
    onTaskRowPointerDown,
    consumeSuppressedTaskClick,
    onSetMatterDisposition,
    onCompleteMatters,
    onRequestWaitMatter,
    onMoveMatterToProject,
    onRenameMatter,
    onDeleteMatter,
    onCreateProject,
    onCreateProjectForMatter,
  });

  const renderUnifiedMatterItem = (matter: MatterSummary) =>
    renderMatterItemWithOptions(matter, { hideProjectLabel: true, compactTree: true });

  const activeFilterChips = useMemo(
    () => buildTaskRailFilterChips({
      projectFilter: effectiveProjectFilter,
      agentFilter: effectiveAgentFilter,
      sourceFilter,
      selectedProject,
      activeFilterAgent,
      hideProjectChip: true,
    }),
    [activeFilterAgent, effectiveAgentFilter, effectiveProjectFilter, selectedProject, sourceFilter, locale],
  );

  const renderUnifiedExternalPendingItem = (item: InboxItem) => {
    const isSelected = activeExternalItemId === item.id;
    const source = resolveInboxItemSource(item, {
      channelsById,
      externalChannelLinksById,
      mattersById,
      agentsById,
    });
    const decisionLabel = tr("待确认", "Needs Decision");
    return (
      <div
        key={item.id}
        className="pp-task-rail-item pp-unified-tree-task"
        role="button"
        tabIndex={0}
        aria-selected={isSelected}
        aria-label={`${item.title} · ${decisionLabel} · ${source.fullLabel}`}
        data-selected={isSelected || undefined}
        data-unseen="true"
        title={`${item.title} · ${source.fullLabel}`}
        onClick={() => handleSelectExternalItem(item.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelectExternalItem(item.id);
          }
        }}
      >
        <div className="pp-task-rail-copy">
          <div className="pp-task-rail-top">
            <span className="pp-task-rail-title">{item.title}</span>
            <span
              className="pp-unified-task-status"
              data-tone="warn"
              aria-hidden="true"
            >
              <MatterStatusGlyph kind="decision" />
            </span>
          </div>
        </div>
      </div>
    );
  };

  const renderUnifiedSpaceNode = (proj: TaskProject, archived: boolean) => {
    const bucket = unifiedPartitions.byProjectId.get(proj.id) ?? { active: [], waiting: [], closed: [] };
    const totalMatches = bucket.active.length + bucket.waiting.length + bucket.closed.length;
    const isSearching = Boolean(normalizedQuery || effectiveAgentFilter !== "all" || sourceFilter !== "all");
    if (isSearching && totalMatches === 0) return null;

    const containsSelectedMatter = Boolean(
      activeMatterId && (
        bucket.active.some((m) => m.task.id === activeMatterId)
        || bucket.waiting.some((m) => m.task.id === activeMatterId)
        || bucket.closed.some((m) => m.task.id === activeMatterId)
      ),
    );
    const isSelectedSpaceStage = activeSpaceStageProjectId === proj.id;
    const hasExpandableChildren = (archived && Boolean(onToggleProjectArchived)) || totalMatches > 0;
    const isExpanded = hasExpandableChildren && resolveUnifiedSpaceExpanded({
      projectId: proj.id,
      overrideMap: expandedSpaceOverrides,
      isSearching,
      totalMatchesInSpace: totalMatches,
      containsSelectedMatter,
      isSelectedSpaceStage,
      defaultExpandedProjectId: archived ? null : defaultExpandedProjectId,
    });

    const activity = projectNavActivity.get(proj.id);
    const dotStatus = activity?.tone ?? "idle";
    const showSpaceStatusDot = dotStatus !== "idle" && dotStatus !== "done";
    const statusSummary = formatProjectNavStatusSummary(activity);
    const linkedCount = proj.contextScopeMode === "linked"
      ? (proj.linkedProjectIds?.length ?? 0) + (proj.linkedChannelIds?.length ?? 0)
      : 0;
    const spaceMetaSummary = [
      archived ? tr("已归档", "Archived") : "",
      statusSummary,
      linkedCount > 0 ? tr("关联 {count} 个只读来源", "{count} linked read-only sources", { count: linkedCount }) : "",
    ].filter(Boolean).join(" · ");
    const spaceStatusId = spaceMetaSummary ? `${previewIdPrefix}-space-${proj.id}-status` : undefined;

    const isTaskDropHovered = !archived && taskDropHoverProjectId === proj.id;
    const isTaskDropTarget = isTaskDropHovered
      && !isSameTaskProject(draggingTaskCurrentProjectId, proj.id);
    const isTaskDropCurrent = isTaskDropHovered && !isTaskDropTarget;

    const waitingExpanded = isSearching
      ? bucket.waiting.length > 0
      : Boolean(spaceWaitingOpen[proj.id]);
    const closedExpanded = isSearching
      ? bucket.closed.length > 0
      : Boolean(spaceClosedOpen[proj.id]);

    const spaceTriggerTitle = [
      archived ? tr("已归档", "Archived") : "",
      proj.name,
      statusSummary,
      linkedCount > 0 ? tr("关联 {count} 个只读来源", "{count} linked read-only sources", { count: linkedCount }) : "",
    ].filter(Boolean).join(" · ");

    const hasTrailingMeta = linkedCount > 0 || bucket.active.length > 0 || showSpaceStatusDot;
    const spaceTriggerContent = (
      <>
        <svg
          className="pp-unified-space-chevron"
          data-expanded={isExpanded || undefined}
          data-empty={!hasExpandableChildren || undefined}
          width="10"
          height="10"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
        </svg>
        {proj.icon && proj.icon !== "📁" && proj.icon !== "folder" && (
          <span className="pp-unified-space-emoji" aria-hidden="true">{proj.icon}</span>
        )}
        <span className="pp-unified-space-name">{proj.name}</span>
        {hasTrailingMeta && (
          <span className="pp-unified-space-trailing" aria-hidden="true">
            {linkedCount > 0 && (
              <span className="pp-unified-space-linked">↗{linkedCount}</span>
            )}
            {bucket.active.length > 0 && (
              <span className="pp-unified-space-count">{bucket.active.length}</span>
            )}
            {showSpaceStatusDot && (
              <span className="pp-unified-space-status" data-status={dotStatus}>
                <span className="pp-project-nav-dot" data-status={dotStatus} />
              </span>
            )}
          </span>
        )}
      </>
    );

    return (
      <div
        key={proj.id}
        className="pp-unified-space-node"
        data-expanded={isExpanded || undefined}
        data-archived={archived || undefined}
        data-empty={!hasExpandableChildren || undefined}
        data-active-branch={(containsSelectedMatter || isSelectedSpaceStage) || undefined}
      >
        <div
          className="pp-unified-space-head"
          data-project-drop-id={archived ? undefined : proj.id}
          data-drop-target={isTaskDropTarget || undefined}
          data-drop-current={isTaskDropCurrent || undefined}
        >
          {spaceStatusId && (
            <span id={spaceStatusId} className="pp-sr-only">{spaceMetaSummary}</span>
          )}
          {hasExpandableChildren ? (
            <button
              type="button"
              className="pp-unified-space-trigger"
              aria-expanded={isExpanded}
              aria-describedby={spaceStatusId}
              title={spaceTriggerTitle}
              onClick={() => toggleUnifiedSpaceExpanded(proj.id, isExpanded)}
            >
              {spaceTriggerContent}
            </button>
          ) : (
            <div
              className="pp-unified-space-trigger"
              data-empty="true"
              title={spaceTriggerTitle}
            >
              {spaceTriggerContent}
            </div>
          )}

          <div className="pp-unified-space-actions">
            {onEditProject && (
              <Tooltip
                content={tr("空间设置 · {name}", "Space Settings · {name}", { name: proj.name })}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-unified-space-act-btn"
                    aria-label={tr("编辑空间 {name}", "Edit Space {name}", { name: proj.name })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditProject(proj);
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                )}
              />
            )}
            {!archived && (
              <Tooltip
                content={tr("在「{name}」新建任务", "New task in \"{name}\"", { name: proj.name })}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-unified-space-act-btn"
                    aria-label={tr("在「{name}」新建任务", "New task in \"{name}\"", { name: proj.name })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCreateTask(activeFilterAgent?.id, proj.id);
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                      <path d="M8 3.2v9.6M3.2 8h9.6" />
                    </svg>
                  </button>
                )}
              />
            )}
          </div>
        </div>

        {isExpanded && (
          <div className="pp-unified-space-children">
            {archived && onToggleProjectArchived && (
              <div className="pp-unified-archived-restore">
                <span>{tr("已归档空间", "Archived space")}</span>
                <button
                  type="button"
                  className="pp-text-link"
                  onClick={() => { void onToggleProjectArchived(proj); }}
                >
                  {tr("恢复", "Restore")}
                </button>
              </div>
            )}

            {bucket.active.length > 0 && (
              <div className="pp-unified-task-list">
                {bucket.active.map(renderUnifiedMatterItem)}
              </div>
            )}

            {bucket.waiting.length > 0 && (
              <div className="pp-unified-folded-group">
                <button
                  type="button"
                  className="pp-unified-folded-toggle"
                  aria-expanded={waitingExpanded}
                  onClick={() => setSpaceWaitingOpen((prev) => ({ ...prev, [proj.id]: !waitingExpanded }))}
                >
                  <svg className="pp-unified-space-chevron" data-expanded={waitingExpanded || undefined} width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>{tr("已搁置", "Shelved")}</span>
                  <span className="pp-unified-folded-count">{bucket.waiting.length}</span>
                </button>
                {waitingExpanded && (
                  <div className="pp-unified-task-list">
                    {bucket.waiting.map(renderUnifiedMatterItem)}
                  </div>
                )}
              </div>
            )}

            {bucket.closed.length > 0 && (
              <div className="pp-unified-folded-group">
                <button
                  type="button"
                  className="pp-unified-folded-toggle"
                  aria-expanded={closedExpanded}
                  onClick={() => setSpaceClosedOpen((prev) => ({ ...prev, [proj.id]: !closedExpanded }))}
                >
                  <svg className="pp-unified-space-chevron" data-expanded={closedExpanded || undefined} width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>{tr("已完成", "Completed")}</span>
                  <span className="pp-unified-folded-count">{bucket.closed.length}</span>
                </button>
                {closedExpanded && (
                  <div className="pp-unified-task-list">
                    {bucket.closed.map(renderUnifiedMatterItem)}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="pp-unified-tasks-wrap" aria-label={tr("空间与任务列表", "Spaces and Tasks")}>
      <div className="pp-unified-search-bar">
        <div className="pp-task-rail-search-row">
          <label className="pp-chat-search">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <circle cx="7.2" cy="7.2" r="4.6" />
              <path d="m10.7 10.7 2.8 2.8" />
            </svg>
            <input
              type="text"
              ref={taskSearchRef}
              value={searchQuery}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing || !searchQuery) return;
                event.preventDefault();
                event.stopPropagation();
                setSearchQuery("");
              }}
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
                  onClick={() => {
                    setSearchQuery("");
                    taskSearchRef.current?.focus();
                  }}
                >
                  ×
                </button>
              )} />
            )}
          </label>

          <TaskRailFilterPopover
            projectFilter={effectiveProjectFilter}
            agentFilter={effectiveAgentFilter}
            sourceFilter={sourceFilter}
            activeProjects={activeProjects}
            archivedProjects={archivedProjects}
            activeAgents={activeAgents}
            hideProjectSection
            onProjectFilterChange={setCurrentProjectFilter}
            onAgentFilterChange={setCurrentAgentFilter}
            onSourceFilterChange={setSourceFilter}
            onCreateProject={onCreateProject}
            onEditProject={onEditProject}
          />
        </div>

        {activeFilterChips.length > 0 && (
          <div className="pp-task-rail-active-filters" aria-label={tr("当前生效的筛选条件", "Active filters")}>
            {activeFilterChips.map((chip) => (
              <span key={chip.id} className="pp-task-rail-filter-chip" title={chip.title}>
                <span className="pp-task-rail-filter-chip-label">{chip.label}</span>
                <button
                  type="button"
                  className="pp-task-rail-filter-chip-clear"
                  aria-label={tr("移除筛选 {label}", "Remove filter {label}", { label: chip.label })}
                  onClick={() => {
                    if (chip.id === "source") {
                      setSourceFilter("all");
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
      </div>

      <div className="pp-unified-tree-scroll">
        {totalVisibleTasks === 0 && (Boolean(normalizedQuery) || effectiveAgentFilter !== "all" || sourceFilter !== "all") ? (
          <div className="pp-task-rail-empty">
            <span>{tr("没有匹配的任务", "No matching tasks")}</span>
            <button
              type="button"
              className="pp-text-link"
              onClick={() => {
                setSearchQuery("");
                setCurrentAgentFilter("all");
                setSourceFilter("all");
              }}
            >
              {tr("清空筛选", "Clear filters")}
            </button>
          </div>
        ) : (() => {
          const unassignedBucket = unifiedPartitions.unassigned;
          const unassignedTotal = unassignedBucket.active.length + unassignedBucket.waiting.length + unassignedBucket.closed.length;
          const isSearching = Boolean(normalizedQuery || effectiveAgentFilter !== "all" || sourceFilter !== "all");
          const unassignedContainsSelected = Boolean(
            activeMatterId && (
              unassignedBucket.active.some((m) => m.task.id === activeMatterId)
              || unassignedBucket.waiting.some((m) => m.task.id === activeMatterId)
              || unassignedBucket.closed.some((m) => m.task.id === activeMatterId)
            ),
          );
          const unassignedExpanded = isSearching
            ? unassignedTotal > 0
            : (unassignedGroupOpen ?? (unassignedBucket.active.length > 0 || unassignedContainsSelected));
          const unassignedTopStatus = unassignedBucket.active.length > 0
            ? resolveMatterSidebarStatus(unassignedBucket.active[0])
            : null;
          const unassignedDotStatus = unassignedTopStatus?.statusTone ?? "idle";
          const showUnassignedStatusDot = unassignedDotStatus !== "idle" && unassignedDotStatus !== "done";
          const unassignedStatusId = unassignedTopStatus ? `${previewIdPrefix}-space-unassigned-status` : undefined;
          const unassignedWaitingOpen = isSearching ? unassignedBucket.waiting.length > 0 : Boolean(spaceWaitingOpen["__unassigned__"]);
          const unassignedClosedOpen = isSearching ? unassignedBucket.closed.length > 0 : Boolean(spaceClosedOpen["__unassigned__"]);

          return (
            <>
              {scopedExternalPending.length > 0 && (
                <div className="pp-unified-pending-group">
                  {scopedExternalPending.map(renderUnifiedExternalPendingItem)}
                </div>
              )}

              <div className="pp-unified-spaces-section" data-tour-target="projects" aria-label={tr("工作空间", "Spaces")}>
                <div className="pp-sidebar-section-head">
                  <span className="pp-sidebar-section-title">{tr("空间", "Spaces")}</span>
                  {onCreateProject && (
                    <Tooltip content={tr("新建空间（独立文件夹可选、Wiki 与按需只读关联来源）", "New Space (optional folder, Wiki & on-demand read-only links)")} placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-sidebar-section-add"
                        aria-label={tr("新建空间", "New Space")}
                        onClick={onCreateProject}
                      >
                        +
                      </button>
                    )} />
                  )}
                </div>

                {activeProjects.length === 0 && onCreateProject && (
                  <>
                    <button
                      type="button"
                      className="pp-sidebar-project-empty"
                      onClick={onCreateProject}
                    >
                      <span aria-hidden="true">+</span>
                      <span>{tr("新建空间", "New Space")}</span>
                    </button>
                    {unassignedTotal === 0 && (
                      <p className="pp-sidebar-project-hint">
                        {tr("按业务或流程建干净空间 · 可选绑定文件夹 · 按需关联其他空间", "Clean context per project or workflow · Optional folder · Link peer spaces on demand")}
                      </p>
                    )}
                  </>
                )}

                {(activeProjects.length > 0 || unassignedTotal > 0) && (
                  <div className="pp-unified-space-list">
                    {activeProjects.map((proj) => renderUnifiedSpaceNode(proj, false))}

                    {unassignedTotal > 0 && (
                      <div
                        className="pp-unified-space-node"
                        data-unassigned="true"
                        data-expanded={unassignedExpanded || undefined}
                        data-active-branch={unassignedContainsSelected || undefined}
                      >
                        <div className="pp-unified-space-head">
                          {unassignedStatusId && unassignedTopStatus && (
                            <span id={unassignedStatusId} className="pp-sr-only">{unassignedTopStatus.statusLabel}</span>
                          )}
                          <button
                            type="button"
                            className="pp-unified-space-trigger"
                            aria-expanded={unassignedExpanded}
                            aria-describedby={unassignedStatusId}
                            title={unassignedTopStatus ? `${tr("未分类", "Unassigned")} · ${unassignedTopStatus.statusLabel}` : tr("未分类", "Unassigned")}
                            onClick={() => setUnassignedGroupOpen(!unassignedExpanded)}
                          >
                            <svg
                              className="pp-unified-space-chevron"
                              data-expanded={unassignedExpanded || undefined}
                              width="10"
                              height="10"
                              viewBox="0 0 12 12"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                            </svg>
                            <span className="pp-unified-space-name">{tr("未分类", "Unassigned")}</span>
                            {(unassignedBucket.active.length > 0 || showUnassignedStatusDot) && (
                              <span className="pp-unified-space-trailing" aria-hidden="true">
                                {unassignedBucket.active.length > 0 && (
                                  <span className="pp-unified-space-count">{unassignedBucket.active.length}</span>
                                )}
                                {showUnassignedStatusDot && (
                                  <span className="pp-unified-space-status" data-status={unassignedDotStatus}>
                                    <span className="pp-project-nav-dot" data-status={unassignedDotStatus} />
                                  </span>
                                )}
                              </span>
                            )}
                          </button>

                          <div className="pp-unified-space-actions">
                            <Tooltip
                              content={tr("新建未分类任务", "New unassigned task")}
                              placement="down"
                              renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="pp-unified-space-act-btn"
                                  aria-label={tr("新建未分类任务", "New unassigned task")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onCreateTask(activeFilterAgent?.id, "");
                                  }}
                                >
                                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                                    <path d="M8 3.2v9.6M3.2 8h9.6" />
                                  </svg>
                                </button>
                              )}
                            />
                          </div>
                        </div>

                        {unassignedExpanded && (
                          <div className="pp-unified-space-children">
                            {unassignedBucket.active.length > 0 && (
                              <div className="pp-unified-task-list">
                                {unassignedBucket.active.map(renderUnifiedMatterItem)}
                              </div>
                            )}
                            {unassignedBucket.waiting.length > 0 && (
                              <div className="pp-unified-folded-group">
                                <button
                                  type="button"
                                  className="pp-unified-folded-toggle"
                                  aria-expanded={unassignedWaitingOpen}
                                  onClick={() => setSpaceWaitingOpen((prev) => ({ ...prev, __unassigned__: !unassignedWaitingOpen }))}
                                >
                                  <svg className="pp-unified-space-chevron" data-expanded={unassignedWaitingOpen || undefined} width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                                  </svg>
                                  <span>{tr("已搁置", "Shelved")}</span>
                                  <span className="pp-unified-folded-count">{unassignedBucket.waiting.length}</span>
                                </button>
                                {unassignedWaitingOpen && (
                                  <div className="pp-unified-task-list">
                                    {unassignedBucket.waiting.map(renderUnifiedMatterItem)}
                                  </div>
                                )}
                              </div>
                            )}
                            {unassignedBucket.closed.length > 0 && (
                              <div className="pp-unified-folded-group">
                                <button
                                  type="button"
                                  className="pp-unified-folded-toggle"
                                  aria-expanded={unassignedClosedOpen}
                                  onClick={() => setSpaceClosedOpen((prev) => ({ ...prev, __unassigned__: !unassignedClosedOpen }))}
                                >
                                  <svg className="pp-unified-space-chevron" data-expanded={unassignedClosedOpen || undefined} width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                                  </svg>
                                  <span>{tr("已完成", "Completed")}</span>
                                  <span className="pp-unified-folded-count">{unassignedBucket.closed.length}</span>
                                </button>
                                {unassignedClosedOpen && (
                                  <div className="pp-unified-task-list">
                                    {unassignedBucket.closed.map(renderUnifiedMatterItem)}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {(() => {
                  const visibleArchivedProjects = isSearching
                    ? archivedProjects.filter((proj) => {
                      const b = unifiedPartitions.byProjectId.get(proj.id);
                      return Boolean(b && (b.active.length + b.waiting.length + b.closed.length) > 0);
                    })
                    : archivedProjects;
                  if (visibleArchivedProjects.length === 0) return null;
                  const archivedExpanded = isSearching ? true : unifiedArchivedOpen;
                  return (
                    <div className="pp-sidebar-archived-wrap">
                      <button
                        type="button"
                        className="pp-sidebar-archived-toggle"
                        aria-expanded={archivedExpanded}
                        onClick={() => {
                          if (!isSearching) setUnifiedArchivedOpen((v) => !v);
                        }}
                      >
                        <svg
                          width="9.5"
                          height="9.5"
                          viewBox="0 0 12 12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          style={{ transform: archivedExpanded ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                          aria-hidden="true"
                        >
                          <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                        </svg>
                        <span>{tr("已归档 ({count})", "Archived ({count})", { count: visibleArchivedProjects.length })}</span>
                      </button>
                      {archivedExpanded && (
                        <div className="pp-unified-space-list">
                          {visibleArchivedProjects.map((proj) => renderUnifiedSpaceNode(proj, true))}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </>
          );
        })()}
      </div>
      {railPopupNode}
    </div>
  );
});

export const TasksView = memo(function TasksView({
  matters,
  providersById,
  projects = [],
  playbooks = [],
  agents,
  channels = [],
  sideChatChannels = [],
  externalChannelLinks = [],
  inboxItems = [],
  approvals,
  selectedMatterId = null,
  selectedMatterDetail,
  onSelectMatter,
  showWiki = false,
  onShowWikiChange,
  showShortcuts = false,
  onShowShortcutsChange,
  showSpaceSkills = false,
  onShowSpaceSkillsChange,
  spaceSkillCountByProject,
  onSkillsCatalogChanged,
  wikiRevealRequest = null,
  onConsumeWikiRevealRequest,
  onOpenLink,
  onCreateTaskFromWiki,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onMovePlaybookProject,
  onProjectsChanged,
  projectScopedBySidebar = false,
  sidebarLayoutMode = "dual",
  unifiedSidebarOpen = true,
  onToggleUnifiedSidebar,
  selectedExternalItemId: controlledSelectedExternalItemId,
  onSelectedExternalItemIdChange,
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
  onCompleteMatters,
  onRequestWaitMatter,
  onMoveMatterToProject,
  onRenameMatter,
  onDeleteMatter,
  draggingMatterId = null,
  onTaskRowPointerDown,
  consumeSuppressedTaskClick,
  onResolveApproval,
  onCreateTask,
  externalChannelsCount,
  externalPendingApprovals,
  externalHasUnread,
  externalHasRunning,
  onOpenExternalMessages,
  emptyGuide,
}: {
  matters: MatterSummary[];
  providersById?: ReadonlyMap<string, RuntimeProviderRecord>;
  projects?: TaskProject[];
  playbooks?: QuickAction[];
  agents: AgentProfile[];
  channels?: Channel[];
  sideChatChannels?: Channel[];
  externalChannelLinks?: ExternalChannelLink[];
  inboxItems?: InboxItem[];
  approvals: ApprovalRequest[];
  selectedMatterId?: string | null;
  selectedMatterDetail?: MatterSummary;
  onSelectMatter?: (rootTaskId: string) => void;
  showWiki?: boolean;
  onShowWikiChange?: (show: boolean) => void;
  showShortcuts?: boolean;
  onShowShortcutsChange?: (show: boolean) => void;
  showSpaceSkills?: boolean;
  onShowSpaceSkillsChange?: (show: boolean) => void;
  spaceSkillCountByProject?: Readonly<Record<string, number>>;
  onSkillsCatalogChanged?: (skills: readonly { source: string; projectId?: string | null }[]) => void;
  wikiRevealRequest?: ProjectWikiRevealRequest | null;
  onConsumeWikiRevealRequest?: () => void;
  onOpenLink?: (url: string) => void;
  onCreateTaskFromWiki?: (opts: { projectId: string; initialText: string }) => void;
  onCreatePlaybook?: (projectId: string) => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onProjectsChanged?: () => void;
  projectScopedBySidebar?: boolean;
  sidebarLayoutMode?: ResolvedSidebarLayoutMode;
  unifiedSidebarOpen?: boolean;
  onToggleUnifiedSidebar?: () => void;
  selectedExternalItemId?: string | null;
  onSelectedExternalItemIdChange?: (itemId: string | null) => void;
  revealListSeq?: number;
  renderMatterDetail?: (
    matterId: string,
    ctx: {
      sidebarToggle: ReactNode;
      headerActions?: ReactNode;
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
  onOpenMatterXray: (rootTaskId: string, opts?: { approvalId?: string; documentId?: string; artifactId?: string; queueIds?: string[]; sideChatChannelId?: string }) => void;
  onOpenChannel?: (target: { channelId?: string; agentId?: string; approvalId?: string; documentId?: string }) => void;
  onSetMatterDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onCompleteMatters?: (rootTaskIds: readonly string[]) => Promise<void> | void;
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
  externalChannelsCount?: number;
  externalPendingApprovals?: number;
  externalHasUnread?: boolean;
  externalHasRunning?: boolean;
  onOpenExternalMessages?: () => void;
  emptyGuide?: ReactNode;
}) {
  const { tr, locale } = useI18n();
  const [localShowWiki, setLocalShowWiki] = useState(showWiki);
  const wikiActive = onShowWikiChange ? showWiki : localShowWiki;
  const setWikiActive = onShowWikiChange ?? setLocalShowWiki;
  const [inPlaceWikiProjectId, setInPlaceWikiProjectId] = useState<string | null>(null);

  const [localShowShortcuts, setLocalShowShortcuts] = useState(showShortcuts);
  const shortcutsActive = onShowShortcutsChange ? showShortcuts : localShowShortcuts;
  const setShortcutsActive = onShowShortcutsChange ?? setLocalShowShortcuts;

  const [localShowSpaceSkills, setLocalShowSpaceSkills] = useState(showSpaceSkills);
  const spaceSkillsActive = onShowSpaceSkillsChange ? showSpaceSkills : localShowSpaceSkills;
  const setSpaceSkillsActive = onShowSpaceSkillsChange ?? setLocalShowSpaceSkills;

  const [localSelectedExternalItemId, setLocalSelectedExternalItemId] = useState<string | null>(null);
  const selectedExternalItemId = onSelectedExternalItemIdChange ? (controlledSelectedExternalItemId ?? null) : localSelectedExternalItemId;
  const setSelectedExternalItemId = onSelectedExternalItemIdChange ?? setLocalSelectedExternalItemId;
  const [waitingOpenOverride, setWaitingOpenOverride] = useState<boolean | null>(null);
  const [closedOpenOverride, setClosedOpenOverride] = useState<boolean | null>(null);

  const [localAgentFilter, setLocalAgentFilter] = useState<string>("all");
  const [localProjectFilter, setLocalProjectFilter] = useState<string>("all");
  const [sourceFilter, setSourceFilter] = useState<TaskRailSourceFilter>("all");
  const taskSearchRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const windowsLayout = useWindowsWorkspaceLayout();
  const single = windowsLayout === "single";
  const isMobileWeb = useMobileWebViewport();
  const useUnifiedSidebar = sidebarLayoutMode === "single"
    && !isMobileWeb
    && !windowsLayout?.match(/^(compact|single)$/);

  const taskListRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.taskRailOpen",
    defaultWidth: 268,
  });
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq !== prevRevealSeqRef.current) {
      prevRevealSeqRef.current = revealListSeq;
      if (!isMobileWebViewport()) {
        if (useUnifiedSidebar) {
          if (!unifiedSidebarOpen) onToggleUnifiedSidebar?.();
        } else {
          taskListRail.setOpen(true);
        }
      }
    }
  }, [revealListSeq, taskListRail, useUnifiedSidebar, unifiedSidebarOpen, onToggleUnifiedSidebar]);

  const deskContentWidth = useDeskContentWidth();
  const [tasksLayoutRef, measuredTasksLayoutWidth] = useContainerWidth<HTMLDivElement>();
  const tasksLayoutWidth = deskContentWidth > 0 ? deskContentWidth : measuredTasksLayoutWidth;

  const tasksPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: tasksLayoutWidth,
      centerMin: tasksLayoutWidth > 0 && tasksLayoutWidth < 210 + 400
        ? CONVERSATION_STREAM_MIN_WIDTH
        : 400,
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
  const channelsById = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const c of channels) map.set(c.id, c);
    for (const sc of sideChatChannels) map.set(sc.id, sc);
    return map;
  }, [channels, sideChatChannels]);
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
    const standardMatters = matters.filter((m) => m.task.matterRole !== "global_lobby");
    if (useUnifiedSidebar) {
      return standardMatters;
    }
    if (effectiveProjectFilter === "unassigned") {
      return standardMatters.filter((m) => !m.task.projectId || !projectsById.has(m.task.projectId));
    }
    if (effectiveProjectFilter !== "all") {
      return standardMatters.filter((m) => m.task.projectId === effectiveProjectFilter);
    }
    return standardMatters.filter((m) => {
      const pid = m.task.projectId;
      if (pid && archivedProjectIds.has(pid) && !isOpenMatter(m)) return false;
      return true;
    });
  }, [matters, useUnifiedSidebar, effectiveProjectFilter, projectsById, archivedProjectIds]);

  const projectScopedMatterIds = useMemo(
    () => new Set(projectScopedMatters.map((m) => m.task.id)),
    [projectScopedMatters],
  );

  const pendingApprovalsByMatter = useMemo(() => pendingByMatter(approvals), [approvals]);
  const agentScopedMatters = useMemo(() => {
    let list = projectScopedMatters;
    if (effectiveAgentFilter !== "all") {
      list = list.filter(
        (m) => m.ownerAgentId === effectiveAgentFilter || m.collaboratorIds.includes(effectiveAgentFilter),
      );
    }
    if (sourceFilter === "manual") {
      list = list.filter((m) => !isCollapsedAutomationMatter(m));
    } else if (sourceFilter === "automated") {
      list = list.filter((m) => isAutomatedMatter(m));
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
          || matterAttention(m, pendingApprovalsByMatter.get(m.task.id))?.text.toLowerCase().includes(normalizedQuery)
          || projName.toLowerCase().includes(normalizedQuery)
          || ownerName.toLowerCase().includes(normalizedQuery)
        );
      });
    }
    return list;
  }, [projectScopedMatters, effectiveAgentFilter, sourceFilter, normalizedQuery, projectsById, agentsById, pendingApprovalsByMatter, locale]);

  const railPartition = useMemo(
    () => partitionTaskRailMatters(agentScopedMatters),
    [agentScopedMatters],
  );
  const waitingMatters = railPartition.waiting;

  const scopedExternalPending = useMemo(() => {
    let list = externalPendingInboxItems;
    if (!useUnifiedSidebar && effectiveProjectFilter !== "all") {
      list = list.filter((item) => {
        const source = resolveInboxItemSource(item, {
          channelsById, externalChannelLinksById, mattersById, agentsById,
        });
        if (source.kind !== "side_chat") return true;
        const parentTaskId = source.target?.type === "task" ? source.target.rootTaskId : undefined;
        const parentMatter = parentTaskId ? mattersById.get(parentTaskId) : undefined;
        const detailProjectId = typeof item.approval?.detail?.projectId === "string" && item.approval.detail.projectId.trim()
          ? item.approval.detail.projectId.trim()
          : undefined;
        const itemProjectId = parentMatter?.task.projectId ?? detailProjectId;
        if (effectiveProjectFilter === "unassigned") {
          return !itemProjectId || !projectsById.has(itemProjectId);
        }
        return itemProjectId === effectiveProjectFilter;
      });
    }
    if (effectiveAgentFilter !== "all") {
      list = list.filter((item) => item.agentId === effectiveAgentFilter);
    }
    if (normalizedQuery) {
      list = list.filter((item) => (
        item.title.toLowerCase().includes(normalizedQuery)
        || item.summary.toLowerCase().includes(normalizedQuery)
        || resolveInboxItemSource(item, {
          channelsById, externalChannelLinksById, mattersById, agentsById,
        }).fullLabel.toLowerCase().includes(normalizedQuery)
      ));
    }
    return list;
  }, [externalPendingInboxItems, useUnifiedSidebar, effectiveProjectFilter, projectsById, effectiveAgentFilter, normalizedQuery, channelsById, externalChannelLinksById, mattersById, agentsById, locale]);

  const activeRailSplit = useMemo(
    () => splitTaskRailActiveMatters(railPartition.activeOrdered),
    [railPartition.activeOrdered],
  );
  const primaryActiveMatters = sourceFilter === "automated"
    ? railPartition.activeOrdered
    : activeRailSplit.primary;
  const closedMatters = useMemo(() => {
    if (sourceFilter !== "all") return railPartition.closed;
    return railPartition.closed.filter((m) => !isCollapsedAutomationMatter(m));
  }, [railPartition.closed, sourceFilter]);

  const projectPlaybooks = useMemo(
    () => (selectedProject ? filterPlaybooksForProject(playbooks, selectedProject.id) : []),
    [selectedProject, playbooks],
  );
  const openTasksCount = scopedExternalPending.length + primaryActiveMatters.length;
  const totalVisibleTasks = openTasksCount + waitingMatters.length + closedMatters.length;

  const firstMatterId = primaryActiveMatters[0]?.task.id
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
    setInPlaceWikiProjectId((curr) => (curr && curr === effectiveProjectFilter ? curr : null));
  }, [effectiveProjectFilter]);

  useEffect(() => {
    if (wikiRevealRequest?.projectId) {
      setInPlaceWikiProjectId(wikiRevealRequest.projectId);
    }
  }, [wikiRevealRequest?.nonce, wikiRevealRequest?.projectId]);

  const selectedMatterInScope = selectedMatterId && (projectScopedMatterIds.has(selectedMatterId)
    || ((useUnifiedSidebar || effectiveProjectFilter === "all") && !mattersById.has(selectedMatterId))) ? selectedMatterId : null;

  const underlyingMatter = useMemo(() => {
    if (selectedMatterInScope) {
      return mattersById.get(selectedMatterInScope) ?? selectedMatterDetail;
    }
    if (!selectedExternalItem && scopedExternalPending.length === 0 && firstMatterId) {
      return mattersById.get(firstMatterId);
    }
    return undefined;
  }, [
    selectedMatterInScope,
    selectedMatterDetail,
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
    | { kind: "shortcuts"; project: TaskProject }
    | { kind: "skills"; project: TaskProject }
    | { kind: "external"; item: InboxItem }
    | { kind: "matter"; matterId: string }
    | { kind: "empty" } = useMemo(() => {
    if (wikiActive && wikiStageProject) return { kind: "wiki", project: wikiStageProject };
    if (shortcutsActive && selectedProject) return { kind: "shortcuts", project: selectedProject };
    if (spaceSkillsActive && selectedProject) return { kind: "skills", project: selectedProject };
    if (selectedExternalItem) return { kind: "external", item: selectedExternalItem };
    if (selectedMatterInScope) {
      return { kind: "matter", matterId: selectedMatterInScope };
    }
    if (scopedExternalPending.length > 0) {
      const lead = scopedExternalPending[0]!;
      const leadSource = resolveInboxItemSource(lead, {
        channelsById, externalChannelLinksById, mattersById, agentsById,
      });
      if (leadSource.kind === "side_chat" && leadSource.target?.type === "task" && mattersById.has(leadSource.target.rootTaskId)) {
        return { kind: "matter", matterId: leadSource.target.rootTaskId };
      }
      return { kind: "external", item: lead };
    }
    if (firstMatterId) {
      return { kind: "matter", matterId: firstMatterId };
    }
    return { kind: "empty" };
  }, [wikiActive, wikiStageProject, shortcutsActive, spaceSkillsActive, selectedProject, selectedExternalItem, selectedMatterInScope, scopedExternalPending, firstMatterId, channelsById, externalChannelLinksById, mattersById, agentsById]);

  const toggleProjectWiki = useCallback((targetProject: TaskProject) => {
    if (wikiActive && wikiStageProject?.id === targetProject.id) {
      setWikiActive(false);
      setInPlaceWikiProjectId(null);
      return;
    }
    if (shortcutsActive) setShortcutsActive(false);
    if (spaceSkillsActive) setSpaceSkillsActive(false);
    setInPlaceWikiProjectId(targetProject.id);
    setWikiActive(true);
  }, [wikiActive, wikiStageProject?.id, setWikiActive, shortcutsActive, setShortcutsActive, spaceSkillsActive, setSpaceSkillsActive]);

  const effectiveMatterId = activeStage.kind === "matter" ? activeStage.matterId : null;

  const prevSelectedMatterIdRef = useRef<string | null>(selectedMatterId);
  useEffect(() => {
    const prev = prevSelectedMatterIdRef.current;
    prevSelectedMatterIdRef.current = selectedMatterId;
    if (!selectedMatterId || selectedMatterId === prev) return;
    if (selectedExternalItemId !== null) {
      setSelectedExternalItemId(null);
    }
    if (
      projectScopedMatterIds.has(selectedMatterId)
      && !agentScopedMatters.some((m) => m.task.id === selectedMatterId)
    ) {
      if (searchQuery) setSearchQuery("");
      if (sourceFilter !== "all") setSourceFilter("all");
    }
  }, [selectedMatterId, selectedExternalItemId, searchQuery, sourceFilter, projectScopedMatterIds, agentScopedMatters]);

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
    const mState = m ? resolveMatterInteractionState(m) : null;
    if (mState === "closed") {
      setClosedOpenOverride(true);
    }
  }, [effectiveMatterId, mattersById]);

  const handleSelectMatterItem = (matterId: string) => {
    if (single) taskListRail.setOpen(false);
    setSelectedExternalItemId(null);
    setInPlaceWikiProjectId(null);
    if (wikiActive) setWikiActive(false);
    if (shortcutsActive) setShortcutsActive(false);
    if (spaceSkillsActive) setSpaceSkillsActive(false);
    if (useUnifiedSidebar) {
      const target = mattersById.get(matterId);
      const nextProj = target?.task.projectId && projectsById.has(target.task.projectId)
        ? target.task.projectId
        : "all";
      if (nextProj !== effectiveProjectFilter) {
        setCurrentProjectFilter(nextProj);
      }
    }
    if (onSelectMatter) onSelectMatter(matterId);
    else onOpenMatterXray(matterId);
  };

  const handleSelectExternalItem = (itemId: string) => {
    if (single) taskListRail.setOpen(false);
    setInPlaceWikiProjectId(null);
    if (wikiActive) setWikiActive(false);
    if (shortcutsActive) setShortcutsActive(false);
    if (spaceSkillsActive) setSpaceSkillsActive(false);
    const matched = scopedExternalPending.find((item) => item.id === itemId);
    if (matched) {
      const source = resolveInboxItemSource(matched, {
        channelsById,
        externalChannelLinksById,
        mattersById,
        agentsById,
      });
      if (source.kind === "side_chat" && source.target?.type === "task") {
        setSelectedExternalItemId(null);
        onOpenMatterXray(source.target.rootTaskId, {
          ...(source.target.sideChatChannelId ? { sideChatChannelId: source.target.sideChatChannelId } : {}),
          ...(source.target.approvalId ? { approvalId: source.target.approvalId } : {}),
          ...(source.target.documentId ? { documentId: source.target.documentId } : {}),
        });
        return;
      }
    }
    setSelectedExternalItemId(itemId);
  };

  const {
    busyActionKey,
    runCompleteAutomatedMatters,
    renderMatterItemWithOptions,
    railPopupNode,
  } = useTaskRailRowKit({
    projects,
    activeProjects,
    projectsById,
    agentsById,
    mattersById,
    providersById,
    pendingApprovalsByMatter,
    effectiveProjectFilter,
    selectedMatterId: activeStage.kind === "matter" ? activeStage.matterId : null,
    draggingMatterId,
    onSelectMatterItem: handleSelectMatterItem,
    onTaskRowPointerDown,
    consumeSuppressedTaskClick,
    onSetMatterDisposition,
    onCompleteMatters,
    onRequestWaitMatter,
    onMoveMatterToProject,
    onRenameMatter,
    onDeleteMatter,
    onCreateProject,
    onCreateProjectForMatter,
  });
  const renderSidebarMatterItem = (matter: MatterSummary) => renderMatterItemWithOptions(matter);

  const sidebarToggle = useUnifiedSidebar ? undefined : (
    <DeskListSidebarToggle
      open={taskListRail.open}
      onToggle={taskListRail.toggle}
      label={tr("任务列表", "Task list")}
    />
  );

  const selectedProjectLinkedCount = selectedProject && selectedProject.contextScopeMode === "linked"
    ? (selectedProject.linkedProjectIds?.length ?? 0) + (selectedProject.linkedChannelIds?.length ?? 0)
    : 0;

  const projectWikiHeaderButton = selectedProject ? (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      {onEditProject && (
        <Tooltip
          content={selectedProjectLinkedCount > 0
            ? tr("当前空间已只读关联 {count} 个其他空间或外部频道，点击调整", "This Space links {count} read-only sources. Click to edit.", { count: selectedProjectLinkedCount })
            : tr("当前空间上下文独立专注，点击可只读关联其他空间或外部频道", "Focused to this Space only. Click to link peer Spaces or External Channels.")}
          placement="down"
          renderAnchor={(props) => (
            <Button
              {...props}
              variant="glass"
              size="small"
              onClick={() => onEditProject(selectedProject)}
            >
              {selectedProjectLinkedCount > 0
                ? tr("↗ 关联 {count} 处", "↗ {count} linked", { count: selectedProjectLinkedCount })
                : tr("仅当前空间", "Focused Space")}
            </Button>
          )}
        />
      )}
      <ProjectWikiHeaderButton
        project={selectedProject}
        active={activeStage.kind === "wiki" && activeStage.project.id === selectedProject.id}
        onToggle={() => toggleProjectWiki(selectedProject)}
      />
    </div>
  ) : null;

  const waitingGroupExpanded = waitingOpenOverride ?? (openTasksCount === 0 || Boolean(normalizedQuery));
  const closedGroupExpanded = closedOpenOverride ?? ((openTasksCount === 0 && waitingMatters.length === 0) || Boolean(normalizedQuery));
  const hideProjectFilterChrome = Boolean(useUnifiedSidebar || (projectScopedBySidebar && selectedProject));
  const activeFilterChips = useMemo(
    () => buildTaskRailFilterChips({
      projectFilter: effectiveProjectFilter,
      agentFilter: effectiveAgentFilter,
      sourceFilter,
      selectedProject,
      activeFilterAgent,
      hideProjectChip: hideProjectFilterChrome,
    }),
    [activeFilterAgent, effectiveAgentFilter, effectiveProjectFilter, hideProjectFilterChrome, selectedProject, sourceFilter, locale],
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

      {activeStage.kind === "shortcuts" && (
        <DeskHeader
          leading={sidebarToggle}
          title={tr("{name} · 快捷指令", "{name} · Quick Actions", { name: activeStage.project.name })}
          actions={(
            <div className="pp-header-action-group">
              {onCreatePlaybook && (
                <Button variant="glass" size="small" onClick={() => onCreatePlaybook(activeStage.project.id)}>
                  {tr("+ 新建项目指令", "+ New Project Action")}
                </Button>
              )}
              {projectWikiHeaderButton}
            </div>
          )}
        />
      )}

      {activeStage.kind === "skills" && (
        <DeskHeader
          leading={sidebarToggle}
          title={tr("{name} · 空间技能", "{name} · Space Skills", { name: activeStage.project.name })}
          actions={projectWikiHeaderButton ?? undefined}
        />
      )}

      {activeStage.kind === "external" && (
        <DeskHeader
          leading={sidebarToggle}
          title={activeStage.item.title}
          badge={(
            <span className="pp-phase-pill" data-tone="warn">
              <span className="pp-dot" data-state="warn" />
              <span>{tr("待确认", "Needs Decision")}</span>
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


      <div
        ref={tasksLayoutRef}
        className="pp-tasks-split-layout"
        data-unified-sidebar={useUnifiedSidebar || undefined}
        data-alternate-rails={(!useUnifiedSidebar && !single && tasksLayoutWidth > 0
          && tasksLayoutWidth < tasksPaneLayout.leftWidth + CONVERSATION_STREAM_MIN_WIDTH + 280) || undefined}
      >
        {!useUnifiedSidebar && (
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
                    ref={taskSearchRef}
                    value={searchQuery}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || event.nativeEvent.isComposing || !searchQuery) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setSearchQuery("");
                    }}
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
                        onClick={() => {
                          setSearchQuery("");
                          taskSearchRef.current?.focus();
                        }}
                      >
                        ×
                      </button>
                    )} />
                  )}
                </label>

                <TaskRailFilterPopover
                  projectFilter={effectiveProjectFilter}
                  agentFilter={effectiveAgentFilter}
                  sourceFilter={sourceFilter}
                  activeProjects={activeProjects}
                  archivedProjects={archivedProjects}
                  activeAgents={activeAgents}
                  hideProjectSection={hideProjectFilterChrome}
                  onProjectFilterChange={(next) => {
                    if (wikiActive) setWikiActive(false);
                    if (shortcutsActive) setShortcutsActive(false);
                    if (spaceSkillsActive) setSpaceSkillsActive(false);
                    setCurrentProjectFilter(next);
                  }}
                  onAgentFilterChange={setCurrentAgentFilter}
                  onSourceFilterChange={setSourceFilter}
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
                            if (wikiActive) setWikiActive(false);
                            if (shortcutsActive) setShortcutsActive(false);
                            if (spaceSkillsActive) setSpaceSkillsActive(false);
                            setCurrentProjectFilter("all");
                          } else if (chip.id === "source") {
                            setSourceFilter("all");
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
          <div className="pp-task-rail-split-body">
            <div
              className="pp-task-rail-tasks-pane"
              role="region"
              aria-label={selectedProject ? tr("{name} 任务", "{name} tasks", { name: selectedProject.name }) : tr("任务", "Tasks")}
            >
              {totalVisibleTasks === 0 ? (
                <div className="pp-task-rail-empty">
                  {normalizedQuery || effectiveAgentFilter !== "all" || sourceFilter !== "all" || (!hideProjectFilterChrome && effectiveProjectFilter !== "all") ? (
                    <>
                      <span>{tr("没有匹配的任务", "No matching tasks")}</span>
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          setSearchQuery("");
                          setCurrentAgentFilter("all");
                          setSourceFilter("all");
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
                                  {tr("待确认", "Needs Decision")}
                                </span>
                                <span className="pp-task-rail-meta-text">{source.fullLabel}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {primaryActiveMatters.map(renderSidebarMatterItem)}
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
              const shortcutsRowActive = activeStage.kind === "shortcuts";
              const skillsRowActive = activeStage.kind === "skills";
              const spaceSkillCount = spaceSkillCountByProject?.[selectedProject.id] ?? 0;
              return (
                <>
                  <div className="pp-task-rail-static-divider" aria-hidden="true" />
                  <div
                    className="pp-task-rail-tools-pane"
                    role="region"
                    aria-label={tr("{name} 空间能力", "{name} Space Capabilities", { name: selectedProject.name })}
                  >
                    <div className="pp-task-rail-tools-scroll" style={{ paddingBottom: 6 }}>
                      {projectPlaybooks.length > 0 && (
                        <DeskRailItem
                          compact
                          className="pp-task-rail-tool-row"
                          active={shortcutsRowActive}
                          ariaCurrent={shortcutsRowActive ? "page" : undefined}
                          title={tr(
                            "查看「{name}」的 {count} 条空间快捷指令",
                            projectPlaybooks.length === 1
                              ? "View {count} space quick action in \"{name}\""
                              : "View {count} space quick actions in \"{name}\"",
                            { name: selectedProject.name, count: projectPlaybooks.length },
                          )}
                          icon={<span className="pp-task-rail-tool-slash">/</span>}
                          label={tr("快捷指令", "Quick Actions")}
                          trailing={(
                            <span className="pp-rail-section-count">{projectPlaybooks.length}</span>
                          )}
                          onClick={() => {
                            if (single) taskListRail.setOpen(false);
                            setInPlaceWikiProjectId(null);
                            if (wikiActive) setWikiActive(false);
                            if (spaceSkillsActive) setSpaceSkillsActive(false);
                            setShortcutsActive(true);
                          }}
                        />
                      )}
                      <DeskRailItem
                        compact
                        className="pp-task-rail-tool-row"
                        active={skillsRowActive}
                        ariaCurrent={skillsRowActive ? "page" : undefined}
                        title={tr(
                          "管理「{name}」空间内部专属技能",
                          'Manage internal Space Skills for "{name}"',
                          { name: selectedProject.name },
                        )}
                        icon={(
                          <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M8 2.2 13 5v6l-5 2.8L3 11V5l5-2.8Z" />
                            <path d="M8 8v5.8M8 8l5-3M8 8 3 5" />
                          </svg>
                        )}
                        label={tr("空间技能", "Space Skills")}
                        trailing={spaceSkillCount > 0 ? (
                          <span className="pp-rail-section-count">{spaceSkillCount}</span>
                        ) : undefined}
                        onClick={() => {
                          if (single) taskListRail.setOpen(false);
                          setInPlaceWikiProjectId(null);
                          if (wikiActive) setWikiActive(false);
                          if (shortcutsActive) setShortcutsActive(false);
                          setSpaceSkillsActive(true);
                        }}
                      />
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </DeskListSidebar>
        )}

      <section
        className="pp-tasks-md-stage"
        aria-label={activeStage.kind === "wiki"
          ? tr("项目资料库", "Project Wiki")
          : activeStage.kind === "shortcuts"
            ? tr("项目快捷指令", "Project Quick Actions")
            : activeStage.kind === "skills"
              ? tr("空间技能", "Space Skills")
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
        ) : activeStage.kind === "shortcuts" ? (
          <ShortcutsPanelView
            key={activeStage.project.id}
            scopeProject={activeStage.project}
            projects={projects}
            playbooks={projectPlaybooks}
            agents={agents}
            onCreatePlaybook={onCreatePlaybook ? () => onCreatePlaybook(activeStage.project.id) : undefined}
            onRunPlaybook={onRunPlaybook}
            onEditPlaybook={onEditPlaybook}
            onDeletePlaybook={onDeletePlaybook}
            onPlaybookToSchedule={onPlaybookToSchedule}
            onMovePlaybookProject={onMovePlaybookProject}
          />
        ) : activeStage.kind === "skills" ? (
          <div className="pp-scroll pp-space-skills-scroll">
            <div className="pp-scroll-centered pp-space-skills-stage">
              <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取空间技能…", "Loading Space Skills…")}</p>}>
                <SpaceSkillsPanel
                  key={activeStage.project.id}
                  mode="space"
                  scopeProject={activeStage.project}
                  hideSpaceTitle
                  projects={projects}
                  onCatalogChanged={onSkillsCatalogChanged}
                />
              </Suspense>
            </div>
          </div>
        ) : activeStage.kind === "matter" && renderMatterDetail ? (
          renderMatterDetail(activeStage.matterId, {
            sidebarToggle,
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
                  {source.target && (source.target.type === "task" || Boolean(onOpenChannel)) && (
                    <button
                      type="button"
                      className="pp-text-link"
                      onClick={() => {
                        if (source.target?.type === "task") {
                          onOpenMatterXray(source.target.rootTaskId, {
                            ...(source.target.sideChatChannelId ? { sideChatChannelId: source.target.sideChatChannelId } : {}),
                            ...(source.target.approvalId ? { approvalId: source.target.approvalId } : {}),
                            ...(source.target.documentId ? { documentId: source.target.documentId } : {}),
                          });
                        } else if (source.target && onOpenChannel) {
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
                        {tr("查看文档 →", "View Document →")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })() : (
          <div className="pp-wb-empty-state">
            <div className="pp-wb-empty-title">
              {normalizedQuery
                ? tr("没有找到包含「{query}」的任务", "No tasks matching \"{query}\"", { query: searchQuery.trim() })
                : tr("还没有任务", "No tasks yet")}
            </div>
            <p className="pp-wb-empty-desc">
              {normalizedQuery
                ? tr("换个关键词试试，或清空筛选条件。", "Try another keyword or clear the filters.")
                : selectedProject
                  ? tr("在这个项目里新建任务后，归属伙伴会自动读取项目目录与资料库规则。", "Create a task in this project so Partners automatically share its folder and Wiki rules.")
                  : tr("临时问答直接找伙伴聊；需要多步推进、产文件、跨空间整理或等你审批把关的复杂事项，交给这里后台追踪。", "Chat with your Partner for quick questions; use Tasks for multi-step deliverables, cross-space work, and approval gates.")}
            </p>
            <div className="pp-wb-empty-actions">
              {normalizedQuery ? (
                <Button variant="glass" size="small" onClick={() => setSearchQuery("")}>{tr("清空搜索", "Clear Search")}</Button>
              ) : (
                <>
                  <Button variant="glass" size="small" onClick={() => onCreateTask(activeFilterAgent?.id, activeProjectIdForCreate)}>
                    {tr("+ 新建任务", "+ New Task")}
                  </Button>
                  {!selectedProject && projects.length === 0 && onCreateProject && (
                    <Button variant="glass" size="small" onClick={onCreateProject}>
                      {tr("+ 新建项目空间", "+ New Project Space")}
                    </Button>
                  )}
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
                        if (shortcutsActive) setShortcutsActive(false);
                        if (spaceSkillsActive) setSpaceSkillsActive(false);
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

      {railPopupNode}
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
        title={tr("我的伙伴", "My Partner")}
      />

      <div className="pp-master-detail" data-inspector-open={selectedAgent ? "true" : "false"}>
        <section className="pp-stage" aria-label={tr("我的伙伴", "My partner")}>
          <div className="pp-scroll">
            <div className="pp-scroll-centered">
              {agents.length === 0 ? (
                <div className="pp-empty-note">
                  {tr("尚未配置工作区伙伴，请前往「设置 → 我的伙伴」完成初始化。", "No workspace partner configured yet. Open Settings → My Partner to set one up.")}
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
                            {a.description || tr("工作区伙伴", "Workspace Partner")}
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
                  {tr("点开上方伙伴可配置名字、形象、执行引擎、技能与外部频道；日常工作通过左侧「空间」隔离不同业务与流程上下文。", "Click the Partner above to configure its name, appearance, runtime engine, skills, and external channels; use Spaces in the sidebar to isolate different workflows.")}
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
                  {runtimeShortLabel(selectedProvider)}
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
              {selectedAgent.description || tr("工作区唯一伙伴，跨空间为你调度工具与执行引擎。", "Your workspace Partner across all Spaces and External Channels.")}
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
                  {tr("暂无参与的任务", "No tasks yet")}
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

function SettingsSubTabs<T extends string>({
  label,
  tabs,
  active,
  onSelect,
}: {
  label: string;
  tabs: readonly (readonly [id: T, title: string])[];
  active: T;
  onSelect: (id: T) => void;
}) {
  return (
    <div className="pp-settings-subtabs">
      <SegmentedCapsule role="tablist" aria-label={label}>
        {tabs.map(([id, title]) => (
          <Button
            key={id}
            variant="capsule"
            size="small"
            role="tab"
            aria-selected={active === id}
            onClick={() => onSelect(id)}
          >
            {title}
          </Button>
        ))}
      </SegmentedCapsule>
    </div>
  );
}

export function SettingsView({
  location: requestedLocation,
  cloudStatus,
  cloudInactive,
  localWorkspace,
  primaryPartner,
  onPartnerUpdated,
  onOpenChannel,
  partnerConnections,
  partnerSettingsNode,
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
  onOpenCloudSignIn,
  projects = [],
  onOpenProjectSkills,
  focusResource,
  onConsumeResource,
  onManagePlugin,
  onSharePlugin,
  onUpdatePlugin,
}: {
  location: SettingsLocation;
  cloudStatus?: CloudStatusSnapshotView | null;
  cloudInactive?: boolean;
  localWorkspace?: LocalWorkspaceSettings;
  primaryPartner?: AgentProfile | null;
  onPartnerUpdated?: () => void;
  onOpenChannel?: (channelId: string) => void;
  partnerConnections?: (agentId: string) => (() => void) | undefined;
  partnerSettingsNode?: React.ReactNode;
  onChangePage: (next: SettingsPageId, target?: string) => void;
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
  onOpenCloudSignIn?: () => void;
  projects?: readonly TaskProject[];
  onOpenProjectSkills?: (projectId: string) => void;
  focusResource?: { kind: "skill" | "plugin"; id: string } | null;
  onConsumeResource?: () => void;
  onManagePlugin?: (slug: string) => void;
  onSharePlugin?: (slug: string) => void;
  onUpdatePlugin?: (target: TemplateInspectTarget) => void;
}) {
  const { locale, tr } = useI18n();
  const location = useMemo(() => resolveSettingsLocation(requestedLocation), [requestedLocation]);
  const categories = useWindowsCategories(location.page);
  const scroll = useSettingsJump(location);
  const items = useMemo(() => getSettingsGroups(locale).flatMap(group => group.items), [locale]);
  const activeMeta = items.find(item => item.id === location.page) ?? items[0]!;
  const activePage = activeMeta.id;
  const accountTab = resolveAccountTab(location.target);
  const desktopTab = resolveDesktopTab(location.target);
  const extensionsTab = resolveExtensionsTab(location.target);
  const dataTab = resolveDataTab(location.target);

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title={tr("设置", "Settings")}
        actions={categories.single ? (
          <DeskListSidebarToggle open={categories.open} onToggle={categories.toggle}
            label={tr("设置分类", "Categories")} />
        ) : undefined}
        leading={onBack ? (
          <Button variant="text" size="small" onClick={onBack}>
            ← {backLabel || tr("返回", "Back")}
          </Button>
        ) : undefined}
      />
      <div className="pp-settings-layout" data-show-categories={categories.open || undefined}>
        <SettingsRail
          page={activePage}
          cloudStatus={cloudStatus}
          onSignIn={onOpenCloudSignIn}
          onNavigate={(page, target) => {
            categories.close();
            onChangePage(page, target);
          }}
        />
        <section className="pp-settings-stage" aria-label={activeMeta.label}>
          {activePage === "partner" && partnerSettingsNode ? (
            <div className="pp-settings-partner-host">
              {partnerSettingsNode}
            </div>
          ) : (
          <div className="pp-settings-scroll" ref={scroll}>
            <div className="pp-settings-body">
              <header className="pp-settings-page-head">
                <h2>{activeMeta.label}</h2>
                {activeMeta.description && <p>{activeMeta.description}</p>}
              </header>

              {activePage === "general" && (
                <GeneralPreferences localWorkspace={localWorkspace} />
              )}

              {activePage === "appearance" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取外观设置…", "Loading Appearance…")}</p>}>
                  <AppearanceSettings destination={location} />
                </Suspense>
              )}

              {activePage === "runtimes" && (
                <section className="settings-page">
                  <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取 AI 与模型…", "Loading AI & Models…")}</p>}>
                    <AgentRuntimeSettings
                      destination={location}
                      pendingLoginRequest={pendingRuntimeLoginRequest}
                      onConsumePendingLogin={onConsumePendingRuntimeLogin}
                    />
                  </Suspense>
                </section>
              )}

              {activePage === "account" && (
                <>
                  <SettingsSubTabs
                    label={tr("账号与余额分页", "Account & Balance sections")}
                    active={accountTab}
                    tabs={[
                      ["profile", tr("账号与设备", "Account & Devices")],
                      ["benefits", tr("余额与权益", "Balance & Benefits")],
                      ["usage", tr("用量统计", "Usage")],
                    ] as const}
                    onSelect={(tab) => onChangePage("account", tab === "profile" ? undefined : tab)}
                  />
                  {accountTab === "profile" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取 Keyline 账号…", "Loading Keyline Account…")}</p>}>
                      <AccountSettings
                        initialCloudStatus={cloudStatus}
                        onOpenBackup={() => onChangePage("data", "backup")}
                        onOpenServices={() => onChangePage("account", "benefits")}
                      />
                    </Suspense>
                  )}
                  {accountTab === "benefits" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取余额与权益…", "Loading balance and benefits…")}</p>}>
                      <ServiceSettings
                        resourceRequest={location.target === "personal-files" ? location : undefined}
                      />
                    </Suspense>
                  )}
                  {accountTab === "usage" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取用量统计…", "Loading Usage Analytics…")}</p>}>
                      <UsageAnalyticsPreferences />
                    </Suspense>
                  )}
                </>
              )}

              {activePage === "desktop" && (
                <>
                  <SettingsSubTabs
                    label={tr("桌面与提醒分页", "Desktop & Alerts sections")}
                    active={desktopTab}
                    tabs={[
                      ["shortcuts", tr("快捷键", "Hotkeys")],
                      ["context", tr("闪派", "Quick Dispatch")],
                      ["dynamic-island", tr("灵动岛", "Dynamic Island")],
                      ["desktop-pet", tr("桌面宠物", "Desktop Pet")],
                      ["notifications", tr("通知与提醒", "Notifications")],
                    ] as const}
                    onSelect={(tab) => onChangePage("desktop", tab)}
                  />
                  {desktopTab === "shortcuts" && <ShortcutPreferences />}
                  {desktopTab === "context" && (
                    <ContextPreferences
                      onOpenPermissions={() => onChangePage("security", "permissions")}
                      onOpenShortcuts={onOpenShortcuts}
                      onOpenShortcutKeys={() => onChangePage("desktop", "shortcuts")}
                      onContentVisibilityChanged={onContentVisibilityChanged}
                    />
                  )}
                  {desktopTab === "dynamic-island" && (
                    <section className="settings-page">
                      <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载灵动岛设定…", "Loading Dynamic Island Settings…")}</p>}>
                        <DynamicIslandSettings
                          onOpenNotifications={() => onChangePage("desktop", "island-alerts")}
                          onOpenPlugins={() => onChangePage("extensions", "plugins")}
                        />
                      </Suspense>
                    </section>
                  )}
                  {desktopTab === "desktop-pet" && (
                    <section className="settings-page">
                      <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载桌面宠物设定…", "Loading Desktop Pet Settings…")}</p>}>
                        <DesktopPetSettings onOpenNotifications={() => onChangePage("desktop", "pet-alerts")} />
                      </Suspense>
                    </section>
                  )}
                  {desktopTab === "notifications" && (
                    <NotificationsPreferences
                      onOpenPermissions={() => onChangePage("security", "permission-notifications")}
                      onOpenConnections={() => onChangePage("extensions", "accounts")}
                    />
                  )}
                </>
              )}

              {activePage === "extensions" && (
                <>
                  <SettingsSubTabs
                    label={tr("扩展能力分页", "Extensions sections")}
                    active={extensionsTab}
                    tabs={[
                      ["plugins", tr("插件", "Plugins")],
                      ["skills", tr("技能", "Skills")],
                      ["mcp", tr("MCP 服务", "MCP Servers")],
                    ] as const}
                    onSelect={(tab) => onChangePage("extensions", tab)}
                  />
                  {extensionsTab === "plugins" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取插件…", "Loading Plugins…")}</p>}>
                      <PluginsSettings
                        destination={location}
                        primaryPartner={primaryPartner ? { id: primaryPartner.id, name: primaryPartner.name } : null}
                        partnerConnections={partnerConnections}
                        onOpenChannel={onOpenChannel}
                        onOpenNotifications={() => onChangePage("desktop", "mobile-approval")}
                        pendingConnectRequest={pendingConnectorConnectRequest}
                        onConsumePendingConnect={onConsumePendingConnectorConnect}
                        onClearChannelsTarget={() => onChangePage("extensions", "plugins")}
                        focusPluginSlug={focusResource?.kind === "plugin" ? focusResource.id : undefined}
                        onConsumeFocusPlugin={onConsumeResource}
                        onUpdatePlugin={onUpdatePlugin}
                        onSharePlugin={onSharePlugin}
                        onConnectPlatform={onRequestConnectorConnect}
                        onOpenMarketplace={onOpenMarketplace ? () => onOpenMarketplace("plugin") : undefined}
                      />
                    </Suspense>
                  )}
                  {extensionsTab === "skills" && (
                    <section className="settings-page">
                      <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取技能…", "Loading Skills…")}</p>}>
                        <AgentSkills
                          projects={projects}
                          onOpenProjectSkills={onOpenProjectSkills}
                          focusSkillId={focusResource?.kind === "skill" ? focusResource.id : undefined}
                          onConsumeFocusSkill={onConsumeResource}
                          onDiscover={onOpenMarketplace ? () => onOpenMarketplace("skill") : undefined}
                        />
                      </Suspense>
                    </section>
                  )}
                  {extensionsTab === "mcp" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取 MCP 服务…", "Loading MCP Servers…")}</p>}>
                      <McpServersSettings />
                    </Suspense>
                  )}
                </>
              )}

              {activePage === "security" && (
                <Suspense fallback={<p className="settings-note" role="status">{tr("正在加载权限与安全…", "Loading Permissions & Security…")}</p>}>
                  <SecurityAuditSettings
                    destination={location}
                    primaryPartner={primaryPartner}
                    onPartnerUpdated={onPartnerUpdated}
                  />
                </Suspense>
              )}

              {activePage === "data" && (
                <>
                  <SettingsSubTabs
                    label={tr("数据与浏览器分页", "Data & Browser sections")}
                    active={dataTab}
                    tabs={[
                      ["backup", tr("备份与恢复", "Backup & Restore")],
                      ["browser", tr("内置浏览器", "Built-in Browser")],
                    ] as const}
                    onSelect={(tab) => onChangePage("data", tab)}
                  />
                  {dataTab === "backup" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取备份与恢复…", "Loading Backup & Restore…")}</p>}>
                      <BackupAndDeeplinkPreferences
                        location={location}
                        cloudInactive={cloudInactive}
                        onOpenAccount={() => onChangePage("account")}
                        onOpenServices={() => onChangePage("account", "benefits")}
                      />
                    </Suspense>
                  )}
                  {dataTab === "browser" && (
                    <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取内置浏览器设置…", "Loading Built-in Browser Settings…")}</p>}>
                      <BrowserSettings />
                    </Suspense>
                  )}
                </>
              )}
            </div>
          </div>
          )}
        </section>
      </div>
    </div>
  );
}
