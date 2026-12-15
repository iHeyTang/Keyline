import { invoke } from "@tauri-apps/api/core";
import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from "react";
import { Button, CapsuleSelect, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile, ApprovalRequest, Artifact, BackgroundTask, BrowserWorkspaceSnapshot, ExecutionSafetyMode,
  MatterDisposition, MatterDocument, MatterInstructionDeliveryMode, MatterLedgerDeliverable, MatterLedgerItem,
  MatterLedgerPatchInput, MatterRunSummary, MatterSummary, MatterXray,
  QuickAction, Run, RuntimeProviderRecord, TaskProject, ToolRegistryRecord, WorkspaceFileEntry, WorkspaceFileSearchResult,
} from "../../packages/agent/protocol.ts";
import {
  RESUME_INTERRUPTED_ACTION_ID,
  canMarkMatterComplete,
  formatWaitingSummary,
  isMatterUnseen,
  resolveHandoffCardPresentation,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  type HandoffCardVariant,
} from "../shared/matter-disposition";
import { dedupeTurnArtifacts } from "../shared/matter-artifacts";
import {
  BUILTIN_SLASH_COMMANDS,
  applyPlaybookVariables,
  composeComposerPrompt,
  extractPlaybookVariables,
  parseLeadingSlashInput,
  type ComposerDocumentItem,
  type ComposerSkillItem,
} from "../../packages/agent/composer-commands.ts";
import { formatCompactTokens, formatRunElapsedDuration } from "../../packages/agent/execution-trace.ts";
import { computeMatterDagLayout, formatDurationMs } from "../shared/matter-dag-layout";
import {
  buildMatterThreadModel, isActiveMatterPhase, isBossInstructionItem,
  type MatterRunTraceSegment,
} from "../shared/matter-thread-order";
import {
  classifyMatterTimelineItem,
  collectFoldedRunApprovals,
  hasSubsequentConversationAfter,
  type MatterTimelinePresentation,
  type SystemNoticeIcon,
} from "../shared/matter-thread-presentation";
import { resolveAgentMatterRole, summarizeMatterSubtasks, type AgentMatterItem } from "../shared/agent-matters";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview, ToolImagePreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { shouldPreviewArtifactInSidebar } from "./artifact-preview-model";
import { agentInternalLink } from "./agent-links";
import type { ToolImageTarget } from "./agent-image";
import { UserMessageAttachments, stripLegacyAttachmentDisplayText } from "./UserMessageAttachments";
import {
  IsolatedAgentComposer,
  useIsolatedAgentDraft,
} from "./AgentComposer";
import { UserMessageText } from "./UserMessageText";
import { AgentMarkdown } from "./AgentMarkdown";
import { MatterReplyInteractionProvider } from "./AgentSnippetCard";
import { DocumentSidebar, formatRelativeDay, InlineDocAttachmentCard, InlinePlanSidebarButton } from "./DocumentSidebar";
import {
  ConversationSidebar,
  ConversationSidebarDrawer,
  ConversationSidebarToggle,
  SidebarInlineBackButton,
  SidebarRefreshGlyph,
  useConversationSidebar,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { useConversationFilesExtension, type SharedArtifactItem } from "./ConversationFilesExtension";
import { useConversationBrowserExtension } from "./ConversationBrowserExtension";
import { useConversationToolsExtension } from "./ConversationToolsExtension";
import { WorkspaceDiffPanel } from "./WorkspaceDiffPanel";
import { DeskHeader } from "./DeskHeader";
import { useConversationStreamScroll } from "./conversation-stream-scroll";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import {
  MATTER_PHASE_META, MatterStatusGlyph, type CliLogEntry,
} from "./PaperclipViews";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { ExecutionSafetyModePicker } from "./ExecutionSafetyModePicker";
import { TaskProjectPickerPopover } from "./TaskProjectPickerPopover";
import { selectMoveTargetProjects } from "./task-project-move-model";
import { selectMatterPendingApprovals, type ApprovalResolveExtra } from "../shared/approval-presentation";
import {
  StreamCard,
  StreamCardAction,
  StreamCardFooter,
  StreamCardPill,
} from "../shared/StreamCard";
import type { PartnerCompanionScene } from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import {
  MatterLedgerContextStrip,
  MatterLedgerOverviewBoard,
  MatterTurnLedgerDeltaBadge,
} from "./MatterLedgerPanel";
import {
  resolveDefaultOverviewTab,
  summarizeLedgerPresentation,
  type MatterOverviewTabId,
} from "../shared/matter-ledger-presentation";

const RUN_SUMMARY_CACHE = new WeakMap<
  MatterRunSummary,
  {
    whole?: Run;
    bySegment: WeakMap<MatterRunTraceSegment, { normal?: Run; intermediate?: Run }>;
  }
>();

function matterRunSummaryToRun(
  summary: MatterRunSummary,
  segment?: MatterRunTraceSegment,
  isIntermediateSegment = false,
): Run {
  let entry = RUN_SUMMARY_CACHE.get(summary);
  if (!entry) {
    entry = { bySegment: new WeakMap() };
    RUN_SUMMARY_CACHE.set(summary, entry);
  }
  if (!segment) {
    if (entry.whole) return entry.whole;
    const built: Run = {
      id: summary.runId,
      status: summary.status,
      error: summary.error,
      createdAt: summary.startedAt,
      updatedAt: summary.finishedAt ?? summary.updatedAt,
      taskId: summary.taskId,
      agentId: summary.agentId,
      runtimeKind: summary.runtimeKind,
      runtimeModel: summary.runtimeModel,
      usage: summary.usage,
      cliLogCount: summary.cliLogCount,
      ...(summary.thinking?.length ? { thinking: summary.thinking } : {}),
      tools: summary.tools,
      artifacts: [],
    };
    entry.whole = built;
    return built;
  }

  let segCache = entry.bySegment.get(segment);
  if (!segCache) {
    segCache = {};
    entry.bySegment.set(segment, segCache);
  }
  if (isIntermediateSegment) {
    if (segCache.intermediate) return segCache.intermediate;
    const built: Run = {
      id: summary.runId,
      status: segment.hasRunningStep ? "running" : "completed",
      createdAt: segment.startedAt,
      updatedAt: segment.endedAt,
      taskId: summary.taskId,
      agentId: summary.agentId,
      runtimeKind: summary.runtimeKind,
      runtimeModel: summary.runtimeModel,
      cliLogCount: 0,
      ...(segment.thinking.length ? { thinking: segment.thinking } : {}),
      tools: segment.tools,
      artifacts: [],
    };
    segCache.intermediate = built;
    return built;
  }
  if (segCache.normal) return segCache.normal;
  const thinking = segment.thinking;
  const built: Run = {
    id: summary.runId,
    status: summary.status,
    error: summary.error,
    createdAt: summary.startedAt,
    updatedAt: summary.finishedAt ?? summary.updatedAt,
    taskId: summary.taskId,
    agentId: summary.agentId,
    runtimeKind: summary.runtimeKind,
    runtimeModel: summary.runtimeModel,
    usage: summary.usage,
    cliLogCount: summary.cliLogCount,
    ...(thinking?.length ? { thinking } : {}),
    tools: segment.tools,
    artifacts: [],
  };
  segCache.normal = built;
  return built;
}

type ActiveDeliveryChoice = "steer" | "interrupt" | "queue";

function DeliveryModeIcon({ mode }: { mode: ActiveDeliveryChoice }) {
  if (mode === "steer") {
    return (
      <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9.2 2.2 4.3 8.5h4l-1.5 5.3 4.9-6.3h-4l1.5-5.3Z" />
      </svg>
    );
  }
  if (mode === "interrupt") {
    return (
      <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.2 7.2a4.8 4.8 0 1 1 1.4 3.5" />
        <path d="M3.2 3.8v3.4h3.4" />
      </svg>
    );
  }
  return (
    <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2.1 1.3" />
    </svg>
  );
}

function MatterDeliveryModePicker({
  mode,
  supportsLiveSteer,
  disabled = false,
  onChange,
}: {
  mode: ActiveDeliveryChoice;
  supportsLiveSteer: boolean;
  disabled?: boolean;
  onChange: (next: ActiveDeliveryChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const effectiveMode: ActiveDeliveryChoice = mode === "steer" && !supportsLiveSteer ? "interrupt" : mode;
  const options: {
    id: ActiveDeliveryChoice;
    label: string;
    desc: string;
    tone: "auto" | "danger" | "readonly";
    badge?: string;
  }[] = [
    ...(supportsLiveSteer ? [{
      id: "steer" as const,
      label: "即时插话",
      desc: "直接注入当前执行中的 Codex 轮次，不断上下文（不可插话时自动打断切入）",
      tone: "auto" as const,
      badge: "推荐",
    }] : []),
    {
      id: "interrupt",
      label: "打断并执行",
      desc: "立刻中止当前正在跑的步骤，无缝续接同一会话立即执行你的补充要求",
      tone: "danger",
      ...(!supportsLiveSteer ? { badge: "推荐" } : {}),
    },
    {
      id: "queue",
      label: "排队等待",
      desc: "不打断当前步骤，等本轮结束后再依次执行",
      tone: "readonly",
    },
  ];
  const current = options.find((opt) => opt.id === effectiveMode) ?? options[0]!;

  return (
    <div className="pp-safety-picker pp-delivery-picker" ref={rootRef}>
      <button
        type="button"
        className="pp-safety-trigger"
        data-tone={current.tone}
        data-open={open || undefined}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`任务运行中消息方式：${current.label} — ${current.desc}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
      >
        <DeliveryModeIcon mode={effectiveMode} />
        <span className="pp-safety-trigger-label">{current.label}</span>
        <svg
          className="pp-safety-trigger-chevron"
          width="11"
          height="11"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m3.5 4.75 2.5 2.5 2.5-2.5" />
        </svg>
      </button>

      {open && (
        <div className="pp-safety-popover pp-delivery-popover" role="menu" aria-label="选择运行中消息投递方式">
          <div className="pp-safety-popover-head">
            <span className="pp-safety-popover-title">运行中发送方式</span>
            <span className="pp-safety-popover-engine">{supportsLiveSteer ? "支持实时插话" : "单轮串行"}</span>
          </div>
          <div className="pp-safety-popover-list">
            {options.map((opt) => {
              const isSelected = opt.id === effectiveMode;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  className="pp-safety-option"
                  data-tone={opt.tone}
                  data-selected={isSelected || undefined}
                  onClick={() => {
                    onChange(opt.id);
                    setOpen(false);
                  }}
                >
                  <span className="pp-safety-option-icon" data-tone={opt.tone}>
                    <DeliveryModeIcon mode={opt.id} />
                  </span>
                  <span className="pp-safety-option-copy">
                    <span className="pp-safety-option-top">
                      <span className="pp-safety-option-name">{opt.label}</span>
                      {opt.badge && <span className="pp-safety-default-tag">{opt.badge}</span>}
                    </span>
                    <span className="pp-safety-option-desc">{opt.desc}</span>
                  </span>
                  <span className="pp-safety-option-check" aria-hidden="true">
                    {isSelected && (
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m3.5 8.5 3 3 6-6.5" />
                      </svg>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

const exactClockFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatThreadTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return exactClockFormatter.format(ts);
}

const SUBTASK_STATUS_META: Record<BackgroundTask["status"], { label: string; tone: "done" | "busy" | "warn" | "error" | "muted" }> = {
  completed: { label: "已完成", tone: "done" },
  running: { label: "执行中", tone: "busy" },
  queued: { label: "排队中", tone: "muted" },
  failed: { label: "受阻", tone: "error" },
  interrupted: { label: "已中断", tone: "warn" },
  stopped: { label: "已停止", tone: "muted" },
};

function SubtaskStatusGlyph({ status }: { status: BackgroundTask["status"] }) {
  if (status === "completed") return <MatterStatusGlyph kind="closed" />;
  if (status === "running") return <MatterStatusGlyph kind="in_progress" />;
  if (status === "interrupted") return <MatterStatusGlyph kind="interrupted" />;
  if (status === "queued") return <MatterStatusGlyph kind="waiting" />;
  if (status === "stopped") return <MatterStatusGlyph kind="cancelled" />;
  return (
    <svg className="pp-subtask-status-icon" data-tone="error" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
      <path d="m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </svg>
  );
}

function SystemNoticeGlyph({ icon }: { icon: SystemNoticeIcon }) {
  switch (icon) {
    case "resume":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5.2 3.8 12 8l-6.8 4.2V3.8Z" />
        </svg>
      );
    case "action":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.2 2.2 4.3 8.5h4l-1.5 5.3 4.9-6.3h-4l1.5-5.3Z" />
        </svg>
      );
    case "clock":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2.1 1.3" />
        </svg>
      );
    case "switch":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.2 5.5h9.6m0 0-2.4-2.3M12.8 5.5l-2.4 2.3M12.8 10.5H3.2m0 0 2.4-2.3M3.2 10.5l2.4 2.3" />
        </svg>
      );
    case "shield":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 13 4.3v3.4c0 3-2.1 5.3-5 6.1-2.9-.8-5-3.1-5-6.1V4.3L8 2.2Z" />
          <path d="m5.8 8.1 1.5 1.5 3-3.1" />
        </svg>
      );
    case "doc":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
          <path d="M9.5 2.5v3h3M6 8.6h4M6 10.9h2.6" />
        </svg>
      );
    case "branch":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="4.5" cy="4" r="1.5" />
          <circle cx="11.5" cy="4" r="1.5" />
          <circle cx="4.5" cy="12" r="1.5" />
          <path d="M4.5 5.5v5M11.5 5.5c0 2.5-2.2 3.2-7 3.2" />
        </svg>
      );
    case "review":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="7.4" cy="7.4" r="4.2" />
          <path d="m10.6 10.6 2.8 2.8" />
        </svg>
      );
    case "retry":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.2 7.2a4.8 4.8 0 1 1 1.4 3.5" />
          <path d="M3.2 3.8v3.4h3.4" />
        </svg>
      );
    case "alert":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5.1v3.3" />
          <circle cx="8" cy="10.9" r="0.65" fill="currentColor" stroke="none" />
        </svg>
      );
    case "spark":
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4 9.5 6.5 13.6 8 9.5 9.5 8 13.6 6.5 9.5 2.4 8 6.5 6.5 8 2.4Z" />
        </svg>
      );
    default:
      return (
        <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 7.2v3.3" />
          <circle cx="8" cy="5.2" r="0.65" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

type SystemNoticePresentation = Extract<MatterTimelinePresentation, { kind: "system_notice" }>;

function ThreadSystemEventRow({ notice }: { notice: SystemNoticePresentation }) {
  const [expanded, setExpanded] = useState(false);
  const detailText = notice.detail?.trim() ?? "";
  const canExpand = Boolean(detailText);
  const inlineContent = (
    <>
      <span className="pp-thread-system-icon" data-tone={notice.tone}>
        <SystemNoticeGlyph icon={notice.icon} />
      </span>
      {notice.badge && (
        <span className="pp-thread-system-badge" data-tone={notice.badge.tone}>
          {notice.badge.label}
        </span>
      )}
      {notice.actorText && (
        <span className="pp-thread-system-actor">{notice.actorText}</span>
      )}
      <span className="pp-thread-system-label">{notice.label}</span>
      {notice.note && (
        <span className="pp-thread-system-note">· {notice.note}</span>
      )}
      <time className="pp-thread-system-time">{formatThreadTime(notice.displayAt)}</time>
      {canExpand && (
        <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
      )}
    </>
  );

  return (
    <div
      className="pp-thread-system-event"
      data-tone={notice.tone}
      data-expanded={expanded || undefined}
      role="status"
    >
      <div className="pp-thread-system-bar">
        <span className="pp-thread-system-rule" aria-hidden="true" />
        {canExpand ? (
          <button
            type="button"
            className="pp-thread-system-trigger"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {inlineContent}
          </button>
        ) : (
          <div className="pp-thread-system-static">{inlineContent}</div>
        )}
        <span className="pp-thread-system-rule" aria-hidden="true" />
      </div>
      {expanded && canExpand && (
        <div className="pp-thread-system-detail">{detailText}</div>
      )}
    </div>
  );
}

export const MatterXrayView = memo(function MatterXrayView({
  xray,
  fallbackMatter,
  allMatters = [],
  agents,
  projects = [],
  approvals,
  logsByRun,
  embedded = false,
  viewerAgentId,
  switcherTasks,
  onSelectSwitcherTask,
  onCreateTask,
  onChangeProject,
  onCreateProject,
  headerLeading,
  headerExtraActions,
  onBack,
  onOpenFullPage,
  onRefresh,
  onResolveApproval,
  onInstructMatter,
  onPrioritizeFollowup,
  onCancelFollowup,
  onStopTask,
  onRetryTask,
  onDeleteTask,
  onLoadLogs,
  onOpenLink: onExternalOpenLink,
  onMarkViewed,
  onSetDisposition,
  onRequestWait,
  onTriggerNextAction,
  runtimeProviders = [],
  onRetryWithRuntime,
  queueContext,
  availableSkills = [],
  playbooks = [],
  focusedApprovalId,
  onConsumeFocusedApproval,
  initialDocumentId,
  onConsumeInitialDocument,
  ownerProvider,
  safetyOverrideMode,
  savingPartnerSafetyMode = false,
  onSelectSafetyMode,
  onResetSafetyMode,
  onSetPartnerDefaultSafetyMode,
  browserSnapshot,
  onBrowserSnapshotChange,
  onOpenBrowserSettings,
  preferredBrowserTabId,
  browserRevealRequest,
  onConsumeBrowserReveal,
  browserOccluded = false,
  tools = [],
  companionToolRequest,
  onConsumeCompanionToolRequest,
  onCompanionToolStateChange,
  onMountedMatterChange,
  onOpenProjectTools,
  onOpenGlobalTools,
  onToolsChanged,
}: {
  xray?: MatterXray;
  fallbackMatter?: MatterSummary;
  allMatters?: MatterSummary[];
  agents: AgentProfile[];
  projects?: TaskProject[];
  approvals: ApprovalRequest[];
  logsByRun: Record<string, CliLogEntry[]>;
  embedded?: boolean;
  viewerAgentId?: string;
  switcherTasks?: AgentMatterItem[];
  onSelectSwitcherTask?: (nextTaskId: string) => void;
  onCreateTask?: () => void;
  onChangeProject?: (taskId: string, projectId: string | null) => Promise<void> | void;
  onCreateProject?: () => void;
  headerLeading?: ReactNode;
  headerExtraActions?: ReactNode;
  onBack?: () => void;
  onOpenFullPage?: (rootTaskId: string) => void;
  onRefresh: (rootTaskId: string) => void;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<void> | void;
  onInstructMatter: (
    rootTaskId: string,
    instruction: string,
    attachments?: AgentDraftAttachment[],
    deliveryMode?: MatterInstructionDeliveryMode,
  ) => Promise<void> | void;
  onPrioritizeFollowup?: (followupTaskId: string, rootTaskId: string) => Promise<void> | void;
  onCancelFollowup?: (followupTaskId: string, rootTaskId: string) => Promise<void> | void;
  onStopTask: (taskId: string) => Promise<void> | void;
  onRetryTask: (taskId: string) => void;
  onDeleteTask?: (matter: MatterSummary) => void;
  onLoadLogs: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onMarkViewed?: (rootTaskId: string) => void;
  onSetDisposition?: (rootTaskId: string, disposition: MatterDisposition) => Promise<void> | void;
  onRequestWait?: (matter: MatterSummary) => void;
  onTriggerNextAction?: (rootTaskId: string, actionId: string) => Promise<void> | void;
  runtimeProviders?: readonly RuntimeProviderRecord[];
  onRetryWithRuntime?: (rootTaskId: string, runtimeProviderId: string) => Promise<void> | void;
  queueContext?: {
    currentIndex: number;
    total: number;
    onPrev?: () => void;
    onNext?: () => void;
  } | null;
  availableSkills?: readonly ComposerSkillItem[];
  playbooks?: readonly QuickAction[];
  focusedApprovalId?: string | null;
  onConsumeFocusedApproval?: () => void;
  initialDocumentId?: string | null;
  onConsumeInitialDocument?: () => void;
  ownerProvider?: RuntimeProviderRecord | null;
  safetyOverrideMode?: ExecutionSafetyMode | null;
  savingPartnerSafetyMode?: boolean;
  onSelectSafetyMode?: (mode: ExecutionSafetyMode) => void;
  onResetSafetyMode?: () => void;
  onSetPartnerDefaultSafetyMode?: (agent: AgentProfile, mode: ExecutionSafetyMode) => Promise<void> | void;
  browserSnapshot?: BrowserWorkspaceSnapshot | null;
  onBrowserSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  onOpenBrowserSettings?: () => void;
  preferredBrowserTabId?: string | null;
  browserRevealRequest?: { tabId?: string; nonce: number } | null;
  onConsumeBrowserReveal?: () => void;
  browserOccluded?: boolean;
  tools?: readonly ToolRegistryRecord[];
  companionToolRequest?: { toolId: string; projectId?: string; toggle?: boolean; nonce: number } | null;
  onConsumeCompanionToolRequest?: () => void;
  onCompanionToolStateChange?: (state: { open: boolean; toolId: string | null }) => void;
  onMountedMatterChange?: (matterId: string | null) => void;
  onOpenProjectTools?: (projectId: string, toolId?: string) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
}) {
  const {
    store: instructionDraftStore,
    updateDraft: setInstructionDraft,
    hasText: instructionHasText,
    hasAttachments: instructionHasAttachments,
  } = useIsolatedAgentDraft();
  const [handoffBusyKey, setHandoffBusyKey] = useState<string | null>(null);
  const [headerProjectPickerOpen, setHeaderProjectPickerOpen] = useState(false);
  const headerProjectBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeHeaderProjectPicker = useCallback(() => setHeaderProjectPickerOpen(false), []);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const headerMoreRef = useRef<HTMLDivElement | null>(null);
  const headerMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [retryEnginePickerOpen, setRetryEnginePickerOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [crossReviewOpen, setCrossReviewOpen] = useState(false);
  const [crossReviewProviderId, setCrossReviewProviderId] = useState("");
  const [crossReviewFocus, setCrossReviewFocus] = useState("");
  const [crossReviewBusy, setCrossReviewBusy] = useState(false);
  const [crossReviewError, setCrossReviewError] = useState("");
  const lastMarkedViewedKeyRef = useRef<string>("");
  const allMattersById = useMemo(
    () => new Map(allMatters.map((m) => [m.task.id, m])),
    [allMatters],
  );
  const currentMatterForViewHook = xray?.matter ?? fallbackMatter;
  const currentMatterIdForViewHook = currentMatterForViewHook?.task.id ?? "";
  const currentMatterDeliveredAt = currentMatterForViewHook?.lastDeliveredAt
    ?? currentMatterForViewHook?.task.finishedAt
    ?? currentMatterForViewHook?.task.updatedAt
    ?? 0;
  const currentMatterUnseen = currentMatterForViewHook ? isMatterUnseen(currentMatterForViewHook) : false;

  useEffect(() => {
    setRetryEnginePickerOpen(false);
    setCrossReviewOpen(false);
    setCrossReviewError("");
    setHeaderMoreOpen(false);
  }, [currentMatterIdForViewHook]);

  useEffect(() => {
    if (!headerMoreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (headerMoreRef.current && !headerMoreRef.current.contains(event.target as Node)) {
        setHeaderMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setHeaderMoreOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMoreOpen]);

  useEffect(() => {
    if (!onMarkViewed || !currentMatterIdForViewHook || !currentMatterUnseen) return;
    const markKey = `${currentMatterIdForViewHook}:${currentMatterDeliveredAt}`;
    if (lastMarkedViewedKeyRef.current === markKey) return;
    lastMarkedViewedKeyRef.current = markKey;
    onMarkViewed(currentMatterIdForViewHook);
  }, [onMarkViewed, currentMatterIdForViewHook, currentMatterDeliveredAt, currentMatterUnseen]);
  const [instructing, setInstructing] = useState(false);
  const [deliveryPref, setDeliveryPref] = useState<ActiveDeliveryChoice>("steer");
  const [busyFollowupId, setBusyFollowupId] = useState<string | null>(null);
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [previewArtifact, setPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [previewToolImage, setPreviewToolImage] = useState<ToolImageTarget | null>(null);
  const [docSidebarOpen, setDocSidebarOpen] = useState(false);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [matterDocOpenSeq, setMatterDocOpenSeq] = useState(0);
  const [activeSidebarArtifact, setActiveSidebarArtifact] = useState<AgentArtifactFile | null>(null);
  const [matterArtifactOpenSeq, setMatterArtifactOpenSeq] = useState(0);
  const [embeddedPreviewArtifact, setEmbeddedPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [expandedSubtaskId, setExpandedSubtaskId] = useState<string | null>(null);
  const [subtaskActionBusy, setSubtaskActionBusy] = useState<string | null>(null);
  const [subtaskError, setSubtaskError] = useState<string>("");
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const [newSubtaskAgentId, setNewSubtaskAgentId] = useState("");
  const [embeddedSubtasksOpen, setEmbeddedSubtasksOpen] = useState(false);
  const [taskSwitcherOpen, setTaskSwitcherOpen] = useState(false);
  const [switcherRoleFilter, setSwitcherRoleFilter] = useState<"all" | "owner" | "participant">("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const taskSwitcherRef = useRef<HTMLDivElement>(null);
  const [overviewTab, setOverviewTab] = useState<MatterOverviewTabId | null>(null);
  const [workspaceRefreshSeq, setWorkspaceRefreshSeq] = useState(0);
  const [ledgerBusy, setLedgerBusy] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [highlightedTurnTaskId, setHighlightedTurnTaskId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const threadStreamElRef = useRef<HTMLDivElement | null>(null);
  const [companionToolId, setCompanionToolId] = useState<string | null>(null);
  const [companionToolReloadSeq, setCompanionToolReloadSeq] = useState(0);
  const taskSidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.taskRailWidth",
    defaultWidth: 360,
    minWidth: 280,
    defaultExtensionId: "overview",
  });
  const [threadLayoutRef, threadLayoutWidth] = useContainerWidth<HTMLDivElement>();
  const [mainHeadRef, mainHeadWidth] = useContainerWidth<HTMLDivElement>();

  const taskPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: threadLayoutWidth,
      centerMin: CONVERSATION_STREAM_MIN_WIDTH,
      right: {
        open: !embedded && taskSidebar.open && !taskSidebar.fullscreen,
        desired: taskSidebar.width,
        min: 280,
      },
    }),
    [threadLayoutWidth, embedded, taskSidebar.open, taskSidebar.fullscreen, taskSidebar.width],
  );
  const isCompactThread = !embedded && threadLayoutWidth > 0 && taskPaneLayout.centerWidth <= 420;
  const compactHeaderActions = !embedded && mainHeadWidth > 0 && mainHeadWidth < 500;

  useEffect(() => {
    if (!compactHeaderActions) setHeaderMoreOpen(false);
  }, [compactHeaderActions]);

  const matter = xray?.matter ?? fallbackMatter;
  const matterId = matter?.task.id;
  const workingLedger = matter?.workingLedger;
  const ledgerStats = useMemo(() => summarizeLedgerPresentation(workingLedger), [workingLedger]);
  const matterProjectId = matter?.task.projectId ?? null;
  const matterProject = useMemo(
    () => (matterProjectId ? projects.find((p) => p.id === matterProjectId) ?? null : null),
    [matterProjectId, projects],
  );

  const prevMatterIdRef = useRef<string | undefined>(matterId);
  const prevProjectIdRef = useRef<string | null>(matterProjectId);
  const taskSidebarOpenRef = useRef(taskSidebar.open);
  taskSidebarOpenRef.current = taskSidebar.open;
  const taskSidebarExtRef = useRef(taskSidebar.activeExtensionId);
  taskSidebarExtRef.current = taskSidebar.activeExtensionId;

  useEffect(() => {
    if (prevMatterIdRef.current === matterId) return;
    const prevProjId = prevProjectIdRef.current;
    prevMatterIdRef.current = matterId;
    prevProjectIdRef.current = matterProjectId;
    setInstructionDraft(emptyAgentDraft());
    setPreviewArtifact(null);
    setHandoffBusyKey(null);
    setExpandedSubtaskId(null);
    setEmbeddedSubtasksOpen(false);
    setTaskSwitcherOpen(false);
    setDocSidebarOpen(false);
    setActiveDocId(null);
    setMatterDocOpenSeq(0);
    setActiveSidebarArtifact(null);
    setMatterArtifactOpenSeq(0);
    setEmbeddedPreviewArtifact(null);
    setStoppingTaskId(null);
    taskSidebar.setFullscreen(false);
    const keepProjectCompanionTool = Boolean(
      taskSidebarOpenRef.current
      && taskSidebarExtRef.current === "tools"
      && prevProjId
      && prevProjId === matterProjectId,
    );
    if (!browserRevealRequest && !initialDocumentId && !companionToolRequest && !keepProjectCompanionTool) {
      setCompanionToolId(null);
      taskSidebar.setOpen(false);
      taskSidebar.setActiveExtensionId("overview");
    }
  }, [matterId, matterProjectId, browserRevealRequest, initialDocumentId, companionToolRequest, taskSidebar.setFullscreen, taskSidebar.setOpen, taskSidebar.setActiveExtensionId]);

  useEffect(() => {
    if (!taskSwitcherOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (taskSwitcherRef.current && !taskSwitcherRef.current.contains(e.target as Node)) {
        setTaskSwitcherOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setTaskSwitcherOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [taskSwitcherOpen]);

  const switcherList = useMemo(() => switcherTasks ?? [], [switcherTasks]);
  const switcherOwnerCount = useMemo(
    () => switcherList.filter((item) => item.role === "owner").length,
    [switcherList],
  );
  const switcherParticipantCount = switcherList.length - switcherOwnerCount;
  const filteredSwitcherList = useMemo(() => {
    if (switcherRoleFilter === "all") return switcherList;
    return switcherList.filter((item) => item.role === switcherRoleFilter);
  }, [switcherList, switcherRoleFilter]);

  useEffect(() => {
    if (switcherRoleFilter === "owner" && switcherOwnerCount === 0) {
      setSwitcherRoleFilter("all");
    } else if (switcherRoleFilter === "participant" && switcherParticipantCount === 0) {
      setSwitcherRoleFilter("all");
    }
  }, [switcherRoleFilter, switcherOwnerCount, switcherParticipantCount]);

  useEffect(() => {
    if (embedded || !onBack) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || previewArtifact || previewToolImage || taskSidebar.fullscreen) return;
      if (document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embedded, onBack, previewArtifact, previewToolImage, taskSidebar.fullscreen]);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const subtasks = useMemo(() => xray?.subtasks ?? [], [xray?.subtasks]);
  const timeline = useMemo(() => xray?.timeline ?? [], [xray?.timeline]);
  const artifacts = useMemo(
    () => xray?.artifacts ?? matter?.task.result?.artifacts ?? [],
    [xray?.artifacts, matter?.task.result?.artifacts],
  );
  const inputArtifacts = useMemo(
    () => xray?.inputArtifacts ?? [],
    [xray?.inputArtifacts],
  );
  const artifactsById = useMemo(() => new Map(artifacts.map((a) => [a.id, a])), [artifacts]);
  const inputArtifactsById = useMemo(() => new Map(inputArtifacts.map((a) => [a.id, a])), [inputArtifacts]);
  const matterSharedArtifacts = useMemo<SharedArtifactItem[]>(() => {
    const ownerAgent = matter?.ownerAgentId ? agentsById.get(matter.ownerAgentId) : undefined;
    const metaById = new Map<string, { origin: "user" | "agent"; senderName?: string; timestamp?: number }>();
    for (const artId of matter?.task.attachmentIds ?? []) {
      if (!metaById.has(artId)) {
        metaById.set(artId, {
          origin: "user",
          senderName: "我",
          timestamp: matter?.task.createdAt,
        });
      }
    }
    for (const ev of timeline) {
      if (!ev.artifactIds?.length) continue;
      const isBoss = isBossInstructionItem(ev);
      const fromAgent = !isBoss && ev.fromAgentId ? agentsById.get(ev.fromAgentId) : undefined;
      for (const artId of ev.artifactIds) {
        if (!metaById.has(artId)) {
          metaById.set(artId, {
            origin: isBoss ? "user" : "agent",
            senderName: isBoss ? "我" : (fromAgent?.name ?? ownerAgent?.name),
            timestamp: ev.at,
          });
        }
      }
    }
    for (const sub of subtasks) {
      const subAgent = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : ownerAgent;
      for (const art of sub.result?.artifacts ?? []) {
        if (!metaById.has(art.id)) {
          metaById.set(art.id, {
            origin: "agent",
            senderName: subAgent?.name ?? ownerAgent?.name,
            timestamp: art.createdAt || sub.finishedAt || sub.updatedAt,
          });
        }
      }
    }
    const mergedById = new Map<string, Artifact>();
    for (const art of artifacts) mergedById.set(art.id, art);
    for (const art of inputArtifacts) {
      if (!mergedById.has(art.id)) mergedById.set(art.id, art);
      if (!metaById.has(art.id)) {
        metaById.set(art.id, { origin: "user", senderName: "我", timestamp: art.createdAt });
      }
    }
    return [...mergedById.values()]
      .map((art): SharedArtifactItem => {
        const meta = metaById.get(art.id);
        return {
          artifact: art,
          origin: meta?.origin ?? "agent",
          senderName: meta?.senderName ?? ownerAgent?.name,
          timestamp: meta?.timestamp ?? art.createdAt ?? matter?.task.updatedAt,
        };
      })
      .sort((a, b) => (b.timestamp ?? b.artifact.createdAt) - (a.timestamp ?? a.artifact.createdAt));
  }, [artifacts, inputArtifacts, timeline, subtasks, agentsById, matter?.ownerAgentId, matter?.task.attachmentIds, matter?.task.createdAt, matter?.task.updatedAt]);
  const runsByTask = xray?.runsByTask ?? {};

  const pendingDecisions = useMemo(() => {
    if (!matterId) return [];
    const live = selectMatterPendingApprovals(approvals, matterId);
    if (live.length > 0 || approvals.length < 50) return live;
    const fromXray = (xray?.decisions ?? []).filter((d) => d.status === "pending");
    return [...fromXray].sort((a, b) => a.createdAt - b.createdAt);
  }, [matterId, xray?.decisions, approvals]);

  const openArtifactPreview = useCallback((art: AgentArtifactFile) => {
    if (shouldPreviewArtifactInSidebar(art)) {
      if (embedded) {
        setDocSidebarOpen(false);
        setEmbeddedPreviewArtifact(art);
      } else {
        setActiveDocId(null);
        setActiveSidebarArtifact(art);
        setMatterArtifactOpenSeq((n) => n + 1);
        taskSidebar.openExtension("files");
      }
      return;
    }
    setPreviewArtifact(art);
  }, [embedded, taskSidebar.openExtension]);

  const artifactsByIdRef = useRef(artifactsById);
  artifactsByIdRef.current = artifactsById;
  const inputArtifactsByIdRef = useRef(inputArtifactsById);
  inputArtifactsByIdRef.current = inputArtifactsById;
  const onExternalOpenLinkRef = useRef(onExternalOpenLink);
  onExternalOpenLinkRef.current = onExternalOpenLink;
  const openArtifactPreviewRef = useRef(openArtifactPreview);
  openArtifactPreviewRef.current = openArtifactPreview;

  const onOpenLink = useCallback((url: string) => {
    const internal = agentInternalLink(url);
    if (internal?.kind === "artifact") {
      const localArt = artifactsByIdRef.current.get(internal.id) ?? inputArtifactsByIdRef.current.get(internal.id);
      if (localArt) {
        openArtifactPreviewRef.current(localArt);
        return;
      }
      void invoke<Artifact>("agent_artifact_get", { id: internal.id })
        .then((file) => openArtifactPreviewRef.current(file))
        .catch(() => onExternalOpenLinkRef.current(url));
      return;
    }
    onExternalOpenLinkRef.current(url);
  }, []);

  const onOpenAgent = useCallback((agentId: string) => {
    onOpenLink(`keyline://agent/${encodeURIComponent(agentId)}`);
  }, [onOpenLink]);

  useEffect(() => {
    if (!initialDocumentId || !matterId) return;
    setActiveDocId(initialDocumentId);
    setActiveSidebarArtifact(null);
    setEmbeddedPreviewArtifact(null);
    if (embedded) {
      setDocSidebarOpen(true);
    } else {
      setMatterDocOpenSeq((n) => n + 1);
      taskSidebar.openExtension("files");
    }
    onConsumeInitialDocument?.();
  }, [embedded, initialDocumentId, matterId, onConsumeInitialDocument, taskSidebar.openExtension]);

  useEffect(() => {
    if (embedded || !browserRevealRequest || !matterId) return;
    taskSidebar.openExtension("browser");
    onConsumeBrowserReveal?.();
  }, [embedded, browserRevealRequest, matterId, taskSidebar.openExtension, onConsumeBrowserReveal]);

  const taskToolsExt = useConversationToolsExtension({
    project: matterProject,
    projects,
    tools,
    selectedToolId: companionToolId,
    reloadNonce: companionToolReloadSeq,
    onSelectToolId: setCompanionToolId,
    onOpenProjectTools,
    onOpenGlobalTools,
    onToolsChanged,
    onOpenLink,
  });

  useEffect(() => {
    if (embedded || !companionToolRequest || !matterId) return;
    const requestedTool = tools.find(
      (t) => t.enabled && (t.id === companionToolRequest.toolId || t.slug === companionToolRequest.toolId),
    );
    if (!requestedTool) {
      onConsumeCompanionToolRequest?.();
      return;
    }
    const isSameOpen = Boolean(
      companionToolRequest.toggle
      && taskSidebarOpenRef.current
      && taskSidebarExtRef.current === "tools"
      && taskToolsExt.activeTool?.id === requestedTool.id,
    );
    if (isSameOpen) {
      taskSidebar.setOpen(false);
    } else {
      setCompanionToolId(requestedTool.id);
      if (!companionToolRequest.toggle) {
        setCompanionToolReloadSeq((n) => n + 1);
      }
      taskSidebar.openExtension("tools");
    }
    onConsumeCompanionToolRequest?.();
  }, [
    companionToolRequest,
    embedded,
    matterId,
    onConsumeCompanionToolRequest,
    taskSidebar.openExtension,
    taskSidebar.setOpen,
    taskToolsExt.activeTool?.id,
    tools,
  ]);

  const onMountedMatterChangeRef = useRef(onMountedMatterChange);
  onMountedMatterChangeRef.current = onMountedMatterChange;
  useEffect(() => {
    if (embedded) return;
    onMountedMatterChangeRef.current?.(matterId ?? null);
    return () => {
      onMountedMatterChangeRef.current?.(null);
    };
  }, [embedded, matterId]);

  useEffect(() => {
    if (!taskToolsExt.extension && taskSidebar.activeExtensionId === "tools") {
      taskSidebar.setActiveExtensionId("overview");
    }
  }, [taskSidebar.activeExtensionId, taskSidebar.setActiveExtensionId, taskToolsExt.extension]);

  const onCompanionToolStateChangeRef = useRef(onCompanionToolStateChange);
  onCompanionToolStateChangeRef.current = onCompanionToolStateChange;
  useEffect(() => {
    const isOpen = Boolean(!embedded && taskSidebar.open && taskSidebar.activeExtensionId === "tools" && taskToolsExt.activeTool);
    onCompanionToolStateChangeRef.current?.({
      open: isOpen,
      toolId: isOpen ? (taskToolsExt.activeTool?.id ?? null) : null,
    });
  }, [embedded, taskSidebar.open, taskSidebar.activeExtensionId, taskToolsExt.activeTool]);

  useEffect(() => () => {
    onCompanionToolStateChangeRef.current?.({ open: false, toolId: null });
  }, []);

  const matterDocsForSidebar = useMemo(() => xray?.documents ?? [], [xray?.documents]);
  const taskFilesRefreshToken = matter
    ? `${matter.task.id}:${matter.task.updatedAt}:${matter.matterPhase}:${artifacts.length}:${matterDocsForSidebar.length}:${workspaceRefreshSeq}`
    : "";

  const taskFilesExtension = useConversationFilesExtension({
    scope: "matter",
    taskId: matterId,
    artifacts,
    sharedArtifacts: matterSharedArtifacts,
    documents: matterDocsForSidebar,
    activeDocId,
    docOpenSeq: matterDocOpenSeq,
    activeArtifact: activeSidebarArtifact,
    artifactOpenSeq: matterArtifactOpenSeq,
    agentsById,
    defaultChannelId: matter?.task.channelId,
    defaultRootTaskId: matterId,
    refreshToken: taskFilesRefreshToken,
    open: !embedded && taskSidebar.open,
    active: !embedded && taskSidebar.activeExtensionId === "files",
    fullscreen: taskSidebar.fullscreen,
    showDocs: true,
    onSelectDoc: (docId) => {
      setActiveDocId(docId);
      setActiveSidebarArtifact(null);
    },
    onSelectArtifact: (art) => {
      setActiveSidebarArtifact(art);
      if (art) setActiveDocId(null);
    },
    onDocumentChanged: (saved) => {
      setActiveDocId(saved.id);
      if (matterId) onRefresh(matterId);
    },
    onRefreshShared: () => {
      if (matterId) onRefresh(matterId);
    },
    onOpenLink,
  });

  const taskBrowserExt = useConversationBrowserExtension({
    scope: {
      kind: "matter",
      ...(matterId ? { taskId: matterId } : {}),
    },
    snapshot: browserSnapshot,
    onSnapshotChange: onBrowserSnapshotChange,
    preferredTabId: preferredBrowserTabId,
    occluded: browserOccluded || Boolean(previewArtifact) || Boolean(previewToolImage),
    onOpenSettings: onOpenBrowserSettings,
  });

  const rootRunSummary = matterId ? runsByTask[matterId] : undefined;

  const threadModel = useMemo(
    () => (matter
      ? buildMatterThreadModel({ matter, timeline, rootRunSummary, runsByTask })
      : null),
    [matter, timeline, rootRunSummary, runsByTask],
  );

  const hasRenderedRootTurn = useMemo(
    () => Boolean(threadModel?.entries.some(
      (e) => e.kind === "root_report" || e.kind === "root_terminal" || e.kind === "root_interim",
    )),
    [threadModel],
  );

  const foldedApprovals = useMemo(
    () => (matter
      ? collectFoldedRunApprovals({
          matter,
          decisions: xray?.decisions,
          runsByTask,
          timeline,
          subtasks,
          hasRenderedRootTurn,
        })
      : {
          approvalsByRunId: new Map<string, ApprovalRequest[]>(),
          foldedDecisionIds: new Set<string>(),
          sidebarApprovalsByRunId: new Map<string, ApprovalRequest[]>(),
        }),
    [matter, xray?.decisions, runsByTask, timeline, subtasks, hasRenderedRootTurn],
  );

  const entryApprovalsById = useMemo(() => {
    const result = new Map<string, ApprovalRequest[]>();
    if (!threadModel || !matter) return result;
    const claimedByRun = new Map<string, Set<string>>();
    for (const entry of threadModel.entries) {
      if (entry.kind === "run_segment") {
        const all = foldedApprovals.approvalsByRunId.get(entry.runId);
        if (!all?.length) continue;
        const claimed = claimedByRun.get(entry.runId) ?? new Set<string>();
        const slice = all.filter((ap) => !claimed.has(ap.id) && (ap.createdAt ?? ap.resolvedAt ?? 0) <= entry.segment.endedAt);
        for (const ap of slice) claimed.add(ap.id);
        claimedByRun.set(entry.runId, claimed);
        if (slice.length) result.set(entry.id, slice);
        continue;
      }
      const runId = (entry.kind === "root_report" || entry.kind === "root_terminal" || entry.kind === "root_interim")
        ? rootRunSummary?.runId
        : (entry.kind === "timeline" && (entry.item.kind === "followup" || entry.item.kind === "subtask_event") && entry.item.taskId
          ? runsByTask[entry.item.taskId]?.runId
          : undefined);
      if (!runId) continue;
      const all = foldedApprovals.approvalsByRunId.get(runId);
      if (!all?.length) continue;
      const claimed = claimedByRun.get(runId);
      const remaining = claimed ? all.filter((ap) => !claimed.has(ap.id)) : all;
      if (remaining.length) result.set(entry.id, remaining);
    }
    return result;
  }, [threadModel, matter, foldedApprovals.approvalsByRunId, rootRunSummary?.runId, runsByTask]);

  const threadEntryCount = threadModel?.entries.length ?? 0;
  const lastTimelineItem = timeline.length > 0 ? timeline[timeline.length - 1] : undefined;
  const activeRunScrollSignature = Object.values(runsByTask)
    .filter((r) => r.status === "running")
    .map((r) => `${r.runId}:${r.tools.length}:${r.cliLogCount}:${r.updatedAt}`)
    .join(",");
  const threadContentVersion = [
    xray ? "xray" : "fallback",
    threadEntryCount,
    matter?.task.updatedAt ?? 0,
    matter?.bossSummary?.length ?? 0,
    matter?.task.result?.text?.length ?? 0,
    pendingDecisions.length,
    xray?.documents?.length ?? 0,
    lastTimelineItem?.id ?? "",
    lastTimelineItem?.body?.length ?? 0,
    activeRunScrollSignature,
  ].join(":");
  const threadScroll = useConversationStreamScroll({
    resetKey: `${matterId ?? ""}:${embedded ? (docSidebarOpen || embeddedPreviewArtifact ? "doc" : "thread") : "page"}`,
    contentVersion: threadContentVersion,
  });

  const matterSlashCommands = useMemo(
    () => BUILTIN_SLASH_COMMANDS.filter((cmd) => cmd.kind === "mode"),
    [],
  );

  const activeMentionAgents = useMemo(
    () => agents.filter((a) => !a.archived),
    [agents],
  );

  const matterMentionDocs = useMemo<ComposerDocumentItem[]>(
    () => (xray?.documents ?? []).map((doc) => ({
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
    })),
    [xray?.documents],
  );

  const handleSearchMatterWorkspaceFiles = useCallback(async (query: string): Promise<WorkspaceFileEntry[]> => {
    if (!matterId) return [];
    try {
      const res = await invoke<WorkspaceFileSearchResult>("agent_workspace_rpc", {
        method: "workspace_files_search",
        args: { scope: "matter", taskId: matterId, query, limit: 16 },
      });
      return res?.entries ?? [];
    } catch {
      return [];
    }
  }, [matterId]);

  useEffect(() => {
    setInstructionDraft(emptyAgentDraft());
  }, [matterId]);

  const handleStopTask = useCallback(async (targetTaskId: string) => {
    if (stoppingTaskId) return;
    setStoppingTaskId(targetTaskId);
    try {
      await onStopTask(targetTaskId);
    } finally {
      setStoppingTaskId((curr) => (curr === targetTaskId ? null : curr));
    }
  }, [onStopTask, stoppingTaskId]);

  const handlePrioritizeFollowup = useCallback(async (followupTaskId: string) => {
    if (!onPrioritizeFollowup || !matterId || busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      await onPrioritizeFollowup(followupTaskId, matterId);
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, matterId, onPrioritizeFollowup]);

  const handleCancelFollowup = useCallback(async (followupTaskId: string) => {
    if (!onCancelFollowup || !matterId || busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      await onCancelFollowup(followupTaskId, matterId);
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, matterId, onCancelFollowup]);

  useEffect(() => {
    setHeaderProjectPickerOpen(false);
    setHighlightedTurnTaskId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [matterId]);

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    setConfirmCloseOpen(false);
    setRetryEnginePickerOpen(false);
    setOverviewTab(null);
    setLedgerError(null);
  }, [matterId, matter?.disposition, matter?.matterPhase]);

  const handlePatchLedger = useCallback(async (patch: MatterLedgerPatchInput) => {
    if (!matterId || ledgerBusy) return;
    setLedgerBusy(true);
    setLedgerError(null);
    try {
      await invoke("agent_workspace_rpc", {
        method: "matter_ledger_patch",
        args: { taskId: matterId, patch },
      });
      onRefresh(matterId);
    } finally {
      setLedgerBusy(false);
    }
  }, [matterId, ledgerBusy, onRefresh]);

  const handleReconcileLedger = useCallback(async () => {
    if (!matterId || ledgerBusy) return;
    setLedgerBusy(true);
    setLedgerError(null);
    try {
      await invoke("agent_workspace_rpc", {
        method: "matter_ledger_reconcile",
        args: { taskId: matterId },
      });
      onRefresh(matterId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "整理概览失败");
      setLedgerError(msg || "整理概览失败");
    } finally {
      setLedgerBusy(false);
    }
  }, [matterId, ledgerBusy, onRefresh]);

  const setThreadStreamRef = useCallback((el: HTMLDivElement | null) => {
    threadStreamElRef.current = el;
    threadScroll.streamRef(el);
  }, [threadScroll.streamRef]);

  const handleJumpToTurn = useCallback((targetTaskId: string) => {
    const container = threadStreamElRef.current;
    if (!container || !targetTaskId) return;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(targetTaskId)
      : targetTaskId.replace(/["\\]/g, "\\$&");
    const targetEl = container.querySelector<HTMLElement>(`[data-turn-task-id="${escaped}"]`);
    if (!targetEl) return;
    targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedTurnTaskId(targetTaskId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnTaskId((curr) => (curr === targetTaskId ? null : curr));
      highlightTimerRef.current = null;
    }, 1_650);
  }, []);

  const handlePrefillComposerPrompt = useCallback((promptText: string) => {
    setInstructionDraft((prev) => ({
      ...prev,
      text: promptText,
    }));
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      const end = promptText.length;
      try {
        el.setSelectionRange(end, end);
      } catch { /* ignore unsupported selection range */ }
    });
  }, [setInstructionDraft]);

  const handleContinueLedgerItem = useCallback((_item: MatterLedgerItem, promptText: string) => {
    handlePrefillComposerPrompt(promptText);
  }, [handlePrefillComposerPrompt]);

  const dagLayout = useMemo(
    () => computeMatterDagLayout(subtasks, xray?.edges ?? []),
    [subtasks, xray?.edges],
  );

  const matterUsageTotals = useMemo(() => {
    let input = 0;
    let output = 0;
    let cost = 0;
    for (const runSum of Object.values(runsByTask)) {
      if (!runSum.usage) continue;
      input += runSum.usage.inputTokens ?? 0;
      output += runSum.usage.outputTokens ?? 0;
      cost += runSum.usage.costUsd ?? 0;
    }
    return { totalTokens: input + output, costUsd: cost };
  }, [runsByTask]);

  if (!matter || !threadModel) {
    if (embedded) {
      return (
        <div className="pp-xray-embedded">
          {onBack && (
            <header className="pp-xray-embedded-head">
              <Tooltip content="返回任务列表" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-preview-back"
                  aria-label="返回任务列表"
                  onClick={onBack}
                >
                  ←
                </button>
              )} />
              <span className="pp-xray-embedded-title">任务详情</span>
            </header>
          )}
          <div className="pp-ws-empty">
            <p className="pp-ws-empty-desc">正在读取任务详情…</p>
          </div>
        </div>
      );
    }
    return (
      <div className="pp-view-shell">
        <DeskHeader
          leading={headerLeading ?? (onBack ? <Button variant="glass" onClick={onBack}>← 返回任务</Button> : undefined)}
          title="任务详情"
          subtitle="正在读取任务进展…"
          actions={headerExtraActions}
        />
        <section className="pp-xray-shell">
          <div className="pp-empty-note">正在读取任务详情…</div>
        </section>
      </div>
    );
  }

  const owner = agentsById.get(matter.ownerAgentId);
  const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
  const pct = matter.progressTotal > 0
    ? Math.round((matter.progressDone / matter.progressTotal) * 100)
    : (matter.matterPhase === "completed" ? 100 : 0);
  const collaborators = matter.collaboratorIds
    .map((id) => agentsById.get(id))
    .filter((a): a is AgentProfile => Boolean(a));
  const rootRun = rootRunSummary ? matterRunSummaryToRun(rootRunSummary) : undefined;
  const rootLogs = rootRunSummary ? logsByRun[rootRunSummary.runId] : undefined;
  const rootDurationLabel = rootRun ? formatRunElapsedDuration(rootRun) : undefined;
  const hasRunningFollowup = (xray?.timeline ?? []).some(
    (ev) => ev.kind === "followup" && (ev.subKind === "followup_running" || ev.metadata?.status === "running"),
  );
  const hasActiveLeadTurn = Boolean(
    xray?.hasActiveLeadTurn
    || matter.task.status === "running"
    || hasRunningFollowup,
  );
  const interactionCtx = {
    pendingApprovalCount: pendingDecisions.length,
    hasActiveLeadTurn,
  };
  const interactionState = resolveMatterInteractionState(matter, interactionCtx);
  const supportsLiveSteer = Boolean(xray?.canSteerActiveTurn || ownerProvider?.preset === "codex");
  const effectiveActiveDeliveryMode: ActiveDeliveryChoice = deliveryPref === "steer" && !supportsLiveSteer
    ? "interrupt"
    : deliveryPref;

  const handleInstructionSubmit = async (submission: AgentDraft) => {
    if (instructing) return;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, availableSkills, matterSlashCommands);
      if (parsed?.kind === "builtin") {
        if (!parsed.body && !parsed.command.allowEmptyBody && submission.attachments.length === 0) {
          setInstructionDraft((current) => ({
            ...current,
            text: "",
            command: {
              id: parsed.command.id,
              label: parsed.command.label,
              title: parsed.command.title,
              placeholderHint: parsed.command.placeholderHint,
              allowEmptyBody: parsed.command.allowEmptyBody,
            },
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        activeCommand = {
          id: parsed.command.id,
          label: parsed.command.label,
          title: parsed.command.title,
          placeholderHint: parsed.command.placeholderHint,
          allowEmptyBody: parsed.command.allowEmptyBody,
        };
        bodyText = parsed.body;
      } else if (parsed?.kind === "skill") {
        if (!activeSkills.some((s) => s.id === parsed.skill.id)) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0) {
          setInstructionDraft((current) => ({
            ...current,
            text: "",
            skills: activeSkills,
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        bodyText = parsed.body;
      }
    }

    const composedText = composeComposerPrompt({
      text: bodyText,
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
    });
    if (!composedText && submission.attachments.length === 0) return;

    setInstructing(true);
    threadScroll.scrollToBottom("instant");
    try {
      const deliveryMode: MatterInstructionDeliveryMode = hasActiveLeadTurn
        ? effectiveActiveDeliveryMode
        : "queue";
      await onInstructMatter(matter.task.id, composedText, submission.attachments, deliveryMode);
      setInstructionDraft(emptyAgentDraft());
      requestAnimationFrame(() => threadScroll.scrollToBottom("instant"));
    } finally {
      setInstructing(false);
    }
  };

  const matterDocs = xray?.documents ?? [];
  const openMatterDoc = (doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setActiveSidebarArtifact(null);
    setEmbeddedPreviewArtifact(null);
    if (embedded) {
      setDocSidebarOpen(true);
    } else {
      setMatterDocOpenSeq((n) => n + 1);
      taskSidebar.openExtension("files");
    }
  };
  const isSidebarArtifactActive = (artifactId: string) => (
    embedded
      ? embeddedPreviewArtifact?.id === artifactId
      : (taskSidebar.open && taskSidebar.activeExtensionId === "files" && activeSidebarArtifact?.id === artifactId)
  );

  const handleCopyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1500);
    } catch { /* ignore clipboard failures */ }
  };

  const isActiveMatter = isActiveMatterPhase(matter.matterPhase);
  const rootTaskStatus = matter.task.status;
  const isRootActive = rootTaskStatus === "queued" || rootTaskStatus === "running";
  const isRootCompleted = rootTaskStatus === "completed";
  const isRootInterrupted = rootTaskStatus === "interrupted";
  const isRootStopped = rootTaskStatus === "stopped";
  const isRootFailed = rootTaskStatus === "failed";
  const isRootIncompleteTerminal = isRootInterrupted || isRootStopped || isRootFailed;

  const activeOwnerScene: PartnerCompanionScene = matter.matterPhase === "needs_boss"
    ? "waiting"
    : matter.matterPhase === "planning" || matter.matterPhase === "triaged"
      ? "thinking"
      : matter.matterPhase === "finalizing"
        ? "responding"
        : matter.matterPhase === "running" || matter.matterPhase === "recovering"
          ? "tooling"
          : isRootFailed
            ? "failed"
            : isRootStopped || isRootInterrupted
              ? "interrupted"
              : "idle";

  const rootReportScene: PartnerCompanionScene = isRootFailed
    ? "failed"
    : isRootStopped || isRootInterrupted
      ? "interrupted"
      : "idle";

  const interimOwnerHeaderLeading = (
    <>
      <PartnerAvatar
        agent={owner}
        size={isActiveMatter ? "sm" : "xs"}
        animated={isActiveMatter}
        scene={activeOwnerScene}
        fallbackLabel="PM"
      />
      <strong className="pp-assistant-name">{owner?.name ?? matter.ownerAgentId}</strong>
    </>
  );

  const rootReportHeaderLeading = (
    <>
      <PartnerAvatar
        agent={owner}
        size={isRootActive ? "sm" : "xs"}
        animated={isRootActive}
        scene={isRootActive ? activeOwnerScene : rootReportScene}
        fallbackLabel="PM"
      />
      <strong className="pp-assistant-name">{owner?.name ?? matter.ownerAgentId}</strong>
    </>
  );

  const rootResultPill = isRootCompleted
    ? (threadModel.hasCollabBeforeRoot
      ? (threadModel.hasFollowupAfterRoot
        ? { label: "阶段汇报", tone: "ready" as const }
        : { label: "最终汇报", tone: "ready" as const })
      : null)
    : isRootInterrupted
      ? { label: "中断前进展", tone: "warn" as const }
      : isRootStopped
        ? { label: "终止前输出", tone: "muted" as const }
        : isRootFailed
          ? { label: "失败前输出", tone: "error" as const }
          : null;

  const rootReportArtifacts = dedupeTurnArtifacts(
    artifacts.filter((art) => !threadModel.followupArtifactIds.has(art.id)),
    { replyText: matter.task.result?.text, matterDocs },
  );
  const subtaskProgress = summarizeMatterSubtasks(subtasks);
  const hasRunningSubtask = subtaskProgress.running > 0;
  const defaultOverviewTab = resolveDefaultOverviewTab({
    itemCount: ledgerStats.totalItems,
    unfinishedItemCount: ledgerStats.unfinishedCount,
    deliverableCount: ledgerStats.totalDeliverables,
    openDeliverableCount: ledgerStats.openDeliverableCount,
    subtaskCount: subtasks.length,
    decisionCount: ledgerStats.decisionCount,
  });
  const effectiveOverviewTab: MatterOverviewTabId = overviewTab ?? defaultOverviewTab;
  const openOverviewOnTab = (tab?: MatterOverviewTabId) => {
    if (tab) setOverviewTab(tab);
    if (!embedded) {
      taskSidebar.openExtension("overview");
    }
  };
  const handleToggleSubtasksOverview = () => {
    const isOverviewOpen = taskSidebar.open && taskSidebar.activeExtensionId === "overview";
    if (isOverviewOpen && effectiveOverviewTab === "subtasks") {
      taskSidebar.setOpen(false);
      return;
    }
    openOverviewOnTab("subtasks");
  };
  const hasRunningTurn = Object.values(runsByTask).some((r) => r.status === "running");
  const isStoppingRoot = stoppingTaskId === matter.task.id;
  const canRetryMatter = !isActiveMatter && !isRootActive && !hasRunningSubtask && !hasRunningTurn
    && pendingDecisions.length === 0 && matter.matterPhase !== "completed" && (
    matter.matterPhase === "cancelled"
    || matter.matterPhase === "interrupted"
    || isRootFailed
    || isRootStopped
    || isRootInterrupted
  );
  const viewerRole = viewerAgentId ? resolveAgentMatterRole(matter, viewerAgentId) : null;

  const handleReassignSubtask = async (taskId: string, assigneeAgentId: string) => {
    if (!assigneeAgentId || subtaskActionBusy) return;
    setSubtaskActionBusy(taskId);
    setSubtaskError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "subtask_reassign",
        args: { taskId, assigneeAgentId },
      });
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : "改派伙伴失败。");
    } finally {
      setSubtaskActionBusy(null);
    }
  };

  const handleSkipSubtask = async (taskId: string) => {
    if (subtaskActionBusy) return;
    setSubtaskActionBusy(taskId);
    setSubtaskError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "subtask_skip",
        args: { taskId },
      });
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : "跳过步骤失败。");
    } finally {
      setSubtaskActionBusy(null);
    }
  };

  const handleAddSubtask = async () => {
    const title = newSubtaskTitle.trim();
    if (!title || subtaskActionBusy) return;
    setSubtaskActionBusy("add");
    setSubtaskError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "subtask_add",
        args: {
          rootTaskId: matter.task.id,
          title,
          text: title,
          ...(newSubtaskAgentId ? { assigneeAgentId: newSubtaskAgentId } : {}),
        },
      });
      setNewSubtaskTitle("");
      setAddingSubtask(false);
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : "追加步骤失败。");
    } finally {
      setSubtaskActionBusy(null);
    }
  };

  const renderSubtaskAccordionList = () => {
    const reviewsByTask = xray?.reviewsByTask ?? {};
    const activePartnerChoices = agents.filter((a) => !a.archived);
    return (
    <div className="pp-subtask-side-list">
      {(matterUsageTotals.totalTokens > 0 || matterUsageTotals.costUsd > 0) && (
        <div style={{ fontSize: 11.5, color: "var(--muted)", padding: "2px 4px 6px", display: "flex", gap: 8, alignItems: "center" }}>
          <span>累计消耗：</span>
          {matterUsageTotals.totalTokens > 0 && (
            <span className="pp-mono">{formatCompactTokens(matterUsageTotals.totalTokens)} tok</span>
          )}
          {matterUsageTotals.costUsd > 0 && (
            <span className="pp-mono">
              {matterUsageTotals.costUsd < 0.01 ? `$${matterUsageTotals.costUsd.toFixed(4)}` : `$${matterUsageTotals.costUsd.toFixed(2)}`}
            </span>
          )}
        </div>
      )}

      {dagLayout.nodes.length > 0 && (
        <div
          style={{
            overflowX: "auto",
            padding: "8px 4px",
            marginBottom: 8,
            borderRadius: 10,
            border: "1px solid var(--border-subtle, rgba(127,127,127,0.16))",
            background: "var(--surface-soft, rgba(127,127,127,0.04))",
          }}
          aria-label="协作依赖 DAG 图"
        >
          <div style={{ position: "relative", width: dagLayout.width, height: dagLayout.height }}>
            <svg
              width={dagLayout.width}
              height={dagLayout.height}
              style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
              aria-hidden="true"
            >
              {dagLayout.edges.map((edge) => (
                <path
                  key={edge.key}
                  d={edge.path}
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity={edge.kind === "review" ? 0.45 : 0.32}
                  strokeWidth={1.4}
                  strokeDasharray={edge.kind === "review" ? "4 3" : undefined}
                />
              ))}
            </svg>
            {dagLayout.nodes.map((node) => {
              const stMeta = SUBTASK_STATUS_META[node.task.status] ?? SUBTASK_STATUS_META.queued;
              const nodeAssignee = node.task.assigneeAgentId ? agentsById.get(node.task.assigneeAgentId) : undefined;
              const nodeReviews = reviewsByTask[node.id] ?? [];
              const selected = expandedSubtaskId === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setExpandedSubtaskId(selected ? null : node.id)}
                  style={{
                    position: "absolute",
                    left: node.x,
                    top: node.y,
                    width: node.width,
                    height: node.height,
                    textAlign: "left",
                    padding: "8px 10px",
                    borderRadius: 9,
                    border: selected
                      ? "1.5px solid var(--accent, #2563eb)"
                      : "1px solid var(--border-subtle, rgba(127,127,127,0.2))",
                    background: "var(--surface, #fff)",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <SubtaskStatusGlyph status={node.task.status} />
                    <span style={{ fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {node.task.title}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, color: "var(--muted)" }}>
                    <span>{nodeAssignee?.name ?? stMeta.label}</span>
                    {nodeReviews.length > 0 ? (
                      <span>审校 {nodeReviews.length} 轮</span>
                    ) : (
                      <span>{stMeta.label}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {subtaskError && <p className="pp-subtask-side-err" role="alert">{subtaskError}</p>}

      {subtasks.map((sub) => {
        const stMeta = SUBTASK_STATUS_META[sub.status] ?? SUBTASK_STATUS_META.queued;
        const assignee = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
        const subRunSummary = runsByTask[sub.id];
        const subRun = subRunSummary ? matterRunSummaryToRun(subRunSummary) : undefined;
        const subLogs = subRunSummary ? logsByRun[subRunSummary.runId] : undefined;
        const subReviews = reviewsByTask[sub.id] ?? [];
        const expanded = expandedSubtaskId === sub.id;
        return (
          <div key={sub.id} className="pp-subtask-side-item" data-expanded={expanded || undefined} data-status={sub.status}>
            <button
              type="button"
              className="pp-subtask-side-head"
              aria-expanded={expanded}
              onClick={() => setExpandedSubtaskId(expanded ? null : sub.id)}
            >
              <SubtaskStatusGlyph status={sub.status} />
              <span className="pp-subtask-side-title">{sub.title}</span>
              <span className="pp-subtask-side-meta">
                {subReviews.length > 0 ? `${assignee?.name ?? stMeta.label} · 审校 ${subReviews.length}` : (assignee?.name ?? stMeta.label)}
              </span>
            </button>
            {expanded && (
              <div className="pp-subtask-side-body">
                <div className="pp-subtask-side-status">
                  <span>{stMeta.label}</span>
                  {subRunSummary && (
                    <span className="pp-mono">{formatDurationMs(subRunSummary.durationMs)}</span>
                  )}
                </div>
                {sub.text && <p className="pp-subtask-side-desc">{sub.text}</p>}
                {sub.error && (
                  <p className="pp-subtask-side-err">{sub.error}</p>
                )}
                {subReviews.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, margin: "6px 0", fontSize: 11.5 }}>
                    {subReviews.map((rev) => {
                      const reviewer = agentsById.get(rev.reviewerAgentId);
                      const vLabel = rev.verdict === "approved"
                        ? "通过"
                        : rev.verdict === "changes_requested"
                          ? "打回修改"
                          : rev.verdict === "escalated"
                            ? "升级拍板"
                            : "审校中";
                      return (
                        <div
                          key={rev.id}
                          style={{
                            padding: "5px 8px",
                            borderRadius: 7,
                            background: "var(--surface-soft, rgba(127,127,127,0.08))",
                          }}
                        >
                          <strong>第 {rev.round} 轮审校 · {vLabel}</strong>
                          {reviewer && <span style={{ color: "var(--muted)" }}> ({reviewer.name})</span>}
                          {rev.summary && <div style={{ color: "var(--muted)", marginTop: 2 }}>{rev.summary}</div>}
                          {rev.issues?.length > 0 && (
                            <div style={{ color: "var(--muted)", marginTop: 2 }}>问题：{rev.issues.join("；")}</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {(() => {
                  const subRunApprovals = subRunSummary
                    ? foldedApprovals.sidebarApprovalsByRunId.get(subRunSummary.runId)
                    : undefined;
                  if (!subRun || (subRun.tools.length === 0 && (subRun.cliLogCount ?? 0) === 0 && !(subRunApprovals?.length))) {
                    return null;
                  }
                  return (
                    <RunExecutionTrace
                      run={subRun}
                      cliLogs={subLogs}
                      approvals={subRunApprovals}
                      showDiagnostics
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                    />
                  );
                })()}
                {sub.status !== "completed" && (
                  <div className="pp-subtask-side-actions" style={{ flexWrap: "wrap", gap: 6 }}>
                    {sub.status === "running" && (
                      <Button
                        variant="glass"
                        size="small"
                        data-destructive=""
                        disabled={stoppingTaskId === sub.id}
                        onClick={() => { void handleStopTask(sub.id); }}
                      >
                        {stoppingTaskId === sub.id ? "停止中…" : "停止"}
                      </Button>
                    )}
                    {(sub.status === "failed" || sub.status === "stopped" || sub.status === "interrupted") && (
                      <Button variant="glass" size="small" onClick={() => onRetryTask(sub.id)}>
                        重试
                      </Button>
                    )}
                    {sub.status !== "running" && activePartnerChoices.length > 1 && (
                      <select
                        aria-label="改派伙伴"
                        disabled={subtaskActionBusy === sub.id}
                        value={sub.assigneeAgentId ?? ""}
                        style={{ fontSize: 11.5, padding: "2px 6px", borderRadius: 6 }}
                        onChange={(e) => {
                          if (e.target.value && e.target.value !== sub.assigneeAgentId) {
                            void handleReassignSubtask(sub.id, e.target.value);
                          }
                        }}
                      >
                        {activePartnerChoices.map((ag) => (
                          <option key={ag.id} value={ag.id}>改派：{ag.name}</option>
                        ))}
                      </select>
                    )}
                    {sub.status !== "running" && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={subtaskActionBusy === sub.id}
                        onClick={() => { void handleSkipSubtask(sub.id); }}
                      >
                        跳过步骤
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}

      <div style={{ marginTop: 8 }}>
        {addingSubtask ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: 8, borderRadius: 8, background: "var(--surface-soft, rgba(127,127,127,0.06))" }}>
            <input
              type="text"
              className="pp-set-input"
              style={{ fontSize: 12, padding: "4px 8px" }}
              value={newSubtaskTitle}
              placeholder="输入追加子步骤目标…"
              onChange={(e) => setNewSubtaskTitle(e.target.value)}
            />
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <select
                aria-label="指派伙伴"
                value={newSubtaskAgentId}
                style={{ fontSize: 11.5, padding: "2px 6px", borderRadius: 6 }}
                onChange={(e) => setNewSubtaskAgentId(e.target.value)}
              >
                <option value="">默认由负责人承接</option>
                {activePartnerChoices.map((ag) => (
                  <option key={ag.id} value={ag.id}>{ag.name}</option>
                ))}
              </select>
              <div style={{ display: "inline-flex", gap: 6 }}>
                <Button variant="text" size="small" onClick={() => setAddingSubtask(false)}>取消</Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={!newSubtaskTitle.trim() || subtaskActionBusy === "add"}
                  onClick={() => { void handleAddSubtask(); }}
                >
                  添加
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <Button variant="text" size="small" onClick={() => setAddingSubtask(true)}>
            + 追加子步骤
          </Button>
        )}
      </div>
    </div>
    );
  };

  const handleSendLedgerPrompt = async (promptText: string) => {
    if (!promptText.trim() || instructing) return;
    setInstructing(true);
    threadScroll.scrollToBottom("instant");
    try {
      const deliveryMode: MatterInstructionDeliveryMode = hasActiveLeadTurn
        ? effectiveActiveDeliveryMode
        : "queue";
      await onInstructMatter(matter.task.id, promptText.trim(), [], deliveryMode);
      requestAnimationFrame(() => threadScroll.scrollToBottom("instant"));
    } finally {
      setInstructing(false);
    }
  };

  const handleOpenLedgerDeliverable = (del: MatterLedgerDeliverable) => {
    if (del.href?.startsWith("keyline://doc/")) {
      const docId = del.href.slice("keyline://doc/".length).trim();
      const matchedDoc = matterDocs.find((d) => d.id === docId);
      if (matchedDoc) {
        openMatterDoc(matchedDoc);
        return;
      }
    }
    if (del.href) {
      onOpenLink(del.href);
      return;
    }
    if (!embedded) {
      taskSidebar.openExtension("overview");
    }
  };

  const handleOpenLedgerOverview = () => {
    const preferredTab: MatterOverviewTabId = ledgerStats.totalItems > 0
      ? "items"
      : ledgerStats.totalDeliverables > 0
        ? "deliverables"
        : defaultOverviewTab;
    openOverviewOnTab(preferredTab);
  };

  const hasMultiTurnHistory = Boolean(
    matter.task.result?.text?.trim()
    || timeline.some((ev) => ev.kind === "followup" && ev.body.trim()),
  );

  const threadColumnNode = (
    <MatterReplyInteractionProvider
      matterId={matter.task.id}
      workingLedger={workingLedger}
      busy={ledgerBusy || instructing}
      onPatchLedger={handlePatchLedger}
      onSendPrompt={handleSendLedgerPrompt}
      onPrefillPrompt={handlePrefillComposerPrompt}
      onOpenLedger={handleOpenLedgerOverview}
    >
    <div className="pp-task-thread-col" data-compact-stream={isCompactThread || undefined}>
      <MatterLedgerContextStrip
        ledger={workingLedger}
        overviewOpen={!embedded && taskSidebar.open && taskSidebar.activeExtensionId === "overview"}
        onOpenDeliverable={handleOpenLedgerDeliverable}
        onOpenOverviewTab={embedded
          ? (onOpenFullPage ? () => onOpenFullPage(matter.task.id) : undefined)
          : (tab) => {
              const isOverviewOpen = taskSidebar.open && taskSidebar.activeExtensionId === "overview";
              if (isOverviewOpen && effectiveOverviewTab === tab) {
                taskSidebar.setOpen(false);
              } else {
                openOverviewOnTab(tab);
              }
            }}
      />
      <div className="pp-task-thread-viewport">
        <div
          ref={setThreadStreamRef}
          className="pp-task-thread-stream"
          role="region"
          aria-label="任务对话与进展记录"
          onScroll={threadScroll.handleScroll}
        >
          <div ref={threadScroll.contentRef} className="pp-task-thread-inner">
          {matterDocs.length > 0 && (
            <div className="pp-inline-doc-stack" aria-label="任务关联的计划与文档">
              {matterDocs.map((doc) => {
                const isDocActive = (embedded ? docSidebarOpen : (taskSidebar.open && taskSidebar.activeExtensionId === "files")) && activeDocId === doc.id;
                return doc.kind === "plan" ? (
                  <InlinePlanSidebarButton
                    key={doc.id}
                    doc={doc}
                    active={isDocActive}
                    onOpen={openMatterDoc}
                  />
                ) : (
                  <InlineDocAttachmentCard
                    key={doc.id}
                    doc={doc}
                    active={isDocActive}
                    onOpen={openMatterDoc}
                  />
                );
              })}
            </div>
          )}

          {/* Initial User Prompt */}
          {(() => {
            const initialAttachments = (matter.task.attachmentIds ?? [])
              .map((id) => inputArtifactsById.get(id) ?? artifactsById.get(id))
              .filter((a): a is Artifact => Boolean(a));
            const initialText = stripLegacyAttachmentDisplayText(matter.task.text, initialAttachments.length > 0);
            return (
              <article className="pp-user-msg-wrap" aria-label="任务要求">
                {initialAttachments.length > 0 && (
                  <UserMessageAttachments
                    attachments={initialAttachments}
                    onOpenPreview={openArtifactPreview}
                  />
                )}
                {(initialText.trim() || initialAttachments.length === 0) && (
                  <div className="pp-chat-user-bubble">
                    <UserMessageText
                      text={initialText || matter.task.text}
                      agents={agents}
                      commands={matterSlashCommands}
                      playbooks={playbooks}
                      skills={availableSkills}
                      onOpenAgent={onOpenAgent}
                      onOpenLink={onOpenLink}
                    />
                  </div>
                )}
                <div className="pp-user-foot">
                  {initialText.trim() && (
                    <div className="pp-user-actions">
                      <Tooltip content={copiedId === "task-brief" ? "已复制" : "复制"} placement="up" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-msg-action-btn pp-msg-icon-btn"
                          data-copied={copiedId === "task-brief" || undefined}
                          aria-label={copiedId === "task-brief" ? "已复制" : "复制"}
                          onClick={() => { void handleCopyText("task-brief", initialText); }}
                        >
                          <CopyActionIcon copied={copiedId === "task-brief"} />
                        </button>
                      )} />
                    </div>
                  )}
                  <time className="pp-msg-rel-time">{formatThreadTime(matter.task.createdAt)}</time>
                </div>
              </article>
            );
          })()}

          {/* Unified Chronological Thread Stream (Collaboration + Root Turn + User Follow-ups + Follow-up Replies) */}
          {threadModel.entries.map((entry, entryIndex) => {
            if (entry.kind === "run_segment") {
              const segAgent = entry.agentId ? agentsById.get(entry.agentId) : owner;
              const segRun = matterRunSummaryToRun(entry.runSummary, entry.segment, true);
              const segApprovals = entryApprovalsById.get(entry.id);
              const segHeader = (
                <>
                  <PartnerAvatar agent={segAgent} size="xs" fallbackLabel="PM" />
                  <strong className="pp-assistant-name">{segAgent?.name ?? owner?.name ?? matter.ownerAgentId}</strong>
                </>
              );
              return (
                <article key={entry.id} className="pp-assistant-msg" aria-label={`${segAgent?.name ?? "负责人"}阶段执行过程`}>
                  <RunExecutionTrace
                    run={segRun}
                    approvals={segApprovals}
                    hasVisibleReply
                    disableLogStepFallback
                    onOpenLink={onOpenLink}
                    onPreviewArtifact={openArtifactPreview}
                    onPreviewToolImage={setPreviewToolImage}
                    headerLeading={segHeader}
                  />
                </article>
              );
            }

            if (entry.kind === "root_interim") {
              const segmentedRootRun = rootRunSummary
                ? matterRunSummaryToRun(rootRunSummary, entry.runSegment)
                : undefined;
              const rootEntryApprovals = entryApprovalsById.get(entry.id);
              return (
                <article key={entry.id} className="pp-assistant-msg" aria-label={owner?.name ?? "负责人"}>
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      cliLogs={rootLogs}
                      approvals={rootEntryApprovals}
                      hasVisibleReply={false}
                      disableLogStepFallback={Boolean(entry.hasPriorSegments)}
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                      headerLeading={interimOwnerHeaderLeading}
                    />
                  ) : (
                    <div className="pp-assistant-header">
                      {interimOwnerHeaderLeading}
                      <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                        <span>{phaseMeta.label}</span>
                      </span>
                    </div>
                  )}
                  {matter.bossSummary && (
                    <div className="pp-assistant-body">
                      <AgentMarkdown
                        text={matter.bossSummary}
                        incomplete={isActiveMatter}
                        onOpenLink={onOpenLink}
                      />
                    </div>
                  )}
                  {!isActiveMatter && (
                    <div className="pp-assistant-foot">
                      <div className="pp-msg-meta">
                        <time className="pp-msg-rel-time">{formatThreadTime(matter.task.updatedAt)}</time>
                        {rootDurationLabel && (
                          <span className="pp-msg-duration">· 耗时 {rootDurationLabel}</span>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            }

            if (entry.kind === "root_terminal") {
              const segmentedRootRun = rootRunSummary
                ? matterRunSummaryToRun(rootRunSummary, entry.runSegment)
                : undefined;
              const rootEntryApprovals = entryApprovalsById.get(entry.id);
              return (
                <article key={entry.id} className="pp-assistant-msg" aria-label={owner?.name ?? "负责人"}>
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      cliLogs={rootLogs}
                      approvals={rootEntryApprovals}
                      hasVisibleReply={false}
                      disableLogStepFallback={Boolean(entry.hasPriorSegments)}
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                      headerLeading={rootReportHeaderLeading}
                    />
                  ) : (
                    <div className="pp-assistant-header">{rootReportHeaderLeading}</div>
                  )}
                  <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                    {matter.task.error?.trim() || (
                      isRootStopped
                        ? "已停止"
                        : isRootFailed
                          ? "任务未能完成"
                          : "运行已中断"
                    )}
                  </div>
                  <div className="pp-assistant-foot">
                    <div className="pp-msg-meta">
                      <time className="pp-msg-rel-time">{formatThreadTime(threadModel.rootReportAt)}</time>
                      {rootDurationLabel && (
                        <span className="pp-msg-duration">· 耗时 {rootDurationLabel}</span>
                      )}
                    </div>
                  </div>
                </article>
              );
            }

            if (entry.kind === "root_report" && matter.task.result?.text) {
              const segmentedRootRun = rootRunSummary
                ? matterRunSummaryToRun(rootRunSummary, entry.runSegment)
                : undefined;
              const rootEntryApprovals = entryApprovalsById.get(entry.id);
              const rootTurnDelta = ledgerStats.deltaByTaskId.get(matter.task.id);
              return (
                <article
                  key={entry.id}
                  data-turn-task-id={matter.task.id}
                  data-ledger-highlighted={highlightedTurnTaskId === matter.task.id || undefined}
                  className={threadModel.prevBeforeRootIsCollab ? "pp-assistant-msg pp-thread-final-report" : "pp-assistant-msg"}
                  aria-label={`${owner?.name ?? "负责人"}回复`}
                >
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      cliLogs={rootLogs}
                      approvals={rootEntryApprovals}
                      finalReplyText={matter.task.result.text}
                      hasVisibleReply
                      disableLogStepFallback={Boolean(entry.hasPriorSegments)}
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                      headerLeading={(
                        <>
                          {rootReportHeaderLeading}
                          {rootResultPill && (
                            <span className="pp-handoff-kind-pill" data-tone={rootResultPill.tone}>{rootResultPill.label}</span>
                          )}
                        </>
                      )}
                    />
                  ) : (
                    <div className="pp-assistant-header">
                      {rootReportHeaderLeading}
                      {rootResultPill && (
                        <span className="pp-handoff-kind-pill" data-tone={rootResultPill.tone}>{rootResultPill.label}</span>
                      )}
                    </div>
                  )}
                  <div className="pp-assistant-body">
                    <AgentMarkdown text={matter.task.result.text} incomplete={false} onOpenLink={onOpenLink} />
                    {isRootIncompleteTerminal && (
                      <p className="pp-assistant-terminal-note" role="status">
                        {matter.task.error?.trim() || (
                          isRootInterrupted
                            ? (threadModel.hasFollowupAfterRoot
                              ? "任务因应用关闭或重启而中断，以上为中断前的阶段进展。"
                              : "任务因应用关闭或重启而中断，以上为中断前的阶段进展，可点击下方「继续运行」接着推进。")
                            : isRootStopped
                              ? "任务已停止，未完成最终交付。"
                              : "任务未能完成，以上为失败前的阶段输出。"
                        )}
                      </p>
                    )}
                  </div>
                  {rootReportArtifacts.length > 0 && (
                    <div className="agent-artifacts">
                      {rootReportArtifacts.map((art) => (
                        <AgentArtifactCard
                          key={art.id}
                          artifact={art}
                          active={isSidebarArtifactActive(art.id)}
                          onOpenPreview={openArtifactPreview}
                        />
                      ))}
                    </div>
                  )}
                  {rootTurnDelta && (
                    <MatterTurnLedgerDeltaBadge
                      delta={rootTurnDelta}
                      globalLabel={ledgerStats.compactGlobalLabel}
                      onOpenLedger={handleOpenLedgerOverview}
                    />
                  )}
                  <div className="pp-assistant-foot">
                    <div className="pp-assistant-actions">
                      <Tooltip content={copiedId === "final-report" ? "已复制" : "复制正文"} placement="up" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-msg-action-btn pp-msg-icon-btn"
                          data-copied={copiedId === "final-report" || undefined}
                          aria-label={copiedId === "final-report" ? "已复制" : "复制正文"}
                          onClick={() => { void handleCopyText("final-report", matter.task.result?.text ?? ""); }}
                        >
                          <CopyActionIcon copied={copiedId === "final-report"} />
                        </button>
                      )} />
                    </div>
                    <div className="pp-msg-meta">
                      <time className="pp-msg-rel-time">{formatThreadTime(threadModel.rootReportAt)}</time>
                      {rootDurationLabel && (
                        <span className="pp-msg-duration">· 耗时 {rootDurationLabel}</span>
                      )}
                    </div>
                  </div>
                </article>
              );
            }

            if (entry.kind !== "timeline") return null;
            const ev = entry.item;
            const presentation = classifyMatterTimelineItem(ev, {
              rootTaskId: matter.task.id,
              decisions: xray?.decisions,
              timeline,
              foldedDecisionIds: foldedApprovals.foldedDecisionIds,
              agentsById,
            });

            if (presentation.kind === "hidden") {
              return null;
            }

            if (presentation.kind === "system_notice") {
              return <ThreadSystemEventRow key={ev.id} notice={presentation} />;
            }

            if (presentation.kind === "user_bubble") {
              const rawBossText = ev.body || ev.title;
              const bossAttachments = (ev.artifactIds ?? [])
                .map((id) => inputArtifactsById.get(id) ?? artifactsById.get(id))
                .filter((a): a is Artifact => Boolean(a));
              const bossText = stripLegacyAttachmentDisplayText(
                rawBossText,
                bossAttachments.length > 0,
                ev.metadata?.emptyText === true,
              );
              const deliveryMode = typeof ev.metadata?.deliveryMode === "string" ? ev.metadata.deliveryMode : undefined;
              const bossDisplayAt = typeof ev.metadata?.displayAt === "number" ? ev.metadata.displayAt : ev.at;
              return (
                <article key={ev.id} className="pp-user-msg-wrap" aria-label="补充说明">
                  {bossAttachments.length > 0 && (
                    <UserMessageAttachments
                      attachments={bossAttachments}
                      onOpenPreview={openArtifactPreview}
                    />
                  )}
                  {(bossText.trim() || bossAttachments.length === 0) && (
                    <div className="pp-chat-user-bubble">
                      <UserMessageText
                        text={bossText || rawBossText}
                        agents={agents}
                        commands={matterSlashCommands}
                        playbooks={playbooks}
                        skills={availableSkills}
                        onOpenAgent={onOpenAgent}
                        onOpenLink={onOpenLink}
                      />
                    </div>
                  )}
                  <div className="pp-user-foot">
                    {bossText.trim() && (
                      <div className="pp-user-actions">
                        <Tooltip content={copiedId === ev.id ? "已复制" : "复制"} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            data-copied={copiedId === ev.id || undefined}
                            aria-label={copiedId === ev.id ? "已复制" : "复制"}
                            onClick={() => { void handleCopyText(ev.id, bossText); }}
                          >
                            <CopyActionIcon copied={copiedId === ev.id} />
                          </button>
                        )} />
                      </div>
                    )}
                    {deliveryMode === "steer" && (
                      <span className="pp-delivery-tag" data-tone="accent">已实时插话</span>
                    )}
                    {deliveryMode === "interrupt" && (
                      <span className="pp-delivery-tag" data-tone="warn">已打断前轮</span>
                    )}
                    <time className="pp-msg-rel-time">{formatThreadTime(bossDisplayAt)}</time>
                  </div>
                </article>
              );
            }

            if (presentation.kind === "followup") {
              const followupAgent = ev.fromAgentId ? agentsById.get(ev.fromAgentId) : owner;
              const followupEntryApprovals = entryApprovalsById.get(entry.id);
              const hasSubsequentConversation = hasSubsequentConversationAfter(threadModel.entries, entryIndex);
              const followupStatus = (
                typeof ev.metadata?.status === "string"
                  ? ev.metadata.status
                  : ev.subKind === "followup_completed"
                    ? "completed"
                    : ev.subKind === "followup_running"
                      ? "running"
                      : ev.subKind === "followup_queued"
                        ? "queued"
                        : ev.subKind === "followup_failed"
                          ? "failed"
                          : ev.subKind === "followup_stopped"
                            ? "stopped"
                            : "interrupted"
              ) as BackgroundTask["status"];
              const followupRunSummary = ev.taskId ? runsByTask[ev.taskId] : undefined;
              const followupRun = followupRunSummary
                ? matterRunSummaryToRun(followupRunSummary, entry.runSegment)
                : undefined;
              const followupLogs = followupRunSummary ? logsByRun[followupRunSummary.runId] : undefined;
              const followupDurationLabel = followupRun ? formatRunElapsedDuration(followupRun) : undefined;
              const followupDisplayAt = typeof ev.metadata?.displayAt === "number" ? ev.metadata.displayAt : ev.at;
              const followupError = typeof ev.metadata?.error === "string" ? ev.metadata.error : followupRunSummary?.error;
              const followupBody = ev.body.trim();
              const isFollowupActive = followupStatus === "queued" || followupStatus === "running";
              const isFollowupSwitching = followupStatus === "queued"
                && (ev.metadata?.deliveryMode === "interrupt" || ev.metadata?.switching === true);
              const isFollowupInterrupted = followupStatus === "interrupted";
              const isFollowupStopped = followupStatus === "stopped";
              const isFollowupFailed = followupStatus === "failed";
              const isFollowupIncompleteTerminal = isFollowupInterrupted || isFollowupStopped || isFollowupFailed;
              const followupScene: PartnerCompanionScene = followupStatus === "queued"
                ? "thinking"
                : followupStatus === "running"
                  ? (followupBody ? "responding" : "tooling")
                  : isFollowupFailed
                    ? "failed"
                    : isFollowupStopped || isFollowupInterrupted
                      ? "interrupted"
                      : "idle";
              const followupPill = isFollowupSwitching
                ? { label: "切换中", tone: "accent" as const }
                : followupStatus === "queued"
                  ? { label: "排队中", tone: "muted" as const }
                  : followupStatus === "running" && !followupRun
                    ? { label: "执行中", tone: "accent" as const }
                    : isFollowupInterrupted && followupBody
                      ? { label: "中断前进展", tone: "warn" as const }
                      : isFollowupStopped && followupBody
                        ? { label: "终止前输出", tone: "muted" as const }
                        : isFollowupFailed && followupBody
                          ? { label: "失败前输出", tone: "error" as const }
                          : null;
              const followupArtifacts = dedupeTurnArtifacts(
                (ev.artifactIds ?? [])
                  .map((id) => artifactsById.get(id))
                  .filter((a): a is Artifact => Boolean(a)),
                { replyText: ev.body, matterDocs },
              );
              const followupHeader = (
                <>
                  <PartnerAvatar
                    agent={followupAgent}
                    size={isFollowupActive ? "sm" : "xs"}
                    animated={isFollowupActive}
                    scene={followupScene}
                    fallbackLabel="PM"
                  />
                  <strong className="pp-assistant-name">{followupAgent?.name ?? owner?.name ?? matter.ownerAgentId}</strong>
                  {followupPill && (
                    <span className="pp-handoff-kind-pill" data-tone={followupPill.tone}>
                      {followupPill.label}
                    </span>
                  )}
                </>
              );

              const followupTurnDelta = ev.taskId ? ledgerStats.deltaByTaskId.get(ev.taskId) : undefined;
              return (
                <article
                  key={ev.id}
                  data-turn-task-id={ev.taskId}
                  data-ledger-highlighted={Boolean(ev.taskId && highlightedTurnTaskId === ev.taskId) || undefined}
                  className="pp-assistant-msg"
                  aria-label={`${followupAgent?.name ?? "负责人"}跟进回复`}
                >
                  {followupRun ? (
                    <RunExecutionTrace
                      run={followupRun}
                      cliLogs={followupLogs}
                      approvals={followupEntryApprovals}
                      finalReplyText={followupBody || undefined}
                      hasVisibleReply={Boolean(followupBody)}
                      disableLogStepFallback={Boolean(entry.hasPriorSegments)}
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                      headerLeading={followupHeader}
                    />
                  ) : (
                    <div className="pp-assistant-header">{followupHeader}</div>
                  )}
                  {followupBody ? (
                    <div className="pp-assistant-body">
                      <AgentMarkdown text={ev.body} incomplete={isFollowupActive} onOpenLink={onOpenLink} />
                      {isFollowupIncompleteTerminal && (
                        <p className="pp-assistant-terminal-note" role="status">
                          {followupError?.trim() || (
                            isFollowupInterrupted
                              ? (hasSubsequentConversation
                                ? "跟进因应用关闭或重启而中断，以上为中断前的阶段进展。"
                                : "跟进因应用关闭或重启而中断，以上为中断前的阶段进展，可点击下方「继续运行」接着推进。")
                              : isFollowupStopped
                                ? "已停止此次跟进。"
                                : "跟进未能完成，以上为失败前的阶段输出。"
                          )}
                        </p>
                      )}
                    </div>
                  ) : isFollowupActive && !followupRun ? (
                    isFollowupSwitching ? (
                      <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                        正在切入你的补充要求…
                      </div>
                    ) : followupStatus === "queued" ? (
                      <div className="pp-assistant-body pp-queued-followup-row" role="status">
                        <span className="pp-assistant-terminal-note">已收到补充要求，排队等待执行…</span>
                        {ev.taskId && (onPrioritizeFollowup || onCancelFollowup) && (
                          <div className="pp-queued-followup-actions">
                            {onPrioritizeFollowup && (
                              <button
                                type="button"
                                className="pp-xray-mini-btn pp-queued-prioritize-btn"
                                disabled={busyFollowupId === ev.taskId}
                                onClick={() => { void handlePrioritizeFollowup(ev.taskId!); }}
                              >
                                {busyFollowupId === ev.taskId ? "切换中…" : "插队立即执行"}
                              </button>
                            )}
                            {onCancelFollowup && (
                              <button
                                type="button"
                                className="pp-xray-mini-btn"
                                data-destructive=""
                                disabled={busyFollowupId === ev.taskId}
                                onClick={() => { void handleCancelFollowup(ev.taskId!); }}
                              >
                                取消排队
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                        正在处理你的补充要求…
                      </div>
                    )
                  ) : isFollowupIncompleteTerminal ? (
                    <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                      {followupError?.trim() || (
                        isFollowupStopped
                          ? "已停止此次跟进"
                          : isFollowupFailed
                            ? "跟进响应未能完成"
                            : "运行已中断"
                      )}
                    </div>
                  ) : null}
                  {followupArtifacts.length > 0 && (
                    <div className="agent-artifacts">
                      {followupArtifacts.map((art) => (
                        <AgentArtifactCard
                          key={art.id}
                          artifact={art}
                          active={isSidebarArtifactActive(art.id)}
                          onOpenPreview={openArtifactPreview}
                        />
                      ))}
                    </div>
                  )}
                  {!isFollowupActive && followupTurnDelta && (
                    <MatterTurnLedgerDeltaBadge
                      delta={followupTurnDelta}
                      globalLabel={ledgerStats.compactGlobalLabel}
                      onOpenLedger={handleOpenLedgerOverview}
                    />
                  )}
                  {!isFollowupActive && (
                    <div className="pp-assistant-foot">
                      <div className="pp-assistant-actions">
                        {followupBody && (
                          <Tooltip content={copiedId === ev.id ? "已复制" : "复制正文"} placement="up" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="pp-msg-action-btn pp-msg-icon-btn"
                              data-copied={copiedId === ev.id || undefined}
                              aria-label={copiedId === ev.id ? "已复制" : "复制正文"}
                              onClick={() => { void handleCopyText(ev.id, ev.body); }}
                            >
                              <CopyActionIcon copied={copiedId === ev.id} />
                            </button>
                          )} />
                        )}
                        {isFollowupIncompleteTerminal && ev.taskId && !hasSubsequentConversation && interactionState === "needs_review" && (
                          <button
                            type="button"
                            className="pp-xray-mini-btn"
                            onClick={() => onRetryTask(ev.taskId!)}
                          >
                            重试
                          </button>
                        )}
                      </div>
                      <div className="pp-msg-meta">
                        <time className="pp-msg-rel-time">{formatThreadTime(followupDisplayAt)}</time>
                        {followupDurationLabel && (
                          <span className="pp-msg-duration">· 耗时 {followupDurationLabel}</span>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            }

            const fromAgent = ev.fromAgentId ? agentsById.get(ev.fromAgentId) : owner;
            const toAgent = ev.toAgentId ? agentsById.get(ev.toAgentId) : undefined;
            const kindMeta = presentation.badge;
            const linkedArtifacts = dedupeTurnArtifacts(
              (ev.artifactIds ?? [])
                .map((id) => artifactsById.get(id))
                .filter((a): a is Artifact => Boolean(a)),
              { replyText: ev.body || ev.title, matterDocs },
            );
            const linkedRunSummary = ev.kind === "subtask_event" && ev.taskId && ev.taskId !== matter.task.id
              ? runsByTask[ev.taskId]
              : undefined;
            const linkedRun = linkedRunSummary ? matterRunSummaryToRun(linkedRunSummary) : undefined;
            const linkedLogs = linkedRunSummary ? logsByRun[linkedRunSummary.runId] : undefined;
            const linkedApprovals = entryApprovalsById.get(entry.id);
            const bodyText = ev.body || ev.title;
            const actorHeader = (
              <>
                <PartnerAvatar agent={fromAgent} size="xs" fallbackLabel="AI" />
                <strong className="pp-assistant-name">{fromAgent?.name ?? ev.fromAgentId ?? "伙伴"}</strong>
                {toAgent && (
                  <span className="pp-thread-to-chip">→ {toAgent.name}</span>
                )}
                <span className="pp-handoff-kind-pill" data-tone={kindMeta.tone}>
                  {kindMeta.label}
                </span>
              </>
            );
            return (
              <article key={ev.id} className="pp-assistant-msg" aria-label={fromAgent?.name ?? "伙伴"}>
                {linkedRun && (linkedRun.tools.length > 0 || (linkedRun.cliLogCount ?? 0) > 0 || (linkedApprovals?.length ?? 0) > 0) ? (
                  <RunExecutionTrace
                    run={linkedRun}
                    cliLogs={linkedLogs}
                    approvals={linkedApprovals}
                    finalReplyText={bodyText}
                    hasVisibleReply={Boolean(bodyText.trim())}
                    onLoadLogs={onLoadLogs}
                    onOpenLink={onOpenLink}
                    onPreviewArtifact={openArtifactPreview}
                    onPreviewToolImage={setPreviewToolImage}
                    headerLeading={actorHeader}
                  />
                ) : (
                  <div className="pp-assistant-header">{actorHeader}</div>
                )}
                {ev.title && ev.body && ev.title !== ev.body && (
                  <div className="pp-thread-item-title">{ev.title}</div>
                )}
                <div className="pp-assistant-body">
                  <AgentMarkdown text={bodyText} incomplete={false} onOpenLink={onOpenLink} />
                </div>
                {linkedArtifacts.length > 0 && (
                  <div className="pp-handoff-artifacts">
                    {linkedArtifacts.map((art) => (
                      <button
                        key={art.id}
                        type="button"
                        className="pp-xray-mini-btn"
                        onClick={() => openArtifactPreview(art)}
                      >
                        📎 {art.name}
                      </button>
                    ))}
                  </div>
                )}
                <div className="pp-assistant-foot">
                  <div className="pp-assistant-actions">
                    <Tooltip content={copiedId === ev.id ? "已复制" : "复制"} placement="up" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-msg-action-btn pp-msg-icon-btn"
                        data-copied={copiedId === ev.id || undefined}
                        aria-label={copiedId === ev.id ? "已复制" : "复制"}
                        onClick={() => { void handleCopyText(ev.id, bodyText); }}
                      >
                        <CopyActionIcon copied={copiedId === ev.id} />
                      </button>
                    )} />
                  </div>
                  <time className="pp-msg-rel-time">{formatThreadTime(ev.at)}</time>
                </div>
              </article>
            );
          })}

          {/* Post-turn Review / Waiting Footer — structurally mutually exclusive with ComposerApprovalDock */}
          {(() => {
            if (interactionState !== "needs_review" && interactionState !== "waiting") return null;
            const runHandoffAction = async (key: string, fn: () => Promise<void> | void) => {
              if (handoffBusyKey) return;
              setHandoffBusyKey(key);
              try {
                await fn();
              } finally {
                setHandoffBusyKey((curr) => (curr === key ? null : curr));
              }
            };
            const renderHandoffIcon = (kind: HandoffCardVariant | "waiting") => {
              if (kind === "interrupted") {
                return (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="8" cy="8" r="6.25" />
                    <path d="M6.4 5.7v4.6M9.6 5.7v4.6" />
                  </svg>
                );
              }
              if (kind === "ready_to_close") {
                return (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="8" cy="8" r="6.25" />
                    <path d="M5.4 8.2 7.2 10 10.8 6.1" />
                  </svg>
                );
              }
              if (kind === "blocked") {
                return (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="8" cy="8" r="6.25" />
                    <path d="M8 5.2v3.3" />
                    <circle cx="8" cy="10.9" r="0.7" fill="currentColor" stroke="none" />
                  </svg>
                );
              }
              if (kind === "waiting") {
                return (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="8" cy="8" r="6.25" />
                    <path d="M8 4.8v3.3l2.2 1.4" />
                  </svg>
                );
              }
              return (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
                </svg>
              );
            };
            const playGlyph = (
              <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <path d="M3.1 2.05a.75.75 0 0 1 1.14-.64l5.85 3.65a.75.75 0 0 1 0 1.28L4.24 9.99a.75.75 0 0 1-1.14-.64V2.05Z" />
              </svg>
            );
            const openLinkGlyph = (
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4.5 11.5 11.5 4.5M6.2 4.5h5.3v5.3" />
              </svg>
            );
            const checkGlyph = (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3.5 8.4 6.6 11.5 12.7 4.9" />
              </svg>
            );
            if (interactionState === "needs_review") {
              const card = resolveHandoffCardPresentation(matter, workingLedger);
              const isReadyToClose = card.variant === "ready_to_close";
              const availableRetryProviders = runtimeProviders.filter((p) => p.available);
              const canSwitchEngine = Boolean(onRetryWithRuntime) && availableRetryProviders.length >= 2;
              const triggerableNextActions = card.nextActions.filter((act) => (
                (act.kind === "open_link" && Boolean(act.href))
                || Boolean(onTriggerNextAction)
                || (act.id === RESUME_INTERRUPTED_ACTION_ID && canRetryMatter)
              ));
              const ledgerActions = card.ledgerSuggestedActions;
              const hasPrimaryActions = (isReadyToClose && Boolean(onSetDisposition))
                || triggerableNextActions.length > 0
                || ledgerActions.length > 0;
              const utilityTone = hasPrimaryActions ? "ghost" : "secondary";
              const handleRequestClose = () => {
                if (!onSetDisposition) return;
                if (card.confirmBeforeClose && !confirmCloseOpen) {
                  setConfirmCloseOpen(true);
                  return;
                }
                setConfirmCloseOpen(false);
                void runHandoffAction("close", () => onSetDisposition(matter.task.id, "closed"));
              };

              const utilityActionsNode = (
                <div className="pp-handoff-utility-actions">
                  {canSwitchEngine && (
                    <StreamCardAction
                      tone={utilityTone}
                      size="sm"
                      className="pp-handoff-utility-btn"
                      data-active={retryEnginePickerOpen ? "true" : undefined}
                      disabled={Boolean(handoffBusyKey)}
                      onClick={() => setRetryEnginePickerOpen((v) => !v)}
                    >
                      换引擎重做
                    </StreamCardAction>
                  )}
                  {onRequestWait && (
                    <StreamCardAction
                      tone={utilityTone}
                      size="sm"
                      className="pp-handoff-utility-btn"
                      disabled={Boolean(handoffBusyKey)}
                      onClick={() => onRequestWait(matter)}
                    >
                      搁置等待
                    </StreamCardAction>
                  )}
                  {!isReadyToClose && onSetDisposition && (
                    <StreamCardAction
                      tone={utilityTone}
                      size="sm"
                      className="pp-handoff-utility-btn"
                      data-active={confirmCloseOpen ? "true" : undefined}
                      disabled={Boolean(handoffBusyKey)}
                      onClick={handleRequestClose}
                    >
                      {checkGlyph}
                      <span>{handoffBusyKey === "close" ? "处理中…" : "标记完成"}</span>
                    </StreamCardAction>
                  )}
                </div>
              );

              const closeConfirmDrawerNode = confirmCloseOpen && onSetDisposition ? (
                <div className="pp-handoff-close-confirm" role="alert">
                  <span className="pp-handoff-close-confirm-text">
                    {card.openLoopWarning
                      ? `${card.openLoopWarning}，仍要直接结案吗？`
                      : "当前任务仍有未闭环项，确定直接结案吗？"}
                  </span>
                  <div className="pp-handoff-close-confirm-actions">
                    <StreamCardAction
                      tone="secondary"
                      size="sm"
                      disabled={Boolean(handoffBusyKey)}
                      onClick={() => {
                        setConfirmCloseOpen(false);
                        void runHandoffAction("close", () => onSetDisposition(matter.task.id, "closed"));
                      }}
                    >
                      {handoffBusyKey === "close" ? "处理中…" : "仍要结案"}
                    </StreamCardAction>
                    <StreamCardAction
                      tone="ghost"
                      size="sm"
                      disabled={Boolean(handoffBusyKey)}
                      onClick={() => setConfirmCloseOpen(false)}
                    >
                      取消
                    </StreamCardAction>
                  </div>
                </div>
              ) : null;

              const engineDrawerNode = retryEnginePickerOpen && canSwitchEngine && onRetryWithRuntime ? (
                <div className="pp-handoff-engine-drawer">
                  <span className="pp-handoff-engine-label">选择引擎重跑：</span>
                  {availableRetryProviders.map((p) => {
                    const isCurrent = ownerProvider?.id === p.id;
                    return (
                      <StreamCardAction
                        key={p.id}
                        tone="secondary"
                        size="sm"
                        disabled={Boolean(handoffBusyKey)}
                        onClick={() => {
                          setRetryEnginePickerOpen(false);
                          void runHandoffAction(`retry:${p.id}`, () => onRetryWithRuntime(matter.task.id, p.id));
                        }}
                      >
                        {handoffBusyKey === `retry:${p.id}` ? "派发中…" : `${p.name}${isCurrent ? "（当前）" : ""}`}
                      </StreamCardAction>
                    );
                  })}
                </div>
              ) : null;

              const ledgerPillNode = card.ledgerChipLabel ? (
                <button
                  type="button"
                  className="pp-handoff-ledger-pill"
                  title="查看任务概览与进度"
                  onClick={handleOpenLedgerOverview}
                >
                  <span>{card.ledgerChipLabel}</span>
                </button>
              ) : null;

              // Slim 1-row closing bar whenever ready to close with no extra action buttons or risk flags
              const useCompactClosingBar = isReadyToClose
                && triggerableNextActions.length === 0
                && card.riskFlags.length === 0;

              if (useCompactClosingBar) {
                return (
                  <StreamCard
                    as="section"
                    category="handoff"
                    tone="neutral"
                    size="fill"
                    className="pp-handoff-stream-card pp-handoff-stream-card--compact"
                    aria-label="交付收口操作"
                  >
                    <div className="pp-handoff-compact-row">
                      <div className="pp-handoff-compact-lead">
                        <span className="pp-handoff-icon pp-handoff-icon--compact" data-tone={card.iconTone} aria-hidden="true">
                          {renderHandoffIcon(card.variant)}
                        </span>
                        <span className="pp-handoff-compact-label">{card.gateHeadline}</span>
                        {ledgerPillNode}
                      </div>
                      <div className="pp-handoff-compact-actions">
                        {onSetDisposition && (
                          <StreamCardAction
                            tone="ready"
                            size="sm"
                            data-recommended="true"
                            className="pp-handoff-action-primary"
                            disabled={Boolean(handoffBusyKey)}
                            onClick={() => {
                              void runHandoffAction("close", () => onSetDisposition(matter.task.id, "closed"));
                            }}
                          >
                            {checkGlyph}
                            <span>{handoffBusyKey === "close" ? "处理中…" : "确认完成"}</span>
                          </StreamCardAction>
                        )}
                        {utilityActionsNode}
                      </div>
                    </div>
                    {engineDrawerNode}
                  </StreamCard>
                );
              }

              return (
                <StreamCard
                  as="section"
                  category="handoff"
                  tone="neutral"
                  size="fill"
                  className="pp-handoff-stream-card pp-handoff-stream-card--gate"
                  aria-label={card.variant === "interrupted" ? "运行已中断" : "闭环状态与下一步"}
                >
                  <div className="pp-handoff-top pp-handoff-top--compact">
                    <span className="pp-handoff-icon pp-handoff-icon--compact" data-tone={card.iconTone} aria-hidden="true">
                      {renderHandoffIcon(card.variant)}
                    </span>
                    <div className="pp-handoff-copy">
                      <div className="pp-handoff-title-row">
                        <span className="pp-handoff-title pp-handoff-title--gate">{card.gateHeadline}</span>
                        <div className="pp-handoff-pills">
                          {ledgerPillNode}
                          <StreamCardPill tone={card.pillTone} className="pp-handoff-pill">
                            {card.pillDotState && (
                              <span className="pp-dot" data-state={card.pillDotState} aria-hidden="true" />
                            )}
                            <span>{card.pillLabel}</span>
                          </StreamCardPill>
                        </div>
                      </div>
                      {card.variant === "interrupted" && card.subtitle && (
                        <p className="pp-handoff-subtitle">{card.subtitle}</p>
                      )}
                    </div>
                  </div>
                  {card.riskFlags.length > 0 && (
                    <ul className="pp-handoff-risks">
                      {card.riskFlags.map((flag, idx) => (
                        <li key={idx} className="pp-handoff-risk-item">
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M8 2.4 14 13.2H2L8 2.4Z" />
                            <path d="M8 6.4v3.1" />
                            <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
                          </svg>
                          <span>{flag}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <StreamCardFooter className="pp-handoff-footer" data-has-primary={hasPrimaryActions ? "true" : "false"}>
                    {hasPrimaryActions && (
                      <div className="pp-handoff-primary-actions">
                        {isReadyToClose && onSetDisposition && (
                          <StreamCardAction
                            tone="ready"
                            size="sm"
                            data-recommended="true"
                            className="pp-handoff-action-primary"
                            disabled={Boolean(handoffBusyKey)}
                            onClick={() => {
                              void runHandoffAction("close", () => onSetDisposition(matter.task.id, "closed"));
                            }}
                          >
                            {checkGlyph}
                            <span>{handoffBusyKey === "close" ? "处理中…" : "确认完成"}</span>
                          </StreamCardAction>
                        )}
                        {triggerableNextActions.map((act) => {
                          const key = `next:${act.id}`;
                          const isBusy = handoffBusyKey === key;
                          const isOpenLink = act.kind === "open_link" && Boolean(act.href);
                          const isResumeAction = act.id === RESUME_INTERRUPTED_ACTION_ID;
                          const isPrimaryBtn = !isReadyToClose && (act.tone === "primary" || isResumeAction);
                          return (
                            <StreamCardAction
                              key={act.id}
                              tone={isPrimaryBtn ? "primary" : "secondary"}
                              size="sm"
                              className={isPrimaryBtn ? "pp-handoff-action-primary" : undefined}
                              disabled={Boolean(handoffBusyKey)}
                              title={act.description || act.href || act.prompt}
                              onClick={() => {
                                if (isOpenLink && act.href) {
                                  onOpenLink(act.href);
                                } else if (onTriggerNextAction) {
                                  void runHandoffAction(key, () => onTriggerNextAction(matter.task.id, act.id));
                                } else if (isResumeAction) {
                                  void runHandoffAction(key, () => onRetryTask(matter.task.id));
                                }
                              }}
                            >
                              {isOpenLink
                                ? openLinkGlyph
                                : ((isPrimaryBtn || isResumeAction) && playGlyph)}
                              <span>{isBusy ? (isResumeAction ? "继续中…" : "派发中…") : act.label}</span>
                            </StreamCardAction>
                          );
                        })}
                        {ledgerActions.map((act) => {
                          const key = `ledger:${act.id}`;
                          const isBusy = handoffBusyKey === key;
                          const isPrimaryBtn = !isReadyToClose && act.tone === "primary";
                          return (
                            <StreamCardAction
                              key={act.id}
                              tone={isPrimaryBtn ? "primary" : "secondary"}
                              size="sm"
                              className={isPrimaryBtn ? "pp-handoff-action-primary" : undefined}
                              disabled={Boolean(handoffBusyKey) || instructing}
                              title={act.prompt}
                              onClick={() => {
                                void runHandoffAction(key, async () => {
                                  if (act.focusItemId) {
                                    await handlePatchLedger({ activeFocusItemId: act.focusItemId }).catch(() => {});
                                  }
                                  await handleSendLedgerPrompt(act.prompt);
                                });
                              }}
                            >
                              {isPrimaryBtn && playGlyph}
                              <span>{isBusy ? "派发中…" : act.label}</span>
                            </StreamCardAction>
                          );
                        })}
                      </div>
                    )}
                    {utilityActionsNode}
                  </StreamCardFooter>
                  {closeConfirmDrawerNode}
                  {engineDrawerNode}
                </StreamCard>
              );
            }
            if (interactionState === "waiting") {
              return (
                <StreamCard as="section" category="handoff" tone="neutral" size="fill" className="pp-handoff-stream-card" aria-label="等待中状态">
                  <div className="pp-handoff-top">
                    <span className="pp-handoff-icon" data-tone="neutral" aria-hidden="true">
                      {renderHandoffIcon("waiting")}
                    </span>
                    <div className="pp-handoff-copy">
                      <div className="pp-handoff-title-row">
                        <span className="pp-handoff-title">已搁置等待</span>
                        <StreamCardPill tone="muted" className="pp-handoff-pill">等待中</StreamCardPill>
                      </div>
                      <p className="pp-handoff-subtitle">
                        {formatWaitingSummary(matter.waitingMeta, allMattersById)}
                      </p>
                    </div>
                  </div>
                  <StreamCardFooter className="pp-handoff-footer" data-has-primary="true">
                    <div className="pp-handoff-primary-actions">
                      {onSetDisposition && (
                        <StreamCardAction
                          tone="primary"
                          className="pp-handoff-action-primary"
                          disabled={Boolean(handoffBusyKey)}
                          onClick={() => {
                            void runHandoffAction("resume", () => onSetDisposition(matter.task.id, "needs_action"));
                          }}
                        >
                          移回待处理
                        </StreamCardAction>
                      )}
                      {onRequestWait && (
                        <StreamCardAction
                          tone="secondary"
                          disabled={Boolean(handoffBusyKey)}
                          onClick={() => onRequestWait(matter)}
                        >
                          修改等待条件
                        </StreamCardAction>
                      )}
                    </div>
                    <div className="pp-handoff-utility-actions">
                      {onSetDisposition && (
                        <StreamCardAction
                          tone="ghost"
                          size="sm"
                          className="pp-handoff-utility-btn"
                          disabled={Boolean(handoffBusyKey)}
                          onClick={() => {
                            void runHandoffAction("close", () => onSetDisposition(matter.task.id, "closed"));
                          }}
                        >
                          {checkGlyph}
                          <span>标记完成</span>
                        </StreamCardAction>
                      )}
                    </div>
                  </StreamCardFooter>
                </StreamCard>
              );
            }
            return null;
          })()}
          </div>
        </div>
        {threadScroll.showLatest && (
          <ScrollToBottomButton onClick={() => threadScroll.scrollToBottom("smooth")} />
        )}
      </div>

      {/* Pinned Thread Composer */}
      <div className="pp-task-thread-composer">
        <WorkspaceDiffPanel
          className="pp-matter-diff-panel"
          taskId={matter.task.id}
          refreshSeq={workspaceRefreshSeq}
          compact={embedded}
          collapsible
          defaultCollapsed
          onApplied={() => {
            setWorkspaceRefreshSeq((n) => n + 1);
            onRefresh(matter.task.id);
          }}
        />
        {interactionState === "awaiting_approval" && (
          <ComposerApprovalDock
            className="pp-matter-approval-dock"
            approvals={pendingDecisions}
            agentsById={agentsById}
            focusedApprovalId={focusedApprovalId}
            onConsumeFocusedApproval={onConsumeFocusedApproval}
            onResolve={onResolveApproval}
            onSecretSubmitted={() => onRefresh(matter.task.id)}
            onOpenLink={onOpenLink}
            showAgentBadge
          />
        )}
        <IsolatedAgentComposer
          className="pp-matter-composer"
          composer={composerRef}
          draftStore={instructionDraftStore}
          leadingAction={(onSelectSafetyMode || hasActiveLeadTurn) ? (
            <div className="pp-composer-leading-group">
              {onSelectSafetyMode && (
                <ExecutionSafetyModePicker
                  partnerName={owner?.name}
                  partnerDefaultMode={owner?.executionSafetyMode}
                  sessionOverrideMode={safetyOverrideMode}
                  scopeLabel="当前任务"
                  provider={ownerProvider}
                  disabled={instructing}
                  savingDefault={savingPartnerSafetyMode}
                  onSelectMode={onSelectSafetyMode}
                  onResetToDefault={onResetSafetyMode}
                  onSetAsPartnerDefault={
                    owner && onSetPartnerDefaultSafetyMode
                      ? (mode) => onSetPartnerDefaultSafetyMode(owner, mode)
                      : undefined
                  }
                />
              )}
              {hasActiveLeadTurn && (
                <MatterDeliveryModePicker
                  mode={effectiveActiveDeliveryMode}
                  supportsLiveSteer={supportsLiveSteer}
                  disabled={instructing}
                  onChange={setDeliveryPref}
                />
              )}
            </div>
          ) : undefined}
          mentionAgents={activeMentionAgents}
          mentionPartnerMap={agentsById}
          slashCommands={matterSlashCommands}
          playbooks={playbooks}
          projects={projects}
          activeProjectId={matter?.task.projectId}
          availableSkills={availableSkills}
          mentionDocuments={matterMentionDocs}
          onSearchWorkspaceFiles={handleSearchMatterWorkspaceFiles}
          onSelectPlaybook={(pb, rem) => {
            const template = pb.promptTemplate ?? "";
            if (!template) return;
            const vars = extractPlaybookVariables(template);
            const nextText = (vars.length === 1 && rem.trim()) || vars.length === 0
              ? applyPlaybookVariables(template, {}, rem)
              : (rem.trim() ? `${template}\n\n${rem.trim()}` : template);
            setInstructionDraft((current) => ({
              ...current,
              text: nextText,
              requestId: crypto.randomUUID(),
            }));
            requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
          }}
          showCommandButtons
          label="任务补充指示"
          placeholder={hasActiveLeadTurn
            ? (effectiveActiveDeliveryMode === "steer"
              ? `任务进行中：发消息将实时插话给 ${owner?.name ?? "负责人"}…`
              : effectiveActiveDeliveryMode === "interrupt"
                ? `任务进行中：发消息将打断当前步骤并立即执行…`
                : `任务进行中：发消息将在本轮结束后排队执行…`)
            : matter.matterPhase === "cancelled"
              ? `发送新指示给 ${owner?.name ?? "负责人"}，继续推进此任务…`
              : `回复 ${owner?.name ?? "负责人"}，输入 / 唤起指令，@ 引用伙伴与文件…`}
          pending={instructing}
          available={!instructing}
          showStop={isActiveMatter && !instructionHasText && !instructionHasAttachments}
          runActions={isActiveMatter && !instructionHasText && !instructionHasAttachments ? (
            <Tooltip
              content={isStoppingRoot ? "正在停止任务" : "停止任务"}
              placement="up"
              renderAnchor={(props) => (
                <Button
                  {...props}
                  variant="filled"
                  iconOnly
                  disabled={isStoppingRoot}
                  aria-label={isStoppingRoot ? "正在停止任务" : "停止任务"}
                  onClick={() => { void handleStopTask(matter.task.id); }}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                    <rect x="4" y="4" width="8" height="8" rx="1.5" />
                  </svg>
                </Button>
              )}
            />
          ) : undefined}
          onSubmit={handleInstructionSubmit}
          onOpenTask={() => {}}
          onOpenMessage={() => {}}
        />
      </div>
    </div>
    </MatterReplyInteractionProvider>
  );

  const previewModalNode = (
    <>
      {previewArtifact && (
        <Modal
          open
          className="agent-artifact-modal agent-preview-modal"
          title={previewArtifact.name}
          onCancel={() => setPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={previewArtifact}
            onClose={() => setPreviewArtifact(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
      {previewToolImage && (
        <Modal
          open
          className="agent-artifact-modal agent-preview-modal"
          title={previewToolImage.name}
          onCancel={() => setPreviewToolImage(null)}
        >
          <ToolImagePreview
            target={previewToolImage}
            onClose={() => setPreviewToolImage(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
    </>
  );

  if (embedded) {
    const hasTaskSwitcher = Boolean(onSelectSwitcherTask);
    return (
      <div className="pp-xray-embedded" aria-label={`任务详情：${matter.task.title}`}>
        <header className="pp-xray-embedded-head">
          <div className="pp-xray-embedded-head-main">
            {onBack && (
              <Tooltip content="返回任务列表" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-preview-back"
                  aria-label="返回任务列表"
                  onClick={onBack}
                >
                  <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12.5 8H3.8M7.5 4.2 3.7 8l3.8 3.8" />
                  </svg>
                </button>
              )} />
            )}
            {hasTaskSwitcher ? (
              <div
                className="pp-xray-switcher"
                ref={taskSwitcherRef}
                data-ws-popover={taskSwitcherOpen ? "open" : undefined}
              >
                <button
                  type="button"
                  className="pp-xray-switcher-trigger"
                  aria-haspopup="menu"
                  aria-expanded={taskSwitcherOpen}
                  data-open={taskSwitcherOpen || undefined}
                  title={`${matter.task.title}\n点击切换任务`}
                  onClick={() => setTaskSwitcherOpen((v) => !v)}
                >
                  <MatterStatusGlyph kind={resolveMatterSidebarStatus(matter, phaseMeta.label).iconKind} />
                  <span className="pp-xray-embedded-title">{matter.task.title}</span>
                  <svg
                    aria-hidden="true"
                    className="pp-xray-switcher-chev"
                    data-open={taskSwitcherOpen || undefined}
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="m4.2 6.2 3.8 3.8 3.8-3.8" />
                  </svg>
                </button>
                {taskSwitcherOpen && (
                  <div className="pp-xray-switcher-menu" role="menu" aria-label="切换任务">
                    {switcherOwnerCount > 0 && switcherParticipantCount > 0 ? (
                      <div className="pp-xray-switcher-filters" role="group" aria-label="按参与角色筛选">
                        <button
                          type="button"
                          className="pp-ws-task-filter-btn"
                          data-active={switcherRoleFilter === "all" || undefined}
                          onClick={() => setSwitcherRoleFilter("all")}
                        >
                          全部 {switcherList.length}
                        </button>
                        <button
                          type="button"
                          className="pp-ws-task-filter-btn"
                          data-active={switcherRoleFilter === "owner" || undefined}
                          onClick={() => setSwitcherRoleFilter("owner")}
                        >
                          负责 {switcherOwnerCount}
                        </button>
                        <button
                          type="button"
                          className="pp-ws-task-filter-btn"
                          data-active={switcherRoleFilter === "participant" || undefined}
                          onClick={() => setSwitcherRoleFilter("participant")}
                        >
                          参与 {switcherParticipantCount}
                        </button>
                      </div>
                    ) : (
                      <div className="pp-xray-switcher-caption">
                        参与的任务 ({switcherList.length})
                      </div>
                    )}
                    <div className="pp-xray-switcher-list">
                      {filteredSwitcherList.length === 0 ? (
                        <div className="pp-xray-switcher-empty">暂无其他关联任务</div>
                      ) : (
                        filteredSwitcherList.map((item) => {
                          const itemPhase = MATTER_PHASE_META[item.matter.matterPhase] ?? MATTER_PHASE_META.running;
                          const itemSidebarStatus = resolveMatterSidebarStatus(item.matter, itemPhase.label);
                          const itemOwner = agentsById.get(item.matter.ownerAgentId);
                          const isCurrent = item.matter.task.id === matter.task.id;
                          const metaParts: string[] = [itemSidebarStatus.statusLabel];
                          if (item.matter.progressTotal > 1) {
                            metaParts.push(`${item.matter.progressDone}/${item.matter.progressTotal}`);
                          }
                          if (item.role === "participant" && itemOwner) {
                            metaParts.push(`由 ${itemOwner.name} 负责`);
                          }
                          metaParts.push(formatRelativeDay(item.matter.task.updatedAt));
                          return (
                            <button
                              key={item.matter.task.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={isCurrent}
                              className="pp-xray-switcher-item"
                              data-active={isCurrent || undefined}
                              onClick={() => {
                                setTaskSwitcherOpen(false);
                                if (!isCurrent) onSelectSwitcherTask?.(item.matter.task.id);
                              }}
                            >
                              <span className="pp-xray-switcher-item-glyph" aria-hidden="true">
                                <MatterStatusGlyph kind={itemSidebarStatus.iconKind} />
                              </span>
                              <span className="pp-xray-switcher-item-copy">
                                <span className="pp-xray-switcher-item-top">
                                  <span className="pp-xray-switcher-item-title">{item.matter.task.title}</span>
                                  <span className="pp-ws-role-badge" data-role={item.role}>
                                    {item.role === "owner" ? "负责人" : "参与"}
                                  </span>
                                </span>
                                <span className="pp-xray-switcher-item-meta">{metaParts.join(" · ")}</span>
                              </span>
                              {isCurrent && (
                                <span className="pp-xray-switcher-item-check" aria-hidden="true">✓</span>
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                    {(onCreateTask || onBack) && (
                      <div className="pp-xray-switcher-foot">
                        {onCreateTask && (
                          <button
                            type="button"
                            className="pp-xray-switcher-foot-btn"
                            onClick={() => {
                              setTaskSwitcherOpen(false);
                              onCreateTask();
                            }}
                          >
                            + 新建任务
                          </button>
                        )}
                        {onBack && (
                          <button
                            type="button"
                            className="pp-xray-switcher-foot-btn"
                            onClick={() => {
                              setTaskSwitcherOpen(false);
                              onBack();
                            }}
                          >
                            返回任务列表
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                <MatterStatusGlyph kind={resolveMatterSidebarStatus(matter, phaseMeta.label).iconKind} />
                <h3 className="pp-xray-embedded-title" title={matter.task.title}>{matter.task.title}</h3>
              </>
            )}
            {viewerRole && (
              <span className="pp-ws-role-badge" data-role={viewerRole}>
                {viewerRole === "owner" ? "负责人" : "参与"}
              </span>
            )}
          </div>
          <div className="pp-xray-embedded-head-actions">
            {(matterDocs.length > 0 || docSidebarOpen || embeddedPreviewArtifact) && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                data-active={(docSidebarOpen || Boolean(embeddedPreviewArtifact)) || undefined}
                onClick={() => {
                  if (embeddedPreviewArtifact) {
                    setEmbeddedPreviewArtifact(null);
                  } else {
                    setDocSidebarOpen((v) => !v);
                  }
                }}
              >
                {docSidebarOpen || embeddedPreviewArtifact ? "返回进展" : `文档 (${matterDocs.length})`}
              </button>
            )}
            {isActiveMatter && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                data-destructive=""
                disabled={isStoppingRoot}
                onClick={() => { void handleStopTask(matter.task.id); }}
              >
                {isStoppingRoot ? "停止中…" : "停止"}
              </button>
            )}
            {canRetryMatter && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                onClick={() => onRetryTask(matter.task.id)}
              >
                重启
              </button>
            )}
            {runtimeProviders.some((p) => p.available) && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                title="使用另一家执行引擎发起独立只读交叉评审"
                onClick={() => {
                  const available = runtimeProviders.filter((p) => p.available);
                  const cross = available.find(
                    (p) => p.id !== ownerProvider?.id && (!ownerProvider?.preset || p.preset !== ownerProvider.preset),
                  ) ?? available.find((p) => p.id !== ownerProvider?.id) ?? available[0];
                  setCrossReviewProviderId(cross?.id ?? "");
                  setCrossReviewFocus("");
                  setCrossReviewError("");
                  setCrossReviewOpen(true);
                }}
              >
                双引擎评审
              </button>
            )}
            {onDeleteTask && (
              <Tooltip content="删除任务" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-icon-btn pp-ws-icon-btn-destructive"
                  aria-label="删除任务"
                  onClick={() => onDeleteTask(matter)}
                >
                  <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                    stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                  </svg>
                </button>
              )} />
            )}
            {onOpenFullPage && (
              <Tooltip content="在任务页打开" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-icon-btn"
                  aria-label="在任务页打开"
                  onClick={() => onOpenFullPage(matter.task.id)}
                >
                  <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                    stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9.5 3h3.5v3.5M13 3l-5.5 5.5M11.5 9.2v2.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 11.8V5.7a1.2 1.2 0 0 1 1.2-1.2h2.6" />
                  </svg>
                </button>
              )} />
            )}
          </div>
        </header>

        <div className="pp-xray-embedded-meta">
          <span className="pp-xray-embedded-meta-item">
            {(() => {
              const embeddedStatus = resolveMatterSidebarStatus(matter, phaseMeta.label, interactionCtx);
              return (
                <span className="pp-phase-pill" data-tone={embeddedStatus.statusTone}>
                  <span>{embeddedStatus.statusLabel}</span>
                </span>
              );
            })()}
          </span>
          <span className="pp-xray-embedded-meta-item">
            负责：{owner?.name ?? matter.ownerAgentId}
          </span>
          {collaborators.length > 0 && (
            <span className="pp-xray-embedded-meta-item">
              协助：{collaborators.map((ag) => ag.name).join("、")}
            </span>
          )}
          {rootRunSummary && (
            <span className="pp-xray-embedded-meta-item pp-mono">
              {formatDurationMs(rootRunSummary.durationMs)}
            </span>
          )}
          {subtasks.length > 0 && (
            <button
              type="button"
              className="pp-xray-embedded-sub-toggle"
              aria-expanded={embeddedSubtasksOpen}
              onClick={() => setEmbeddedSubtasksOpen((v) => !v)}
            >
              <span>{subtaskProgress.headerChipLabel}</span>
              <span className="pp-xray-embedded-sub-chev" data-open={embeddedSubtasksOpen || undefined} aria-hidden="true">›</span>
            </button>
          )}
        </div>

        {subtasks.length > 0 && embeddedSubtasksOpen && (
          <div className="pp-xray-embedded-subtasks">
            {renderSubtaskAccordionList()}
          </div>
        )}

        {embeddedPreviewArtifact ? (
          <div className="pp-xray-embedded-doc-pane">
            <AgentArtifactPreview
              compact
              artifact={embeddedPreviewArtifact}
              leadingAction={(
                <SidebarInlineBackButton
                  label="返回进展"
                  onClick={() => setEmbeddedPreviewArtifact(null)}
                />
              )}
              onOpenLink={onOpenLink}
            />
          </div>
        ) : docSidebarOpen ? (
          <div className="pp-xray-embedded-doc-pane">
            <DocumentSidebar
              embedded
              documents={matterDocs}
              activeDocId={activeDocId}
              agentsById={agentsById}
              defaultChannelId={matter.task.channelId}
              defaultRootTaskId={matter.task.id}
              projectId={matter.task.projectId}
              pinnedDocIds={projects.find((p) => p.id === matter.task.projectId)?.pinnedDocIds ?? []}
              onSelectDoc={setActiveDocId}
              onClose={() => setDocSidebarOpen(false)}
              onDocumentChanged={(saved) => {
                setActiveDocId(saved.id);
                onRefresh(matter.task.id);
              }}
              onOpenLink={onOpenLink}
            />
          </div>
        ) : (
          threadColumnNode
        )}

        {previewModalNode}

      <Modal
        open={crossReviewOpen}
        onCancel={() => { if (!crossReviewBusy) setCrossReviewOpen(false); }}
        title="发起双引擎交叉评审（只读模式）"
        size="compact"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
            原执行引擎：<strong>{ownerProvider?.name ?? "默认引擎"}</strong>。选择评审引擎后，将以严格<strong>只读模式</strong>独立审查变更与交付物，并通过 <code>team_submit_review</code> 给出裁决。
          </p>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
            <span>评审执行引擎</span>
            <select
              value={crossReviewProviderId}
              onChange={(e) => setCrossReviewProviderId(e.target.value)}
              style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)" }}
            >
              {runtimeProviders.filter((p) => p.available).map((p) => {
                const isCross = Boolean(ownerProvider && p.id !== ownerProvider.id && p.preset !== ownerProvider.preset);
                return (
                  <option key={p.id} value={p.id}>
                    {p.name}{isCross ? "（推荐 · 异构双引擎）" : p.id === ownerProvider?.id ? "（同引擎独立只读）" : ""}
                  </option>
                );
              })}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
            <span>重点审查项（可选）</span>
            <textarea
              rows={3}
              placeholder="例如：重点检查边界条件、SQL 注入风险、跨平台兼容性与未覆盖单测…"
              value={crossReviewFocus}
              onChange={(e) => setCrossReviewFocus(e.target.value)}
              style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)", resize: "vertical" }}
            />
          </label>
          {crossReviewError && <p className="keyline-error-text" role="alert" style={{ margin: 0, fontSize: 12 }}>{crossReviewError}</p>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="text" disabled={crossReviewBusy} onClick={() => setCrossReviewOpen(false)}>取消</Button>
            <Button
              variant="filled"
              disabled={crossReviewBusy || !crossReviewProviderId}
              onClick={async () => {
                setCrossReviewBusy(true);
                setCrossReviewError("");
                try {
                  await invoke("agent_workspace_rpc", {
                    method: "matter_start_cross_review",
                    args: {
                      rootTaskId: matter.task.id,
                      reviewerProviderId: crossReviewProviderId,
                      ...(crossReviewFocus.trim() ? { focusNote: crossReviewFocus.trim() } : {}),
                    },
                  });
                  setCrossReviewOpen(false);
                  onRefresh(matter.task.id);
                } catch (err) {
                  setCrossReviewError(typeof err === "string" ? err : err instanceof Error ? err.message : "启动交叉评审失败。");
                } finally {
                  setCrossReviewBusy(false);
                }
              }}
            >
              {crossReviewBusy ? "正在派发评审…" : "开始只读交叉评审"}
            </Button>
          </div>
        </div>
      </Modal>
      </div>
    );
  }

  const taskOverviewExtension: ConversationSidebarExtension = {
    id: "overview",
    label: "概览",
    badge: subtaskProgress.overviewBadgeCount ?? (ledgerStats.unfinishedCount > 0 ? ledgerStats.unfinishedCount : undefined),
    renderHeaderActions: ({ usesExternalHeader }) => (
      <Tooltip content="刷新任务信息" placement="down" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
          aria-label="刷新任务信息"
          onClick={() => {
            setWorkspaceRefreshSeq((n) => n + 1);
            onRefresh(matter.task.id);
          }}
        >
          <SidebarRefreshGlyph />
        </button>
      )} />
    ),
    renderContent: ({ isSplitView }) => (
      <div className="pp-ws-body pp-task-overview-body" data-split={isSplitView || undefined}>
        <div className="pp-task-overview-inner">
          <MatterLedgerOverviewBoard
            matterKey={matter.task.id}
            ledger={workingLedger}
            activeTab={effectiveOverviewTab}
            onSelectTab={setOverviewTab}
            subtaskCount={subtasks.length}
            subtaskCountLabel={subtaskProgress.overviewCountLabel}
            hasRunningSubtask={hasRunningSubtask}
            matterProgressLabel={matter.progressTotal > 1 ? `${matter.progressDone}/${matter.progressTotal} (${pct}%)` : undefined}
            matterProgressPct={matter.progressTotal > 1 ? pct : undefined}
            matterProgressTone={phaseMeta.tone === "ready" ? "done" : phaseMeta.tone === "warn" || phaseMeta.tone === "muted" ? phaseMeta.tone : "busy"}
            busy={ledgerBusy || instructing}
            curating={Boolean(xray?.overviewCurating || matter?.overviewCurating || ledgerBusy)}
            curateError={ledgerError}
            canSendPrompt={!instructing}
            hasMultiTurnHistory={hasMultiTurnHistory}
            onPatchLedger={handlePatchLedger}
            onReconcileFromHistory={handleReconcileLedger}
            onJumpToTurn={handleJumpToTurn}
            onContinueItem={handleContinueLedgerItem}
            onSendLedgerPrompt={handleSendLedgerPrompt}
            onOpenDeliverable={handleOpenLedgerDeliverable}
            renderSubtasks={() => renderSubtaskAccordionList()}
            renderTaskInfo={() => (
              <div className="pp-xray-card">
                <div className="pp-kv-row">
                  <span className="pp-kv-key">状态</span>
                  <span className="pp-kv-val">{phaseMeta.label}</span>
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">负责人</span>
                  <span className="pp-kv-val">{owner?.name ?? matter.ownerAgentId}</span>
                </div>
                {(projects.length > 0 || matter.task.projectId) && (() => {
                  const currentProj = matter.task.projectId
                    ? projects.find((p) => p.id === matter.task.projectId)
                    : undefined;
                  const selectableProjects = projects.filter((p) => !p.archived || p.id === currentProj?.id);
                  return (
                    <div className="pp-kv-row pp-kv-row-select">
                      <span className="pp-kv-key">项目</span>
                      {onChangeProject ? (
                        <CapsuleSelect
                          variant="compact"
                          className="pp-xray-project-select"
                          aria-label="所属项目"
                          selectedLabel={currentProj ? currentProj.name : "未分类"}
                          value={currentProj ? currentProj.id : ""}
                          onChange={(e) => {
                            const nextId = e.target.value || null;
                            void onChangeProject(matter.task.id, nextId);
                          }}
                        >
                          <option value="">未分类</option>
                          {selectableProjects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.archived ? `${p.name}（已归档）` : p.name}
                            </option>
                          ))}
                        </CapsuleSelect>
                      ) : (
                        <span className="pp-kv-val pp-xray-project-val">
                          {currentProj ? (
                            <>
                              <span className="pp-project-dot-xs" style={{ background: currentProj.color }} aria-hidden="true" />
                              <span>{currentProj.name}</span>
                            </>
                          ) : "未分类"}
                        </span>
                      )}
                    </div>
                  );
                })()}
                {collaborators.length > 0 && (
                  <div className="pp-kv-row">
                    <span className="pp-kv-key">协助伙伴</span>
                    <span className="pp-kv-val">
                      {collaborators.map((ag) => ag.name).join("、")}
                    </span>
                  </div>
                )}
                {rootRunSummary && (
                  <div className="pp-kv-row">
                    <span className="pp-kv-key">耗时</span>
                    <span className="pp-kv-val pp-mono">{formatDurationMs(rootRunSummary.durationMs)}</span>
                  </div>
                )}
                {(isActiveMatter || canRetryMatter || onDeleteTask) && (
                  <div className="pp-insp-actions" style={{ marginTop: 12, marginBottom: 0 }}>
                    {isActiveMatter && (
                      <Button
                        variant="glass"
                        data-destructive=""
                        disabled={isStoppingRoot}
                        onClick={() => { void handleStopTask(matter.task.id); }}
                      >
                        {isStoppingRoot ? "停止中…" : "停止任务"}
                      </Button>
                    )}
                    {canRetryMatter && (
                      <button type="button" className="pp-btn-primary" onClick={() => onRetryTask(matter.task.id)}>
                        重启任务
                      </button>
                    )}
                    {onDeleteTask && (
                      <Button
                        variant="glass"
                        data-destructive=""
                        onClick={() => onDeleteTask(matter)}
                      >
                        删除任务
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          />
        </div>
      </div>
    ),
  };

  const taskSidebarExtensions: ConversationSidebarExtension[] = [
    taskOverviewExtension,
    taskFilesExtension,
    taskBrowserExt.extension,
    ...(taskToolsExt.extension ? [taskToolsExt.extension] : []),
  ];

  return (
    <div className="pp-view-shell">
      <DeskHeader
        mainHeadRef={mainHeadRef}
        compact={compactHeaderActions}
        leading={headerLeading ?? (onBack ? (
          <div className="pp-xray-header-leading-group">
            <Tooltip content="返回任务列表 (Esc)" placement="down" delay="slow" renderAnchor={(props) => (
              <Button {...props} variant="glass" onClick={onBack}>
                ← 任务
              </Button>
            )} />
            {queueContext && queueContext.total > 1 && (
              <div className="pp-queue-stepper" aria-label="待处理队列切换">
                <button
                  type="button"
                  className="pp-queue-stepper-btn"
                  disabled={!queueContext.onPrev}
                  title="上一条待处理任务"
                  aria-label="上一条待处理任务"
                  onClick={queueContext.onPrev}
                >
                  ↑
                </button>
                <span className="pp-queue-stepper-count pp-mono">
                  {queueContext.currentIndex + 1}/{queueContext.total}
                </span>
                <button
                  type="button"
                  className="pp-queue-stepper-btn"
                  disabled={!queueContext.onNext}
                  title="下一条待处理任务"
                  aria-label="下一条待处理任务"
                  onClick={queueContext.onNext}
                >
                  ↓
                </button>
              </div>
            )}
          </div>
        ) : undefined)}
        title={matter.task.title}
        badge={(() => {
          const sidebarStatus = resolveMatterSidebarStatus(matter, phaseMeta.label, interactionCtx);
          const statusPill = (
            <span className="pp-phase-pill" data-tone={sidebarStatus.statusTone}>
              {sidebarStatus.statusTone === "done" ? (
                <svg className="pp-phase-pill-check" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3.4 8.3 6.5 11.4 12.6 4.8" />
                </svg>
              ) : (
                <span className="pp-dot" data-state={sidebarStatus.statusTone === "muted" ? "offline" : sidebarStatus.statusTone} />
              )}
              <span>{sidebarStatus.statusLabel}</span>
            </span>
          );
          const isOverviewOpen = taskSidebar.open && taskSidebar.activeExtensionId === "overview";
          if (subtasks.length === 0 && !ledgerStats.headerChipLabel) return statusPill;
          return (
            <>
              {statusPill}
              {subtasks.length > 0 && (
                <Tooltip
                  content={isOverviewOpen ? "收起右侧概览与子任务" : "查看子任务（展开右侧概览）"}
                  placement="down"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-header-subtasks-btn"
                      data-active={isOverviewOpen || undefined}
                      data-running={hasRunningSubtask || undefined}
                      aria-expanded={isOverviewOpen}
                      onClick={handleToggleSubtasksOverview}
                    >
                      <span>{subtaskProgress.headerChipLabel}</span>
                      <span className="pp-header-subtasks-chev" data-open={isOverviewOpen || undefined} aria-hidden="true">›</span>
                    </button>
                  )}
                />
              )}
              {ledgerStats.headerChipLabel && (
                <Tooltip
                  content={isOverviewOpen ? "收起右侧任务概览" : "展开右侧任务概览"}
                  placement="down"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-header-subtasks-btn"
                      data-active={isOverviewOpen || undefined}
                      aria-expanded={isOverviewOpen}
                      onClick={() => {
                        if (isOverviewOpen && effectiveOverviewTab !== "subtasks") {
                          taskSidebar.setOpen(false);
                        } else {
                          handleOpenLedgerOverview();
                        }
                      }}
                    >
                      <span>{ledgerStats.headerChipLabel}</span>
                      <span className="pp-header-subtasks-chev" data-open={isOverviewOpen || undefined} aria-hidden="true">›</span>
                    </button>
                  )}
                />
              )}
            </>
          );
        })()}
        actions={(() => {
          const showResumeWaitingAction = interactionState === "waiting" && Boolean(onSetDisposition);
          const showMarkCompleteAction = canMarkMatterComplete(interactionState) && Boolean(onSetDisposition);
          const currentHeaderProj = matter.task.projectId
            ? projects.find((p) => p.id === matter.task.projectId)
            : undefined;
          const selectableHeaderProjects = selectMoveTargetProjects(projects, matter.task.projectId ?? null);
          const showHeaderProjectBtn = Boolean(
            onChangeProject && (selectableHeaderProjects.length > 0 || currentHeaderProj || onCreateProject),
          );
          const openCrossReviewModal = () => {
            const available = runtimeProviders.filter((p) => p.available);
            const cross = available.find(
              (p) => p.id !== ownerProvider?.id && (!ownerProvider?.preset || p.preset !== ownerProvider.preset),
            ) ?? available.find((p) => p.id !== ownerProvider?.id) ?? available[0];
            setCrossReviewProviderId(cross?.id ?? "");
            setCrossReviewFocus("");
            setCrossReviewError("");
            setCrossReviewOpen(true);
          };
          const hasOverflowTaskActions = showHeaderProjectBtn
            || showResumeWaitingAction
            || showMarkCompleteAction
            || matterDocs.length > 0
            || runtimeProviders.some((p) => p.available);
          if (compactHeaderActions) {
            return (
              <>
                {hasOverflowTaskActions && (
                  <div className="pp-header-more" ref={headerMoreRef}>
                    <Tooltip content="更多任务操作" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        ref={headerMoreBtnRef}
                        type="button"
                        className="pp-topbar-icon-btn"
                        data-active={headerMoreOpen || undefined}
                        aria-label="更多任务操作"
                        aria-haspopup="menu"
                        aria-expanded={headerMoreOpen}
                        onClick={() => setHeaderMoreOpen((open) => !open)}
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                          <circle cx="8" cy="4.25" r="1.05" />
                          <circle cx="8" cy="8" r="1.05" />
                          <circle cx="8" cy="11.75" r="1.05" />
                        </svg>
                      </button>
                    )} />
                    {headerMoreOpen && (
                      <div className="pp-header-menu" role="menu" aria-label="任务操作">
                        {showHeaderProjectBtn && (
                          <button
                            type="button"
                            role="menuitem"
                            className="pp-header-menu-item"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              setHeaderProjectPickerOpen(true);
                            }}
                          >
                            <span className="pp-header-menu-copy">
                              <span className="pp-header-menu-title">
                                {currentHeaderProj ? `所属项目：${currentHeaderProj.name}` : "移入项目"}
                              </span>
                            </span>
                          </button>
                        )}
                        {showResumeWaitingAction && onSetDisposition && (
                          <button
                            type="button"
                            role="menuitem"
                            className="pp-header-menu-item"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              void onSetDisposition(matter.task.id, "needs_action");
                            }}
                          >
                            <span className="pp-header-menu-copy">
                              <span className="pp-header-menu-title">恢复任务</span>
                            </span>
                          </button>
                        )}
                        {showMarkCompleteAction && onSetDisposition && (
                          <button
                            type="button"
                            role="menuitem"
                            className="pp-header-menu-item"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              void onSetDisposition(matter.task.id, "closed");
                            }}
                          >
                            <span className="pp-header-menu-copy">
                              <span className="pp-header-menu-title">标记完成</span>
                            </span>
                          </button>
                        )}
                        {matterDocs.length > 0 && (
                          <button
                            type="button"
                            role="menuitem"
                            className="pp-header-menu-item"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              const target = matterDocs.find((d) => d.id === activeDocId) ?? matterDocs[0];
                              if (target) openMatterDoc(target);
                            }}
                          >
                            <span className="pp-header-menu-copy">
                              <span className="pp-header-menu-title">文档 ({matterDocs.length})</span>
                            </span>
                          </button>
                        )}
                        {runtimeProviders.some((p) => p.available) && (
                          <button
                            type="button"
                            role="menuitem"
                            className="pp-header-menu-item"
                            onClick={() => {
                              setHeaderMoreOpen(false);
                              openCrossReviewModal();
                            }}
                          >
                            <span className="pp-header-menu-copy">
                              <span className="pp-header-menu-title">双引擎评审</span>
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {headerExtraActions}
              </>
            );
          }
          return (
            <>
              {showHeaderProjectBtn && (
                <Tooltip
                  content={currentHeaderProj ? `所属项目：${currentHeaderProj.name}（点击切换）` : "将任务移入项目"}
                  placement="down"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      ref={headerProjectBtnRef}
                      type="button"
                      className="pp-header-project-btn"
                      data-assigned={Boolean(currentHeaderProj) || undefined}
                      data-open={headerProjectPickerOpen || undefined}
                      aria-haspopup="menu"
                      aria-expanded={headerProjectPickerOpen}
                      aria-label={currentHeaderProj ? `当前所属项目 ${currentHeaderProj.name}，切换项目` : "将任务移入项目"}
                      onClick={() => setHeaderProjectPickerOpen((v) => !v)}
                    >
                      {currentHeaderProj ? (
                        <>
                          <span
                            className="pp-project-dot-xs"
                            style={{ background: currentHeaderProj.color }}
                            aria-hidden="true"
                          />
                          <span className="pp-header-project-label">{currentHeaderProj.name}</span>
                          <svg
                            className="pp-header-project-caret"
                            width="10"
                            height="10"
                            viewBox="0 0 12 12"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="m3 4.5 3 3 3-3" />
                          </svg>
                        </>
                      ) : (
                        <>
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.45"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M2.2 4.4c0-.66.54-1.2 1.2-1.2h2.7l1.35 1.4h5.15c.66 0 1.2.54 1.2 1.2v5.8c0 .66-.54 1.2-1.2 1.2H3.4c-.66 0-1.2-.54-1.2-1.2V4.4Z" />
                            <path d="M6.3 8.7h3.8m0 0-1.35-1.35M10.1 8.7l-1.35 1.35" />
                          </svg>
                          <span className="pp-header-project-label">移入项目</span>
                        </>
                      )}
                    </button>
                  )}
                />
              )}
              {showResumeWaitingAction && onSetDisposition && (
                <Button variant="glass" onClick={() => { void onSetDisposition(matter.task.id, "needs_action"); }}>
                  恢复
                </Button>
              )}
              {showMarkCompleteAction && onSetDisposition && (
                <Button variant="glass" onClick={() => { void onSetDisposition(matter.task.id, "closed"); }}>
                  标记完成
                </Button>
              )}
              {matterDocs.length > 0 && (
                <Button
                  variant="glass"
                  onClick={() => {
                    const target = matterDocs.find((d) => d.id === activeDocId) ?? matterDocs[0];
                    if (target) openMatterDoc(target);
                  }}
                >
                  文档 ({matterDocs.length})
                </Button>
              )}
              {runtimeProviders.some((p) => p.available) && (
                <Tooltip content="一键派发另一家引擎进行只读交叉评审" placement="down" renderAnchor={(props) => (
                  <Button
                    {...props}
                    variant="glass"
                    size="small"
                    onClick={openCrossReviewModal}
                  >
                    双引擎评审
                  </Button>
                )} />
              )}
              {headerExtraActions}
            </>
          );
        })()}
        sidePane={{
          open: taskSidebar.open,
          width: taskPaneLayout.rightWidth,
          fullscreen: taskSidebar.fullscreen,
          resizing: taskSidebar.resizing,
          onSlotChange: taskSidebar.setHeaderSlotEl,
        }}
        pinnedActions={(
          <ConversationSidebarToggle
            open={taskSidebar.open}
            attentionDot={taskBrowserExt.hasAwaitingTakeover}
            ariaLabelOpen="展开右侧栏"
            ariaLabelClose="收起右侧栏"
            onToggle={() => taskSidebar.setOpen(!taskSidebar.open)}
          />
        )}
      />

      <div className="pp-xray-split-wrap">
        <section className="pp-xray-shell" aria-label={`任务详情：${matter.task.title}`}>
          <div
            ref={threadLayoutRef}
            className="pp-xray-thread-layout"
            data-rail-open={taskSidebar.open || undefined}
            style={{ "--pp-ws-sidebar-width": `${taskPaneLayout.rightWidth}px` } as CSSProperties}
          >
            {/* Main Column: Unified Conversational Task Thread + Composer */}
            {threadColumnNode}

            {/* Unified Right Conversation Sidebar (Extensions: 概览 / 文件 / 浏览器) */}
            <ConversationSidebarDrawer
              open={taskSidebar.open}
              fullscreen={taskSidebar.fullscreen}
              resizing={taskSidebar.resizing}
            >
              <ConversationSidebar
                open={taskSidebar.open}
                contextLabel={matter.task.title}
                extensions={taskSidebarExtensions}
                activeExtensionId={taskSidebar.activeExtensionId}
                onActiveExtensionChange={taskSidebar.setActiveExtensionId}
                headerSlot={taskSidebar.headerSlotEl}
                width={taskPaneLayout.rightWidth}
                minWidth={280}
                maxWidth={taskPaneLayout.maxRight}
                onWidthChange={(next) => taskSidebar.persistWidth(next, taskPaneLayout.maxRight)}
                onResizingChange={taskSidebar.setResizing}
                onResetWidth={() => taskSidebar.resetWidth(taskPaneLayout.maxRight)}
                fullscreen={taskSidebar.fullscreen}
                onToggleFullscreen={taskSidebar.toggleFullscreen}
              />
            </ConversationSidebarDrawer>
          </div>
        </section>
      </div>

      {previewModalNode}

      <Modal
        open={crossReviewOpen}
        onCancel={() => { if (!crossReviewBusy) setCrossReviewOpen(false); }}
        title="发起双引擎交叉评审（只读模式）"
        size="compact"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
            原执行引擎：<strong>{ownerProvider?.name ?? "默认引擎"}</strong>。选择评审引擎后，将以严格<strong>只读模式</strong>独立审查变更与交付物，并通过 <code>team_submit_review</code> 给出裁决。
          </p>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
            <span>评审执行引擎</span>
            <select
              value={crossReviewProviderId}
              onChange={(e) => setCrossReviewProviderId(e.target.value)}
              style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)" }}
            >
              {runtimeProviders.filter((p) => p.available).map((p) => {
                const isCross = Boolean(ownerProvider && p.id !== ownerProvider.id && p.preset !== ownerProvider.preset);
                return (
                  <option key={p.id} value={p.id}>
                    {p.name}{isCross ? "（推荐 · 异构双引擎）" : p.id === ownerProvider?.id ? "（同引擎独立只读）" : ""}
                  </option>
                );
              })}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
            <span>重点审查项（可选）</span>
            <textarea
              rows={3}
              placeholder="例如：重点检查边界条件、SQL 注入风险、跨平台兼容性与未覆盖单测…"
              value={crossReviewFocus}
              onChange={(e) => setCrossReviewFocus(e.target.value)}
              style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)", resize: "vertical" }}
            />
          </label>
          {crossReviewError && <p className="keyline-error-text" role="alert" style={{ margin: 0, fontSize: 12 }}>{crossReviewError}</p>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="text" disabled={crossReviewBusy} onClick={() => setCrossReviewOpen(false)}>取消</Button>
            <Button
              variant="filled"
              disabled={crossReviewBusy || !crossReviewProviderId}
              onClick={async () => {
                setCrossReviewBusy(true);
                setCrossReviewError("");
                try {
                  await invoke("agent_workspace_rpc", {
                    method: "matter_start_cross_review",
                    args: {
                      rootTaskId: matter.task.id,
                      reviewerProviderId: crossReviewProviderId,
                      ...(crossReviewFocus.trim() ? { focusNote: crossReviewFocus.trim() } : {}),
                    },
                  });
                  setCrossReviewOpen(false);
                  onRefresh(matter.task.id);
                } catch (err) {
                  setCrossReviewError(typeof err === "string" ? err : err instanceof Error ? err.message : "启动交叉评审失败。");
                } finally {
                  setCrossReviewBusy(false);
                }
              }}
            >
              {crossReviewBusy ? "正在派发评审…" : "开始只读交叉评审"}
            </Button>
          </div>
        </div>
      </Modal>

      {onChangeProject && (
        <TaskProjectPickerPopover
          open={headerProjectPickerOpen}
          anchorEl={headerProjectBtnRef.current ?? headerMoreBtnRef.current}
          align="end"
          ariaLabel={`选择「${matter.task.title}」所属项目`}
          sectionTitle="移动到项目"
          currentProjectId={matter.task.projectId ?? null}
          projects={projects}
          onSelectProject={(projectId) => {
            void onChangeProject(matter.task.id, projectId);
          }}
          onCreateProject={onCreateProject}
          onClose={closeHeaderProjectPicker}
        />
      )}
    </div>
  );
});
