import { TriggerHandoff } from "./TriggerHandoff";
import { LOBBY_INTENT_CHIPS, buildLobbyPromoteToTaskPrefill, resolveLobbyGreeting } from "./lobby-promote";
import { TriggerInsight } from "./TriggerInsight";
import { triggerBrief } from "../shared/trigger-brief";
import { TriggerRevision, triggerRequest } from "./TriggerRevision";
import type { TriggerPlan } from "../../packages/agent/trigger-revisions.ts";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { ProactiveHelp, ProactiveActions } from "./ProactiveHelp";
import { ScheduleRevision, scheduleRequest, type ScheduleProposal } from "./ScheduleRevision";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from "react";
import { Button, CapsuleSelect, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile, ApprovalRequest, Artifact, BackgroundTask, BrowserWorkspaceSnapshot, ExecutionSafetyMode,
  MatterDisposition, MatterDocument, MatterInstructionDeliveryMode, MatterLedgerDeliverable, MatterLedgerItem,
  MatterLedgerPatchInput, MatterRunSummary, MatterScopeDriftSuggestion, MatterSummary, MatterWaitingMeta, MatterXray,
  QuickAction, Run, RuntimeProviderRecord, StagedActionRecord, TaskProject, ToolRegistryRecord,
  WikiRevisionRecord, WorkspaceFileEntry, WorkspaceFileSearchResult,
} from "../../packages/agent/protocol.ts";
import {
  matchReviewForTimelineItem,
  mergeLearningReceipts,
  normalizeLearningReceipt,
  selectActiveParallelSubtasks,
  type LearningReceiptLike,
} from "../shared/matter-review-learning";
import {
  LearningReceiptStrip,
  QuietParallelSquadCard,
  ReviewVerdictActionBar,
} from "./MatterReviewAndLearningCards";
import "./styles/unified-workstation-v2.css";
import {
  canMarkMatterComplete,
  canShelveMatter,
  formatWaitingSummary,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "../shared/matter-disposition";
import { withLatestViewReceipt, deliveryJumpState, loadedDeliveryKey, missingTargetLabel, type MatterAttentionTarget } from "../shared/matter-attention";
import { dedupeTurnArtifacts } from "../shared/matter-artifacts";
import { reconcileValue } from "../shared/structural-share";
import { createImeCompositionGuard } from "../shared/ime-guard";
import {
  BUILTIN_SLASH_COMMANDS,
  SUGGESTED_SLASH_COMMANDS,
  applyPlaybookVariables,
  composeComposerPrompt,
  extractPlaybookVariables,
  parseLeadingSlashInput,
  type ComposerDocumentItem,
  type ComposerSkillItem,
} from "../../packages/agent/composer-commands.ts";
import { formatCompactTokens, formatRunElapsedDuration, resolveUsageBreakdown } from "../../packages/agent/execution-trace.ts";
import { computeMatterDagLayout, formatDurationMs } from "../shared/matter-dag-layout";
import {
  buildMatterThreadModel, isActiveMatterPhase, isBossInstructionItem, resolveMatterRootTurnAgentId,
  type MatterRunTraceSegment,
} from "../shared/matter-thread-order";
import {
  buildMatterAutonomousWorkModel,
  resolveExecutionPlanForTaskIds,
  type MatterAutonomousWorkModel,
} from "../shared/matter-autonomous-work";
import { AutonomousWorkStepRow } from "./AutonomousWorkGroupRow";
import { ThreadExecutionProgress } from "./ThreadExecutionProgress";
import {
  collectFoldedRunApprovals,
  groupMatterDocsByThreadEntry,
  hasSubsequentConversationAfter,
  resolveRootInterimBody,
  type MatterTimelinePresentation,
  type SystemNoticeIcon,
} from "../shared/matter-thread-presentation";
import { resolveAgentMatterRole, summarizeMatterSubtasks, type AgentMatterItem } from "../shared/agent-matters";
import { buildMatterGroupRoster } from "../shared/matter-group-members";
import { addAgentDraftQuote, addBrowserReference, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { composerDraftCache, matterDraftKey } from "./draft-cache";
import { MatterComposerRoutingStrip, MatterGroupMembersButton } from "./MatterGroupMembersButton";
import { ActiveAsyncCommandDock } from "./ActiveAsyncCommandDock";
import { ActiveAsyncSubagentDock } from "./ActiveAsyncSubagentDock";
import { ActiveWakeupWatchDock } from "./ActiveWakeupWatchDock";
import type { AsyncCommandInspectSnapshot } from "../shared/async-command-presentation";
import type { AsyncSubagentInspectSnapshot } from "../shared/async-subagent-presentation";
import type { WakeupWatchCheckNowResponse } from "../shared/wakeup-watch-presentation";
import { AgentArtifactList, AgentArtifactPreview, ToolImagePreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { shouldPreviewArtifactInSidebar } from "./artifact-preview-model";
import { agentInternalLink } from "./agent-links";
import type { ToolImageTarget } from "./agent-image";
import { UserMessageAttachments } from "./UserMessageAttachments";
import {
  IsolatedAgentComposer,
  useIsolatedAgentDraft,
  type AgentComposerSubmitOptions,
} from "./AgentComposer";
import {
  formatRunningSendPlaceholder,
  formatRunningSendSubmitTooltip,
  resolveComposerSubmitDeliveryMode,
} from "../shared/running-send-mode";
import { useRunningSendMode } from "../shared/use-running-send-mode";
import { applyPrefillFocusToComposer, mergePrefillIntoDraft } from "../shared/composer-prefill";
import { prependDraftQuotesToText } from "../shared/conversation-selection-quote";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import { UserMessageText } from "./UserMessageText";
import { AgentMarkdown } from "./AgentMarkdown";
import { MatterReplyInteractionProvider, type MatterNewTaskPrefill } from "./AgentSnippetCard";
import { buildMatterPartnerSummonDraft } from "./matter-partner-summon";
import { RuntimeRecoveryCard } from "./RuntimeRecoveryCard";
import { DocumentSidebar, formatRelativeDay, InlineDocAttachmentCard } from "./DocumentSidebar";
import {
  ConversationSidebar,
  ConversationSidebarDrawer,
  ConversationSidebarToggle,
  SidebarInlineBackButton,
  SidebarRefreshGlyph,
  useConversationSidebar,
  type ConversationSidebarExtension,
  type SidebarLauncherRecommendation,
} from "./ConversationSidebar";
import {
  activateSidebarTab,
  bindBrowserTabToSidebarTab,
  bindFilesStateToSidebarTab,
  bindSideChatChannelToSidebarTab,
  bindToolToSidebarTab,
  closeSidebarTab,
  createInitialSidebarTabGroup,
  getActiveSidebarExtensionId,
  getActiveSidebarTab,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
  reconcileSidebarTabs,
  type SidebarTabFilesState,
  type SidebarTabGroupState,
} from "./conversation-sidebar-tabs";
import { resolveActiveSidebarSharedSelection, shouldUseFilesSplitView } from "./conversation-files-model";
import { pruneFilePreviewStateByTabId } from "./file-preview-scroll-store";
import { buildPluginSidebarExtensions } from "./sidebar-plugin-extensions";
import { useTaskSideChatExtension } from "./TaskSideChatExtension";
import { useConversationFilesExtension, type SharedArtifactItem } from "./ConversationFilesExtension";
import { useConversationWikiExtension } from "./ConversationWikiExtension";
import {
  createAndOpenSidebarBrowserUrl,
  maybeCloseRecycledBrowserTab,
  useConversationBrowserExtension,
} from "./ConversationBrowserExtension";
import type { ProjectWikiRevealRequest } from "./ProjectWikiView";
import { CapabilityDock, useCapabilityWorkspace } from "./CapabilityWorkspace";
import { useConversationToolsExtension, type ConversationSidebarToolHandoff } from "./ConversationToolsExtension";
import { useToolConversationActions } from "./ToolConversationContext";
import { formatToolTaskReference, parseToolTaskReference } from "../shared/tool-task-reference";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import { MainWorkbenchSource, useWorkbenchContext, type WorkbenchSource } from "./workbench-context";
import { WorkspaceDiffPanel } from "./WorkspaceDiffPanel";
import {
  useWorkspacePluginContributions,
  WorkspaceBottomDrawer,
  WorkspacePluginBadges,
} from "./WorkspaceBottomDrawer";
import { StagedActionsPanel } from "./StagedActionsPanel";
import { MatterTriggerSource } from "./MatterTriggerSource";
import {
  InlineTurnWikiReceipts,
  MatterThreadReceiptRow,
} from "./MatterThreadReceiptRow";
import {
  interleaveThreadEntriesAndReceipts,
  partitionMatterWikiReceipts,
  summarizeMatterWikiSidebarBadge,
} from "../shared/matter-thread-receipts";
import type { WikiHistoryRpcResponse } from "./ProjectWikiHistoryDrawer";
import { copyableBrowserText, splitBrowserReferences } from "../shared/composer-syntax";
import { DeskHeader, useDeskContentWidth } from "./DeskHeader";
import {
  DeskHeaderActionBar,
  type DeskHeaderActionItem,
} from "./DeskHeaderActionBar";
import {
  buildPluginDeskHeaderActionDescriptors,
  resolveMatterHeaderLayout,
  resolveSidebarTransitionOnMatterSwitch,
} from "./desk-header-actions";
import { useConversationStreamScroll } from "./conversation-stream-scroll";
import { ConversationHistoryGap, ConversationHistoryTop, ConversationNavigator, type LoadEarlierConversation } from "./ConversationNavigator";
import { VirtualThread } from "./VirtualThread";
import { matterThreadRows, type MatterThreadRow } from "./matter-thread-rows";
import { PlannedSubtaskTraceGroup } from "../shared/PlannedSubtaskTraceGroup";
import { useMatterHistory } from "./use-matter-history";
import { mergeNavigationTurns } from "./matter-history";
import { prepareMatterTurns } from "./matter-turn-navigation";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { AgentLoading } from "./AgentLoading";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { ConversationShareSelectBar, SelectableMessageFrame } from "./ConversationShareSelectBar";
import { EngineSwitchDivider, TurnAvatarWithEngine, TurnRuntimeBadge, type TurnReanswerOptions } from "./TurnRuntimeBadge";
import { CrossEngineSubagentCard, isDelegatedCrossEngineTurn } from "./CrossEngineSubagentCard";
import { resolveTurnProvider } from "../shared/turn-details-presentation";
import { PauseCircleGlyph } from "../shared/MatterStatusGlyph";
import {
  MATTER_PHASE_META, MatterStatusGlyph, type CliLogEntry,
} from "./PaperclipViews";
import {
  extractMatterQueueDockState,
  resolveHasActiveMatterLeadTurn,
  type MatterQueuedFollowupItem,
} from "../shared/matter-queue-dock";
import { ComposerQueueTray } from "./ComposerQueueTray";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { ComposerRuntimePicker } from "./ComposerRuntimePicker";
import { ExecutionSafetyModePicker } from "./ExecutionSafetyModePicker";
import { resolveRuntimeInheritance, type RuntimeSelectionValue } from "../shared/runtime-inheritance";
import { TaskProjectPickerPopover } from "./TaskProjectPickerPopover";
import { TaskActionConfirmPopover } from "./TaskActionConfirmPopover";
import type { TaskConfirmActionKind } from "../shared/task-action-confirm";
import { selectMoveTargetProjects } from "./task-project-move-model";
import { selectMatterPendingApprovals, type ApprovalResolveExtra, type ApprovalResolveOutcome } from "../shared/approval-presentation";
import type { PartnerCompanionScene } from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import {
  MatterLedgerOverviewBoard,
} from "./MatterLedgerPanel";
import {
  summarizeLedgerPresentation,
  type MatterOverviewSectionId,
} from "../shared/matter-ledger-presentation";
import { useI18n, tr, getIntlLocale } from "../shared/i18n";

const DISMISSED_ASYNC_WIKI_STORAGE_KEY = "keyline.matter.dismissedAsyncWikiSeq.v1";

function readDismissedAsyncWikiSeqMap(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_ASYNC_WIKI_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        out[key] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeDismissedAsyncWikiSeqMap(map: Record<string, number>): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(DISMISSED_ASYNC_WIKI_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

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
      runtimeProviderId: summary.runtimeProviderId,
      runtimeModel: summary.runtimeModel,
      usage: summary.usage,
      cliLogCount: summary.cliLogCount,
      traceCount: summary.traceCount,
      ...(summary.traceDigest ? { traceDigest: summary.traceDigest } : {}),
      ...(summary.thinking?.length ? { thinking: summary.thinking } : {}),
      tools: summary.tools,
      ...(summary.mediaTools?.length ? { mediaTools: summary.mediaTools } : {}),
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
      runtimeProviderId: summary.runtimeProviderId,
      runtimeModel: summary.runtimeModel,
      cliLogCount: 0,
      ...(segment.traceCount !== undefined
        ? { traceCount: segment.traceCount }
        : summary.traceCount !== undefined
          ? { traceCount: summary.traceCount }
          : {}),
      ...(segment.thinking.length ? { thinking: segment.thinking } : {}),
      tools: segment.tools,
      ...(segment.mediaTools?.length ? { mediaTools: segment.mediaTools } : {}),
      ...(segment.window ? { segmentWindow: segment.window } : {}),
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
    runtimeProviderId: summary.runtimeProviderId,
    runtimeModel: summary.runtimeModel,
    usage: summary.usage,
    cliLogCount: summary.cliLogCount,
    traceCount: segment.traceCount !== undefined ? segment.traceCount : summary.traceCount,
    ...(segment.window?.isTail && summary.traceDigest ? { traceDigest: summary.traceDigest } : {}),
    ...(thinking?.length ? { thinking } : {}),
    tools: segment.tools,
    ...(segment.mediaTools?.length ? { mediaTools: segment.mediaTools } : {}),
    ...(segment.window ? { segmentWindow: segment.window } : {}),
    artifacts: [],
  };
  segCache.normal = built;
  return built;
}

const exactClockFormatters = new Map<string, Intl.DateTimeFormat>();

function getExactClockFormatter(intlLocale: string): Intl.DateTimeFormat {
  let formatter = exactClockFormatters.get(intlLocale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlLocale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    exactClockFormatters.set(intlLocale, formatter);
  }
  return formatter;
}

function formatThreadTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return tr("刚刚", "Just now");
  if (diff < 3_600_000) return tr("{n} 分钟前", "{n}m ago", { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return tr("{n} 小时前", "{n}h ago", { n: Math.floor(diff / 3_600_000) });
  return getExactClockFormatter(getIntlLocale()).format(ts);
}

function getSubtaskStatusMeta(
  status: BackgroundTask["status"],
): { label: string; tone: "done" | "busy" | "warn" | "error" | "muted" } {
  switch (status) {
    case "completed":
      return { label: tr("已完成", "Completed"), tone: "done" };
    case "running":
      return { label: tr("执行中", "Running"), tone: "busy" };
    case "failed":
      return { label: tr("受阻", "Blocked"), tone: "error" };
    case "interrupted":
      return { label: tr("已中断", "Interrupted"), tone: "warn" };
    case "stopped":
      return { label: tr("已停止", "Stopped"), tone: "muted" };
    case "queued":
    default:
      return { label: tr("排队中", "Queued"), tone: "muted" };
  }
}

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
  const { tr } = useI18n();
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
        <div className="pp-thread-system-detail" role="region" aria-label={tr("通知详情", "Notice details")} tabIndex={0}>
          {detailText}
        </div>
      )}
    </div>
  );
}

export interface MatterCompanionToolRequest extends ConversationSidebarToolHandoff {
  matterId: string;
  toggle?: boolean;
  nonce: number;
}

