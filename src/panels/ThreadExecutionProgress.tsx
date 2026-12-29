import { memo, useEffect, useMemo, useState } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  ExecutionPlanStep,
  MatterDocument,
  MatterExecutionPlan,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { formatElapsedDuration } from "../../packages/agent/execution-trace.ts";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";

export interface ThreadExecutionProgressProps {
  /** Persisted or recovered step plan for the current turn / autonomous chain. */
  plan?: MatterExecutionPlan;
  /** Currently running host background commands attached to this turn/chain. */
  activeCommands?: readonly ActiveAsyncCommandSummary[];
  /** Currently running async or detached cross-engine subagents attached to this turn/chain. */
  activeSubagents?: readonly ActiveAsyncSubagentSummary[];
  /** Currently active durable async wakeup watches attached to this turn/chain. */
  activeWatches?: readonly ActiveWakeupWatchSummary[];
  /** True while the turn or autonomous chain is actively running or waiting. */
  live?: boolean;
  /** True when the chain/turn ended failed, interrupted, or stopped (marks active step as warned). */
  incomplete?: boolean;
  /** Optional concise active tool/command label currently running in the live turn. */
  liveActionLabel?: string;
  /** Task documents available for resolving `plan.linkedDocId` / `plan.linkedDocKey`. */
  documents?: readonly MatterDocument[];
  /** Opens the linked proposal document in the sidebar. */
  onOpenDocument?: (doc: MatterDocument) => void;
}

/** Resolve the live MatterDocument referenced by an ExecutionPlan's linkedDoc fields. */
export function resolveLinkedPlanDocument(
  plan?: MatterExecutionPlan,
  documents?: readonly MatterDocument[],
): MatterDocument | undefined {
  if (!plan || !documents?.length) return undefined;
  if (plan.linkedDocId) {
    const byId = documents.find((d) => d.id === plan.linkedDocId);
    if (byId) return byId;
  }
  if (plan.linkedDocKey) {
    const byKey = documents.find((d) => d.docKey === plan.linkedDocKey);
    if (byKey) return byKey;
  }
  return undefined;
}

/** Filter out a proposal document from an inline doc list only when the adjacent Live Plan Card renders a clickable link to it. */
export function excludeLinkedPlanDocument(
  docs: readonly MatterDocument[] | undefined,
  plan?: MatterExecutionPlan,
  allDocuments?: readonly MatterDocument[],
  canOpenDocument = true,
): readonly MatterDocument[] | undefined {
  if (!docs?.length || !plan || !canOpenDocument) return docs;
  const linked = resolveLinkedPlanDocument(plan, allDocuments ?? docs);
  if (!linked) return docs;
  const filtered = docs.filter((d) => d.id !== linked.id);
  return filtered.length > 0 ? filtered : undefined;
}

