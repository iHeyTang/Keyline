import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  BackgroundTask,
  MatterRunSummary,
  Run,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { extractReadableSummary } from "../../packages/agent/text-sanitize.ts";
import { useI18n } from "../shared/i18n";
import { isDelegatedCrossEngineTurn } from "../shared/matter-thread-presentation";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import {
  buildTurnDetailsFromMatterRun,
  formatTurnDuration,
} from "../shared/turn-details-presentation";
import { AgentArtifactList, type AgentArtifactFile } from "./AgentArtifactPreview";
import type { ToolImageTarget } from "./agent-image";
import { AgentMarkdown } from "./AgentMarkdown";
import type { CliLogEntry } from "./PaperclipViews";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { RuntimeRecoveryCard } from "./RuntimeRecoveryCard";
import { TurnDetailsButton } from "./TurnDetailsButton";

export { isDelegatedCrossEngineTurn };

function compactEngineName(provider?: RuntimeProviderRecord | null): string {
  if (!provider) return "";
  return findRuntimeCatalogEntry(provider)?.shortName ?? provider.name;
}

export interface CrossEngineSubagentCardProps {
  taskId?: string;
  entryId: string;
  provider?: RuntimeProviderRecord;
  modelId?: string;
  returnToProvider?: RuntimeProviderRecord;
  status: BackgroundTask["status"];
  title?: string;
  plannedSubtask?: { instructions?: string };
  plannedSubtasks?: ReactNode;
  revealPlannedSubtasks?: boolean;
  bodyText: string;
  rawCopyText?: string;
  errorText?: string;
  startedAt?: number;
  finishedAt?: number;
  matterRun?: MatterRunSummary;
  run?: Run;
  matterTaskId?: string;
  cliLogs?: CliLogEntry[];
  approvals?: ApprovalRequest[];
  artifacts?: AgentArtifactFile[];
  inlineDocs?: ReactNode;
  wikiReceipts?: ReactNode;
  agent?: AgentProfile;
  availableRetryProviders?: RuntimeProviderRecord[];
  ownerProviderId?: string;
  showRecoveryCard?: boolean;
  hasSubsequentConversation?: boolean;
  isSidebarArtifactActive?: (artifactId: string) => boolean;
  copied?: boolean;
  stopping?: boolean;
  canStop?: boolean;
  canRetry?: boolean;
  highlighted?: boolean;
  onCopy?: () => void;
  onStop?: () => void;
  onRetry?: () => void;
  onRetryWithProvider?: (providerId: string) => void;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onPreviewArtifact?: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage?: (target: ToolImageTarget) => void;
}

