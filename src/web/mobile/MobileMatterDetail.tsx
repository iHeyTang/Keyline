import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  ActiveAsyncSubagentSummary,
  AgentProfile,
  ApprovalRequest,
  Artifact,
  BackgroundTask,
  MatterDocument,
  MatterInteractionState,
  MatterLedgerDeliverable,
  MatterLedgerItem,
  MatterLedgerPatchInput,
  MatterRunSummary,
  MatterScopeDriftSuggestion,
  MatterSummary,
  MatterWaitingMeta,
  MatterXray,
  ReviewVerdict,
  RuntimeKind,
  RuntimePreset,
  StagedActionRecord,
  TaskReview,
  WikiRevisionRecord,
} from "../../../packages/agent/protocol.ts";
import {
  learningReceiptIdentity,
  matchReviewForTimelineItem,
  type LearningReceiptLike,
} from "../../shared/matter-review-learning.ts";
import { MobileCardInteraction, MobileCardWorkspace } from "./mobile-card-context.ts";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { agentInternalLink } from "../../panels/agent-links.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { RuntimeEngineIcon } from "../../panels/RuntimeEngineIcon.tsx";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { useI18n } from "../../shared/i18n.ts";
import { dedupeTurnArtifacts } from "../../shared/matter-artifacts.ts";
import {
  buildAutonomousWorkHeadline,
  buildMatterAutonomousWorkModel,
  formatAutonomousDurationLabel,
  formatAutonomousRoundTime,
  isEngineRelayTriggerKind,
  type AutonomousSubagentNodeMeta,
  type MatterAutonomousWorkGroup,
} from "../../shared/matter-autonomous-work.ts";
import { findRuntimeCatalogEntry } from "../../../packages/agent/runtime-catalog.ts";
import { formatCompactTokens, formatElapsedDuration } from "../../../packages/agent/execution-trace.ts";
import {
  canMarkMatterComplete,
  canShelveMatter,
  formatWaitingSummary,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "../../shared/matter-disposition.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { withLatestViewReceipt, deliveryJumpState, loadedDeliveryKey, missingTargetLabel, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import {
  extractMatterQueueDockState,
  isSwitchingFollowupTimelineItem,
  resolveFollowupTimelineStatus,
  resolveHasActiveMatterLeadTurn,
  type MatterQueuedFollowupItem,
} from "../../shared/matter-queue-dock.ts";
import {
  buildMatterThreadModel,
  isActiveMatterPhase,
  isBossInstructionItem,
  resolveMatterRootTurnAgentId,
  type MatterRunTraceSegment,
  type MatterThreadModel,
} from "../../shared/matter-thread-order.ts";
import {
  classifyMatterTimelineItem,
  collectFoldedRunApprovals,
  groupMatterDocsByThreadEntry,
  hasSubsequentConversationAfter,
  isDelegatedCrossEngineTurn,
  resolveRootInterimBody,
  type MatterTimelinePresentation,
  type MatterTimelinePresentationContext,
  type SystemNoticeTone,
} from "../../shared/matter-thread-presentation.ts";
import {
  interleaveThreadEntriesAndReceipts,
  mergeWikiUpdateReceipts,
  partitionMatterWikiReceipts,
  type MatterThreadReceipt,
  type WikiUpdateReceipt,
} from "../../shared/matter-thread-receipts.ts";
import { formatApprovalDisplayTitle } from "../../shared/approval-presentation.ts";
import { runningSendModeToDeliveryMode } from "../../shared/running-send-mode.ts";
import { useRunningSendMode } from "../../shared/use-running-send-mode.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { useMobileRefresh } from "./mobile-refresh.ts";
import { MobileApprovalDeck } from "./MobileApprovalCard.tsx";
import {
  isMobilePreviewableArtifact,
  MobileArtifactPreviewSheet,
  MobileToolImagePreviewSheet,
  type MobileToolImageTarget,
} from "./MobileArtifactPreview.tsx";
import { MobileUnifiedLiveBar } from "./MobileLiveDocks.tsx";
import {
  excludeMobileLinkedPlanDocument,
  MobileExecutionPlanRail,
} from "./MobileExecutionPlanRail.tsx";
import { MobileLearningReceiptRow } from "./MobileLearningReceiptRow.tsx";
import { MobileMatterOverviewLedger } from "./MobileMatterOverview.tsx";
import { MobileReviewVerdictBox } from "./MobileMatterReviewControls.tsx";
import { formatCompactModelLabel } from "../../shared/runtime-inheritance.ts";
import { PlannedSubtaskTraceGroup } from "../../shared/PlannedSubtaskTraceGroup.tsx";
import { MobileParallelCollabRow } from "./MobileParallelCollabRow.tsx";
import {
  getMobileDocStatusMeta,
  MobileDocumentSheet,
  MobileInlineDocCard,
  MobileInlineTurnWikiReceipts,
  MobileThreadReceiptRow,
  type MobileScopedWikiRollbackFn,
  type MobileWikiRollbackResult,
} from "./MobileThreadExtras.tsx";
import { MobileUserBubbleRow } from "./MobileUserMessage.tsx";
import {
  buildMobileCollaborationGroups,
  extractLearningReceiptFromTimelineItem,
  findProjectName,
  formatMobileBytes,
  formatMobileTime,
  mergePendingApprovals,
  mobileCardSummary,
  type MobileMatterDetailTab,
} from "./mobile-helpers.ts";
import {
  BackChevronIcon,
  CheckIcon,
  ChevronRightIcon,
  FileIcon,
  MobileBottomSheet,
  MobileComposer,
  MobileMarkdown,
  MobileNavBar,
  MobileRecoveryCard,
  MoreIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

import { MobileAssistantMessage, MobileExecutionTrace, type MobileTraceProps } from "./MobileExecutionTrace.tsx";
import { useMobileConversationHistory } from "./mobile-conversation-history.tsx";
import { mergeMatterThreadPage, mergeMatterThreadRefresh } from "../../shared/matter-thread-page.ts";

type SystemNoticePresentation = Extract<MatterTimelinePresentation, { kind: "system_notice" }>;
type ShelveWakePreset = "none" | "2h" | "tomorrow_9am";

function computeShelveWakeAt(preset: ShelveWakePreset): number | undefined {
  const now = Date.now();
  if (preset === "2h") return now + 2 * 3_600_000;
  if (preset === "tomorrow_9am") {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  }
  return undefined;
}

function noticeTonePillClass(tone: SystemNoticeTone): string {
  switch (tone) {
    case "ready": return "is-ready";
    case "warn": return "is-warn";
    case "error": return "is-danger";
    case "purple": return "is-purple";
    case "accent": return "is-accent";
    case "muted":
    default:
      return "is-muted";
  }
}

function MobileSystemNoticeRow({ notice }: { notice: SystemNoticePresentation }) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const detailText = notice.detail?.trim() ?? "";
  const canExpand = Boolean(detailText);
  const timeText = formatMobileTime(notice.displayAt);
  const inline = (
    <>
      {notice.badge && (
        <span className={`m-pill ${noticeTonePillClass(notice.badge.tone)}`}>
          {notice.badge.label}
        </span>
      )}
      {notice.actorText && <strong className="m-sys-notice-actor">{notice.actorText}</strong>}
      <span className="m-sys-notice-label">{notice.label}</span>
      {notice.note && <span className="m-sys-notice-note">· {notice.note}</span>}
      {timeText && <time className="m-sys-notice-time">{timeText}</time>}
      {canExpand && (
        <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
      )}
    </>
  );

  return (
    <div className="m-sys-notice" data-stream-role="notice" data-tone={notice.tone} role="status">
      <div className="m-sys-notice-bar">
        <span className="m-sys-notice-rule" aria-hidden="true" />
        {canExpand ? (
          <button
            type="button"
            className="m-sys-notice-trigger"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {inline}
          </button>
        ) : (
          <div className="m-sys-notice-static">{inline}</div>
        )}
        <span className="m-sys-notice-rule" aria-hidden="true" />
      </div>
      {expanded && canExpand && (
        <div className="m-sys-notice-detail" role="region" aria-label={tr("通知详情", "Notice details")}>
          {detailText}
        </div>
      )}
    </div>
  );
}

function toRuntimeIconSource(provider: MobileWorkspaceStore["providers"][number]) {
  const extra = provider as { preset?: RuntimePreset; command?: string };
  return {
    id: provider.id,
    name: provider.name ?? provider.id,
    kind: (provider.kind === "acp_local" ? "acp_local" : "cli_process") as RuntimeKind,
    preset: extra.preset,
    command: extra.command,
  };
}

function MobileAvatarWithEngine({
  agent,
  provider,
  runtimeBadge,
}: {
  agent?: AgentProfile;
  provider?: MobileWorkspaceStore["providers"][number];
  runtimeBadge?: string;
}) {
  return (
    <span className="m-avatar-engine-wrap" title={runtimeBadge || undefined} aria-label={runtimeBadge || undefined}>
      <PartnerAvatar agent={agent} size="xs" />
      {provider && (
        <span className="m-avatar-engine-corner" aria-hidden="true">
          <RuntimeEngineIcon provider={toRuntimeIconSource(provider)} size={10} />
        </span>
      )}
    </span>
  );
}

