import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type {
  ActiveAsyncSubagentSummary,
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
  formatElapsedDuration,
  formatRunElapsedDuration,
  summarizeExecutionTrace,
} from "../../packages/agent/execution-trace.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { useI18n } from "../shared/i18n";
import { dedupeTurnArtifacts } from "../shared/matter-artifacts";
import {
  buildAutonomousWorkHeadline,
  formatAutonomousDurationLabel,
  formatAutonomousRoundTime,
  type AutonomousRoundPlacement,
  type AutonomousRoundTrigger,
  type AutonomousSubagentNodeMeta,
} from "../shared/matter-autonomous-work";
import type { MatterRunTraceSegment } from "../shared/matter-thread-order";
import { mergeWikiUpdateReceipts, type WikiUpdateReceipt } from "../shared/matter-thread-receipts";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import { resolveTurnProvider } from "../shared/turn-details-presentation";
import { AgentArtifactList, type AgentArtifactFile } from "./AgentArtifactPreview";
import type { ToolImageTarget } from "./agent-image";
import { AgentMarkdown } from "./AgentMarkdown";
import { InlineTurnWikiReceipts } from "./MatterThreadReceiptRow";
import type { PartnerCompanionScene } from "./mofli-partner";
import type { CliLogEntry } from "./PaperclipViews";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { RuntimeRecoveryCard } from "./RuntimeRecoveryCard";
import {
  excludeLinkedPlanDocument,
  ThreadExecutionProgress,
} from "./ThreadExecutionProgress";
import { TurnDetailsButton } from "./TurnDetailsButton";
import { TurnAvatarWithEngine } from "./TurnRuntimeBadge";

function formatStepEngineLabel(
  provider?: RuntimeProviderRecord,
  modelId?: string,
): string {
  const engineName = provider
    ? (findRuntimeCatalogEntry(provider)?.shortName ?? provider.name)
    : "";
  const compactModel = modelId ? formatCompactModelLabel(modelId) : "";
  if (compactModel && engineName && !compactModel.toLowerCase().includes(engineName.toLowerCase())) {
    return `${engineName} · ${compactModel}`;
  }
  return compactModel || engineName;
}

export interface AutonomousWorkStepRowProps {
  placement: AutonomousRoundPlacement;
  collapsed: boolean;
  hasNext: boolean;
  onToggleCollapse: (tailTaskId: string) => void;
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
  entryWikiReceiptsById?: ReadonlyMap<string, WikiUpdateReceipt[]>;
  wikiLatestSeqByPath?: ReadonlyMap<string, number>;
  wikiMatterSeqsByPath?: ReadonlyMap<string, readonly number[]>;
  wikiCompact?: boolean;
  wikiActionsDisabled?: boolean;
  matterDocs: readonly MatterDocument[];
  artifactsById: ReadonlyMap<string, Artifact>;
  turnInputAttachmentsByTaskId: ReadonlyMap<string, Artifact[]>;
  plannedSubtasks?: ReactNode;
  revealPlannedSubtasks?: boolean;
  buildRunForRound: (summary: MatterRunSummary, segment?: MatterRunTraceSegment) => Run;
  formatThreadTime: (at: number) => string;
  isSidebarArtifactActive: (artifactId: string) => boolean;
  renderInlineMatterDocs: (docs?: readonly MatterDocument[]) => ReactNode;
  onOpenDocument?: (doc: MatterDocument) => void;
  onCopyText: (id: string, text: string) => void;
  onStopTask: (taskId: string) => void;
  onCancelAsyncSubagent?: (jobId: string) => Promise<void> | void;
  onRetryTask: (taskId: string) => void;
  onRetryWithRuntime?: (rootTaskId: string, providerId: string) => void;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onWikiChanged?: () => void;
  onPreviewArtifact: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage: (target: ToolImageTarget) => void;
}

