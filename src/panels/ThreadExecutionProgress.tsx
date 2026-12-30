import { memo, useEffect, useMemo, useState } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  ExecutionPlanStep,
  MatterExecutionPlan,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { formatElapsedDuration } from "../../packages/agent/execution-trace.ts";
import { useI18n } from "../shared/i18n";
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
  /** Render a subtle top divider when placed directly beneath an expanded process timeline. */
  separated?: boolean;
}

function formatStepDuration(
  step: ExecutionPlanStep,
  tr: (zh: string, en: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (
    typeof step.startedAt !== "number"
    || typeof step.finishedAt !== "number"
    || !Number.isFinite(step.startedAt)
    || !Number.isFinite(step.finishedAt)
    || step.finishedAt <= step.startedAt
  ) {
    return undefined;
  }
  const sec = Math.round((step.finishedAt - step.startedAt) / 1_000);
  if (sec < 1) return undefined;
  return formatElapsedDuration(sec, tr);
}

function PlanChecklistIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    >
      <circle cx="2.25" cy="3.5" r="0.95" fill="currentColor" stroke="none" />
      <path d="M5 3.5h7" />
      <circle cx="2.25" cy="7" r="0.95" fill="currentColor" stroke="none" />
      <path d="M5 7h7" />
      <circle cx="2.25" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
      <path d="M5 10.5h7" />
    </svg>
  );
}

function PlanChevronIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4.25 6.25 8 10l3.75-3.75" />
    </svg>
  );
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
 * - While live: expanded with step count badge, clear vertical steps, and active commands/subagents/watches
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
  separated = false,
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
    const allDone = steps.length > 0 && !incomplete && blocked === 0 && remaining === 0 && inProgress === 0;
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
      allDone,
      elapsedSec,
    };
  }, [steps, incomplete]);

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
  const planIsLive = live && hasPlan && !stats.allDone;
  const defaultExpanded = live || isWarnTone || !hasPlan;
  const cardExpanded = expandedOverride !== null ? expandedOverride : defaultExpanded;
  const planTitle = plan?.title?.trim() || "";
  const planExplanation = plan?.explanation?.trim() || "";
  const elapsedLabel = !planIsLive && stats.elapsedSec ? formatElapsedDuration(stats.elapsedSec, tr) : undefined;
  const explanationStepId = !stats.allDone && planExplanation && stats.activeStepId && visibleSteps.some((s) => s.id === stats.activeStepId)
    ? stats.activeStepId
    : undefined;
  const hostStepId = planIsLive && cardExpanded && stats.activeStepId && visibleSteps.some((s) => s.id === stats.activeStepId)
    ? stats.activeStepId
    : undefined;
  const nestLiveInsideStep = Boolean(hostStepId && (hasLiveTargets || liveActionLabel));
  const tone = isWarnTone ? "warn" : stats.allDone ? "done" : planIsLive ? "live" : "neutral";
  const railLive = planIsLive || (live && hasLiveTargets);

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
      data-live={railLive || undefined}
      data-collapsed={(!cardExpanded && hasPlan) || undefined}
      data-tone={tone}
      data-separated={separated || undefined}
      role="region"
      aria-label={planTitle || tr("任务执行进度", "Execution progress")}
    >
      {hasPlan && (
        <>
          <button
            type="button"
            className="pp-exec-plan-head"
            aria-expanded={cardExpanded}
            title={cardExpanded ? tr("收起步骤", "Collapse steps") : tr("展开步骤", "Expand steps")}
            onClick={() => setExpandedOverride(!cardExpanded)}
          >
            <span className="pp-exec-plan-head-main">
              <span className="pp-exec-plan-status-icon" data-tone={tone} aria-hidden="true">
                {planIsLive ? (
                  <span className="pp-trace-dot" />
                ) : isWarnTone ? (
                  "!"
                ) : (
                  "✓"
                )}
              </span>
              <span className="pp-exec-plan-kind-icon" aria-hidden="true">
                <PlanChecklistIcon />
              </span>
              <span className="pp-exec-plan-title" title={planTitle || undefined}>
                {planTitle
                  ? planTitle
                  : (planIsLive
                      ? tr("执行进度 · {done}/{total} 已完成", "Progress · {done}/{total} done", { done: stats.done, total: stats.total })
                      : tr("阶段进度 · {done}/{total} 已完成", "Stages · {done}/{total} done", { done: stats.done, total: stats.total }))}
              </span>
              {planTitle && (
                <span className="pp-exec-plan-count" data-tone={tone}>
                  {stats.done}/{stats.total}
                </span>
              )}
              {elapsedLabel && (
                <span className="pp-exec-plan-rem">{elapsedLabel}</span>
              )}
              {planIsLive && liveActionLabel && !hasLiveTargets && !nestLiveInsideStep && (
                <span className="pp-exec-plan-live-action" title={liveActionLabel}>
                  · {liveActionLabel}
                </span>
              )}
            </span>

            <span className="pp-exec-plan-head-actions" aria-hidden="true">
              <span className="pp-exec-plan-chev" data-open={cardExpanded || undefined}>
                <PlanChevronIcon />
              </span>
            </span>
          </button>

          <div
            className="pp-exec-plan-collapse"
            data-open={cardExpanded || undefined}
            aria-hidden={!cardExpanded}
          >
            <div className="pp-exec-plan-collapse-inner">
              <div className="pp-exec-plan-body">
                {hiddenCompletedCount > 0 && (
                  <button
                    type="button"
                    className="pp-exec-plan-more"
                    tabIndex={cardExpanded ? undefined : -1}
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
                  const stepDuration = formatStepDuration(step, tr);
                  const hostsLive = nestLiveInsideStep && step.id === hostStepId;
                  const showExplanation = effectiveState !== "done" && step.id === explanationStepId && step.note?.trim() !== planExplanation;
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
                        {showExplanation && (
                          <span className="pp-exec-plan-explanation">{planExplanation}</span>
                        )}
                      </span>
                      {stepDuration && (
                        <span className="pp-exec-plan-step-dur">{stepDuration}</span>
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
              </div>
            </div>
          </div>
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