function MobileCrossEngineStepRow({
  provider,
  engineHeadline,
  statusNote,
  durationLabel,
  summaryExcerpt,
  plannedSubtask,
  isActive,
  isIncomplete,
  status,
  error,
  canRetry,
  onRetry,
  availableProviders,
  currentProviderId,
  onRetryWithProvider,
  traceProps,
  body,
  superseded,
  artifactsNode,
  docsNode,
  wikiNode,
  onOpenLink,
}: {
  provider?: MobileWorkspaceStore["providers"][number];
  engineHeadline: string;
  statusNote: string;
  durationLabel?: string;
  summaryExcerpt?: string;
  plannedSubtask?: { title: string; instructions?: string };
  isActive: boolean;
  isIncomplete: boolean;
  status?: BackgroundTask["status"];
  error?: string;
  canRetry?: boolean;
  onRetry?: () => Promise<void> | void;
  availableProviders?: MobileWorkspaceStore["providers"];
  currentProviderId?: string;
  onRetryWithProvider?: (providerId: string) => Promise<void> | void;
  traceProps: MobileTraceProps;
  body: string;
  superseded: boolean;
  artifactsNode?: ReactNode;
  docsNode?: ReactNode;
  wikiNode?: ReactNode;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const expanded = manualOpen ?? (plannedSubtask ? false : isActive || isIncomplete);
  const headline = plannedSubtask?.title || engineHeadline;
  const tone = plannedSubtask && status === "queued" ? "muted" : isActive ? "accent" : isIncomplete ? "warn" : "ready";
  const statusMeta = [statusNote, durationLabel].filter(Boolean).join(" · ");
  const recoveryStatus: "failed" | "interrupted" | "stopped" = status === "failed"
    ? "failed"
    : status === "stopped"
      ? "stopped"
      : "interrupted";
  const terminalFallback = error?.trim() || (
    recoveryStatus === "stopped"
      ? tr("已停止", "Stopped")
      : recoveryStatus === "failed"
        ? tr("未能顺利完成", "Could not complete")
        : tr("运行已中断", "Run interrupted")
  );

  return (
    <div
      className="m-cross-engine-step"
      data-stream-role="notice"
      data-planned-subtask={plannedSubtask ? true : undefined}
      data-tone={tone}
      data-expanded={expanded || undefined}
    >
      <button
        type="button"
        className="m-cross-engine-trigger"
        aria-expanded={expanded}
        onClick={() => setManualOpen((prev) => (prev === null ? !expanded : !prev))}
      >
        {!plannedSubtask && provider && (
          <span className="m-cross-engine-icon" aria-hidden="true">
            <RuntimeEngineIcon provider={toRuntimeIconSource(provider)} size={12} />
          </span>
        )}
        <span className="m-cross-engine-name" title={plannedSubtask ? headline : undefined}>{headline}</span>
        {!plannedSubtask && !expanded && summaryExcerpt && (
          <span className="m-cross-engine-excerpt">{summaryExcerpt}</span>
        )}
        <span className="m-cross-engine-status" data-tone={tone}>
          {(plannedSubtask ? status === "running" : isActive) && <span className="m-autowork-dot" aria-hidden="true" />}
          <span>{statusMeta}</span>
        </span>
        <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
      </button>
      {expanded && (
        <div className="m-cross-engine-body">
          {plannedSubtask?.instructions && (
            <div>
              <span className="m-cross-engine-excerpt">{tr("步骤说明", "Instructions")}</span>
              <MobileMarkdown text={plannedSubtask.instructions} onOpenLink={onOpenLink} />
            </div>
          )}
          <MobileExecutionTrace {...traceProps}>
            {({ trigger, detail }) => (
              <>
                {trigger && <div className="m-cross-engine-trace">{trigger}</div>}
                {detail}
              </>
            )}
          </MobileExecutionTrace>
          {body ? (
            <>
              <MobileMarkdown
                text={body}
                streaming={isActive}
                superseded={superseded}
                onOpenLink={onOpenLink}
              />
              {isIncomplete && (
                canRetry && onRetry ? (
                  <div style={{ marginTop: 8 }}>
                    <MobileRecoveryCard
                      status={recoveryStatus}
                      error={error}
                      canRetry
                      onRetry={onRetry}
                      availableProviders={availableProviders}
                      currentProviderId={currentProviderId}
                      onRetryWithProvider={onRetryWithProvider}
                    />
                  </div>
                ) : (
                  <p className="m-terminal-note" role="status">{terminalFallback}</p>
                )
              )}
            </>
          ) : isActive ? (
            <div className="m-cross-engine-live" role="status">
              <span className="m-spinner is-sm" />
              <span>
                {status === "queued"
                  ? tr("排队等待开始处理…", "Queued to start…")
                  : tr("正在执行中…", "Working…")}
              </span>
            </div>
          ) : isIncomplete ? (
            canRetry && onRetry ? (
              <MobileRecoveryCard
                status={recoveryStatus}
                error={error}
                canRetry
                onRetry={onRetry}
                availableProviders={availableProviders}
                currentProviderId={currentProviderId}
                onRetryWithProvider={onRetryWithProvider}
              />
            ) : (
              <p className="m-terminal-note" role="status">{terminalFallback}</p>
            )
          ) : null}
          {artifactsNode}
          {docsNode}
          {wikiNode}
        </div>
      )}
    </div>
  );
}

function MobileAutonomousWorkRow({
  group,
  sender,
  authorName: _authorName,
  providers = [],
  matterDocs,
  artifactsById,
  entryDocsById,
  inlineWikiReceiptsByEntryId,
  wikiLatestSeqByPath,
  wikiMatterSeqsByPath,
  hasSubsequent,
  interactionState,
  workstationOnline,
  executionTrace,
  renderArtifactChips,
  renderInlineDocs,
  renderWikiReceiptsList,
  onOpenDocument,
  onOpenLink,
  onRetryTask,
}: {
  group: MatterAutonomousWorkGroup;
  sender?: ReturnType<MobileWorkspaceStore["agentsById"]["get"]>;
  authorName: string;
  providers?: MobileWorkspaceStore["providers"];
  matterDocs: readonly MatterDocument[];
  artifactsById: ReadonlyMap<string, Artifact>;
  entryDocsById?: ReadonlyMap<string, readonly MatterDocument[]>;
  inlineWikiReceiptsByEntryId?: ReadonlyMap<string, readonly WikiUpdateReceipt[]>;
  wikiLatestSeqByPath?: ReadonlyMap<string, number>;
  wikiMatterSeqsByPath?: ReadonlyMap<string, readonly number[]>;
  hasSubsequent: boolean;
  interactionState: MatterInteractionState;
  workstationOnline: boolean;
  executionTrace: (run?: MatterRunSummary, segment?: MatterRunTraceSegment, entryId?: string) => MobileTraceProps;
  renderArtifactChips: (arts: readonly Artifact[]) => ReactNode;
  renderInlineDocs: (docs: readonly MatterDocument[] | undefined) => ReactNode;
  renderWikiReceiptsList: (receipts: readonly WikiUpdateReceipt[]) => ReactNode;
  onOpenDocument?: (doc: MatterDocument) => void;
  onOpenLink?: (href: string) => void;
  onRetryTask?: (targetTaskId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);

  const tail = group.rounds[group.rounds.length - 1]!;
  const isRunningPhase = group.phase === "running";
  const isWaitingPhase = group.phase === "waiting";
  const isInProgress = isRunningPhase || isWaitingPhase;
  const isDelivered = group.phase === "delivered";
  const isIncomplete = group.phase === "incomplete";
  const isTailFailed = tail.status === "failed";
  const isTailInterrupted = tail.status === "interrupted";
  const isTailStopped = tail.status === "stopped";

  const headline = useMemo(() => buildAutonomousWorkHeadline(group), [group]);

  const chainDocs = useMemo(() => {
    const seen = new Set<string>();
    const docs: MatterDocument[] = [];
    for (let i = group.rounds.length - 1; i >= 0; i -= 1) {
      const list = entryDocsById?.get(group.rounds[i]!.entry.id);
      if (!list?.length) continue;
      for (const doc of list) {
        if (seen.has(doc.id)) continue;
        seen.add(doc.id);
        docs.push(doc);
      }
    }
    return docs;
  }, [group.rounds, entryDocsById]);

  const deliverableBody = useMemo(() => {
    if (tail.body) return tail.body;
    if (isDelivered && chainDocs.length === 0) {
      for (let i = group.rounds.length - 2; i >= 0; i -= 1) {
        if (group.rounds[i]!.body) return group.rounds[i]!.body;
      }
    }
    return "";
  }, [tail.body, isDelivered, chainDocs.length, group.rounds]);

  const chainArtifacts = useMemo(() => {
    const raw: Artifact[] = [];
    const seen = new Set<string>();
    for (let i = group.rounds.length - 1; i >= 0; i -= 1) {
      for (const id of group.rounds[i]!.artifactIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const art = artifactsById.get(id);
        if (art) raw.push(art);
      }
    }
    return dedupeTurnArtifacts(raw, { replyText: deliverableBody, matterDocs });
  }, [group.rounds, artifactsById, deliverableBody, matterDocs]);

  const showMainBody = isDelivered || isIncomplete || (isRunningPhase && group.tailStreamingFinal);
  const showRecovery = isIncomplete
    && Boolean(tail.taskId)
    && !hasSubsequent
    && interactionState === "needs_review";

  const incompletePill = isIncomplete && tail.body
    ? (isTailInterrupted
        ? { label: tr("中断前进展", "Before interruption"), tone: "is-warn" }
        : isTailStopped
          ? { label: tr("停止前输出", "Before stop"), tone: "is-muted" }
          : { label: tr("失败前输出", "Before failure"), tone: "is-danger" })
    : null;

  const resolveStepEngineLabel = useCallback((round: MatterAutonomousWorkGroup["rounds"][number]): string => {
    const provId = round.runtimeProviderId ?? round.runSummary?.runtimeProviderId ?? round.relay?.toProviderId ?? sender?.runtimeProviderId;
    const prov = provId ? providers.find((p) => p.id === provId) : undefined;
    const engineName = prov ? (findRuntimeCatalogEntry(prov)?.shortName ?? prov.name ?? "") : "";
    const modelId = round.runtimeModel ?? round.runSummary?.runtimeModel ?? round.relay?.toModel;
    const compactModel = modelId ? formatCompactModelLabel(modelId) : "";
    if (compactModel && engineName && !compactModel.toLowerCase().includes(engineName.toLowerCase())) {
      return `${engineName} · ${compactModel}`;
    }
    return compactModel || engineName;
  }, [providers, sender?.runtimeProviderId]);

  const liveRoundSummary = useMemo(() => {
    if (!isInProgress || showMainBody) return "";
    const fromTail = mobileCardSummary(tail.body ?? "");
    if (fromTail) return fromTail;
    if (isWaitingPhase) {
      if (group.activeSubagents.length > 0) {
        const sub = group.activeSubagents[0]!;
        return group.activeSubagents.length === 1
          ? tr("{engine} 子代理运行中：{title}…", "{engine} sub-agent running: {title}…", { engine: sub.providerName, title: sub.title })
          : tr("{n} 个跨引擎子代理运行中，完成后自动续跑…", "{n} sub-agents running; will resume automatically…", { n: group.activeSubagents.length });
      }
      return group.activeCommands.length > 0
        ? tr("后台命令运行中，完成后自动续跑…", "Background command running; will resume automatically…")
        : tr("异步监听等待中，触发后自动续跑…", "Waiting for trigger to resume automatically…");
    }
    if (tail.wokenBy && isEngineRelayTriggerKind(tail.wokenBy.kind)) {
      const engineLabel = resolveStepEngineLabel(tail);
      return engineLabel
        ? tr("正在由 {engine} 推进…", "Working with {engine}…", { engine: engineLabel })
        : tr("正在推进…", "Working…");
    }
    return tail.status === "queued"
      ? tr("排队等待开始推进…", "Queued to continue…")
      : tr("正在自主推进中…", "Working autonomously…");
  }, [isInProgress, showMainBody, tail, isWaitingPhase, group.activeCommands.length, group.activeSubagents, resolveStepEngineLabel, tr]);

  const chainWikiReceipts = useMemo(() => {
    if (!inlineWikiReceiptsByEntryId) return [];
    const collected: WikiUpdateReceipt[] = [];
    for (const r of group.rounds) {
      const list = inlineWikiReceiptsByEntryId.get(r.entry.id);
      if (list?.length) collected.push(...list);
    }
    const merged = mergeWikiUpdateReceipts(collected, wikiLatestSeqByPath, wikiMatterSeqsByPath);
    return merged ? [merged] : [];
  }, [group.rounds, inlineWikiReceiptsByEntryId, wikiLatestSeqByPath, wikiMatterSeqsByPath]);

  const tailProvId = tail.runtimeProviderId ?? tail.runSummary?.runtimeProviderId ?? tail.relay?.toProviderId ?? sender?.runtimeProviderId;
  const tailProvider = tailProvId ? providers.find((p) => p.id === tailProvId) : undefined;
  const tailRuntimeBadge = resolveStepEngineLabel(tail);
  const hasPlanRail = Boolean(group.executionPlan?.steps?.length)
    || (isInProgress && !showMainBody && group.activeSubagents.length > 0);
  const [expandedSubagentNodes, setExpandedSubagentNodes] = useState<Record<string, boolean>>({});
  const toggleSubagentNode = useCallback((key: string) => {
    setExpandedSubagentNodes((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const [sheetNowMs, setSheetNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!sheetOpen || group.activeSubagents.length === 0) return;
    setSheetNowMs(Date.now());
    const timer = window.setInterval(() => setSheetNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [sheetOpen, group.activeSubagents.length]);

  return (
    <div
      className="m-msg-row is-assistant m-autowork-row"
      data-stream-role="assistant"
      data-autonomous-phase={group.phase}
    >
      <div className="m-msg-meta is-turn-head">
        <MobileAvatarWithEngine agent={sender} provider={tailProvider} runtimeBadge={tailRuntimeBadge} />
        {incompletePill && <span className={`m-pill ${incompletePill.tone}`}>{incompletePill.label}</span>}
        <button
          type="button"
          className="m-autowork-trigger"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          data-running={isInProgress || undefined}
          onClick={() => setSheetOpen(true)}
        >
          {isInProgress && <span className="m-autowork-dot" aria-hidden="true" />}
          <span className="m-autowork-headline">
            <span className="m-autowork-primary">{headline.primary}</span>
            {headline.secondary && <span className="m-autowork-secondary"> · {headline.secondary}</span>}
          </span>
          <span className="m-sys-notice-chev" aria-hidden="true">›</span>
        </button>
        {!isInProgress && <time>{formatMobileTime(tail.at)}</time>}
      </div>
      <div className="m-bubble-assistant">
        {hasPlanRail ? (
          <MobileExecutionPlanRail
            plan={group.executionPlan}
            activeCommands={isInProgress ? group.activeCommands : []}
            activeSubagents={isInProgress ? group.activeSubagents : []}
            activeWatches={isInProgress ? group.activeWatches : []}
            live={isInProgress}
            incomplete={isIncomplete}
            liveActionLabel={isInProgress ? (liveRoundSummary || undefined) : undefined}
            documents={matterDocs}
            onOpenDocument={onOpenDocument}
          />
        ) : isInProgress && !showMainBody && liveRoundSummary ? (
          <div className="m-autowork-live-line" role="status">
            <span className="m-spinner is-sm" />
            <span className="m-autowork-live-text">{liveRoundSummary}</span>
          </div>
        ) : null}

        {showMainBody && (
          <>
            {deliverableBody ? (
              <>
                <MobileMarkdown
                  text={deliverableBody}
                  streaming={isRunningPhase}
                  superseded={hasSubsequent}
                  onOpenLink={onOpenLink}
                />
                {showRecovery ? (
                  <div style={{ marginTop: 10 }}>
                    <MobileRecoveryCard
                      status={isTailFailed ? "failed" : isTailInterrupted ? "interrupted" : "stopped"}
                      error={tail.error}
                      canRetry={workstationOnline && Boolean(onRetryTask)}
                      onRetry={onRetryTask ? () => onRetryTask(tail.taskId) : undefined}
                    />
                  </div>
                ) : isIncomplete ? (
                  <p className="m-terminal-note" role="status">
                    {tail.error?.trim() || (
                      isTailInterrupted
                        ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted. Above is the progress before interruption.")
                        : isTailStopped
                          ? tr("已停止。", "Stopped.")
                          : tr("未能完成，以上为失败前的输出。", "Could not complete. Above is the output before failure.")
                    )}
                  </p>
                ) : null}
              </>
            ) : showRecovery ? (
              <MobileRecoveryCard
                status={isTailFailed ? "failed" : isTailInterrupted ? "interrupted" : "stopped"}
                error={tail.error}
                canRetry={workstationOnline && Boolean(onRetryTask)}
                onRetry={onRetryTask ? () => onRetryTask(tail.taskId) : undefined}
              />
            ) : isIncomplete ? (
              <p className="m-terminal-note" role="status">
                {tail.error?.trim() || (
                  isTailStopped
                    ? tr("已停止", "Stopped")
                    : isTailFailed
                      ? tr("未能顺利完成", "Could not complete")
                      : tr("运行已中断", "Run interrupted")
                )}
              </p>
            ) : null}
          </>
        )}

        {renderArtifactChips(chainArtifacts)}
        {renderInlineDocs(
          hasPlanRail
            ? excludeMobileLinkedPlanDocument(chainDocs, group.executionPlan, matterDocs, Boolean(onOpenDocument))
            : chainDocs,
        )}
        {renderWikiReceiptsList(chainWikiReceipts)}
      </div>

      <MobileBottomSheet
        open={sheetOpen}
        tall
        title={tr("自主推进过程", "Autonomous Work")}
        subtitle={headline.secondary ? `${headline.primary} · ${headline.secondary}` : headline.primary}
        onClose={() => setSheetOpen(false)}
      >
        {sheetOpen && (
          <>
          {group.executionPlan && group.executionPlan.steps.length > 0 && (
            <div style={{ marginBottom: 12, padding: "8px 10px", borderRadius: 10, background: "var(--m-surface-subtle, rgba(127,127,127,0.08))" }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, opacity: 0.85 }}>
                {tr("阶段进度", "Stages")}
              </div>
              <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                {group.executionPlan.steps.map((step) => (
                  <li key={step.id} style={{ display: "flex", alignItems: "baseline", gap: 6, fontSize: 12.5, opacity: step.status === "completed" ? 0.65 : 1 }}>
                    <span aria-hidden="true">
                      {step.status === "completed" ? "✓" : step.status === "in_progress" ? "●" : step.status === "blocked" ? "!" : step.status === "skipped" ? "–" : "○"}
                    </span>
                    <span>{step.title}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          <ol className="m-autowork-timeline is-sheet" aria-label={tr("自主推进时间轴", "Autonomous work timeline")}>
            {group.rounds.map((round) => {
              const isTailRound = round === tail;
              const subNode: AutonomousSubagentNodeMeta | undefined = round.outcomeTrigger?.kind === "async_subagent_completed"
                ? round.outcomeTrigger.subagent
                : undefined;
              const hasLiveTailSubagents = isTailRound && isWaitingPhase && group.activeSubagents.length > 0;
              const isLive = isTailRound && isInProgress && !hasLiveTailSubagents;
              const isWarn = round.status === "failed"
                || (!subNode && (round.outcomeTrigger?.tone === "warn" || round.outcomeTrigger?.tone === "error"));
              const roundTime = formatAutonomousRoundTime(round);
              const roundTok = round.tokens > 0 ? `${formatCompactTokens(round.tokens)} tok` : undefined;
              const roundDur = formatAutonomousDurationLabel(round.durationMs);
              const stepEngine = group.hasEngineSwitch ? resolveStepEngineLabel(round) : "";
              const metaTag = isTailRound && isWaitingPhase && !hasLiveTailSubagents
                ? (group.activeCommands.length === 1
                    ? tr("后台 · {label}", "Bg · {label}", { label: group.activeCommands[0]!.label })
                    : group.activeCommands.length > 0
                      ? tr("后台运行中 ({n})", "Running ({n})", { n: group.activeCommands.length })
                      : group.activeWatches.length === 1
                        ? tr("监听 · {label}", "Watch · {label}", { label: group.activeWatches[0]!.label })
                        : tr("监听等待中", "Watching"))
                : isTailRound && isRunningPhase
                  ? (round.status === "queued" ? tr("排队中", "Queued") : tr("执行中", "Running"))
                  : (!subNode ? round.outcomeTrigger?.shortLabel : undefined);
              const suppressBody = isTailRound && showMainBody;
              const subNodeKey = subNode ? `${round.entry.id}:sub:${subNode.jobId ?? subNode.title}` : "";
              const subNodeOpen = subNodeKey ? Boolean(expandedSubagentNodes[subNodeKey]) : false;
              const subNodeWarn = subNode ? (subNode.status === "failed" || subNode.status === "timed_out") : false;
              const subNodeDur = subNode && subNode.durationMs >= 500
                ? formatElapsedDuration(Math.max(1, Math.round(subNode.durationMs / 1_000)), tr)
                : undefined;
              const subNodeSteps = subNode?.payload?.steps ?? [];
              const subNodeOutput = subNode?.payload?.output?.trim() || round.outcomeTrigger?.detail?.trim() || "";
              const subNodeError = subNode?.payload?.error;
              const subNodeExpandable = Boolean(subNodeSteps.length > 0 || subNodeOutput || subNodeError);
              return (
                <Fragment key={round.entry.id}>
                  <li className="m-autowork-tl-step" data-live={isLive || undefined}>
                    <span
                      className="m-autowork-glyph"
                      data-state={isLive ? "live" : isWarn ? "warn" : "done"}
                      aria-hidden="true"
                    >
                      {isLive ? <span className="m-autowork-dot" /> : isWarn ? "!" : "✓"}
                    </span>
                    <div className="m-autowork-step-content">
                      {round.runSummary ? (
                        <MobileExecutionTrace
                          key={round.runSummary.runId}
                          presentation="inline"
                          {...executionTrace(round.runSummary, round.entry.runSegment, round.entry.id)}
                        >
                          {({ trigger, detail }) => (
                            <>
                              <div className="m-autowork-step-head">
                                {roundTime && <time className="m-autowork-time-label">{roundTime}</time>}
                                {stepEngine && <span className="m-autowork-meta-tag">{stepEngine}</span>}
                                {metaTag && <span className="m-autowork-meta-tag">{metaTag}</span>}
                                {trigger}
                                {(roundDur || roundTok) && !trigger && (
                                  <span className="m-autowork-round-stats">
                                    {roundDur ?? ""}
                                    {roundDur && roundTok ? " · " : ""}
                                    {roundTok ?? ""}
                                  </span>
                                )}
                              </div>
                              {detail}
                            </>
                          )}
                        </MobileExecutionTrace>
                      ) : (
                        <div className="m-autowork-step-head">
                          {roundTime && <time className="m-autowork-time-label">{roundTime}</time>}
                          {stepEngine && <span className="m-autowork-meta-tag">{stepEngine}</span>}
                          {metaTag && <span className="m-autowork-meta-tag">{metaTag}</span>}
                        </div>
                      )}
                      {round.body && !suppressBody && (
                        <div className="m-autowork-step-body">
                          <MobileMarkdown
                            text={round.body}
                            streaming={round.status === "running"}
                            superseded={!isTailRound || hasSubsequent}
                            onOpenLink={onOpenLink}
                          />
                        </div>
                      )}
                    </div>
                  </li>

                  {subNode && (
                    <li
                      className="m-autowork-tl-step is-subagent"
                      data-status={subNode.status}
                      data-open={subNodeOpen || undefined}
                    >
                      <span
                        className="m-autowork-glyph"
                        data-state={subNodeWarn ? "warn" : "done"}
                        aria-hidden="true"
                      >
                        {subNodeWarn ? "!" : "✓"}
                      </span>
                      <div className="m-autowork-step-content">
                        {subNodeExpandable ? (
                          <button
                            type="button"
                            className="m-autowork-subagent-btn"
                            aria-expanded={subNodeOpen}
                            onClick={() => toggleSubagentNode(subNodeKey)}
                          >
                            <span className="m-autowork-subagent-engine">{subNode.providerName}</span>
                            <span className="m-autowork-subagent-title">{subNode.title}</span>
                            {subNode.detached && (
                              <span className="m-autowork-meta-tag">{tr("自动转后台", "Auto-detached")}</span>
                            )}
                            {subNode.stepCount > 0 && (
                              <span className="m-autowork-meta-tag">{tr("{n} 步", "{n} steps", { n: subNode.stepCount })}</span>
                            )}
                            {subNodeDur && <span className="m-autowork-meta-tag">{subNodeDur}</span>}
                            <span className="m-sys-notice-chev" data-open={subNodeOpen || undefined} aria-hidden="true">›</span>
                          </button>
                        ) : (
                          <div className="m-autowork-step-head">
                            <span className="m-autowork-subagent-engine">{subNode.providerName}</span>
                            <span className="m-autowork-subagent-title">{subNode.title}</span>
                            {subNodeDur && <span className="m-autowork-meta-tag">{subNodeDur}</span>}
                          </div>
                        )}
                        {subNodeOpen && subNodeExpandable && (
                          <div className="m-trace-step-sub m-subagent-body">
                            {subNodeSteps.length > 0 && (
                              <ul className="m-subagent-steps">
                                {subNodeSteps.map((s) => (
                                  <li key={s.id} className="m-subagent-subitem" data-status={s.status}>
                                    <span className="m-subagent-submark" aria-hidden="true">
                                      {s.status === "running" ? "●" : s.status === "failed" ? "×" : "✓"}
                                    </span>
                                    <span>{s.label}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {subNodeError && <div className="m-trace-err">{subNodeError}</div>}
                            {subNodeOutput && <pre className="m-subagent-output">{subNodeOutput}</pre>}
                          </div>
                        )}
                      </div>
                    </li>
                  )}

                  {hasLiveTailSubagents && group.activeSubagents.map((liveSub: ActiveAsyncSubagentSummary) => {
                    const liveSec = Math.max(0, Math.floor((sheetNowMs - liveSub.startedAt) / 1_000));
                    const liveDur = liveSec >= 1 ? formatElapsedDuration(liveSec, tr) : undefined;
                    return (
                    <li key={liveSub.jobId} className="m-autowork-tl-step is-subagent" data-live="true">
                      <span className="m-autowork-glyph" data-state="live" aria-hidden="true">
                        <span className="m-autowork-dot" />
                      </span>
                      <div className="m-autowork-step-content">
                        <div className="m-autowork-step-head">
                          <span className="m-autowork-subagent-engine">{liveSub.providerName}</span>
                          <span className="m-autowork-subagent-title">{liveSub.title}</span>
                          {liveSub.detachedFromSync && (
                            <span className="m-autowork-meta-tag">{tr("已转后台", "Detached")}</span>
                          )}
                          {liveSub.stepCount > 0 && (
                            <span className="m-autowork-meta-tag">{tr("{n} 步", "{n} steps", { n: liveSub.stepCount })}</span>
                          )}
                          {liveDur && (
                            <span className="m-autowork-meta-tag">{liveDur}</span>
                          )}
                          <span className="m-pill is-busy">{tr("执行中", "Running")}</span>
                        </div>
                        {liveSub.activeLabel && (
                          <div className="m-autowork-subagent-live">{liveSub.activeLabel}</div>
                        )}
                      </div>
                    </li>
                    );
                  })}
                </Fragment>
              );
            })}
          </ol>
          </>
        )}
      </MobileBottomSheet>
    </div>
  );
}

export function MobileMatterThread({
  taskId,
  matter,
  xray,
  threadModel,
  presentationCtx,
  inputArtifactsById,
  artifactsById,
  entryDocsById,
  entryApprovalsById,
  inlineWikiReceiptsByEntryId,
  wikiLatestSeqByPath,
  wikiMatterSeqsByPath,
  receipts,
  pendingDecisions,
  interactionState,
  queued,
  isRunning,
  summary,
  sidebarStatusLabel,
  store,
  target,
  approvalTarget,
  approvalDeckRef,
  historyControl,
  onOpenLink,
  onOpenDocument,
  onPreviewArtifact,
  onPreviewToolImage,
  onFetchWikiDiff,
  onRollbackWiki,
  onRollbackWikiRevisions,
  onReceiptsChanged,
  onRetryTask,
  onRetryWithProvider,
  onApprovalResolved,
  onReviewAction,
  onUndoLearningReceipt,
  actedReviews,
  busyReview,
}: {
  taskId: string;
  matter: MatterSummary | null;
  xray: MatterXray | null;
  threadModel: MatterThreadModel | null;
  presentationCtx: MatterTimelinePresentationContext;
  inputArtifactsById: ReadonlyMap<string, Artifact>;
  artifactsById: ReadonlyMap<string, Artifact>;
  entryDocsById?: ReadonlyMap<string, readonly MatterDocument[]>;
  entryApprovalsById?: ReadonlyMap<string, readonly ApprovalRequest[]>;
  inlineWikiReceiptsByEntryId?: ReadonlyMap<string, readonly WikiUpdateReceipt[]>;
  wikiLatestSeqByPath?: ReadonlyMap<string, number>;
  wikiMatterSeqsByPath?: ReadonlyMap<string, readonly number[]>;
  receipts?: readonly MatterThreadReceipt[];
  pendingDecisions: readonly ApprovalRequest[];
  interactionState: MatterInteractionState;
  queued: boolean;
  isRunning: boolean;
  summary: string;
  sidebarStatusLabel?: string;
  store: MobileWorkspaceStore;
  target?: MatterAttentionTarget;
  approvalTarget?: RefObject<HTMLDivElement | null>;
  approvalDeckRef?: RefObject<HTMLDivElement | null>;
  historyControl?: ReactNode;
  onOpenLink?: (href: string) => void;
  onOpenDocument?: (doc: MatterDocument) => void;
  onPreviewArtifact?: (artifact: Artifact) => void;
  onPreviewToolImage?: (target: MobileToolImageTarget) => void;
  onFetchWikiDiff?: (params: {
    projectId: string;
    relativePath: string;
    fromRevision?: number;
    toRevision?: number;
  }) => Promise<{ unified?: string } | null>;
  onRollbackWiki?: (projectId: string, matterId: string, force: boolean) => Promise<MobileWikiRollbackResult>;
  onRollbackWikiRevisions?: MobileScopedWikiRollbackFn;
  onReceiptsChanged?: () => void;
  onRetryTask?: (targetTaskId: string) => Promise<void> | void;
  onRetryWithProvider?: (providerId: string) => Promise<void> | void;
  onApprovalResolved?: (approvalId: string) => void;
  onReviewAction?: (reviewId: string, action: "revise" | "accept") => Promise<void> | void;
  onUndoLearningReceipt?: (receipt: LearningReceiptLike) => Promise<void> | void;
  actedReviews?: Readonly<Record<string, "revise" | "accept">>;
  busyReview?: { reviewId: string; action: "revise" | "accept" } | null;
}) {
  const { tr } = useI18n();
  const ownerId = matter?.ownerAgentId || matter?.task.assigneeAgentId || "";
  const owner = store.agentsById.get(ownerId);
  const rootRun = matter ? xray?.runsByTask?.[matter.task.id] : undefined;
  const rootActorId = matter ? resolveMatterRootTurnAgentId(matter, rootRun) : ownerId;
  const rootActor = store.agentsById.get(rootActorId);
  const hasRootReportAuthor = Boolean(rootRun?.agentId || matter?.task.assigneeAgentId);
  const matterDocs = xray?.documents ?? [];
  const rootStatus = matter?.task.status;
  const isRootActive = rootStatus === "queued" || rootStatus === "running";
  const isRootFailed = rootStatus === "failed";
  const isRootStopped = rootStatus === "stopped";
  const isRootInterrupted = rootStatus === "interrupted";
  const isRootIncompleteTerminal = isRootFailed || isRootStopped || isRootInterrupted;

  const executionTrace = (run?: MatterRunSummary, segment?: MatterRunTraceSegment, entryId?: string, plannedSubtasks?: ReactNode) => ({
    plannedSubtasks,
    runId: run?.runId,
    scope: { taskId },
    count: segment?.traceCount !== undefined ? segment.traceCount : run?.traceCount,
    traceDigest: !segment || segment.window?.isTail ? run?.traceDigest : undefined,
    cliLogCount: run?.cliLogCount,
    tools: segment?.tools ?? run?.tools,
    mediaTools: segment ? segment.mediaTools : run?.mediaTools,
    segmentWindow: segment?.window,
    thinking: segment?.thinking ?? run?.thinking,
    approvals: entryId ? entryApprovalsById?.get(entryId) : undefined,
    status: run?.status,
    createdAt: run?.startedAt,
    updatedAt: run?.finishedAt ?? run?.updatedAt,
    durationMs: run?.durationMs,
    runtimeKind: run?.runtimeKind,
    runtimeProviderId: run?.runtimeProviderId,
    model: run?.runtimeModel,
    usage: run?.usage,
    workstationOnline: store.workstationOnline,
    onPreviewArtifact,
    onPreviewToolImage,
  });

  const handleArtifactTap = (art: Artifact) => {
    if (onPreviewArtifact && isMobilePreviewableArtifact(art)) {
      onPreviewArtifact(art);
      return;
    }
    void store.downloadArtifact(art.id, art.name);
  };

  const renderArtifactChips = (arts: readonly Artifact[]) => (
    arts.length > 0 ? (
      <div className="m-att-list">
        {arts.map((art) => (
          <button
            key={art.id}
            type="button"
            className="m-att-chip"
            disabled={!store.workstationOnline}
            onClick={() => handleArtifactTap(art)}
          >
            <span>📎 {art.name}</span>
          </button>
        ))}
      </div>
    ) : null
  );

  const renderInlineDocs = (docs: readonly MatterDocument[] | undefined) => (
    docs && docs.length > 0 ? (
      <div className="m-inline-doc-list" aria-label={tr("本轮产出的方案与文档", "Proposals and documents from this turn")}>
        {docs.map((doc) => (
          <MobileInlineDocCard
            key={doc.id}
            doc={doc}
            onOpen={(d) => onOpenDocument?.(d)}
          />
        ))}
      </div>
    ) : null
  );

  const renderWikiReceiptsList = (list: readonly WikiUpdateReceipt[]) => (
    list.length > 0 ? (
      <MobileInlineTurnWikiReceipts
        receipts={list}
        matterId={taskId}
        workstationOnline={store.workstationOnline}
        onOpenLink={onOpenLink}
        onFetchWikiDiff={onFetchWikiDiff}
        onRollbackWiki={onRollbackWiki}
        onRollbackWikiRevisions={onRollbackWikiRevisions}
        onChanged={onReceiptsChanged}
      />
    ) : null
  );

  const renderEntryWikiReceipts = (entryId: string) => {
    const list = inlineWikiReceiptsByEntryId?.get(entryId);
    return list?.length ? renderWikiReceiptsList(list) : null;
  };

  const claimedFollowupAttachmentIds = useMemo(() => {
    const claimed = new Set<string>();
    for (const ev of xray?.timeline ?? []) {
      if (ev.kind === "mail" && ev.subKind === "boss_instruction") {
        for (const id of ev.artifactIds ?? []) claimed.add(id);
      }
    }
    return claimed;
  }, [xray?.timeline]);

  const rootInputArtifacts = useMemo(() => {
    if (Array.isArray(matter?.task.attachmentIds)) {
      return matter.task.attachmentIds
        .map((id) => inputArtifactsById.get(id) ?? artifactsById.get(id))
        .filter((a): a is Artifact => Boolean(a));
    }
    return (xray?.inputArtifacts ?? []).filter((a) => !claimedFollowupAttachmentIds.has(a.id));
  }, [matter?.task.attachmentIds, inputArtifactsById, artifactsById, xray?.inputArtifacts, claimedFollowupAttachmentIds]);

  const renderFallbackAttachmentNames = (names: readonly string[]) => (
    names.length > 0 ? (
      <div className="m-att-list">
        {names.map((name, idx) => (
          <span key={`${name}-${idx}`} className="m-att-chip is-static">
            <span>📎 {name}</span>
          </span>
        ))}
      </div>
    ) : null
  );

  const interleavedItems = useMemo(
    () => interleaveThreadEntriesAndReceipts(threadModel?.entries ?? [], receipts ? [...receipts] : []),
    [threadModel?.entries, receipts],
  );
  const allEntries = threadModel?.entries ?? [];

  const entryPresentations = useMemo(() => {
    const map = new Map<string, MatterTimelinePresentation>();
    for (const entry of allEntries) {
      if (entry.kind === "timeline") {
        map.set(entry.item.id, classifyMatterTimelineItem(entry.item, presentationCtx));
      }
    }
    return map;
  }, [allEntries, presentationCtx]);

  const autonomousWork = useMemo(() => (
    matter && threadModel
      ? buildMatterAutonomousWorkModel({
          matter,
          entries: allEntries,
          presentations: entryPresentations,
          runsByTask: xray?.runsByTask ?? {},
          rootRunSummary: rootRun,
          activeAsyncCommands: xray?.activeAsyncCommands ?? matter.activeAsyncCommands ?? [],
          activeAsyncSubagents: xray?.activeAsyncSubagents ?? matter.activeAsyncSubagents ?? [],
          activeWakeupWatches: (xray?.activeWakeupWatches ?? matter.activeWakeupWatches ?? []).filter((w) => w.status === "active"),
        })
      : {
          groups: [],
          groupByAnchorEntryId: new Map<string, MatterAutonomousWorkGroup>(),
          foldedEntryIds: new Set<string>(),
          groupByTaskId: new Map<string, MatterAutonomousWorkGroup>(),
        }
  ), [
    matter,
    threadModel,
    allEntries,
    entryPresentations,
    xray?.runsByTask,
    rootRun,
    xray?.activeAsyncCommands,
    matter?.activeAsyncCommands,
    xray?.activeAsyncSubagents,
    matter?.activeAsyncSubagents,
    xray?.activeWakeupWatches,
    matter?.activeWakeupWatches,
  ]);

  const collabWork = useMemo(() => {
    const excluded = new Set<string>(autonomousWork.foldedEntryIds);
    for (const id of autonomousWork.groupByAnchorEntryId.keys()) excluded.add(id);
    return buildMobileCollaborationGroups({
      entries: allEntries,
      presentations: entryPresentations,
      excludedEntryIds: excluded,
    });
  }, [allEntries, entryPresentations, autonomousWork.foldedEntryIds, autonomousWork.groupByAnchorEntryId]);

  const reviewList = useMemo(() => {
    const seen = new Set<string>();
    const list: TaskReview[] = [];
    for (const group of Object.values(xray?.reviewsByTask ?? {})) {
      for (const rev of group ?? []) {
        if (!rev?.id || seen.has(rev.id)) continue;
        seen.add(rev.id);
        list.push(rev);
      }
    }
    return list;
  }, [xray?.reviewsByTask]);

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

  const persistedLearningKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of allEntries) {
      if (entry.kind !== "timeline") continue;
      const receipt = extractLearningReceiptFromTimelineItem(entry.item);
      if (receipt) keys.add(learningReceiptIdentity(receipt));
    }
    return keys;
  }, [allEntries]);

  const extraLiveLearningReceipts = useMemo(
    () => (store.liveLearningReceipts ?? []).filter(
      (rec) => rec.rootTaskId === taskId && !persistedLearningKeys.has(learningReceiptIdentity(rec)),
    ),
    [store.liveLearningReceipts, taskId, persistedLearningKeys],
  );

  const effectiveUndoLearning = onUndoLearningReceipt
    ?? (store.undoLearningReceipt
      ? (receipt: LearningReceiptLike) => store.undoLearningReceipt({
          scope: receipt.scope,
          key: receipt.key,
          receiptId: receipt.id,
          previousValue: receipt.previousValue,
          rootTaskId: receipt.rootTaskId ?? taskId,
        }).then(() => {})
      : undefined);

  const effectiveReviewAction = onReviewAction
    ?? (store.handleReviewAction
      ? (reviewId: string, action: "revise" | "accept") => store.handleReviewAction({ taskId, reviewId, action }).then(() => {})
      : undefined);

  return (
    <>
      {historyControl}
      {matter && xray?.threadPage?.rootTurnIncluded !== false && (
        <MobileUserBubbleRow
          text={matter.task.text ?? ""}
          hasAttachments={rootInputArtifacts.length > 0}
          footer={<time>{formatMobileTime(matter.task.createdAt)}</time>}
          agents={store.agents}
          attachments={renderArtifactChips(rootInputArtifacts)}
        />
      )}

      {interleavedItems.map(function renderThreadItem(threadItem, indexOrNested: number | true): ReactNode {
        const nestedPlannedStep = indexOrNested === true;
        if (threadItem.kind === "receipt") {
          return (
            <MobileThreadReceiptRow
              key={threadItem.receipt.id}
              receipt={threadItem.receipt}
              matterId={taskId}
              workstationOnline={store.workstationOnline}
              onOpenLink={onOpenLink}
              onFetchWikiDiff={onFetchWikiDiff}
              onRollbackWiki={onRollbackWiki}
              onRollbackWikiRevisions={onRollbackWikiRevisions}
              onChanged={onReceiptsChanged}
            />
          );
        }

        const { entry, entryIndex } = threadItem;
        const entries = allEntries;
        if (!nestedPlannedStep && threadModel?.foldedPlannedSubtaskEntryIds?.has(entry.id)) return null;
        const renderPlannedGroup = (anchorId?: string) => {
          const group = anchorId ? threadModel?.plannedSubtasksByEntryId?.get(anchorId) : undefined;
          if (!group || nestedPlannedStep) return undefined;
          return (
            <PlannedSubtaskTraceGroup
              key={anchorId}
              group={group}
              renderChild={({ entry: child, entryIndex: index }) =>
                renderThreadItem({ kind: "entry", entry: child, entryIndex: index }, true)}
            />
          );
        };
        if (!nestedPlannedStep && threadModel?.plannedSubtasksByEntryId?.get(entry.id)?.fallback) {
          return <div key={entry.id} className="m-run-segment-row">{renderPlannedGroup(entry.id)}</div>;
        }
        const traceWithPlannedSubtasks = (run?: MatterRunSummary, segment?: MatterRunTraceSegment, entryId?: string) =>
          executionTrace(run, segment, entryId, renderPlannedGroup(entryId));

        if (autonomousWork.foldedEntryIds.has(entry.id) || collabWork.foldedEntryIds.has(entry.id)) {
          return null;
        }
        const collabGroup = collabWork.groupByAnchorEntryId.get(entry.id);
        if (collabGroup) {
          return (
            <MobileParallelCollabRow
              key={collabGroup.id}
              group={collabGroup}
              agentsById={store.agentsById}
              runsByTask={xray?.runsByTask}
              matterDocs={matterDocs}
              artifactsById={artifactsById}
              entryDocsById={entryDocsById}
              entryApprovalsById={entryApprovalsById}
              inlineWikiReceiptsByEntryId={inlineWikiReceiptsByEntryId}
              wikiLatestSeqByPath={wikiLatestSeqByPath}
              wikiMatterSeqsByPath={wikiMatterSeqsByPath}
              pendingDecisions={pendingDecisions}
              entries={entries}
              workstationOnline={store.workstationOnline}
              executionTrace={traceWithPlannedSubtasks}
              renderArtifactChips={renderArtifactChips}
              renderInlineDocs={renderInlineDocs}
              renderWikiReceiptsList={renderWikiReceiptsList}
              onOpenLink={onOpenLink}
              onRetryTask={onRetryTask}
            />
          );
        }
        const autonomousGroup = autonomousWork.groupByAnchorEntryId.get(entry.id);
        if (autonomousGroup) {
          const sender = store.agentsById.get(autonomousGroup.agentId) ?? owner;
          const authorName = sender?.name ?? owner?.name ?? tr("数字伙伴", "Partner");
          return (
            <MobileAutonomousWorkRow
              key={autonomousGroup.id}
              group={autonomousGroup}
              sender={sender}
              authorName={authorName}
              providers={store.providers}
              matterDocs={matterDocs}
              artifactsById={artifactsById}
              entryDocsById={entryDocsById}
              inlineWikiReceiptsByEntryId={inlineWikiReceiptsByEntryId}
              wikiLatestSeqByPath={wikiLatestSeqByPath}
              wikiMatterSeqsByPath={wikiMatterSeqsByPath}
              hasSubsequent={hasSubsequentConversationAfter(entries, entryIndex)}
              interactionState={interactionState}
              workstationOnline={store.workstationOnline}
              executionTrace={traceWithPlannedSubtasks}
              renderArtifactChips={renderArtifactChips}
              renderInlineDocs={renderInlineDocs}
              renderWikiReceiptsList={renderWikiReceiptsList}
              onOpenDocument={onOpenDocument}
              onOpenLink={onOpenLink}
              onRetryTask={onRetryTask}
            />
          );
        }

        if (entry.kind === "root_report" && matter?.task.result?.text) {
          const rootReportArtifacts = dedupeTurnArtifacts(
            matter.task.result.artifacts ?? [],
            { replyText: matter.task.result.text, matterDocs },
          );
          const showRootRecovery = isRootIncompleteTerminal
            && (!threadModel?.hasFollowupAfterRoot || matter.task.waitingMeta?.lockedRuntimeTaskId === matter.task.id)
            && interactionState === "needs_review";
          const rootResultPill = isRootInterrupted
            ? { label: tr("中断前进展", "Before interruption"), tone: "is-warn" }
            : isRootStopped
              ? { label: tr("停止前输出", "Before stop"), tone: "is-muted" }
              : isRootFailed
                ? { label: tr("失败前输出", "Before failure"), tone: "is-danger" }
                : null;
          const rootProvId = rootRun?.runtimeProviderId ?? matter?.task.runtimeProviderId ?? rootActor?.runtimeProviderId;
          const rootProv = (store.providers ?? []).find((p) => p.id === rootProvId);
          const rootRuntimeBadge = (() => {
            const provName = rootProv ? (findRuntimeCatalogEntry(rootProv)?.shortName ?? rootProv.name) : "";
            const modelShort = rootRun?.runtimeModel ? formatCompactModelLabel(rootRun.runtimeModel) : "";
            return [provName, modelShort].filter(Boolean).join(" · ");
          })();
          const hasSubsequentRootReport = Boolean(threadModel?.hasFollowupAfterRoot)
            || hasSubsequentConversationAfter(entries, entryIndex);
          const rootReportCmds = !hasSubsequentRootReport
            ? (xray?.activeAsyncCommands ?? matter?.activeAsyncCommands ?? [])
                .filter((cmd) => cmd.wakeOnComplete !== false && (!cmd.taskId || cmd.taskId === matter.task.id))
            : [];
          const rootReportSubagents = !hasSubsequentRootReport
            ? (xray?.activeAsyncSubagents ?? matter?.activeAsyncSubagents ?? [])
                .filter((sub) => sub.wakeOnComplete !== false && (!sub.taskId || sub.taskId === matter.task.id))
            : [];
          const rootReportWatches = !hasSubsequentRootReport
            ? (xray?.activeWakeupWatches ?? matter?.activeWakeupWatches ?? [])
                .filter((w) => w.status === "active" && (!w.taskId || w.taskId === matter.task.id))
            : [];
          const rootReportIsLiveOrWaiting = isRootActive
            || rootReportCmds.length > 0
            || rootReportSubagents.length > 0
            || rootReportWatches.length > 0;
          const rootReportPlan = matter.executionPlan?.steps?.length
            && (
              matter.executionPlan.updatedByTaskId === matter.task.id
              || matter.executionPlan.chainStartTaskId === matter.task.id
              || Boolean(matter.executionPlan.taskIds?.includes(matter.task.id))
              || (!hasSubsequentRootReport && rootReportIsLiveOrWaiting)
            )
            ? matter.executionPlan
            : undefined;
          const showRootReportRail = Boolean(rootReportPlan || rootReportSubagents.length > 0 || rootReportCmds.length > 0 || rootReportWatches.length > 0);
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(hasRootReportAuthor || rootResultPill || rootRuntimeBadge) && (
                <>
                  {(hasRootReportAuthor || rootProv) && (
                    <MobileAvatarWithEngine agent={rootActor} provider={rootProv} runtimeBadge={rootRuntimeBadge} />
                  )}
                  {rootResultPill && <span className={`m-pill ${rootResultPill.tone}`}>{rootResultPill.label}</span>}
                </>
              )}
              fallbackSubtitle={rootRuntimeBadge || rootActor?.name}
              time={formatMobileTime(entry.at)}
              trace={traceWithPlannedSubtasks(rootRun, entry.runSegment, entry.id)}
            >
              {showRootReportRail && (
                <MobileExecutionPlanRail
                  plan={rootReportPlan}
                  activeCommands={rootReportCmds}
                  activeSubagents={rootReportSubagents}
                  activeWatches={rootReportWatches}
                  live={rootReportIsLiveOrWaiting}
                  incomplete={isRootIncompleteTerminal}
                  liveActionLabel={rootReportIsLiveOrWaiting ? rootRun?.traceDigest?.activeLabel : undefined}
                  documents={matterDocs}
                  onOpenDocument={onOpenDocument}
                />
              )}
              <MobileMarkdown
                text={matter.task.result.text}
                streaming={isRootActive}
                superseded={hasSubsequentRootReport}
                onOpenLink={onOpenLink}
              />
              {showRootRecovery ? (
                <div style={{ marginTop: 10 }}>
                  <MobileRecoveryCard
                    status={isRootFailed ? "failed" : isRootInterrupted ? "interrupted" : "stopped"}
                    error={matter.task.error}
                    canRetry={store.workstationOnline && Boolean(onRetryTask)}
                    onRetry={onRetryTask ? () => onRetryTask(matter.task.id) : undefined}
                    availableProviders={store.providers}
                    currentProviderId={rootProvId}
                    onRetryWithProvider={onRetryWithProvider}
                  />
                </div>
              ) : isRootIncompleteTerminal ? (
                <p className="m-terminal-note" role="status">
                  {matter.task.error?.trim() || (
                    isRootInterrupted
                      ? tr("任务因应用关闭或重启而中断，以上为中断前的阶段进展。", "Task was interrupted. Above is the progress before interruption.")
                      : isRootStopped
                        ? tr("已停止本轮回复，可继续补充指示或重试。", "Stopped this reply. You can add instructions or retry.")
                        : tr("任务未能完成，以上为失败前的阶段输出。", "Task could not be completed. Above is the output before failure.")
                  )}
                </p>
              ) : null}
              {renderArtifactChips(rootReportArtifacts)}
              {renderInlineDocs(
                showRootReportRail
                  ? excludeMobileLinkedPlanDocument(entryDocsById?.get(entry.id), rootReportPlan, matterDocs, Boolean(onOpenDocument))
                  : entryDocsById?.get(entry.id),
              )}
              {renderEntryWikiReceipts(entry.id)}
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "root_interim") {
          if (queued || !store.workstationOnline) {
            return (
              <div key={entry.id} className="m-bubble-system" data-stream-role="notice">
                {summary || tr("电脑离线，暂时无法查看实时进度。", "This computer is offline. Live progress is unavailable.")}
              </div>
            );
          }
          const rootInterimBody = resolveRootInterimBody({
            isRootActive,
            hasRootRun: Boolean(rootRun),
            taskStatus: rootStatus ?? "running",
            bossSummary: summary,
          });
          const interimProvId = rootRun?.runtimeProviderId ?? matter?.task.runtimeProviderId ?? rootActor?.runtimeProviderId;
          const interimProv = (store.providers ?? []).find((p) => p.id === interimProvId);
          const interimBadge = [
            interimProv ? (findRuntimeCatalogEntry(interimProv)?.shortName ?? interimProv.name) : "",
            rootRun?.runtimeModel ? formatCompactModelLabel(rootRun.runtimeModel) : "",
          ].filter(Boolean).join(" · ");
          const hasSubsequentRoot = hasSubsequentConversationAfter(entries, entryIndex);
          const rootPlan = !hasSubsequentRoot && matter?.executionPlan?.steps?.length
            && (
              isRootActive
              || matter.executionPlan.updatedByTaskId === matter.task.id
              || matter.executionPlan.chainStartTaskId === matter.task.id
              || Boolean(matter.executionPlan.taskIds?.includes(matter.task.id))
            )
            ? matter.executionPlan
            : undefined;
          const rootActiveCmds = (xray?.activeAsyncCommands ?? matter?.activeAsyncCommands ?? [])
            .filter((cmd) => cmd.wakeOnComplete !== false && (!cmd.taskId || cmd.taskId === matter?.task.id));
          const rootActiveSubagents = (xray?.activeAsyncSubagents ?? matter?.activeAsyncSubagents ?? [])
            .filter((sub) => sub.wakeOnComplete !== false && (!sub.taskId || sub.taskId === matter?.task.id));
          const rootActiveWatches = (xray?.activeWakeupWatches ?? matter?.activeWakeupWatches ?? [])
            .filter((w) => w.status === "active" && (!w.taskId || w.taskId === matter?.task.id));
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={<MobileAvatarWithEngine agent={rootActor} provider={interimProv} runtimeBadge={interimBadge} />}
              fallbackSubtitle={interimBadge || rootActor?.name}
              time={isRootActive || isRunning ? "" : sidebarStatusLabel}
              trace={traceWithPlannedSubtasks(rootRun, entry.runSegment, entry.id)}
            >
              {(rootPlan || rootActiveSubagents.length > 0) && (
                <MobileExecutionPlanRail
                  plan={rootPlan}
                  activeCommands={rootActiveCmds}
                  activeSubagents={rootActiveSubagents}
                  activeWatches={rootActiveWatches}
                  live={isRootActive || isRunning || rootActiveCmds.length > 0 || rootActiveSubagents.length > 0 || rootActiveWatches.length > 0}
                  liveActionLabel={rootRun?.traceDigest?.activeLabel}
                  documents={matterDocs}
                  onOpenDocument={onOpenDocument}
                />
              )}
              {rootInterimBody?.kind === "summary" ? (
                <MobileMarkdown
                  text={rootInterimBody.text}
                  streaming={isRunning}
                  onOpenLink={onOpenLink}
                />
              ) : (isRootActive || isRunning) && !rootPlan ? (
                <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                  <span className="m-spinner is-sm" />
                  <span>
                    {rootInterimBody?.text || tr("正在处理中…", "Processing…")}
                  </span>
                </div>
              ) : null}
              {renderInlineDocs(
                (rootPlan || rootActiveSubagents.length > 0)
                  ? excludeMobileLinkedPlanDocument(entryDocsById?.get(entry.id), rootPlan, matterDocs, Boolean(onOpenDocument))
                  : entryDocsById?.get(entry.id),
              )}
              {renderEntryWikiReceipts(entry.id)}
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "root_terminal") {
          const canRetryRoot = (!threadModel?.hasFollowupAfterRoot
            || Boolean(matter && matter.task.waitingMeta?.lockedRuntimeTaskId === matter.task.id))
            && interactionState === "needs_review"
            && store.workstationOnline
            && Boolean(onRetryTask);
          const termProvId = rootRun?.runtimeProviderId ?? matter?.task.runtimeProviderId ?? rootActor?.runtimeProviderId;
          const termProv = (store.providers ?? []).find((p) => p.id === termProvId);
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={<MobileAvatarWithEngine agent={rootActor} provider={termProv} />}
              fallbackSubtitle={rootActor?.name}
              time={formatMobileTime(entry.at)}
              trace={traceWithPlannedSubtasks(rootRun, entry.runSegment, entry.id)}
            >
              <MobileRecoveryCard
                status={isRootFailed ? "failed" : isRootInterrupted ? "interrupted" : "stopped"}
                error={matter?.task.error}
                canRetry={canRetryRoot}
                onRetry={onRetryTask && matter ? () => onRetryTask(matter.task.id) : undefined}
                availableProviders={store.providers}
                currentProviderId={termProvId}
                onRetryWithProvider={onRetryWithProvider}
              />
              {renderInlineDocs(entryDocsById?.get(entry.id))}
              {renderEntryWikiReceipts(entry.id)}
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "run_segment") {
          return (
            <div key={entry.id} className="m-run-segment-row" data-stream-role="notice">
              <MobileExecutionTrace key={entry.id} {...traceWithPlannedSubtasks(entry.runSummary, entry.segment, entry.id)} />
            </div>
          );
        }

        if (entry.kind === "timeline") {
          const item = entry.item;
          const learningReceipt = extractLearningReceiptFromTimelineItem(item);
          if (learningReceipt) {
            const undone = learningReceipt.undone === true
              || (store.undoneLearningKeys?.has(learningReceipt.id) ?? false)
              || (store.undoneLearningKeys?.has(learningReceiptIdentity(learningReceipt)) ?? false);
            return (
              <MobileLearningReceiptRow
                key={entry.id}
                receipt={learningReceipt}
                workstationOnline={store.workstationOnline}
                undone={undone}
                onUndo={effectiveUndoLearning}
              />
            );
          }

          const presentation = classifyMatterTimelineItem(item, presentationCtx);

          if (presentation.kind === "hidden") {
            return null;
          }

          if (presentation.kind === "system_notice") {
            return <MobileSystemNoticeRow key={entry.id} notice={presentation} />;
          }

          if (presentation.kind === "user_bubble") {
            const userAttachments = (item.artifactIds ?? [])
              .map((id) => inputArtifactsById.get(id) ?? artifactsById.get(id))
              .filter((a): a is Artifact => Boolean(a));
            const fallbackNames = userAttachments.length === 0 && Array.isArray(item.metadata?.attachmentNames)
              ? item.metadata.attachmentNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
              : [];
            const hasUserAttachments = userAttachments.length > 0 || fallbackNames.length > 0;
            const displayAt = typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at;
            const deliveryMode = typeof item.metadata?.deliveryMode === "string" ? item.metadata.deliveryMode : undefined;
            return (
              <MobileUserBubbleRow
                key={entry.id}
                text={item.body || item.title}
                hasAttachments={hasUserAttachments}
                emptyTextFlag={item.metadata?.emptyText === true}
                footer={(
                  <>
                    {deliveryMode === "steer" && (
                      <span className="m-user-foot-tag">{tr("已实时插话", "Steered live")}</span>
                    )}
                    {deliveryMode === "interrupt" && (
                      <span className="m-user-foot-tag">{tr("已立即插入", "Inserted now")}</span>
                    )}
                    <time>{formatMobileTime(displayAt)}</time>
                  </>
                )}
                agents={store.agents}
                attachments={userAttachments.length > 0
                  ? renderArtifactChips(userAttachments)
                  : renderFallbackAttachmentNames(fallbackNames)}
              />
            );
          }

          if (presentation.kind === "followup") {
            const sender = item.fromAgentId ? store.agentsById.get(item.fromAgentId) : owner;
            const authorName = sender?.name ?? owner?.name ?? tr("数字伙伴", "Partner");
            const followupStatus = resolveFollowupTimelineStatus(item);
            const isFollowupActive = followupStatus === "queued" || followupStatus === "running";
            const isFollowupSwitching = followupStatus === "queued" && isSwitchingFollowupTimelineItem(item);
            const isFollowupInterrupted = followupStatus === "interrupted";
            const isFollowupStopped = followupStatus === "stopped";
            const isFollowupFailed = followupStatus === "failed";
            const isFollowupIncompleteTerminal = isFollowupInterrupted || isFollowupStopped || isFollowupFailed;
            const followupRun = item.taskId ? xray?.runsByTask?.[item.taskId] : undefined;
            const followupBody = (item.body ?? "").trim();
            const followupError = typeof item.metadata?.error === "string" ? item.metadata.error : followupRun?.error;
            const followupDisplayAt = typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at;
            const hasSubsequent = hasSubsequentConversationAfter(entries, entryIndex);
            const attachedArts = dedupeTurnArtifacts(
              (item.artifactIds ?? [])
                .map((id) => artifactsById.get(id))
                .filter((a): a is Artifact => Boolean(a)),
              { replyText: item.body, matterDocs },
            );
            const entryDocs = entryDocsById?.get(entry.id);
            const followupPill = isFollowupSwitching
              ? { label: tr("切换中", "Switching"), tone: "is-accent" }
              : followupStatus === "queued"
                ? { label: tr("排队中", "Queued"), tone: "is-muted" }
                : followupStatus === "running" && !followupRun
                  ? { label: tr("执行中", "Running"), tone: "is-accent" }
                  : isFollowupInterrupted && followupBody
                    ? { label: tr("中断前进展", "Before interruption"), tone: "is-warn" }
                    : isFollowupStopped && followupBody
                      ? { label: tr("停止前输出", "Before stop"), tone: "is-muted" }
                      : isFollowupFailed && followupBody
                        ? { label: tr("失败前输出", "Before failure"), tone: "is-danger" }
                        : null;
            if (!followupBody && !isFollowupActive && !isFollowupIncompleteTerminal && attachedArts.length === 0 && !followupRun && !entryDocs?.length) {
              return null;
            }
            const showFollowupRecovery = isFollowupIncompleteTerminal
              && Boolean(item.taskId)
              && (!hasSubsequent || matter?.task.waitingMeta?.lockedRuntimeTaskId === item.taskId)
              && interactionState === "needs_review";
            const followupProvId = followupRun?.runtimeProviderId
              ?? (typeof item.metadata?.relayToProviderId === "string" ? item.metadata.relayToProviderId : undefined)
              ?? sender?.runtimeProviderId
              ?? owner?.runtimeProviderId;
            const followupProv = (store.providers ?? []).find((p) => p.id === followupProvId);
            const followupRuntimeBadge = (() => {
              const provName = followupProv ? (findRuntimeCatalogEntry(followupProv)?.shortName ?? followupProv.name) : "";
              const modelShort = followupRun?.runtimeModel ? formatCompactModelLabel(followupRun.runtimeModel) : "";
              return [provName, modelShort].filter(Boolean).join(" · ");
            })();
            if (isDelegatedCrossEngineTurn(item)) {
              const retProvId = typeof item.metadata?.returnToProviderId === "string" ? item.metadata.returnToProviderId : undefined;
              const retProv = retProvId ? (store.providers ?? []).find((p) => p.id === retProvId) : undefined;
              const retName = retProv ? (findRuntimeCatalogEntry(retProv)?.shortName ?? retProv.name) : undefined;
              const statusNote = isFollowupActive
                ? tr("执行中…", "Running…")
                : isFollowupIncompleteTerminal
                  ? tr("执行受阻", "Blocked")
                  : retName
                    ? tr("已交回 {name}", "Returned to {name}", { name: retName })
                    : tr("已完成", "Done");
              const durationLabel = followupRun?.durationMs ? formatAutonomousDurationLabel(followupRun.durationMs) : undefined;
              return (
                <MobileCrossEngineStepRow
                  key={entry.id}
                  provider={followupProv}
                  engineHeadline={followupRuntimeBadge || tr("任务步骤", "Task step")}
                  statusNote={statusNote}
                  durationLabel={durationLabel}
                  summaryExcerpt={followupBody ? mobileCardSummary(followupBody) : undefined}
                  isActive={isFollowupActive}
                  isIncomplete={isFollowupIncompleteTerminal}
                  status={followupStatus}
                  error={followupError}
                  canRetry={showFollowupRecovery && store.workstationOnline && Boolean(onRetryTask)}
                  onRetry={onRetryTask && item.taskId ? () => onRetryTask(item.taskId!) : undefined}
                  availableProviders={store.providers}
                  currentProviderId={followupProvId ?? owner?.runtimeProviderId}
                  onRetryWithProvider={onRetryWithProvider}
                  traceProps={traceWithPlannedSubtasks(followupRun, entry.runSegment, entry.id)}
                  body={item.body ?? ""}
                  superseded={hasSubsequent}
                  artifactsNode={renderArtifactChips(attachedArts)}
                  docsNode={renderInlineDocs(entryDocs)}
                  wikiNode={renderEntryWikiReceipts(entry.id)}
                  onOpenLink={onOpenLink}
                />
              );
            }
            const showFollowupAuthorName = Boolean(sender && owner && sender.id !== owner.id);
            const followupCmds = !hasSubsequent && item.taskId
              ? (xray?.activeAsyncCommands ?? matter?.activeAsyncCommands ?? [])
                  .filter((cmd) => cmd.wakeOnComplete !== false && (!cmd.taskId || cmd.taskId === item.taskId))
              : [];
            const followupSubagents = !hasSubsequent && item.taskId
              ? (xray?.activeAsyncSubagents ?? matter?.activeAsyncSubagents ?? [])
                  .filter((sub) => sub.wakeOnComplete !== false && (!sub.taskId || sub.taskId === item.taskId))
              : [];
            const followupWatches = !hasSubsequent && item.taskId
              ? (xray?.activeWakeupWatches ?? matter?.activeWakeupWatches ?? [])
                  .filter((w) => w.status === "active" && (!w.taskId || w.taskId === item.taskId))
              : [];
            const isFollowupWaiting = followupCmds.length > 0 || followupSubagents.length > 0 || followupWatches.length > 0;
            const isFollowupLiveOrWaiting = isFollowupActive || isFollowupWaiting;
            const followupPlan = matter?.executionPlan?.steps?.length
              && (
                (item.taskId && (
                  matter.executionPlan.updatedByTaskId === item.taskId
                  || matter.executionPlan.chainStartTaskId === item.taskId
                  || Boolean(matter.executionPlan.taskIds?.includes(item.taskId))
                ))
                || (!hasSubsequent && isFollowupWaiting)
              )
              ? matter.executionPlan
              : undefined;
            const showFollowupPlanRail = Boolean(followupPlan || followupSubagents.length > 0 || followupCmds.length > 0 || followupWatches.length > 0);
            return (
              <MobileAssistantMessage
                key={entry.id}
                author={(
                  <>
                    <MobileAvatarWithEngine agent={sender} provider={followupProv} runtimeBadge={followupRuntimeBadge} />
                    {showFollowupAuthorName && <strong className="m-msg-author-name">{authorName}</strong>}
                    {followupPill && <span className={`m-pill ${followupPill.tone}`}>{followupPill.label}</span>}
                  </>
                )}
                fallbackSubtitle={followupRuntimeBadge || (!showFollowupAuthorName ? authorName : undefined)}
                time={isFollowupActive ? "" : formatMobileTime(followupDisplayAt)}
                trace={traceWithPlannedSubtasks(followupRun, entry.runSegment, entry.id)}
              >
                {showFollowupPlanRail && (
                  <MobileExecutionPlanRail
                    plan={followupPlan}
                    activeCommands={followupCmds}
                    activeSubagents={followupSubagents}
                    activeWatches={followupWatches}
                    live={isFollowupLiveOrWaiting}
                    incomplete={isFollowupIncompleteTerminal}
                    liveActionLabel={isFollowupLiveOrWaiting ? followupRun?.traceDigest?.activeLabel : undefined}
                    documents={matterDocs}
                    onOpenDocument={onOpenDocument}
                  />
                )}
                {followupBody ? (
                  <>
                    <MobileMarkdown
                      text={item.body}
                      streaming={isFollowupActive}
                      superseded={hasSubsequent}
                      onOpenLink={onOpenLink}
                    />
                    {showFollowupRecovery ? (
                      <div style={{ marginTop: 10 }}>
                        <MobileRecoveryCard
                          status={isFollowupFailed ? "failed" : isFollowupInterrupted ? "interrupted" : "stopped"}
                          error={followupError}
                          canRetry={store.workstationOnline && Boolean(onRetryTask)}
                          onRetry={onRetryTask && item.taskId ? () => onRetryTask(item.taskId!) : undefined}
                          availableProviders={store.providers}
                          currentProviderId={followupRun?.runtimeProviderId ?? matter?.task.runtimeProviderId ?? owner?.runtimeProviderId}
                          onRetryWithProvider={onRetryWithProvider}
                        />
                      </div>
                    ) : isFollowupIncompleteTerminal ? (
                      <p className="m-terminal-note" role="status">
                        {followupError?.trim() || (
                          isFollowupInterrupted
                            ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted. Above is the progress before interruption.")
                            : isFollowupStopped
                              ? tr("已停止。", "Stopped.")
                              : tr("未能完成，以上为失败前的输出。", "Could not complete. Above is the output before failure.")
                        )}
                      </p>
                    ) : null}
                  </>
                ) : isFollowupActive && !followupPlan ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                    <span className="m-spinner is-sm" />
                    <span>
                      {isFollowupSwitching
                        ? tr("正在切入你的最新消息…", "Switching to your latest message…")
                        : followupStatus === "queued"
                          ? tr("排队等待开始处理…", "Queued to start…")
                          : tr("正在处理中…", "Processing…")}
                    </span>
                  </div>
                ) : showFollowupRecovery ? (
                  <MobileRecoveryCard
                    status={isFollowupFailed ? "failed" : isFollowupInterrupted ? "interrupted" : "stopped"}
                    error={followupError}
                    canRetry={store.workstationOnline && Boolean(onRetryTask)}
                    onRetry={onRetryTask && item.taskId ? () => onRetryTask(item.taskId!) : undefined}
                    availableProviders={store.providers}
                    currentProviderId={followupRun?.runtimeProviderId ?? matter?.task.runtimeProviderId ?? owner?.runtimeProviderId}
                    onRetryWithProvider={onRetryWithProvider}
                  />
                ) : isFollowupIncompleteTerminal ? (
                  <p className="m-terminal-note" role="status">
                    {followupError?.trim() || (
                      isFollowupStopped
                        ? tr("已停止", "Stopped")
                        : isFollowupFailed
                          ? tr("未能顺利完成", "Could not complete")
                          : tr("运行已中断", "Run interrupted")
                    )}
                  </p>
                ) : null}
                {renderArtifactChips(attachedArts)}
                {renderInlineDocs(
                  showFollowupPlanRail
                    ? excludeMobileLinkedPlanDocument(entryDocs, followupPlan, matterDocs, Boolean(onOpenDocument))
                    : entryDocs,
                )}
                {renderEntryWikiReceipts(entry.id)}
              </MobileAssistantMessage>
            );
          }

          // `presentation.kind === "agent_message"` (subtask_event, review, peer handoffs / Q&A / setup guides)
          const fromAgent = item.fromAgentId ? store.agentsById.get(item.fromAgentId) : owner;
          const toAgent = item.toAgentId ? store.agentsById.get(item.toAgentId) : undefined;
          const isSubtaskOrReviewTurn = item.kind === "subtask_event";
          const isReviewTurn = presentation.turnKind === "review";
          const turnStatus: BackgroundTask["status"] | undefined = presentation.taskStatus;
          const isTurnActive = isSubtaskOrReviewTurn && (turnStatus === "queued" || turnStatus === "running");
          const isTurnFailed = isSubtaskOrReviewTurn && turnStatus === "failed";
          const isTurnStopped = isSubtaskOrReviewTurn && turnStatus === "stopped";
          const isTurnInterrupted = isSubtaskOrReviewTurn && turnStatus === "interrupted";
          const isTurnIncompleteTerminal = isTurnFailed || isTurnStopped || isTurnInterrupted;
          const linkedRun = isSubtaskOrReviewTurn && item.taskId && item.taskId !== matter?.task.id
            ? xray?.runsByTask?.[item.taskId]
            : undefined;
          const rawTurnBody = (item.body ?? "").trim();
          const bodyText = isSubtaskOrReviewTurn ? rawTurnBody : (rawTurnBody || (item.title ?? "").trim());
          const normalizedItemTitle = (item.title ?? "").trim();
          const isRelayTurn = typeof item.metadata?.relayIntent === "string" && item.metadata.relayIntent.length > 0;
          const redundantReviewTitle = isReviewTurn && (
            normalizedItemTitle === `独立复核：${matter?.task.title ?? ""}`.trim()
            || normalizedItemTitle === `检查成果：${matter?.task.title ?? ""}`.trim()
          );
          const showItemTitle = Boolean(
            normalizedItemTitle
            && normalizedItemTitle !== bodyText
            && !redundantReviewTitle
            && !isRelayTurn
            && (isSubtaskOrReviewTurn || Boolean(item.body)),
          );
          const turnError = typeof item.metadata?.error === "string" ? item.metadata.error : linkedRun?.error;
          const turnDisplayAt = typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at;
          const attachedArts = dedupeTurnArtifacts(
            (item.artifactIds ?? [])
              .map((id) => artifactsById.get(id))
              .filter((a): a is Artifact => Boolean(a)),
            { replyText: bodyText || item.title, matterDocs },
          );
          const entryDocs = entryDocsById?.get(entry.id);
          const metaReviewId = typeof item.metadata?.reviewId === "string" && item.metadata.reviewId.trim()
            ? item.metadata.reviewId.trim()
            : item.id.startsWith("review:")
              ? item.id.slice("review:".length)
              : undefined;
          const metaRound = typeof item.metadata?.reviewRound === "number"
            ? item.metadata.reviewRound
            : typeof item.metadata?.round === "number"
              ? item.metadata.round
              : undefined;
          const metaReviewTaskId = typeof item.metadata?.parentTaskId === "string" && item.metadata.parentTaskId.trim()
            ? item.metadata.parentTaskId.trim()
            : item.taskId;
          const matchedReview: TaskReview | undefined = isReviewTurn
            ? matchReviewForTimelineItem(reviewList, {
                reviewId: metaReviewId,
                runId: linkedRun?.runId,
                taskId: metaReviewTaskId,
                reviewerAgentId: item.fromAgentId,
                round: metaRound,
              })
            : undefined;
          const reviewId = matchedReview?.id ?? metaReviewId;
          const reviewVerdict: ReviewVerdict | undefined = matchedReview?.verdict
            ?? (typeof item.metadata?.reviewVerdict === "string"
              ? (item.metadata.reviewVerdict as ReviewVerdict)
              : item.kind === "review"
                ? (item.subKind as ReviewVerdict)
                : undefined);
          const reviewIssues: string[] = matchedReview?.issues?.length
            ? matchedReview.issues
            : Array.isArray(item.metadata?.reviewIssues)
              ? item.metadata.reviewIssues.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              : Array.isArray(item.metadata?.issues)
                ? item.metadata.issues.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                : [];
          const reviewActed = reviewId ? actedReviews?.[reviewId] : undefined;
          const reviewHeaderBadge = isReviewTurn && !presentation.badge
            ? (reviewVerdict === "changes_requested"
              ? { label: tr("发现需修订项", "Changes Requested"), tone: "warn" as SystemNoticeTone }
              : reviewVerdict === "escalated"
                ? { label: tr("需拍板确认", "Needs Decision"), tone: "warn" as SystemNoticeTone }
                : reviewVerdict === "approved"
                  ? { label: tr("核查通过", "Passed"), tone: "ready" as SystemNoticeTone }
                  : presentation.isIndependentReview
                    ? { label: tr("成果核查", "Review"), tone: "purple" as SystemNoticeTone }
                    : undefined)
            : presentation.badge;
          const reviewBusyAction = reviewId && busyReview?.reviewId === reviewId ? busyReview.action : null;
          if (!presentation.plannedSubtask && !bodyText && !isTurnActive && !isTurnIncompleteTerminal && attachedArts.length === 0 && !linkedRun && !entryDocs?.length) {
            return null;
          }
          const turnProvId = isSubtaskOrReviewTurn
            ? (linkedRun?.runtimeProviderId
              ?? (typeof item.metadata?.relayToProviderId === "string" ? item.metadata.relayToProviderId : undefined)
              ?? fromAgent?.runtimeProviderId)
            : undefined;
          const turnProv = turnProvId ? (store.providers ?? []).find((p) => p.id === turnProvId) : undefined;
          const turnRuntimeBadge = isSubtaskOrReviewTurn ? (() => {
            const provName = turnProv ? (findRuntimeCatalogEntry(turnProv)?.shortName ?? turnProv.name) : "";
            const modelShort = linkedRun?.runtimeModel ? formatCompactModelLabel(linkedRun.runtimeModel) : "";
            return [provName, modelShort].filter(Boolean).join(" · ");
          })() : "";
          if (isSubtaskOrReviewTurn && (presentation.plannedSubtask || isDelegatedCrossEngineTurn(item))) {
            const retProvId = typeof item.metadata?.returnToProviderId === "string" ? item.metadata.returnToProviderId : undefined;
            const retProv = retProvId ? (store.providers ?? []).find((p) => p.id === retProvId) : undefined;
            const retName = retProv ? (findRuntimeCatalogEntry(retProv)?.shortName ?? retProv.name) : undefined;
            const statusNote = presentation.plannedSubtask && turnStatus === "queued"
              ? tr("排队中", "Queued")
              : isTurnActive
                ? tr("执行中…", "Running…")
                : isTurnIncompleteTerminal
                  ? (presentation.plannedSubtask ? presentation.badge?.label : undefined) || tr("执行受阻", "Blocked")
                  : retName
                    ? tr("已交回 {name}", "Returned to {name}", { name: retName })
                    : tr("已完成", "Done");
            const durationLabel = linkedRun?.durationMs ? formatAutonomousDurationLabel(linkedRun.durationMs) : undefined;
            return (
              <MobileCrossEngineStepRow
                key={entry.id}
                provider={turnProv}
                engineHeadline={turnRuntimeBadge || tr("任务步骤", "Task step")}
                plannedSubtask={presentation.plannedSubtask ? {
                  title: normalizedItemTitle || tr("后台子任务", "Background subtask"),
                  instructions: presentation.plannedSubtask.instructions,
                } : undefined}
                statusNote={statusNote}
                durationLabel={durationLabel}
                summaryExcerpt={bodyText ? mobileCardSummary(bodyText) : undefined}
                isActive={isTurnActive}
                isIncomplete={isTurnIncompleteTerminal}
                status={turnStatus}
                error={turnError}
                canRetry={Boolean(item.taskId) && store.workstationOnline && Boolean(onRetryTask)}
                onRetry={onRetryTask && item.taskId ? () => onRetryTask(item.taskId!) : undefined}
                traceProps={traceWithPlannedSubtasks(linkedRun, entry.runSegment, entry.id)}
                body={bodyText}
                superseded={hasSubsequentConversationAfter(entries, entryIndex)}
                artifactsNode={renderArtifactChips(attachedArts)}
                docsNode={renderInlineDocs(entryDocs)}
                wikiNode={renderEntryWikiReceipts(entry.id)}
                onOpenLink={onOpenLink}
              />
            );
          }
          const showTurnAuthorName = Boolean(fromAgent && (isReviewTurn || !owner || fromAgent.id !== owner.id || (toAgent && toAgent.id !== fromAgent.id)));
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(
                <>
                  <MobileAvatarWithEngine agent={fromAgent} provider={turnProv} runtimeBadge={turnRuntimeBadge} />
                  {showTurnAuthorName && fromAgent?.name && <strong className="m-msg-author-name">{fromAgent.name}</strong>}
                  {toAgent && toAgent.id !== fromAgent?.id && <span className="m-thread-to-chip">→ {toAgent.name}</span>}
                  {reviewHeaderBadge && (
                    <span className={`m-pill ${noticeTonePillClass(reviewHeaderBadge.tone)}`}>
                      {reviewHeaderBadge.label}
                    </span>
                  )}
                </>
              )}
              fallbackSubtitle={turnRuntimeBadge || (!showTurnAuthorName ? fromAgent?.name : undefined)}
              time={isTurnActive ? "" : formatMobileTime(turnDisplayAt)}
              trace={traceWithPlannedSubtasks(linkedRun, entry.runSegment, entry.id)}
            >
              {showItemTitle && <div className="m-thread-item-title">{normalizedItemTitle}</div>}
              {bodyText ? (
                <>
                  <MobileMarkdown
                    text={bodyText}
                    streaming={isTurnActive}
                    superseded={hasSubsequentConversationAfter(entries, entryIndex)}
                    onOpenLink={onOpenLink}
                  />
                  {isTurnIncompleteTerminal && (
                    <p className="m-terminal-note" role="status">
                      {turnError?.trim() || (
                        isTurnInterrupted
                          ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted. Above is the progress before interruption.")
                          : isTurnStopped
                            ? tr("已停止。", "Stopped.")
                            : tr("未能完成，以上为失败前的输出。", "Could not complete. Above is the output before failure.")
                      )}
                    </p>
                  )}
                </>
              ) : isTurnActive ? (
                <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                  <span className="m-spinner is-sm" />
                  <span>
                    {turnStatus === "queued"
                      ? tr("排队等待开始处理…", "Queued to start…")
                      : tr("正在处理中…", "Processing…")}
                  </span>
                </div>
              ) : isTurnIncompleteTerminal ? (
                <MobileRecoveryCard
                  status={isTurnFailed ? "failed" : isTurnInterrupted ? "interrupted" : "stopped"}
                  error={turnError}
                  canRetry={Boolean(item.taskId) && store.workstationOnline && Boolean(onRetryTask)}
                  onRetry={onRetryTask && item.taskId ? () => onRetryTask(item.taskId!) : undefined}
                />
              ) : null}
              {isReviewTurn && !isTurnActive && (
                <MobileReviewVerdictBox
                  review={matchedReview}
                  reviewId={reviewId}
                  verdict={reviewVerdict}
                  reviewerName={fromAgent?.name}
                  issues={reviewIssues}
                  latestFollowupCreatedAt={latestFollowupCreatedAt}
                  actedAction={reviewActed}
                  busyAction={reviewBusyAction}
                  workstationOnline={store.workstationOnline}
                  onAction={effectiveReviewAction}
                />
              )}
              {renderArtifactChips(attachedArts)}
              {renderInlineDocs(entryDocs)}
              {renderEntryWikiReceipts(entry.id)}
            </MobileAssistantMessage>
          );
        }

        return null;
      })}

      {extraLiveLearningReceipts.map((receipt) => (
        <MobileLearningReceiptRow
          key={`live-learning:${receipt.id}`}
          receipt={receipt}
          workstationOnline={store.workstationOnline}
          undone={
            receipt.undone === true
            || (store.undoneLearningKeys?.has(receipt.id) ?? false)
            || (store.undoneLearningKeys?.has(learningReceiptIdentity(receipt)) ?? false)
          }
          onUndo={effectiveUndoLearning}
        />
      ))}

      <MobileApprovalDeck
        approvals={pendingDecisions}
        store={store}
        contextTitle={matter?.task.title}
        focusedApprovalId={target?.kind === "approval" ? target.id : undefined}
        approvalTarget={approvalTarget}
        deckRef={approvalDeckRef}
        onResolved={onApprovalResolved}
      />
    </>
  );
}

export function MobileMatterDetail({
  taskId,
  current,
  target,
  store,
  backLabel,
  onBack,
}: {
  taskId: string;
  current: boolean;
  target?: MatterAttentionTarget;
  store: MobileWorkspaceStore;
  backLabel: string;
  onBack: () => void;
}) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<MobileMatterDetailTab>("thread");
  const [xray, setXray] = useState<MatterXray | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [shelveSheetOpen, setShelveSheetOpen] = useState(false);
  const [shelveReason, setShelveReason] = useState("");
  const [shelvePreset, setShelvePreset] = useState<ShelveWakePreset>("none");
  const [shelveAutoResume, setShelveAutoResume] = useState(true);
  const [renameSheetOpen, setRenameSheetOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false);
  const [runtimeSheetMode, setRuntimeSheetMode] = useState<"switch" | "reanswer" | null>(null);
  const [runtimeSubmitting, setRuntimeSubmitting] = useState(false);
  const [actedReviews, setActedReviews] = useState<Record<string, "revise" | "accept">>({});
  const [busyReview, setBusyReview] = useState<{ reviewId: string; action: "revise" | "accept" } | null>(null);
  const [activeDoc, setActiveDoc] = useState<MatterDocument | null>(null);
  const [docLoadFailed, setDocLoadFailed] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [previewToolImage, setPreviewToolImage] = useState<MobileToolImageTarget | null>(null);
  const [receiptsData, setReceiptsData] = useState<{
    matterId: string;
    projectId?: string;
    revisions: WikiRevisionRecord[];
    executedActions: StagedActionRecord[];
  }>({ matterId: "", revisions: [], executedActions: [] });
  const [receiptsRefreshSeq, setReceiptsRefreshSeq] = useState(0);
  const [runningSendMode, setRunningSendMode] = useRunningSendMode();
  const docRequest = useRef(0);
  const pendingPrefillRef = useRef<string | null>(null);
  const closeDocument = useCallback(() => {
    docRequest.current++;
    setActiveDoc(null);
  }, []);
  const openDocument = useCallback(async (doc: MatterDocument) => {
    const request = ++docRequest.current;
    setActiveDoc(doc);
    setDocLoadFailed(false);
    if (!doc.contentDeferred) return;
    try {
      const full = await cloudBridge.invokeCloudWorkspaceRpc<MatterDocument | null>("doc_get", { id: doc.id, rootTaskId: taskId });
      if (docRequest.current !== request) return;
      if (full?.id !== doc.id) throw new Error("Document is unavailable");
      setActiveDoc(full);
    } catch {
      if (docRequest.current === request) setDocLoadFailed(true);
    }
  }, [taskId]);
  const prefillRef = useRef<NonNullable<MatterReplyInteractionState["onPrefillPrompt"]>>(null);
  const [updating, setUpdating] = useState(false);
  const [busyFollowupId, setBusyFollowupId] = useState<string | null>(null);
  const [ledgerBusy, setLedgerBusy] = useState(false);
  const approvalTarget = useRef<HTMLDivElement>(null);
  const approvalDeckRef = useRef<HTMLDivElement>(null);
  const streamElRef = useRef<HTMLDivElement | null>(null);
  const [approvalInView, setApprovalInView] = useState(true);
  const artifactTarget = useRef<HTMLButtonElement>(null);
  const [revealedTarget, setRevealedTarget] = useState(false);
  const [resolvedHere, setResolvedHere] = useState<string[]>([]);
  const lastViewedKey = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);
  const taskIdRef = useRef(taskId);
  const hasXrayRef = useRef(false);
  const loadedHistory = useRef(false);
  taskIdRef.current = taskId;
  hasXrayRef.current = Boolean(xray);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      docRequest.current++;
    };
  }, []);

  const fallbackMatter = useMemo(
    () => store.matters.find((m) => m.task.id === taskId) ?? null,
    [store.matters, taskId],
  );
  const mattersById = useMemo(
    () => new Map(store.matters.map((m) => [m.task.id, m])),
    [store.matters],
  );
  const activeProjects = useMemo(
    () => store.projects.filter((p) => !p.archived),
    [store.projects],
  );
  const activeAgents = useMemo(
    () => store.agents.filter((a) => !a.archived),
    [store.agents],
  );

  const { fetchMatterXray, fetchMatterReceipts } = store;
  const readXray = useCallback(async (silent = false) => {
    const requestedTaskId = taskId;
    if (!silent) {
      setLoading(true);
      setError("");
    }
    try {
      const next = await fetchMatterXray(requestedTaskId);
      if (!mountedRef.current || taskIdRef.current !== requestedTaskId) return;
      setXray((previous) => loadedHistory.current && previous
        && Boolean(previous.historyLimited) === Boolean(next.historyLimited)
        ? mergeMatterThreadRefresh(previous, next) : next);
      setError("");
    } catch (err) {
      if (!mountedRef.current || taskIdRef.current !== requestedTaskId) return;
      if (!silent || !hasXrayRef.current) {
        setError(err instanceof Error ? err.message : tr("加载任务详情失败", "Failed to load task details"));
      }
    } finally {
      if (mountedRef.current && taskIdRef.current === requestedTaskId) setLoading(false);
    }
  }, [fetchMatterXray, taskId, tr]);

  useEffect(() => {
    setXray(null);
    setLoading(true);
    setError("");
    setTab("thread");
    setMenuOpen(false);
    setShelveSheetOpen(false);
    setRenameSheetOpen(false);
    setProjectSheetOpen(false);
    setDeleteSheetOpen(false);
    setRuntimeSheetMode(null);
    setRuntimeSubmitting(false);
    setActedReviews({});
    setBusyReview(null);
    setPreviewArtifact(null);
    setPreviewToolImage(null);
    setReceiptsData({ matterId: "", revisions: [], executedActions: [] });
    closeDocument();
    loadedHistory.current = false;
    setRevealedTarget(false);
    setResolvedHere([]);
  }, [taskId, closeDocument]);

  // Flush any deferred composer prefill once the thread tab mounts MobileComposer
  useEffect(() => {
    if (tab !== "thread" || !pendingPrefillRef.current) return;
    const textToPrefill = pendingPrefillRef.current;
    pendingPrefillRef.current = null;
    requestAnimationFrame(() => {
      prefillRef.current?.(textToPrefill);
    });
  }, [tab]);

  const matterChannelId = xray?.matter.task.channelId ?? fallbackMatter?.task.channelId;
  const { refresh: loadXray } = useMobileRefresh(
    { kind: "matter", taskId, channelId: matterChannelId }, current, readXray,
  );

  const matter = useMemo(
    () => withLatestViewReceipt(xray?.matter, fallbackMatter) ?? null,
    [xray?.matter, fallbackMatter],
  );
  const matterProjectId = matter?.task.projectId;

  useEffect(() => {
    if (!current || !store.workstationOnline || !taskId) return;
    let cancelled = false;
    void fetchMatterReceipts(taskId, matterProjectId)
      .then(({ revisions, executedActions }) => {
        if (cancelled) return;
        setReceiptsData({
          matterId: taskId,
          projectId: matterProjectId,
          revisions,
          executedActions,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [current, store.workstationOnline, taskId, matterProjectId, matter?.task.updatedAt, receiptsRefreshSeq, fetchMatterReceipts]);

  const pendingDecisions = useMemo(() => {
    const fromXray = (xray?.decisions ?? []).filter((d) => d.status === "pending");
    const fromStore = store.pendingApprovals.filter(
      (a) => a.rootTaskId === taskId || a.taskId === taskId,
    );
    return mergePendingApprovals(fromXray, fromStore).filter(ap => !resolvedHere.includes(ap.id));
  }, [xray?.decisions, store.pendingApprovals, taskId, resolvedHere]);

  const hasActiveLeadTurn = useMemo(
    () => (
      matter
        ? resolveHasActiveMatterLeadTurn({
            xrayHasActiveLeadTurn: xray?.hasActiveLeadTurn,
            rootTaskStatus: matter.task.status,
            ownerAgentId: matter.ownerAgentId || matter.task.assigneeAgentId,
            timeline: xray?.timeline,
            runsByTask: xray?.runsByTask,
          })
        : Boolean(xray?.hasActiveLeadTurn)
    ),
    [matter, xray?.hasActiveLeadTurn, xray?.timeline, xray?.runsByTask],
  );

  const sidebarStatus = useMemo(() => {
    if (!matter) return null;
    const phaseFallback = matter.task.status === "queued" ? tr("排队中", "Queued") : tr("推进中", "Running");
    return resolveMatterSidebarStatus(matter, phaseFallback, {
      pendingApprovalCount: pendingDecisions.length,
      hasActiveLeadTurn,
    });
  }, [matter, pendingDecisions.length, hasActiveLeadTurn, tr]);

  const interactionState = useMemo(
    () =>
      matter
        ? resolveMatterInteractionState(matter, {
            pendingApprovalCount: pendingDecisions.length,
            hasActiveLeadTurn,
          })
        : "in_progress",
    [matter, pendingDecisions.length, hasActiveLeadTurn],
  );

  const queued = matter?.task.cloudQueued === true;
  const isRunning = store.workstationOnline && !queued && interactionState === "in_progress";
  const summary = useMemo(() => mobileCardSummary(matter?.bossSummary ?? ""), [matter?.bossSummary]);
  const ownerId = matter?.ownerAgentId || matter?.task.assigneeAgentId || "";
  const owner = store.agentsById.get(ownerId);
  const projectName = findProjectName(store.projects, matter?.task.projectId);
  const workspaceCard = useContext(MobileCardWorkspace);

  const handleOpenMatterLink = useCallback((href: string) => {
    const link = agentInternalLink(href);
    if (link?.kind === "doc") {
      const matched = xray?.documents?.find((d) => d.id === link.id);
      if (matched) {
        void openDocument(matched);
        return;
      }
    }
    if (link?.kind === "artifact") {
      const matched = [...(xray?.artifacts ?? []), ...(xray?.inputArtifacts ?? [])].find((a) => a.id === link.id);
      if (matched && isMobilePreviewableArtifact(matched)) {
        setPreviewArtifact(matched);
        return;
      }
    }
    workspaceCard.onOpenLink(href);
  }, [xray?.documents, xray?.artifacts, xray?.inputArtifacts, openDocument, workspaceCard]);

  const workspaceCardValue = useMemo(
    () => ({ ...workspaceCard, onOpenLink: handleOpenMatterLink }),
    [workspaceCard, handleOpenMatterLink],
  );
  const inputArtifactsById = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const a of xray?.inputArtifacts ?? []) {
      map.set(a.id, a);
    }
    return map;
  }, [xray?.inputArtifacts]);

  const artifactsById = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const a of [...(xray?.artifacts ?? []), ...(xray?.inputArtifacts ?? [])]) {
      map.set(a.id, a);
    }
    return map;
  }, [xray?.artifacts, xray?.inputArtifacts]);

  const rawTimeline = xray?.timeline ?? [];
  const activeAsyncCommands = useMemo(
    () => xray?.activeAsyncCommands ?? matter?.activeAsyncCommands ?? [],
    [xray?.activeAsyncCommands, matter?.activeAsyncCommands],
  );
  const activeWakeupWatches = useMemo(
    () => (xray?.activeWakeupWatches ?? matter?.activeWakeupWatches ?? []).filter((w) => w.status === "active"),
    [xray?.activeWakeupWatches, matter?.activeWakeupWatches],
  );
  const queueDock = useMemo(() => extractMatterQueueDockState({
    timeline: rawTimeline,
    runsByTask: xray?.runsByTask,
    inputArtifactsById,
    artifactsById,
  }), [rawTimeline, xray?.runsByTask, inputArtifactsById, artifactsById]);
  const visibleTimeline = queueDock.visibleTimeline;

  const threadModel = useMemo(() => {
    if (!matter) return null;
    return buildMatterThreadModel({
      matter,
      timeline: visibleTimeline,
      runsByTask: xray?.runsByTask,
      includeRoot: xray?.threadPage?.rootTurnIncluded !== false,
    });
  }, [matter, visibleTimeline, xray?.runsByTask, xray?.threadPage?.rootTurnIncluded]);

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
          runsByTask: xray?.runsByTask,
          timeline: visibleTimeline,
          subtasks: xray?.subtasks,
          hasRenderedRootTurn,
        })
      : {
          approvalsByRunId: new Map<string, ApprovalRequest[]>(),
          foldedDecisionIds: new Set<string>(),
          sidebarApprovalsByRunId: new Map<string, ApprovalRequest[]>(),
        }),
    [matter, xray?.decisions, xray?.runsByTask, visibleTimeline, xray?.subtasks, hasRenderedRootTurn],
  );

  const entryApprovalsById = useMemo(() => {
    const result = new Map<string, ApprovalRequest[]>();
    if (!threadModel || !matter) return result;
    const rootRunId = xray?.runsByTask?.[matter.task.id]?.runId;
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
        ? rootRunId
        : (entry.kind === "timeline" && (entry.item.kind === "followup" || entry.item.kind === "subtask_event") && entry.item.taskId
          ? xray?.runsByTask?.[entry.item.taskId]?.runId
          : undefined);
      if (!runId) continue;
      const all = foldedApprovals.approvalsByRunId.get(runId);
      if (!all?.length) continue;
      const claimed = claimedByRun.get(runId);
      const remaining = claimed ? all.filter((ap) => !claimed.has(ap.id)) : all;
      if (remaining.length) result.set(entry.id, remaining);
    }
    return result;
  }, [threadModel, matter, xray?.runsByTask, foldedApprovals.approvalsByRunId]);

  const providersById = useMemo(
    () => new Map((store.providers ?? []).map((p) => [p.id, p])),
    [store.providers],
  );
  const presentationCtx = useMemo<MatterTimelinePresentationContext>(() => ({
    rootTaskId: matter?.task.id ?? taskId,
    matterTitle: matter?.task.title,
    decisions: xray?.decisions,
    timeline: visibleTimeline,
    foldedDecisionIds: foldedApprovals.foldedDecisionIds,
    agentsById: store.agentsById,
    providersById,
  }), [matter?.task.id, matter?.task.title, taskId, xray?.decisions, visibleTimeline, foldedApprovals.foldedDecisionIds, store.agentsById, providersById]);

  const entryDocsById = useMemo(
    () => (threadModel && matter
      ? groupMatterDocsByThreadEntry({
          documents: xray?.documents ?? [],
          entries: threadModel.entries,
          rootTaskId: matter.task.id,
          rootRunId: xray?.runsByTask?.[matter.task.id]?.runId ?? matter.task.runId,
          runsByTask: xray?.runsByTask ?? {},
          presentationCtx,
        })
      : new Map<string, MatterDocument[]>()),
    [threadModel, matter, xray?.documents, xray?.runsByTask, presentationCtx],
  );

  const wikiPresentation = useMemo(() => {
    if (receiptsData.matterId !== taskId || !matter || !threadModel) {
      return {
        inlineByEntryId: new Map<string, WikiUpdateReceipt[]>(),
        streamReceipts: [] as MatterThreadReceipt[],
        latestSeqByPath: new Map<string, number>(),
        matterSeqsByPath: new Map<string, readonly number[]>(),
      };
    }
    const cursor = xray?.threadPage?.nextCursor;
    const first = cursor && rawTimeline.find((ev) => ev.kind === "followup" && ev.taskId === cursor);
    const since = first ? (typeof first.metadata?.createdAt === "number" ? first.metadata.createdAt : first.at) : 0;
    return partitionMatterWikiReceipts({
      projectId: matterProjectId,
      revisions: receiptsData.revisions,
      executedActions: receiptsData.executedActions,
      entries: threadModel.entries,
      rootTaskId: matter.task.id,
      rootRunId: xray?.runsByTask?.[matter.task.id]?.runId ?? matter.task.runId,
      runsByTask: xray?.runsByTask ?? {},
      presentationCtx,
      hasUnloadedHistory: Boolean(cursor),
      actionWindowPredicate: since > 0 ? (at) => at >= since : undefined,
    });
  }, [
    receiptsData,
    taskId,
    matter,
    threadModel,
    xray?.threadPage?.nextCursor,
    xray?.runsByTask,
    rawTimeline,
    matterProjectId,
    presentationCtx,
  ]);
  const threadReceipts = wikiPresentation.streamReceipts;

  const deliverablesCount = (xray?.artifacts?.length ?? 0) + (xray?.documents?.length ?? 0);

  const showLoadError = Boolean(error && !xray && (store.workstationOnline || !matter));
  const isThreadReady = !(loading && !xray) && !showLoadError;
  const lastTimelineItem = visibleTimeline.length > 0 ? visibleTimeline[visibleTimeline.length - 1] : undefined;
  const activeRunScrollSignature = Object.values(xray?.runsByTask ?? {})
    .filter((r) => r.status === "running")
    .map((r) => `${r.runId}:${r.tools.length}:${r.thinking?.length ?? 0}:${r.cliLogCount}:${r.updatedAt}`)
    .join(",");
  const threadContentVersion = [
    xray ? "xray" : "fallback",
    isThreadReady ? "ready" : "loading",
    threadModel?.entries.length ?? 0,
    threadReceipts.length,
    wikiPresentation.inlineByEntryId.size,
    xray?.documents?.length ?? 0,
    queueDock.queuedItems.length,
    matter?.task.updatedAt ?? 0,
    matter?.bossSummary?.length ?? 0,
    matter?.task.result?.text?.length ?? 0,
    pendingDecisions.map((d) => d.id).join(","),
    lastTimelineItem?.id ?? "",
    lastTimelineItem?.body?.length ?? 0,
    activeRunScrollSignature,
  ].join(":");
  const threadScroll = useConversationStreamScroll({
    resetKey: `${taskId}:${tab}:${isThreadReady ? "ready" : "loading"}`,
    contentVersion: threadContentVersion,
  });

  const history = useMobileConversationHistory({
    cursor: xray?.threadPage?.nextCursor,
    historyLimited: xray?.historyLimited,
    identity: taskId,
    active: current && tab === "thread",
    scroll: threadScroll,
    async loadEarlier(cursor, beforePrepend) {
      const page = await fetchMatterXray(taskId, cursor);
      if (!mountedRef.current || taskIdRef.current !== taskId || !page.threadPage) return;
      if (Boolean(page.historyLimited) !== Boolean(xray?.historyLimited)) {
        await loadXray(true);
        return;
      }
      beforePrepend();
      loadedHistory.current = true;
      setXray((head) => head?.threadPage?.nextCursor === cursor
        && Boolean(head.historyLimited) === Boolean(page.historyLimited) ? mergeMatterThreadPage(page, head) : head);
    },
  });

  const handleRetryTask = useCallback(async (targetTaskId: string) => {
    setUpdating(true);
    try {
      await store.retryTask(targetTaskId);
      await loadXray(true);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("重试执行失败，请稍后重试", "Failed to retry execution"),
        "error",
      );
    } finally {
      setUpdating(false);
    }
  }, [store, loadXray, tr]);

  const handleRetryWithProvider = useCallback(async (providerId: string) => {
    setUpdating(true);
    try {
      const nextXray = await store.retryMatterWithProvider(taskId, providerId);
      if (mountedRef.current && taskIdRef.current === taskId && nextXray?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, nextXray) : nextXray));
      } else {
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("切换引擎重试失败，请稍后重试", "Failed to retry with selected runtime"),
        "error",
      );
    } finally {
      setUpdating(false);
    }
  }, [store, taskId, loadXray, tr]);

  const handlePrioritizeFollowup = useCallback(async (followupTaskId: string) => {
    if (busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      const next = await store.prioritizeMatterFollowup(followupTaskId);
      if (mountedRef.current && taskIdRef.current === taskId && next?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, next) : next));
      } else {
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("立即发送失败，请稍后重试", "Failed to send queued item"),
        "error",
      );
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, store, taskId, loadXray, tr]);

  const handleCancelFollowup = useCallback(async (followupTaskId: string) => {
    if (busyFollowupId) return;
    setBusyFollowupId(followupTaskId);
    try {
      const next = await store.cancelMatterFollowup(followupTaskId);
      if (mountedRef.current && taskIdRef.current === taskId && next?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, next) : next));
      } else {
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("取消排队失败，请稍后重试", "Failed to cancel queued item"),
        "error",
      );
    } finally {
      setBusyFollowupId((curr) => (curr === followupTaskId ? null : curr));
    }
  }, [busyFollowupId, store, taskId, loadXray, tr]);

  const handleEditQueuedFollowup = useCallback(async (item: MatterQueuedFollowupItem) => {
    if (busyFollowupId || !item.canRestoreToComposer) return;
    setBusyFollowupId(item.taskId);
    try {
      const next = await store.cancelMatterFollowup(item.taskId);
      if (mountedRef.current && taskIdRef.current === taskId && next?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, next) : next));
      } else {
        await loadXray(true);
      }
      prefillRef.current?.(item.text);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("回填编辑失败，请稍后重试", "Failed to edit queued item"),
        "error",
      );
    } finally {
      setBusyFollowupId((curr) => (curr === item.taskId ? null : curr));
    }
  }, [busyFollowupId, store, taskId, loadXray, tr]);

  const handlePatchLedger = useCallback(async (patch: MatterLedgerPatchInput) => {
    if (ledgerBusy || !store.workstationOnline) return;
    setLedgerBusy(true);
    try {
      const next = await store.patchMatterLedger(taskId, patch);
      if (mountedRef.current && taskIdRef.current === taskId && next?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, next) : next));
      } else {
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("更新任务台账失败，请稍后重试", "Failed to update task ledger"),
        "error",
      );
    } finally {
      setLedgerBusy(false);
    }
  }, [ledgerBusy, store, taskId, loadXray, tr]);

  const handleReconcileLedger = useCallback(async () => {
    if (ledgerBusy || !store.workstationOnline) return;
    setLedgerBusy(true);
    try {
      await store.reconcileMatterLedger(taskId);
      await loadXray(true);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("整理任务总览失败，请稍后重试", "Failed to organize overview"),
        "error",
      );
    } finally {
      setLedgerBusy(false);
    }
  }, [ledgerBusy, store, taskId, loadXray, tr]);

  const handleContinueLedgerItem = useCallback((_item: MatterLedgerItem, promptText: string) => {
    pendingPrefillRef.current = promptText;
    if (tab === "thread") {
      pendingPrefillRef.current = null;
      requestAnimationFrame(() => {
        prefillRef.current?.(promptText);
      });
    } else {
      setTab("thread");
    }
  }, [tab]);

  const handleSplitDrift = useCallback((drift: MatterScopeDriftSuggestion) => {
    workspaceCard.onOpenNewTask?.({
      title: drift.suggestedTitle,
      text: drift.suggestedBrief,
      projectId: drift.suggestedProjectId,
      agentId: drift.suggestedAgentId,
      sourceMatterId: taskId,
      sourceMatterTitle: matter?.task.title,
      sourceDriftId: drift.id,
    });
    void handlePatchLedger({ clearScopeDrift: true });
  }, [workspaceCard, taskId, matter?.task.title, handlePatchLedger]);

  const handleOpenLedgerDeliverable = useCallback((deliverable: MatterLedgerDeliverable) => {
    if (!deliverable.href) return;
    handleOpenMatterLink(deliverable.href);
  }, [handleOpenMatterLink]);

  const jumpState = deliveryJumpState(target, xray, fallbackMatter);
  const missingJump = !revealedTarget && target && xray && (jumpState === "missing" || jumpState === "outdated"
    || (target.kind === "approval" && !pendingDecisions.some(ap => ap.id === target.id)));
  // Only navigate after the requested detail has loaded. Files are never downloaded automatically.
  useEffect(() => {
    if (!current || !target || !xray || xray.matter.task.id !== taskId || revealedTarget
      || missingJump || jumpState === "loading") return;
    const requestedDoc = target.kind === "document" ? xray.documents?.find((doc) => doc.id === target.id) : undefined;
    if (requestedDoc) {
      setTab("deliverables");
      void openDocument(requestedDoc);
    } else if (target.kind === "artifact" && tab !== "deliverables") {
      setTab("deliverables");
      return;
    } else if (target.kind === "approval") {
      if (!approvalTarget.current) return;
      threadScroll.unpin();
      approvalTarget.current.scrollIntoView({ block: "start" });
    } else {
      if (!artifactTarget.current) return;
      artifactTarget.current.scrollIntoView({ block: "center" });
    }
    setRevealedTarget(true);
  }, [current, target, taskId, xray, tab, revealedTarget, missingJump, jumpState, openDocument, threadScroll.unpin]);

  const deliveryKey = loadedDeliveryKey(xray?.matter, fallbackMatter);
  const latest = xray?.matter.latestDeliverable;
  const showingDelivery = tab === "thread"
    ? !threadScroll.showLatest && (!target || revealedTarget)
    : tab === "deliverables" && (latest?.kind === "document"
      ? activeDoc?.id === latest.id && !activeDoc.contentDeferred && activeDoc.currentRevision === latest.revision
      : latest?.kind === "artifact" && target?.id === latest.id && revealedTarget && !activeDoc
        && xray?.artifacts.some((artifact) => artifact.id === latest.id));
  useEffect(() => {
    if (!current || !showingDelivery || !deliveryKey || !store.workstationOnline || error || loading || pendingDecisions.length) return;
    const markVisible = () => {
      if (document.hidden || lastViewedKey.current === deliveryKey) return;
      lastViewedKey.current = deliveryKey;
      void store.markMatterViewed(taskId);
    };
    const frame = requestAnimationFrame(markVisible);
    document.addEventListener("visibilitychange", markVisible);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", markVisible);
    };
  }, [current, deliveryKey, error, loading, showingDelivery, store.markMatterViewed, store.workstationOnline, taskId, pendingDecisions.length]);

  const handleInstruct = async (text: string, attachments: MobileUploadedAttachment[]) => {
    if (tab !== "thread") {
      setTab("thread");
    }
    const deliveryMode = isRunning ? runningSendModeToDeliveryMode(runningSendMode) : undefined;
    const willDockInQueue = isRunning && deliveryMode === "queue";
    if (!willDockInQueue) {
      threadScroll.scrollToBottom("instant");
    }
    setUpdating(true);
    try {
      await store.instructMatter({ taskId, text, attachments, deliveryMode });
      await loadXray(true);
    } finally {
      setUpdating(false);
    }
    if (!willDockInQueue) {
      window.requestAnimationFrame(() => {
        threadScroll.scrollToBottom("instant");
      });
    }
  };

  const changeDisposition = async (disposition: "closed" | "needs_action" | "waiting", waitingMeta?: MatterWaitingMeta) => {
    setMenuOpen(false);
    setUpdating(true);
    try {
      await store.setMatterDisposition(taskId, disposition, waitingMeta);
      await loadXray(true);
    } finally {
      setUpdating(false);
    }
  };

  const handleToggleClose = async () => {
    const reopening = interactionState === "closed";
    try {
      await changeDisposition(reopening ? "needs_action" : "closed");
      store.showToast(reopening ? tr("任务已重新打开", "Task reopened") : tr("任务已标记完成", "Marked task complete"), "ok");
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("更新任务状态失败", "Failed to update task status"), "error");
    }
  };

  const handleResumeShelved = async () => {
    try {
      await changeDisposition("needs_action");
      store.showToast(tr("任务已解除搁置并恢复", "Task unshelved and resumed"), "ok");
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("恢复任务失败", "Failed to resume task"), "error");
    }
  };

  const openShelveSheet = () => {
    setMenuOpen(false);
    setShelveReason(matter?.waitingMeta?.reason ?? "");
    setShelvePreset("none");
    setShelveAutoResume(matter?.waitingMeta?.onWakeAction !== "notify_user");
    setShelveSheetOpen(true);
  };

  const handleConfirmShelve = async () => {
    const wakeAt = computeShelveWakeAt(shelvePreset);
    const meta: MatterWaitingMeta = {
      setAt: Date.now(),
      ...(shelveReason.trim() ? { reason: shelveReason.trim() } : {}),
      ...(wakeAt ? { wakeAt, onWakeAction: shelveAutoResume ? "auto_resume" : "notify_user" } : {}),
    };
    setShelveSheetOpen(false);
    try {
      await changeDisposition("waiting", meta);
      store.showToast(tr("任务已搁置", "Task shelved"), "ok");
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("搁置任务失败", "Failed to shelve task"), "error");
    }
  };

  const openRenameSheet = () => {
    setMenuOpen(false);
    setRenameValue(matter?.task.title ?? "");
    setRenameSheetOpen(true);
  };

  const handleConfirmRename = async () => {
    const clean = renameValue.trim();
    if (!clean || updating) return;
    setRenameSheetOpen(false);
    setUpdating(true);
    try {
      await store.renameMatter(taskId, clean);
      await loadXray(true);
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("重命名任务失败", "Failed to rename task"), "error");
    } finally {
      setUpdating(false);
    }
  };

  const handleSelectProject = async (nextProjectId: string | null) => {
    setProjectSheetOpen(false);
    if ((matter?.task.projectId ?? null) === nextProjectId) return;
    setUpdating(true);
    try {
      await store.setMatterProject(taskId, nextProjectId);
      await loadXray(true);
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("修改归属空间失败", "Failed to change space"), "error");
    } finally {
      setUpdating(false);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleteSheetOpen(false);
    setUpdating(true);
    try {
      await store.deleteMatter(taskId);
      onBack();
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("删除任务失败", "Failed to delete task"), "error");
      setUpdating(false);
    }
  };

  const isActiveMatter = Boolean(matter && isActiveMatterPhase(matter.matterPhase)) || isRunning || queued;
  const selectableProviders = useMemo(() => {
    const ready = (store.providers ?? []).filter((p) => p.available !== false);
    return ready.length > 0 ? ready : (store.providers ?? []);
  }, [store.providers]);
  const activeMatterProviderId = matter?.task.runtimeProviderId ?? owner?.runtimeProviderId ?? "";
  const activeMatterProviderName = selectableProviders.find((p) => p.id === activeMatterProviderId)?.name
    ?? (store.providers ?? []).find((p) => p.id === activeMatterProviderId)?.name
    ?? tr("默认引擎", "Default Engine");

  const handleSelectMatterRuntime = useCallback(async (providerId: string | null) => {
    if (runtimeSubmitting || !store.workstationOnline) return;
    setRuntimeSubmitting(true);
    try {
      if (runtimeSheetMode === "reanswer" && providerId) {
        const res = await store.retryMatterWithRuntime({ taskId, runtimeProviderId: providerId });
        setRuntimeSheetMode(null);
        if (tab !== "thread") setTab("thread");
        if (mountedRef.current && taskIdRef.current === taskId && res?.matter?.task?.id === taskId) {
          setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, res) : res));
        } else {
          await loadXray(true);
        }
        window.requestAnimationFrame(() => {
          threadScroll.scrollToBottom("smooth");
        });
      } else {
        await store.setMatterRuntime({
          taskId,
          runtimeProviderId: providerId,
          runtimeModel: null,
          reasoningEffort: null,
        });
        setRuntimeSheetMode(null);
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("切换引擎失败，请稍后重试", "Failed to switch runtime"),
        "error",
      );
    } finally {
      if (mountedRef.current) setRuntimeSubmitting(false);
    }
  }, [runtimeSubmitting, store, runtimeSheetMode, taskId, tab, loadXray, threadScroll, tr]);

  const handleThreadReviewAction = useCallback(async (reviewId: string, action: "revise" | "accept") => {
    if (busyReview || !store.workstationOnline) return;
    setBusyReview({ reviewId, action });
    try {
      const res = await store.handleReviewAction({ taskId, reviewId, action });
      if (!mountedRef.current || taskIdRef.current !== taskId) return;
      setActedReviews((prev) => ({ ...prev, [reviewId]: action }));
      const nextXray = res && typeof res === "object" && "matter" in res
        ? (res as MatterXray)
        : undefined;
      if (nextXray?.matter?.task?.id === taskId) {
        setXray((prev) => (loadedHistory.current && prev ? mergeMatterThreadRefresh(prev, nextXray) : nextXray));
      } else {
        await loadXray(true);
      }
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("处理复核意见失败，请稍后重试", "Failed to process review action"),
        "error",
      );
    } finally {
      setBusyReview((curr) => (curr?.reviewId === reviewId ? null : curr));
    }
  }, [busyReview, store, taskId, loadXray, tr]);

  const handleThreadUndoLearningReceipt = useCallback(async (receipt: LearningReceiptLike) => {
    if (!store.workstationOnline) return;
    try {
      await store.undoLearningReceipt({
        scope: receipt.scope,
        key: receipt.key,
        receiptId: receipt.id,
        previousValue: receipt.previousValue,
        rootTaskId: receipt.rootTaskId ?? taskId,
      });
      await loadXray(true);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("撤销记忆失败，请稍后重试", "Failed to undo learned memory"),
        "error",
      );
    }
  }, [store, taskId, loadXray, tr]);

  const cardBusy = !current || !store.workstationOnline || xray?.matter.task.id !== taskId
    || loading || !!error || updating || queued || isRunning || interactionState === "awaiting_approval";
  const cardInteraction: MatterReplyInteractionState = {
    matterId: taskId,
    projectId: matter?.task.projectId,
    matterClosed: interactionState === "closed",
    matterWaiting: interactionState === "waiting",
    workingLedger: matter?.workingLedger,
    busy: cardBusy,
    onPatchLedger: store.workstationOnline ? handlePatchLedger : undefined,
    onSendPrompt: prompt => handleInstruct(prompt, []),
    onPrefillPrompt: prompt => prefillRef.current?.(prompt),
    onOpenLedger: () => { setTab("overview"); setRevealedTarget(true); },
    // A split action can also request closing or shelving the original task.
    onCloseMatter: !cardBusy && canMarkMatterComplete(interactionState) ? () => changeDisposition("closed") : undefined,
    onWaitMatter: !cardBusy && canShelveMatter(interactionState)
      ? preset => changeDisposition("waiting", preset?.reason ? { reason: preset.reason, setAt: Date.now() } : undefined)
      : undefined,
  };

  const setThreadStreamRef = useCallback((el: HTMLDivElement | null) => {
    streamElRef.current = el;
    history.setStream(el);
  }, [history.setStream]);

  useEffect(() => {
    if (!current || tab !== "thread" || pendingDecisions.length === 0) {
      setApprovalInView(true);
      return;
    }
    const deckEl = approvalDeckRef.current;
    const rootEl = streamElRef.current;
    if (!deckEl || typeof IntersectionObserver === "undefined") {
      setApprovalInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const hit = entries[0];
        if (hit) setApprovalInView(hit.isIntersecting);
      },
      { root: rootEl, threshold: 0.08 },
    );
    observer.observe(deckEl);
    return () => observer.disconnect();
  }, [current, tab, pendingDecisions.length, pendingDecisions[0]?.id, isThreadReady]);

  // Composer top accessory: closed/shelved status strip OR scrolled-away pending approval jump bar
  const composerStateTone: "waiting" | "closed" | "cancelled" | undefined = interactionState === "waiting"
    ? "waiting"
    : interactionState === "closed"
      ? (matter?.matterPhase === "cancelled" ? "cancelled" : "closed")
      : undefined;
  const waitingSummaryText = interactionState === "waiting"
    ? formatWaitingSummary(matter?.waitingMeta, mattersById)
    : "";
  const showStickyApprovalBar = !composerStateTone && pendingDecisions.length > 0 && !approvalInView;
  const primaryApproval = pendingDecisions[0];
  const composerTopAccessory = composerStateTone ? (
    <div className="m-composer-state-strip" data-tone={composerStateTone} role="status">
      <div className="m-composer-state-copy">
        <span className={`m-pill ${composerStateTone === "closed" ? "is-done" : "is-muted"}`}>
          {composerStateTone === "waiting"
            ? tr("已搁置", "Shelved")
            : composerStateTone === "cancelled"
              ? tr("已终止", "Terminated")
              : tr("已完成", "Completed")}
        </span>
        <span className="m-composer-state-text">
          {composerStateTone === "waiting"
            ? (waitingSummaryText
              ? tr("{summary} · 发送即恢复", "{summary} · Send to resume", { summary: waitingSummaryText })
              : tr("发送消息将自动恢复推进", "Send a message to unshelve"))
            : tr("发送消息将自动重新打开", "Send a message to reopen")}
        </span>
      </div>
      {store.workstationOnline && (
        <div className="m-composer-state-actions">
          {composerStateTone === "waiting" && (
            <button
              type="button"
              className="m-dock-link-btn"
              disabled={updating}
              onClick={openShelveSheet}
            >
              {tr("改条件", "Edit")}
            </button>
          )}
          <button
            type="button"
            className="m-dock-chip-btn"
            disabled={updating}
            onClick={() => {
              if (composerStateTone === "waiting") void handleResumeShelved();
              else void handleToggleClose();
            }}
          >
            {composerStateTone === "waiting" ? tr("恢复", "Resume") : tr("重新打开", "Reopen")}
          </button>
        </div>
      )}
    </div>
  ) : showStickyApprovalBar && primaryApproval ? (
    <div className="m-approval-sticky-bar" role="status">
      <span className="m-live-dot is-warn" aria-hidden="true" />
      <span className="m-approval-sticky-copy">
        {(() => {
          const displayTitle = formatApprovalDisplayTitle(primaryApproval, { contextTitle: matter?.task.title });
          return pendingDecisions.length > 1
            ? tr("待确认 ({n}) · {title}", "Pending ({n}) · {title}", { n: pendingDecisions.length, title: displayTitle })
            : tr("待确认 · {title}", "Pending · {title}", { title: displayTitle });
        })()}
      </span>
      <button
        type="button"
        className="m-approval-sticky-btn"
        onClick={() => {
          threadScroll.unpin();
          approvalDeckRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}
      >
        {tr("去处理", "Review")}
      </button>
    </div>
  ) : undefined;

  const composerPlaceholder = isRunning
    ? (runningSendMode === "insert"
      ? tr("立即插入当前轮次…", "Send to steer or interrupt now…")
      : tr("排队等待本轮完成…", "Send to queue after this turn…"))
    : interactionState === "waiting"
      ? tr("任务已搁置，输入并发送将自动恢复推进…", "Shelved — send a message to unshelve and continue…")
      : interactionState === "closed"
        ? tr("任务已闭环，输入并发送将自动重新打开…", "Completed — send a message to reopen and continue…")
        : tr("补充要求、追问或继续推进…", "Reply with follow-up instructions…");

  const anySheetOpen = (menuOpen && store.workstationOnline)
    || shelveSheetOpen
    || renameSheetOpen
    || projectSheetOpen
    || deleteSheetOpen
    || Boolean(runtimeSheetMode)
    || Boolean(activeDoc)
    || Boolean(previewArtifact)
    || Boolean(previewToolImage);

  return (
    <section className="m-pushed-page" aria-label={tr("任务详情", "Task Details")}>
      <MobileNavBar
        left={
          <button type="button" className="m-nav-back-btn is-compact" aria-label={backLabel} onClick={onBack}>
            <BackChevronIcon />
          </button>
        }
        title={matter?.task.title || tr("任务详情", "Task Details")}
        subtitle={
          queued ? tr("{name} · 等待上线", "{name} · Queued", { name: store.workstationName })
          : !store.workstationOnline ? tr("{name} · 上次记录", "{name} · Saved record", { name: store.workstationName })
          : sidebarStatus ? (
            <>
              <MatterStatusGlyph kind={sidebarStatus.iconKind} />
              <span>
                {sidebarStatus.statusLabel}
                {(() => {
                  const sourceDevice = (matter as { sourceDeviceName?: string } | null)?.sourceDeviceName;
                  const computerText = store.isAllDevicesMode
                    ? (sourceDevice || "")
                    : (store.workstations.length > 1 ? store.computerLabel : "");
                  return computerText ? ` · ${computerText}` : "";
                })()}
              </span>
            </>
          ) : undefined
        }
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            disabled={!store.workstationOnline}
            aria-label={tr("更多操作", "More actions")}
            onClick={() => setMenuOpen(true)}
          >
            <MoreIcon />
          </button>
        }
      />

      <div className="m-segmented-wrap" inert={anySheetOpen}>
        <div className="m-segmented" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "thread"}
            className={`m-seg-btn${tab === "thread" ? " is-active" : ""}`}
            onClick={() => { setTab("thread"); setRevealedTarget(true); }}
          >
            {tr("进展", "Thread")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "overview"}
            className={`m-seg-btn${tab === "overview" ? " is-active" : ""}`}
            onClick={() => { setTab("overview"); setRevealedTarget(true); }}
          >
            {tr("总览", "Overview")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "deliverables"}
            className={`m-seg-btn${tab === "deliverables" ? " is-active" : ""}`}
            onClick={() => { setTab("deliverables"); setRevealedTarget(true); }}
          >
            <span>{tr("交付物", "Files")}</span>
            {deliverablesCount > 0 && <span className="m-seg-badge">{deliverablesCount}</span>}
          </button>
        </div>
      </div>

      {missingJump && (
        <div className="m-task-jump-notice" role="status">
          <span>{missingTargetLabel(jumpState === "outdated" ? "outdated" : target.kind)}</span>
          <button type="button" disabled={loading || !store.workstationOnline} onClick={() => { void loadXray(false); }}>
            {tr("刷新", "Refresh")}
          </button>
          <button type="button" onClick={() => {
            setRevealedTarget(true);
            setTab("thread");
            threadScroll.scrollToBottom("instant");
          }}>{tr("查看进展", "View thread")}</button>
        </div>
      )}

      {tab === "thread" && (
        <div className="m-chat-stream-stage" inert={anySheetOpen}>
          <div
            ref={setThreadStreamRef}
            className="m-chat-stream"
            onScroll={history.handleScroll}
          >
            <div ref={threadScroll.contentRef} className="m-chat-stream-inner">
              {loading && !xray ? (
                <div className="m-empty">
                  <span className="m-spinner" />
                  <p>{tr("正在加载任务进展…", "Loading task progress…")}</p>
                </div>
              ) : showLoadError ? (
                <div className="m-empty">
                  <h3>{tr("加载失败", "Failed to load")}</h3>
                  <p>{error}</p>
                  <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => { void loadXray(false); }}>
                    {tr("重试", "Retry")}
                  </button>
                </div>
              ) : (
                <MobileCardWorkspace.Provider value={workspaceCardValue}>
                  <MobileCardInteraction.Provider value={cardInteraction}>
                    <MobileMatterThread
                      taskId={taskId}
                      matter={matter}
                      xray={xray}
                      threadModel={threadModel}
                      presentationCtx={presentationCtx}
                      inputArtifactsById={inputArtifactsById}
                      artifactsById={artifactsById}
                      entryDocsById={entryDocsById}
                      entryApprovalsById={entryApprovalsById}
                      inlineWikiReceiptsByEntryId={wikiPresentation.inlineByEntryId}
                      wikiLatestSeqByPath={wikiPresentation.latestSeqByPath}
                      wikiMatterSeqsByPath={wikiPresentation.matterSeqsByPath}
                      receipts={threadReceipts}
                      pendingDecisions={pendingDecisions}
                      interactionState={interactionState}
                      queued={queued}
                      isRunning={isRunning}
                      summary={summary}
                      sidebarStatusLabel={sidebarStatus?.statusLabel}
                      store={store}
                      target={target}
                      approvalTarget={approvalTarget}
                      approvalDeckRef={approvalDeckRef}
                      historyControl={history.control}
                      onOpenLink={handleOpenMatterLink}
                      onOpenDocument={(doc) => { void openDocument(doc); }}
                      onPreviewArtifact={setPreviewArtifact}
                      onPreviewToolImage={setPreviewToolImage}
                      onFetchWikiDiff={store.fetchWikiDiff}
                      onRollbackWiki={store.rollbackMatterWiki}
                      onRollbackWikiRevisions={store.rollbackMatterWikiRevisions}
                      onReceiptsChanged={() => {
                        setReceiptsRefreshSeq((n) => n + 1);
                        void loadXray(true);
                      }}
                      onRetryTask={handleRetryTask}
                      onRetryWithProvider={handleRetryWithProvider}
                      onApprovalResolved={(approvalId) => {
                        // The live list may update before the cached detail. Never offer an acknowledged action twice.
                        setResolvedHere((prev) => [...prev, approvalId]);
                        void loadXray(true);
                      }}
                      onReviewAction={handleThreadReviewAction}
                      onUndoLearningReceipt={handleThreadUndoLearningReceipt}
                      actedReviews={actedReviews}
                      busyReview={busyReview}
                    />
                  </MobileCardInteraction.Provider>
                </MobileCardWorkspace.Provider>
              )}
            </div>
          </div>
          {threadScroll.showLatest && (
            <button
              type="button"
              className="m-scroll-bottom-btn"
              onClick={() => threadScroll.scrollToBottom("smooth")}
            >
              ↓ {tr("回到底部", "Latest")}
            </button>
          )}
        </div>
      )}

      {tab === "overview" && matter && (
        <div className="m-scroll" inert={anySheetOpen}>
          <div className="m-scroll-pad">
            <div className="m-card m-card-pad" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                {sidebarStatus && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <MatterStatusGlyph kind={sidebarStatus.iconKind} />
                    <span className={`m-pill is-${sidebarStatus.statusTone}`}>{sidebarStatus.statusLabel}</span>
                  </span>
                )}
                <span className="m-cell-time">
                  {tr("更新于 {time}", "Updated {time}", {
                    time: formatMobileTime(matter.lastDeliveredAt ?? matter.task.updatedAt),
                  })}
                </span>
              </div>
              <h2 className="m-task-detail-title">{matter.task.title}</h2>
              {(projectName || activeProjects.length > 0) && (
                <div className="m-overview-meta-chips">
                  <button
                    type="button"
                    className="m-overview-meta-btn"
                    disabled={!store.workstationOnline}
                    onClick={() => setProjectSheetOpen(true)}
                  >
                    <span>{projectName || tr("未归属项目", "No Project")}</span>
                  </button>
                </div>
              )}
              {interactionState === "waiting" && waitingSummaryText && (
                <p className="m-ledger-row-summary">{waitingSummaryText}</p>
              )}
            </div>

            <MobileMatterOverviewLedger
              ledger={matter.workingLedger}
              curating={Boolean(xray?.overviewCurating || matter.overviewCurating)}
              busy={ledgerBusy || updating}
              workstationOnline={store.workstationOnline}
              canSendPrompt={!cardBusy}
              onPatchLedger={handlePatchLedger}
              onReconcileLedger={handleReconcileLedger}
              onContinueItem={handleContinueLedgerItem}
              onSplitDrift={workspaceCard.onOpenNewTask ? handleSplitDrift : undefined}
              onSendVerifyPrompt={(prompt) => handleInstruct(prompt, [])}
              onOpenDeliverable={handleOpenLedgerDeliverable}
            />

            {matter.bossSummary && (
              <>
                <div className="m-section-head">
                  <span>{tr("最新进展摘要", "Latest Summary")}</span>
                </div>
                <div className="m-card m-card-pad">
                  <MobileMarkdown text={matter.bossSummary} superseded onOpenLink={handleOpenMatterLink} />
                </div>
              </>
            )}

            {(xray?.subtasks?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>
                    {tr("子任务清单 ({done}/{total})", "Subtasks ({done}/{total})", {
                      done: xray!.subtasks.filter((s) => s.status === "completed").length,
                      total: xray!.subtasks.length,
                    })}
                  </span>
                </div>
                <div className="m-list-group">
                  {xray!.subtasks.map((sub) => {
                    const subAgent = sub.assigneeAgentId ? store.agentsById.get(sub.assigneeAgentId) : undefined;
                    const tone =
                      sub.status === "completed"
                        ? "is-done"
                        : sub.status === "running"
                          ? "is-running"
                          : sub.status === "failed"
                            ? "is-failed"
                            : "is-idle";
                    const glyph =
                      sub.status === "completed"
                        ? "✓"
                        : sub.status === "running"
                          ? "•"
                          : sub.status === "failed"
                            ? "!"
                            : "○";
                    return (
                      <div key={sub.id} className="m-subtask-row">
                        <span className={`m-subtask-icon ${tone}`}>{glyph}</span>
                        <div className="m-cell-body">
                          <span className="m-cell-title" style={{ whiteSpace: "normal" }}>
                            {sub.title}
                          </span>
                          <span className="m-cell-sub">
                            {subAgent?.name ?? tr("伙伴", "Partner")}
                            {sub.error ? ` · ${sub.error}` : ""}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div className="m-overview-lifecycle-bar">
              {isRunning && (
                <button
                  type="button"
                  className="m-btn m-btn-danger-soft m-btn-block"
                  onClick={() => { void store.stopMatter(taskId); }}
                >
                  {tr("停止当前执行", "Stop Execution")}
                </button>
              )}
              {canShelveMatter(interactionState) && (
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-block"
                  disabled={!store.workstationOnline || updating}
                  onClick={openShelveSheet}
                >
                  {tr("搁置任务", "Shelve")}
                </button>
              )}
              {interactionState === "waiting" && (
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-block"
                  disabled={!store.workstationOnline || updating}
                  onClick={() => { void handleResumeShelved(); }}
                >
                  {tr("恢复任务", "Resume Task")}
                </button>
              )}
              {canMarkMatterComplete(interactionState) && (
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-block"
                  disabled={!store.workstationOnline || updating}
                  onClick={() => { void handleToggleClose(); }}
                >
                  {tr("标记任务完成", "Mark Complete")}
                </button>
              )}
              {interactionState === "closed" && (
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-block"
                  disabled={!store.workstationOnline || updating}
                  onClick={() => { void handleToggleClose(); }}
                >
                  {tr("重新打开任务", "Reopen Task")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "deliverables" && (
        <div className="m-scroll" inert={anySheetOpen}>
          <div className="m-scroll-pad">
            {(xray?.documents?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("事项文档 ({n})", "Documents ({n})", { n: xray!.documents!.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.documents!.map((doc) => {
                    const statusMeta = getMobileDocStatusMeta(doc);
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        className="m-list-cell"
                        onClick={() => { void openDocument(doc); }}
                      >
                        <FileIcon />
                        <div className="m-cell-body">
                          <div className="m-inline-doc-head">
                            <span className="m-cell-title">{doc.title}</span>
                            {statusMeta && <span className={`m-pill ${statusMeta.pillClass}`}>{statusMeta.label}</span>}
                          </div>
                          <span className="m-cell-sub">
                            {doc.kind === "plan" ? tr("方案文档", "Plan") : tr("文档", "Document")}
                            {` · v${doc.currentRevision ?? 1} · ${formatMobileTime(doc.updatedAt)}`}
                          </span>
                        </div>
                        <ChevronRightIcon />
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {(xray?.artifacts?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("产出文件 ({n})", "Artifacts ({n})", { n: xray!.artifacts.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.artifacts.map((art) => {
                    const previewable = isMobilePreviewableArtifact(art);
                    return (
                      <button
                        key={art.id}
                        ref={target?.kind === "artifact" && target.id === art.id ? artifactTarget : undefined}
                        data-target={target?.kind === "artifact" && target.id === art.id || undefined}
                        type="button"
                        className="m-list-cell"
                        disabled={!store.workstationOnline}
                        onClick={() => {
                          if (previewable) setPreviewArtifact(art);
                          else void store.downloadArtifact(art.id, art.name);
                        }}
                      >
                        <FileIcon />
                        <div className="m-cell-body">
                          <span className="m-cell-title">{art.name}</span>
                          <span className="m-cell-sub">
                            {formatMobileBytes(art.size)} · {formatMobileTime(art.createdAt)}
                          </span>
                        </div>
                        <span className={`m-pill ${previewable ? "is-muted" : "is-accent"}`}>
                          {previewable ? tr("预览", "Preview") : tr("下载", "Save")}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {deliverablesCount === 0 && (
              <div className="m-empty">
                <div className="m-empty-icon">
                  <FileIcon />
                </div>
                <h3>{tr("暂无交付文档或产物", "No Deliverables Yet")}</h3>
                <p>
                  {tr(
                    "伙伴生成的方案文档、报告或附件会自动归集在这里，支持手机直接阅读或下载。",
                    "Documents, reports, and files produced by Partners will appear here for reading and download.",
                  )}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "thread" && (
        <div className="m-thread-footer-wrap" inert={anySheetOpen}>
          {(activeAsyncCommands.length > 0 || activeWakeupWatches.length > 0 || queueDock.queuedItems.length > 0) && (
            <div className="m-composer-docks">
              <MobileUnifiedLiveBar
                commands={activeAsyncCommands}
                watches={activeWakeupWatches}
                queuedItems={queueDock.queuedItems}
                agentsById={store.agentsById}
                partnerName={owner?.name}
                workstationOnline={store.workstationOnline}
                busyFollowupId={busyFollowupId}
                onFetchCommandStatus={store.fetchAsyncCommandStatus}
                onCancelCommand={async (jobId) => {
                  try {
                    await store.cancelAsyncCommand(jobId);
                    await loadXray(true);
                  } catch (err) {
                    store.showToast(
                      err instanceof Error ? err.message : tr("取消后台命令失败", "Failed to cancel background command"),
                      "error",
                    );
                  }
                }}
                onCheckWatchNow={async (watchId, triggerId) => {
                  try {
                    const res = await store.checkWakeupWatchNow(watchId, triggerId);
                    await loadXray(true);
                    return res;
                  } catch (err) {
                    store.showToast(
                      err instanceof Error ? err.message : tr("立即检测失败", "Failed to check watch"),
                      "error",
                    );
                    return null;
                  }
                }}
                onTriggerWatchNow={async (watchId) => {
                  try {
                    await store.triggerWakeupWatchNow(watchId);
                    await loadXray(true);
                  } catch (err) {
                    store.showToast(
                      err instanceof Error ? err.message : tr("立即唤醒失败", "Failed to trigger wakeup"),
                      "error",
                    );
                  }
                }}
                onCancelWatch={async (watchId, triggerId) => {
                  try {
                    await store.cancelWakeupWatch(watchId, triggerId);
                    await loadXray(true);
                  } catch (err) {
                    store.showToast(
                      err instanceof Error ? err.message : tr("取消监听失败", "Failed to cancel watch"),
                      "error",
                    );
                  }
                }}
                onPrioritizeFollowup={handlePrioritizeFollowup}
                onEditFollowup={handleEditQueuedFollowup}
                onCancelFollowup={handleCancelFollowup}
                onDownloadArtifact={(art) => {
                  if (isMobilePreviewableArtifact(art)) setPreviewArtifact(art);
                  else void store.downloadArtifact(art.id, art.name);
                }}
              />
            </div>
          )}

          <MobileComposer
            prefillRef={prefillRef}
            draftSlot={store.draftSlot("task", taskId)}
            placeholder={composerPlaceholder}
            running={isRunning}
            runningSendMode={isRunning && !composerStateTone ? runningSendMode : undefined}
            onToggleRunningSendMode={() => setRunningSendMode(runningSendMode === "queue" ? "insert" : "queue")}
            topAccessory={composerTopAccessory}
            hintText={!store.workstationOnline
              ? tr("追问等待「{name}」上线，文件与审批暂不可用", "Follow-ups wait for {name}. Files and approvals are unavailable.", { name: store.workstationName })
              : undefined}
            onSend={handleInstruct}
            onStop={isRunning ? () => { void store.stopMatter(taskId); } : undefined}
            onUploadFiles={store.uploadFiles}
            onTranscribeAudio={store.transcribeAudio}
          />
        </div>
      )}

      <MobileBottomSheet
        open={menuOpen && store.workstationOnline}
        title={tr("任务操作", "Task Actions")}
        onClose={() => setMenuOpen(false)}
      >
        {selectableProviders.length > 0 && (
          <>
            <button
              type="button"
              className="m-action-item"
              onClick={() => {
                setMenuOpen(false);
                setRuntimeSheetMode("switch");
              }}
            >
              <span>{tr("切换执行引擎", "Switch Runtime Engine")}</span>
              <span className="m-cell-value">{activeMatterProviderName}</span>
            </button>
            <button
              type="button"
              className="m-action-item"
              disabled={isActiveMatter || runtimeSubmitting}
              onClick={() => {
                setMenuOpen(false);
                setRuntimeSheetMode("reanswer");
              }}
            >
              <span>{tr("换引擎重答本轮", "Re-answer with Another Engine")}</span>
              <span className="m-cell-value">
                {isActiveMatter ? tr("运行中暂不可用", "Wait until idle") : tr("保留原回复", "Keep original")}
              </span>
            </button>
          </>
        )}

        <button
          type="button"
          className="m-action-item"
          onClick={() => {
            setMenuOpen(false);
            void loadXray(false);
          }}
        >
          <span>{tr("刷新最新进展", "Refresh Progress")}</span>
        </button>

        {isRunning && (
          <button
            type="button"
            className="m-action-item is-danger"
            onClick={() => {
              setMenuOpen(false);
              void store.stopMatter(taskId);
            }}
          >
            <span>{tr("停止当前执行", "Stop Running Turn")}</span>
          </button>
        )}

        {canShelveMatter(interactionState) && (
          <button
            type="button"
            className="m-action-item"
            disabled={updating}
            onClick={openShelveSheet}
          >
            <span>{tr("搁置任务", "Shelve Task")}</span>
          </button>
        )}

        {interactionState === "waiting" && (
          <>
            <button
              type="button"
              className="m-action-item"
              disabled={updating}
              onClick={() => { void handleResumeShelved(); }}
            >
              <span>{tr("恢复任务", "Resume Task")}</span>
            </button>
            <button
              type="button"
              className="m-action-item"
              disabled={updating}
              onClick={openShelveSheet}
            >
              <span>{tr("修改搁置条件", "Edit Wait Conditions")}</span>
            </button>
          </>
        )}

        {(canMarkMatterComplete(interactionState) || interactionState === "closed") && (
          <button
            type="button"
            className="m-action-item"
            disabled={!store.workstationOnline || updating}
            onClick={() => { void handleToggleClose(); }}
          >
            <span>
              {interactionState === "closed"
                ? tr("重新打开任务", "Reopen Task")
                : tr("标记任务完成", "Mark Complete")}
            </span>
          </button>
        )}

        <button
          type="button"
          className="m-action-item"
          disabled={updating}
          onClick={openRenameSheet}
        >
          <span>{tr("重命名任务", "Rename Task")}</span>
        </button>

        {(activeProjects.length > 0 || matter?.task.projectId) && (
          <button
            type="button"
            className="m-action-item"
            disabled={updating}
            onClick={() => {
              setMenuOpen(false);
              setProjectSheetOpen(true);
            }}
          >
            <span>{tr("修改归属空间", "Change Space")}</span>
            <span className="m-cell-value">{projectName || tr("未归属", "None")}</span>
          </button>
        )}

        {summary && (
          <button
            type="button"
            className="m-action-item"
            onClick={() => {
              setMenuOpen(false);
              void navigator.clipboard?.writeText(summary).then(() => {
                store.showToast(tr("已复制进展摘要", "Summary copied"), "ok");
              }).catch(() => {});
            }}
          >
            <span>{tr("复制进展摘要", "Copy Summary")}</span>
          </button>
        )}

        <button
          type="button"
          className="m-action-item is-danger"
          disabled={updating}
          onClick={() => {
            setMenuOpen(false);
            setDeleteSheetOpen(true);
          }}
        >
          <span>{tr("删除任务", "Delete Task")}</span>
        </button>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={shelveSheetOpen}
        title={interactionState === "waiting" ? tr("修改搁置条件", "Edit Wait Conditions") : tr("搁置任务", "Shelve Task")}
        onClose={() => setShelveSheetOpen(false)}
        footer={(
          <div className="m-doc-review-actions">
            <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => setShelveSheetOpen(false)}>
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-sm"
              disabled={updating || !store.workstationOnline}
              onClick={() => { void handleConfirmShelve(); }}
            >
              {tr("确认搁置", "Confirm Shelve")}
            </button>
          </div>
        )}
      >
        <div className="m-field">
          <label className="m-field-label" htmlFor="m-shelve-reason">{tr("搁置原因（可选）", "Reason (optional)")}</label>
          <input
            id="m-shelve-reason"
            type="text"
            className="m-input"
            value={shelveReason}
            placeholder={tr("例如：等待对方反馈或明天再复查", "e.g. Waiting for feedback or follow up tomorrow")}
            onChange={(e) => setShelveReason(e.target.value)}
          />
        </div>
        <div className="m-field">
          <span className="m-field-label">{tr("提醒时间", "Wake reminder")}</span>
          <div className="m-chip-rail">
            {([
              { id: "none", label: tr("不设提醒", "No reminder") },
              { id: "2h", label: tr("2 小时后", "In 2 hours") },
              { id: "tomorrow_9am", label: tr("明天 09:00", "Tomorrow 09:00") },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`m-chip${shelvePreset === item.id ? " is-active" : ""}`}
                aria-pressed={shelvePreset === item.id}
                onClick={() => setShelvePreset(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        {shelvePreset !== "none" && (
          <label className="m-approval-remember">
            <input
              type="checkbox"
              checked={shelveAutoResume}
              onChange={(e) => setShelveAutoResume(e.target.checked)}
            />
            <span>{tr("到期后自动唤醒伙伴继续推进", "Automatically resume partner when due")}</span>
          </label>
        )}
      </MobileBottomSheet>

      <MobileBottomSheet
        open={renameSheetOpen}
        title={tr("重命名任务", "Rename Task")}
        onClose={() => setRenameSheetOpen(false)}
        footer={(
          <div className="m-doc-review-actions">
            <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => setRenameSheetOpen(false)}>
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-sm"
              disabled={!renameValue.trim() || updating}
              onClick={() => { void handleConfirmRename(); }}
            >
              {tr("保存", "Save")}
            </button>
          </div>
        )}
      >
        <div className="m-field">
          <label className="m-field-label" htmlFor="m-rename-task-input">{tr("任务标题", "Task Title")}</label>
          <input
            id="m-rename-task-input"
            type="text"
            className="m-input"
            maxLength={240}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            autoFocus
          />
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={projectSheetOpen}
        title={tr("修改归属空间", "Change Space")}
        onClose={() => setProjectSheetOpen(false)}
      >
        <div className="m-list-group">
          <button
            type="button"
            className="m-list-cell"
            aria-pressed={!matter?.task.projectId}
            onClick={() => { void handleSelectProject(null); }}
          >
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("不归属空间", "No Space")}</span>
            </span>
            {!matter?.task.projectId && <CheckIcon />}
          </button>
          {activeProjects.map((project) => {
            const selected = matter?.task.projectId === project.id;
            return (
              <button
                key={project.id}
                type="button"
                className="m-list-cell"
                aria-pressed={selected}
                onClick={() => { void handleSelectProject(project.id); }}
              >
                <span className="m-cell-body">
                  <span className="m-cell-title">{project.name}</span>
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={deleteSheetOpen}
        title={tr("删除任务", "Delete Task")}
        onClose={() => setDeleteSheetOpen(false)}
        footer={(
          <div className="m-doc-review-actions">
            <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => setDeleteSheetOpen(false)}>
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-danger m-btn-sm"
              disabled={updating || !store.workstationOnline}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {tr("确认删除", "Delete")}
            </button>
          </div>
        )}
      >
        <p className="m-ledger-goal-text">
          {tr(
            "确认删除任务「{title}」？删除后将无法恢复，进行中的执行与监听会被立即终止。",
            "Delete task “{title}”? This cannot be undone and any active runs or watches will stop immediately.",
            { title: matter?.task.title || tr("当前任务", "this task") },
          )}
        </p>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={Boolean(runtimeSheetMode) && store.workstationOnline}
        title={runtimeSheetMode === "reanswer"
          ? tr("换引擎重答本轮", "Re-answer with Another Engine")
          : tr("切换本任务执行引擎", "Switch Task Runtime Engine")}
        onClose={() => setRuntimeSheetMode(null)}
      >
        {runtimeSheetMode === "switch" && (
          <button
            type="button"
            className="m-action-item"
            disabled={runtimeSubmitting}
            onClick={() => { void handleSelectMatterRuntime(null); }}
          >
            <span>{tr("恢复跟随默认", "Reset to Default")}</span>
            <span className="m-cell-value">
              {!matter?.task.runtimeProviderId ? "✓" : tr("空间或全局主力", "Space / Global")}
            </span>
          </button>
        )}
        {selectableProviders.map((prov) => {
          const isCurrent = prov.id === activeMatterProviderId;
          return (
            <button
              key={prov.id}
              type="button"
              className="m-action-item"
              disabled={runtimeSubmitting}
              onClick={() => { void handleSelectMatterRuntime(prov.id); }}
            >
              <span>{prov.name}</span>
              <span className="m-cell-value">
                {isCurrent ? tr("当前", "Active") : (prov.defaultModel ?? "")}
              </span>
            </button>
          );
        })}
      </MobileBottomSheet>

      <MobileDocumentSheet
        doc={activeDoc}
        loadFailed={docLoadFailed}
        workstationOnline={store.workstationOnline}
        onClose={closeDocument}
        onRetryLoad={(doc) => { void openDocument(doc); }}
        onOpenLink={handleOpenMatterLink}
      />

      <MobileArtifactPreviewSheet
        artifact={previewArtifact}
        workstationOnline={store.workstationOnline}
        onClose={() => setPreviewArtifact(null)}
        onDownload={store.downloadArtifact}
        onOpenLink={handleOpenMatterLink}
      />

      <MobileToolImagePreviewSheet
        target={previewToolImage}
        workstationOnline={store.workstationOnline}
        onClose={() => setPreviewToolImage(null)}
      />
    </section>
  );
}
