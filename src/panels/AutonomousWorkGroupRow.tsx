import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  ApprovalRequest,
  Artifact,
  MatterDocument,
  MatterRunSummary,
  Run,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import {
  buildRunExecutionTrace,
  formatCompactTokens,
  formatRunElapsedDuration,
  summarizeExecutionTrace,
} from "../../packages/agent/execution-trace.ts";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { useI18n } from "../shared/i18n";
import { dedupeTurnArtifacts } from "../shared/matter-artifacts";
import {
  buildAutonomousWorkHeadline,
  formatAutonomousDurationLabel,
  formatAutonomousRoundTime,
  getAutonomousRecentRounds,
  type AutonomousRoundTrigger,
  type MatterAutonomousWorkGroup,
} from "../shared/matter-autonomous-work";
import type { MatterRunTraceSegment } from "../shared/matter-thread-order";
import { resolveTurnProvider } from "../shared/turn-details-presentation";
import { AgentArtifactCard, type AgentArtifactFile } from "./AgentArtifactPreview";
import type { ToolImageTarget } from "./agent-image";
import { AgentMarkdown } from "./AgentMarkdown";
import type { PartnerCompanionScene } from "./mofli-partner";
import type { CliLogEntry } from "./PaperclipViews";
import { PartnerAvatar } from "./PartnerAvatar";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { RuntimeRecoveryCard } from "./RuntimeRecoveryCard";
import { TurnDetailsButton } from "./TurnDetailsButton";

export interface AutonomousWorkGroupRowProps {
  group: MatterAutonomousWorkGroup;
  matterId: string;
  agent?: AgentProfile;
  owner?: AgentProfile;
  ownerProvider?: RuntimeProviderRecord | null;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  runtimeProviders: readonly RuntimeProviderRecord[];
  interactionState: string;
  hasSubsequentConversation: boolean;
  hasParallelActiveTurns: boolean;
  stoppingTaskId: string | null;
  highlightedTurnTaskId: string | null;
  copiedId: string | null;
  logsByRun: Record<string, CliLogEntry[]>;
  entryApprovalsById: ReadonlyMap<string, ApprovalRequest[]>;
  entryDocsById: ReadonlyMap<string, MatterDocument[]>;
  matterDocs: readonly MatterDocument[];
  artifactsById: ReadonlyMap<string, Artifact>;
  turnInputAttachmentsByTaskId: ReadonlyMap<string, Artifact[]>;
  buildRunForRound: (summary: MatterRunSummary, segment?: MatterRunTraceSegment) => Run;
  formatThreadTime: (at: number) => string;
  isSidebarArtifactActive: (artifactId: string) => boolean;
  renderInlineMatterDocs: (docs?: readonly MatterDocument[]) => ReactNode;
  onCopyText: (id: string, text: string) => void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onRetryWithRuntime?: (rootTaskId: string, providerId: string) => void;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onPreviewArtifact: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage: (target: ToolImageTarget) => void;
}

function AutonomousWakeRow({
  trigger,
  formatThreadTime,
}: {
  trigger: AutonomousRoundTrigger;
  formatThreadTime: (at: number) => string;
}) {
  const { tr } = useI18n();
  const [detailOpen, setDetailOpen] = useState(false);
  const detail = trigger.detail?.trim() ?? "";
  const canExpand = Boolean(detail);
  const isWarn = trigger.tone === "warn" || trigger.tone === "error";

  const content = (
    <>
      <span className="pp-autowork-wake-icon" data-tone={trigger.tone} aria-hidden="true">
        {isWarn ? (
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 2.4 14 13H2L8 2.4Z" />
            <path d="M8 6.4v3.1" />
            <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="8" cy="8" r="5.6" />
            <path d="M8 4.8v3.4l2.2 1.4" />
          </svg>
        )}
      </span>
      <span className="pp-autowork-wake-label" title={trigger.fullLabel}>{trigger.fullLabel}</span>
      <time className="pp-autowork-wake-time">{formatThreadTime(trigger.at)}</time>
      {canExpand && (
        <span className="pp-trace-chev" data-open={detailOpen || undefined} aria-hidden="true">›</span>
      )}
    </>
  );

  return (
    <div className="pp-autowork-wake-wrap" data-tone={trigger.tone}>
      {canExpand ? (
        <button
          type="button"
          className="pp-autowork-wake-row pp-autowork-wake-btn"
          aria-expanded={detailOpen}
          onClick={() => setDetailOpen((open) => !open)}
        >
          {content}
        </button>
      ) : (
        <div className="pp-autowork-wake-row">{content}</div>
      )}
      {detailOpen && detail && (
        <div className="pp-autowork-wake-detail" role="region" aria-label={tr("唤醒详情", "Wake details")}>
          {detail}
        </div>
      )}
    </div>
  );
}

