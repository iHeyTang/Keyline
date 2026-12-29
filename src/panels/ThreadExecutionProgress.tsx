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
 * Unified conversation-thread execution progress track:
 * - While live: shows where the agent is (X/N), what command/watch is running now, and remaining pending steps.
 * - After completion: freezes cleanly into the macro step timeline (auto-folding early completed steps on long runs).
 */
export const ThreadExecutionProgress = memo(function ThreadExecutionProgress({
  plan,
  activeCommands = [],
  activeSubagents = [],
  activeWatches = [],
  live = false,
  incomplete = false,
  liveActionLabel,
}: ThreadExecutionProgressProps) {
  const { tr } = useI18n();
  const [showAllEarlier, setShowAllEarlier] = useState(false);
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
    let remaining = 0;
    let blocked = 0;
    let firstUnfinishedIdx = -1;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      if (s.status === "completed") done += 1;
      else if (s.status === "skipped") continue;
      else {
        if (firstUnfinishedIdx < 0) firstUnfinishedIdx = i;
        if (s.status === "blocked") blocked += 1;
        else if (s.status === "pending") remaining += 1;
      }
    }
    return { done, remaining, blocked, total: steps.length, firstUnfinishedIdx };
  }, [steps]);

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

  return (
    <div
      className="pp-exec-plan-rail"
      data-live={live || undefined}
      role="region"
      aria-label={tr("任务执行进度", "Execution progress")}
    >
      {hasPlan && (
        <>
          <div className="pp-exec-plan-head">
            <span className="pp-exec-plan-title">
              {live
                ? tr("执行进度 · {done}/{total} 已完成", "Progress · {done}/{total} done", { done: stats.done, total: stats.total })
                : tr("阶段进度 · {done}/{total} 已完成", "Stages · {done}/{total} done", { done: stats.done, total: stats.total })}
            </span>
            {live && stats.remaining > 0 && (
              <span className="pp-exec-plan-rem">
                {tr("还差 {n} 步", "{n} remaining", { n: stats.remaining })}
              </span>
            )}
            {live && liveActionLabel && !hasLiveTargets && (
              <span className="pp-exec-plan-live-action" title={liveActionLabel}>
                · {liveActionLabel}
              </span>
            )}
          </div>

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
                </li>
              );
            })}
          </ol>
        </>
      )}

      {hasLiveTargets && (
        <div className="pp-exec-live-targets">
          {activeSubagents.map((sub) => (
            <ActiveSubagentLine key={sub.jobId} subagent={sub} nowMs={nowMs} />
          ))}
          {activeCommands.map((cmd) => (
            <ActiveCommandLine key={cmd.jobId} cmd={cmd} nowMs={nowMs} />
          ))}
          {activeWatches.map((watch) => (
            <ActiveWatchLine key={watch.watchId} watch={watch} />
          ))}
        </div>
      )}
    </div>
  );
});
