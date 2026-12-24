import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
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
  MatterXray,
} from "../../../packages/agent/protocol.ts";
import { MobileCardInteraction, MobileCardWorkspace } from "./mobile-card-context.ts";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { agentInternalLink } from "../../panels/agent-links.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { useI18n } from "../../shared/i18n.ts";
import { dedupeTurnArtifacts } from "../../shared/matter-artifacts.ts";
import {
  canMarkMatterComplete,
  canShelveMatter,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "../../shared/matter-disposition.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { withLatestViewReceipt, deliveryJumpState, loadedDeliveryKey, missingTargetLabel, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import {
  extractMatterQueueDockState,
  isSwitchingFollowupTimelineItem,
  resolveFollowupTimelineStatus,
  type MatterQueuedFollowupItem,
} from "../../shared/matter-queue-dock.ts";
import {
  buildMatterThreadModel,
  resolveMatterRootTurnAgentId,
  type MatterRunTraceSegment,
  type MatterThreadModel,
} from "../../shared/matter-thread-order.ts";
import {
  classifyMatterTimelineItem,
  collectFoldedRunApprovals,
  hasSubsequentConversationAfter,
  resolveRootInterimBody,
  type MatterTimelinePresentation,
  type MatterTimelinePresentationContext,
  type SystemNoticeTone,
} from "../../shared/matter-thread-presentation.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { useMobileRefresh } from "./mobile-refresh.ts";
import { MobileApprovalDeck } from "./MobileApprovalCard.tsx";
import { MobileAsyncCommandDock, MobileQueueTray, MobileWakeupWatchDock } from "./MobileLiveDocks.tsx";
import { MobileMatterOverviewLedger } from "./MobileMatterOverview.tsx";
import { MobileUserBubbleRow } from "./MobileUserMessage.tsx";
import {
  findProjectName,
  formatMobileBytes,
  formatMobileTime,
  mergePendingApprovals,
  mobileCardSummary,
  type MobileMatterDetailTab,
} from "./mobile-helpers.ts";
import {
  BackChevronIcon,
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

import { MobileAssistantMessage, MobileExecutionTrace } from "./MobileExecutionTrace.tsx";
import { useMobileConversationHistory } from "./mobile-conversation-history.tsx";
import { mergeMatterThreadPage, mergeMatterThreadRefresh } from "../../shared/matter-thread-page.ts";

type SystemNoticePresentation = Extract<MatterTimelinePresentation, { kind: "system_notice" }>;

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
    <div className="m-sys-notice" data-tone={notice.tone} role="status">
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
      {expanded && canExpand && (
        <div className="m-sys-notice-detail" role="region" aria-label={tr("通知详情", "Notice details")}>
          {detailText}
        </div>
      )}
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
  pendingDecisions,
  interactionState,
  queued,
  isRunning,
  summary,
  sidebarStatusLabel,
  store,
  target,
  approvalTarget,
  historyControl,
  onOpenLink,
  onRetryTask,
  onApprovalResolved,
}: {
  taskId: string;
  matter: MatterSummary | null;
  xray: MatterXray | null;
  threadModel: MatterThreadModel | null;
  presentationCtx: MatterTimelinePresentationContext;
  inputArtifactsById: ReadonlyMap<string, Artifact>;
  artifactsById: ReadonlyMap<string, Artifact>;
  pendingDecisions: readonly ApprovalRequest[];
  interactionState: MatterInteractionState;
  queued: boolean;
  isRunning: boolean;
  summary: string;
  sidebarStatusLabel?: string;
  store: MobileWorkspaceStore;
  target?: MatterAttentionTarget;
  approvalTarget?: RefObject<HTMLDivElement | null>;
  historyControl?: ReactNode;
  onOpenLink?: (href: string) => void;
  onRetryTask?: (targetTaskId: string) => Promise<void> | void;
  onApprovalResolved?: (approvalId: string) => void;
}) {
  const { tr } = useI18n();
  const ownerId = matter?.ownerAgentId || matter?.task.ownerAgentId || "";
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

  const executionTrace = (run?: MatterRunSummary, segment?: MatterRunTraceSegment) => ({
    runId: run?.runId,
    scope: { taskId },
    count: run?.traceCount,
    cliLogCount: run?.cliLogCount,
    tools: segment?.tools,
    thinking: segment?.thinking,
  });

  const renderArtifactChips = (arts: readonly Artifact[]) => (
    arts.length > 0 ? (
      <div className="m-att-list">
        {arts.map((art) => (
          <button
            key={art.id}
            type="button"
            className="m-att-chip"
            disabled={!store.workstationOnline}
            onClick={() => { void store.downloadArtifact(art.id, art.name); }}
          >
            <span>📎 {art.name}</span>
          </button>
        ))}
      </div>
    ) : null
  );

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

  return (
    <>
      {historyControl}
      {matter && xray?.threadPage?.rootTurnIncluded !== false && (
        <MobileUserBubbleRow
          text={matter.task.text ?? ""}
          hasAttachments={rootInputArtifacts.length > 0}
          meta={(
            <>
              <span>{tr("你", "You")}</span>
              <time>{formatMobileTime(matter.task.createdAt)}</time>
            </>
          )}
          agents={store.agents}
          attachments={renderArtifactChips(rootInputArtifacts)}
        />
      )}

      {threadModel?.entries.map((entry, entryIndex, entries) => {
        if (entry.kind === "root_report" && matter?.task.result?.text) {
          const rootReportArtifacts = dedupeTurnArtifacts(
            matter.task.result.artifacts ?? [],
            { replyText: matter.task.result.text, matterDocs },
          );
          const showRootRecovery = isRootIncompleteTerminal
            && !threadModel.hasFollowupAfterRoot
            && interactionState === "needs_review";
          const rootResultPill = isRootInterrupted
            ? { label: tr("中断前进展", "Before interruption"), tone: "is-warn" }
            : isRootStopped
              ? { label: tr("停止前输出", "Before stop"), tone: "is-muted" }
              : isRootFailed
                ? { label: tr("失败前输出", "Before failure"), tone: "is-danger" }
                : null;
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(hasRootReportAuthor || rootResultPill) && (
                <>
                  {hasRootReportAuthor && (
                    <>
                      <PartnerAvatar agent={rootActor} size="xs" />
                      <strong>{rootActor?.name ?? rootActorId}</strong>
                    </>
                  )}
                  {rootResultPill && <span className={`m-pill ${rootResultPill.tone}`}>{rootResultPill.label}</span>}
                </>
              )}
              time={formatMobileTime(entry.at)}
              trace={executionTrace(rootRun, entry.runSegment)}
            >
              <MobileMarkdown
                text={matter.task.result.text}
                streaming={isRootActive}
                superseded={threadModel.hasFollowupAfterRoot || hasSubsequentConversationAfter(entries, entryIndex)}
                onOpenLink={onOpenLink}
              />
              {showRootRecovery ? (
                <div style={{ marginTop: 10 }}>
                  <MobileRecoveryCard
                    status={isRootFailed ? "failed" : isRootInterrupted ? "interrupted" : "stopped"}
                    error={matter.task.error}
                    canRetry={store.workstationOnline && Boolean(onRetryTask)}
                    onRetry={onRetryTask ? () => onRetryTask(matter.task.id) : undefined}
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
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "root_interim") {
          if (queued || !store.workstationOnline) {
            return (
              <div key={entry.id} className="m-bubble-system">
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
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(
                <>
                  <PartnerAvatar agent={rootActor} size="xs" />
                  <strong>{rootActor?.name ?? tr("负责伙伴", "Lead Partner")}</strong>
                </>
              )}
              time={sidebarStatusLabel}
              trace={executionTrace(rootRun, entry.runSegment)}
            >
              {rootInterimBody?.kind === "summary" ? (
                <MobileMarkdown
                  text={rootInterimBody.text}
                  streaming={isRunning}
                  onOpenLink={onOpenLink}
                />
              ) : (isRootActive || isRunning) ? (
                <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                  <span className="m-spinner is-sm" />
                  <span>
                    {rootInterimBody?.text || tr("正在处理中…", "Processing…")}
                  </span>
                </div>
              ) : null}
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "root_terminal") {
          const canRetryRoot = !threadModel.hasFollowupAfterRoot
            && interactionState === "needs_review"
            && store.workstationOnline
            && Boolean(onRetryTask);
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(
                <>
                  <PartnerAvatar agent={rootActor} size="xs" />
                  <strong>{rootActor?.name ?? tr("负责伙伴", "Lead Partner")}</strong>
                </>
              )}
              time={formatMobileTime(entry.at)}
              trace={executionTrace(rootRun, entry.runSegment)}
            >
              <MobileRecoveryCard
                status={isRootFailed ? "failed" : isRootInterrupted ? "interrupted" : "stopped"}
                error={matter?.task.error}
                canRetry={canRetryRoot}
                onRetry={onRetryTask && matter ? () => onRetryTask(matter.task.id) : undefined}
              />
            </MobileAssistantMessage>
          );
        }

        if (entry.kind === "run_segment") {
          return (
            <div key={entry.id} className="m-msg-row is-assistant">
              <MobileExecutionTrace key={entry.runSummary.runId} {...executionTrace(entry.runSummary, entry.segment)} />
            </div>
          );
        }

        if (entry.kind === "timeline") {
          const item = entry.item;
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
                meta={(
                  <>
                    <span>{tr("你", "You")}</span>
                    {deliveryMode === "steer" && (
                      <span className="m-pill is-accent">{tr("已实时插话", "Steered live")}</span>
                    )}
                    {deliveryMode === "interrupt" && (
                      <span className="m-pill is-accent">{tr("已立即插入", "Inserted now")}</span>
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
            const authorName = sender?.name ?? owner?.name ?? tr("负责伙伴", "Lead Partner");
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
            if (!followupBody && !isFollowupActive && !isFollowupIncompleteTerminal && attachedArts.length === 0 && !followupRun) {
              return null;
            }
            const showFollowupRecovery = isFollowupIncompleteTerminal
              && Boolean(item.taskId)
              && !hasSubsequent
              && interactionState === "needs_review";
            return (
              <MobileAssistantMessage
                key={entry.id}
                author={(
                  <>
                    <PartnerAvatar agent={sender} size="xs" />
                    <strong>{authorName}</strong>
                    {followupPill && <span className={`m-pill ${followupPill.tone}`}>{followupPill.label}</span>}
                  </>
                )}
                time={isFollowupActive ? "" : formatMobileTime(followupDisplayAt)}
                trace={executionTrace(followupRun, entry.runSegment)}
              >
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
                ) : isFollowupActive ? (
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
          const redundantReviewTitle = isReviewTurn && normalizedItemTitle === `独立复核：${matter?.task.title ?? ""}`.trim();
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
          if (!bodyText && !isTurnActive && !isTurnIncompleteTerminal && attachedArts.length === 0 && !linkedRun) {
            return null;
          }
          return (
            <MobileAssistantMessage
              key={entry.id}
              author={(
                <>
                  <PartnerAvatar agent={fromAgent} size="xs" />
                  <strong>{fromAgent?.name ?? item.fromAgentId ?? tr("伙伴", "Partner")}</strong>
                  {toAgent && <span className="m-thread-to-chip">→ {toAgent.name}</span>}
                  {presentation.badge && (
                    <span className={`m-pill ${noticeTonePillClass(presentation.badge.tone)}`}>
                      {presentation.badge.label}
                    </span>
                  )}
                </>
              )}
              time={isTurnActive ? "" : formatMobileTime(turnDisplayAt)}
              trace={executionTrace(linkedRun, entry.runSegment)}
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
              {renderArtifactChips(attachedArts)}
            </MobileAssistantMessage>
          );
        }

        return null;
      })}

      <MobileApprovalDeck
        approvals={pendingDecisions}
        store={store}
        contextTitle={matter?.task.title}
        focusedApprovalId={target?.kind === "approval" ? target.id : undefined}
        approvalTarget={approvalTarget}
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
  const [activeDoc, setActiveDoc] = useState<MatterDocument | null>(null);
  const [docLoadFailed, setDocLoadFailed] = useState(false);
  const docRequest = useRef(0);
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

  const { fetchMatterXray } = store;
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
    closeDocument();
    loadedHistory.current = false;
    setRevealedTarget(false);
    setResolvedHere([]);
  }, [taskId, closeDocument]);

  const matterChannelId = xray?.matter.task.channelId ?? fallbackMatter?.task.channelId;
  const { refresh: loadXray } = useMobileRefresh(
    { kind: "matter", taskId, channelId: matterChannelId }, current, readXray,
  );

  const matter = useMemo(
    () => withLatestViewReceipt(xray?.matter, fallbackMatter) ?? null,
    [xray?.matter, fallbackMatter],
  );
  const pendingDecisions = useMemo(() => {
    const fromXray = (xray?.decisions ?? []).filter((d) => d.status === "pending");
    const fromStore = store.pendingApprovals.filter(
      (a) => a.rootTaskId === taskId || a.taskId === taskId,
    );
    return mergePendingApprovals(fromXray, fromStore).filter(ap => !resolvedHere.includes(ap.id));
  }, [xray?.decisions, store.pendingApprovals, taskId, resolvedHere]);

  const sidebarStatus = useMemo(() => {
    if (!matter) return null;
    const phaseFallback = matter.task.status === "queued" ? tr("排队中", "Queued") : tr("推进中", "Running");
    return resolveMatterSidebarStatus(matter, phaseFallback, {
      pendingApprovalCount: pendingDecisions.length,
      hasActiveLeadTurn: xray?.hasActiveLeadTurn,
    });
  }, [matter, pendingDecisions.length, xray?.hasActiveLeadTurn, tr]);

  const interactionState = useMemo(
    () =>
      matter
        ? resolveMatterInteractionState(matter, {
            pendingApprovalCount: pendingDecisions.length,
            hasActiveLeadTurn: xray?.hasActiveLeadTurn,
          })
        : "in_progress",
    [matter, pendingDecisions.length, xray?.hasActiveLeadTurn],
  );

  const queued = matter?.task.cloudQueued === true;
  const isRunning = store.workstationOnline && !queued && interactionState === "in_progress";
  const summary = useMemo(() => mobileCardSummary(matter?.bossSummary ?? ""), [matter?.bossSummary]);
  const ownerId = matter?.ownerAgentId || matter?.task.ownerAgentId || "";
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
    workspaceCard.onOpenLink(href);
  }, [xray?.documents, openDocument, workspaceCard]);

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

  const presentationCtx = useMemo<MatterTimelinePresentationContext>(() => ({
    rootTaskId: matter?.task.id ?? taskId,
    matterTitle: matter?.task.title,
    decisions: xray?.decisions,
    timeline: visibleTimeline,
    foldedDecisionIds: foldedApprovals.foldedDecisionIds,
    agentsById: store.agentsById,
  }), [matter?.task.id, matter?.task.title, taskId, xray?.decisions, visibleTimeline, foldedApprovals.foldedDecisionIds, store.agentsById]);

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
    setTab("thread");
    requestAnimationFrame(() => {
      prefillRef.current?.(promptText);
    });
  }, []);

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
    threadScroll.scrollToBottom("instant");
    setUpdating(true);
    try {
      await store.instructMatter({ taskId, text, attachments });
      await loadXray(true);
    } finally {
      setUpdating(false);
    }
    window.requestAnimationFrame(() => {
      threadScroll.scrollToBottom("instant");
    });
  };

  const changeDisposition = async (disposition: "closed" | "needs_action" | "waiting", reason?: string) => {
    setMenuOpen(false);
    setUpdating(true);
    try {
      await store.setMatterDisposition(taskId, disposition, reason ? { reason, setAt: Date.now() } : undefined);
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
    onWaitMatter: !cardBusy && canShelveMatter(interactionState) ? preset => changeDisposition("waiting", preset?.reason) : undefined,
  };

  return (
    <section className="m-pushed-page" aria-label={tr("任务详情", "Task Details")}>
      <MobileNavBar
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel}</span>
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
                {store.computerLabel && `${store.computerLabel} · `}
                {sidebarStatus.statusLabel}
                {owner ? ` · ${owner.name}` : ""}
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

      <div className="m-segmented-wrap">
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
        <div className="m-chat-stream-stage">
          <div
            ref={history.setStream}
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
                    pendingDecisions={pendingDecisions}
                    interactionState={interactionState}
                    queued={queued}
                    isRunning={isRunning}
                    summary={summary}
                    sidebarStatusLabel={sidebarStatus?.statusLabel}
                    store={store}
                    target={target}
                    approvalTarget={approvalTarget}
                    historyControl={history.control}
                    onOpenLink={handleOpenMatterLink}
                    onRetryTask={handleRetryTask}
                    onApprovalResolved={(approvalId) => {
                      // The live list may update before the cached detail. Never offer an acknowledged action twice.
                      setResolvedHere((prev) => [...prev, approvalId]);
                      void loadXray(true);
                    }}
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
        <div className="m-scroll">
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
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {owner && (
                  <div className="m-task-owner">
                    <PartnerAvatar agent={owner} size="xs" />
                    <span>{owner.name}</span>
                  </div>
                )}
                {projectName && <span className="m-pill is-muted">{projectName}</span>}
              </div>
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
                            {subAgent?.name ?? tr("协作伙伴", "Collaborator")}
                            {sub.error ? ` · ${sub.error}` : ""}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div style={{ display: "flex", gap: 10 }}>
              {isRunning && (
                <button
                  type="button"
                  className="m-btn m-btn-danger-soft m-btn-block"
                  onClick={() => { void store.stopMatter(taskId); }}
                >
                  {tr("停止当前执行", "Stop Execution")}
                </button>
              )}
              {canMarkMatterComplete(interactionState) && (
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-block"
                  disabled={!store.workstationOnline}
                  onClick={() => { void handleToggleClose(); }}
                >
                  {tr("标记任务完成", "Mark Complete")}
                </button>
              )}
              {interactionState === "closed" && (
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-block"
                  disabled={!store.workstationOnline}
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
        <div className="m-scroll">
          <div className="m-scroll-pad">
            {(xray?.documents?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("事项文档 ({n})", "Documents ({n})", { n: xray!.documents!.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.documents!.map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      className="m-list-cell"
                      onClick={() => { void openDocument(doc); }}
                    >
                      <FileIcon />
                      <div className="m-cell-body">
                        <span className="m-cell-title">{doc.title}</span>
                        <span className="m-cell-sub">
                          {tr("版本 v{rev} · {time}", "Rev {rev} · {time}", {
                            rev: doc.currentRevision ?? 1,
                            time: formatMobileTime(doc.updatedAt),
                          })}
                        </span>
                      </div>
                      <ChevronRightIcon />
                    </button>
                  ))}
                </div>
              </>
            )}

            {(xray?.artifacts?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("产出文件 ({n})", "Artifacts ({n})", { n: xray!.artifacts.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.artifacts.map((art) => (
                    <button
                      key={art.id}
                      ref={target?.kind === "artifact" && target.id === art.id ? artifactTarget : undefined}
                      data-target={target?.kind === "artifact" && target.id === art.id || undefined}
                      type="button"
                      className="m-list-cell"
                      disabled={!store.workstationOnline}
                      onClick={() => { void store.downloadArtifact(art.id, art.name); }}
                    >
                      <FileIcon />
                      <div className="m-cell-body">
                        <span className="m-cell-title">{art.name}</span>
                        <span className="m-cell-sub">
                          {formatMobileBytes(art.size)} · {formatMobileTime(art.createdAt)}
                        </span>
                      </div>
                      <span className="m-pill is-accent">{tr("下载", "Save")}</span>
                    </button>
                  ))}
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

      {(activeAsyncCommands.length > 0 || activeWakeupWatches.length > 0 || queueDock.queuedItems.length > 0) && (
        <div className="m-composer-docks">
          <MobileAsyncCommandDock
            commands={activeAsyncCommands}
            partnerName={owner?.name}
            workstationOnline={store.workstationOnline}
            onFetchStatus={store.fetchAsyncCommandStatus}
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
          />
          <MobileWakeupWatchDock
            watches={activeWakeupWatches}
            partnerName={owner?.name}
            workstationOnline={store.workstationOnline}
            onCheckWatchNow={async (watchId) => {
              try {
                const res = await store.checkWakeupWatchNow(watchId);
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
            onCancelWatch={async (watchId) => {
              try {
                await store.cancelWakeupWatch(watchId);
                await loadXray(true);
              } catch (err) {
                store.showToast(
                  err instanceof Error ? err.message : tr("取消监听失败", "Failed to cancel watch"),
                  "error",
                );
              }
            }}
          />
          <MobileQueueTray
            items={queueDock.queuedItems}
            agentsById={store.agentsById}
            workstationOnline={store.workstationOnline}
            busyTaskId={busyFollowupId}
            onPrioritize={handlePrioritizeFollowup}
            onEditItem={handleEditQueuedFollowup}
            onCancel={handleCancelFollowup}
            onDownloadArtifact={(art) => { void store.downloadArtifact(art.id, art.name); }}
          />
        </div>
      )}

      <MobileComposer
        prefillRef={prefillRef}
        draftSlot={store.draftSlot("task", taskId)}
        placeholder={
          isRunning
            ? tr("继续补充要求或插话指导…", "Send a steer or follow-up…")
            : tr("补充要求、追问或继续推进…", "Reply with follow-up instructions…")
        }
        running={isRunning}
        hintText={!store.workstationOnline
          ? tr("追问等待「{name}」上线，文件与审批暂不可用", "Follow-ups wait for {name}. Files and approvals are unavailable.", { name: store.workstationName })
          : undefined}
        onSend={handleInstruct}
        onStop={isRunning ? () => { void store.stopMatter(taskId); } : undefined}
        onUploadFiles={store.uploadFiles}
      />

      <MobileBottomSheet
        open={menuOpen && store.workstationOnline}
        title={tr("任务操作", "Task Actions")}
        onClose={() => setMenuOpen(false)}
      >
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

        {(canMarkMatterComplete(interactionState) || interactionState === "closed") && (
          <button
            type="button"
            className="m-action-item"
            disabled={!store.workstationOnline}
            onClick={() => { void handleToggleClose(); }}
          >
            <span>
              {interactionState === "closed"
                ? tr("重新打开任务", "Reopen Task")
                : tr("标记任务完成", "Mark Complete")}
            </span>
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
      </MobileBottomSheet>

      <MobileBottomSheet
        open={Boolean(activeDoc)}
        tall
        title={activeDoc ? `${activeDoc.title} · v${activeDoc.currentRevision ?? 1}` : undefined}
        onClose={closeDocument}
      >
        {activeDoc && (activeDoc.contentDeferred
          ? docLoadFailed ? (
            <button type="button" className="m-btn m-btn-secondary" onClick={() => { void openDocument(activeDoc); }}>
              {tr("加载失败，点击重试", "Failed to load. Tap to retry.")}
            </button>
          ) : <p role="status">{tr("正在加载文档…", "Loading document…")}</p>
          : <MobileMarkdown text={activeDoc.content} superseded onOpenLink={handleOpenMatterLink} />)}
      </MobileBottomSheet>
    </section>
  );
}