export const CrossEngineSubagentCard = memo(function CrossEngineSubagentCard({
  taskId,
  provider,
  modelId,
  returnToProvider,
  status,
  title,
  plannedSubtask,
  plannedSubtasks,
  revealPlannedSubtasks,
  bodyText,
  rawCopyText,
  errorText,
  startedAt,
  finishedAt,
  matterRun,
  run,
  matterTaskId,
  cliLogs,
  approvals,
  artifacts = [],
  inlineDocs,
  wikiReceipts,
  agent,
  availableRetryProviders = [],
  ownerProviderId,
  showRecoveryCard = false,
  hasSubsequentConversation = false,
  isSidebarArtifactActive,
  copied = false,
  stopping = false,
  canStop = false,
  canRetry = false,
  highlighted = false,
  onCopy,
  onStop,
  onRetry,
  onRetryWithProvider,
  onLoadLogs,
  onOpenLink,
  onPreviewArtifact,
  onPreviewToolImage,
}: CrossEngineSubagentCardProps) {
  const { tr } = useI18n();
  const isActive = status === "queued" || status === "running";
  const isFailed = status === "failed";
  const isStopped = status === "stopped";
  const isInterrupted = status === "interrupted";
  const isIncompleteTerminal = isFailed || isStopped || isInterrupted;

  // Auto-expanded while running or errored; auto-collapsed into a single-line summary once returned.
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const expanded = manualExpanded ?? (revealPlannedSubtasks || (!plannedSubtask && (isActive || isIncompleteTerminal)));

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  const effectiveStartedAt = matterRun?.startedAt ?? startedAt;
  const elapsedMs = isActive && effectiveStartedAt
    ? Math.max(0, nowMs - effectiveStartedAt)
    : (matterRun?.durationMs ?? (effectiveStartedAt && finishedAt && finishedAt >= effectiveStartedAt ? finishedAt - effectiveStartedAt : undefined));
  const durationLabel = formatTurnDuration(elapsedMs);

  const engineName = compactEngineName(provider) || tr("执行引擎", "Runtime");
  const effectiveModel = modelId ?? matterRun?.runtimeModel;
  const compactModel = effectiveModel ? formatCompactModelLabel(effectiveModel) : "";
  const engineHeadline = compactModel && !compactModel.toLowerCase().includes(engineName.toLowerCase())
    ? `${engineName} · ${compactModel}`
    : engineName;
  const returnName = compactEngineName(returnToProvider);
  const headline = plannedSubtask ? (title?.trim() || tr("后台子任务", "Background subtask")) : engineHeadline;
  const assignee = plannedSubtask ? agent?.name : undefined;

  const previewLine = useMemo(() => {
    const bodyExcerpt = bodyText ? extractReadableSummary(bodyText, 88) : "";
    if (bodyExcerpt) return bodyExcerpt;
    if (title?.trim()) return title.trim().replace(/^(?:核查|协助|修改|跟进响应)：\s*/, "");
    return "";
  }, [bodyText, title]);

  const statusTone = plannedSubtask && status === "queued"
    ? "muted"
    : isActive
      ? "accent"
      : isFailed
        ? "error"
        : isInterrupted || isStopped
          ? "warn"
          : "ready";
  const statusText = isActive
    ? (status === "queued"
      ? tr("排队中", "Queued")
      : durationLabel
        ? tr("执行中 · {d}", "Running · {d}", { d: durationLabel })
        : tr("执行中", "Running"))
    : isFailed
      ? tr("执行失败", "Failed")
      : isInterrupted
        ? tr("已中断", "Interrupted")
        : isStopped
          ? tr("已停止", "Stopped")
          : returnName
            ? (durationLabel
              ? tr("已交回 {name} · {d}", "Returned to {name} · {d}", { name: returnName, d: durationLabel })
              : tr("已交回 {name}", "Returned to {name}", { name: returnName }))
            : (durationLabel
              ? tr("已完成 · {d}", "Done · {d}", { d: durationLabel })
              : tr("已完成", "Done"));

  const compactTokenLabel = useMemo(() => {
    if (!matterRun?.usage) return undefined;
    return buildTurnDetailsFromMatterRun(matterRun, { provider, agent }).tokens.totalCompactLabel;
  }, [matterRun, provider, agent]);

  return (
    <section
      className="pp-subagent-card"
      data-turn-task-id={taskId}
      data-turn-kind="subagent"
      data-planned-subtask={plannedSubtask ? true : undefined}
      data-status={status}
      data-expanded={expanded || undefined}
      data-ledger-highlighted={highlighted || undefined}
      aria-label={tr("任务步骤：{name}", "Task step: {name}", { name: headline })}
    >
      <div className="pp-subagent-head-row">
        <button
          type="button"
          className="pp-subagent-toggle"
          aria-expanded={expanded}
          onClick={() => setManualExpanded((prev) => (prev === null ? !expanded : !prev))}
        >
          {provider && (
            <span className="pp-subagent-engine-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={provider} size={13} />
            </span>
          )}
          <span className="pp-subagent-engine-name" title={plannedSubtask ? headline : undefined}>{headline}</span>
          {plannedSubtask ? (
            assignee && <span className="pp-subagent-preview" title={assignee}>{assignee}</span>
          ) : (
            !expanded && previewLine && <span className="pp-subagent-preview" title={previewLine}>{previewLine}</span>
          )}
          <span className="pp-subagent-status" data-tone={statusTone}>
            <span className="pp-subagent-status-dot" data-running={(plannedSubtask ? status === "running" : isActive) || undefined} aria-hidden="true" />
            <span>{statusText}</span>
          </span>
          <svg
            className="pp-subagent-chevron"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m4.5 3 3 3-3 3" />
          </svg>
        </button>
        {matterRun && (
          <div className="pp-subagent-details-anchor" title={compactTokenLabel ? tr("本轮详情（共 {t}）", "Turn details ({t})", { t: compactTokenLabel }) : tr("本轮详情", "Turn details")}>
            <TurnDetailsButton
              matterRun={matterRun}
              provider={provider}
              agent={agent}
            />
          </div>
        )}
      </div>

      {expanded && (
        <div className="pp-subagent-body">
          {plannedSubtask?.instructions && (
            <div className="pp-subagent-markdown">
              <span className="pp-subagent-return-note">{tr("步骤说明", "Instructions")}</span>
              <AgentMarkdown text={plannedSubtask.instructions} incomplete={false} onOpenLink={onOpenLink} />
            </div>
          )}
          {run && (
            <RunExecutionTrace
              run={run}
              plannedSubtasks={plannedSubtasks}
              revealPlannedSubtasks={revealPlannedSubtasks}
              matterTaskId={matterTaskId}
              cliLogs={cliLogs}
              approvals={approvals}
              finalReplyText={bodyText || undefined}
              hasVisibleReply={Boolean(bodyText)}
              onLoadLogs={onLoadLogs}
              onOpenLink={onOpenLink}
              onPreviewArtifact={onPreviewArtifact}
              onPreviewToolImage={onPreviewToolImage}
            />
          )}
          {bodyText ? (
            <div className="pp-subagent-markdown">
              <AgentMarkdown
                text={bodyText}
                incomplete={isActive}
                superseded={hasSubsequentConversation}
                onOpenLink={onOpenLink}
              />
              {isIncompleteTerminal && !showRecoveryCard && (
                <p className="pp-assistant-terminal-note" role="status">
                  {errorText?.trim() || (
                    isInterrupted
                      ? tr("运行已中断，以上为中断前的输出。", "Interrupted. Above is the output before interruption.")
                      : isStopped
                        ? tr("已停止。", "Stopped.")
                        : tr("未能完成，以上为失败前的输出。", "Could not complete. Above is the output before failure.")
                  )}
                </p>
              )}
            </div>
          ) : isActive && !run ? (
            <div className="pp-assistant-terminal-note" role="status">
              {status === "queued" ? tr("排队等待开始处理…", "Queued to start…") : tr("正在推进…", "Working…")}
            </div>
          ) : isIncompleteTerminal && !showRecoveryCard ? (
            <div className="pp-assistant-terminal-note" role="status">
              {errorText?.trim() || (
                isStopped
                  ? tr("已停止", "Stopped")
                  : isFailed
                    ? tr("未能顺利完成", "Could not complete")
                    : tr("运行已中断", "Run interrupted")
              )}
            </div>
          ) : null}

          {showRecoveryCard && onRetry && (
            <RuntimeRecoveryCard
              status={isFailed ? "failed" : "interrupted"}
              error={errorText}
              onContinue={onRetry}
              availableProviders={availableRetryProviders}
              currentProviderId={ownerProviderId}
              onRetryWithProvider={onRetryWithProvider}
            />
          )}

          {artifacts.length > 0 && onPreviewArtifact && (
            <AgentArtifactList
              artifacts={artifacts}
              isActive={isSidebarArtifactActive}
              onOpenPreview={onPreviewArtifact}
            />
          )}
          {inlineDocs}
          {wikiReceipts}

          {(onCopy || (canStop && onStop) || (canRetry && onRetry)) && (
            <div className="pp-subagent-foot">
              <div className="pp-assistant-actions">
                {!isActive && bodyText && onCopy && (
                  <button
                    type="button"
                    className="pp-msg-action-btn pp-msg-icon-btn"
                    data-copied={copied || undefined}
                    aria-label={copied ? tr("已复制", "Copied") : tr("复制结论", "Copy output")}
                    title={rawCopyText ? tr("复制结论", "Copy output") : undefined}
                    onClick={onCopy}
                  >
                    <CopyActionIcon copied={copied} />
                  </button>
                )}
                {isActive && canStop && onStop && (
                  <button
                    type="button"
                    className="pp-xray-mini-btn"
                    disabled={stopping}
                    onClick={onStop}
                  >
                    {stopping ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                  </button>
                )}
                {!isActive && canRetry && onRetry && (
                  <button
                    type="button"
                    className="pp-xray-mini-btn"
                    onClick={onRetry}
                  >
                    {tr("重试", "Retry")}
                  </button>
                )}
              </div>
              {returnName && status === "completed" && (
                <span className="pp-subagent-return-note">
                  {tr("结果已自动交回 {name} 续接原会话", "Result returned to {name}'s preserved session", { name: returnName })}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