function AutonomousSubagentTimelineNode({
  subagent,
  fallbackDetail,
  hasNext,
  nextInline,
  nowMs,
  copiedId,
  onCopyText,
}: {
  subagent: AutonomousSubagentNodeMeta;
  fallbackDetail?: string;
  hasNext: boolean;
  nextInline?: boolean;
  nowMs: number;
  copiedId: string | null;
  onCopyText: (id: string, text: string) => void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showOutput, setShowOutput] = useState(false);

  const isWarn = subagent.status === "failed" || subagent.status === "timed_out";
  const providerStub = useMemo<RuntimeProviderRecord>(() => ({
    id: subagent.providerId,
    name: subagent.providerName,
    preset: (subagent.providerPreset as RuntimeProviderRecord["preset"]) ?? undefined,
    kind: "cli_process",
    command: "",
    available: true,
  } as RuntimeProviderRecord), [subagent.providerId, subagent.providerName, subagent.providerPreset]);

  const timeRange = useMemo(() => {
    const startTs = subagent.startedAt ?? subagent.finishedAt;
    const endTs = subagent.finishedAt ?? subagent.startedAt;
    if (!startTs && !endTs) return "";
    return formatAutonomousRoundTime(
      {
        startedAt: startTs ?? endTs!,
        at: endTs ?? startTs!,
        status: isWarn ? "failed" : "completed",
      },
      { nowMs },
    );
  }, [subagent.startedAt, subagent.finishedAt, isWarn, nowMs]);

  const durationLabel = subagent.durationMs >= 500
    ? formatElapsedDuration(Math.max(1, Math.round(subagent.durationMs / 1_000)), tr)
    : undefined;
  const steps = subagent.payload?.steps ?? [];
  const finalOutput = subagent.payload?.output?.trim() || fallbackDetail?.trim() || "";
  const errorText = subagent.payload?.error;
  const canExpand = steps.length > 0 || Boolean(finalOutput) || Boolean(errorText);
  const copyKey = `autowork-subagent:${subagent.jobId ?? subagent.title}`;
  const isCopied = copiedId === copyKey;
  const compactModel = subagent.model ? formatCompactModelLabel(subagent.model) : "";

  return (
    <div
      className="pp-autowork-tl-step pp-autowork-tl-subagent-step"
      data-kind="subagent"
      data-status={subagent.status}
      data-has-next={hasNext || undefined}
      data-next-inline={nextInline || undefined}
      data-open={expanded || undefined}
    >
      <span
        className="pp-autowork-tl-glyph"
        data-state={isWarn ? "warn" : "done"}
        aria-hidden="true"
      >
        {isWarn ? (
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

      <div className="pp-autowork-tl-content">
        {canExpand ? (
          <button
            type="button"
            className="pp-autowork-subagent-row"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {timeRange && <time className="pp-autowork-step-time">{timeRange}</time>}
            <span className="pp-autowork-subagent-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={providerStub} size={13} />
            </span>
            <span className="pp-autowork-subagent-title">
              <span className="pp-autowork-subagent-engine">{subagent.providerName}</span>
              <span className="pp-autowork-subagent-sep" aria-hidden="true">·</span>
              <span className="pp-autowork-subagent-name">{subagent.title}</span>
            </span>
            <span className="pp-autowork-subagent-meta">
              {compactModel && (
                <span className="pp-autowork-subagent-tag">{compactModel}</span>
              )}
              {subagent.detached && (
                <span className="pp-autowork-subagent-tag">{tr("自动转后台", "Auto-detached")}</span>
              )}
              {subagent.stepCount > 0 && (
                <span className="pp-autowork-subagent-tag">{tr("{n} 步", "{n} steps", { n: subagent.stepCount })}</span>
              )}
              {subagent.status === "timed_out" && (
                <span className="pp-trace-state" data-tone="failed">{tr("超时", "Timed out")}</span>
              )}
              {subagent.status === "failed" && (
                <span className="pp-trace-state" data-tone="failed">{tr("失败", "Failed")}</span>
              )}
              {durationLabel && <span className="pp-trace-dur">{durationLabel}</span>}
              <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
            </span>
          </button>
        ) : (
          <div className="pp-autowork-subagent-row">
            {timeRange && <time className="pp-autowork-step-time">{timeRange}</time>}
            <span className="pp-autowork-subagent-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={providerStub} size={13} />
            </span>
            <span className="pp-autowork-subagent-title">
              <span className="pp-autowork-subagent-engine">{subagent.providerName}</span>
              <span className="pp-autowork-subagent-sep" aria-hidden="true">·</span>
              <span className="pp-autowork-subagent-name">{subagent.title}</span>
            </span>
            <span className="pp-autowork-subagent-meta">
              {subagent.stepCount > 0 && (
                <span className="pp-autowork-subagent-tag">{tr("{n} 步", "{n} steps", { n: subagent.stepCount })}</span>
              )}
              {durationLabel && <span className="pp-trace-dur">{durationLabel}</span>}
            </span>
          </div>
        )}

        {expanded && canExpand && (
          <div className="pp-trace-item-sub pp-subagent-step-body pp-autowork-subagent-body">
            {steps.length > 0 && (
              <ul className="pp-subagent-step-list" role="list">
                {steps.map((sub) => {
                  const subMs = sub.finishedAt && sub.finishedAt >= sub.startedAt
                    ? sub.finishedAt - sub.startedAt
                    : undefined;
                  const subDur = subMs && subMs >= 1_000
                    ? formatElapsedDuration(Math.max(1, Math.round(subMs / 1_000)), tr)
                    : undefined;
                  return (
                    <li key={sub.id} className="pp-subagent-subitem" data-status={sub.status} data-kind={sub.kind}>
                      <span className="pp-subagent-subitem-mark" aria-hidden="true">
                        {sub.status === "running" ? "●" : sub.status === "failed" ? "×" : "✓"}
                      </span>
                      <span className="pp-subagent-subitem-label">{sub.label}</span>
                      {subDur && <span className="pp-subagent-subitem-dur">{subDur}</span>}
                    </li>
                  );
                })}
              </ul>
            )}

            {errorText && <div className="pp-trace-err-text">{errorText}</div>}

            {finalOutput && (
              <div className="pp-subagent-output-wrap">
                <div className="pp-subagent-output-bar">
                  <button
                    type="button"
                    className="pp-trace-more-btn"
                    onClick={() => setShowOutput((v) => !v)}
                  >
                    {showOutput ? tr("收起完整输出", "Hide full output") : tr("查看完整输出", "View full output")}
                  </button>
                  {showOutput && (
                    <button
                      type="button"
                      className="pp-subagent-copy-btn"
                      data-copied={isCopied || undefined}
                      title={isCopied ? tr("已复制", "Copied") : tr("复制输出", "Copy output")}
                      onClick={() => onCopyText(copyKey, finalOutput)}
                    >
                      <CopyActionIcon copied={isCopied} />
                    </button>
                  )}
                </div>
                {showOutput && <pre className="pp-subagent-output-pre">{finalOutput}</pre>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AutonomousLiveSubagentTimelineNode({
  subagent,
  hasNext,
  nextInline,
  nowMs,
  onCancel,
}: {
  subagent: ActiveAsyncSubagentSummary;
  hasNext: boolean;
  nextInline?: boolean;
  nowMs: number;
  onCancel?: (jobId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const providerStub = useMemo<RuntimeProviderRecord>(() => ({
    id: subagent.providerId,
    name: subagent.providerName,
    preset: (subagent.providerPreset as RuntimeProviderRecord["preset"]) ?? undefined,
    kind: "cli_process",
    command: "",
    available: true,
  } as RuntimeProviderRecord), [subagent.providerId, subagent.providerName, subagent.providerPreset]);

  const startStamp = useMemo(() => formatAutonomousRoundTime(
    { startedAt: subagent.startedAt, at: subagent.startedAt, status: "running" },
    { nowMs },
  ), [subagent.startedAt, nowMs]);
  const elapsedSec = Math.max(0, Math.floor((nowMs - subagent.startedAt) / 1_000));
  const durationLabel = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : undefined;
  const compactModel = subagent.model ? formatCompactModelLabel(subagent.model) : "";
  const liveSteps = subagent.steps ?? [];
  const stepCount = Math.max(subagent.stepCount ?? 0, liveSteps.length);

  const handleStop = async () => {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    try {
      await onCancel(subagent.jobId);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div
      className="pp-autowork-tl-step pp-autowork-tl-subagent-step"
      data-kind="subagent"
      data-live="true"
      data-status="running"
      data-has-next={hasNext || undefined}
      data-next-inline={nextInline || undefined}
      data-open={expanded || undefined}
    >
      <span className="pp-autowork-tl-glyph" data-state="live" aria-hidden="true">
        <span className="pp-trace-dot" />
      </span>
      <div className="pp-autowork-tl-content">
        <div className="pp-autowork-subagent-live-head">
          <button
            type="button"
            className="pp-autowork-subagent-row"
            data-live="true"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {startStamp && <time className="pp-autowork-step-time">{startStamp}</time>}
            <span className="pp-autowork-subagent-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={providerStub} size={13} />
            </span>
            <span className="pp-autowork-subagent-title">
              <span className="pp-autowork-subagent-engine">{subagent.providerName}</span>
              <span className="pp-autowork-subagent-sep" aria-hidden="true">·</span>
              <span className="pp-autowork-subagent-name">{subagent.title}</span>
              {!expanded && subagent.activeLabel && (
                <span className="pp-subagent-step-live-action" title={subagent.activeLabel}>{subagent.activeLabel}</span>
              )}
            </span>
            <span className="pp-autowork-subagent-meta">
              {compactModel && (
                <span className="pp-autowork-subagent-tag">{compactModel}</span>
              )}
              {subagent.readOnly && (
                <span className="pp-autowork-subagent-tag">{tr("只读", "Read-only")}</span>
              )}
              {subagent.detachedFromSync && (
                <span className="pp-autowork-subagent-tag">{tr("已自动转后台", "Auto-detached")}</span>
              )}
              {stepCount > 0 && (
                <span className="pp-autowork-subagent-tag">{tr("{n} 步", "{n} steps", { n: stepCount })}</span>
              )}
              <span className="pp-subagent-step-state" data-tone="running">
                <span className="pp-subagent-step-dot" aria-hidden="true" />
                <span>{durationLabel ?? tr("执行中", "Running")}</span>
              </span>
              <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
            </span>
          </button>
          {onCancel && (
            <button
              type="button"
              className="pp-autowork-subagent-stop-btn"
              disabled={cancelling}
              onClick={() => { void handleStop(); }}
            >
              {cancelling ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
            </button>
          )}
        </div>

        {expanded && (
          <div className="pp-trace-item-sub pp-subagent-step-body pp-autowork-subagent-body">
            {liveSteps.length > 0 ? (
              <ul className="pp-subagent-step-list" role="list">
                {liveSteps.map((sub) => {
                  const subMs = sub.finishedAt && sub.finishedAt >= sub.startedAt
                    ? sub.finishedAt - sub.startedAt
                    : (sub.status === "running" ? Math.max(0, nowMs - sub.startedAt) : undefined);
                  const subDur = subMs !== undefined && subMs >= 1_000
                    ? formatElapsedDuration(Math.max(1, Math.round(subMs / 1_000)), tr)
                    : undefined;
                  return (
                    <li key={sub.id} className="pp-subagent-subitem" data-status={sub.status} data-kind={sub.kind}>
                      <span className="pp-subagent-subitem-mark" aria-hidden="true">
                        {sub.status === "running" ? "●" : sub.status === "failed" ? "×" : "✓"}
                      </span>
                      <span className="pp-subagent-subitem-label">{sub.label}</span>
                      {subDur && <span className="pp-subagent-subitem-dur">{subDur}</span>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="pp-autowork-subagent-live-hint">
                {subagent.activeLabel || tr("正在独立后台节点执行，完成后自动唤醒当前主模型继续推进…", "Running in an independent background node; will auto-resume the main model when done…")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StepOutcomeTriggerChip({
  trigger,
  detailOpen,
  onToggleDetail,
}: {
  trigger: AutonomousRoundTrigger;
  detailOpen: boolean;
  onToggleDetail: () => void;
}) {
  const canExpand = Boolean(trigger.detail?.trim() || trigger.commandPreview?.trim());
  if (!canExpand) {
    return (
      <span className="pp-autowork-step-tag" data-tone={trigger.tone} title={trigger.fullLabel}>
        {trigger.shortLabel}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="pp-autowork-step-tag pp-autowork-step-tag-btn"
      data-tone={trigger.tone}
      data-open={detailOpen || undefined}
      aria-expanded={detailOpen}
      title={trigger.fullLabel}
      onClick={onToggleDetail}
    >
      <span>{trigger.shortLabel}</span>
    </button>
  );
}

/**
 * Renders one step of a multi-round autonomous work chain as its own VirtualRow so
 * VirtualThread maintains exact per-entry scroll anchoring across upward history prepends:
 * - `head` (expanded): single Partner avatar + header toggle + first timeline step
 * - `middle` (expanded): compact timeline step connected vertically to siblings
 * - `tail` (expanded): final timeline step + final deliverable body + hoisted docs/artifacts + footer
 * - `tail` (collapsed): single Partner avatar + collapsed header toggle + final deliverable + footer
 */
export const AutonomousWorkStepRow = memo(function AutonomousWorkStepRow({
  placement,
  collapsed,
  hasNext,
  onToggleCollapse,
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
  entryWikiReceiptsById,
  wikiLatestSeqByPath,
  wikiMatterSeqsByPath,
  wikiCompact,
  wikiActionsDisabled,
  matterDocs,
  artifactsById,
  turnInputAttachmentsByTaskId,
  buildRunForRound,
  plannedSubtasks,
  revealPlannedSubtasks,
  formatThreadTime,
  isSidebarArtifactActive,
  renderInlineMatterDocs,
  onOpenDocument,
  onCopyText,
  onStopTask,
  onCancelAsyncSubagent,
  onRetryTask,
  onRetryWithRuntime,
  onLoadLogs,
  onOpenLink,
  onWikiChanged,
  onPreviewArtifact,
  onPreviewToolImage,
}: AutonomousWorkStepRowProps) {
  const { tr } = useI18n();
  const { group, round, role } = placement;
  const [outcomeDetailOpen, setOutcomeDetailOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isHeadRow = role === "head" || role === "single";
  const isTailRow = role === "tail" || role === "single";
  const showPartnerHeader = (!collapsed && isHeadRow) || (collapsed && isTailRow);
  const showTimelineStep = !collapsed;

  const isRunningPhase = group.phase === "running";
  const isWaitingPhase = group.phase === "waiting";
  const isInProgress = isRunningPhase || isWaitingPhase;
  const isDelivered = group.phase === "delivered";
  const isIncomplete = group.phase === "incomplete";
  const hasLiveTailSubagents = isTailRow && isWaitingPhase && group.activeSubagents.length > 0;

  useEffect(() => {
    if (!((isRunningPhase && showPartnerHeader) || hasLiveTailSubagents)) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isRunningPhase, showPartnerHeader, hasLiveTailSubagents]);

  const tail = group.rounds[group.rounds.length - 1]!;
  const tailRun = tail.runSummary ? buildRunForRound(tail.runSummary, tail.entry.runSegment) : undefined;
  const tailLogs = tail.runSummary ? logsByRun[tail.runSummary.runId] : undefined;
  const tailApprovals = entryApprovalsById.get(tail.entry.id);

  // Live step summary is shown in the header (when collapsed) or live progress rail.
  const activeLiveStepText = useMemo(() => {
    if (!isRunningPhase) return undefined;
    if (tail.status === "queued") {
      return tr("排队等待开始…", "Queued to start…");
    }
    if (!tailRun) {
      return tr("正在推进…", "Working…");
    }
    const trace = buildRunExecutionTrace(tailRun, tailLogs, tail.body || undefined, {
      disableLogStepFallback: Boolean(tail.entry.hasPriorSegments),
      approvals: tailApprovals,
      translate: tr,
    });
    const hasRunning = trace.steps.some((s) => s.status === "running");
    if (!hasRunning && tailRun.traceDigest?.activeLabel) {
      return tailRun.traceDigest.activeLabel;
    }
    const effectiveRun = tailRun.phase === "answer" ? { ...tailRun, phase: "thinking" as const } : tailRun;
    return summarizeExecutionTrace(effectiveRun, trace, nowMs, { includeDuration: false, translate: tr });
  }, [isRunningPhase, tail.status, tail.body, tail.entry.hasPriorSegments, tailRun, tailLogs, tailApprovals, nowMs, tr]);
  const collapsedLiveStepText = collapsed && showPartnerHeader ? activeLiveStepText : undefined;

  const liveTotalDurationMs = useMemo(() => {
    if (!isRunningPhase || !tail.runSummary || tail.runSummary.status !== "running") {
      return group.totalDurationMs;
    }
    const priorDuration = group.rounds
      .slice(0, -1)
      .reduce((sum, item) => sum + item.durationMs, 0);
    return priorDuration + Math.max(0, nowMs - tail.runSummary.startedAt);
  }, [isRunningPhase, tail.runSummary, group.totalDurationMs, group.rounds, nowMs]);

  const headline = useMemo(
    () => (showPartnerHeader
      ? buildAutonomousWorkHeadline(group, {
          liveStepText: collapsedLiveStepText,
          totalDurationMsOverride: liveTotalDurationMs,
        })
      : null),
    [showPartnerHeader, group, collapsedLiveStepText, liveTotalDurationMs],
  );

  // Hoist docs & artifacts produced across all rounds onto the tail row so deliverables never disappear.
  const chainDocs = useMemo(() => {
    if (!isTailRow) return [];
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
  }, [isTailRow, group.rounds, entryDocsById]);

  const roundWikiReceipts = useMemo(
    () => entryWikiReceiptsById?.get(round.entry.id) ?? [],
    [entryWikiReceiptsById, round.entry.id],
  );

  // When collapsed, hoist & merge all explicit wiki updates across the chain onto the tail row
  // so no receipt is ever orphaned outside the collapsed block.
  const collapsedChainWikiReceipts = useMemo(() => {
    if (!isTailRow || !collapsed || !entryWikiReceiptsById) return [];
    const collected: WikiUpdateReceipt[] = [];
    for (const item of group.rounds) {
      const list = entryWikiReceiptsById.get(item.entry.id);
      if (list?.length) collected.push(...list);
    }
    const merged = mergeWikiUpdateReceipts(collected, wikiLatestSeqByPath, wikiMatterSeqsByPath);
    return merged ? [merged] : [];
  }, [isTailRow, collapsed, entryWikiReceiptsById, group.rounds, wikiLatestSeqByPath, wikiMatterSeqsByPath]);

  const deliverableBody = useMemo(() => {
    if (!isTailRow) return "";
    if (tail.body) return tail.body;
    if (isDelivered && chainDocs.length === 0) {
      for (let i = group.rounds.length - 2; i >= 0; i -= 1) {
        if (group.rounds[i]!.body) return group.rounds[i]!.body;
      }
    }
    return "";
  }, [isTailRow, tail.body, isDelivered, chainDocs.length, group.rounds]);

  const chainArtifacts = useMemo(() => {
    if (!isTailRow) return [];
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
  }, [isTailRow, group.rounds, artifactsById, deliverableBody, matterDocs]);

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

  const showMainBody = isTailRow && (isDelivered || isIncomplete || (isRunningPhase && group.tailStreamingFinal));
  const showRecoveryCard = isTailRow
    && isIncomplete
    && (isTailFailed || isTailInterrupted)
    && Boolean(tail.taskId)
    && !hasSubsequentConversation
    && interactionState === "needs_review";
  const availableRetryProviders = runtimeProviders.filter((p) => p.available);

  const footerDurationLabel = isTailRow
    ? (formatAutonomousDurationLabel(liveTotalDurationMs) ?? (tailRun ? formatRunElapsedDuration(tailRun, tr) : undefined))
    : undefined;
  const copyKey = `autowork:${group.tailTaskId}`;
  const isHighlighted = Boolean(
    highlightedTurnTaskId
    && (highlightedTurnTaskId === round.taskId || (collapsed && group.taskIds.includes(highlightedTurnTaskId))),
  );

  // Per-step timeline rendering data
  const outcomeTrigger = round.outcomeTrigger;
  const independentSubagentNode = outcomeTrigger?.kind === "async_subagent_completed"
    ? outcomeTrigger.subagent
    : undefined;
  const isLiveStep = isTailRow && isInProgress && !(hasLiveTailSubagents && showTimelineStep);
  const isWarnStep = round.status === "failed"
    || (!independentSubagentNode && (outcomeTrigger?.tone === "warn" || outcomeTrigger?.tone === "error"));
  const roundRun = showTimelineStep && round.runSummary
    ? buildRunForRound(round.runSummary, round.entry.runSegment)
    : undefined;
  const roundLogs = showTimelineStep && round.runSummary ? logsByRun[round.runSummary.runId] : undefined;
  const roundApprovals = showTimelineStep ? entryApprovalsById.get(round.entry.id) : undefined;
  const roundTime = showTimelineStep ? formatAutonomousRoundTime(round, { nowMs }) : "";
  const stepProvider = group.hasEngineSwitch
    ? resolveTurnProvider(
        round.runtimeProviderId ?? round.runSummary?.runtimeProviderId ?? round.relay?.toProviderId,
        providersById,
        displayAgent,
        ownerProvider ?? undefined,
      )
    : undefined;
  const stepModelId = round.runtimeModel ?? round.runSummary?.runtimeModel ?? round.relay?.toModel;
  const stepEngineLabel = group.hasEngineSwitch ? formatStepEngineLabel(stepProvider, stepModelId) : "";
  const tailProvider = resolveTurnProvider(
    tail.runtimeProviderId ?? tail.runSummary?.runtimeProviderId ?? tail.relay?.toProviderId,
    providersById,
    displayAgent,
    ownerProvider ?? undefined,
  );
  const waitingTag = isTailRow && isWaitingPhase && !(hasLiveTailSubagents && showTimelineStep)
    ? (group.activeSubagents.length === 1
        ? tr("子代理运行中 · {engine}", "Sub-agent · {engine}", { engine: group.activeSubagents[0]!.providerName })
        : group.activeSubagents.length > 1
          ? tr("子代理运行中 ({n})", "Sub-agents ({n})", { n: group.activeSubagents.length })
          : group.activeCommands.length === 1
            ? tr("后台运行中 · {label}", "Running · {label}", { label: group.activeCommands[0]!.label })
            : group.activeCommands.length > 1
              ? tr("后台运行中 ({n})", "Running ({n})", { n: group.activeCommands.length })
              : group.activeWatches.length === 1
                ? tr("监听中 · {label}", "Watching · {label}", { label: group.activeWatches[0]!.label })
                : tr("监听等待中", "Watching"))
    : undefined;
  const suppressStepBody = isTailRow && showMainBody;
  const stepHasNextOnRail = hasNext || Boolean(independentSubagentNode) || hasLiveTailSubagents;

  const stepHeaderLeading = (
    <>
      {roundTime && <time className="pp-autowork-step-time">{roundTime}</time>}
      {group.hasEngineSwitch && stepEngineLabel && (
        <span className="pp-autowork-engine-pill" title={stepEngineLabel}>
          {stepProvider && <RuntimeEngineIcon provider={stepProvider} size={11} />}
          <span>{stepEngineLabel}</span>
        </span>
      )}
      {outcomeTrigger && !independentSubagentNode && (
        <StepOutcomeTriggerChip
          trigger={outcomeTrigger}
          detailOpen={outcomeDetailOpen}
          onToggleDetail={() => setOutcomeDetailOpen((open) => !open)}
        />
      )}
      {waitingTag && (
        <span className="pp-autowork-step-tag" data-tone="accent">
          {waitingTag}
        </span>
      )}
      {round.status === "failed" && !outcomeTrigger && (
        <span className="pp-autowork-step-tag" data-tone="error">
          {tr("受阻", "Failed")}
        </span>
      )}
    </>
  );

  return (
    <article
      data-turn-task-id={round.taskId}
      data-turn-kind={isInterveningAgent ? "peer" : "owner"}
      data-autonomous-phase={group.phase}
      data-autonomous-role={collapsed ? "collapsed" : role}
      data-ledger-highlighted={isHighlighted || undefined}
      className="pp-assistant-msg pp-autowork-msg"
      aria-label={showPartnerHeader
        ? tr("{name}自主推进回复", "{name} autonomous work reply", { name: agentName })
        : tr("{name}推进节点", "{name} progress step", { name: agentName })}
    >
      {showPartnerHeader && headline && (
        <div
          className="pp-assistant-header pp-autowork-partner-header"
          data-open={!collapsed || undefined}
          data-running={isInProgress || undefined}
        >
          <TurnAvatarWithEngine
            agent={displayAgent}
            size="md"
            animated={isInProgress}
            scene={scene}
            fallbackLabel="PM"
            matterRun={tail.runSummary}
            status={isRunningPhase ? "running" : isTailFailed ? "failed" : isTailStopped ? "stopped" : isTailInterrupted ? "interrupted" : "completed"}
            startedAt={tail.runSummary?.startedAt ?? tail.startedAt}
            provider={tailProvider}
            modelId={tail.runtimeModel ?? tail.runSummary?.runtimeModel}
            reasoningEffort={tail.runSummary?.reasoningEffort}
            providers={runtimeProviders}
          />
          {isInterveningAgent && <strong className="pp-assistant-name">{agentName}</strong>}
          {incompletePill && (
            <span className="pp-handoff-kind-pill" data-tone={incompletePill.tone}>
              {incompletePill.label}
            </span>
          )}
          <button
            type="button"
            className="pp-trace-trigger pp-autowork-trigger"
            aria-expanded={!collapsed}
            onClick={() => onToggleCollapse(group.tailTaskId)}
            title={!collapsed
              ? tr("收起推进时间轴", "Collapse progress timeline")
              : tr("展开推进时间轴", "Expand progress timeline")}
          >
            {isInProgress && <span className="pp-trace-dot" aria-hidden="true" />}
            <span className="pp-trace-summary">{headline.primary}</span>
            {headline.secondary && (
              <span className="pp-trace-summary pp-autowork-secondary">· {headline.secondary}</span>
            )}
            <span className="pp-trace-chev" data-open={!collapsed || undefined} aria-hidden="true">›</span>
          </button>
        </div>
      )}

      {/* Historical / completed expanded chain: show frozen stage plan overview at head before step 1 */}
      {!collapsed && isHeadRow && !isInProgress && group.executionPlan && group.executionPlan.steps.length > 0 && (
        <ThreadExecutionProgress
          plan={group.executionPlan}
          live={false}
          incomplete={isIncomplete}
          documents={matterDocs}
          onOpenDocument={onOpenDocument}
        />
      )}

      {showTimelineStep && (
        <>
          <div
            className="pp-autowork-tl-step"
            data-live={isLiveStep || undefined}
            data-has-next={stepHasNextOnRail || undefined}
            data-next-inline={(independentSubagentNode || hasLiveTailSubagents) ? "true" : undefined}
          >
          <span
            className="pp-autowork-tl-glyph"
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

          <div className="pp-autowork-tl-content">
            {round.continuityNotices.map((notice, idx) => (
              <div key={`${round.entry.id}:cont:${idx}`} className="pp-autowork-continuity-note">
                {notice.label}
              </div>
            ))}

            {roundRun ? (
              <RunExecutionTrace
                run={roundRun}
                plannedSubtasks={plannedSubtasks}
                revealPlannedSubtasks={revealPlannedSubtasks}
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
                headerLeading={stepHeaderLeading}
              />
            ) : (
              <div className="pp-autowork-step-head">
                {stepHeaderLeading}
                {isTailRow && isRunningPhase && (
                  <span className="pp-autowork-step-status">
                    {round.status === "queued"
                      ? tr("排队等待开始…", "Queued to start…")
                      : tr("正在推进…", "Working…")}
                  </span>
                )}
              </div>
            )}

            {outcomeTrigger && outcomeDetailOpen && (outcomeTrigger.detail || outcomeTrigger.commandPreview) && (
              <div className="pp-autowork-wake-detail" role="region" aria-label={tr("唤醒详情", "Wake details")}>
                {outcomeTrigger.commandPreview && (
                  <div className="pp-autowork-wake-cmd" title={outcomeTrigger.commandPreview}>
                    {outcomeTrigger.kind === "async_command_completed" && (
                      <span className="pp-trace-dollar" aria-hidden="true">$</span>
                    )}
                    <span>{outcomeTrigger.commandPreview}</span>
                  </div>
                )}
                {outcomeTrigger.detail && <div>{outcomeTrigger.detail}</div>}
              </div>
            )}

            {round.body && !suppressStepBody && (
              <div className="pp-autowork-step-body">
                <AgentMarkdown
                  text={round.body}
                  incomplete={round.status === "running"}
                  superseded={!isTailRow || hasSubsequentConversation}
                  onOpenLink={onOpenLink}
                />
              </div>
            )}

            {!suppressStepBody && roundWikiReceipts.length > 0 && (
              <InlineTurnWikiReceipts
                receipts={roundWikiReceipts}
                matterId={matterId}
                compact
                disabledActions={wikiActionsDisabled}
                onOpenLink={onOpenLink}
                onChanged={onWikiChanged}
              />
            )}
          </div>
          </div>

          {independentSubagentNode && (
            <AutonomousSubagentTimelineNode
              subagent={independentSubagentNode}
              fallbackDetail={outcomeTrigger?.detail}
              hasNext={hasNext || hasLiveTailSubagents}
              nextInline={hasLiveTailSubagents}
              nowMs={nowMs}
              copiedId={copiedId}
              onCopyText={onCopyText}
            />
          )}

          {hasLiveTailSubagents && group.activeSubagents.map((sub, subIdx) => (
            <AutonomousLiveSubagentTimelineNode
              key={sub.jobId}
              subagent={sub}
              hasNext={subIdx < group.activeSubagents.length - 1 || hasNext}
              nextInline={subIdx < group.activeSubagents.length - 1}
              nowMs={nowMs}
              onCancel={onCancelAsyncSubagent}
            />
          ))}
        </>
      )}

      {/* Live in-progress chain: show unified ExecutionPlan + active commands/watches/subagents at tail (live edge) */}
      {isTailRow && isInProgress && (
        Boolean(group.executionPlan?.steps?.length)
        || group.activeCommands.length > 0
        || (collapsed && group.activeSubagents.length > 0)
        || group.activeWatches.length > 0
      ) && (
        <ThreadExecutionProgress
          plan={group.executionPlan}
          activeCommands={group.activeCommands}
          activeSubagents={collapsed ? group.activeSubagents : []}
          activeWatches={group.activeWatches}
          live
          liveActionLabel={activeLiveStepText}
          documents={matterDocs}
          onOpenDocument={onOpenDocument}
        />
      )}

      {/* Main deliverable body (shown only on tail row for final delivery, live streaming final reply, or incomplete error) */}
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

      {/* Deliverables (artifacts & inline matter docs) hoisted onto tail row */}
      {isTailRow && chainArtifacts.length > 0 && (
        <AgentArtifactList
          artifacts={chainArtifacts}
          isActive={isSidebarArtifactActive}
          onOpenPreview={onPreviewArtifact}
        />
      )}
      {isTailRow && renderInlineMatterDocs(
        (isInProgress || !collapsed)
          ? excludeLinkedPlanDocument(chainDocs, group.executionPlan, matterDocs, Boolean(onOpenDocument))
          : chainDocs,
      )}
      {isTailRow && (collapsed ? collapsedChainWikiReceipts : (showMainBody ? roundWikiReceipts : [])).length > 0 && (
        <InlineTurnWikiReceipts
          receipts={collapsed ? collapsedChainWikiReceipts : roundWikiReceipts}
          matterId={matterId}
          compact={wikiCompact}
          disabledActions={wikiActionsDisabled}
          onOpenLink={onOpenLink}
          onChanged={onWikiChanged}
        />
      )}

      {/* Footer: shown only on tail row */}
      {isTailRow && (!isInProgress || (isRunningPhase && hasParallelActiveTurns && Boolean(tail.taskId))) && (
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