function formatStepClock(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString(getIntlLocale(), { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatStepRange(step: ExecutionPlanStep): string {
  const start = formatStepClock(step.startedAt);
  const end = formatStepClock(step.finishedAt);
  if (start && end && start !== end) return `${start}–${end}`;
  return end || start;
}

function computePlanElapsedSec(steps: readonly ExecutionPlanStep[]): number | undefined {
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const s of steps) {
    if (typeof s.startedAt === "number" && s.startedAt > 0 && s.startedAt < minStart) {
      minStart = s.startedAt;
    }
    const end = s.finishedAt ?? s.startedAt;
    if (typeof end === "number" && end > maxEnd) {
      maxEnd = end;
    }
  }
  if (!Number.isFinite(minStart) || maxEnd <= minStart) return undefined;
  return Math.max(1, Math.round((maxEnd - minStart) / 1_000));
}

function singleLineCommand(cmd: string, maxChars = 120): string {
  const clean = cmd.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function ActiveCommandLine({
  cmd,
  nowMs,
}: {
  cmd: ActiveAsyncCommandSummary;
  nowMs: number;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const elapsedSec = Math.max(0, Math.floor((nowMs - cmd.startedAt) / 1_000));
  const elapsedLabel = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : undefined;
  const trimmedCmd = cmd.command.trim();
  const preview = singleLineCommand(trimmedCmd, 108);
  const hasFullCmd = Boolean(trimmedCmd && (trimmedCmd.includes("\n") || trimmedCmd.length > 108));

  return (
    <div className="pp-exec-live-item" data-kind="command">
      <div className="pp-exec-live-head">
        <span className="pp-trace-dot pp-exec-live-dot" aria-hidden="true" />
        <span className="pp-exec-live-badge">{tr("后台命令", "Bg cmd")}</span>
        <span className="pp-exec-live-label" title={cmd.label}>{cmd.label}</span>
        {elapsedLabel && <span className="pp-exec-live-meta">{elapsedLabel}</span>}
        {hasFullCmd && (
          <button
            type="button"
            className="pp-exec-live-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? tr("收起命令", "Hide") : tr("完整命令", "Full cmd")}
          </button>
        )}
      </div>
      {trimmedCmd && (
        expanded ? (
          <pre className="pp-exec-live-cmd-full">{trimmedCmd}</pre>
        ) : (
          <div className="pp-exec-live-cmd" title={trimmedCmd}>
            <span className="pp-trace-dollar" aria-hidden="true">$</span>
            <span>{preview}</span>
          </div>
        )
      )}
    </div>
  );
}

function ActiveSubagentLine({
  subagent,
  nowMs,
}: {
  subagent: ActiveAsyncSubagentSummary;
  nowMs: number;
}) {
  const { tr } = useI18n();
  const elapsedSec = Math.max(0, Math.floor((nowMs - subagent.startedAt) / 1_000));
  const elapsedLabel = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : undefined;
  const providerStub = useMemo<RuntimeProviderRecord>(() => ({
    id: subagent.providerId,
    name: subagent.providerName,
    preset: (subagent.providerPreset as RuntimeProviderRecord["preset"]) ?? undefined,
    kind: "cli_process",
    command: "",
    available: true,
  } as RuntimeProviderRecord), [subagent.providerId, subagent.providerName, subagent.providerPreset]);

  return (
    <div className="pp-exec-live-item" data-kind="subagent">
      <div className="pp-exec-live-head">
        <span className="pp-trace-dot pp-exec-live-dot" aria-hidden="true" />
        <span className="pp-exec-live-engine" aria-hidden="true">
          <RuntimeEngineIcon provider={providerStub} size={12} />
        </span>
        <span className="pp-exec-live-badge">{subagent.providerName}</span>
        <span className="pp-exec-live-label" title={subagent.title}>{subagent.title}</span>
        {subagent.detachedFromSync && (
          <span className="pp-exec-live-meta">{tr("已转后台", "Detached")}</span>
        )}
        {subagent.stepCount > 0 && (
          <span className="pp-exec-live-meta">{tr("{n} 步", "{n} steps", { n: subagent.stepCount })}</span>
        )}
        {elapsedLabel && <span className="pp-exec-live-meta">{elapsedLabel}</span>}
      </div>
      {subagent.activeLabel && (
        <div className="pp-exec-live-cmd" title={subagent.activeLabel}>
          <span>{subagent.activeLabel}</span>
        </div>
      )}
    </div>
  );
}

function ActiveWatchLine({
  watch,
}: {
  watch: ActiveWakeupWatchSummary;
}) {
  const { tr } = useI18n();
  return (
    <div className="pp-exec-live-item" data-kind="watch">
      <div className="pp-exec-live-head">
        <span className="pp-trace-dot pp-exec-live-dot" aria-hidden="true" />
        <span className="pp-exec-live-badge">{tr("异步监听", "Watch")}</span>
        <span className="pp-exec-live-label" title={watch.label}>{watch.label}</span>
        {watch.checkCount > 0 && (
          <span className="pp-exec-live-meta">
            {tr("已检 {n} 次", "{n} checks", { n: watch.checkCount })}
          </span>
        )}
      </div>
      {watch.configSummary && (
        <div className="pp-exec-live-cmd" title={watch.configSummary}>
          <span>{watch.configSummary}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Unified conversation-thread Live Plan Card:
 * - While live: expanded with progress bar, clear upcoming steps, and active commands/subagents/watches
 *   nested directly under the active step, plus a quick link to any associated proposal document.
 * - After completion: collapses cleanly into a single-row expandable summary strip (stays expanded on failure/block).
 */
export const ThreadExecutionProgress = memo(function ThreadExecutionProgress({
  plan,
  activeCommands = [],
  activeSubagents = [],
  activeWatches = [],
  live = false,
  incomplete = false,
  liveActionLabel,
  documents,
  onOpenDocument,
}: ThreadExecutionProgressProps) {
  const { tr } = useI18n();
  const [showAllEarlier, setShowAllEarlier] = useState(false);
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasLiveTicking = activeCommands.length > 0 || activeSubagents.length > 0;
  useEffect(() => {
    if (!hasLiveTicking) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasLiveTicking]);

  const steps = plan?.steps ?? [];
  const hasPlan = steps.length > 0;
  const hasLiveTargets = activeCommands.length > 0 || activeSubagents.length > 0 || activeWatches.length > 0;
  const linkedDoc = useMemo(() => resolveLinkedPlanDocument(plan, documents), [plan, documents]);

  const stats = useMemo(() => {
    let done = 0;
    let inProgress = 0;
    let remaining = 0;
    let blocked = 0;
    let skipped = 0;
    let firstUnfinishedIdx = -1;
    let activeStepId: string | undefined;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      if (s.status === "completed") {
        done += 1;
      } else if (s.status === "skipped") {
        skipped += 1;
      } else {
        if (firstUnfinishedIdx < 0) firstUnfinishedIdx = i;
        if (s.status === "in_progress") {
          inProgress += 1;
          activeStepId ??= s.id;
        } else if (s.status === "blocked") {
          blocked += 1;
          activeStepId ??= s.id;
        } else if (s.status === "pending") {
          remaining += 1;
        }
      }
    }
    const effectiveTotal = Math.max(1, steps.length - skipped);
    const rawPct = Math.round((done / effectiveTotal) * 100);
    const progressPct = live && rawPct === 0 && inProgress > 0 ? 8 : Math.min(100, Math.max(0, rawPct));
    const allDone = steps.length > 0 && !live && !incomplete && blocked === 0 && remaining === 0 && inProgress === 0;
    const elapsedSec = computePlanElapsedSec(steps);
    return {
      done,
      inProgress,
      remaining,
      blocked,
      skipped,
      total: steps.length,
      firstUnfinishedIdx,
      activeStepId,
      progressPct,
      allDone,
      elapsedSec,
    };
  }, [steps, live, incomplete]);

  // Collapse early completed steps on long plans (> 6 steps) while keeping the most recent
  // completed step + active/blocked + all remaining pending steps immediately visible.
  const { hiddenCompletedCount, visibleSteps } = useMemo(() => {
    if (showAllEarlier || steps.length <= 6) {
      return { hiddenCompletedCount: 0, visibleSteps: steps };
    }
    if (stats.firstUnfinishedIdx > 1) {
      const cut = stats.firstUnfinishedIdx - 1;
      return { hiddenCompletedCount: cut, visibleSteps: steps.slice(cut) };
    }
    if (stats.firstUnfinishedIdx < 0 && steps.length > 6) {
      const cut = steps.length - 4;
      return { hiddenCompletedCount: cut, visibleSteps: steps.slice(cut) };
    }
    return { hiddenCompletedCount: 0, visibleSteps: steps };
  }, [showAllEarlier, steps, stats.firstUnfinishedIdx]);

  if (!hasPlan && !hasLiveTargets) return null;

  const isWarnTone = incomplete || stats.blocked > 0;
  const defaultExpanded = live || isWarnTone || !hasPlan;
  const cardExpanded = expandedOverride !== null ? expandedOverride : defaultExpanded;
  const planTitle = plan?.title?.trim() || "";
  const elapsedLabel = !live && stats.elapsedSec ? formatElapsedDuration(stats.elapsedSec, tr) : undefined;
  const hostStepId = live && cardExpanded && stats.activeStepId && visibleSteps.some((s) => s.id === stats.activeStepId)
    ? stats.activeStepId
    : undefined;
  const nestLiveInsideStep = Boolean(hostStepId && (hasLiveTargets || liveActionLabel));
  const tone = isWarnTone ? "warn" : stats.allDone ? "done" : live ? "live" : "neutral";

  const renderLiveTargets = () => (
    <>
      {activeSubagents.map((sub) => (
        <ActiveSubagentLine key={sub.jobId} subagent={sub} nowMs={nowMs} />
      ))}
      {activeCommands.map((cmd) => (
        <ActiveCommandLine key={cmd.jobId} cmd={cmd} nowMs={nowMs} />
      ))}
      {activeWatches.map((watch) => (
        <ActiveWatchLine key={watch.watchId} watch={watch} />
      ))}
    </>
  );

  return (
    <div
      className="pp-exec-plan-rail"
      data-live={live || undefined}
      data-collapsed={(!cardExpanded && hasPlan) || undefined}
      data-tone={tone}
      role="region"
      aria-label={planTitle || tr("任务执行进度", "Execution progress")}
    >
      {hasPlan && (
        <>
          <div className="pp-exec-plan-head">
            <div className="pp-exec-plan-head-main">
              <span className="pp-exec-plan-status-icon" data-tone={tone} aria-hidden="true">
                {live ? (
                  <span className="pp-trace-dot" />
                ) : isWarnTone ? (
                  "!"
                ) : (
                  "✓"
                )}
              </span>
              <span className="pp-exec-plan-title" title={planTitle || undefined}>
                {planTitle
                  ? planTitle
                  : (live
                      ? tr("执行进度 · {done}/{total} 已完成", "Progress · {done}/{total} done", { done: stats.done, total: stats.total })
                      : tr("阶段进度 · {done}/{total} 已完成", "Stages · {done}/{total} done", { done: stats.done, total: stats.total }))}
              </span>
              {planTitle && (
                <span className="pp-exec-plan-count" data-tone={tone}>
                  {stats.done}/{stats.total}
                </span>
              )}
              {live && stats.remaining > 0 && (
                <span className="pp-exec-plan-rem">
                  {tr("还差 {n} 步", "{n} remaining", { n: stats.remaining })}
                </span>
              )}
              {elapsedLabel && (
                <span className="pp-exec-plan-rem">{elapsedLabel}</span>
              )}
              {live && liveActionLabel && !hasLiveTargets && !nestLiveInsideStep && (
                <span className="pp-exec-plan-live-action" title={liveActionLabel}>
                  · {liveActionLabel}
                </span>
              )}
            </div>

            <div className="pp-exec-plan-head-actions">
              {linkedDoc && onOpenDocument && (
                <button
                  type="button"
                  className="pp-exec-plan-doc-link"
                  title={linkedDoc.title}
                  onClick={() => onOpenDocument(linkedDoc)}
                >
                  {tr("查看方案 v{rev} →", "Proposal v{rev} →", { rev: linkedDoc.currentRevision ?? 1 })}
                </button>
              )}
              <button
                type="button"
                className="pp-exec-plan-toggle"
                aria-expanded={cardExpanded}
                onClick={() => setExpandedOverride(!cardExpanded)}
              >
                <span>{cardExpanded ? tr("收起", "Hide") : tr("展开", "Steps")}</span>
                <span className="pp-exec-plan-chev" data-open={cardExpanded || undefined} aria-hidden="true">▾</span>
              </button>
            </div>
          </div>

          {cardExpanded && (
            <>
              <div className="pp-exec-plan-bar-track" aria-hidden="true">
                <div
                  className="pp-exec-plan-bar-fill"
                  data-tone={tone}
                  style={{ width: `${stats.progressPct}%` }}
                />
              </div>

              {plan?.explanation && (
                <p className="pp-exec-plan-explanation">{plan.explanation}</p>
              )}

              {hiddenCompletedCount > 0 && (
                <button
                  type="button"
                  className="pp-exec-plan-more"
                  onClick={() => setShowAllEarlier(true)}
                >
                  {tr("展开已完成的前 {n} 步 ›", "Show {n} earlier completed steps ›", { n: hiddenCompletedCount })}
                </button>
              )}

              <ol className="pp-exec-plan-list">
                {visibleSteps.map((step) => {
                  const effectiveState = step.status === "in_progress"
                    ? (live ? "live" : incomplete ? "warn" : "done")
                    : step.status === "blocked"
                      ? "warn"
                      : step.status === "completed"
                        ? "done"
                        : step.status === "skipped"
                          ? "skipped"
                          : "pending";
                  const timeLabel = formatStepRange(step);
                  const hostsLive = nestLiveInsideStep && step.id === hostStepId;
                  return (
                    <li key={step.id} className="pp-exec-plan-step" data-state={effectiveState}>
                      <span className="pp-exec-plan-glyph" aria-hidden="true">
                        {effectiveState === "live" ? (
                          <span className="pp-trace-dot" />
                        ) : effectiveState === "done" ? (
                          "✓"
                        ) : effectiveState === "warn" ? (
                          "!"
                        ) : effectiveState === "skipped" ? (
                          "–"
                        ) : (
                          "○"
                        )}
                      </span>
                      <span className="pp-exec-plan-step-body">
                        <span className="pp-exec-plan-step-title">{step.title}</span>
                        {step.note && (
                          <span className="pp-exec-plan-step-note">{step.note}</span>
                        )}
                      </span>
                      {timeLabel && (
                        <time className="pp-exec-plan-step-time">{timeLabel}</time>
                      )}
                      {hostsLive && (
                        <div className="pp-exec-step-live-nest">
                          {hasLiveTargets ? renderLiveTargets() : (
                            liveActionLabel && (
                              <div className="pp-exec-step-live-action" title={liveActionLabel}>
                                {liveActionLabel}
                              </div>
                            )
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </>
      )}

      {hasLiveTargets && !nestLiveInsideStep && (
        <div className="pp-exec-live-targets">
          {renderLiveTargets()}
        </div>
      )}
    </div>
  );
});