export const MatterXrayView = memo(function MatterXrayView({
  xray: liveXray,
  fallbackMatter,
  waitingForHistory = false,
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
  onRenameMatter,
  onShareMatter,
  onCreateProject,
  headerLeading,
  headerExtraActions,
  sidebarOpen,
  onSidebarOpenChange,
  sidebarExtensionId,
  onSidebarExtensionChange,
  sidebarTabGroup,
  onSidebarTabGroupChange,
  wikiRevealRequest,
  onConsumeWikiRevealRequest,
  onBootstrapProject,
  onCreateTaskFromWiki,
  onProjectsChanged,
  onBack,
  onOpenFullPage,
  onLoadEarlier: loadLiveEarlier,
  onRefresh,
  onResolveApproval,
  onInstructMatter,
  onPrioritizeFollowup,
  onCancelFollowup,
  onStopTurn,
  onCancelAsyncCommand,
  onFetchAsyncCommandStatus,
  onCancelAsyncSubagent,
  onFetchAsyncSubagentStatus,
  onCancelWakeupWatch,
  onCheckWakeupWatchNow,
  onTriggerWakeupWatchNow,
  onStopTask,
  onRetryTask,
  onDeleteTask,
  onLoadLogs,
  onOpenLink: onExternalOpenLink,
  onMarkViewed,
  onSetDisposition,
  onStartNewTopic,
  onRequestWait,
  onOpenNewTask,
  runtimeProviders = [],
  onRetryWithRuntime,
  queueContext,
  availableSkills = [],
  playbooks = [],
  focusedApprovalId,
  onConsumeFocusedApproval,
  initialDocumentId,
  initialArtifactId,
  onConsumeInitialDocument,
  ownerProvider,
  safetyOverrideMode,
  onSelectSafetyMode,
  onResetSafetyMode,
  runtimeOverride,
  onSelectRuntime,
  onResetRuntime,
  onOpenRuntimeSettings,
  browserSnapshot,
  onBrowserSnapshotChange,
  onOpenBrowserSettings,
  onOpenFullBrowser,
  onOpenCapabilitySettings,
  preferredBrowserTabId,
  browserRevealRequest,
  onConsumeBrowserReveal,
  sideChatRevealRequest,
  onConsumeSideChatReveal,
  browserOccluded = false,
  workstationOffline = false,
  matterRpc,
  tools = [],
  workspaceOrgId,
  controlledCompanionTool,
  onCompanionToolChange,
  companionToolRequest,
  onConsumeCompanionToolRequest,
  onMountedMatterChange,
  onOpenGlobalTools,
  onToolsChanged,
}: {
  xray?: MatterXray;
  fallbackMatter?: MatterSummary;
  waitingForHistory?: boolean;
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
  onRenameMatter?: (taskId: string, title: string) => Promise<void> | void;
  onShareMatter?: (
    matter: MatterSummary,
    options?: { selectedMessageIds?: string[]; onReselect?: () => void },
  ) => void;
  onCreateProject?: () => void;
  headerLeading?: ReactNode;
  headerExtraActions?: ReactNode;
  sidebarOpen?: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
  sidebarExtensionId?: string;
  onSidebarExtensionChange?: (extensionId: string) => void;
  sidebarTabGroup?: SidebarTabGroupState | null;
  onSidebarTabGroupChange?: (tabGroup: SidebarTabGroupState) => void;
  wikiRevealRequest?: ProjectWikiRevealRequest | null;
  onConsumeWikiRevealRequest?: () => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onCreateTaskFromWiki?: (opts: { projectId: string; initialText: string }) => void;
  onProjectsChanged?: () => void;
  onBack?: () => void;
  onOpenFullPage?: (rootTaskId: string) => void;
  onLoadEarlier?: LoadEarlierConversation;
  onRefresh: (rootTaskId: string) => void;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onInstructMatter: (
    rootTaskId: string,
    instruction: string,
    attachments?: AgentDraftAttachment[],
    deliveryMode?: MatterInstructionDeliveryMode,
    options?: {
      skipMentionFanout?: boolean;
      contextMode?: "continue" | "clean";
      autoReturn?: boolean;
      oneShotRuntime?: {
        runtimeProviderId: string;
        runtimeModel?: string | null;
        reasoningEffort?: RuntimeSelectionValue["reasoningEffort"];
      };
    },
  ) => Promise<void> | void;
  onPrioritizeFollowup?: (followupTaskId: string, rootTaskId: string) => Promise<void> | void;
  onCancelFollowup?: (followupTaskId: string, rootTaskId: string) => Promise<void> | void;
  onStopTurn?: (rootTaskId: string) => Promise<void> | void;
  onCancelAsyncCommand?: (jobId: string, rootTaskId: string) => Promise<void> | void;
  onFetchAsyncCommandStatus?: (jobId: string) => Promise<AsyncCommandInspectSnapshot | null>;
  onCancelAsyncSubagent?: (jobId: string, rootTaskId: string) => Promise<void> | void;
  onFetchAsyncSubagentStatus?: (jobId: string) => Promise<AsyncSubagentInspectSnapshot | null>;
  onCancelWakeupWatch?: (watchId: string, rootTaskId: string, triggerId?: string) => Promise<void> | void;
  onCheckWakeupWatchNow?: (watchId: string, rootTaskId: string, triggerId?: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWakeupWatchNow?: (watchId: string, rootTaskId: string) => Promise<void> | void;
  onStopTask: (taskId: string) => Promise<void> | void;
  onRetryTask: (taskId: string) => void;
  onDeleteTask?: (matter: MatterSummary) => void;
  onLoadLogs: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onMarkViewed?: (rootTaskId: string) => void;
  onSetDisposition?: (rootTaskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => Promise<void> | void;
  onStartNewTopic?: (rootTaskId: string) => Promise<void> | void;
  onRequestWait?: (matter: MatterSummary, preset?: { reason?: string }) => void;
  onOpenNewTask?: (prefill: MatterNewTaskPrefill) => void;
  runtimeProviders?: readonly RuntimeProviderRecord[];
  onRetryWithRuntime?: (rootTaskId: string, runtimeProviderId: string, opts?: TurnReanswerOptions) => Promise<void> | void;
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
  initialArtifactId?: string | null;
  onConsumeInitialDocument?: () => void;
  ownerProvider?: RuntimeProviderRecord | null;
  safetyOverrideMode?: ExecutionSafetyMode | null;
  onSelectSafetyMode?: (mode: ExecutionSafetyMode) => void;
  onResetSafetyMode?: () => void;
  runtimeOverride?: RuntimeSelectionValue | null;
  onSelectRuntime?: (next: RuntimeSelectionValue) => void;
  onResetRuntime?: () => void;
  onOpenRuntimeSettings?: () => void;
  browserSnapshot?: BrowserWorkspaceSnapshot | null;
  onBrowserSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  onOpenBrowserSettings?: () => void;
  onOpenFullBrowser?: (tabId?: string | null) => void;
  onOpenCapabilitySettings?: (page: "connections" | "plugins") => void;
  preferredBrowserTabId?: string | null;
  browserRevealRequest?: { tabId?: string; nonce: number } | null;
  onConsumeBrowserReveal?: () => void;
  sideChatRevealRequest?: { channelId: string; approvalId?: string; nonce: number } | null;
  onConsumeSideChatReveal?: () => void;
  browserOccluded?: boolean;
  workstationOffline?: boolean;
  matterRpc?: <T = unknown>(method: string, args?: Record<string, unknown>) => Promise<T>;
  tools?: readonly ToolRegistryRecord[];
  workspaceOrgId?: string;
  controlledCompanionTool?: ConversationSidebarToolHandoff | null;
  onCompanionToolChange?: (next: ConversationSidebarToolHandoff | null) => void;
  companionToolRequest?: MatterCompanionToolRequest | null;
  onConsumeCompanionToolRequest?: (nonce: number) => void;
  onMountedMatterChange?: (matterId: string | null) => void;
  onOpenGlobalTools?: (toolId: string) => void;
  onToolsChanged?: () => void;
}) {
  const { tr, locale, isEn } = useI18n();
  const callMatterRpc = useCallback(
    <T = unknown>(method: string, args: Record<string, unknown> = {}) => (
      matterRpc
        ? matterRpc<T>(method, args)
        : invoke<T>("agent_workspace_rpc", { method, args })
    ),
    [matterRpc],
  );
  const toolConversationActions = useToolConversationActions();
  const { xray, index: navigation, gap, jumpToTurn, loadNewer, loadOlder: onLoadEarlier } =
    useMatterHistory(liveXray, loadLiveEarlier, callMatterRpc);
  const matter = useMemo(() => withLatestViewReceipt(xray?.matter, fallbackMatter), [xray?.matter, fallbackMatter]);
  const matterId = matter?.task.id;
  const matterOrgId = matter?.task.orgId ?? workspaceOrgId;
  const matterScope = matterId ? "task:" + matterId : undefined;
  const scopedCompanionToolRequest = companionToolRequest && companionToolRequest.matterId === matterId
    && (!companionToolRequest.returnOrgId || companionToolRequest.returnOrgId === matterOrgId)
    && (!companionToolRequest.returnScope || companionToolRequest.returnScope === matterScope)
    ? companionToolRequest : null;
  const matterScopeRef = useRef(matterScope);
  matterScopeRef.current = matterScope;
  const sourceToolId = useMemo(() => parseToolTaskReference(matter?.task.text ?? ""), [matter?.task.text]);
  const sourceTool = tools.find((tool) => tool.enabled && tool.id === sourceToolId);
  const matterDraftPersistenceKey = matterId ? matterDraftKey(matterId) : null;
  const {
    store: instructionDraftStore,
    updateDraft: setInstructionDraft,
    hasContent: instructionHasContent,
  } = useIsolatedAgentDraft(undefined, undefined, matterDraftPersistenceKey);
  const [headerProjectPickerOpen, setHeaderProjectPickerOpen] = useState(false);
  const [squadProcessExpanded, setSquadProcessExpanded] = useState(false);
  const [liveLearningReceipts, setLiveLearningReceipts] = useState<LearningReceiptLike[]>([]);

  useEffect(() => {
    setLiveLearningReceipts([]);
    setSquadProcessExpanded(false);
    if (!matterId) return;
    let mounted = true;
    let unlisten: (() => void) | null = null;
    void listen<unknown>("learning-receipt", (event) => {
      if (!mounted) return;
      const rec = normalizeLearningReceipt(event.payload);
      if (!rec || rec.rootTaskId !== matterId) return;
      setLiveLearningReceipts((prev) => mergeLearningReceipts(prev, [rec]));
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [matterId]);

  const learningReceipts = useMemo<LearningReceiptLike[]>(() => {
    const persisted: LearningReceiptLike[] = [];
    for (const item of xray?.timeline ?? []) {
      const rec = normalizeLearningReceipt(item.metadata?.learningReceipt);
      if (rec) persisted.push(rec);
    }
    return mergeLearningReceipts(persisted, liveLearningReceipts);
  }, [xray?.timeline, liveLearningReceipts]);

  const allMatterReviews = useMemo(
    () => Object.values(xray?.reviewsByTask ?? {}).flat(),
    [xray?.reviewsByTask],
  );

  const latestFollowupCreatedAt = useMemo<number | null>(() => {
    let latest = 0;
    for (const item of xray?.timeline ?? []) {
      if (item.kind === "followup" || isBossInstructionItem(item)) {
        const ts = typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at;
        if (typeof ts === "number" && ts > latest) latest = ts;
      }
    }
    return latest > 0 ? latest : null;
  }, [xray?.timeline]);

  const handleReviewVerdictAction = useCallback(async (params: {
    taskId: string;
    reviewId: string;
    action: "revise" | "accept";
  }) => {
    await callMatterRpc("matter_review_action", params);
    onRefresh(params.taskId);
  }, [callMatterRpc, onRefresh]);
  const handleUndoLearningReceipt = useCallback(async (receipt: LearningReceiptLike) => {
    await callMatterRpc("memory_undo_learning_receipt", {
      scope: receipt.scope,
      key: receipt.key,
      ...(receipt.id ? { receiptId: receipt.id } : {}),
      ...(receipt.previousValue !== undefined ? { previousValue: receipt.previousValue } : {}),
      ...(receipt.rootTaskId ?? matterId ? { rootTaskId: receipt.rootTaskId ?? matterId } : {}),
    });
    setLiveLearningReceipts((prev) =>
      mergeLearningReceipts(prev, [{ ...receipt, undone: true }]),
    );
    if (matterId) onRefresh(matterId);
  }, [callMatterRpc, matterId, onRefresh]);
  const [headerProjectPickerAnchor, setHeaderProjectPickerAnchor] = useState<{
    el: HTMLElement | null;
    align: "start" | "end";
  }>({ el: null, align: "start" });
  const headerProjectBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeHeaderProjectPicker = useCallback(() => setHeaderProjectPickerOpen(false), []);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const headerMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [actionConfirm, setActionConfirm] = useState<{
    kind: TaskConfirmActionKind;
    anchorEl: HTMLElement;
  } | null>(null);
  const closeActionConfirm = useCallback(() => setActionConfirm(null), []);
  const openActionConfirm = useCallback((kind: TaskConfirmActionKind, anchorEl: HTMLElement | null) => {
    if (!anchorEl) return;
    setHeaderProjectPickerOpen(false);
    setHeaderMoreOpen(false);
    setActionConfirm((curr) => (
      curr && curr.kind === kind && curr.anchorEl === anchorEl ? null : { kind, anchorEl }
    ));
  }, []);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const titleCommitLockRef = useRef(false);
  const titleImeGuardRef = useRef(createImeCompositionGuard());
  const lastMarkedViewedKeyRef = useRef<string>("");
  const allMattersById = useMemo(
    () => new Map(allMatters.map((m) => [m.task.id, m])),
    [allMatters],
  );
  const currentMatterForViewHook = xray?.matter ?? fallbackMatter;
  const currentMatterIdForViewHook = currentMatterForViewHook?.task.id ?? "";
  const markKey = loadedDeliveryKey(xray?.matter, fallbackMatter);

  useEffect(() => {
    setHeaderMoreOpen(false);
    setEditingTitle(false);
  }, [currentMatterIdForViewHook]);

  useEffect(() => {
    if (!editingTitle) return;
    const raf = requestAnimationFrame(() => {
      const input = titleInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [editingTitle]);

  const startTitleEdit = useCallback(() => {
    if (!onRenameMatter || !currentMatterForViewHook) return;
    titleCommitLockRef.current = false;
    setTitleDraft(currentMatterForViewHook.task.title);
    setEditingTitle(true);
  }, [currentMatterForViewHook, onRenameMatter]);

  const cancelTitleEdit = useCallback(() => {
    titleCommitLockRef.current = true;
    setEditingTitle(false);
  }, []);

  const commitTitleEdit = useCallback(async (rawValue: string) => {
    if (titleCommitLockRef.current) return;
    titleCommitLockRef.current = true;
    const trimmed = rawValue.trim();
    const targetMatter = currentMatterForViewHook;
    setEditingTitle(false);
    if (!onRenameMatter || !targetMatter || !trimmed || trimmed === targetMatter.task.title) return;
    setSavingTitle(true);
    try {
      await Promise.resolve(onRenameMatter(targetMatter.task.id, trimmed));
    } finally {
      setSavingTitle(false);
    }
  }, [currentMatterForViewHook, onRenameMatter]);

  const [windowFocused, setWindowFocused] = useState<boolean>(
    () => (typeof document !== "undefined" ? !document.hidden && document.hasFocus() : true),
  );
  useEffect(() => {
    const syncFocus = () => {
      setWindowFocused(!document.hidden && document.hasFocus());
    };
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, []);

  const [instructing, setInstructing] = useState(false);
  const [skipMentionRouting, setSkipMentionRouting] = useState(false);
  const scheduleActions = useContext(ProactiveActions);
  const [scheduleReview,setScheduleReview]=useState<{
    taskId:string; orgId:string; text:string; draft:AgentDraft;
    plan:ScheduleProposal & {id:string;title:string};
  }>();
  const [fullTriggerInput,setFullTriggerInput]=useState(false);
  const [triggerReview,setTriggerReview]=useState<{
    taskId:string; request?:{plan:TriggerPlan;draft:AgentDraft;text:string};
  }>();
  const [reviewBusy,setReviewBusy]=useState(false);
  const [reviewError,setReviewError]=useState("");
  useEffect(()=>{setScheduleReview(undefined);setTriggerReview(undefined);setFullTriggerInput(false);setReviewError("");},[matterId]);
  const [defaultRunningSendMode] = useRunningSendMode();
  const [busyFollowupId, setBusyFollowupId] = useState<string | null>(null);
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);
  const [stoppingTurnMatterId, setStoppingTurnMatterId] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [previewArtifact, setPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [previewToolImage, setPreviewToolImage] = useState<ToolImageTarget | null>(null);
  const [composerPreviewOpen, setComposerPreviewOpen] = useState(false);
  const [docSidebarOpen, setDocSidebarOpen] = useState(false);
  const [activeDocState, setActiveDocState] = useState<{ matterId?: string; docId: string | null; openSeq: number }>({
    docId: null,
    openSeq: 0,
  });
  const [activeArtifactState, setActiveArtifactState] = useState<{ matterId?: string; artifact: AgentArtifactFile | null; openSeq: number }>({
    artifact: null,
    openSeq: 0,
  });
  const activeDocId = activeDocState.matterId === matterId ? activeDocState.docId : null;
  const matterDocOpenSeq = activeDocState.matterId === matterId ? activeDocState.openSeq : 0;
  const activeSidebarArtifact = activeArtifactState.matterId === matterId ? activeArtifactState.artifact : null;
  const matterArtifactOpenSeq = activeArtifactState.matterId === matterId ? activeArtifactState.openSeq : 0;
  const matterIdRef = useRef(matterId);
  matterIdRef.current = matterId;
  const setActiveDocId = useCallback((docId: string | null) => {
    setActiveDocState((prev) => ({
      matterId: matterIdRef.current,
      docId,
      openSeq: prev.matterId === matterIdRef.current ? prev.openSeq : 0,
    }));
  }, []);
  const setMatterDocOpenSeq = useCallback((updater: number | ((n: number) => number)) => {
    setActiveDocState((prev) => {
      const base = prev.matterId === matterIdRef.current ? prev.openSeq : 0;
      const next = typeof updater === "function" ? updater(base) : updater;
      return {
        matterId: matterIdRef.current,
        docId: prev.matterId === matterIdRef.current ? prev.docId : null,
        openSeq: next,
      };
    });
  }, []);
  const setActiveSidebarArtifact = useCallback((artifact: AgentArtifactFile | null) => {
    setActiveArtifactState((prev) => ({
      matterId: matterIdRef.current,
      artifact,
      openSeq: prev.matterId === matterIdRef.current ? prev.openSeq : 0,
    }));
  }, []);
  const setMatterArtifactOpenSeq = useCallback((updater: number | ((n: number) => number)) => {
    setActiveArtifactState((prev) => {
      const base = prev.matterId === matterIdRef.current ? prev.openSeq : 0;
      const next = typeof updater === "function" ? updater(base) : updater;
      return {
        matterId: matterIdRef.current,
        artifact: prev.matterId === matterIdRef.current ? prev.artifact : null,
        openSeq: next,
      };
    });
  }, []);
  const [embeddedPreviewArtifact, setEmbeddedPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [expandedSubtaskId, setExpandedSubtaskId] = useState<string | null>(null);
  const [subtaskActionBusy, setSubtaskActionBusy] = useState<string | null>(null);
  const [subtaskError, setSubtaskError] = useState<string>("");
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const [newSubtaskAgentId, setNewSubtaskAgentId] = useState("");
  const [embeddedSubtasksOpen, setEmbeddedSubtasksOpen] = useState(false);
  const [taskSwitcherOpen, setTaskSwitcherOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const taskSwitcherRef = useRef<HTMLDivElement>(null);
  const [overviewFocus, setOverviewFocus] = useState<{ section: MatterOverviewSectionId; seq: number } | null>(null);
  const [workspaceRefreshSeq, setWorkspaceRefreshSeq] = useState(0);
  const [threadReceiptsData, setThreadReceiptsData] = useState<{
    matterId: string;
    projectId: string | null;
    revisions: WikiRevisionRecord[];
    executedActions: StagedActionRecord[];
  }>({ matterId: "", projectId: null, revisions: [], executedActions: [] });
  const [ledgerBusy, setLedgerBusy] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<{
    matterId: string;
    taskId: string;
    kind: "turn" | "subtask" | "prompt";
    lastCursor?: string;
    error?: "missing" | "failed";
  } | null>(null);
  const [highlightedTurnTaskId, setHighlightedTurnTaskId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const threadStreamElRef = useRef<HTMLDivElement | null>(null);
  const [selectedCompanionTool, setSelectedCompanionTool] = useState<{
    matterId: string;
    handoff: ConversationSidebarToolHandoff;
  } | null>(null);
  const toolControlled = !embedded && controlledCompanionTool !== undefined;
  const currentTool = toolControlled
    ? controlledCompanionTool
    : selectedCompanionTool?.matterId === matterId ? selectedCompanionTool?.handoff : null;
  const companionToolHandoff = useMemo(() => {
    if (!currentTool || !matterScope || (currentTool.returnOrgId && currentTool.returnOrgId !== matterOrgId)
      || (currentTool.returnScope && currentTool.returnScope !== matterScope)) return null;
    return { ...currentTool, returnScope: matterScope, returnOrgId: matterOrgId };
  }, [currentTool, matterScope, matterOrgId]);
  const [localSidebarTabGroup, setLocalSidebarTabGroup] = useState<{
    matterId?: string;
    group: SidebarTabGroupState;
  }>(() => ({
    matterId,
    group: createInitialSidebarTabGroup("blank"),
  }));
  const [sidebarLauncherFocusNonce, setSidebarLauncherFocusNonce] = useState(0);
  const resolvedTabGroup = useMemo<SidebarTabGroupState>(() => {
    if (sidebarTabGroup) return sidebarTabGroup;
    if (localSidebarTabGroup.matterId === matterId) return localSidebarTabGroup.group;
    return createInitialSidebarTabGroup("blank");
  }, [sidebarTabGroup, localSidebarTabGroup, matterId]);
  const resolvedTabGroupRef = useRef(resolvedTabGroup);
  resolvedTabGroupRef.current = resolvedTabGroup;
  const companionToolHandoffRef = useRef(companionToolHandoff);
  companionToolHandoffRef.current = companionToolHandoff;
  const toolsRef = useRef(tools);
  toolsRef.current = tools;

  const commitSidebarTabGroup = useCallback((updater: (prev: SidebarTabGroupState) => SidebarTabGroupState) => {
    const prev = resolvedTabGroupRef.current;
    const next = updater(prev);
    if (next === prev) return next;
    resolvedTabGroupRef.current = next;
    if (onSidebarTabGroupChange) onSidebarTabGroupChange(next);
    else setLocalSidebarTabGroup({ matterId, group: next });
    const nextExtId = getActiveSidebarExtensionId(next);
    if (nextExtId !== "blank") {
      onSidebarExtensionChange?.(nextExtId);
    }
    return next;
  }, [matterId, onSidebarTabGroupChange, onSidebarExtensionChange]);

  const handleTaskSidebarExtensionChange = useCallback((extId: string) => {
    const toolHandoff = extId === "tools" ? companionToolHandoffRef.current : null;
    const toolTitle = toolHandoff
      ? toolsRef.current.find((item) => item.id === toolHandoff.toolId || item.slug === toolHandoff.toolId)?.title
      : undefined;
    commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
      extensionId: extId,
      ...(toolHandoff ? { tool: toolHandoff, title: toolTitle } : {}),
    }));
  }, [commitSidebarTabGroup]);

  const taskSidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.taskRailWidth",
    defaultWidth: 360,
    minWidth: 280,
    defaultExtensionId: "blank",
    open: sidebarOpen,
    onOpenChange: onSidebarOpenChange,
    activeExtensionId: getActiveSidebarExtensionId(resolvedTabGroup),
    onActiveExtensionChange: handleTaskSidebarExtensionChange,
  });

  // Sync external parent requests (e.g., wiki deep link or promoted tool from ToolsWorkspaceView)
  // that set sidebarOpen + sidebarExtensionId without yet populating sidebarTabGroup.
  useEffect(() => {
    if (embedded || !sidebarOpen) return;
    const activeExt = getActiveSidebarExtensionId(resolvedTabGroupRef.current);
    if (sidebarExtensionId === "tools" && companionToolHandoff) {
      const hasMatchingToolTab = resolvedTabGroupRef.current.tabs.some(
        (t) => t.extensionId === "tools" && t.tool?.toolId === companionToolHandoff.toolId && t.tool?.nonce === companionToolHandoff.nonce,
      );
      if (!hasMatchingToolTab) {
        const title = toolsRef.current.find(
          (item) => item.id === companionToolHandoff.toolId || item.slug === companionToolHandoff.toolId,
        )?.title;
        commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
          extensionId: "tools",
          tool: companionToolHandoff,
          title,
        }));
      }
      return;
    }
    if (
      sidebarExtensionId
      && sidebarExtensionId !== "overview"
      && sidebarExtensionId !== "blank"
      && activeExt === "blank"
      && !sidebarTabGroup
    ) {
      commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, { extensionId: sidebarExtensionId }));
    }
  }, [embedded, sidebarOpen, sidebarExtensionId, sidebarTabGroup, companionToolHandoff, commitSidebarTabGroup]);
  const deskContentWidth = useDeskContentWidth();
  const [threadLayoutRef, threadLayoutWidth] = useContainerWidth<HTMLDivElement>();
  const [mainHeadRef, mainHeadWidth] = useContainerWidth<HTMLDivElement>();
  const threadLayoutElRef = useRef<HTMLDivElement | null>(null);
  const bindThreadLayoutRef = useCallback((el: HTMLDivElement | null) => {
    threadLayoutElRef.current = el;
    threadLayoutRef(el);
  }, [threadLayoutRef]);
  const [leftRailOffset, setLeftRailOffset] = useState(0);
  useLayoutEffect(() => {
    const el = threadLayoutElRef.current;
    const contentCol = el?.closest<HTMLElement>(".pp-content-column");
    if (!el || !contentCol) {
      setLeftRailOffset(0);
      return;
    }
    const nextOffset = Math.max(0, Math.round(el.getBoundingClientRect().left - contentCol.getBoundingClientRect().left));
    setLeftRailOffset((prev) => (prev === nextOffset ? prev : nextOffset));
  }, [deskContentWidth, threadLayoutWidth, taskSidebar.open]);

  const splitContainerWidth = !embedded && deskContentWidth > 0
    ? Math.max(0, deskContentWidth - leftRailOffset)
    : threadLayoutWidth;

  const taskPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: splitContainerWidth,
      centerMin: CONVERSATION_STREAM_MIN_WIDTH,
      right: {
        open: !embedded && taskSidebar.open && !taskSidebar.fullscreen,
        desired: taskSidebar.width,
        min: 280,
      },
    }),
    [splitContainerWidth, embedded, taskSidebar.open, taskSidebar.fullscreen, taskSidebar.width],
  );
  const isCompactThread = !embedded && splitContainerWidth > 0 && taskPaneLayout.centerWidth <= 420;

  const workingLedger = matter?.workingLedger;
  const ledgerStats = useMemo(() => summarizeLedgerPresentation(workingLedger), [workingLedger, locale]);
  const matterProjectId = matter?.task.projectId ?? null;
  const [dismissedAsyncWikiSeqByScope, setDismissedAsyncWikiSeqByScope] = useState<Record<string, number>>(
    () => readDismissedAsyncWikiSeqMap(),
  );
  const asyncWikiDismissScopeKey = matterId
    ? (matterProjectId ? `${matterProjectId}:${matterId}` : matterId)
    : "";
  const dismissedAsyncWikiSeq = asyncWikiDismissScopeKey
    ? (dismissedAsyncWikiSeqByScope[asyncWikiDismissScopeKey] ?? 0)
    : 0;
  const handleDismissAsyncWikiDock = useCallback((seq: number) => {
    if (!asyncWikiDismissScopeKey || seq <= 0) return;
    setDismissedAsyncWikiSeqByScope((prev) => {
      if ((prev[asyncWikiDismissScopeKey] ?? 0) >= seq) return prev;
      const next = { ...prev, [asyncWikiDismissScopeKey]: seq };
      writeDismissedAsyncWikiSeqMap(next);
      return next;
    });
  }, [asyncWikiDismissScopeKey]);
  const taskCapabilities = useCapabilityWorkspace(isTauri() && !!matter, {
    agentId:matter?.ownerAgentId, taskId:matter?.task.id,channelId:matter?.task.channelId,
  });
  const matterProject = useMemo(
    () => (matterProjectId ? projects.find((p) => p.id === matterProjectId) ?? null : null),
    [matterProjectId, projects],
  );
  const matterProjectRef = useRef(matterProject);
  matterProjectRef.current = matterProject;
  const [localWikiRevealRequest, setLocalWikiRevealRequest] = useState<ProjectWikiRevealRequest | null>(null);
  const effectiveWikiRevealRequest = useMemo<ProjectWikiRevealRequest | null>(() => {
    const extReq = wikiRevealRequest && matterProject && wikiRevealRequest.projectId === matterProject.id
      ? wikiRevealRequest
      : null;
    const localReq = localWikiRevealRequest && matterProject && localWikiRevealRequest.projectId === matterProject.id
      ? localWikiRevealRequest
      : null;
    if (extReq && localReq) return extReq.nonce >= localReq.nonce ? extReq : localReq;
    return extReq ?? localReq;
  }, [wikiRevealRequest, localWikiRevealRequest, matterProject]);
  const handleConsumeWikiRevealRequest = useCallback(() => {
    setLocalWikiRevealRequest(null);
    onConsumeWikiRevealRequest?.();
  }, [onConsumeWikiRevealRequest]);

  const prevMatterIdRef = useRef<string | undefined>(matterId);
  const prevMatterProjectIdRef = useRef<string | null>(matterProjectId);
  const mainSource = useContext(MainWorkbenchSource);
  const [sidebarSource, setSidebarSource] = useState<WorkbenchSource | null>(null);
  const pluginCapture = useRef<ToolContextCapture>(null);
  const instructionContext = useWorkbenchContext(
    embedded ? mainSource : taskSidebar.open ? sidebarSource : null, matterOrgId, matterScope,
  );
  const taskSidebarOpenRef = useRef(taskSidebar.open);
  taskSidebarOpenRef.current = taskSidebar.open;
  const taskSidebarExtRef = useRef(taskSidebar.activeExtensionId);
  taskSidebarExtRef.current = taskSidebar.activeExtensionId;
  const taskSidebarOpenExtensionRef = useRef(taskSidebar.openExtension);
  taskSidebarOpenExtensionRef.current = taskSidebar.openExtension;

  useEffect(() => {
    if (prevMatterIdRef.current === matterId) return;
    const prevMatterId = prevMatterIdRef.current;
    prevMatterIdRef.current = matterId;
    const prevProjectId = prevMatterProjectIdRef.current;
    prevMatterProjectIdRef.current = matterProjectId;
    setPreviewArtifact(null);
    setExpandedSubtaskId(null);
    setHistoryTarget(null);
    setEmbeddedSubtasksOpen(false);
    setTaskSwitcherOpen(false);
    setDocSidebarOpen(false);
    setActiveDocState((prev) => (prev.matterId === prevMatterId ? { docId: null, openSeq: 0 } : prev));
    setActiveArtifactState((prev) => (prev.matterId === prevMatterId ? { artifact: null, openSeq: 0 } : prev));
    setEmbeddedPreviewArtifact(null);
    setLocalWikiRevealRequest(null);
    setStoppingTaskId(null);
    setBusyFollowupId(null);
    setActionConfirm(null);
    setSkipMentionRouting(false);
    setHeaderMoreOpen(false);
    setHeaderProjectPickerOpen(false);
    const transition = resolveSidebarTransitionOnMatterSwitch({
      prevProjectId,
      nextProjectId: matterProjectId,
      sidebarOpen: taskSidebarOpenRef.current,
      activeExtensionId: taskSidebarExtRef.current,
      explicitOpenExtension: browserRevealRequest
        ? "browser"
        : initialDocumentId || initialArtifactId
          ? "files"
          : effectiveWikiRevealRequest
            ? "wiki"
            : scopedCompanionToolRequest
              ? "tools"
              : null,
    });
    taskSidebar.setFullscreen(transition.nextFullscreen);
    setSelectedCompanionTool((current) => current?.matterId === matterId ? current : null);
  }, [matterId, matterProjectId, browserRevealRequest, initialDocumentId, initialArtifactId, effectiveWikiRevealRequest, scopedCompanionToolRequest, taskSidebar.setFullscreen]);

  useEffect(() => {
    prevMatterProjectIdRef.current = matterProjectId;
    if (!embedded && !matterProject && taskSidebar.activeExtensionId === "wiki") {
      taskSidebar.setActiveExtensionId("overview");
    }
  }, [embedded, matterProject, matterProjectId, taskSidebar.activeExtensionId, taskSidebar.setActiveExtensionId]);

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

  useEffect(() => {
    if (embedded || !onBack) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || previewArtifact || previewToolImage || composerPreviewOpen || taskSidebar.fullscreen || headerProjectPickerOpen || headerMoreOpen || actionConfirm) return;
      if (document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embedded, onBack, previewArtifact, previewToolImage, composerPreviewOpen, taskSidebar.fullscreen, headerProjectPickerOpen, headerMoreOpen, actionConfirm]);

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
  const turnInputAttachmentsByTaskId = useMemo(() => {
    const map = new Map<string, Artifact[]>();
    const resolveList = (ids?: readonly string[]): Artifact[] => {
      if (!ids?.length) return [];
      const seen = new Set<string>();
      const out: Artifact[] = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        const art = inputArtifactsById.get(id) ?? artifactsById.get(id);
        if (art) {
          seen.add(id);
          out.push(art);
        }
      }
      return out;
    };
    if (matter?.task.id) {
      const rootAtts = resolveList(matter.task.attachmentIds);
      if (rootAtts.length > 0) map.set(matter.task.id, rootAtts);
    }
    for (const sub of subtasks) {
      if (sub.attachmentIds?.length) {
        const list = resolveList(sub.attachmentIds);
        if (list.length > 0) map.set(sub.id, list);
      }
    }
    for (const ev of timeline) {
      if (!isBossInstructionItem(ev) || !ev.artifactIds?.length) continue;
      const followupTaskId = typeof ev.metadata?.followupTaskId === "string" ? ev.metadata.followupTaskId : undefined;
      if (!followupTaskId) continue;
      const resolved = resolveList(ev.artifactIds);
      if (resolved.length === 0) continue;
      const existing = map.get(followupTaskId) ?? [];
      const merged = [...existing];
      for (const art of resolved) {
        if (!merged.some((item) => item.id === art.id)) merged.push(art);
      }
      map.set(followupTaskId, merged);
    }
    return map;
  }, [artifactsById, inputArtifactsById, matter?.task.attachmentIds, matter?.task.id, subtasks, timeline]);
  const runsByTask = xray?.runsByTask ?? {};
  const rootTurnAgentId = matter ? resolveMatterRootTurnAgentId(matter, runsByTask[matter.task.id]) : undefined;
  const rootTurnAgent = rootTurnAgentId ? agentsById.get(rootTurnAgentId) : undefined;
  const matterSharedArtifacts = useMemo<SharedArtifactItem[]>(() => {
    const metaById = new Map<string, { origin: "user" | "agent"; senderName?: string; timestamp?: number }>();
    for (const artId of matter?.task.attachmentIds ?? []) {
      if (!metaById.has(artId)) {
        metaById.set(artId, {
          origin: "user",
          senderName: tr("我", "Me"),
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
            senderName: isBoss ? tr("我", "Me") : (fromAgent?.name ?? rootTurnAgent?.name),
            timestamp: ev.at,
          });
        }
      }
    }
    for (const sub of subtasks) {
      const subAgent = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : rootTurnAgent;
      for (const art of sub.result?.artifacts ?? []) {
        if (!metaById.has(art.id)) {
          metaById.set(art.id, {
            origin: "agent",
            senderName: subAgent?.name ?? rootTurnAgent?.name,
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
        metaById.set(art.id, { origin: "user", senderName: tr("我", "Me"), timestamp: art.createdAt });
      }
    }
    return [...mergedById.values()]
      .map((art): SharedArtifactItem => {
        const meta = metaById.get(art.id);
        return {
          artifact: art,
          origin: meta?.origin ?? "agent",
          senderName: meta?.senderName ?? rootTurnAgent?.name,
          timestamp: meta?.timestamp ?? art.createdAt ?? matter?.task.updatedAt,
        };
      })
      .sort((a, b) => (b.timestamp ?? b.artifact.createdAt) - (a.timestamp ?? a.artifact.createdAt));
  }, [artifacts, inputArtifacts, timeline, subtasks, agentsById, rootTurnAgent, matter?.task.attachmentIds, matter?.task.createdAt, matter?.task.updatedAt, tr]);
  const providersById = useMemo(
    () => new Map(runtimeProviders.map((p) => [p.id, p])),
    [runtimeProviders],
  );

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
      const fetchArt = matterRpc
        ? callMatterRpc<Artifact>("artifact_get", { id: internal.id })
        : invoke<Artifact>("agent_artifact_get", { id: internal.id });
      void fetchArt
        .then((file) => openArtifactPreviewRef.current(file))
        .catch(() => onExternalOpenLinkRef.current(url));
      return;
    }
    if (!embedded && internal?.kind === "wiki" && matterProjectRef.current && internal.projectId === matterProjectRef.current.id) {
      setLocalWikiRevealRequest({
        projectId: internal.projectId,
        relativePath: internal.relativePath,
        ...(internal.highlightDiff ? { highlightDiff: internal.highlightDiff } : {}),
        nonce: Date.now(),
      });
      taskSidebarOpenExtensionRef.current("wiki");
      return;
    }
    onExternalOpenLinkRef.current(url);
  }, [callMatterRpc, embedded, matterRpc]);

  const onOpenAgent = useCallback((agentId: string) => {
    onOpenLink(`keyline://agent/${encodeURIComponent(agentId)}`);
  }, [onOpenLink]);

  const requestedFile: MatterAttentionTarget | undefined = initialArtifactId
    ? { kind: "artifact", id: initialArtifactId }
    : initialDocumentId ? { kind: "document", id: initialDocumentId } : undefined;
  const jumpState = deliveryJumpState(requestedFile, xray, fallbackMatter);
  const missingJump = jumpState === "outdated" ? "outdated" : jumpState === "missing" ? requestedFile?.kind
    : focusedApprovalId && xray && !pendingDecisions.some(ap => ap.id === focusedApprovalId) ? "approval" : undefined;
  useEffect(() => {
    if (jumpState !== "missing" || embedded || taskSidebar.activeExtensionId !== "files") return;
    if (!artifacts.length && !xray?.documents?.length) taskSidebar.setOpen(false);
  }, [jumpState, embedded, taskSidebar.activeExtensionId, taskSidebar.setOpen, artifacts.length, xray?.documents?.length]);

  useEffect(() => {
    if (!initialArtifactId || jumpState !== "ready") return;
    const artifact = artifactsById.get(initialArtifactId);
    if (!artifact) return;
    openArtifactPreview(artifact);
    onConsumeInitialDocument?.();
  }, [initialArtifactId, jumpState, artifactsById, openArtifactPreview, onConsumeInitialDocument]);

  useEffect(() => {
    if (!initialDocumentId || jumpState !== "ready") return;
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
  }, [embedded, initialDocumentId, jumpState, onConsumeInitialDocument, taskSidebar.openExtension]);

  const openTaskBrowserTab = useCallback((browserTabId?: string | null) => {
    commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
      extensionId: "browser",
      ...(browserTabId ? { browserTabId } : {}),
    }));
    taskSidebar.setOpen(true);
  }, [commitSidebarTabGroup, taskSidebar]);

  const handleBindTaskBrowserTab = useCallback((sidebarTabId: string, browserTabId: string, title?: string) => {
    commitSidebarTabGroup((prev) => bindBrowserTabToSidebarTab(prev, sidebarTabId, browserTabId, title));
  }, [commitSidebarTabGroup]);

  const handleBindTaskSideChatTab = useCallback((sidebarTabId: string, channelId: string | null, title?: string) => {
    commitSidebarTabGroup((prev) => bindSideChatChannelToSidebarTab(prev, sidebarTabId, channelId, title));
  }, [commitSidebarTabGroup]);

  const openTaskSideChatTab = useCallback((channelId?: string | null, title?: string) => {
    commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
      extensionId: "sidechat",
      ...(channelId ? { sideChatChannelId: channelId } : {}),
      ...(title ? { title } : {}),
    }));
    taskSidebar.setOpen(true);
  }, [commitSidebarTabGroup, taskSidebar]);

  const handleTaskSidebarNewTab = useCallback(() => {
    commitSidebarTabGroup((prev) => openNewBlankSidebarTab(prev));
    setSidebarLauncherFocusNonce((n) => n + 1);
  }, [commitSidebarTabGroup]);

  const handleTaskSidebarCloseTab = useCallback((tabId: string) => {
    const result = closeSidebarTab(resolvedTabGroupRef.current, tabId);
    commitSidebarTabGroup(() => result.next);
    if (result.closedTab?.extensionId === "files") {
      pruneFilePreviewStateByTabId(tabId);
    }
    maybeCloseRecycledBrowserTab(result.closedTab, result.next.tabs, browserSnapshot, onBrowserSnapshotChange);
    if (result.shouldCollapseSidebar) {
      taskSidebar.setOpen(false);
    }
  }, [commitSidebarTabGroup, browserSnapshot, onBrowserSnapshotChange, taskSidebar]);

  const openPluginPreviewUrl = useCallback((url: string, _title?: string) => {
    createAndOpenSidebarBrowserUrl({
      url,
      scopeArgs: matterId ? { taskId: matterId, rootTaskId: matterId } : undefined,
      onSnapshotChange: onBrowserSnapshotChange,
      onOpenBrowserTab: (createdId) => openTaskBrowserTab(createdId),
      onFallbackOpenLink: onOpenLink,
    });
  }, [matterId, onBrowserSnapshotChange, openTaskBrowserTab, onOpenLink]);

  useEffect(() => {
    if (embedded || !browserRevealRequest || !matterId) return;
    openTaskBrowserTab(browserRevealRequest.tabId ?? null);
    onConsumeBrowserReveal?.();
  }, [embedded, browserRevealRequest, matterId, openTaskBrowserTab, onConsumeBrowserReveal]);

  useEffect(() => {
    if (embedded || !effectiveWikiRevealRequest || !matterId) return;
    taskSidebar.openExtension("wiki");
  }, [embedded, effectiveWikiRevealRequest?.nonce, effectiveWikiRevealRequest, matterId, taskSidebar.openExtension]);

  const receiptsLoaded = Boolean(matterId && threadReceiptsData.matterId === matterId
    && threadReceiptsData.projectId === matterProjectId);

  const handleSelectCompanionTool = useCallback((
    toolId: string,
    handoff?: Omit<ConversationSidebarToolHandoff, "toolId">,
  ) => {
    if (!matterId) return;
    const next = { toolId, ...handoff, returnScope: matterScope, returnOrgId: matterOrgId };
    if (toolControlled) onCompanionToolChange?.(next);
    else setSelectedCompanionTool({ matterId, handoff: next });
  }, [matterId, matterScope, matterOrgId, toolControlled, onCompanionToolChange]);

  const handleReferenceToolView = useCallback((tool: ToolRegistryRecord, context: ToolViewContext) => {
    if (!matterScope || matterScopeRef.current !== matterScope) return;
    const reference = formatToolTaskReference({ toolId: tool.id, toolTitle: tool.title, context, isEnglish: isEn });
    const merged = mergePrefillIntoDraft(instructionDraftStore.getSnapshot().text, reference);
    if (!merged) return;
    if (merged.mode !== "already_present") {
      setInstructionDraft((draft) => ({ ...draft, text: merged.text, requestId: crypto.randomUUID() }));
    }
    taskSidebar.setFullscreen(false);
    requestAnimationFrame(() => {
      if (matterScopeRef.current === matterScope) {
        applyPrefillFocusToComposer(composerRef.current, Math.max(0, merged.text.lastIndexOf(reference) - 2));
      }
    });
  }, [matterScope, instructionDraftStore, setInstructionDraft, taskSidebar.setFullscreen, isEn]);

  const handleBindTaskToolTab = useCallback((
    tabId: string,
    tool: ConversationSidebarToolHandoff,
    title?: string,
  ) => {
    const scoped: ConversationSidebarToolHandoff = {
      ...tool,
      returnScope: matterScope,
      returnOrgId: matterOrgId,
    };
    if (toolControlled) onCompanionToolChange?.(scoped);
    else if (matterId) setSelectedCompanionTool({ matterId, handoff: scoped });
    commitSidebarTabGroup((prev) => bindToolToSidebarTab(prev, tabId, scoped, title));
  }, [matterId, matterScope, matterOrgId, toolControlled, onCompanionToolChange, commitSidebarTabGroup]);

  const taskToolsExt = useConversationToolsExtension({
    tools,
    taskPickerScope: embedded ? undefined : matterScope,
    selectedToolId: companionToolHandoff?.toolId ?? null,
    toolHandoff: companionToolHandoff,
    onSelectToolId: handleSelectCompanionTool,
    onBindTabTool: handleBindTaskToolTab,
    onOpenGlobalTools,
    onToolsChanged,
    onOpenLink,
    onReferenceToolView: handleReferenceToolView,
  });

  useEffect(() => {
    const request = scopedCompanionToolRequest;
    if (embedded || !request || !matterId) return;
    const requestedTool = tools.find(
      (tool) => tool.enabled && (tool.id === request.toolId || tool.slug === request.toolId),
    );
    if (!requestedTool) {
      onConsumeCompanionToolRequest?.(request.nonce);
      return;
    }
    const isSameTool = taskToolsExt.activeTool?.id === requestedTool.id;
    const revealTool = !initialDocumentId && !initialArtifactId && !browserRevealRequest && !effectiveWikiRevealRequest;
    taskToolsExt.dismissPicker();
    if (revealTool && request.toggle && taskSidebarOpenRef.current && taskSidebarExtRef.current === "tools" && isSameTool) {
      taskSidebar.setOpen(false);
    } else {
      const nextHandoff: ConversationSidebarToolHandoff = {
        toolId: requestedTool.id,
        initialInput: request.initialInput,
        nonce: request.nonce,
        returnScope: matterScope,
        returnOrgId: matterOrgId,
      };
      if (!isSameTool || request.initialInput) {
        handleSelectCompanionTool(requestedTool.id, { initialInput: request.initialInput, nonce: request.nonce });
      }
      if (revealTool) {
        commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
          extensionId: "tools",
          tool: nextHandoff,
          title: requestedTool.title,
        }));
        taskSidebar.setOpen(true);
      }
    }
    onConsumeCompanionToolRequest?.(request.nonce);
  }, [
    scopedCompanionToolRequest,
    initialDocumentId,
    initialArtifactId,
    browserRevealRequest,
    effectiveWikiRevealRequest,
    embedded,
    matterId,
    onConsumeCompanionToolRequest,
    handleSelectCompanionTool,
    taskSidebar.openExtension,
    taskSidebar.setOpen,
    taskToolsExt.activeTool?.id,
    taskToolsExt.dismissPicker,
    tools,
  ]);

  useEffect(() => {
    if (embedded || !matterId || !sourceTool || scopedCompanionToolRequest || companionToolHandoff) return;
    handleSelectCompanionTool(sourceTool.id);
    if (!initialDocumentId && !initialArtifactId && !browserRevealRequest && !effectiveWikiRevealRequest) {
      taskSidebar.openExtension("tools");
    }
  }, [
    embedded, matterId, sourceTool, scopedCompanionToolRequest, companionToolHandoff,
    handleSelectCompanionTool, initialDocumentId, initialArtifactId, browserRevealRequest, effectiveWikiRevealRequest, taskSidebar.openExtension,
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

  const matterDocsForSidebar = useMemo(() => xray?.documents ?? [], [xray?.documents]);
  const matterMentionDocs = useMemo<ComposerDocumentItem[]>(
    () => matterDocsForSidebar.map((doc) => ({
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
    })),
    [matterDocsForSidebar],
  );
  const taskFilesRefreshToken = matter
    ? `${matter.task.id}:${matter.task.updatedAt}:${matter.matterPhase}:${artifacts.length}:${matterDocsForSidebar.length}:${workspaceRefreshSeq}`
    : "";

  const handleBindTaskFilesTab = useCallback((
    tabId: string,
    filesState: SidebarTabFilesState,
    title: string | null,
  ) => {
    commitSidebarTabGroup((prev) => bindFilesStateToSidebarTab(prev, tabId, filesState, title));
  }, [commitSidebarTabGroup]);

  const handleQuoteSelectionToMainTask = useCallback((quote: {
    text: string;
    sourceLabel?: string;
    includeSourceInPrompt?: boolean;
  }) => {
    setInstructionDraft((prev) => addAgentDraftQuote(prev, quote));
    taskSidebar.setFullscreen(false);
    requestAnimationFrame(() => {
      applyPrefillFocusToComposer(composerRef.current, instructionDraftStore.getSnapshot().text.length);
    });
  }, [instructionDraftStore, setInstructionDraft, taskSidebar.setFullscreen]);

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
    onQuoteSelection: handleQuoteSelectionToMainTask,
    onBindTabFilesState: handleBindTaskFilesTab,
  });

  const taskBrowserExt = useConversationBrowserExtension({
    enabled: !embedded && Boolean(matterId),
    visible: taskSidebar.open && taskSidebar.activeExtensionId === "browser",
    sidebarOpen: taskSidebar.open,
    sidebarActiveExtensionId: taskSidebar.activeExtensionId,
    onPresent: () => openTaskBrowserTab(null),
    onBindSidebarBrowserTab: handleBindTaskBrowserTab,
    onOpenBrowserTab: (browserTabId) => openTaskBrowserTab(browserTabId),
    onRequestNewBrowserTab: (url) => {
      if (url) openPluginPreviewUrl(url);
      else handleTaskSidebarNewTab();
    },
    onRequestCloseSidebarTab: handleTaskSidebarCloseTab,
    scope: {
      kind: "matter",
      ...taskCapabilities.scope,
    },
    snapshot: browserSnapshot,
    onSnapshotChange: onBrowserSnapshotChange,
    preferredTabId: preferredBrowserTabId,
    occluded: browserOccluded || Boolean(previewArtifact) || Boolean(previewToolImage) || composerPreviewOpen,
    onOpenSettings: onOpenBrowserSettings,
    onOpenFullBrowser,
  });

  const handleReferenceFromSideChat = useCallback((text: string) => {
    const merged = mergePrefillIntoDraft(instructionDraftStore.getSnapshot().text, text);
    if (!merged) return;
    setInstructionDraft((prev) => ({
      ...prev,
      requestId: prev.requestId || crypto.randomUUID(),
      text: merged.text,
    }));
    taskSidebar.setFullscreen(false);
    requestAnimationFrame(() => applyPrefillFocusToComposer(composerRef.current, merged.text.length));
  }, [instructionDraftStore, setInstructionDraft, taskSidebar.setFullscreen]);

  const taskSideChatExt = useTaskSideChatExtension({
    enabled: !embedded && Boolean(matterId),
    matterId,
    matterTitle: matter?.task.title,
    matterOrgId,
    matterProjectId,
    matterProjectName: matterProject?.name,
    matterWorkspacePath: matter?.task.workspacePath ?? matterProject?.defaultCwd ?? null,
    ownerAgentId: matter?.ownerAgentId,
    agents,
    agentsById,
    runtimeProviders,
    projects,
    playbooks,
    availableSkills,
    mentionDocuments: matterMentionDocs,
    approvals,
    logsByRun,
    focusedApprovalId,
    onConsumeFocusedApproval,
    onLoadLogs,
    onOpenLink,
    onOpenBrowserTab: openTaskBrowserTab,
    onResolveApproval,
    onCancelAsyncCommand: onCancelAsyncCommand && matterId ? (jobId) => onCancelAsyncCommand(jobId, matterId) : undefined,
    onFetchAsyncCommandStatus,
    onCancelAsyncSubagent: onCancelAsyncSubagent && matterId ? (jobId) => onCancelAsyncSubagent(jobId, matterId) : undefined,
    onFetchAsyncSubagentStatus,
    onCancelWakeupWatch: onCancelWakeupWatch && matterId ? (watchId, triggerId) => onCancelWakeupWatch(watchId, matterId, triggerId) : undefined,
    onCheckWakeupWatchNow: onCheckWakeupWatchNow && matterId ? (watchId, triggerId) => onCheckWakeupWatchNow(watchId, matterId, triggerId) : undefined,
    onTriggerWakeupWatchNow: onTriggerWakeupWatchNow && matterId ? (watchId) => onTriggerWakeupWatchNow(watchId, matterId) : undefined,
    onBindSideChatTab: handleBindTaskSideChatTab,
    onReferenceToMainTask: handleReferenceFromSideChat,
    onQuoteSelectionToMainTask: handleQuoteSelectionToMainTask,
    onCreateNewTask: onOpenNewTask,
  });

  const handleQuoteSelectionToSideChat = useCallback((quotedText: string) => {
    if (!taskSidebar.open || taskSidebar.activeExtensionId !== "sidechat") {
      openTaskSideChatTab();
    }
    taskSideChatExt.quoteToActiveTab({
      text: quotedText,
      sourceLabel: tr("主任务", "Main Task"),
    });
  }, [taskSidebar.open, taskSidebar.activeExtensionId, openTaskSideChatTab, taskSideChatExt.quoteToActiveTab, tr]);

  useEffect(() => {
    if (embedded || !sideChatRevealRequest || !matterId) return;
    taskSideChatExt.refreshChannels();
    openTaskSideChatTab(sideChatRevealRequest.channelId);
    onConsumeSideChatReveal?.();
  }, [
    embedded,
    sideChatRevealRequest,
    matterId,
    taskSideChatExt.refreshChannels,
    openTaskSideChatTab,
    onConsumeSideChatReveal,
  ]);

  const handleOpenPluginSidebarPanel = useCallback((pluginSlug: string, panelId: string) => {
    taskSidebar.openExtension(`plugin:${pluginSlug}:${panelId}`);
  }, [taskSidebar]);

  const handleTogglePluginSidebarPanel = useCallback((pluginSlug: string, panelId: string) => {
    const extId = `plugin:${pluginSlug}:${panelId}`;
    if (taskSidebarOpenRef.current && taskSidebarExtRef.current === extId) {
      taskSidebar.setOpen(false);
      return;
    }
    taskSidebar.openExtension(extId);
  }, [taskSidebar]);

  const workspacePlugins = useWorkspacePluginContributions({
    enabled: !embedded,
    taskId: matterId ?? undefined,
    rootTaskId: matterId ?? undefined,
    projectId: matter?.task.projectId ?? undefined,
    channelId: matter?.task.channelId,
    refreshSeq: workspaceRefreshSeq
      + (((xray?.activeAsyncCommands ?? matter?.activeAsyncCommands)?.length ?? 0) > 0 ? 1000 : 0)
      + (((xray?.activeAsyncSubagents ?? matter?.activeAsyncSubagents)?.length ?? 0) > 0 ? 1000 : 0),
    onOpenSidebarPanel: handleOpenPluginSidebarPanel,
    onToggleSidebarPanel: handleTogglePluginSidebarPanel,
  });

  useEffect(() => {
    if (!taskSidebar.activeExtensionId.startsWith("plugin:")) return;
    if (!workspacePlugins.isSettled) return;
    const panelExists = workspacePlugins.sidebarPanels.some(
      (p) => `plugin:${p.pluginSlug}:${p.panelId}` === taskSidebar.activeExtensionId,
    );
    if (!panelExists) {
      taskSidebar.setActiveExtensionId("overview");
    }
  }, [
    taskSidebar.activeExtensionId,
    taskSidebar.setActiveExtensionId,
    workspacePlugins.isSettled,
    workspacePlugins.sidebarPanels,
  ]);

  const handleRefreshWorkspaceFromPlugin = useCallback(() => {
    setWorkspaceRefreshSeq((seq) => seq + 1);
    void workspacePlugins.reload();
  }, [workspacePlugins.reload]);

  const handleBindMatterWorkspace = useCallback(async (workspacePath: string | null) => {
    if (!matterId) throw new Error(tr("当前没有可绑定的事项。", "No active matter to bind."));
    const res = await callMatterRpc("matter_set_workspace_path", { taskId: matterId, workspacePath });
    setWorkspaceRefreshSeq((seq) => seq + 1);
    void workspacePlugins.reload();
    return res;
  }, [callMatterRpc, matterId, tr, workspacePlugins.reload]);

  const taskPluginSidebarExtensions = useMemo(
    () => buildPluginSidebarExtensions({
      panels: workspacePlugins.sidebarPanels,
      context: workspacePlugins.context,
      captureRef: pluginCapture,
      onOpenBrowserUrl: openPluginPreviewUrl,
      onCloseDrawer: () => taskSidebar.setOpen(false),
      onOpenPanel: workspacePlugins.openPanel,
      onBindMatterWorkspace: handleBindMatterWorkspace,
      onRefreshWorkspace: handleRefreshWorkspaceFromPlugin,
    }),
    [
      workspacePlugins.sidebarPanels,
      workspacePlugins.context,
      workspacePlugins.openPanel,
      openPluginPreviewUrl,
      taskSidebar.setOpen,
      handleBindMatterWorkspace,
      handleRefreshWorkspaceFromPlugin,
    ],
  );

  const availableTaskSidebarIdsKey = useMemo(() => {
    const ids = [
      ...(taskSideChatExt.extension ? ["sidechat"] : []),
      "overview",
      "files",
      ...(!embedded && matterProject ? ["wiki"] : []),
      "browser",
      ...(taskToolsExt.extension ? ["tools"] : []),
      ...taskPluginSidebarExtensions.map((ext) => ext.id),
    ];
    return ids.join("|");
  }, [embedded, matterProject, taskSideChatExt.extension, taskToolsExt.extension, taskPluginSidebarExtensions]);

  useEffect(() => {
    if (embedded) return;
    const availableIds = new Set(availableTaskSidebarIdsKey ? availableTaskSidebarIdsKey.split("|") : []);
    commitSidebarTabGroup((prev) => reconcileSidebarTabs(
      prev,
      availableIds,
      undefined,
      workspacePlugins.isSettled ? undefined : { keepPendingPrefixes: ["plugin:"] },
    ));
  }, [embedded, availableTaskSidebarIdsKey, workspacePlugins.isSettled, commitSidebarTabGroup]);

  const taskLauncherRecommendations = useMemo<SidebarLauncherRecommendation[]>(() => {
    const recs: SidebarLauncherRecommendation[] = [];
    for (const sc of taskSideChatExt.channels.slice(0, 2)) {
      recs.push({
        id: `rec:sidechat:${sc.id}`,
        title: sc.title,
        subtitle: tr("侧边聊天", "Side Chat"),
        icon: "sidechat",
        onSelect: () => openTaskSideChatTab(sc.id, sc.title),
      });
    }
    for (const doc of matterDocsForSidebar.slice(0, 3)) {
      recs.push({
        id: `rec:doc:${doc.id}`,
        title: doc.title,
        subtitle: tr("文档", "Document"),
        icon: "doc",
        onSelect: () => {
          setActiveDocId(doc.id);
          setActiveSidebarArtifact(null);
          setMatterDocOpenSeq((n) => n + 1);
          taskSidebar.openExtension("files");
        },
      });
    }
    for (const item of matterSharedArtifacts.slice(0, 2)) {
      recs.push({
        id: `rec:art:${item.artifact.id}`,
        title: item.artifact.name,
        subtitle: tr("产物", "Artifact"),
        icon: "file",
        onSelect: () => {
          setActiveSidebarArtifact(item.artifact);
          setActiveDocId(null);
          setMatterArtifactOpenSeq((n) => n + 1);
          taskSidebar.openExtension("files");
        },
      });
    }
    if (taskBrowserExt.hasAwaitingTakeover) {
      recs.push({
        id: "rec:browser:takeover",
        title: tr("待处理的网页标签", "Browser tab needs attention"),
        subtitle: tr("内置浏览器", "Browser"),
        icon: "globe",
        tone: "warn",
        onSelect: () => openTaskBrowserTab(taskBrowserExt.firstAwaitingTabId),
      });
    }
    for (const tool of taskToolsExt.enabledTools.slice(0, 2)) {
      recs.push({
        id: `rec:tool:${tool.id}`,
        title: tool.title,
        subtitle: tr("小工具", "Tool"),
        icon: "tools",
        keywords: `${tool.slug} ${tool.description ?? ""}`,
        onSelect: () => {
          const nextHandoff: ConversationSidebarToolHandoff = {
            toolId: tool.id,
            returnScope: matterScope,
            returnOrgId: matterOrgId,
          };
          handleSelectCompanionTool(tool.id);
          commitSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
            extensionId: "tools",
            tool: nextHandoff,
            title: tool.title,
          }));
          taskSidebar.setOpen(true);
        },
      });
    }
    return recs;
  }, [
    taskSideChatExt.channels,
    agentsById,
    openTaskSideChatTab,
    matterDocsForSidebar,
    matterSharedArtifacts,
    taskBrowserExt.hasAwaitingTakeover,
    taskBrowserExt.firstAwaitingTabId,
    openTaskBrowserTab,
    taskToolsExt.enabledTools,
    taskSidebar,
    matterScope,
    matterOrgId,
    handleSelectCompanionTool,
    commitSidebarTabGroup,
    tr,
  ]);

  const rootRunSummary = matterId ? runsByTask[matterId] : undefined;

  const queueDock = useMemo(
    () => extractMatterQueueDockState({
      timeline,
      runsByTask: xray?.runsByTask,
      inputArtifactsById,
      artifactsById,
    }),
    [timeline, xray?.runsByTask, inputArtifactsById, artifactsById, locale],
  );
  const visibleTimeline = queueDock.visibleTimeline;
  const isGlobalLobby = matter?.task.matterRole === "global_lobby";
  const hasRootPromptContent = Boolean(
    matter?.task.text?.trim() || (matter?.task.attachmentIds?.length ?? 0) > 0,
  );
  const includeRootTurn = xray?.threadPage?.rootTurnIncluded !== false && (!isGlobalLobby || hasRootPromptContent);
  const historyCursor = xray?.threadPage?.nextCursor;

  const threadModel = useMemo(
    () => (matter
      ? buildMatterThreadModel({ matter, timeline: visibleTimeline, rootRunSummary, runsByTask, includeRoot: includeRootTurn })
      : null),
    [matter, visibleTimeline, rootRunSummary, runsByTask, includeRootTurn],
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
          timeline: visibleTimeline,
          subtasks,
          hasRenderedRootTurn,
        })
      : {
          approvalsByRunId: new Map<string, ApprovalRequest[]>(),
          foldedDecisionIds: new Set<string>(),
          sidebarApprovalsByRunId: new Map<string, ApprovalRequest[]>(),
        }),
    [matter, xray?.decisions, runsByTask, visibleTimeline, subtasks, hasRenderedRootTurn],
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

  const foldableSubtasks = useMemo(() => {
    const pendingTaskIds = new Set<string>();
    const pendingRunIds = new Set<string>();
    for (const ap of pendingDecisions) {
      if (ap.taskId) pendingTaskIds.add(ap.taskId);
      if (ap.runId) pendingRunIds.add(ap.runId);
    }
    for (const [runId, list] of foldedApprovals.approvalsByRunId) {
      if (list.some((a) => a.status === "pending")) pendingRunIds.add(runId);
    }
    return subtasks.filter((sub) => {
      if (sub.taskKind !== "subtask") return false;
      if (sub.status === "failed" || sub.status === "interrupted" || sub.status === "stopped") return false;
      if (pendingTaskIds.has(sub.id)) return false;
      const runId = sub.runId ?? runsByTask[sub.id]?.runId;
      if (runId && pendingRunIds.has(runId)) return false;
      return true;
    });
  }, [subtasks, pendingDecisions, foldedApprovals.approvalsByRunId, runsByTask]);
  const liveParallelSubtasks = useMemo(
    () => selectActiveParallelSubtasks(foldableSubtasks, matter?.task.id),
    [foldableSubtasks, matter?.task.id],
  );
  const liveParallelSubtaskIds = useMemo(
    () => new Set(liveParallelSubtasks.map((s) => s.id)),
    [liveParallelSubtasks],
  );
  const canFoldQuietParallelSquad = liveParallelSubtasks.length >= 2;

  useEffect(() => {
    if (!canFoldQuietParallelSquad) setSquadProcessExpanded(false);
  }, [canFoldQuietParallelSquad]);

  const presentationCtx = useMemo(() => ({
    rootTaskId: matter?.task.id ?? "",
    matterTitle: matter?.task.title,
    decisions: xray?.decisions,
    timeline: visibleTimeline,
    foldedDecisionIds: foldedApprovals.foldedDecisionIds,
    agentsById,
    providersById,
  }), [matter?.task.id, matter?.task.title, xray?.decisions, visibleTimeline, foldedApprovals.foldedDecisionIds, agentsById, providersById]);

  const matterTurns = useMemo(
    () => matter && threadModel
      ? prepareMatterTurns(matter.task, threadModel.entries, presentationCtx, inputArtifactsById, artifactsById, includeRootTurn)
      : null,
    [matter, threadModel, presentationCtx, inputArtifactsById, artifactsById, includeRootTurn],
  );

  const liveActiveAsyncCommands = xray?.activeAsyncCommands ?? matter?.activeAsyncCommands;
  const liveActiveAsyncSubagents = xray?.activeAsyncSubagents ?? matter?.activeAsyncSubagents;
  const liveActiveWakeupWatches = xray?.activeWakeupWatches ?? matter?.activeWakeupWatches;
  const [collapsedAutonomousChains, setCollapsedAutonomousChains] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setCollapsedAutonomousChains({});
  }, [matterId]);
  const collapsedAutonomousChainSet = useMemo(() => {
    const set = new Set<string>();
    for (const [key, isCollapsed] of Object.entries(collapsedAutonomousChains)) {
      if (isCollapsed) set.add(key);
    }
    return set;
  }, [collapsedAutonomousChains]);
  const toggleAutonomousChainCollapse = useCallback((tailTaskId: string) => {
    setCollapsedAutonomousChains((prev) => ({ ...prev, [tailTaskId]: !prev[tailTaskId] }));
  }, []);

  const autonomousWork = useMemo<MatterAutonomousWorkModel>(
    () => (matter && threadModel && matterTurns
      ? buildMatterAutonomousWorkModel({
          matter,
          entries: threadModel.entries,
          presentations: matterTurns.presentations,
          runsByTask,
          rootRunSummary,
          executionPlansByChain: xray?.executionPlansByChain,
          activeAsyncCommands: liveActiveAsyncCommands ?? [],
          activeAsyncSubagents: liveActiveAsyncSubagents ?? [],
          activeWakeupWatches: (liveActiveWakeupWatches ?? []).filter((w) => w.status === "active"),
        })
      : {
          groups: [],
          groupByAnchorEntryId: new Map(),
          roundByEntryId: new Map(),
          foldedTriggerEntryIds: new Set(),
          foldedEntryIds: new Set(),
          groupByTaskId: new Map(),
        }),
    [
      matter,
      threadModel,
      matterTurns,
      runsByTask,
      xray?.executionPlansByChain,
      rootRunSummary,
      liveActiveAsyncCommands,
      liveActiveAsyncSubagents,
      liveActiveWakeupWatches,
      locale,
    ],
  );

  const navigationTurns = useMemo(
    () => mergeNavigationTurns(navigation, matterTurns?.turns ?? [], queueDock.hiddenTimelineItemIds),
    [navigation, matterTurns, queueDock.hiddenTimelineItemIds],
  );

  const entryDocsById = useMemo(
    () => (threadModel && matter
      ? groupMatterDocsByThreadEntry({
          documents: matterDocsForSidebar,
          entries: threadModel.entries,
          rootTaskId: matter.task.id,
          rootRunId: rootRunSummary?.runId ?? matter.task.runId,
          runsByTask,
          presentationCtx,
        })
      : new Map<string, MatterDocument[]>()),
    [
      threadModel,
      matter,
      matterDocsForSidebar,
      rootRunSummary?.runId,
      runsByTask,
      presentationCtx,
    ],
  );

  useEffect(() => {
    if (!matterId) return;
    if (workstationOffline) {
      setThreadReceiptsData((prev) => reconcileValue(prev, {
        matterId, projectId: matterProjectId, revisions: [], executedActions: [],
      }));
      return;
    }
    let cancelled = false;
    const wikiPromise = matterProjectId
      ? callMatterRpc<WikiHistoryRpcResponse>("project_wiki_history", {
          projectId: matterProjectId, matterId, limit: 40,
        }).then((res) => (Array.isArray(res?.revisions) ? res.revisions : [])).catch(() => [] as WikiRevisionRecord[])
      : Promise.resolve([] as WikiRevisionRecord[]);
    const actionsPromise = callMatterRpc<StagedActionRecord[]>("staged_actions_list", {
      matterId, status: "executed", limit: 50,
    }).then((list) => (Array.isArray(list) ? list : [])).catch(() => [] as StagedActionRecord[]);

    void Promise.all([wikiPromise, actionsPromise]).then(([revisions, executedActions]) => {
      if (cancelled) return;
      setThreadReceiptsData((prev) => reconcileValue(prev, {
        matterId, projectId: matterProjectId, revisions, executedActions,
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [
    callMatterRpc,
    matterId,
    matterProjectId,
    matter?.task.updatedAt,
    matterProject?.wikiRevision,
    matterProject?.wikiCurating,
    workstationOffline,
    workspaceRefreshSeq,
  ]);

  const threadHistoryReady = !waitingForHistory && receiptsLoaded;
  const wikiPresentation = useMemo(() => {
    if (!receiptsLoaded || !matter || !threadModel) {
      return {
        inlineByEntryId: new Map(),
        asyncStatus: matterProjectId && matterProject?.wikiCurating
          ? {
              projectId: matterProjectId,
              curating: true,
              asyncGroupCount: 0,
              matterRevisionCount: 0,
              latestAsyncSeq: 0,
            }
          : null,
        streamReceipts: [],
        matterUpdateCount: 0,
        latestMatterSeq: 0,
        latestSeqByPath: new Map<string, number>(),
        matterSeqsByPath: new Map<string, number[]>(),
      };
    }
    const first = historyCursor && timeline.find((ev) => ev.kind === "followup" && ev.taskId === historyCursor);
    const since = first ? (typeof first.metadata?.createdAt === "number" ? first.metadata.createdAt : first.at) : 0;
    const inWindow = (at: number) => at >= since && (!gap || at < gap.since || at >= gap.until);
    return partitionMatterWikiReceipts({
      projectId: matterProjectId ?? undefined,
      revisions: threadReceiptsData.revisions,
      executedActions: threadReceiptsData.executedActions,
      entries: threadModel.entries,
      rootTaskId: matter.task.id,
      rootRunId: rootRunSummary?.runId ?? matter.task.runId,
      runsByTask,
      presentationCtx,
      wikiCurating: Boolean(matterProject?.wikiCurating),
      hasUnloadedHistory: Boolean(historyCursor || gap),
      gap: gap ? { since: gap.since, until: gap.until } : null,
      actionWindowPredicate: inWindow,
    });
  }, [
    receiptsLoaded,
    matter,
    threadModel,
    matterProjectId,
    matterProject?.wikiCurating,
    threadReceiptsData,
    rootRunSummary?.runId,
    runsByTask,
    presentationCtx,
    historyCursor,
    timeline,
    gap,
  ]);
  const wikiSidebarSummary = useMemo(
    () => (receiptsLoaded
      ? summarizeMatterWikiSidebarBadge({
          revisions: threadReceiptsData.revisions,
          presentation: wikiPresentation,
          dismissedAsyncSeq: dismissedAsyncWikiSeq,
        })
      : { matterUpdateCount: 0, latestAsyncSeq: 0, hasUnreadAsyncUpdate: false }),
    [receiptsLoaded, threadReceiptsData.revisions, wikiPresentation, dismissedAsyncWikiSeq],
  );
  useEffect(() => {
    if (embedded || !taskSidebar.open || taskSidebar.activeExtensionId !== "wiki") return;
    if (wikiSidebarSummary.latestAsyncSeq > dismissedAsyncWikiSeq) {
      handleDismissAsyncWikiDock(wikiSidebarSummary.latestAsyncSeq);
    }
  }, [
    embedded,
    taskSidebar.open,
    taskSidebar.activeExtensionId,
    wikiSidebarSummary.latestAsyncSeq,
    dismissedAsyncWikiSeq,
    handleDismissAsyncWikiDock,
  ]);
  const taskWikiExtension = useConversationWikiExtension({
    project: embedded ? null : matterProject,
    matterId,
    revealRequest: effectiveWikiRevealRequest,
    matterWikiUpdateCount: wikiSidebarSummary.matterUpdateCount,
    hasUnreadAsyncWikiUpdate: wikiSidebarSummary.hasUnreadAsyncUpdate,
    onConsumeRevealRequest: handleConsumeWikiRevealRequest,
    onOpenLink,
    onQuoteSelection: handleQuoteSelectionToMainTask,
    onBootstrapProject,
    onCreateTaskFromDoc: onCreateTaskFromWiki,
    onProjectsChanged,
  });
  const threadReceipts = wikiPresentation.streamReceipts;
  const handleWikiReceiptsChanged = useCallback(() => {
    setWorkspaceRefreshSeq((n) => n + 1);
    if (matterId) onRefresh(matterId);
  }, [matterId, onRefresh]);

  const interleavedThreadItems = useMemo(
    () => {
      const items = interleaveThreadEntriesAndReceipts(threadModel?.entries ?? [], threadReceipts);
      if (!gap || !liveXray) return items;
      // Use membership, not display timestamps. A queued reply can run long
      // after its prompt, and the first item in either page may be hidden.
      const liveIds = new Set(liveXray.timeline.map(item => item.id));
      const split = items.findIndex(item => item.kind === "receipt" ? item.receipt.at >= gap.until
        : item.entry.kind === "timeline" && liveIds.has(item.entry.item.id));
      const offset = split < 0 ? items.length : split;
      return [...items.slice(0, offset), { kind: "gap" as const }, ...items.slice(offset)];
    },
    [threadModel, threadReceipts, gap?.until, liveXray],
  );

  const threadRows = useMemo(
    () => {
      if (!matterTurns || !matterId) return [];
      const rows = matterThreadRows(
        interleavedThreadItems.filter((item) => item.kind !== "entry"
          || !threadModel?.foldedPlannedSubtaskEntryIds.has(item.entry.id)),
        matterTurns.presentations,
        matterId,
        includeRootTurn,
        autonomousWork,
        collapsedAutonomousChainSet,
      );
      for (const row of rows) {
        if (row.item.kind !== "entry") continue;
        const planned = threadModel?.plannedSubtasksByEntryId.get(row.item.entry.id);
        if (!planned) continue;
        row.foldedTaskIds = [...(row.foldedTaskIds ?? []), ...planned.children.flatMap(({ entry }) => entry.item.taskId ? [entry.item.taskId] : [])];
        row.absorbsKeys = [...(row.absorbsKeys ?? []), ...planned.children.filter(({ entry }) => entry.id !== row.key).map(({ entry }) => entry.id)];
        if (planned.fallback) {
          row.spaceBefore = false;
          row.estimate = 40;
        }
      }
      if (!canFoldQuietParallelSquad || squadProcessExpanded) return rows;
      return rows.filter((row) => {
        if (row.autonomousStep) return true;
        if (row.item.kind !== "entry" || row.item.entry.kind !== "timeline") return true;
        const entry = row.item.entry;
        const ev = entry.item;
        if (ev.kind !== "subtask_event" || threadModel?.plannedSubtasksByEntryId.has(entry.id)) return true;
        const presentation = matterTurns.presentations.get(entry.id);
        if (!presentation || presentation.kind !== "agent_message" || presentation.turnKind === "review") return true;
        const turnStatus = presentation.taskStatus;
        if (turnStatus === "failed" || turnStatus === "stopped" || turnStatus === "interrupted") return true;
        const linkedApprovals = entryApprovalsById.get(entry.id);
        if (linkedApprovals?.some((a) => a.status === "pending")) return true;
        return !(ev.taskId && liveParallelSubtaskIds.has(ev.taskId));
      });
    },
    [
      interleavedThreadItems,
      threadModel,
      matterTurns,
      matterId,
      includeRootTurn,
      autonomousWork,
      collapsedAutonomousChainSet,
      canFoldQuietParallelSquad,
      squadProcessExpanded,
      entryApprovalsById,
      liveParallelSubtaskIds,
    ],
  );

  // In-stream multi-select mode for conversation sharing
  const [shareSelectMode, setShareSelectMode] = useState(false);
  const [shareSelectedIds, setShareSelectedIds] = useState<string[]>([]);

  useEffect(() => {
    setShareSelectMode(false);
    setShareSelectedIds([]);
  }, [matterId]);

  useEffect(() => {
    if (!shareSelectMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setShareSelectMode(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shareSelectMode]);

  const resolveRowShareMessageId = useCallback((row: (typeof threadRows)[number]): {
    msgId: string;
    isUser: boolean;
    hideCheck?: boolean;
    groupPart?: "head" | "middle" | "tail";
  } | null => {
    if (!matterId || !matterTurns) return null;
    const threadItem = row.item;
    if (threadItem.kind === "initial") {
      return { msgId: `msg:root-user:${matterId}`, isUser: true };
    }
    if (threadItem.kind !== "entry") return null;
    const entry = threadItem.entry;
    if (autonomousWork.foldedTriggerEntryIds.has(entry.id)) return null;
    const autonomousPlacement = autonomousWork.roundByEntryId.get(entry.id);
    if (autonomousPlacement) {
      const { group, role } = autonomousPlacement;
      const isCollapsed = row.autonomousStep?.collapsed ?? collapsedAutonomousChainSet.has(group.tailTaskId);
      const isHeadRow = role === "head" || role === "single";
      const isTailRow = role === "tail" || role === "single";
      if (isCollapsed && !isTailRow) return null;
      // Treat an entire autonomous work chain as ONE selectable partner reply unit
      // anchored to its final deliverable message, showing a single checkmark next to the PartnerAvatar
      // and preserving unbroken vertical timeline rails across head/middle/tail rows.
      const deliverableRound = (() => {
        const tail = group.rounds[group.rounds.length - 1]!;
        if (tail.body.trim() || tail.artifactIds.length > 0) return tail;
        for (let i = group.rounds.length - 2; i >= 0; i -= 1) {
          const candidate = group.rounds[i]!;
          if (candidate.body.trim() || candidate.artifactIds.length > 0) return candidate;
        }
        return tail;
      })();
      let msgId: string | null = null;
      if (deliverableRound.entry.kind === "root_report") {
        msgId = `msg:root-reply:${matterId}`;
      } else if (
        deliverableRound.entry.kind === "timeline"
        && (deliverableRound.body.trim() || deliverableRound.artifactIds.length > 0)
      ) {
        msgId = `msg:${deliverableRound.entry.item.id}`;
      }
      if (!msgId) return null;
      const showPartnerHeader = (!isCollapsed && isHeadRow) || (isCollapsed && isTailRow);
      return {
        msgId,
        isUser: false,
        hideCheck: !showPartnerHeader,
        groupPart: isCollapsed || role === "single" ? undefined : role,
      };
    }
    if (entry.kind === "root_report") {
      return matter?.task.result?.text?.trim()
        ? { msgId: `msg:root-reply:${matterId}`, isUser: false }
        : null;
    }
    if (entry.kind !== "timeline") return null;
    const ev = entry.item;
    const pres = matterTurns.presentations.get(ev.id);
    if (!pres) return null;
    if (pres.kind === "user_bubble") {
      return { msgId: `msg:${ev.id}`, isUser: true };
    }
    if (pres.kind === "followup") {
      return (ev.body.trim() || (ev.artifactIds?.length ?? 0) > 0)
        ? { msgId: `msg:${ev.id}`, isUser: false }
        : null;
    }
    if (pres.kind === "agent_message") {
      return (ev.body.trim() || ev.title.trim())
        ? { msgId: `msg:${ev.id}`, isUser: false }
        : null;
    }
    return null;
  }, [matterId, matterTurns, autonomousWork, collapsedAutonomousChainSet, matter?.task.result?.text]);

  const { allShareMsgIds, latestShareMsgIds } = useMemo(() => {
    const items: Array<{ msgId: string; isUser: boolean }> = [];
    const seen = new Set<string>();
    for (const row of threadRows) {
      const info = resolveRowShareMessageId(row);
      if (info && !seen.has(info.msgId)) {
        seen.add(info.msgId);
        items.push(info);
      }
      if (row.item.kind !== "entry") continue;
      const group = threadModel?.plannedSubtasksByEntryId.get(row.item.entry.id);
      for (const child of group?.children ?? []) {
        const childId = `msg:${child.entry.item.id}`;
        if (seen.has(childId)) continue;
        seen.add(childId);
        items.push({ msgId: childId, isUser: false });
      }
    }
    const allIds = items.map((x) => x.msgId);
    let lastUserIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.isUser) {
        lastUserIdx = i;
        break;
      }
    }
    const latestIds = lastUserIdx >= 0
      ? items.slice(lastUserIdx).map((x) => x.msgId)
      : allIds.slice(-2);
    return { allShareMsgIds: allIds, latestShareMsgIds: latestIds };
  }, [threadRows, threadModel, resolveRowShareMessageId]);

  const shareSelectedIdSet = useMemo(() => new Set(shareSelectedIds), [shareSelectedIds]);
  const validShareSelectedCount = useMemo(
    () => allShareMsgIds.reduce((n, id) => n + (shareSelectedIdSet.has(id) ? 1 : 0), 0),
    [allShareMsgIds, shareSelectedIdSet],
  );

  const toggleShareMsgId = useCallback((msgId: string) => {
    setShareSelectedIds((prev) => (
      prev.includes(msgId) ? prev.filter((id) => id !== msgId) : [...prev, msgId]
    ));
  }, []);

  const enterShareSelectMode = useCallback(() => {
    const initial = allShareMsgIds.length <= 6
      ? allShareMsgIds
      : (latestShareMsgIds.length > 0 ? latestShareMsgIds : allShareMsgIds.slice(-2));
    setShareSelectedIds(initial);
    setShareSelectMode(true);
  }, [allShareMsgIds, latestShareMsgIds]);

  const confirmShareSelection = useCallback(() => {
    if (!matter || !onShareMatter) return;
    const ordered = allShareMsgIds.filter((id) => shareSelectedIdSet.has(id));
    if (ordered.length === 0) return;
    setShareSelectMode(false);
    onShareMatter(matter, {
      selectedMessageIds: ordered,
      onReselect: () => {
        setShareSelectedIds(ordered);
        setShareSelectMode(true);
      },
    });
  }, [matter, onShareMatter, allShareMsgIds, shareSelectedIdSet]);
  // A loaded row may be outside the mounted window. Mount it before the
  // history effect checks its DOM anchor or asks for another page.
  const focusKey = historyTarget && historyTarget.matterId === matterId && !historyTarget.error
    ? historyTarget.kind === "prompt"
      ? threadRows.find(row => row.key === historyTarget.taskId)?.key
      : historyTarget.kind === "turn"
        ? threadRows.find(row => row.taskId === historyTarget.taskId || row.foldedTaskIds?.includes(historyTarget.taskId))?.key
        : undefined
    : undefined;
  const threadEntryCount = threadModel?.entries.length ?? 0;
  const lastTimelineItem = visibleTimeline.length > 0 ? visibleTimeline[visibleTimeline.length - 1] : undefined;
  const activeRunScrollSignature = Object.values(runsByTask)
    .filter((r) => r.status === "running")
    .map((r) => `${r.runId}:${r.tools.length}:${r.cliLogCount}:${r.updatedAt}`)
    .join(",");
  const autonomousWorkScrollSignature = autonomousWork.groups
    .map((g) => `${g.id}:${g.phase}:${g.rounds.length}:${g.tailStreamingFinal ? 1 : 0}`)
    .join(",");
  const threadContentVersion = [
    xray ? "xray" : "fallback",
    threadEntryCount,
    threadReceipts.length,
    matter?.task.updatedAt ?? 0,
    matter?.bossSummary?.length ?? 0,
    matter?.task.result?.text?.length ?? 0,
    pendingDecisions.length,
    xray?.documents?.length ?? 0,
    lastTimelineItem?.id ?? "",
    lastTimelineItem?.body?.length ?? 0,
    activeRunScrollSignature,
    autonomousWorkScrollSignature,
  ].join(":");
  const threadScroll = useConversationStreamScroll({
    resetKey: `${matterId ?? ""}:${embedded ? (docSidebarOpen || embeddedPreviewArtifact ? "doc" : "thread") : "page"}`,
    contentVersion: threadContentVersion,
    initialContentReady: threadHistoryReady,
  });

  useEffect(() => {
    if (!onMarkViewed || !currentMatterIdForViewHook || !markKey || !windowFocused || !threadHistoryReady || threadScroll.showLatest
      || jumpState !== "none" || focusedApprovalId || pendingDecisions.length) return;
    if (lastMarkedViewedKeyRef.current === markKey) return;
    lastMarkedViewedKeyRef.current = markKey;
    onMarkViewed(currentMatterIdForViewHook);
  }, [onMarkViewed, currentMatterIdForViewHook, markKey, windowFocused, threadHistoryReady, threadScroll.showLatest, jumpState, focusedApprovalId, pendingDecisions.length]);

  const matterSlashCommands = useMemo(
    () => SUGGESTED_SLASH_COMMANDS.filter((cmd) => cmd.kind === "mode"),
    [locale],
  );

  const activeMentionAgents = useMemo(
    () => agents.filter((a) => !a.archived),
    [agents],
  );

  const handleSearchMatterWorkspaceFiles = useCallback(async (query: string): Promise<WorkspaceFileEntry[]> => {
    if (!matterId || workstationOffline) return [];
    try {
      const res = await callMatterRpc<WorkspaceFileSearchResult>("workspace_files_search", {
        scope: "matter", taskId: matterId, query, limit: 16,
      });
      return res?.entries ?? [];
    } catch {
      return [];
    }
  }, [callMatterRpc, matterId, workstationOffline]);

  const handleStopTask = useCallback(async (targetTaskId: string) => {
    if (stoppingTaskId) return;
    setStoppingTaskId(targetTaskId);
    try {
      await onStopTask(targetTaskId);
    } finally {
      setStoppingTaskId((curr) => (curr === targetTaskId ? null : curr));
    }
  }, [onStopTask, stoppingTaskId]);

  const handleStopTurn = useCallback(async () => {
    if (!matterId || stoppingTurnMatterId === matterId) return;
    setStoppingTurnMatterId(matterId);
    try {
      if (onStopTurn) {
        await onStopTurn(matterId);
      } else {
        await callMatterRpc("matter_stop_turn", { taskId: matterId });
        onRefresh(matterId);
      }
    } finally {
      setStoppingTurnMatterId((curr) => (curr === matterId ? null : curr));
    }
  }, [callMatterRpc, matterId, onRefresh, onStopTurn, stoppingTurnMatterId]);

  const handlePrioritizeFollowup = useCallback(async (followupTaskId: string) => {
    if (!onPrioritizeFollowup || !matterId || busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      await onPrioritizeFollowup(followupTaskId, matterId);
      requestAnimationFrame(() => threadScroll.scrollToBottom("smooth"));
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, matterId, onPrioritizeFollowup, threadScroll]);

  const handleCancelFollowup = useCallback(async (followupTaskId: string) => {
    if (!onCancelFollowup || !matterId || busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      await onCancelFollowup(followupTaskId, matterId);
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, matterId, onCancelFollowup]);

  const restoreUserMessage = useCallback((text: string) => {
    const { body, refs } = splitBrowserReferences(text);
    let restoredOffset = 0;
    setInstructionDraft((current) => {
      const nextText = [current.text.trimEnd(), body].filter(Boolean).join("\n");
      restoredOffset = nextText.length;
      return refs.reduce(addBrowserReference, { ...current, text: nextText, requestId: crypto.randomUUID() });
    });
    requestAnimationFrame(() => applyPrefillFocusToComposer(composerRef.current, restoredOffset));
  }, [setInstructionDraft]);

  const handleEditQueuedFollowup = useCallback(async (item: MatterQueuedFollowupItem) => {
    if (!onCancelFollowup || !matterId || busyFollowupId || !item.canRestoreToComposer) return;
    setBusyFollowupId(item.taskId);
    try {
      await onCancelFollowup(item.taskId, matterId);
      restoreUserMessage(item.text);
    } finally {
      setBusyFollowupId((curr) => (curr === item.taskId ? null : curr));
    }
  }, [busyFollowupId, matterId, onCancelFollowup, restoreUserMessage]);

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
    setOverviewFocus(null);
    setLedgerError(null);
  }, [matterId, matter?.disposition, matter?.matterPhase]);

  const handlePatchLedger = useCallback(async (patch: MatterLedgerPatchInput) => {
    if (!matterId || ledgerBusy) return;
    setLedgerBusy(true);
    setLedgerError(null);
    try {
      await callMatterRpc("matter_ledger_patch", { taskId: matterId, patch, threadPage: {} });
      onRefresh(matterId);
    } finally {
      setLedgerBusy(false);
    }
  }, [callMatterRpc, matterId, ledgerBusy, onRefresh]);

  const handleReconcileLedger = useCallback(async () => {
    if (!matterId || ledgerBusy) return;
    setLedgerBusy(true);
    setLedgerError(null);
    try {
      await callMatterRpc("matter_ledger_reconcile", { taskId: matterId });
      onRefresh(matterId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? tr("整理概览失败", "Failed to organize overview"));
      setLedgerError(msg || tr("整理概览失败", "Failed to organize overview"));
    } finally {
      setLedgerBusy(false);
    }
  }, [callMatterRpc, matterId, ledgerBusy, onRefresh, tr]);

  const setThreadStreamRef = useCallback((el: HTMLDivElement | null) => {
    threadStreamElRef.current = el;
    threadScroll.streamRef(el);
  }, [threadScroll.streamRef]);

  const revealHistoryTarget = (target: NonNullable<typeof historyTarget>) => {
    const targetTaskId = target.taskId;
    if (target.kind === "subtask") {
      return subtasks.some((task) => task.id === targetTaskId && !task.detailsDeferred);
    }
    const container = threadStreamElRef.current;
    if (!container) return false;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(targetTaskId)
      : targetTaskId.replace(/["\\]/g, "\\$&");
    if (target.kind === "prompt") {
      const prompt = container.querySelector<HTMLElement>(`[data-nav-turn="${escaped}"]`);
      if (!prompt) return false;
      threadScroll.unpin();
      container.scrollTop += prompt.getBoundingClientRect().top - container.getBoundingClientRect().top
        - Math.min(100, container.clientHeight * 0.22);
      return true;
    }
    const targetEl = container.querySelector<HTMLElement>(`[data-turn-task-id="${escaped}"]`);
    if (!targetEl) return false;
    threadScroll.unpin();
    targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedTurnTaskId(targetTaskId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnTaskId((curr) => (curr === targetTaskId ? null : curr));
      highlightTimerRef.current = null;
    }, 1_650);
    return true;
  };

  // Only explicit requests walk back through history. Wait for each page to
  // commit before inspecting the DOM or choosing the next cursor.
  const targetCursor = historyTarget?.kind === "prompt" || gap ? liveXray?.threadPage?.nextCursor : historyCursor;
  const loadTargetPage = (target: NonNullable<typeof historyTarget>, signal: AbortSignal) => {
    if (target.kind === "prompt") return jumpToTurn(target.taskId, signal);
    return gap ? loadLiveEarlier?.() : onLoadEarlier?.();
  };
  useEffect(() => {
    if (!historyTarget || historyTarget.matterId !== matterId || historyTarget.error) return;
    if (revealHistoryTarget(historyTarget)) {
      setHistoryTarget(null);
      return;
    }
    const controller = new AbortController();
    const page = targetCursor && targetCursor !== historyTarget.lastCursor
      ? loadTargetPage(historyTarget, controller.signal) : undefined;
    if (!page) {
      setHistoryTarget({ ...historyTarget, error: targetCursor ? "failed" : "missing" });
      return;
    }
    const finish = (error?: "failed") => {
      if (controller.signal.aborted) return;
      setHistoryTarget((current) => current === historyTarget
        ? { ...current, lastCursor: targetCursor, error } : current);
    };
    void page.then(() => finish(), () => finish("failed"));
    return () => controller.abort();
  }, [matterId, targetCursor, historyTarget, focusKey]);

  const lastPrefilledTextRef = useRef<string | undefined>(undefined);
  const lastAutoSummonTextRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    lastPrefilledTextRef.current = undefined;
    lastAutoSummonTextRef.current = undefined;
  }, [matterId]);

  const handlePrefillComposerPrompt = useCallback((promptText: string) => {
    const merged = mergePrefillIntoDraft(
      instructionDraftStore.getSnapshot().text,
      promptText,
      lastPrefilledTextRef.current,
    );
    if (!merged) return;
    lastPrefilledTextRef.current = merged.nextLastPrefilledText;
    if (merged.mode !== "already_present") {
      setInstructionDraft((prev) => ({
        ...prev,
        requestId: prev.requestId || crypto.randomUUID(),
        text: merged.text,
      }));
    }
    requestAnimationFrame(() => {
      applyPrefillFocusToComposer(composerRef.current, merged.cursorOffset);
    });
    return merged.mode;
  }, [instructionDraftStore, setInstructionDraft]);

  const handleSummonPartner = useCallback((
    partner: AgentProfile,
    prefill?: string,
    options?: { inferred?: boolean },
  ) => {
    let finalText = "";
    setInstructionDraft((prev) => {
      finalText = buildMatterPartnerSummonDraft(prev.text, partner, activeMentionAgents, prefill, {
        inferred: options?.inferred,
        lastAutoText: lastAutoSummonTextRef.current,
      });
      return {
        ...prev,
        text: finalText,
        requestId: crypto.randomUUID(),
      };
    });
    lastAutoSummonTextRef.current = finalText || undefined;
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      const end = finalText ? finalText.length : el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch { /* ignore unsupported selection range */ }
    });
  }, [activeMentionAgents, setInstructionDraft]);

  const handleContinueLedgerItem = useCallback((_item: MatterLedgerItem, promptText: string) => {
    handlePrefillComposerPrompt(promptText);
  }, [handlePrefillComposerPrompt]);

  const groupRoster = useMemo(
    () => (matter
      ? buildMatterGroupRoster({
          matter,
          subtasks,
          timeline,
          runsByTask,
          agents,
        })
      : { members: [], invitablePeers: [], activeMembers: [], activePeerMembers: [] }),
    [matter, subtasks, timeline, runsByTask, agents, locale],
  );

  const dagLayout = useMemo(
    () => computeMatterDagLayout(subtasks, xray?.edges ?? []),
    [subtasks, xray?.edges],
  );

  const matterUsageTotals = useMemo(() => {
    let totalTokens = 0;
    let cost = 0;
    for (const runSum of Object.values(runsByTask)) {
      if (!runSum.usage) continue;
      const preset = (runSum.runtimeProviderId ? providersById.get(runSum.runtimeProviderId)?.preset : undefined)
        ?? runSum.runtimeProviderId
        ?? ((runSum.runtimeKind as string | undefined) === "builtin_api" ? "keyline" : undefined);
      totalTokens += resolveUsageBreakdown(runSum.usage, preset).effectiveTotalTokens;
      cost += runSum.usage.costUsd ?? 0;
    }
    return { totalTokens, costUsd: cost };
  }, [runsByTask, providersById]);

  const headerLayout = useMemo(
    () => resolveMatterHeaderLayout({
      mainHeadWidth,
      sideOpen: taskSidebar.open && !taskSidebar.fullscreen,
      embedded,
      hasLeadingControl: Boolean(headerLeading || onBack),
      hasProjectCrumb: !isGlobalLobby && Boolean(matterProject),
      hasStatusPill: !isGlobalLobby,
      memberCount: isGlobalLobby ? 0 : groupRoster.members.length,
      hasLedgerChip: !isGlobalLobby && Boolean(ledgerStats.headerChipLabel),
      pluginBadgeCount: workspacePlugins.statusBadges.length,
      pluginActionCount: workspacePlugins.headerActions.length,
      hasShareButton: Boolean(onShareMatter),
      hasWikiButton: false,
    }),
    [
      mainHeadWidth,
      taskSidebar.open,
      taskSidebar.fullscreen,
      embedded,
      headerLeading,
      onBack,
      isGlobalLobby,
      matterProject,
      groupRoster.members.length,
      ledgerStats.headerChipLabel,
      workspacePlugins.statusBadges.length,
      workspacePlugins.headerActions.length,
      onShareMatter,
    ],
  );

  useEffect(() => {
    if (!headerLayout.compact) setHeaderMoreOpen(false);
  }, [headerLayout.compact]);

  const handleOpenNewTaskFromMatter = useCallback((prefill: MatterNewTaskPrefill) => {
    if (!onOpenNewTask) return;
    onOpenNewTask({
      ...prefill,
      ...(matter?.task.id ? { sourceMatterId: prefill.sourceMatterId ?? matter.task.id } : {}),
      ...(matter?.task.title ? { sourceMatterTitle: prefill.sourceMatterTitle ?? matter.task.title } : {}),
    });
  }, [matter?.task.id, matter?.task.title, onOpenNewTask]);

  const handleLobbyIntentChipClick = useCallback((prefillText: string) => {
    setInstructionDraft((prev) => ({
      ...prev,
      requestId: prev.requestId || crypto.randomUUID(),
      text: prefillText,
    }));
    taskSidebar.setFullscreen(false);
    requestAnimationFrame(() => applyPrefillFocusToComposer(composerRef.current, prefillText.length));
  }, [setInstructionDraft, taskSidebar.setFullscreen]);

  const handlePromoteLobbyExchangeToTask = useCallback((userText?: string, assistantText?: string) => {
    if (!onOpenNewTask) return;
    const prefill = buildLobbyPromoteToTaskPrefill({ userText, assistantText, isEn });
    handleOpenNewTaskFromMatter({
      title: prefill.title,
      text: prefill.text,
    });
  }, [handleOpenNewTaskFromMatter, isEn, onOpenNewTask]);

  const handlePromoteLatestLobbyToTask = useCallback(() => {
    if (!matter || !onOpenNewTask) return;
    let latestAssistant = "";
    let latestUser = "";
    for (let idx = timeline.length - 1; idx >= 0; idx -= 1) {
      const ev = timeline[idx];
      if (!latestAssistant && !latestUser && ev.kind === "followup" && !isBossInstructionItem(ev) && ev.body?.trim()) {
        latestAssistant = stripProactiveHints(ev.body);
        continue;
      }
      if (isBossInstructionItem(ev) && ev.body?.trim()) {
        latestUser = ev.body.trim();
        break;
      }
    }
    if (!latestUser && !latestAssistant && matter.task.result?.text?.trim()) {
      latestAssistant = stripProactiveHints(matter.task.result.text);
    }
    if (!latestUser && matter.task.text?.trim()) {
      latestUser = matter.task.text.trim();
    }
    handlePromoteLobbyExchangeToTask(latestUser, latestAssistant);
  }, [handlePromoteLobbyExchangeToTask, matter, onOpenNewTask, timeline]);

  const handleSplitDriftToNewTask = useCallback((drift: MatterScopeDriftSuggestion) => {
    const turnAtts = drift.sourceTaskId ? turnInputAttachmentsByTaskId.get(drift.sourceTaskId) : undefined;
    handleOpenNewTaskFromMatter({
      title: drift.suggestedTitle,
      text: drift.suggestedBrief,
      ...(drift.suggestedProjectId ? { projectId: drift.suggestedProjectId } : {}),
      ...(drift.suggestedAgentId ? { agentId: drift.suggestedAgentId } : {}),
      ...(turnAtts?.length ? { attachments: turnAtts } : {}),
      sourceDriftId: drift.id,
    });
  }, [handleOpenNewTaskFromMatter, turnInputAttachmentsByTaskId]);

  const handleSplitLedgerItemToNewTask = useCallback((item: MatterLedgerItem) => {
    const turnAtts = item.sourceTaskId ? turnInputAttachmentsByTaskId.get(item.sourceTaskId) : undefined;
    const parts = [item.title];
    if (item.summary?.trim()) parts.push(item.summary.trim());
    if (matter?.task.title) {
      parts.push(tr("（拆自原任务「{title}」）", "(Split from task \"{title}\")", { title: matter.task.title }));
    }
    handleOpenNewTaskFromMatter({
      title: item.title,
      text: parts.join("\n\n"),
      ...(matter?.task.projectId ? { projectId: matter.task.projectId } : {}),
      ...(turnAtts?.length ? { attachments: turnAtts } : {}),
    });
  }, [handleOpenNewTaskFromMatter, matter?.task.projectId, matter?.task.title, turnInputAttachmentsByTaskId, tr]);

  if (!matter || !threadModel || !matterTurns) {
    if (embedded) {
      return (
        <div className="pp-xray-embedded">
          {onBack && (
            <header className="pp-xray-embedded-head">
              <Tooltip content={tr("返回任务列表", "Back to tasks")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-preview-back"
                  aria-label={tr("返回任务列表", "Back to tasks")}
                  onClick={onBack}
                >
                  ←
                </button>
              )} />
              <span className="pp-xray-embedded-title">{tr("任务详情", "Task details")}</span>
            </header>
          )}
          <div className="pp-ws-empty">
            <p className="pp-ws-empty-desc">{tr("正在读取任务详情…", "Loading task details…")}</p>
          </div>
        </div>
      );
    }
    return (
      <div className="pp-view-shell">
        <DeskHeader
          leading={headerLeading ?? (onBack ? <Button variant="glass" onClick={onBack}>{tr("← 返回任务", "← Back to tasks")}</Button> : undefined)}
          title={tr("任务详情", "Task details")}
          subtitle={tr("正在读取任务进展…", "Loading task progress…")}
          actions={headerExtraActions}
        />
        <section className="pp-xray-shell">
          <div className="pp-empty-note">{tr("正在读取任务详情…", "Loading task details…")}</div>
        </section>
      </div>
    );
  }

  const owner = agentsById.get(matter.ownerAgentId);
  const rootTurnLabel = rootTurnAgent?.name ?? rootTurnAgentId ?? tr("负责人", "Lead");
  const rootTurnProvider = resolveTurnProvider(
    rootRunSummary?.runtimeProviderId,
    providersById,
    rootTurnAgent,
    rootTurnAgentId === matter.ownerAgentId ? ownerProvider : undefined,
  );
  const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
  const rootRun = rootRunSummary ? matterRunSummaryToRun(rootRunSummary) : undefined;
  const rootLogs = rootRunSummary ? logsByRun[rootRunSummary.runId] : undefined;
  const rootDurationLabel = rootRun ? formatRunElapsedDuration(rootRun, tr) : undefined;
  const runningSubtaskTurnCount = (xray?.timeline ?? []).filter((ev) => {
    if (ev.kind !== "subtask_event") return false;
    const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
    return status === "running" || ev.subKind === "running" || ev.subKind === "review_running";
  }).length;
  const queuedSubtaskTurnCount = (xray?.timeline ?? []).filter((ev) => {
    if (ev.kind !== "subtask_event") return false;
    const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
    return status === "queued" || ev.subKind === "queued" || ev.subKind === "review_queued";
  }).length;
  const runningFollowupCount = (xray?.timeline ?? []).filter(
    (ev) => ev.kind === "followup" && (ev.subKind === "followup_running" || ev.metadata?.status === "running"),
  ).length;
  const hasActiveLeadTurn = resolveHasActiveMatterLeadTurn({
    xrayHasActiveLeadTurn: xray?.hasActiveLeadTurn,
    rootTaskStatus: matter.task.status,
    ownerAgentId: matter.ownerAgentId || matter.task.assigneeAgentId,
    timeline: xray?.timeline,
    runsByTask: xray?.runsByTask,
  });
  const activeRunningTurnCount = (matter.task.status === "running" ? 1 : 0) + runningFollowupCount + runningSubtaskTurnCount;
  const hasParallelActiveTurns = activeRunningTurnCount >= 2;
  const hasQueuedStandaloneTurn = activeRunningTurnCount === 0 && pendingDecisions.length === 0 && (
    matter.task.status === "queued"
    || queuedSubtaskTurnCount > 0
    || (xray?.timeline ?? []).some(
      (ev) => ev.kind === "followup" && (ev.subKind === "followup_queued" || ev.metadata?.status === "queued"),
    )
  );
  const canStopCurrentTurn = hasActiveLeadTurn || runningSubtaskTurnCount > 0 || hasQueuedStandaloneTurn;
  const interactionCtx = {
    pendingApprovalCount: pendingDecisions.length,
    hasActiveLeadTurn,
  };
  const interactionState = resolveMatterInteractionState(matter, interactionCtx);
  const isMac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");

  const handleInstructionSubmit = async (
    submission: AgentDraft,
    options?: AgentComposerSubmitOptions,
  ) => {
    if (instructing) return;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, availableSkills, matterSlashCommands);
      if (parsed?.kind === "builtin") {
        if (!parsed.body && !parsed.command.allowEmptyBody && submission.attachments.length === 0 && !(submission.quotes?.length)) {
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
        if (!parsed.body && submission.attachments.length === 0 && !(submission.quotes?.length)) {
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
      text: prependDraftQuotesToText(bodyText, submission.quotes),
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
      browserSources: submission.attachments.map((item) => item.browserSource),
    });
    if (!composedText && submission.attachments.length === 0) return;

    const deliveryMode: MatterInstructionDeliveryMode = resolveComposerSubmitDeliveryMode({
      hasActiveLeadTurn,
      defaultMode: defaultRunningSendMode,
      useAlternateMode: Boolean(options?.alternateSubmit),
    });
    const willDockInQueue = hasActiveLeadTurn && deliveryMode === "queue";
    setInstructing(true);
    if (!willDockInQueue) {
      threadScroll.scrollToBottom("instant");
    }
    const submittedMatterId = matter.task.id;
    try {
      // Only an explicit, plain management request submitted by the user is eligible.
      // Attachments, mixed instructions and active conversations continue as ordinary work.
      const orgId=matter.task.orgId;
      const trigger=matter.task.automationSource?.kind;
      if ((matter.task.scheduleId || trigger==="watcher" || trigger==="signal_flow") && orgId && isTauri() && !activeCommand && !activeSkills.length
        && !submission.attachments.length && !submission.contextRefs?.length && !submission.quotes?.length && !options?.alternateSubmit
        && !hasActiveLeadTurn && !pendingDecisions.length && !matter.pendingDecisionCount
        && matter.task.status==="completed" && composedText.length<=350) {
        if (trigger==="watcher" || trigger==="signal_flow") {
          const plan=await triggerRequest<TriggerPlan|null>({orgId,taskId:submittedMatterId,action:"direct",text:composedText});
          if (plan) {
            setTriggerReview({taskId:submittedMatterId,request:{plan,text:composedText,draft:submission}});
            return;
          }
        } else {
        const plan=await scheduleRequest<(ScheduleProposal & {id:string;title:string})|null>({
          orgId,taskId:submittedMatterId,action:"direct",text:composedText,
        });
        if (plan) {
          setReviewError("");
          setScheduleReview({taskId:submittedMatterId,orgId,plan,text:composedText,draft:submission});
          return;
        }
        }
      }
      const message = await instructionContext.prepare(composedText);
      const shouldSkipMentionFanout = skipMentionRouting;
      await onInstructMatter(
        submittedMatterId,
        message,
        submission.attachments,
        deliveryMode,
        shouldSkipMentionFanout ? { skipMentionFanout: true } : undefined,
      );
      setSkipMentionRouting(false);
      instructionContext.reset();
      lastAutoSummonTextRef.current = undefined;
      composerDraftCache.clearIfRequestMatches(matterDraftKey(submittedMatterId), submission.requestId);
      if (!willDockInQueue) {
        requestAnimationFrame(() => threadScroll.scrollToBottom("instant"));
      }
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
  const activeTaskSidebarTab = getActiveSidebarTab(resolvedTabGroup);
  const activeTaskFilesTabState = activeTaskSidebarTab?.extensionId === "files"
    ? activeTaskSidebarTab.filesState
    : null;
  const activeSidebarSharedSelection = resolveActiveSidebarSharedSelection(
    activeTaskFilesTabState,
    shouldUseFilesSplitView(taskSidebar.fullscreen, taskPaneLayout.rightWidth),
  );
  const resolvedSidebarActiveDocId = activeTaskFilesTabState
    ? activeSidebarSharedSelection.docId
    : activeDocId;
  const resolvedSidebarActiveArtifactId = activeTaskFilesTabState
    ? activeSidebarSharedSelection.artifactId
    : (activeSidebarArtifact?.id ?? null);

  const renderInlineMatterDocs = (docs: readonly MatterDocument[] | undefined) => {
    if (!docs?.length) return null;
    return (
      <div className="pp-inline-doc-stack" aria-label={tr("本轮产出的文档", "Documents from this turn")}>
        {docs.map((doc) => {
          const isDocActive = embedded
            ? (docSidebarOpen && activeDocId === doc.id)
            : (taskSidebar.open && taskSidebar.activeExtensionId === "files" && resolvedSidebarActiveDocId === doc.id);
          return (
            <InlineDocAttachmentCard
              key={doc.id}
              doc={doc}
              active={isDocActive}
              onOpen={openMatterDoc}
            />
          );
        })}
      </div>
    );
  };
  const renderInlineTurnWikiReceipts = (entryId: string) => {
    const receipts = wikiPresentation.inlineByEntryId.get(entryId);
    if (!receipts?.length) return null;
    return (
      <InlineTurnWikiReceipts
        receipts={receipts}
        matterId={matter.task.id}
        compact={isCompactThread || embedded}
        disabledActions={shareSelectMode}
        onOpenLink={onOpenLink}
        onChanged={handleWikiReceiptsChanged}
      />
    );
  };
  const isSidebarArtifactActive = (artifactId: string) => (
    embedded
      ? embeddedPreviewArtifact?.id === artifactId
      : (taskSidebar.open && taskSidebar.activeExtensionId === "files" && resolvedSidebarActiveArtifactId === artifactId)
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

  const activeAsyncCommands = xray?.activeAsyncCommands ?? matter.activeAsyncCommands ?? [];
  const hasWakeAsyncCommands = activeAsyncCommands.some((c) => c.wakeOnComplete);
  const activeAsyncSubagents = xray?.activeAsyncSubagents ?? matter.activeAsyncSubagents ?? [];
  const hasWakeAsyncSubagents = activeAsyncSubagents.some((s) => s.wakeOnComplete);
  const activeWakeupWatches = (xray?.activeWakeupWatches ?? matter.activeWakeupWatches ?? []).filter((w) => w.status === "active");
  const hasActiveWakeupWatches = activeWakeupWatches.length > 0;
  const isActiveMatter = isActiveMatterPhase(matter.matterPhase) || hasWakeAsyncCommands || hasWakeAsyncSubagents || hasActiveWakeupWatches;
  const rootTaskStatus = matter.task.status;
  const isRootActive = rootTaskStatus === "queued" || rootTaskStatus === "running";
  const isRootCompleted = rootTaskStatus === "completed";
  const isRootInterrupted = rootTaskStatus === "interrupted";
  const isRootStopped = rootTaskStatus === "stopped";
  const isRootFailed = rootTaskStatus === "failed";
  const isRootIncompleteTerminal = isRootInterrupted || isRootStopped || isRootFailed;

  const activeOwnerScene: PartnerCompanionScene = matter.matterPhase === "needs_boss"
    ? "waiting"
    : matter.matterPhase === "finalizing"
      ? "responding"
      : matter.matterPhase === "running"
        || matter.matterPhase === "planning"
        || matter.matterPhase === "triaged"
        || matter.matterPhase === "recovering"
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

  const canReanswerMatter = Boolean(
    onRetryWithRuntime
    && !workstationOffline
    && !shareSelectMode
    && !instructing
    && runtimeProviders.some((p) => p.available),
  );

  const engineSwitchByEntryId = (() => {
    const map = new Map<string, {
      fromProvider?: RuntimeProviderRecord;
      toProvider: RuntimeProviderRecord;
      toModel?: string;
      contextMode?: "continue" | "clean";
      isWarmResume?: boolean;
      returnToProvider?: RuntimeProviderRecord;
      sameEngineModelChange?: boolean;
      fromHasSession?: boolean;
    }>();
    const relayNoticedTaskIds = new Set<string>();
    for (const entry of threadModel.entries) {
      if (entry.kind !== "timeline") continue;
      const item = entry.item;
      if (item.kind !== "mail" || (item.subKind !== "handoff" && item.subKind !== "review_request")) continue;
      const pres = matterTurns.presentations.get(item.id);
      if (pres?.kind !== "system_notice") continue;
      const wokenId = typeof item.metadata?.wokenTaskId === "string" ? item.metadata.wokenTaskId : undefined;
      const reviewId = typeof item.metadata?.reviewTaskId === "string" ? item.metadata.reviewTaskId : undefined;
      if (wokenId) relayNoticedTaskIds.add(wokenId);
      if (reviewId) relayNoticedTaskIds.add(reviewId);
    }
    let lastProvider: RuntimeProviderRecord | undefined;
    let lastModel: string | undefined;
    const seenProviderIds = new Set<string>();
    for (const entry of threadModel.entries) {
      let currentProvider: RuntimeProviderRecord | undefined;
      let currentModel: string | undefined;
      let turnContextMode: "continue" | "clean" = "continue";
      let returnToProvider: RuntimeProviderRecord | undefined;
      let runSessionMode: MatterRunSummary["sessionMode"];
      let taskIdForDedupe: string | undefined;
      let isDelegatedSubagent = false;
      if (entry.kind === "root_report" || entry.kind === "root_interim" || entry.kind === "root_terminal") {
        currentProvider = rootTurnProvider;
        currentModel = rootRunSummary?.runtimeModel;
        runSessionMode = rootRunSummary?.sessionMode;
      } else if (entry.kind === "timeline") {
        const item = entry.item;
        const pres = matterTurns.presentations.get(item.id);
        if (pres?.kind === "followup") {
          if (isDelegatedCrossEngineTurn(item)) {
            isDelegatedSubagent = true;
          } else {
            const fRun = item.taskId ? xray?.runsByTask?.[item.taskId] : undefined;
            const fAgent = item.fromAgentId ? agentsById.get(item.fromAgentId) : owner;
            const explicitProvId = typeof item.metadata?.relayToProviderId === "string"
              ? item.metadata.relayToProviderId
              : undefined;
            currentProvider = resolveTurnProvider(fRun?.runtimeProviderId ?? explicitProvId, providersById, fAgent ?? owner, ownerProvider);
            currentModel = fRun?.runtimeModel ?? (typeof item.metadata?.relayToModel === "string" ? item.metadata.relayToModel : undefined);
            runSessionMode = fRun?.sessionMode;
            turnContextMode = (item.metadata?.contextMode === "clean" || runSessionMode === "clean") ? "clean" : "continue";
            const retId = typeof item.metadata?.returnToProviderId === "string" ? item.metadata.returnToProviderId : undefined;
            returnToProvider = retId ? providersById.get(retId) : undefined;
          }
        } else if (pres?.kind === "agent_message" && item.kind === "subtask_event") {
          if (pres.plannedSubtask || isDelegatedCrossEngineTurn(item)) {
            isDelegatedSubagent = true;
          } else {
            const lRun = item.taskId && item.taskId !== matter.task.id ? xray?.runsByTask?.[item.taskId] : undefined;
            const fAgent = item.fromAgentId ? agentsById.get(item.fromAgentId) : owner;
            const explicitProvId = typeof item.metadata?.relayToProviderId === "string"
              ? item.metadata.relayToProviderId
              : undefined;
            currentProvider = resolveTurnProvider(lRun?.runtimeProviderId ?? explicitProvId, providersById, fAgent);
            currentModel = lRun?.runtimeModel ?? (typeof item.metadata?.relayToModel === "string" ? item.metadata.relayToModel : undefined);
            runSessionMode = lRun?.sessionMode;
            turnContextMode = (item.metadata?.contextMode === "clean" || runSessionMode === "clean") ? "clean" : "continue";
            const retId = typeof item.metadata?.returnToProviderId === "string" ? item.metadata.returnToProviderId : undefined;
            returnToProvider = retId ? providersById.get(retId) : undefined;
            taskIdForDedupe = item.taskId;
          }
        }
      }
      if (isDelegatedSubagent || !currentProvider) continue;
      const suppressedByRelayNotice = Boolean(taskIdForDedupe && relayNoticedTaskIds.has(taskIdForDedupe));
      if (!suppressedByRelayNotice) {
        if (lastProvider && lastProvider.id !== currentProvider.id) {
          const isWarmResume = turnContextMode !== "clean"
            && (runSessionMode === "resumed" || seenProviderIds.has(currentProvider.id));
          map.set(entry.id, {
            fromProvider: lastProvider,
            toProvider: currentProvider,
            toModel: currentModel,
            contextMode: turnContextMode,
            isWarmResume,
            ...(returnToProvider ? { returnToProvider } : {}),
            fromHasSession: seenProviderIds.has(lastProvider.id),
          });
        } else if (
          lastProvider
          && lastProvider.id === currentProvider.id
          && (turnContextMode === "clean" || (Boolean(lastModel && currentModel && lastModel !== currentModel)))
        ) {
          map.set(entry.id, {
            fromProvider: lastProvider,
            toProvider: currentProvider,
            toModel: currentModel,
            contextMode: turnContextMode,
            sameEngineModelChange: true,
          });
        } else if (!lastProvider && turnContextMode === "clean") {
          map.set(entry.id, {
            toProvider: currentProvider,
            toModel: currentModel,
            contextMode: "clean",
          });
        }
      }
      if (turnContextMode !== "clean") {
        seenProviderIds.add(currentProvider.id);
      }
      lastProvider = currentProvider;
      lastModel = currentModel;
    }
    return map;
  })();

  const rootInterimHeaderLeading = (
    <TurnAvatarWithEngine
      agent={rootTurnAgent}
      size="md"
      animated={isActiveMatter}
      scene={activeOwnerScene}
      fallbackLabel="AI"
      matterRun={rootRunSummary}
      status={isActiveMatter ? "running" : matter.task.status === "completed" ? "completed" : matter.task.status === "failed" ? "failed" : "stopped"}
      startedAt={rootRunSummary?.startedAt ?? matter.task.createdAt}
      provider={rootTurnProvider}
      modelId={rootRunSummary?.runtimeModel ?? matter.task.runtimeModel}
      reasoningEffort={rootRunSummary?.reasoningEffort ?? matter.task.reasoningEffort}
      providers={runtimeProviders}
      canReanswer={false}
    />
  );

  // Unattributed historical results have no sender. The current owner may have joined later.
  const rootReportHeaderLeading = (rootRunSummary || matter.task.assigneeAgentId) && (
    <TurnAvatarWithEngine
      agent={rootTurnAgent}
      size="md"
      animated={isRootActive}
      scene={isRootActive ? activeOwnerScene : rootReportScene}
      fallbackLabel="AI"
      matterRun={rootRunSummary}
      status={isRootActive ? "running" : matter.task.status === "completed" ? "completed" : matter.task.status === "failed" ? "failed" : "stopped"}
      startedAt={rootRunSummary?.startedAt ?? matter.task.createdAt}
      provider={rootTurnProvider}
      modelId={rootRunSummary?.runtimeModel ?? matter.task.runtimeModel}
      reasoningEffort={rootRunSummary?.reasoningEffort ?? matter.task.reasoningEffort}
      providers={runtimeProviders}
      canReanswer={canReanswerMatter && !isRootActive}
      disabled={isActiveMatter}
      sourceTurnText={matter.task.text}
      onReanswer={onRetryWithRuntime
        ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
        : undefined}
    />
  );

  const rootResultPill = isRootCompleted
    ? (threadModel.hasCollabBeforeRoot
      ? (threadModel.hasFollowupAfterRoot
        ? { label: tr("阶段汇报", "Stage update"), tone: "ready" as const }
        : { label: tr("最终汇报", "Final report"), tone: "ready" as const })
      : null)
    : isRootInterrupted
      ? { label: tr("中断前进展", "Before interruption"), tone: "warn" as const }
      : isRootStopped
        ? { label: tr("停止前输出", "Before stop"), tone: "muted" as const }
        : isRootFailed
          ? { label: tr("失败前输出", "Before failure"), tone: "error" as const }
          : null;

  const rootReportArtifacts = dedupeTurnArtifacts(
    artifacts.filter((art) => !threadModel.followupArtifactIds.has(art.id)),
    { replyText: matter.task.result?.text, matterDocs },
  );
  const subtaskProgress = summarizeMatterSubtasks(subtasks);
  const hasRunningSubtask = subtaskProgress.running > 0;
  const openOverviewOnSection = (section?: MatterOverviewSectionId) => {
    if (section) {
      setOverviewFocus((prev) => ({ section, seq: (prev?.seq ?? 0) + 1 }));
    }
    if (!embedded) {
      taskSidebar.openExtension("overview");
    }
  };
  const hasRunningTurn = Object.values(runsByTask).some((r) => r.status === "running");
  const isStoppingRoot = stoppingTaskId === matter.task.id;
  const isStoppingTurn = stoppingTurnMatterId === matter.task.id;
  const canRetryMatter = !isActiveMatter && !isRootActive && !hasRunningSubtask && !hasRunningTurn
    && pendingDecisions.length === 0 && matter.matterPhase !== "completed" && (
    matter.matterPhase === "cancelled"
    || matter.matterPhase === "interrupted"
    || matter.matterPhase === "stopped"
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
      await callMatterRpc("subtask_reassign", { taskId, assigneeAgentId });
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : tr("改派伙伴失败。", "Failed to reassign partner."));
    } finally {
      setSubtaskActionBusy(null);
    }
  };

  const handleSkipSubtask = async (taskId: string) => {
    if (subtaskActionBusy) return;
    setSubtaskActionBusy(taskId);
    setSubtaskError("");
    try {
      await callMatterRpc("subtask_skip", { taskId });
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : tr("跳过步骤失败。", "Failed to skip step."));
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
      await callMatterRpc("subtask_add", {
        rootTaskId: matter.task.id,
        title,
        text: title,
        ...(newSubtaskAgentId ? { assigneeAgentId: newSubtaskAgentId } : {}),
      });
      setNewSubtaskTitle("");
      setAddingSubtask(false);
      onRefresh(matter.task.id);
    } catch (failure) {
      setSubtaskError(typeof failure === "string" ? failure : tr("追加步骤失败。", "Failed to add step."));
    } finally {
      setSubtaskActionBusy(null);
    }
  };

  const toggleSubtask = (task: BackgroundTask) => {
    const opening = expandedSubtaskId !== task.id;
    setExpandedSubtaskId(opening ? task.id : null);
    setHistoryTarget(opening && task.detailsDeferred
      ? { matterId: matter.task.id, taskId: task.id, kind: "subtask" } : null);
  };

  const historyNotice = historyTarget && historyTarget.matterId === matter.task.id && (
    <div className="pp-task-jump-notice" role="status">
      <span>{historyTarget.error === "missing" ? tr("未找到对应的记录", "Record not found")
        : historyTarget.error === "failed" ? tr("加载记录失败", "Could not load history")
          : tr("正在查找历史记录…", "Looking up earlier records…")}</span>
      {historyTarget.error === "failed" && (
        <button type="button" onClick={() => setHistoryTarget({ ...historyTarget, lastCursor: undefined, error: undefined })}>
          {tr("重试", "Retry")}
        </button>
      )}
      <button type="button" onClick={() => setHistoryTarget(null)}>
        {historyTarget.error ? tr("关闭", "Dismiss") : tr("取消", "Cancel")}
      </button>
    </div>
  );

  const renderSubtaskAccordionList = () => {
    const reviewsByTask = xray?.reviewsByTask ?? {};
    const activePartnerChoices = agents.filter((a) => !a.archived);
    return (
    <div className="pp-subtask-side-list">
      {(matterUsageTotals.totalTokens > 0 || matterUsageTotals.costUsd > 0) && (
        <div style={{ fontSize: 11.5, color: "var(--muted)", padding: "2px 4px 6px", display: "flex", gap: 8, alignItems: "center" }}>
          <span>{includeRootTurn && !gap && !xray?.historyLimited
            ? tr("累计消耗", "Total usage") : tr("已加载记录的消耗", "Usage for loaded records")}</span>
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
          aria-label={tr("协作依赖 DAG 图", "Collaboration dependency DAG")}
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
              const stMeta = getSubtaskStatusMeta(node.task.status);
              const nodeAssignee = node.task.assigneeAgentId ? agentsById.get(node.task.assigneeAgentId) : undefined;
              const nodeReviews = reviewsByTask[node.id] ?? [];
              const selected = expandedSubtaskId === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => toggleSubtask(node.task)}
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
                      <span>
                        {tr(
                          "审校 {count} 轮",
                          nodeReviews.length === 1 ? "{count} review" : "{count} reviews",
                          { count: nodeReviews.length },
                        )}
                      </span>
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
        const stMeta = getSubtaskStatusMeta(sub.status);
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
              onClick={() => toggleSubtask(sub)}
            >
              <SubtaskStatusGlyph status={sub.status} />
              <span className="pp-subtask-side-title">{sub.title}</span>
              <span className="pp-subtask-side-meta">
                {subReviews.length > 0
                  ? tr(
                      "{actor} · 审校 {count}",
                      subReviews.length === 1 ? "{actor} · {count} review" : "{actor} · {count} reviews",
                      { actor: assignee?.name ?? stMeta.label, count: subReviews.length },
                    )
                  : (assignee?.name ?? stMeta.label)}
              </span>
              <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
            </button>
            {expanded && (
              <div className="pp-subtask-side-body">
                {historyTarget?.kind === "subtask" && historyTarget.taskId === sub.id && historyNotice}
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
                      const reviewerLabel = rev.reviewerLabel ?? rev.reviewerRuntimeProviderId ?? tr("核查", "Review");
                      const vLabel = rev.verdict === "approved"
                        ? tr("通过", "Approved")
                        : rev.verdict === "changes_requested"
                          ? tr("打回修改", "Changes requested")
                          : rev.verdict === "escalated"
                            ? tr("升级拍板", "Escalated")
                            : tr("审校中", "In review");
                      return (
                        <div
                          key={rev.id}
                          style={{
                            padding: "5px 8px",
                            borderRadius: 7,
                            background: "var(--surface-soft, rgba(127,127,127,0.08))",
                          }}
                        >
                          <strong>
                            {tr("第 {round} 轮审校 · {verdict}", "Review Round {round} · {verdict}", {
                              round: rev.round,
                              verdict: vLabel,
                            })}
                          </strong>
                          {reviewerLabel && <span style={{ color: "var(--muted)" }}> ({reviewerLabel})</span>}
                          {rev.summary && <div style={{ color: "var(--muted)", marginTop: 2 }}>{rev.summary}</div>}
                          {rev.issues?.length > 0 && (
                            <div style={{ color: "var(--muted)", marginTop: 2 }}>
                              {tr("问题：{issues}", "Issues: {issues}", {
                                issues: rev.issues.join(isEn ? "; " : "；"),
                              })}
                            </div>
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
                  if (!subRun || (
                    subRun.tools.length === 0 && !(subRun.traceCount || subRun.cliLogCount || subRunApprovals?.length)
                  )) {
                    return null;
                  }
                  return (
                    <RunExecutionTrace
                      run={subRun}
                      matterTaskId={matterId}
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
                        {stoppingTaskId === sub.id ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                      </Button>
                    )}
                    {(sub.status === "failed" || sub.status === "stopped" || sub.status === "interrupted") && (
                      <Button variant="glass" size="small" onClick={() => onRetryTask(sub.id)}>
                        {tr("重试", "Retry")}
                      </Button>
                    )}
                    {sub.status !== "running" && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={subtaskActionBusy === sub.id}
                        onClick={() => { void handleSkipSubtask(sub.id); }}
                      >
                        {tr("跳过步骤", "Skip step")}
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
              placeholder={tr("输入追加子步骤目标…", "Describe the subtask to add…")}
              onChange={(e) => setNewSubtaskTitle(e.target.value)}
            />
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              {(() => {
                const picked = activePartnerChoices.find((ag) => ag.id === newSubtaskAgentId);
                return (
                  <CapsuleSelect
                    variant="compact"
                    aria-label={tr("指派伙伴", "Assign partner")}
                    selectedLabel={picked ? picked.name : tr("自动分配伙伴", "Auto-assign partner")}
                    value={newSubtaskAgentId}
                    onChange={(e) => setNewSubtaskAgentId(e.target.value)}
                  >
                    <option value="">{tr("自动分配伙伴", "Auto-assign partner")}</option>
                    {activePartnerChoices.map((ag) => (
                      <option key={ag.id} value={ag.id}>{ag.name}</option>
                    ))}
                  </CapsuleSelect>
                );
              })()}
              <div style={{ display: "inline-flex", gap: 6 }}>
                <Button variant="text" size="small" onClick={() => setAddingSubtask(false)}>{tr("取消", "Cancel")}</Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={!newSubtaskTitle.trim() || subtaskActionBusy === "add"}
                  onClick={() => { void handleAddSubtask(); }}
                >
                  {tr("添加", "Add")}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <Button variant="text" size="small" onClick={() => setAddingSubtask(true)}>
            {tr("+ 追加子步骤", "+ Add subtask")}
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
      const deliveryMode: MatterInstructionDeliveryMode = resolveComposerSubmitDeliveryMode({
        hasActiveLeadTurn,
        defaultMode: defaultRunningSendMode,
        useAlternateMode: false,
      });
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

  const handleOpenLedgerOverview = (targetSection?: MatterOverviewSectionId) => {
    openOverviewOnSection(targetSection ?? ledgerStats.headerChipSection);
  };

  const hasMultiTurnHistory = Boolean(
    matter.task.result?.text?.trim()
    || timeline.some((ev) => ev.kind === "followup" && ev.body.trim()),
  );

  const threadColumnNode = (
    <MatterReplyInteractionProvider
      matterId={matter.task.id}
      projectId={matter.task.projectId ?? undefined}
      matterClosed={interactionState === "closed"}
      matterWaiting={interactionState === "waiting"}
      workingLedger={workingLedger}
      busy={ledgerBusy || instructing}
      onPatchLedger={handlePatchLedger}
      onSendPrompt={handleSendLedgerPrompt}
      onPrefillPrompt={handlePrefillComposerPrompt}
      onSummonPartner={handleSummonPartner}
      onOpenLedger={handleOpenLedgerOverview}
      onOpenNewTask={onOpenNewTask ? handleOpenNewTaskFromMatter : undefined}
      onCloseMatter={!isGlobalLobby && onSetDisposition && canMarkMatterComplete(interactionState)
        ? () => onSetDisposition(matter.task.id, "closed")
        : undefined}
      onWaitMatter={!isGlobalLobby && onSetDisposition && canShelveMatter(interactionState)
        ? (preset) => onSetDisposition(
            matter.task.id,
            "waiting",
            preset?.reason ? { reason: preset.reason, setAt: Date.now() } : undefined,
          )
        : undefined}
    >
    <div className="pp-task-thread-col" data-compact-stream={isCompactThread || undefined}>
      {historyTarget?.kind !== "subtask" && !focusKey && historyNotice}
      {missingJump && (
        <div className="pp-task-jump-notice" role="status">
          <span>{missingTargetLabel(missingJump)}</span>
          <button type="button" onClick={() => onRefresh(matter.task.id)}>{tr("刷新", "Refresh")}</button>
          <button type="button" onClick={() => {
            if (missingJump === "approval") onConsumeFocusedApproval?.();
            else onConsumeInitialDocument?.();
            threadScroll.scrollToBottom("instant");
          }}>{tr("查看对话", "View conversation")}</button>
        </div>
      )}
      <div className="pp-task-thread-viewport">
        <div
          ref={setThreadStreamRef}
          className="pp-task-thread-stream"
          data-loading={!threadHistoryReady || undefined}
          role="region"
          aria-label={tr("任务对话与进展记录", "Task conversation and progress")}
          tabIndex={0}
          onScroll={threadScroll.handleScroll}
        >
          <div
            ref={threadScroll.contentRef}
            className="pp-task-thread-inner"
            data-share-select={shareSelectMode || undefined}
          >
          {xray?.threadPage && (onLoadEarlier || xray.historyLimited) && <ConversationHistoryTop
            key={`history:${matter.task.id}`}
            scroll={threadScroll}
            loadEarlier={onLoadEarlier}
            historyLimited={xray.historyLimited}
          />}
          {isGlobalLobby && threadRows.length === 0 && threadHistoryReady && (() => {
            const lobbyGreeting = resolveLobbyGreeting(new Date(), isEn);
            const ownerName = owner?.name?.trim();
            return (
              <section className="pp-lobby-welcome" aria-label={tr("伙伴直接对话欢迎引导", "Partner direct chat welcome")}>
                {owner && (
                  <div className="pp-lobby-welcome-avatar">
                    <PartnerAvatar
                      agent={owner}
                      size="hero"
                      interactive
                      scene="idle"
                      gazeContainerRef={threadStreamElRef}
                      title={ownerName
                        ? tr("点击与 {name} 互动", "Click to interact with {name}", { name: ownerName })
                        : undefined}
                    />
                  </div>
                )}
                <h2 className="pp-lobby-welcome-title">{lobbyGreeting.title}</h2>
                <p className="pp-lobby-welcome-sub">{lobbyGreeting.subtitle}</p>
                <div className="pp-lobby-intent-chips" role="group" aria-label={tr("口语话头", "Conversation starters")}>
                  {LOBBY_INTENT_CHIPS.map((chip) => {
                    const label = isEn ? chip.labelEn : chip.labelZh;
                    const prefill = isEn ? chip.prefillEn : chip.prefillZh;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        className="pp-lobby-intent-chip"
                        onClick={() => handleLobbyIntentChipClick(prefill)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })()}
          <VirtualThread key={`thread:${matter.task.id}`} rows={threadRows} scroll={threadScroll} focusKey={focusKey}>
          {function renderThreadRow(row: MatterThreadRow, nestedPlannedStep = false): ReactNode {
            const shareRowInfo = shareSelectMode ? resolveRowShareMessageId(row) : null;
            const wrapShareSelectable = (node: ReactNode): ReactNode => {
              if (!shareRowInfo || !node) return node;
              return (
                <SelectableMessageFrame
                  active={shareSelectMode}
                  selected={shareSelectedIdSet.has(shareRowInfo.msgId)}
                  hideCheck={shareRowInfo.hideCheck}
                  groupPart={shareRowInfo.groupPart}
                  onToggle={() => toggleShareMsgId(shareRowInfo.msgId)}
                >
                  {node}
                </SelectableMessageFrame>
              );
            };
            const threadItem = row.item;
            if (threadItem.kind === "initial") {
              const { attachments: initialAttachments, text: initialText } = matterTurns.initial;
              const brief = triggerBrief(matter.task.automationSource, initialText || matter.task.text);
              const showBrief = !!brief && !fullTriggerInput;
              return wrapShareSelectable(
                <article className="pp-user-msg-wrap" data-nav-turn={matter.task.id} aria-label={tr("任务要求", "Task brief")}>
                  {initialAttachments.length > 0 && (
                    <UserMessageAttachments
                      attachments={initialAttachments}
                      onOpenPreview={openArtifactPreview}
                    />
                  )}
                  {(initialText.trim() || initialAttachments.length === 0) && (
                    <div className="pp-chat-user-bubble">
                      {showBrief ? <p className="pp-user-bubble-text">{brief}</p> : <UserMessageText
                        text={initialText || matter.task.text}
                        agents={agents}
                        commands={BUILTIN_SLASH_COMMANDS}
                        playbooks={playbooks}
                        skills={availableSkills}
                        onOpenAgent={onOpenAgent}
                        onOpenLink={onOpenLink}
                      />}
                      {brief && <button type="button" className="pp-trigger-input-toggle"
                        aria-expanded={fullTriggerInput} onClick={()=>setFullTriggerInput(value=>!value)}>
                        {fullTriggerInput ? tr("收起完整输入","Show summary") : tr("查看完整输入","View full input")}
                      </button>}
                    </div>
                  )}
                  <div className="pp-user-foot">
                    {initialText.trim() && (
                      <div className="pp-user-actions">
                        <Tooltip content={copiedId === "task-brief" ? tr("已复制", "Copied") : tr("复制", "Copy")} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            data-copied={copiedId === "task-brief" || undefined}
                            aria-label={copiedId === "task-brief" ? tr("已复制", "Copied") : tr("复制", "Copy")}
                            onClick={() => { void handleCopyText("task-brief", showBrief ? brief : copyableBrowserText(initialText)); }}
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
            }

            if (threadItem.kind === "gap") {
              return loadNewer && <ConversationHistoryGap key={`gap:${matter.task.id}`} scroll={threadScroll}
                loadNewer={loadNewer} loadEarlier={loadLiveEarlier} />;
            }
            if (threadItem.kind === "receipt") {
              return (
                <MatterThreadReceiptRow
                  key={threadItem.receipt.id}
                  receipt={threadItem.receipt}
                  matterId={matter.task.id}
                  compact={isCompactThread || embedded}
                  disabledActions={shareSelectMode}
                  onOpenLink={onOpenLink}
                  onChanged={handleWikiReceiptsChanged}
                />
              );
            }
            const { entry, entryIndex } = threadItem;
            const renderPlannedGroup = (anchorId: string) => {
              const group = threadModel.plannedSubtasksByEntryId.get(anchorId);
              if (!group || nestedPlannedStep) return undefined;
              return (
                <PlannedSubtaskTraceGroup
                  key={anchorId}
                  group={group}
                  reveal={shareSelectMode || group.children.some(({ entry }) => entry.item.taskId === highlightedTurnTaskId)}
                  renderChild={({ entry: child, entryIndex: childIndex }) => renderThreadRow({
                    key: child.id, estimate: 40, item: { kind: "entry", entry: child, entryIndex: childIndex },
                  }, true)}
                />
              );
            };
            const plannedGroup = renderPlannedGroup(entry.id);
            if (!nestedPlannedStep && threadModel.plannedSubtasksByEntryId.get(entry.id)?.fallback) return plannedGroup;
            const revealPlannedGroup = Boolean(plannedGroup && (
              shareSelectMode || threadModel.plannedSubtasksByEntryId.get(entry.id)?.children
                .some(({ entry }) => entry.item.taskId === highlightedTurnTaskId)
            ));
            if (autonomousWork.foldedTriggerEntryIds.has(entry.id)) {
              return null;
            }
            const autonomousPlacement = autonomousWork.roundByEntryId.get(entry.id);
            if (autonomousPlacement) {
              const { group, role } = autonomousPlacement;
              const isCollapsed = row.autonomousStep?.collapsed ?? collapsedAutonomousChainSet.has(group.tailTaskId);
              if (isCollapsed && role !== "tail" && role !== "single") return null;
              const groupAgent = agentsById.get(group.agentId) ?? owner;
              const collapsedPlannedGroups = isCollapsed
                ? group.rounds.map((round) => renderPlannedGroup(round.entry.id)).filter(Boolean)
                : [];
              return wrapShareSelectable(
                <AutonomousWorkStepRow
                  key={entry.id}
                  placement={autonomousPlacement}
                  collapsed={isCollapsed}
                  hasNext={Boolean(row.autonomousStep?.hasNext)}
                  onToggleCollapse={toggleAutonomousChainCollapse}
                  matterId={matter.task.id}
                  agent={groupAgent}
                  owner={owner}
                  ownerProvider={ownerProvider ?? undefined}
                  providersById={providersById}
                  runtimeProviders={runtimeProviders}
                  interactionState={interactionState}
                  hasSubsequentConversation={hasSubsequentConversationAfter(threadModel.entries, entryIndex)}
                  hasParallelActiveTurns={hasParallelActiveTurns}
                  stoppingTaskId={stoppingTaskId}
                  highlightedTurnTaskId={highlightedTurnTaskId}
                  copiedId={copiedId}
                  logsByRun={logsByRun}
                  entryApprovalsById={entryApprovalsById}
                  entryDocsById={entryDocsById}
                  entryWikiReceiptsById={wikiPresentation.inlineByEntryId}
                  wikiLatestSeqByPath={wikiPresentation.latestSeqByPath}
                  wikiMatterSeqsByPath={wikiPresentation.matterSeqsByPath}
                  wikiCompact={isCompactThread || embedded}
                  wikiActionsDisabled={shareSelectMode}
                  matterDocs={matterDocs}
                  artifactsById={artifactsById}
                  turnInputAttachmentsByTaskId={turnInputAttachmentsByTaskId}
                  buildRunForRound={matterRunSummaryToRun}
                  plannedSubtasks={collapsedPlannedGroups.length ? collapsedPlannedGroups : plannedGroup}
                  revealPlannedSubtasks={revealPlannedGroup || (shareSelectMode && collapsedPlannedGroups.length > 0)}
                  formatThreadTime={formatThreadTime}
                  isSidebarArtifactActive={isSidebarArtifactActive}
                  renderInlineMatterDocs={renderInlineMatterDocs}
                  onCopyText={(id, text) => { void handleCopyText(id, text); }}
                  onStopTask={(taskId) => { void handleStopTask(taskId); }}
                  onCancelAsyncSubagent={async (jobId) => {
                    if (onCancelAsyncSubagent) {
                      await onCancelAsyncSubagent(jobId, matter.task.id);
                    } else {
                      await callMatterRpc("async_subagent_cancel", { jobId });
                      onRefresh(matter.task.id);
                    }
                  }}
                  onRetryTask={onRetryTask}
                  onRetryWithRuntime={onRetryWithRuntime}
                  onLoadLogs={onLoadLogs}
                  onOpenLink={onOpenLink}
                  onWikiChanged={handleWikiReceiptsChanged}
                  onPreviewArtifact={openArtifactPreview}
                  onPreviewToolImage={setPreviewToolImage}
                />
              );
            }
            if (entry.kind === "run_segment") {
              const segAgent = entry.agentId ? agentsById.get(entry.agentId) : owner;
              const segRun = matterRunSummaryToRun(entry.runSummary, entry.segment, true);
              const segApprovals = entryApprovalsById.get(entry.id);
              const segProvider = resolveTurnProvider(entry.runSummary?.runtimeProviderId, providersById, segAgent);
              const segHeader = (
                <TurnAvatarWithEngine
                  agent={segAgent}
                  size="xs"
                  fallbackLabel="AI"
                  matterRun={entry.runSummary}
                  provider={segProvider}
                  modelId={entry.runSummary?.runtimeModel}
                  providers={runtimeProviders}
                  canReanswer={false}
                />
              );
              return (
                <article
                  key={entry.id}
                  data-turn-segment="true"
                  className="pp-assistant-msg"
                  aria-label={tr("{name}阶段执行过程", "{name} execution steps", { name: segAgent?.name ?? tr("负责人", "Lead") })}
                >
                  <RunExecutionTrace
                    run={segRun}
                    plannedSubtasks={plannedGroup}
                    revealPlannedSubtasks={revealPlannedGroup}
                    matterTaskId={matterId}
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
              const rootInterimBody = resolveRootInterimBody({
                isRootActive,
                hasRootRun: Boolean(segmentedRootRun),
                taskStatus: matter.task.status,
                bossSummary: matter.bossSummary,
              });
              return (
                <article
                  key={entry.id}
                  data-turn-kind="owner"
                  className="pp-assistant-msg"
                  aria-label={rootTurnLabel}
                >
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      plannedSubtasks={plannedGroup}
                      revealPlannedSubtasks={revealPlannedGroup}
                      matterTaskId={matterId}
                      cliLogs={rootLogs}
                      approvals={rootEntryApprovals}
                      hasVisibleReply={false}
                      disableLogStepFallback={Boolean(entry.hasPriorSegments)}
                      onLoadLogs={onLoadLogs}
                      onOpenLink={onOpenLink}
                      onPreviewArtifact={openArtifactPreview}
                      onPreviewToolImage={setPreviewToolImage}
                      headerLeading={rootInterimHeaderLeading}
                    />
                  ) : (
                    <div className="pp-assistant-header">
                      {rootInterimHeaderLeading}
                      <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                        <span>{phaseMeta.label}</span>
                      </span>
                    </div>
                  )}
                  {(() => {
                    const hasSubsequent = hasSubsequentConversationAfter(threadModel.entries, entryIndex);
                    const singleCommands = !hasSubsequent
                      ? (liveActiveAsyncCommands ?? []).filter((cmd) => (
                          cmd.wakeOnComplete !== false && (!cmd.taskId || cmd.taskId === matter.task.id)
                        ))
                      : [];
                    const singleSubagents = !hasSubsequent
                      ? (liveActiveAsyncSubagents ?? []).filter((sub) => (
                          sub.wakeOnComplete !== false && (!sub.taskId || sub.taskId === matter.task.id)
                        ))
                      : [];
                    const singleWatches = !hasSubsequent
                      ? (liveActiveWakeupWatches ?? []).filter((w) => (
                          w.status === "active" && (!w.taskId || w.taskId === matter.task.id)
                        ))
                      : [];
                    const matchedPlan = !hasSubsequent
                      ? resolveExecutionPlanForTaskIds({
                          taskIds: [matter.task.id],
                          executionPlansByChain: xray?.executionPlansByChain,
                          fallbackMatterPlan: matter.executionPlan,
                        })
                      : undefined;
                    const inlineDocs = entryDocsById.get(entry.id);
                    return (
                      <>
                        {(matchedPlan || singleCommands.length > 0 || singleSubagents.length > 0 || singleWatches.length > 0) && (
                          <ThreadExecutionProgress
                            plan={matchedPlan}
                            activeCommands={singleCommands}
                            activeSubagents={singleSubagents}
                            activeWatches={singleWatches}
                            live={isRootActive || singleCommands.length > 0 || singleSubagents.length > 0 || singleWatches.length > 0}
                            liveActionLabel={rootRunSummary?.traceDigest?.activeLabel}
                          />
                        )}
                        {rootInterimBody?.kind === "summary" ? (
                          <div className="pp-assistant-body">
                            <AgentMarkdown
                              text={rootInterimBody.text}
                              incomplete={isActiveMatter}
                              onOpenLink={onOpenLink}
                            />
                          </div>
                        ) : rootInterimBody?.kind === "status_note" ? (
                          <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                            {rootInterimBody.text}
                          </div>
                        ) : null}
                        {renderInlineMatterDocs(inlineDocs)}
                      </>
                    );
                  })()}
                  {renderInlineTurnWikiReceipts(entry.id)}
                  {(!isActiveMatter || (isRootActive && hasParallelActiveTurns)) && (
                    <div className="pp-assistant-foot">
                      {isRootActive && hasParallelActiveTurns && (
                        <div className="pp-assistant-actions">
                          <button
                            type="button"
                            className="pp-xray-mini-btn"
                            disabled={isStoppingRoot}
                            onClick={() => { void handleStopTask(matter.task.id); }}
                          >
                            {isStoppingRoot ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                          </button>
                        </div>
                      )}
                      {!isActiveMatter && (
                        <div className="pp-msg-meta">
                          <time className="pp-msg-rel-time">{formatThreadTime(matter.task.updatedAt)}</time>
                          {rootDurationLabel && (
                            <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: rootDurationLabel })}</span>
                          )}
                        </div>
                      )}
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
              const showRootRecoveryCard = (isRootInterrupted || isRootFailed)
                && (!threadModel.hasFollowupAfterRoot || matter.task.waitingMeta?.lockedRuntimeTaskId === matter.task.id)
                && interactionState === "needs_review";
              const availableRetryProviders = runtimeProviders.filter((p) => p.available);
              return (
                <article
                  key={entry.id}
                  data-turn-kind="owner"
                  className="pp-assistant-msg"
                  aria-label={rootTurnLabel}
                >
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      plannedSubtasks={plannedGroup}
                      revealPlannedSubtasks={revealPlannedGroup}
                      matterTaskId={matterId}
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
                  {showRootRecoveryCard ? (
                    <RuntimeRecoveryCard
                      status={isRootFailed ? "failed" : "interrupted"}
                      error={matter.task.error}
                      onContinue={() => onRetryTask(matter.task.id)}
                      availableProviders={availableRetryProviders}
                      currentProviderId={rootRunSummary?.runtimeProviderId ?? matter.task.runtimeProviderId ?? ownerProvider?.id}
                      onRetryWithProvider={onRetryWithRuntime
                        ? (providerId) => onRetryWithRuntime(matter.task.id, providerId)
                        : undefined}
                    />
                  ) : (
                    <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                      {matter.task.error?.trim() || (
                        isRootStopped
                          ? (matter.matterPhase === "cancelled" ? tr("任务已终止", "Task terminated") : tr("已停止本轮回复", "Stopped this reply"))
                          : isRootFailed
                            ? tr("任务未能完成", "Task could not be completed")
                            : tr("运行已中断", "Run interrupted")
                      )}
                    </div>
                  )}
                  {renderInlineMatterDocs(entryDocsById.get(entry.id))}
                  {renderInlineTurnWikiReceipts(entry.id)}
                  <div className="pp-assistant-foot">
                    <div className="pp-assistant-actions">
                      {canReanswerMatter && !isRootActive && (
                        <TurnRuntimeBadge
                          buttonMode="action"
                          provider={rootTurnProvider}
                          modelId={rootRunSummary?.runtimeModel}
                          providers={runtimeProviders}
                          canReanswer
                          disabled={isActiveMatter}
                          sourceTurnText={matter.task.text}
                          onReanswer={onRetryWithRuntime
                            ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
                            : undefined}
                        />
                      )}
                      {isRootStopped && !threadModel.hasFollowupAfterRoot && interactionState === "needs_review" && (
                        <button
                          type="button"
                          className="pp-xray-mini-btn"
                          onClick={() => onRetryTask(matter.task.id)}
                        >
                          {tr("重试", "Retry")}
                        </button>
                      )}
                    </div>
                    <div className="pp-msg-meta">
                      <time className="pp-msg-rel-time">{formatThreadTime(threadModel.rootReportAt)}</time>
                      {rootDurationLabel && (
                        <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: rootDurationLabel })}</span>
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
              const showRootRecoveryCard = (isRootInterrupted || isRootFailed)
                && (!threadModel.hasFollowupAfterRoot || matter.task.waitingMeta?.lockedRuntimeTaskId === matter.task.id)
                && interactionState === "needs_review";
              const availableRetryProviders = runtimeProviders.filter((p) => p.available);
              return wrapShareSelectable(
                <article
                  key={entry.id}
                  data-turn-task-id={matter.task.id}
                  data-turn-kind="owner"
                  data-ledger-highlighted={highlightedTurnTaskId === matter.task.id || undefined}
                  className={threadModel.prevBeforeRootIsCollab ? "pp-assistant-msg pp-thread-final-report" : "pp-assistant-msg"}
                  aria-label={rootReportHeaderLeading
                    ? tr("{name}回复", "{name} reply", { name: rootTurnLabel })
                    : tr("任务回复", "Task reply")}
                >
                  {segmentedRootRun ? (
                    <RunExecutionTrace
                      run={segmentedRootRun}
                      plannedSubtasks={plannedGroup}
                      revealPlannedSubtasks={revealPlannedGroup}
                      matterTaskId={matterId}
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
                  ) : (rootReportHeaderLeading || rootResultPill) && (
                    <div className="pp-assistant-header">
                      {rootReportHeaderLeading}
                      {rootResultPill && (
                        <span className="pp-handoff-kind-pill" data-tone={rootResultPill.tone}>{rootResultPill.label}</span>
                      )}
                    </div>
                  )}
                  {(() => {
                    const hasSubsequent = threadModel.hasFollowupAfterRoot || hasSubsequentConversationAfter(threadModel.entries, entryIndex);
                    const singleCommands = !hasSubsequent
                      ? (liveActiveAsyncCommands ?? []).filter((cmd) => (
                          cmd.wakeOnComplete !== false && (!cmd.taskId || cmd.taskId === matter.task.id)
                        ))
                      : [];
                    const singleSubagents = !hasSubsequent
                      ? (liveActiveAsyncSubagents ?? []).filter((sub) => (
                          sub.wakeOnComplete !== false && (!sub.taskId || sub.taskId === matter.task.id)
                        ))
                      : [];
                    const singleWatches = !hasSubsequent
                      ? (liveActiveWakeupWatches ?? []).filter((w) => (
                          w.status === "active" && (!w.taskId || w.taskId === matter.task.id)
                        ))
                      : [];
                    const matchedPlan = resolveExecutionPlanForTaskIds({
                      taskIds: [matter.task.id],
                      executionPlansByChain: xray?.executionPlansByChain,
                      fallbackMatterPlan: matter.executionPlan,
                    });
                    const isWaitingAsync = singleCommands.length > 0 || singleSubagents.length > 0 || singleWatches.length > 0;
                    if (!matchedPlan && !isWaitingAsync) return null;
                    return (
                      <ThreadExecutionProgress
                        plan={matchedPlan}
                        activeCommands={singleCommands}
                        activeSubagents={singleSubagents}
                        activeWatches={singleWatches}
                        live={isWaitingAsync}
                        incomplete={isRootIncompleteTerminal}
                      />
                    );
                  })()}
                  <div className="pp-assistant-body">
                    <AgentMarkdown
                      text={matter.task.result.text}
                      incomplete={false}
                      superseded={threadModel.hasFollowupAfterRoot || hasSubsequentConversationAfter(threadModel.entries, entryIndex)}
                      turnAttachments={turnInputAttachmentsByTaskId.get(matter.task.id)}
                      onOpenLink={onOpenLink}
                    />
                    {isRootIncompleteTerminal && !showRootRecoveryCard && (
                      <p className="pp-assistant-terminal-note" role="status">
                        {matter.task.error?.trim() || (
                          isRootInterrupted
                            ? tr("任务因应用关闭或重启而中断，以上为中断前的阶段进展。", "Task was interrupted by an app close or restart. Above is the progress before the interruption.")
                            : isRootStopped
                              ? (matter.matterPhase === "cancelled"
                                ? tr("任务已终止，未完成最终交付。", "Task was terminated before final delivery.")
                                : tr("已停止本轮回复，可继续补充指示或重试。", "Stopped this reply. You can add instructions or retry."))
                              : tr("任务未能完成，以上为失败前的阶段输出。", "Task could not be completed. Above is the output before it failed.")
                        )}
                      </p>
                    )}
                  </div>
                  {showRootRecoveryCard && (
                    <RuntimeRecoveryCard
                      status={isRootFailed ? "failed" : "interrupted"}
                      error={matter.task.error}
                      onContinue={() => onRetryTask(matter.task.id)}
                      availableProviders={availableRetryProviders}
                      currentProviderId={rootRunSummary?.runtimeProviderId ?? matter.task.runtimeProviderId ?? ownerProvider?.id}
                      onRetryWithProvider={onRetryWithRuntime
                        ? (providerId) => onRetryWithRuntime(matter.task.id, providerId)
                        : undefined}
                    />
                  )}
                  {rootReportArtifacts.length > 0 && (
                    <AgentArtifactList
                      artifacts={rootReportArtifacts}
                      isActive={isSidebarArtifactActive}
                      onOpenPreview={openArtifactPreview}
                    />
                  )}
                  {renderInlineMatterDocs(entryDocsById.get(entry.id))}
                  {renderInlineTurnWikiReceipts(entry.id)}
                  <div className="pp-assistant-foot">
                    <div className="pp-assistant-actions">
                      <Tooltip content={copiedId === "final-report" ? tr("已复制", "Copied") : tr("复制正文", "Copy text")} placement="up" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-msg-action-btn pp-msg-icon-btn"
                          data-copied={copiedId === "final-report" || undefined}
                          aria-label={copiedId === "final-report" ? tr("已复制", "Copied") : tr("复制正文", "Copy text")}
                          onClick={() => { void handleCopyText("final-report", stripProactiveHints(matter.task.result?.text ?? "")); }}
                        >
                          <CopyActionIcon copied={copiedId === "final-report"} />
                        </button>
                      )} />
                      {isGlobalLobby && onOpenNewTask && !isRootActive && matter.task.result?.text?.trim() && (
                        <Tooltip content={tr("带这段上下文新建正式任务并持续跟进", "Turn this exchange into a tracked task")} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-lobby-promote-btn"
                            onClick={() => handlePromoteLobbyExchangeToTask(
                              matter.task.text,
                              stripProactiveHints(matter.task.result?.text ?? ""),
                            )}
                          >
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M5 11 11 5" />
                              <path d="M6.5 5H11v4.5" />
                            </svg>
                            <span>{tr("转为任务", "Turn into task")}</span>
                          </button>
                        )} />
                      )}
                      {canReanswerMatter && !isRootActive && (
                        <TurnRuntimeBadge
                          buttonMode="action"
                          provider={rootTurnProvider}
                          modelId={rootRunSummary?.runtimeModel}
                          providers={runtimeProviders}
                          canReanswer
                          disabled={isActiveMatter}
                          sourceTurnText={matter.task.text}
                          onReanswer={onRetryWithRuntime
                            ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
                            : undefined}
                        />
                      )}
                      {isRootStopped && !threadModel.hasFollowupAfterRoot && interactionState === "needs_review" && (
                        <button
                          type="button"
                          className="pp-xray-mini-btn"
                          onClick={() => onRetryTask(matter.task.id)}
                        >
                          {tr("重试", "Retry")}
                        </button>
                      )}
                    </div>
                    <div className="pp-msg-meta">
                      <time className="pp-msg-rel-time">{formatThreadTime(threadModel.rootReportAt)}</time>
                      {rootDurationLabel && (
                        <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: rootDurationLabel })}</span>
                      )}
                    </div>
                  </div>
                </article>
              );
            }

            if (entry.kind !== "timeline") return null;
            const ev = entry.item;
            const presentation = matterTurns.presentations.get(ev.id)!;

            if (presentation.kind === "hidden") {
              return null;
            }

            if (presentation.kind === "system_notice") {
              return <ThreadSystemEventRow key={ev.id} notice={presentation} />;
            }

            if (presentation.kind === "user_bubble") {
              const { attachments: bossAttachments, text: bossText, at: bossDisplayAt } = presentation;
              const deliveryMode = typeof ev.metadata?.deliveryMode === "string" ? ev.metadata.deliveryMode : undefined;
              return wrapShareSelectable(
                <article key={ev.id} className="pp-user-msg-wrap" data-nav-turn={ev.id} aria-label={tr("补充说明", "Follow-up message")}>
                  {bossAttachments.length > 0 && (
                    <UserMessageAttachments
                      attachments={bossAttachments}
                      onOpenPreview={openArtifactPreview}
                    />
                  )}
                  {(bossText.trim() || bossAttachments.length === 0) && (
                    <div className="pp-chat-user-bubble">
                      <UserMessageText
                        text={bossText || ev.body || ev.title}
                        agents={agents}
                        commands={BUILTIN_SLASH_COMMANDS}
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
                        <Tooltip content={tr("填入输入框修改重问", "Edit in composer and resend")} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            aria-label={tr("填入输入框修改重问", "Edit in composer and resend")}
                            onClick={() => { restoreUserMessage(bossText); }}
                          >
                            <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M11.2 2.4a1.6 1.6 0 0 1 2.3 2.3L5.6 12.6 2.5 13.5l.9-3.1 7.8-8Z" />
                            </svg>
                          </button>
                        )} />
                        <Tooltip content={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制", "Copy")} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            data-copied={copiedId === ev.id || undefined}
                            aria-label={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                            onClick={() => { void handleCopyText(ev.id, copyableBrowserText(bossText)); }}
                          >
                            <CopyActionIcon copied={copiedId === ev.id} />
                          </button>
                        )} />
                      </div>
                    )}
                    {deliveryMode === "steer" && (
                      <span className="pp-delivery-tag" data-tone="accent">{tr("已实时插话", "Steered live")}</span>
                    )}
                    {deliveryMode === "interrupt" && (
                      <span className="pp-delivery-tag" data-tone="accent">{tr("已立即插入", "Inserted now")}</span>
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
              const followupDurationLabel = followupRun ? formatRunElapsedDuration(followupRun, tr) : undefined;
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
                ? { label: tr("切换中", "Switching"), tone: "accent" as const }
                : followupStatus === "queued"
                  ? { label: tr("排队中", "Queued"), tone: "muted" as const }
                  : followupStatus === "running" && !followupRun
                    ? { label: tr("执行中", "Running"), tone: "accent" as const }
                    : isFollowupInterrupted && followupBody
                      ? { label: tr("中断前进展", "Before interruption"), tone: "warn" as const }
                      : isFollowupStopped && followupBody
                        ? { label: tr("停止前输出", "Before stop"), tone: "muted" as const }
                        : isFollowupFailed && followupBody
                          ? { label: tr("失败前输出", "Before failure"), tone: "error" as const }
                          : null;
              const followupArtifacts = dedupeTurnArtifacts(
                (ev.artifactIds ?? [])
                  .map((id) => artifactsById.get(id))
                  .filter((a): a is Artifact => Boolean(a)),
                { replyText: ev.body, matterDocs },
              );
              const isInterveningFollowupAgent = Boolean(followupAgent && owner && followupAgent.id !== owner.id);
              const followupTurnProvider = resolveTurnProvider(
                followupRunSummary?.runtimeProviderId ?? (typeof ev.metadata?.relayToProviderId === "string" ? ev.metadata.relayToProviderId : undefined),
                providersById,
                followupAgent ?? owner,
                ownerProvider,
              );
              if (isDelegatedCrossEngineTurn(ev)) {
                const returnProvId = typeof ev.metadata?.returnToProviderId === "string" ? ev.metadata.returnToProviderId : undefined;
                const returnProv = returnProvId ? providersById.get(returnProvId) : undefined;
                const showFollowupRecovery = (isFollowupInterrupted || isFollowupFailed)
                  && Boolean(ev.taskId)
                  && !hasSubsequentConversation
                  && interactionState === "needs_review";
                const availableRetryProviders = runtimeProviders.filter((p) => p.available);
                return wrapShareSelectable(
                  <CrossEngineSubagentCard
                    key={ev.id}
                    taskId={ev.taskId}
                    entryId={entry.id}
                    provider={followupTurnProvider}
                    modelId={followupRunSummary?.runtimeModel ?? (typeof ev.metadata?.relayToModel === "string" ? ev.metadata.relayToModel : undefined)}
                    returnToProvider={returnProv}
                    status={followupStatus as BackgroundTask["status"]}
                    title={ev.title}
                    bodyText={followupBody}
                    rawCopyText={stripProactiveHints(ev.body)}
                    errorText={followupError}
                    startedAt={followupRunSummary?.startedAt ?? ev.at}
                    finishedAt={followupRunSummary?.finishedAt ?? followupDisplayAt}
                    matterRun={followupRunSummary}
                    run={followupRun}
                    plannedSubtasks={plannedGroup}
                    revealPlannedSubtasks={revealPlannedGroup}
                    matterTaskId={matterId}
                    cliLogs={followupLogs}
                    approvals={followupEntryApprovals}
                    artifacts={followupArtifacts}
                    inlineDocs={renderInlineMatterDocs(entryDocsById.get(entry.id))}
                    wikiReceipts={renderInlineTurnWikiReceipts(entry.id)}
                    agent={followupAgent}
                    availableRetryProviders={availableRetryProviders}
                    ownerProviderId={ownerProvider?.id}
                    showRecoveryCard={showFollowupRecovery}
                    hasSubsequentConversation={hasSubsequentConversation}
                    isSidebarArtifactActive={isSidebarArtifactActive}
                    copied={copiedId === ev.id}
                    stopping={Boolean(ev.taskId && stoppingTaskId === ev.taskId)}
                    canStop={Boolean(hasParallelActiveTurns && ev.taskId)}
                    canRetry={Boolean(isFollowupStopped && ev.taskId && !hasSubsequentConversation && interactionState === "needs_review")}
                    highlighted={Boolean(ev.taskId && highlightedTurnTaskId === ev.taskId)}
                    onCopy={followupBody ? () => { void handleCopyText(ev.id, stripProactiveHints(ev.body)); } : undefined}
                    onStop={ev.taskId ? () => { void handleStopTask(ev.taskId!); } : undefined}
                    onRetry={ev.taskId ? () => onRetryTask(ev.taskId!) : undefined}
                    onRetryWithProvider={onRetryWithRuntime
                      ? (providerId) => onRetryWithRuntime(matter.task.id, providerId)
                      : undefined}
                    onLoadLogs={onLoadLogs}
                    onOpenLink={onOpenLink}
                    onPreviewArtifact={openArtifactPreview}
                    onPreviewToolImage={setPreviewToolImage}
                  />,
                );
              }
              const followupSwitch = engineSwitchByEntryId.get(entry.id);
              const followupHeader = (
                <>
                  <TurnAvatarWithEngine
                    agent={followupAgent}
                    size="md"
                    animated={isFollowupActive}
                    scene={followupScene}
                    fallbackLabel="AI"
                    matterRun={followupRunSummary}
                    status={isFollowupActive ? "running" : followupStatus === "failed" ? "failed" : followupStatus === "stopped" ? "stopped" : followupStatus === "interrupted" ? "interrupted" : "completed"}
                    startedAt={followupRunSummary?.startedAt ?? ev.at}
                    provider={followupTurnProvider}
                    modelId={followupRunSummary?.runtimeModel}
                    reasoningEffort={followupRunSummary?.reasoningEffort}
                    providers={runtimeProviders}
                    canReanswer={canReanswerMatter && !isFollowupActive}
                    disabled={isActiveMatter}
                    onReanswer={onRetryWithRuntime
                      ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
                      : undefined}
                  />
                  {followupPill && (
                    <span className="pp-handoff-kind-pill" data-tone={followupPill.tone}>
                      {followupPill.label}
                    </span>
                  )}
                </>
              );

              return wrapShareSelectable(
                <div key={ev.id} className="pp-thread-turn-group">
                  {followupSwitch && (
                    <EngineSwitchDivider
                      fromProvider={followupSwitch.fromProvider}
                      toProvider={followupSwitch.toProvider}
                      toModel={followupSwitch.toModel}
                      contextMode={followupSwitch.contextMode}
                      isWarmResume={followupSwitch.isWarmResume}
                      returnToProvider={followupSwitch.returnToProvider}
                      sameEngineModelChange={followupSwitch.sameEngineModelChange}
                      fromHasSession={followupSwitch.fromHasSession}
                    />
                  )}
                <article
                  data-turn-task-id={ev.taskId}
                  data-turn-kind={isInterveningFollowupAgent ? "peer" : "owner"}
                  data-ledger-highlighted={Boolean(ev.taskId && highlightedTurnTaskId === ev.taskId) || undefined}
                  className="pp-assistant-msg"
                  aria-label={tr("{name}跟进回复", "{name} follow-up reply", { name: followupAgent?.name ?? tr("负责人", "Lead") })}
                >
                  {followupRun ? (
                    <RunExecutionTrace
                      run={followupRun}
                      plannedSubtasks={plannedGroup}
                      revealPlannedSubtasks={revealPlannedGroup}
                      matterTaskId={matterId}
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
                  {(() => {
                    const showFollowupRecoveryCard = (isFollowupInterrupted || isFollowupFailed)
                      && Boolean(ev.taskId)
                      && (!hasSubsequentConversation || matter.task.waitingMeta?.lockedRuntimeTaskId === ev.taskId)
                      && interactionState === "needs_review";
                    const availableRetryProviders = runtimeProviders.filter((p) => p.available);
                    const singleCommands = !hasSubsequentConversation
                      ? (liveActiveAsyncCommands ?? []).filter((cmd) => (
                          cmd.wakeOnComplete !== false
                          && ((ev.taskId && cmd.taskId === ev.taskId) || (!cmd.taskId && cmd.agentId === (followupAgent?.id ?? owner?.id)))
                        ))
                      : [];
                    const singleSubagents = !hasSubsequentConversation
                      ? (liveActiveAsyncSubagents ?? []).filter((sub) => (
                          sub.wakeOnComplete !== false
                          && ((ev.taskId && sub.taskId === ev.taskId) || (!sub.taskId && sub.agentId === (followupAgent?.id ?? owner?.id)))
                        ))
                      : [];
                    const singleWatches = !hasSubsequentConversation
                      ? (liveActiveWakeupWatches ?? []).filter((w) => (
                          w.status === "active"
                          && ((ev.taskId && w.taskId === ev.taskId) || (!w.taskId && (w.agentId === (followupAgent?.id ?? owner?.id) || w.targetAgentId === (followupAgent?.id ?? owner?.id))))
                        ))
                      : [];
                    const matchedPlan = ev.taskId
                      ? resolveExecutionPlanForTaskIds({
                          taskIds: [ev.taskId],
                          executionPlansByChain: xray?.executionPlansByChain,
                          fallbackMatterPlan: matter.executionPlan,
                        })
                      : undefined;
                    const isLiveOrWaiting = isFollowupActive || singleCommands.length > 0 || singleSubagents.length > 0 || singleWatches.length > 0;
                    return (
                      <>
                        {(matchedPlan || singleCommands.length > 0 || singleSubagents.length > 0 || singleWatches.length > 0) && (
                          <ThreadExecutionProgress
                            plan={matchedPlan}
                            activeCommands={singleCommands}
                            activeSubagents={singleSubagents}
                            activeWatches={singleWatches}
                            live={isLiveOrWaiting}
                            incomplete={isFollowupIncompleteTerminal}
                            liveActionLabel={followupRunSummary?.traceDigest?.activeLabel}
                          />
                        )}
                        {followupBody ? (
                          <div className="pp-assistant-body">
                            <AgentMarkdown
                              text={ev.body}
                              incomplete={isFollowupActive}
                              superseded={hasSubsequentConversation}
                              turnAttachments={ev.taskId ? turnInputAttachmentsByTaskId.get(ev.taskId) : undefined}
                              onOpenLink={onOpenLink}
                            />
                            {isFollowupIncompleteTerminal && !showFollowupRecoveryCard && (
                              <p className="pp-assistant-terminal-note" role="status">
                                {followupError?.trim() || (
                                  isFollowupInterrupted
                                    ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted by an app close or restart. Above is the progress before the interruption.")
                                    : isFollowupStopped
                                      ? tr("已停止。", "Stopped.")
                                      : tr("未能完成，以上为失败前的输出。", "Could not be completed. Above is the output before it failed.")
                                )}
                              </p>
                            )}
                          </div>
                        ) : isFollowupActive && !followupRun ? (
                          isFollowupSwitching ? (
                            <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                              {tr("正在切入你的最新消息…", "Switching to your latest message…")}
                            </div>
                          ) : followupStatus === "queued" ? (
                            <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                              {tr("排队等待开始处理…", "Queued to start…")}
                            </div>
                          ) : (
                            <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                              {tr("正在处理中…", "Processing…")}
                            </div>
                          )
                        ) : isFollowupIncompleteTerminal && !showFollowupRecoveryCard ? (
                          <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                            {followupError?.trim() || (
                              isFollowupStopped
                                ? tr("已停止", "Stopped")
                                : isFollowupFailed
                                  ? tr("未能顺利完成", "Could not complete")
                                  : tr("运行已中断", "Run interrupted")
                            )}
                          </div>
                        ) : null}
                        {showFollowupRecoveryCard && ev.taskId && (
                          <RuntimeRecoveryCard
                            status={isFollowupFailed ? "failed" : "interrupted"}
                            error={followupError}
                            onContinue={() => onRetryTask(ev.taskId!)}
                            availableProviders={availableRetryProviders}
                            currentProviderId={followupRunSummary?.runtimeProviderId ?? matter.task.runtimeProviderId ?? ownerProvider?.id}
                            onRetryWithProvider={onRetryWithRuntime
                              ? (providerId) => onRetryWithRuntime(matter.task.id, providerId)
                              : undefined}
                          />
                        )}
                      </>
                    );
                  })()}
                  {followupArtifacts.length > 0 && (
                    <AgentArtifactList
                      artifacts={followupArtifacts}
                      isActive={isSidebarArtifactActive}
                      onOpenPreview={openArtifactPreview}
                    />
                  )}
                  {renderInlineMatterDocs(entryDocsById.get(entry.id))}
                  {renderInlineTurnWikiReceipts(entry.id)}
                  {(!isFollowupActive || (hasParallelActiveTurns && Boolean(ev.taskId))) && (
                    <div className="pp-assistant-foot">
                      <div className="pp-assistant-actions">
                        {!isFollowupActive && followupBody && (
                          <Tooltip content={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制正文", "Copy text")} placement="up" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="pp-msg-action-btn pp-msg-icon-btn"
                              data-copied={copiedId === ev.id || undefined}
                              aria-label={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制正文", "Copy text")}
                              onClick={() => { void handleCopyText(ev.id, stripProactiveHints(ev.body)); }}
                            >
                              <CopyActionIcon copied={copiedId === ev.id} />
                            </button>
                          )} />
                        )}
                        {isGlobalLobby && onOpenNewTask && !isFollowupActive && followupBody && (() => {
                          let precedingUserText = "";
                          const evIdx = timeline.findIndex((item) => item.id === ev.id);
                          for (let i = evIdx - 1; i >= 0; i -= 1) {
                            const prevEv = timeline[i];
                            if (isBossInstructionItem(prevEv) && prevEv.body?.trim()) {
                              precedingUserText = prevEv.body.trim();
                              break;
                            }
                          }
                          return (
                            <Tooltip content={tr("带这段上下文新建正式任务并持续跟进", "Turn this exchange into a tracked task")} placement="up" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-msg-action-btn pp-lobby-promote-btn"
                                onClick={() => handlePromoteLobbyExchangeToTask(
                                  precedingUserText,
                                  stripProactiveHints(ev.body),
                                )}
                              >
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M5 11 11 5" />
                                  <path d="M6.5 5H11v4.5" />
                                </svg>
                                <span>{tr("转为任务", "Turn into task")}</span>
                              </button>
                            )} />
                          );
                        })()}
                        {!isFollowupActive && canReanswerMatter && (
                          <TurnRuntimeBadge
                            buttonMode="action"
                            provider={followupTurnProvider}
                            modelId={followupRunSummary?.runtimeModel}
                            providers={runtimeProviders}
                            canReanswer
                            disabled={isActiveMatter}
                            onReanswer={onRetryWithRuntime
                              ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
                              : undefined}
                          />
                        )}
                        {isFollowupActive && hasParallelActiveTurns && ev.taskId && (
                          <button
                            type="button"
                            className="pp-xray-mini-btn"
                            disabled={stoppingTaskId === ev.taskId}
                            onClick={() => { void handleStopTask(ev.taskId!); }}
                          >
                            {stoppingTaskId === ev.taskId ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                          </button>
                        )}
                        {!isFollowupActive && isFollowupStopped && ev.taskId && !hasSubsequentConversation && interactionState === "needs_review" && (
                          <button
                            type="button"
                            className="pp-xray-mini-btn"
                            onClick={() => onRetryTask(ev.taskId!)}
                          >
                            {tr("重试", "Retry")}
                          </button>
                        )}
                      </div>
                      {!isFollowupActive && (
                        <div className="pp-msg-meta">
                          <time className="pp-msg-rel-time">{formatThreadTime(followupDisplayAt)}</time>
                          {followupDurationLabel && (
                            <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: followupDurationLabel })}</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </article>
                </div>
              );
            }

            const fromAgent = ev.fromAgentId ? agentsById.get(ev.fromAgentId) : owner;
            const toAgent = ev.toAgentId ? agentsById.get(ev.toAgentId) : undefined;
            const kindMeta = presentation.badge;
            const isSubtaskOrReviewTurn = ev.kind === "subtask_event";
            const isReviewTurn = presentation.turnKind === "review";
            const turnStatus = presentation.taskStatus;
            const isTurnActive = isSubtaskOrReviewTurn && (turnStatus === "queued" || turnStatus === "running");
            const isTurnFailed = isSubtaskOrReviewTurn && turnStatus === "failed";
            const isTurnStopped = isSubtaskOrReviewTurn && turnStatus === "stopped";
            const isTurnInterrupted = isSubtaskOrReviewTurn && turnStatus === "interrupted";
            const isTurnIncompleteTerminal = isTurnFailed || isTurnStopped || isTurnInterrupted;
            const linkedRunSummary = isSubtaskOrReviewTurn && ev.taskId && ev.taskId !== matter.task.id
              ? runsByTask[ev.taskId]
              : undefined;
            const linkedRun = linkedRunSummary ? matterRunSummaryToRun(linkedRunSummary) : undefined;
            const linkedLogs = linkedRunSummary ? logsByRun[linkedRunSummary.runId] : undefined;
            const linkedApprovals = entryApprovalsById.get(entry.id);
            const metaReviewId = typeof ev.metadata?.reviewId === "string" && ev.metadata.reviewId.trim()
              ? ev.metadata.reviewId.trim()
              : (ev.id.startsWith("review:") ? ev.id.slice("review:".length) : undefined);
            const metaRound = typeof ev.metadata?.reviewRound === "number"
              ? ev.metadata.reviewRound
              : (typeof ev.metadata?.round === "number" ? ev.metadata.round : undefined);
            const metaReviewTaskId = typeof ev.metadata?.parentTaskId === "string" && ev.metadata.parentTaskId.trim()
              ? ev.metadata.parentTaskId.trim()
              : ev.taskId;
            const matchingReviewRecord = isReviewTurn
              ? matchReviewForTimelineItem(allMatterReviews, {
                  reviewId: metaReviewId,
                  runId: linkedRunSummary?.runId,
                  taskId: metaReviewTaskId,
                  reviewerAgentId: ev.fromAgentId,
                  round: metaRound,
                })
              : undefined;
            const linkedDurationLabel = linkedRun ? formatRunElapsedDuration(linkedRun, tr) : undefined;
            const rawTurnBody = (ev.body ?? "").trim();
            const bodyText = isSubtaskOrReviewTurn ? rawTurnBody : (rawTurnBody || ev.title);
            const turnError = typeof ev.metadata?.error === "string" ? ev.metadata.error : linkedRunSummary?.error;
            const turnDisplayAt = typeof ev.metadata?.displayAt === "number" ? ev.metadata.displayAt : ev.at;
            const turnScene: PartnerCompanionScene = !isSubtaskOrReviewTurn
              ? "idle"
              : turnStatus === "queued"
                ? "thinking"
                : turnStatus === "running"
                  ? (rawTurnBody ? "responding" : "tooling")
                  : isTurnFailed
                    ? "failed"
                    : isTurnStopped || isTurnInterrupted
                      ? "interrupted"
                      : "idle";
            const linkedArtifacts = dedupeTurnArtifacts(
              (ev.artifactIds ?? [])
                .map((id) => artifactsById.get(id))
                .filter((a): a is Artifact => Boolean(a)),
              { replyText: bodyText || ev.title, matterDocs },
            );
            const showTrace = Boolean(
              linkedRun && (
                isTurnActive
                || linkedRun.tools.length > 0
                || (linkedRun.thinking?.length ?? 0) > 0
                || (linkedRun.traceCount ?? 0) > 0
                || (linkedRun.cliLogCount ?? 0) > 0
                || (linkedApprovals?.length ?? 0) > 0
              ),
            );
            const normalizedItemTitle = (ev.title ?? "").trim();
            const isRelayTurn = typeof ev.metadata?.relayIntent === "string" && ev.metadata.relayIntent.length > 0;
            const redundantReviewTitle = isReviewTurn && (
              normalizedItemTitle === `独立复核：${matter.task.title}`.trim()
              || normalizedItemTitle === `检查成果：${matter.task.title}`.trim()
            );
            const showItemTitle = Boolean(
              normalizedItemTitle
              && normalizedItemTitle !== bodyText
              && !redundantReviewTitle
              && !isRelayTurn
              && (isSubtaskOrReviewTurn || Boolean(ev.body)),
            );
            const isStoppingThisTurn = Boolean(ev.taskId && stoppingTaskId === ev.taskId);
            const actorTurnProvider = resolveTurnProvider(
              linkedRunSummary?.runtimeProviderId ?? (typeof ev.metadata?.relayToProviderId === "string" ? ev.metadata.relayToProviderId : undefined),
              providersById,
              fromAgent,
            );
            if (isSubtaskOrReviewTurn && (presentation.plannedSubtask || isDelegatedCrossEngineTurn(ev))) {
              const returnProvId = typeof ev.metadata?.returnToProviderId === "string" ? ev.metadata.returnToProviderId : undefined;
              const returnProv = returnProvId ? providersById.get(returnProvId) : undefined;
              const availableRetryProviders = runtimeProviders.filter((p) => p.available);
              const showTurnRecovery = (isTurnInterrupted || isTurnFailed)
                && Boolean(ev.taskId)
                && !hasSubsequentConversationAfter(threadModel.entries, entryIndex)
                && interactionState === "needs_review";
              return wrapShareSelectable(
                <CrossEngineSubagentCard
                  key={ev.id}
                  taskId={ev.taskId}
                  entryId={entry.id}
                  provider={actorTurnProvider}
                  modelId={linkedRunSummary?.runtimeModel ?? (typeof ev.metadata?.relayToModel === "string" ? ev.metadata.relayToModel : undefined)}
                  returnToProvider={returnProv}
                  status={turnStatus ?? "completed"}
                  title={normalizedItemTitle}
                  plannedSubtask={presentation.plannedSubtask}
                  bodyText={bodyText}
                  rawCopyText={stripProactiveHints(bodyText)}
                  errorText={turnError}
                  startedAt={linkedRunSummary?.startedAt ?? ev.at}
                  finishedAt={linkedRunSummary?.finishedAt ?? turnDisplayAt}
                  matterRun={linkedRunSummary}
                  run={showTrace ? linkedRun : undefined}
                  matterTaskId={matterId}
                  cliLogs={linkedLogs}
                  approvals={linkedApprovals}
                  artifacts={linkedArtifacts}
                  inlineDocs={renderInlineMatterDocs(entryDocsById.get(entry.id))}
                  wikiReceipts={renderInlineTurnWikiReceipts(entry.id)}
                  agent={fromAgent}
                  availableRetryProviders={availableRetryProviders}
                  ownerProviderId={ownerProvider?.id}
                  showRecoveryCard={showTurnRecovery}
                  hasSubsequentConversation={hasSubsequentConversationAfter(threadModel.entries, entryIndex)}
                  isSidebarArtifactActive={isSidebarArtifactActive}
                  copied={copiedId === ev.id}
                  stopping={isStoppingThisTurn}
                  canStop={Boolean(isTurnActive && ev.taskId)}
                  canRetry={Boolean(isTurnStopped && ev.taskId)}
                  highlighted={Boolean(ev.taskId && highlightedTurnTaskId === ev.taskId)}
                  onCopy={bodyText ? () => { void handleCopyText(ev.id, stripProactiveHints(bodyText)); } : undefined}
                  onStop={ev.taskId ? () => { void handleStopTask(ev.taskId!); } : undefined}
                  onRetry={ev.taskId ? () => onRetryTask(ev.taskId!) : undefined}
                  onRetryWithProvider={!presentation.plannedSubtask && onRetryWithRuntime
                    ? (providerId) => onRetryWithRuntime(matter.task.id, providerId)
                    : undefined}
                  onLoadLogs={onLoadLogs}
                  onOpenLink={onOpenLink}
                  onPreviewArtifact={openArtifactPreview}
                  onPreviewToolImage={setPreviewToolImage}
                />,
              );
            }
            const actorSwitch = engineSwitchByEntryId.get(entry.id);
            const actorHeader = (
              <>
                <TurnAvatarWithEngine
                  agent={fromAgent}
                  size="md"
                  animated={isTurnActive}
                  scene={turnScene}
                  fallbackLabel="AI"
                  matterRun={linkedRunSummary}
                  status={isTurnActive ? "running" : turnStatus === "failed" ? "failed" : turnStatus === "stopped" ? "stopped" : turnStatus === "interrupted" ? "interrupted" : "completed"}
                  startedAt={linkedRunSummary?.startedAt ?? ev.at}
                  provider={isSubtaskOrReviewTurn ? actorTurnProvider : undefined}
                  modelId={linkedRunSummary?.runtimeModel}
                  reasoningEffort={linkedRunSummary?.reasoningEffort}
                  providers={runtimeProviders}
                  canReanswer={isSubtaskOrReviewTurn && canReanswerMatter && !isTurnActive}
                  disabled={isActiveMatter}
                  onReanswer={onRetryWithRuntime
                    ? (providerId, opts) => onRetryWithRuntime(matter.task.id, providerId, opts)
                    : undefined}
                />
                {toAgent && toAgent.id !== fromAgent?.id && (
                  <span className="pp-thread-to-chip">→ {toAgent.name}</span>
                )}
                {kindMeta && (
                  <span className="pp-handoff-kind-pill" data-tone={kindMeta.tone}>
                    {kindMeta.label}
                  </span>
                )}
              </>
            );
            return wrapShareSelectable(
              <div key={ev.id} className="pp-thread-turn-group">
                {actorSwitch && (
                  <EngineSwitchDivider
                    fromProvider={actorSwitch.fromProvider}
                    toProvider={actorSwitch.toProvider}
                    toModel={actorSwitch.toModel}
                    contextMode={actorSwitch.contextMode}
                    isWarmResume={actorSwitch.isWarmResume}
                    returnToProvider={actorSwitch.returnToProvider}
                    sameEngineModelChange={actorSwitch.sameEngineModelChange}
                    fromHasSession={actorSwitch.fromHasSession}
                  />
                )}
              <article
                data-turn-task-id={ev.taskId}
                data-turn-kind={isReviewTurn ? "review" : isSubtaskOrReviewTurn ? "subtask" : "peer"}
                data-ledger-highlighted={Boolean(ev.taskId && highlightedTurnTaskId === ev.taskId) || undefined}
                className="pp-assistant-msg"
                aria-label={fromAgent?.name ?? tr("伙伴", "Partner")}
              >
                {showTrace && linkedRun ? (
                  <RunExecutionTrace
                    run={linkedRun}
                    matterTaskId={matterId}
                    cliLogs={linkedLogs}
                    approvals={linkedApprovals}
                    finalReplyText={bodyText || undefined}
                    hasVisibleReply={Boolean(bodyText)}
                    onLoadLogs={onLoadLogs}
                    onOpenLink={onOpenLink}
                    onPreviewArtifact={openArtifactPreview}
                    onPreviewToolImage={setPreviewToolImage}
                    headerLeading={actorHeader}
                  />
                ) : (
                  <div className="pp-assistant-header">{actorHeader}</div>
                )}
                {showItemTitle && (
                  <div className="pp-thread-item-title">{normalizedItemTitle}</div>
                )}
                {bodyText ? (
                  <div className="pp-assistant-body">
                    <AgentMarkdown
                      text={bodyText}
                      incomplete={isTurnActive}
                      superseded={hasSubsequentConversationAfter(threadModel.entries, entryIndex)}
                      onOpenLink={onOpenLink}
                    />
                    {isTurnIncompleteTerminal && (
                      <p className="pp-assistant-terminal-note" role="status">
                        {turnError?.trim() || (
                          isTurnInterrupted
                            ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted by an app close or restart. Above is the progress before the interruption.")
                            : isTurnStopped
                              ? tr("已停止。", "Stopped.")
                              : tr("未能完成，以上为失败前的输出。", "Could not be completed. Above is the output before it failed.")
                        )}
                      </p>
                    )}
                  </div>
                ) : isTurnActive && !showTrace ? (
                  <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                    {turnStatus === "queued" ? tr("排队等待开始处理…", "Queued to start…") : tr("正在处理中…", "Processing…")}
                  </div>
                ) : isTurnIncompleteTerminal ? (
                  <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                    {turnError?.trim() || (
                      isTurnStopped
                        ? tr("已停止", "Stopped")
                        : isTurnFailed
                          ? tr("未能顺利完成", "Could not complete")
                          : tr("运行已中断", "Run interrupted")
                    )}
                  </div>
                ) : null}
                {linkedArtifacts.length > 0 && (
                  isSubtaskOrReviewTurn ? (
                    <AgentArtifactList
                      artifacts={linkedArtifacts}
                      isActive={isSidebarArtifactActive}
                      onOpenPreview={openArtifactPreview}
                    />
                  ) : (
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
                  )
                )}
                {renderInlineMatterDocs(entryDocsById.get(entry.id))}
                {renderInlineTurnWikiReceipts(entry.id)}
                {isReviewTurn && !isTurnActive && matchingReviewRecord && matterId && (
                  <ReviewVerdictActionBar
                    key={matchingReviewRecord.id}
                    matterId={matterId}
                    review={matchingReviewRecord}
                    reviewer={fromAgent}
                    latestFollowupCreatedAt={latestFollowupCreatedAt}
                    onAction={handleReviewVerdictAction}
                  />
                )}
                {(!isTurnActive || (hasParallelActiveTurns && Boolean(ev.taskId))) && (
                  <div className="pp-assistant-foot">
                    <div className="pp-assistant-actions">
                      {!isTurnActive && bodyText && (
                        <Tooltip content={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制", "Copy")} placement="up" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            data-copied={copiedId === ev.id || undefined}
                            aria-label={copiedId === ev.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                            onClick={() => { void handleCopyText(ev.id, stripProactiveHints(bodyText)); }}
                          >
                            <CopyActionIcon copied={copiedId === ev.id} />
                          </button>
                        )} />
                      )}
                      {isGlobalLobby && onOpenNewTask && !isTurnActive && bodyText && (() => {
                        let precedingUserText = "";
                        const evIdx = timeline.findIndex((item) => item.id === ev.id);
                        for (let i = evIdx - 1; i >= 0; i -= 1) {
                          const prevEv = timeline[i];
                          if (isBossInstructionItem(prevEv) && prevEv.body?.trim()) {
                            precedingUserText = prevEv.body.trim();
                            break;
                          }
                        }
                        return (
                          <Tooltip content={tr("带这段上下文新建正式任务并持续跟进", "Turn this exchange into a tracked task")} placement="up" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="pp-msg-action-btn pp-lobby-promote-btn"
                              onClick={() => handlePromoteLobbyExchangeToTask(
                                precedingUserText,
                                stripProactiveHints(bodyText),
                              )}
                            >
                              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M5 11 11 5" />
                                <path d="M6.5 5H11v4.5" />
                              </svg>
                              <span>{tr("转为任务", "Turn into task")}</span>
                            </button>
                          )} />
                        );
                      })()}
                      {isTurnActive && hasParallelActiveTurns && ev.taskId && (
                        <button
                          type="button"
                          className="pp-xray-mini-btn"
                          disabled={isStoppingThisTurn}
                          onClick={() => { void handleStopTask(ev.taskId!); }}
                        >
                          {isStoppingThisTurn ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                        </button>
                      )}
                      {!isTurnActive && isTurnIncompleteTerminal && ev.taskId && (
                        <button
                          type="button"
                          className="pp-xray-mini-btn"
                          onClick={() => onRetryTask(ev.taskId!)}
                        >
                          {tr("重试", "Retry")}
                        </button>
                      )}
                    </div>
                    {!isTurnActive && (
                      <div className="pp-msg-meta">
                        <time className="pp-msg-rel-time">{formatThreadTime(turnDisplayAt)}</time>
                        {linkedDurationLabel && (
                          <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: linkedDurationLabel })}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </article>
              </div>
            );
          }}
          </VirtualThread>
          {isRootCompleted && !isActiveMatter && !canStopCurrentTurn && !instructing
            && (interactionState === "closed" || interactionState === "needs_review")
            && !pendingDecisions.length && !matter.pendingDecisionCount
            && !triggerReview && !scheduleReview && (
            matter.task.orgId && (matter.task.automationSource?.kind==="watcher" || matter.task.automationSource?.kind==="signal_flow")
            ? !focusedApprovalId && jumpState==="none" && !hasRunningSubtask && !hasRunningTurn &&
              <TriggerInsight key={matter.task.id} orgId={matter.task.orgId} taskId={matter.task.id}
                kind={matter.task.automationSource.kind} id={matter.task.automationSource.ruleId}
                stamp={matter.lastDeliveredAt ?? matter.task.runId} onChanged={()=>onRefresh(matter.task.id)}/>
            : !matter.signalOrigin && (!matter.task.automationSource || !!matter.task.scheduleId) && <ProactiveHelp stream={threadScroll.streamEl} key={[matter.task.id, matter.lastDeliveredAt ?? matter.task.runId,
                matterDocsForSidebar.filter(doc => doc.docKey.startsWith("history-")).length].join(":")}
              orgId={matter.task.orgId} taskId={matter.task.id} />
          )}
          </div>
        </div>
        {threadHistoryReady ? (
          <ConversationNavigator
            key={matter.task.id}
            turns={navigationTurns}
            loadedTurns={matterTurns.turns}
            scroll={threadScroll}
            virtual
            onRequestTurn={navigation || navigationTurns.length > 1
              ? (taskId) => setHistoryTarget({ matterId: matter.task.id, taskId, kind: "prompt" }) : undefined}
          />
        ) : (
          <div className="pp-task-thread-loading">
            <AgentLoading label={tr("正在读取对话记录…", "Loading conversation history…")} />
          </div>
        )}
        {threadHistoryReady && threadScroll.showLatest && (
          <ScrollToBottomButton onClick={() => threadScroll.scrollToBottom("instant")} />
        )}
        <ConversationSelectionQuoteBar
          container={threadScroll.streamEl}
          disabled={!threadHistoryReady || shareSelectMode}
          primaryAction={{
            label: tr("引用", "Quote"),
            shortcutKey: "L",
            onSelect: (quotedText) => {
              setInstructionDraft((prev) => addAgentDraftQuote(prev, { text: quotedText }));
              requestAnimationFrame(() => {
                applyPrefillFocusToComposer(composerRef.current, instructionDraftStore.getSnapshot().text.length);
              });
            },
          }}
          secondaryAction={!embedded && taskSideChatExt.extension ? {
            label: tr("侧边提问", "Side Question"),
            shortcutKey: "E",
            onSelect: handleQuoteSelectionToSideChat,
          } : undefined}
        />
      </div>

      {triggerReview && triggerReview.taskId===matterId && matter.task.orgId && <TriggerRevision
        key={triggerReview.request?.draft.requestId ?? matterId}
        target={{orgId:matter.task.orgId,taskId:triggerReview.taskId}} plan={triggerReview.request?.plan}
        onClose={()=>setTriggerReview(undefined)}
        onChanged={()=>{
          if (triggerReview.request) composerDraftCache.clearIfRequestMatches(matterDraftKey(triggerReview.taskId),triggerReview.request.draft.requestId);
          setWorkspaceRefreshSeq(n=>n+1);
          onRefresh(triggerReview.taskId);
        }}
        sendMessage={triggerReview.request?async()=>{
          await onInstructMatter(triggerReview.taskId,triggerReview.request!.text,[],"queue");
          composerDraftCache.clearIfRequestMatches(matterDraftKey(triggerReview.taskId),triggerReview.request!.draft.requestId);
        }:undefined}
      />}
      {scheduleReview && scheduleReview.taskId===matterId && <Modal open
        className="pp-org-modal sr-modal" title={tr("调整「{name}」","Update {name}",{name:scheduleReview.plan.title})}
        onCancel={()=>{if(!reviewBusy)setScheduleReview(undefined);}}>
        <ScheduleRevision key={scheduleReview.draft.requestId}
          id={scheduleReview.plan.id} orgId={scheduleReview.orgId} proposal={scheduleReview.plan}
          onClose={()=>setScheduleReview(undefined)} onBusy={setReviewBusy} busy={reviewBusy}
          onTitle={title=>setScheduleReview(r=>r && r.plan.title!==title ? {...r,plan:{...r.plan,title}} : r)}
          onChanged={()=>{
            composerDraftCache.clearIfRequestMatches(matterDraftKey(scheduleReview.taskId),scheduleReview.draft.requestId);
            scheduleActions?.saved();
          }}
          alternative={<button type="button" disabled={reviewBusy} onClick={async()=>{
            setReviewBusy(true);setReviewError("");
            try {
              await onInstructMatter(scheduleReview.taskId,scheduleReview.text,[],"queue");
              composerDraftCache.clearIfRequestMatches(matterDraftKey(scheduleReview.taskId),scheduleReview.draft.requestId);
              setScheduleReview(undefined);
            } catch(e){setReviewError(String(e));} finally{setReviewBusy(false);}
          }}>{tr("作为消息发送","Send as message")}</button>}
        />
        {reviewError && <div className="pd-error" role="alert">{reviewError}</div>}
      </Modal>}

      {/* Pinned Thread Composer */}
      <div className="pp-task-thread-composer">
        {embedded && toolConversationActions}
        <StagedActionsPanel
          className="pp-matter-staged-panel"
          matterId={matter.task.id}
          compact={embedded}
          refreshSeq={workspaceRefreshSeq}
          onOpenLink={onOpenLink}
          onChanged={() => {
            setWorkspaceRefreshSeq((n) => n + 1);
            onRefresh(matter.task.id);
          }}
        />
        <WorkspaceDiffPanel
          className="pp-matter-diff-panel"
          taskId={matter.task.id}
          refreshSeq={workspaceRefreshSeq}
          compact={embedded}
          collapsible
          defaultCollapsed
          pluginActions={workspacePlugins.diffActions}
          onTriggerPluginAction={(act, info) => {
            void workspacePlugins.triggerContextAction(act, {
              ...(info.workspacePath ? { cwd: info.workspacePath } : {}),
              hasConflicts: info.hasConflicts,
            });
          }}
          onApplied={() => {
            setWorkspaceRefreshSeq((n) => n + 1);
            onRefresh(matter.task.id);
          }}
        />
        <CapabilityDock key={matter.task.id} workspace={taskCapabilities} onOpenTab={(tabId) => openTaskBrowserTab(tabId)} />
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
            contextTitle={matter.task.title}
            showAgentBadge
          />
        )}
        {activeAsyncSubagents.length > 0 && (
          <ActiveAsyncSubagentDock
            className="pp-matter-async-dock"
            subagents={activeAsyncSubagents}
            onCancelSubagent={async (jobId) => {
              if (onCancelAsyncSubagent) {
                await onCancelAsyncSubagent(jobId, matter.task.id);
              } else {
                await callMatterRpc("async_subagent_cancel", { jobId });
                onRefresh(matter.task.id);
              }
            }}
            onFetchStatus={onFetchAsyncSubagentStatus
              ?? ((jobId) => callMatterRpc<AsyncSubagentInspectSnapshot | null>("async_subagent_status", { jobId }))}
          />
        )}
        {activeAsyncCommands.length > 0 && (
          <ActiveAsyncCommandDock
            className="pp-matter-async-dock"
            commands={activeAsyncCommands}
            partnerName={owner?.name}
            pluginActions={workspacePlugins.asyncCommandActions}
            onTriggerPluginAction={(act, cmd) => {
              void workspacePlugins.triggerContextAction(act, {
                jobId: cmd.jobId,
                label: cmd.label,
                command: cmd.command,
                cwd: cmd.cwd,
                logPath: cmd.logPath,
              });
            }}
            onCancelCommand={async (jobId) => {
              if (onCancelAsyncCommand) {
                await onCancelAsyncCommand(jobId, matter.task.id);
              } else {
                await callMatterRpc("async_command_cancel", { jobId });
                onRefresh(matter.task.id);
              }
            }}
            onFetchStatus={onFetchAsyncCommandStatus
              ?? ((jobId) => callMatterRpc<AsyncCommandInspectSnapshot | null>("async_command_status", {
                jobId, tailChars: 4_000,
              }))}
          />
        )}
        {canFoldQuietParallelSquad && (
          <QuietParallelSquadCard
            subtasks={liveParallelSubtasks}
            agentsById={agentsById}
            providersById={providersById}
            expanded={squadProcessExpanded}
            showRowsWhenExpanded={true}
            onToggleExpand={() => setSquadProcessExpanded((v) => !v)}
            onSelectSubtask={(subtaskId) => {
              setSquadProcessExpanded(true);
              setHistoryTarget({ matterId: matter.task.id, taskId: subtaskId, kind: "turn" });
            }}
          />
        )}
        {learningReceipts.length > 0 && (
          <LearningReceiptStrip
            receipts={learningReceipts}
            onUndo={handleUndoLearningReceipt}
          />
        )}
        {activeWakeupWatches.length > 0 && (
          <ActiveWakeupWatchDock
            className="pp-matter-async-dock"
            watches={activeWakeupWatches}
            partnerName={owner?.name}
            onCancelWatch={async (watchId, triggerId) => {
              if (onCancelWakeupWatch) {
                await onCancelWakeupWatch(watchId, matter.task.id, triggerId);
              } else {
                await callMatterRpc("wakeup_watch_cancel", { watchId, ...(triggerId ? { triggerId } : {}) });
                onRefresh(matter.task.id);
              }
            }}
            onCheckWatchNow={async (watchId, triggerId) => {
              if (onCheckWakeupWatchNow) {
                return onCheckWakeupWatchNow(watchId, matter.task.id, triggerId);
              }
              const res = await callMatterRpc<WakeupWatchCheckNowResponse | null>("wakeup_watch_check_now", {
                watchId, ...(triggerId ? { triggerId } : {}),
              });
              onRefresh(matter.task.id);
              return res;
            }}
            onTriggerWatchNow={async (watchId) => {
              if (onTriggerWakeupWatchNow) {
                await onTriggerWakeupWatchNow(watchId, matter.task.id);
              } else {
                await callMatterRpc("wakeup_watch_trigger_now", { watchId });
                onRefresh(matter.task.id);
              }
            }}
          />
        )}
        {queueDock.queuedItems.length > 0 && (
          <ComposerQueueTray
            className="pp-matter-queue-tray"
            items={queueDock.queuedItems}
            agentsById={agentsById}
            busyTaskId={busyFollowupId}
            onPrioritize={onPrioritizeFollowup ? handlePrioritizeFollowup : undefined}
            onCancel={onCancelFollowup ? handleCancelFollowup : undefined}
            onEditItem={onCancelFollowup ? handleEditQueuedFollowup : undefined}
            onOpenPreview={openArtifactPreview}
          />
        )}
        {(() => {
          const composerStateTone: "waiting" | "closed" | "cancelled" | undefined = interactionState === "waiting"
            ? "waiting"
            : interactionState === "closed"
              ? (matter.matterPhase === "cancelled" ? "cancelled" : "closed")
              : undefined;
          const hasCustomWaitingCondition = Boolean(
            matter.waitingMeta?.wakeAt
            || (matter.waitingMeta?.waitForMatterIds && matter.waitingMeta.waitForMatterIds.length > 0)
            || matter.waitingMeta?.reason?.trim(),
          );
          const waitingSummaryText = interactionState === "waiting"
            ? formatWaitingSummary(matter.waitingMeta, allMattersById)
            : "";
          const composerHintText = composerStateTone === "waiting"
            ? (hasCustomWaitingCondition && waitingSummaryText && waitingSummaryText !== "已搁置，等待后续继续"
                ? tr(
                    "{summary} · 直接发送将自动解除搁置并推进",
                    "{summary} · Sending a message will automatically unshelve and resume",
                    { summary: waitingSummaryText },
                  )
                : tr(
                    "直接发送消息将自动解除搁置并继续推进",
                    "Sending a message will automatically unshelve and resume",
                  ))
            : composerStateTone === "cancelled"
              ? tr(
                  "直接发送消息将自动重新打开并继续推进",
                  "Sending a message will automatically reopen and resume",
                )
              : composerStateTone === "closed"
                ? tr(
                    "直接发送消息将自动重新打开并继续推进",
                    "Sending a message will automatically reopen and resume",
                  )
                : "";
          const composerStatusBanner = composerStateTone ? (
            <div
              className="pp-composer-state-strip"
              data-tone={composerStateTone}
              role="status"
            >
              <div className="pp-composer-state-main">
                <span className="pp-composer-state-badge" data-tone={composerStateTone}>
                  {composerStateTone === "waiting" ? (
                    <PauseCircleGlyph size={11.5} />
                  ) : composerStateTone === "closed" ? (
                    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="5.8" />
                      <path d="M5.4 8.2 7.2 10l3.5-3.7" />
                    </svg>
                  ) : (
                    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="5.8" />
                      <path d="M5.5 8h5" />
                    </svg>
                  )}
                  <span>
                    {composerStateTone === "waiting" ? tr("已搁置", "Shelved") : composerStateTone === "cancelled" ? tr("已终止", "Terminated") : tr("已完成", "Completed")}
                  </span>
                </span>
                <span className="pp-composer-state-hint" title={composerHintText}>
                  {composerHintText}
                </span>
              </div>
              <div className="pp-composer-state-actions">
                {composerStateTone === "waiting" && onRequestWait && (
                  <button
                    type="button"
                    className="pp-composer-state-action"
                    disabled={instructing}
                    onClick={() => onRequestWait(matter)}
                  >
                    {hasCustomWaitingCondition ? tr("修改条件", "Edit conditions") : tr("设置条件", "Set conditions")}
                  </button>
                )}
                {onSetDisposition && (
                  <button
                    type="button"
                    className="pp-composer-state-action"
                    disabled={instructing}
                    aria-haspopup="dialog"
                    onClick={(e) => {
                      openActionConfirm(composerStateTone === "waiting" ? "resume" : "reopen", e.currentTarget);
                    }}
                  >
                    {composerStateTone === "waiting" ? tr("恢复", "Resume") : tr("重新打开", "Reopen")}
                  </button>
                )}
              </div>
            </div>
          ) : undefined;
          const activePeerNames = groupRoster.activePeerMembers
            .slice(0, 2)
            .map((m) => m.agent.name)
            .join(isEn ? ", " : "、");
          const ownerLabel = owner?.name ?? tr("我的伙伴", "My Partner");
          const activeSubagentEngines = (matter.activeAsyncSubagents ?? [])
            .slice(0, 2)
            .map((s) => s.providerName)
            .join(isEn ? ", " : "、");
          const idlePlaceholder = activeSubagentEngines
            ? tr(
                "等待 {engines} 子代理返回 · 可随时补充说明或提出新要求…",
                "Waiting for {engines} sub-agent · Add instructions or follow up anytime…",
                { engines: activeSubagentEngines },
              )
            : activePeerNames
              ? tr(
                  "{names} 工作中 · 可随时补充说明或提出新要求…",
                  "{names} working · Add instructions or follow up anytime…",
                  { names: activePeerNames },
                )
              : isGlobalLobby
                ? tr(
                  "直接问一句，或粘贴内容翻译、润色、整理…",
                  "Ask anything, or paste text to translate, polish, or look up…",
                )
                : tr(
                  "发消息或补充要求，@ 可引用文件、空间或技能…",
                  "Send a message or follow up, type @ to reference files, spaces, or skills…",
                );
          const showComposerShelve = !isGlobalLobby && !embedded && !composerStateTone && canShelveMatter(interactionState) && Boolean(onSetDisposition);
          const showComposerComplete = !isGlobalLobby && !embedded && !composerStateTone && canMarkMatterComplete(interactionState) && Boolean(onSetDisposition);
          const hasComposerLifecycleActions = showComposerShelve || showComposerComplete;
          const lastInstruction=showComposerComplete && matter.task.automationSource
            ? timeline.filter(isBossInstructionItem).at(-1) : undefined;
          const lastHandoff=lastInstruction?.metadata?.triggerKind==="trigger_handoff"
            ? lastInstruction.toAgentId : undefined;
          const routingStripNode = (
            <MatterComposerRoutingStrip
              draftStore={instructionDraftStore}
              agents={activeMentionAgents}
              ownerId={owner?.id ?? matter.ownerAgentId}
              ownerName={ownerLabel}
              skipMentionRouting={skipMentionRouting}
              onToggleSkipMentionRouting={() => setSkipMentionRouting((v) => !v)}
            />
          );
          const automationSource = matter.task.automationSource
            ?? (matter.task.scheduleId ? { kind: "schedule" as const, ruleId: matter.task.scheduleId } : undefined);
          const automationOrigin = !matter.signalOrigin && automationSource
            ? (matter.automationOrigin ?? {
              kind: automationSource.kind,
              ruleId: automationSource.ruleId,
              triggeredAt: matter.task.scheduledAt ?? matter.task.createdAt,
            })
            : undefined;
          const hasTriggerSource = Boolean(matter.signalOrigin || automationOrigin);
          const openTriggerRule = (() => {
            if (matter.signalOrigin) {
              return automationSource?.kind === "signal_flow" && matter.task.orgId && isTauri()
                ? () => setTriggerReview({ taskId: matter.task.id })
                : undefined;
            }
            if (!automationOrigin || automationOrigin.ruleDeleted) return undefined;
            if (automationOrigin.kind === "schedule") {
              return scheduleActions?.editSchedule
                ? () => scheduleActions.editSchedule?.(automationOrigin.ruleId)
                : undefined;
            }
            if (automationOrigin.kind === "github_watcher") {
              return scheduleActions?.editTrigger
                ? () => scheduleActions.editTrigger?.("github_watcher", automationOrigin.ruleId)
                : undefined;
            }
            if (matter.task.orgId && isTauri()) {
              return () => setTriggerReview({ taskId: matter.task.id });
            }
            const triggerKind = automationOrigin.kind;
            const triggerRuleId = automationOrigin.ruleId;
            return scheduleActions?.editTrigger
              ? () => scheduleActions.editTrigger?.(triggerKind, triggerRuleId)
              : undefined;
          })();
          const openTriggerHistory = (() => {
            if (matter.signalOrigin || !automationOrigin || automationOrigin.ruleDeleted || !scheduleActions?.open) return undefined;
            if (automationOrigin.kind === "schedule" || automationOrigin.kind === "watcher") {
              return () => scheduleActions.open(automationOrigin.kind as "schedule" | "watcher", automationOrigin.ruleId);
            }
            return undefined;
          })();
          return shareSelectMode ? (
            <ConversationShareSelectBar
              selectedCount={validShareSelectedCount}
              totalCount={allShareMsgIds.length}
              hasLatestPreset={latestShareMsgIds.length > 0 && latestShareMsgIds.length < allShareMsgIds.length}
              onSelectAll={() => setShareSelectedIds(allShareMsgIds)}
              onSelectLatest={() => setShareSelectedIds(latestShareMsgIds)}
              onClear={() => setShareSelectedIds([])}
              onCancel={() => setShareSelectMode(false)}
              onConfirm={confirmShareSelection}
            />
          ) : (
        <>
          {hasComposerLifecycleActions || hasTriggerSource ? (
            <div className="pp-composer-top-rail" data-has-source={hasTriggerSource || undefined}>
              {hasTriggerSource && (
                <MatterTriggerSource
                  key={matter.task.id}
                  origin={matter.signalOrigin}
                  automation={automationOrigin}
                  fallbackTitle={matter.task.title}
                  placement="up"
                  onOpenLink={onOpenLink}
                  onOpenRule={openTriggerRule}
                  onOpenHistory={openTriggerHistory}
                  onChanged={() => {
                    setWorkspaceRefreshSeq((n) => n + 1);
                    onRefresh(matter.task.id);
                  }}
                />
              )}
              <div className="pp-composer-top-rail-leading">
                {routingStripNode}
              </div>
              {hasComposerLifecycleActions && (
                <div className="pp-composer-lifecycle-actions" role="group" aria-label={tr("任务状态操作", "Task status actions")}>
                  {showComposerComplete && owner && matter.task.orgId && matter.task.runId && isTauri() &&
                    (matter.task.automationSource?.kind==="watcher" || matter.task.automationSource?.kind==="signal_flow") &&
                    !matter.task.automationSource.ruleId.startsWith("flow:plugin:") && isRootCompleted &&
                    !isActiveMatter && !hasRunningSubtask && !hasRunningTurn && !canStopCurrentTurn &&
                    !instructing && !pendingDecisions.length && !matter.pendingDecisionCount &&
                    <TriggerHandoff key={matter.task.id} task={matter.task} agents={activeMentionAgents}
                      owner={owner} previousRecipient={lastHandoff} onRefresh={onRefresh}/>}
                  {showComposerShelve && (
                    <button
                      type="button"
                      className="pp-composer-lifecycle-btn"
                      data-action="shelve"
                      data-open={actionConfirm?.kind === "shelve" || undefined}
                      aria-haspopup="dialog"
                      aria-expanded={actionConfirm?.kind === "shelve"}
                      disabled={instructing}
                      onClick={(e) => { openActionConfirm("shelve", e.currentTarget); }}
                    >
                      <PauseCircleGlyph size={12} />
                      <span>{tr("搁置", "Shelve")}</span>
                    </button>
                  )}
                  {showComposerComplete && (
                    <button
                      type="button"
                      className="pp-composer-lifecycle-btn"
                      data-action="complete"
                      data-open={actionConfirm?.kind === "complete" || undefined}
                      aria-haspopup="dialog"
                      aria-expanded={actionConfirm?.kind === "complete"}
                      disabled={instructing}
                      onClick={(e) => { openActionConfirm("complete", e.currentTarget); }}
                    >
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m3.5 8.5 3 3 6-6.5" />
                      </svg>
                      <span>{tr("标记完成", "Mark complete")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : routingStripNode}
        <IsolatedAgentComposer
          className="pp-matter-composer"
          browserScopeId={matterId ? "task:" + matterId : undefined}
          returnOrgId={matter?.task.orgId}
          currentAgentId={owner?.id}
          composer={composerRef}
          draftStore={instructionDraftStore}
          workbenchContext={instructionContext.menu}
          stateTone={composerStateTone}
          statusBanner={composerStatusBanner}
          leadingAction={(onSelectSafetyMode || onSelectRuntime) ? (() => {
            const currentSpace = matter?.task.projectId
              ? projects.find((p) => p.id === matter.task.projectId) ?? null
              : null;
            const currentRuntimeValue: RuntimeSelectionValue = runtimeOverride ?? {
              runtimeProviderId: matter?.task.runtimeProviderId ?? null,
              runtimeModel: matter?.task.runtimeModel ?? null,
              reasoningEffort: matter?.task.reasoningEffort ?? null,
            };
            const effectiveRuntime = resolveRuntimeInheritance({
              providers: runtimeProviders,
              override: currentRuntimeValue,
              space: currentSpace,
              partner: owner ?? null,
            });
            return (
              <div className="pp-composer-leading-group">
                {onSelectSafetyMode && (
                  <ExecutionSafetyModePicker
                    mode={safetyOverrideMode}
                    lockedReadonly={owner?.executionSafetyMode === "readonly"}
                    scopeLabel={tr("当前任务", "Current task")}
                    provider={effectiveRuntime.effectiveProvider ?? ownerProvider}
                    disabled={instructing}
                    onSelectMode={onSelectSafetyMode}
                    onResetToDefault={onResetSafetyMode}
                  />
                )}
                {onSelectRuntime && runtimeProviders.length > 0 && (
                  <ComposerRuntimePicker
                    providers={runtimeProviders}
                    value={currentRuntimeValue}
                    pinSelectedModel
                    space={currentSpace}
                    partner={owner ?? null}
                    scopeLabel={tr("当前任务", "Current task")}
                    disabled={instructing}
                    onChange={onSelectRuntime}
                    onResetToDefault={onResetRuntime}
                    onOpenRuntimeSettings={onOpenRuntimeSettings}
                  />
                )}
              </div>
            );
          })() : undefined}
          mentionAgents={[]}
          mentionPartnerMap={agentsById}
          slashCommands={matterSlashCommands}
          playbooks={playbooks}
          projects={projects}
          activeProjectId={matter?.task.projectId}
          availableSkills={availableSkills}
          mentionDocuments={matterMentionDocs}
          onSearchWorkspaceFiles={handleSearchMatterWorkspaceFiles}
          onOpenLink={onOpenLink}
          onPreviewOpenChange={setComposerPreviewOpen}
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
          label={tr("任务补充指示", "Task follow-up instructions")}
          placeholder={hasActiveLeadTurn
            ? formatRunningSendPlaceholder(defaultRunningSendMode, isMac)
            : hasWakeAsyncCommands
              ? tr(
                  "后台命令执行中，完成后自动续跑；也可随时补充指示给 {owner}…",
                  "Background command running; will resume automatically when done. Or message {owner} anytime…",
                  { owner: ownerLabel },
                )
              : interactionState === "waiting"
                ? tr(
                    "任务已搁置 — 直接输入并发送，将自动解除搁置并交给 {owner} 继续推进…",
                    "Task is shelved — type and send to unshelve and continue with {owner}…",
                    { owner: ownerLabel },
                  )
                : interactionState === "closed"
                  ? (matter.matterPhase === "cancelled"
                      ? tr(
                          "任务已终止 — 直接输入并发送，将自动重新打开并交给 {owner} 继续推进…",
                          "Task is terminated — type and send to reopen and continue with {owner}…",
                          { owner: ownerLabel },
                        )
                      : tr(
                          "任务已完成 — 直接输入并发送，将自动重新打开并交给 {owner} 继续推进…",
                          "Task is completed — type and send to reopen and continue with {owner}…",
                          { owner: ownerLabel },
                        ))
                  : idlePlaceholder}
          submitTooltip={hasActiveLeadTurn
            ? formatRunningSendSubmitTooltip(defaultRunningSendMode, isMac)
            : interactionState === "waiting"
              ? tr("发送并自动解除搁置", "Send and unshelve")
              : interactionState === "closed"
                ? tr("发送并自动重新打开任务", "Send and reopen task")
                : undefined}
          submitKeyShortcuts={hasActiveLeadTurn
            ? (isMac ? "Enter Meta+Enter" : "Enter Control+Enter")
            : undefined}
          pending={instructing}
          available={!instructing}
          showStop={canStopCurrentTurn && !instructionHasContent}
          runActions={canStopCurrentTurn && !instructionHasContent ? (
            <Tooltip
              content={isStoppingTurn ? tr("正在停止回复", "Stopping reply") : tr("停止当前回复", "Stop current reply")}
              placement="up"
              renderAnchor={(props) => (
                <Button
                  {...props}
                  variant="filled"
                  iconOnly
                  disabled={isStoppingTurn}
                  aria-label={isStoppingTurn ? tr("正在停止回复", "Stopping reply") : tr("停止当前回复", "Stop current reply")}
                  onClick={() => { void handleStopTurn(); }}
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
        </>
          );
        })()}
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
      {actionConfirm && (
        <TaskActionConfirmPopover
          open
          kind={actionConfirm.kind}
          isActive={isActiveMatter}
          anchorEl={actionConfirm.anchorEl}
          align="end"
          busy={isStoppingRoot}
          onConfirm={async () => {
            if (actionConfirm.kind === "stop") {
              await handleStopTask(matter.task.id);
              return;
            }
            if (!onSetDisposition) return;
            if (actionConfirm.kind === "shelve") {
              await onSetDisposition(matter.task.id, "waiting");
            } else if (actionConfirm.kind === "complete") {
              await onSetDisposition(matter.task.id, "closed");
            } else {
              await onSetDisposition(matter.task.id, "needs_action");
            }
          }}
          onSecondaryAction={
            actionConfirm.kind === "shelve" && onRequestWait
              ? () => onRequestWait(matter)
              : undefined
          }
          onClose={closeActionConfirm}
        />
      )}
    </>
  );

  if (embedded) {
    const hasTaskSwitcher = Boolean(onSelectSwitcherTask);
    return (
      <div className="pp-xray-embedded" aria-label={tr("任务详情：{title}", "Task details: {title}", { title: matter.task.title })}>
        <header className="pp-xray-embedded-head">
          {!toolConversationActions && <div className="pp-xray-embedded-head-main">
            {onBack && (
              <Tooltip content={tr("返回任务列表", "Back to tasks")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-preview-back"
                  aria-label={tr("返回任务列表", "Back to tasks")}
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
                  title={tr("{title}\n点击切换任务", "{title}\nClick to switch task", { title: matter.task.title })}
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
                  <div className="pp-xray-switcher-menu" role="menu" aria-label={tr("切换任务", "Switch task")}>
                    <div className="pp-xray-switcher-caption">
                      {tr("参与的任务 ({count})", "Involved tasks ({count})", { count: switcherList.length })}
                    </div>
                    <div className="pp-xray-switcher-list">
                      {switcherList.length === 0 ? (
                        <div className="pp-xray-switcher-empty">{tr("暂无其他关联任务", "No other related tasks")}</div>
                      ) : (
                        switcherList.map((item) => {
                          const itemPhase = MATTER_PHASE_META[item.matter.matterPhase] ?? MATTER_PHASE_META.running;
                          const itemSidebarStatus = resolveMatterSidebarStatus(item.matter, itemPhase.label);
                          const isCurrent = item.matter.task.id === matter.task.id;
                          const metaParts: string[] = [itemSidebarStatus.statusLabel];
                          if (item.matter.progressTotal > 1) {
                            metaParts.push(tr("子任务 {done}/{total}", "Subtasks {done}/{total}", {
                              done: item.matter.progressDone,
                              total: item.matter.progressTotal,
                            }));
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
                            {tr("+ 新建任务", "+ New task")}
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
                            {tr("返回任务列表", "Back to tasks")}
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
          </div>}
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
                {docSidebarOpen || embeddedPreviewArtifact
                  ? tr("返回进展", "Back to thread")
                  : tr("文档 ({count})", "Docs ({count})", { count: matterDocs.length })}
              </button>
            )}
            {isActiveMatter && (
              <Tooltip content={tr("终止任务", "Terminate task")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-xray-mini-btn"
                  data-destructive=""
                  disabled={isStoppingRoot}
                  aria-haspopup="dialog"
                  aria-label={isStoppingRoot ? tr("正在终止任务", "Terminating task") : tr("终止任务", "Terminate task")}
                  onClick={(e) => { openActionConfirm("stop", e.currentTarget); }}
                >
                  {isStoppingRoot ? tr("终止中…", "Terminating…") : tr("终止", "Terminate")}
                </button>
              )} />
            )}
            {canRetryMatter && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                onClick={() => onRetryTask(matter.task.id)}
              >
                {tr("重启", "Restart")}
              </button>
            )}
            {!isGlobalLobby && !toolConversationActions && onDeleteTask && (
              <Tooltip content={tr("删除任务", "Delete task")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-icon-btn pp-ws-icon-btn-destructive"
                  aria-label={tr("删除任务", "Delete task")}
                  onClick={() => onDeleteTask(matter)}
                >
                  <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                    stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                  </svg>
                </button>
              )} />
            )}
            {!toolConversationActions && onOpenFullPage && (
              <Tooltip content={tr("在任务页打开", "Open in Tasks")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-ws-icon-btn"
                  aria-label={tr("在任务页打开", "Open in Tasks")}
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
                  label={tr("返回进展", "Back to thread")}
                  onClick={() => setEmbeddedPreviewArtifact(null)}
                />
              )}
              onOpenLink={onOpenLink}
              onQuoteSelection={handleQuoteSelectionToMainTask}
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
              onQuoteSelection={handleQuoteSelectionToMainTask}
            />
          </div>
        ) : (
          threadColumnNode
        )}

        {previewModalNode}
      </div>
    );
  }

  const taskOverviewExtension: ConversationSidebarExtension = {
    id: "overview",
    label: tr("概览", "Overview"),
    icon: "overview",
    badge: subtaskProgress.overviewBadgeCount ?? ledgerStats.overviewBadgeCount,
    renderHeaderActions: ({ usesExternalHeader }) => (
      <Tooltip content={tr("刷新概览", "Refresh overview")} placement="down" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
          aria-label={tr("刷新概览", "Refresh overview")}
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
            focusSection={overviewFocus}
            subtaskCount={subtasks.length}
            subtaskCountLabel={subtaskProgress.overviewCountLabel}
            hasRunningSubtask={hasRunningSubtask}
            busy={ledgerBusy || instructing}
            curating={Boolean(xray?.overviewCurating || matter?.overviewCurating || ledgerBusy)}
            curateError={ledgerError}
            canSendPrompt={!instructing}
            hasMultiTurnHistory={hasMultiTurnHistory}
            onPatchLedger={handlePatchLedger}
            onReconcileFromHistory={handleReconcileLedger}
            onJumpToTurn={(taskId) => {
              if (liveParallelSubtaskIds.has(taskId)) {
                setSquadProcessExpanded(true);
              }
              setHistoryTarget({ matterId: matter.task.id, taskId, kind: "turn" });
            }}
            onContinueItem={handleContinueLedgerItem}
            onSplitItem={onOpenNewTask ? handleSplitLedgerItemToNewTask : undefined}
            onSplitDrift={onOpenNewTask ? handleSplitDriftToNewTask : undefined}
            onSendLedgerPrompt={handleSendLedgerPrompt}
            onOpenDeliverable={handleOpenLedgerDeliverable}
            renderSubtasks={() => renderSubtaskAccordionList()}
          />
        </div>
      </div>
    ),
  };

  const taskSidebarExtensions: ConversationSidebarExtension[] = [
    ...(taskSideChatExt.extension ? [taskSideChatExt.extension] : []),
    taskOverviewExtension,
    taskFilesExtension,
    ...(taskWikiExtension ? [taskWikiExtension] : []),
    taskBrowserExt.extension,
    ...(taskToolsExt.extension ? [taskToolsExt.extension] : []),
    ...taskPluginSidebarExtensions,
  ];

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

  return (
    <div className="pp-view-shell" data-lobby-mode={isGlobalLobby || undefined}>
      <DeskHeader
        mainHeadRef={mainHeadRef}
        compact={headerLayout.compact}
        leading={(() => {
          const baseLeading = headerLeading ?? (onBack ? (
            <div className="pp-xray-header-leading-group">
              <Tooltip content={tr("返回任务列表 (Esc)", "Back to tasks (Esc)")} placement="down" delay="slow" renderAnchor={(props) => (
                <Button {...props} variant="glass" onClick={onBack}>
                  {tr("← 任务", "← Tasks")}
                </Button>
              )} />
              {queueContext && queueContext.total > 1 && (
                <div className="pp-queue-stepper" aria-label={tr("待处理队列切换", "Pending queue navigation")}>
                  <button
                    type="button"
                    className="pp-queue-stepper-btn"
                    disabled={!queueContext.onPrev}
                    title={tr("上一条待处理任务", "Previous pending task")}
                    aria-label={tr("上一条待处理任务", "Previous pending task")}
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
                    title={tr("下一条待处理任务", "Next pending task")}
                    aria-label={tr("下一条待处理任务", "Next pending task")}
                    onClick={queueContext.onNext}
                  >
                    ↓
                  </button>
                </div>
              )}
            </div>
          ) : null);
          const selectableLeadingProjects = selectMoveTargetProjects(projects, matter.task.projectId ?? null);
          const canSwitchLeadingProject = Boolean(
            onChangeProject && (selectableLeadingProjects.length > 0 || matterProject || onCreateProject),
          );
          const projectCrumb = (!isGlobalLobby && matterProject && headerLayout.showProjectCrumb) ? (
            <div className="pp-header-project-crumb">
              {canSwitchLeadingProject ? (
                <Tooltip
                  content={tr("所属项目：{name}（点击切换）", "Project: {name} (click to switch)", { name: matterProject.name })}
                  placement="down"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      ref={headerProjectBtnRef}
                      type="button"
                      className="pp-header-project-btn"
                      data-assigned="true"
                      data-open={headerProjectPickerOpen || undefined}
                      aria-haspopup="menu"
                      aria-expanded={headerProjectPickerOpen}
                      aria-label={tr("当前所属项目 {name}，切换项目", "Current project {name}, switch project", { name: matterProject.name })}
                      onClick={(e) => {
                        setActionConfirm(null);
                        setHeaderProjectPickerAnchor({ el: e.currentTarget, align: "start" });
                        setHeaderProjectPickerOpen((v) => !v);
                      }}
                    >
                      <span
                        className="pp-project-dot-xs"
                        style={{ background: matterProject.color }}
                        aria-hidden="true"
                      />
                      <span className="pp-header-project-label">{matterProject.name}</span>
                    </button>
                  )}
                />
              ) : (
                <span className="pp-header-project-btn" data-assigned="true" data-readonly="true">
                  <span
                    className="pp-project-dot-xs"
                    style={{ background: matterProject.color }}
                    aria-hidden="true"
                  />
                  <span className="pp-header-project-label">{matterProject.name}</span>
                </span>
              )}
              <span className="pp-header-project-sep" aria-hidden="true">/</span>
            </div>
          ) : null;
          if (!baseLeading && !projectCrumb) return undefined;
          return (
            <>
              {baseLeading}
              {projectCrumb}
            </>
          );
        })()}
        title={editingTitle ? (
          <input
            ref={titleInputRef}
            type="text"
            className="pp-shell-title-input"
            aria-label={tr("编辑任务标题", "Edit task title")}
            maxLength={240}
            disabled={savingTitle}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onCompositionStart={() => titleImeGuardRef.current.onCompositionStart()}
            onCompositionEnd={(e) => titleImeGuardRef.current.onCompositionEnd(e)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (titleImeGuardRef.current.shouldIgnoreKeyDown(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void commitTitleEdit(titleDraft);
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelTitleEdit();
              }
            }}
            onBlur={() => {
              titleImeGuardRef.current.onBlur();
              void commitTitleEdit(titleDraft);
            }}
          />
        ) : (!isGlobalLobby && onRenameMatter) ? (
          <span
            className="pp-shell-title-editable"
            title={tr("{title}\n双击重命名", "{title}\nDouble-click to rename", { title: matter.task.title })}
            onDoubleClick={(e) => {
              e.stopPropagation();
              startTitleEdit();
            }}
          >
            {matter.task.title}
          </span>
        ) : isGlobalLobby ? (
          owner?.name?.trim() || tr("我的伙伴", "My Partner")
        ) : (
          matter.task.title
        )}
        badge={(() => {
          if (isGlobalLobby) {
            return undefined;
          }
          const hasAnyInlineBadge = Boolean(
            headerLayout.showStatusPill
            || (headerLayout.showLedgerChip && ledgerStats.headerChipLabel),
          );
          if (!hasAnyInlineBadge) return undefined;
          return (
            <>
              {headerLayout.showStatusPill && statusPill}
              {headerLayout.showLedgerChip && ledgerStats.headerChipLabel && (() => {
                const chipTargetSection = ledgerStats.headerChipSection;
                const chipTooltip = workingLedger?.scopeDrift
                  ? tr(
                      "检测到「{title}」偏离当前主线：{reason}\n点击在右侧概览查看拆分建议",
                      "Detected scope drift for \"{title}\": {reason}\nClick to view split suggestion in Overview",
                      { title: workingLedger.scopeDrift.suggestedTitle, reason: workingLedger.scopeDrift.reason },
                    )
                  : [
                      ...(ledgerStats.openLoopWarning ? [ledgerStats.openLoopWarning] : []),
                      isOverviewOpen
                        ? tr("点击收起右侧任务概览", "Click to collapse task overview")
                        : tr("点击展开右侧任务概览", "Click to open task overview"),
                    ].join("\n");
                return (
                  <Tooltip
                    content={chipTooltip}
                    placement="down"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-header-subtasks-btn"
                        data-active={isOverviewOpen || undefined}
                        data-tone={ledgerStats.headerChipTone ?? undefined}
                        aria-expanded={isOverviewOpen}
                        onClick={() => {
                          if (isOverviewOpen) {
                            taskSidebar.setOpen(false);
                          } else {
                            handleOpenLedgerOverview(chipTargetSection);
                          }
                        }}
                      >
                        {(ledgerStats.headerChipTone === "warn" || ledgerStats.headerChipTone === "error" || ledgerStats.headerChipTone === "busy") && (
                          <span className="pp-ledger-dot" data-tone={ledgerStats.headerChipTone} aria-hidden="true" />
                        )}
                        <span className="pp-header-subtasks-label">{ledgerStats.headerChipLabel}</span>
                        <span className="pp-header-subtasks-chev" data-open={isOverviewOpen || undefined} aria-hidden="true">›</span>
                      </button>
                    )}
                  />
                );
              })()}
            </>
          );
        })()}
        actions={(() => {
          const headerActionItems: DeskHeaderActionItem[] = [];

          if (isGlobalLobby && onOpenNewTask && threadRows.length > 0) {
            headerActionItems.push({
              id: "matter.promote_to_task",
              group: "primary",
              priority: 10,
              collapsible: false,
              visibility: "always",
              label: tr("转为任务", "Turn into task"),
              menuLabel: tr("将当前话题转为正式任务…", "Turn current topic into a formal task…"),
              tooltip: tr("带最近一轮对话上下文新建正式任务，进入任务列表持续跟踪", "Promote the latest exchange into a formal tracked task"),
              onSelect: () => {
                handlePromoteLatestLobbyToTask();
              },
            });
          }

          if (isGlobalLobby && onStartNewTopic) {
            headerActionItems.push({
              id: "matter.new_topic",
              group: "primary",
              priority: 12,
              collapsible: false,
              visibility: "always",
              label: tr("新话题", "New topic"),
              menuLabel: tr("开启新话题分段", "Start new topic segment"),
              tooltip: tr("不清空聊天记录，仅切分底层上下文开启新话题", "Start a fresh context segment without clearing history"),
              onSelect: () => {
                void onStartNewTopic(matter.task.id);
              },
            });
          }

          if (onShareMatter) {
            headerActionItems.push({
              id: "matter.share",
              group: "primary",
              priority: 15,
              collapsible: !headerLayout.showShareInline,
              visibility: headerLayout.showShareInline ? "always" : "menu_only",
              label: shareSelectMode ? tr("取消选择", "Cancel") : tr("分享对话", "Share"),
              menuLabel: shareSelectMode ? tr("退出分享选择", "Exit selection") : tr("选择对话并分享…", "Select messages to share…"),
              tooltip: shareSelectMode
                ? tr("退出多选模式", "Exit selection mode")
                : tr("在对话流中勾选内容并生成只读分享链接", "Select messages from this conversation to share"),
              onSelect: () => {
                if (shareSelectMode) {
                  setShareSelectMode(false);
                } else {
                  enterShareSelectMode();
                }
              },
            });
          }

          if (workspacePlugins.headerActions.length > 0) {
            headerActionItems.push(
              ...buildPluginDeskHeaderActionDescriptors(
                workspacePlugins.headerActions,
                (act) => { void workspacePlugins.triggerContextAction(act); },
              ),
            );
          }

          const inlinePluginBadges = workspacePlugins.statusBadges.slice(0, headerLayout.maxInlinePluginBadges);
          const hiddenPluginBadges = workspacePlugins.statusBadges.slice(headerLayout.maxInlinePluginBadges);
          const hasFoldedChips = !isGlobalLobby && Boolean(
            !headerLayout.showStatusPill
            || (!headerLayout.showProjectCrumb && matterProject)
            || (!headerLayout.showMembers && groupRoster.members.length > 0)
            || (!headerLayout.showLedgerChip && ledgerStats.headerChipLabel),
          );
          const overflowHeaderNode = (hasFoldedChips || hiddenPluginBadges.length > 0) ? (
            <div className="pp-header-overflow-summary" aria-label={tr("已收起的任务状态", "Collapsed task status")}>
              {hasFoldedChips && (
                <div className="pp-header-overflow-chips">
                  {!headerLayout.showStatusPill && statusPill}
                  {!headerLayout.showProjectCrumb && matterProject && (
                    <span className="pp-phase-pill" title={tr("所属项目：{name}", "Project: {name}", { name: matterProject.name })}>
                      <span className="pp-project-dot-xs" style={{ background: matterProject.color }} aria-hidden="true" />
                      <span className="pp-header-overflow-chip-text">{matterProject.name}</span>
                    </span>
                  )}
                  {!headerLayout.showMembers && groupRoster.members.length > 0 && (
                    <button
                      type="button"
                      className="pp-header-subtasks-btn"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        handleOpenLedgerOverview();
                      }}
                    >
                      <span className="pp-header-subtasks-label">
                        {tr("{count} 位成员", "{count} members", { count: groupRoster.members.length })}
                      </span>
                      <span className="pp-header-subtasks-chev" aria-hidden="true">›</span>
                    </button>
                  )}
                  {!headerLayout.showLedgerChip && ledgerStats.headerChipLabel && (
                    <button
                      type="button"
                      className="pp-header-subtasks-btn"
                      data-tone={ledgerStats.headerChipTone ?? undefined}
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        handleOpenLedgerOverview(ledgerStats.headerChipSection);
                      }}
                    >
                      {(ledgerStats.headerChipTone === "warn" || ledgerStats.headerChipTone === "error" || ledgerStats.headerChipTone === "busy") && (
                        <span className="pp-ledger-dot" data-tone={ledgerStats.headerChipTone} aria-hidden="true" />
                      )}
                      <span className="pp-header-subtasks-label">{ledgerStats.headerChipLabel}</span>
                      <span className="pp-header-subtasks-chev" aria-hidden="true">›</span>
                    </button>
                  )}
                </div>
              )}
              {hiddenPluginBadges.length > 0 && (
                <WorkspacePluginBadges
                  badges={hiddenPluginBadges}
                  onOpenBrowserUrl={openPluginPreviewUrl}
                  onOpenPanel={workspacePlugins.openPanel}
                  onAfterAction={() => setHeaderMoreOpen(false)}
                />
              )}
            </div>
          ) : null;
          const overflowAttentionTone = (
            !headerLayout.showLedgerChip
            && (ledgerStats.headerChipTone === "error" || ledgerStats.headerChipTone === "warn")
          ) ? ledgerStats.headerChipTone : null;

          return (
            <DeskHeaderActionBar
              actions={headerActionItems}
              compact={headerLayout.compact}
              overflowOpen={headerMoreOpen}
              onOverflowOpenChange={setHeaderMoreOpen}
              overflowTriggerRef={headerMoreBtnRef}
              onBeforeOverflowToggle={() => setActionConfirm(null)}
              overflowHeader={overflowHeaderNode}
              overflowAttentionTone={overflowAttentionTone}
              overflowTooltip={tr("已收起的顶栏项", "Collapsed header items")}
              overflowMenuLabel={tr("顶栏收起项", "Collapsed header items")}
              badges={inlinePluginBadges.length > 0 ? (
                <WorkspacePluginBadges
                  badges={inlinePluginBadges}
                  onOpenBrowserUrl={openPluginPreviewUrl}
                  onOpenPanel={workspacePlugins.openPanel}
                />
              ) : null}
              extraActions={headerExtraActions}
            />
          );
        })()}
        sideOpen={taskSidebar.open}
        sideFullscreen={taskSidebar.fullscreen}
        pinnedActions={(
          <ConversationSidebarToggle
            open={taskSidebar.open}
            attentionDot={taskBrowserExt.hasAwaitingTakeover}
            ariaLabelOpen={tr("展开右侧栏", "Open right sidebar")}
            ariaLabelClose={tr("收起右侧栏", "Close right sidebar")}
            onToggle={() => taskSidebar.setOpen(!taskSidebar.open)}
          />
        )}
      />

      <div className="pp-xray-split-wrap">
        <section className="pp-xray-shell" aria-label={tr("任务详情：{title}", "Task details: {title}", { title: matter.task.title })}>
          <div
            ref={bindThreadLayoutRef}
            className="pp-xray-thread-layout"
            data-rail-open={taskSidebar.open || undefined}
          >
            {/* Main Column: Unified Conversational Task Thread + Composer */}
            {threadColumnNode}

            {/* Unified Right Conversation Sidebar (Extensions: 概览 / 文件 / 资料库 / 浏览器 / 工具) */}
            <ConversationSidebarDrawer
              open={taskSidebar.open}
              fullscreen={taskSidebar.fullscreen}
              resizing={taskSidebar.resizing}
              width={taskPaneLayout.rightWidth}
            >
              <ConversationSidebar
                open={taskSidebar.open}
                contextLabel={matter.task.title}
                extensions={taskSidebarExtensions}
                onWorkbenchSourceChange={setSidebarSource}
                activeExtensionId={taskSidebar.activeExtensionId}
                onActiveExtensionChange={taskSidebar.setActiveExtensionId}
                tabGroup={resolvedTabGroup}
                onSelectTab={(tabId) => commitSidebarTabGroup((prev) => activateSidebarTab(prev, tabId))}
                onNewTab={handleTaskSidebarNewTab}
                onCloseTab={handleTaskSidebarCloseTab}
                onOpenExtensionInTab={(extId) => taskSidebar.openExtension(extId)}
                onOpenUrlInTab={(url) => openPluginPreviewUrl(url)}
                launcherRecommendations={taskLauncherRecommendations}
                launcherFocusNonce={sidebarLauncherFocusNonce}
                width={taskPaneLayout.rightWidth}
                minWidth={280}
                maxWidth={taskPaneLayout.maxRight}
                onWidthChange={(next) => taskSidebar.persistWidth(next, taskPaneLayout.maxRight)}
                onResizingChange={taskSidebar.setResizing}
                onResetWidth={() => taskSidebar.resetWidth(taskPaneLayout.maxRight)}
                onCollapse={() => taskSidebar.setOpen(false)}
                fullscreen={taskSidebar.fullscreen}
                onToggleFullscreen={taskSidebar.toggleFullscreen}
              />
            </ConversationSidebarDrawer>
          </div>
          {workspacePlugins.actionError && (
            <div className="pp-subtask-side-err" role="alert">
              {workspacePlugins.actionError}
              <button type="button" className="kl-plugin-ctx-btn" onClick={workspacePlugins.dismissActionError}>
                {tr("关闭", "Dismiss")}
              </button>
            </div>
          )}
          <WorkspaceBottomDrawer
            panels={workspacePlugins.bottomPanels}
            context={workspacePlugins.context}
            open={workspacePlugins.drawerOpen}
            activePanelKey={workspacePlugins.activeBottomPanelKey}
            onToggleOpen={workspacePlugins.setDrawerOpen}
            onSelectPanelKey={workspacePlugins.setActiveBottomPanelKey}
            onOpenBrowserUrl={openPluginPreviewUrl}
            onOpenPanel={workspacePlugins.openPanel}
            onBindMatterWorkspace={handleBindMatterWorkspace}
            onRefreshWorkspace={handleRefreshWorkspaceFromPlugin}
          />
        </section>
      </div>

      {previewModalNode}

      {onChangeProject && (
        <TaskProjectPickerPopover
          open={headerProjectPickerOpen}
          anchorEl={headerProjectPickerAnchor.el ?? headerProjectBtnRef.current ?? headerMoreBtnRef.current}
          align={headerProjectPickerAnchor.align}
          ariaLabel={tr("选择「{title}」所属项目", "Choose project for \"{title}\"", { title: matter.task.title })}
          sectionTitle={tr("移动到项目", "Move to project")}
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