export const AutonomousWorkGroupRow = memo(function AutonomousWorkGroupRow({
  group,
  matterId,
  agent,
  owner,
  ownerProvider,
  providersById,
  runtimeProviders,
  interactionState,
  hasSubsequentConversation,
  hasParallelActiveTurns,
  stoppingTaskId,
  highlightedTurnTaskId,
  copiedId,
  logsByRun,
  entryApprovalsById,
  entryDocsById,
  matterDocs,
  artifactsById,
  turnInputAttachmentsByTaskId,
  buildRunForRound,
  formatThreadTime,
  isSidebarArtifactActive,
  renderInlineMatterDocs,
  onCopyText,
  onStopTask,
  onRetryTask,
  onRetryWithRuntime,
  onLoadLogs,
  onOpenLink,
  onPreviewArtifact,
  onPreviewToolImage,
}: AutonomousWorkGroupRowProps) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isRunningPhase = group.phase === "running";
  const isWaitingPhase = group.phase === "waiting";
  const isInProgress = isRunningPhase || isWaitingPhase;
  const isDelivered = group.phase === "delivered";
  const isIncomplete = group.phase === "incomplete";

  useEffect(() => {
    if (!isRunningPhase) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isRunningPhase]);

  const tail = group.rounds[group.rounds.length - 1]!;
  const tailRun = tail.runSummary ? buildRunForRound(tail.runSummary, tail.entry.runSegment) : undefined;
  const tailLogs = tail.runSummary ? logsByRun[tail.runSummary.runId] : undefined;
  const tailApprovals = entryApprovalsById.get(tail.entry.id);

  // Live trace summary for an actively executing tail round (used in header + recent row).
  const tailLiveStepText = useMemo(() => {
    if (!isRunningPhase) return undefined;
    if (tail.status === "queued") {
      return tr("排队等待开始续跑…", "Queued to resume…");
    }
    if (!tailRun) {
      return tr("正在推进…", "Working…");
    }
    const trace = buildRunExecutionTrace(tailRun, tailLogs, tail.body || undefined, {
      disableLogStepFallback: Boolean(tail.entry.hasPriorSegments),
      approvals: tailApprovals,
      translate: tr,
    });
    const effectiveRun = tailRun.phase === "answer" ? { ...tailRun, phase: "thinking" as const } : tailRun;
    return summarizeExecutionTrace(effectiveRun, trace, nowMs, { includeDuration: false, translate: tr });
  }, [isRunningPhase, tail.status, tail.body, tail.entry.hasPriorSegments, tailRun, tailLogs, tailApprovals, nowMs, tr]);

  const liveTotalDurationMs = useMemo(() => {
    if (!isRunningPhase || !tail.runSummary || tail.runSummary.status !== "running") {
      return group.totalDurationMs;
    }
    const priorDuration = group.rounds
      .slice(0, -1)
      .reduce((sum, round) => sum + round.durationMs, 0);
    return priorDuration + Math.max(0, nowMs - tail.runSummary.startedAt);
  }, [isRunningPhase, tail.runSummary, group.totalDurationMs, group.rounds, nowMs]);

  const headline = useMemo(
    () => buildAutonomousWorkHeadline(group, {
      liveStepText: tailLiveStepText,
      totalDurationMsOverride: liveTotalDurationMs,
    }),
    [group, tailLiveStepText, liveTotalDurationMs],
  );

  // Hoist docs & artifacts produced by any round in the chain so deliverables never disappear.
  const chainDocs = useMemo(() => {
    const seen = new Set<string>();
    const docs: MatterDocument[] = [];
    for (let i = group.rounds.length - 1; i >= 0; i -= 1) {
      const roundDocs = entryDocsById.get(group.rounds[i]!.entry.id);
      if (!roundDocs?.length) continue;
      for (const doc of roundDocs) {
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
      // Never render a completely blank delivered bubble if the tail round returned empty text.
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

  const recentProgress = useMemo(() => getAutonomousRecentRounds(group, 2), [group]);

  const displayAgent = agent ?? owner;
  const agentName = displayAgent?.name ?? group.agentId;
  const isInterveningAgent = Boolean(displayAgent && owner && displayAgent.id !== owner.id);
  const isTailInterrupted = tail.status === "interrupted";
  const isTailStopped = tail.status === "stopped";
  const isTailFailed = tail.status === "failed";

  const scene: PartnerCompanionScene = isRunningPhase
    ? (group.tailStreamingFinal ? "responding" : "tooling")
    : isWaitingPhase
      ? "thinking"
      : isTailFailed
        ? "failed"
        : isTailInterrupted || isTailStopped
          ? "interrupted"
          : "idle";

  const incompletePill = isIncomplete && tail.body
    ? (isTailInterrupted
        ? { label: tr("中断前进展", "Before interruption"), tone: "warn" as const }
        : isTailStopped
          ? { label: tr("停止前输出", "Before stop"), tone: "muted" as const }
          : { label: tr("失败前输出", "Before failure"), tone: "error" as const })
    : null;

  const showRecentCompactRail = !expanded && (isWaitingPhase || (isRunningPhase && !group.tailStreamingFinal));
  const showMainBody = isDelivered || isIncomplete || (isRunningPhase && group.tailStreamingFinal);
  const showRecoveryCard = isIncomplete
    && (isTailFailed || isTailInterrupted)
    && Boolean(tail.taskId)
    && !hasSubsequentConversation
    && interactionState === "needs_review";
  const availableRetryProviders = runtimeProviders.filter((p) => p.available);

  const footerDurationLabel = formatAutonomousDurationLabel(liveTotalDurationMs)
    ?? (tailRun ? formatRunElapsedDuration(tailRun, tr) : undefined);
  const copyKey = `autowork:${group.id}`;
  const isHighlighted = Boolean(highlightedTurnTaskId && group.taskIds.includes(highlightedTurnTaskId));

  return (
    <article
      data-turn-task-id={tail.taskId}
      data-turn-kind={isInterveningAgent ? "peer" : "owner"}
      data-autonomous-phase={group.phase}
      data-ledger-highlighted={isHighlighted || undefined}
      className="pp-assistant-msg pp-autowork-msg"
      aria-label={tr("{name}自主推进回复", "{name} autonomous work reply", { name: agentName })}
    >
      <div
        className="pp-trace pp-trace-with-header pp-autowork-header-wrap"
        data-open={expanded || undefined}
        data-running={isInProgress || undefined}
      >
        <div className="pp-assistant-header">
          <PartnerAvatar
            agent={displayAgent}
            size="md"
            animated={isInProgress}
            scene={scene}
            fallbackLabel="PM"
          />
          <strong className="pp-assistant-name">{agentName}</strong>
          {incompletePill && (
            <span className="pp-handoff-kind-pill" data-tone={incompletePill.tone}>
              {incompletePill.label}
            </span>
          )}
          <button
            type="button"
            className="pp-trace-trigger pp-autowork-trigger"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            title={expanded
              ? tr("收起推进过程", "Collapse progress timeline")
              : tr("展开完整推进过程与执行记录", "Expand full progress timeline and traces")}
          >
            {isInProgress && <span className="pp-trace-dot" aria-hidden="true" />}
            <span className="pp-trace-summary">{headline.primary}</span>
            {headline.secondary && (
              <span className="pp-trace-summary pp-autowork-secondary">· {headline.secondary}</span>
            )}
            <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
          </button>
        </div>

        {/* Compact 1-2 recent steps timeline while agent is actively working / waiting */}
        {showRecentCompactRail && (
          <div
            className="pp-autowork-recent"
            role="status"
            aria-live="polite"
            aria-label={tr("最近进展", "Recent progress")}
          >
            <ol className="pp-autowork-recent-list">
              {recentProgress.visibleRounds.map((round) => {
                const isTailRound = round === tail;
                const isLiveRow = isTailRound && isInProgress;
                const isWarnRow = round.status === "failed"
                  || round.outcomeTrigger?.tone === "warn"
                  || round.outcomeTrigger?.tone === "error";
                const timeLabel = formatAutonomousRoundTime(round, { nowMs });
                const metaTag = isTailRound && isWaitingPhase
                  ? (group.activeCommands.length > 0
                      ? tr("后台运行中", "Running in bg")
                      : tr("监听等待中", "Watching"))
                  : isTailRound && isRunningPhase
                    ? (round.status === "queued" ? tr("排队中", "Queued") : tr("执行中", "Running"))
                    : round.outcomeTrigger?.shortLabel
                      ?? formatAutonomousDurationLabel(round.durationMs);
                const metaTone = isTailRound && isInProgress
                  ? "accent"
                  : round.outcomeTrigger?.tone ?? "muted";
                const summaryLine = isTailRound && isRunningPhase && !round.previewText
                  ? (tailLiveStepText || tr("正在推进…", "Working…"))
                  : (round.previewText
                      || (isTailRound && isWaitingPhase && group.activeCommands[0]?.label
                        ? tr("正在后台执行：{label}", "Running in background: {label}", { label: group.activeCommands[0].label })
                        : round.wokenBy?.fullLabel || tr("正在推进…", "Working…")));

                return (
                  <li key={round.entry.id} className="pp-autowork-recent-li">
                    <button
                      type="button"
                      className="pp-autowork-recent-row"
                      data-live={isLiveRow || undefined}
                      onClick={() => setExpanded(true)}
                    >
                      <span
                        className="pp-autowork-recent-glyph"
                        data-state={isLiveRow ? "live" : isWarnRow ? "warn" : "done"}
                        aria-hidden="true"
                      >
                        {isLiveRow ? (
                          <span className="pp-trace-dot" />
                        ) : isWarnRow ? (
                          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="8" cy="8" r="5.8" />
                            <path d="M8 5.1v3.2" />
                            <circle cx="8" cy="11.1" r="0.6" fill="currentColor" stroke="none" />
                          </svg>
                        ) : (
                          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3.5 8.4 6.6 11.4 12.6 4.8" />
                          </svg>
                        )}
                      </span>
                      <span className="pp-autowork-recent-content">
                        <span className="pp-autowork-recent-top">
                          {timeLabel && <time className="pp-autowork-round-label">{timeLabel}</time>}
                          {metaTag && (
                            <span
                              className="pp-autowork-round-meta"
                              data-tone={metaTone}
                              title={round.outcomeTrigger?.fullLabel}
                            >
                              {metaTag}
                            </span>
                          )}
                        </span>
                        <span className="pp-autowork-recent-text">{summaryLine}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {/* Expanded full vertical timeline drawer (all steps + lazy per-step execution traces) */}
        {expanded && (
          <div
            className="pp-autowork-drawer"
            role="region"
            aria-label={tr("自主推进时间轴", "Autonomous work timeline")}
            tabIndex={0}
          >
            {group.rounds.flatMap((round) => {
              const isTailRound = round === tail;
              const isLiveStep = isTailRound && isInProgress;
              const isWarnStep = round.status === "failed"
                || round.outcomeTrigger?.tone === "warn"
                || round.outcomeTrigger?.tone === "error";
              const roundRun = round.runSummary
                ? buildRunForRound(round.runSummary, round.entry.runSegment)
                : undefined;
              const roundLogs = round.runSummary ? logsByRun[round.runSummary.runId] : undefined;
              const roundApprovals = entryApprovalsById.get(round.entry.id);
              const roundTime = formatAutonomousRoundTime(round, { nowMs });
              const roundDur = formatAutonomousDurationLabel(round.durationMs);
              const roundTok = round.tokens > 0 ? `${formatCompactTokens(round.tokens)} tok` : undefined;
              const suppressDuplicateBody = isTailRound && (isDelivered || (isRunningPhase && group.tailStreamingFinal));

              const nodes: ReactNode[] = [];
              if (round.wokenBy) {
                nodes.push(
                  <div key={`${round.entry.id}:wake`} className="pp-autowork-tl-node pp-autowork-tl-event">
                    <span className="pp-autowork-tl-event-dot" data-tone={round.wokenBy.tone} aria-hidden="true" />
                    <AutonomousWakeRow trigger={round.wokenBy} formatThreadTime={formatThreadTime} />
                  </div>,
                );
              }
              round.continuityNotices.forEach((notice, idx) => {
                nodes.push(
                  <div key={`${round.entry.id}:cont:${idx}`} className="pp-autowork-tl-node pp-autowork-tl-event">
                    <span className="pp-autowork-tl-event-dot" data-tone={notice.tone} aria-hidden="true" />
                    <div className="pp-autowork-wake-row" data-tone={notice.tone}>
                      <span className="pp-autowork-wake-label">{notice.label}</span>
                      <time className="pp-autowork-wake-time">{formatThreadTime(notice.displayAt)}</time>
                    </div>
                  </div>,
                );
              });

              nodes.push(
                <div key={round.entry.id} className="pp-autowork-tl-node pp-autowork-drawer-step">
                  <span
                    className="pp-autowork-drawer-glyph"
                    data-state={isLiveStep ? "live" : isWarnStep ? "warn" : "done"}
                    aria-hidden="true"
                  >
                    {isLiveStep ? (
                      <span className="pp-trace-dot" />
                    ) : isWarnStep ? (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="8" cy="8" r="5.8" />
                        <path d="M8 5.1v3.2" />
                        <circle cx="8" cy="11.1" r="0.6" fill="currentColor" stroke="none" />
                      </svg>
                    ) : (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3.5 8.4 6.6 11.4 12.6 4.8" />
                      </svg>
                    )}
                  </span>
                  <div className="pp-autowork-drawer-body">
                    <div className="pp-autowork-round-card" data-final={(isTailRound && isDelivered) || undefined}>
                      <div className="pp-autowork-round-head">
                        {roundTime && <time className="pp-autowork-round-title">{roundTime}</time>}
                        {isTailRound && isDelivered && (
                          <span className="pp-autowork-round-badge" data-tone="ready">
                            {tr("最终交付", "Final delivery")}
                          </span>
                        )}
                        {isTailRound && isWaitingPhase && (
                          <span className="pp-autowork-round-badge" data-tone="accent">
                            {tr("等待续跑", "Awaiting wake")}
                          </span>
                        )}
                        {isTailRound && isRunningPhase && (
                          <span className="pp-autowork-round-badge" data-tone="accent">
                            {tr("执行中", "Running")}
                          </span>
                        )}
                        {round.status === "failed" && (
                          <span className="pp-autowork-round-badge" data-tone="error">
                            {tr("受阻", "Failed")}
                          </span>
                        )}
                        {(roundDur || roundTok) && (
                          <span className="pp-autowork-round-stats">
                            {roundDur && <span>{roundDur}</span>}
                            {roundDur && roundTok && <span>·</span>}
                            {roundTok && <span>{roundTok}</span>}
                          </span>
                        )}
                      </div>

                      {roundRun && (
                        <div className="pp-autowork-round-trace">
                          <RunExecutionTrace
                            run={roundRun}
                            matterTaskId={matterId}
                            cliLogs={roundLogs}
                            approvals={roundApprovals}
                            finalReplyText={round.body || undefined}
                            hasVisibleReply={Boolean(round.body)}
                            disableLogStepFallback={Boolean(round.entry.hasPriorSegments)}
                            onLoadLogs={onLoadLogs}
                            onOpenLink={onOpenLink}
                            onPreviewArtifact={onPreviewArtifact}
                            onPreviewToolImage={onPreviewToolImage}
                          />
                        </div>
                      )}

                      {round.body && !suppressDuplicateBody && (
                        <div className="pp-autowork-round-body">
                          <AgentMarkdown
                            text={round.body}
                            incomplete={round.status === "running"}
                            superseded={!isTailRound || hasSubsequentConversation}
                            onOpenLink={onOpenLink}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </div>,
              );
              return nodes;
            })}
          </div>
        )}
      </div>

      {/* Main deliverable body (shown on final delivery, live streaming final reply, or incomplete error) */}
      {showMainBody && (
        <>
          {deliverableBody ? (
            <div className="pp-assistant-body">
              <AgentMarkdown
                text={deliverableBody}
                incomplete={isRunningPhase}
                superseded={hasSubsequentConversation}
                turnAttachments={turnInputAttachmentsByTaskId.get(tail.taskId)}
                onOpenLink={onOpenLink}
              />
              {isIncomplete && !showRecoveryCard && (
                <p className="pp-assistant-terminal-note" role="status">
                  {tail.error?.trim() || (
                    isTailInterrupted
                      ? tr("因应用关闭或重启而中断，以上为中断前的进展。", "Interrupted by an app close or restart. Above is the progress before the interruption.")
                      : isTailStopped
                        ? tr("已停止。", "Stopped.")
                        : tr("未能完成，以上为失败前的输出。", "Could not be completed. Above is the output before it failed.")
                  )}
                </p>
              )}
            </div>
          ) : isIncomplete && !showRecoveryCard ? (
            <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
              {tail.error?.trim() || (
                isTailStopped
                  ? tr("已停止", "Stopped")
                  : isTailFailed
                    ? tr("未能顺利完成", "Could not complete")
                    : tr("运行已中断", "Run interrupted")
              )}
            </div>
          ) : null}

          {showRecoveryCard && tail.taskId && (
            <RuntimeRecoveryCard
              status={isTailFailed ? "failed" : "interrupted"}
              error={tail.error}
              onContinue={() => onRetryTask(tail.taskId)}
              availableProviders={availableRetryProviders}
              currentProviderId={ownerProvider?.id}
              onRetryWithProvider={onRetryWithRuntime
                ? (providerId) => onRetryWithRuntime(matterId, providerId)
                : undefined}
            />
          )}
        </>
      )}

      {/* Deliverables (artifacts & inline matter docs) hoisted across all rounds */}
      {chainArtifacts.length > 0 && (
        <div className="agent-artifacts">
          {chainArtifacts.map((art) => (
            <AgentArtifactCard
              key={art.id}
              artifact={art}
              active={isSidebarArtifactActive(art.id)}
              onOpenPreview={onPreviewArtifact}
            />
          ))}
        </div>
      )}
      {renderInlineMatterDocs(chainDocs)}

      {/* Footer: shown for final delivery, incomplete terminal state, or parallel stop control */}
      {(!isInProgress || (isRunningPhase && hasParallelActiveTurns && Boolean(tail.taskId))) && (
        <div className="pp-assistant-foot">
          <div className="pp-assistant-actions">
            {!isInProgress && deliverableBody && (
              <Tooltip
                content={copiedId === copyKey ? tr("已复制", "Copied") : tr("复制正文", "Copy text")}
                placement="up"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-msg-action-btn pp-msg-icon-btn"
                    data-copied={copiedId === copyKey || undefined}
                    aria-label={copiedId === copyKey ? tr("已复制", "Copied") : tr("复制正文", "Copy text")}
                    onClick={() => onCopyText(copyKey, stripProactiveHints(deliverableBody))}
                  >
                    <CopyActionIcon copied={copiedId === copyKey} />
                  </button>
                )}
              />
            )}
            {!isInProgress && tail.runSummary && tail.runSummary.status !== "running" && (
              <TurnDetailsButton
                matterRun={tail.runSummary}
                provider={resolveTurnProvider(tail.runSummary.runtimeProviderId, providersById, displayAgent, ownerProvider ?? undefined)}
                agent={displayAgent}
              />
            )}
            {isRunningPhase && hasParallelActiveTurns && tail.taskId && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                disabled={stoppingTaskId === tail.taskId}
                onClick={() => onStopTask(tail.taskId)}
              >
                {stoppingTaskId === tail.taskId ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
              </button>
            )}
            {!isInProgress && isTailStopped && tail.taskId && !hasSubsequentConversation && interactionState === "needs_review" && (
              <button
                type="button"
                className="pp-xray-mini-btn"
                onClick={() => onRetryTask(tail.taskId)}
              >
                {tr("重试", "Retry")}
              </button>
            )}
          </div>
          {!isInProgress && (
            <div className="pp-msg-meta">
              <time className="pp-msg-rel-time">{formatThreadTime(tail.at)}</time>
              {footerDurationLabel && (
                <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: footerDurationLabel })}</span>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
});
