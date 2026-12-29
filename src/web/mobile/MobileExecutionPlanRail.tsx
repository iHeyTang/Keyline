import { memo, useEffect, useMemo, useState } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  MatterExecutionPlan,
} from "../../../packages/agent/protocol.ts";
import { formatElapsedDuration } from "../../../packages/agent/execution-trace.ts";
import { useI18n } from "../../shared/i18n.ts";

export interface MobileExecutionPlanRailProps {
  plan?: MatterExecutionPlan;
  activeCommands?: readonly ActiveAsyncCommandSummary[];
  activeSubagents?: readonly ActiveAsyncSubagentSummary[];
  activeWatches?: readonly ActiveWakeupWatchSummary[];
  live?: boolean;
  incomplete?: boolean;
  liveActionLabel?: string;
}

function compactSingleLine(raw: string, maxChars = 72): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Compact in-thread stage progress rail for active/waiting mobile turns:
 * - Shows a tight 3-row window (last completed + active/blocked + next pending) on plans > 4 steps,
 *   with an inline toggle to expand all steps in place.
 * - Automatically stays out of delivered turns so completed prose remains borderless and quiet.
 */
export const MobileExecutionPlanRail = memo(function MobileExecutionPlanRail({
  plan,
  activeCommands = [],
  activeSubagents = [],
  activeWatches = [],
  live = false,
  incomplete = false,
  liveActionLabel,
}: MobileExecutionPlanRailProps) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasLiveTicking = activeCommands.length > 0 || activeSubagents.length > 0;
  useEffect(() => {
    if (!hasLiveTicking) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasLiveTicking]);

  const steps = plan?.steps ?? [];
  const stats = useMemo(() => {
    let done = 0;
    let remaining = 0;
    let focusIndex = -1;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      if (s.status === "completed") {
        done += 1;
      } else if (s.status === "skipped") {
        continue;
      } else {
        if (focusIndex < 0) focusIndex = i;
        if (s.status === "pending") remaining += 1;
      }
    }
    return { done, remaining, total: steps.length, focusIndex };
  }, [steps]);

  const { visibleSteps, canToggleAll } = useMemo(() => {
    if (steps.length <= 4) {
      return { visibleSteps: steps, canToggleAll: false };
    }
    if (expanded) {
      return { visibleSteps: steps, canToggleAll: true };
    }
    // 3-row rolling window centered on active/first-unfinished step
    const anchor = stats.focusIndex >= 0 ? stats.focusIndex : steps.length - 1;
    const start = Math.max(0, Math.min(anchor - 1, steps.length - 3));
    return {
      visibleSteps: steps.slice(start, start + 3),
      canToggleAll: true,
    };
  }, [steps, expanded, stats.focusIndex]);

  const liveTargetLine = useMemo(() => {
    if (!live) return "";
    if (activeSubagents.length > 0) {
      const sub = activeSubagents[0]!;
      const elapsedSec = Math.max(0, Math.floor((nowMs - sub.startedAt) / 1_000));
      const dur = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : "";
      const head = activeSubagents.length > 1
        ? tr("{engine} 等 {n} 个子代理", "{engine} & {n} sub-agents", {
            engine: sub.providerName,
            n: activeSubagents.length,
          })
        : `${sub.providerName} · ${compactSingleLine(sub.title, 40)}`;
      const actionPart = sub.activeLabel ? compactSingleLine(sub.activeLabel, 32) : "";
      const stepPart = sub.stepCount > 0 ? tr("{n} 步", "{n} steps", { n: sub.stepCount }) : "";
      return [head, actionPart, stepPart, dur].filter(Boolean).join(" · ");
    }
    if (activeCommands.length > 0) {
      const cmd = activeCommands[0]!;
      const elapsedSec = Math.max(0, Math.floor((nowMs - cmd.startedAt) / 1_000));
      const dur = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : "";
      const body = cmd.command?.trim()
        ? `$ ${compactSingleLine(cmd.command, 56)}`
        : compactSingleLine(cmd.label, 56);
      return dur ? `${body} · ${dur}` : body;
    }
    if (activeWatches.length > 0) {
      const w = activeWatches[0]!;
      return compactSingleLine(w.label || w.configSummary || tr("监听等待中", "Watching"), 60);
    }
    return liveActionLabel ? compactSingleLine(liveActionLabel, 60) : "";
  }, [live, activeSubagents, activeCommands, activeWatches, nowMs, liveActionLabel, tr]);

  if (steps.length === 0) {
    if (!live || !liveTargetLine) return null;
    return (
      <div
        className="m-exec-plan-rail"
        data-live="true"
        role="region"
        aria-label={tr("任务执行进度", "Execution progress")}
      >
        <div className="m-exec-plan-head">
          <span className="m-autowork-dot" aria-hidden="true" />
          <span className="m-exec-plan-live-sub">{liveTargetLine}</span>
        </div>
      </div>
    );
  }

  const activeStepId = stats.focusIndex >= 0 ? steps[stats.focusIndex]?.id : undefined;

  return (
    <div
      className="m-exec-plan-rail"
      data-live={live || undefined}
      role="region"
      aria-label={tr("任务执行进度", "Execution progress")}
    >
      <div className="m-exec-plan-head">
        {live && <span className="m-autowork-dot" aria-hidden="true" />}
        <strong className="m-exec-plan-title">
          {tr("执行进度 · {done}/{total}", "Progress · {done}/{total}", {
            done: stats.done,
            total: stats.total,
          })}
        </strong>
        {live && stats.remaining > 0 && (
          <span className="m-exec-plan-rem">
            {tr("还差 {n} 步", "{n} left", { n: stats.remaining })}
          </span>
        )}
        {canToggleAll && (
          <button
            type="button"
            className="m-exec-plan-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? tr("收起 ▴", "Less ▴") : tr("全部 ▾", "All ▾")}
          </button>
        )}
      </div>

      <ol className="m-exec-plan-list">
        {visibleSteps.map((step) => {
          const state = step.status === "in_progress"
            ? (live ? "live" : incomplete ? "warn" : "done")
            : step.status === "blocked"
              ? "warn"
              : step.status === "completed"
                ? "done"
                : step.status === "skipped"
                  ? "skipped"
                  : "pending";
          const showLiveSub = live && step.id === activeStepId && Boolean(liveTargetLine);
          return (
            <li key={step.id} className="m-exec-plan-step" data-state={state}>
              <span className="m-exec-plan-glyph" aria-hidden="true">
                {state === "live" ? (
                  <span className="m-autowork-dot" />
                ) : state === "done" ? (
                  "✓"
                ) : state === "warn" ? (
                  "!"
                ) : state === "skipped" ? (
                  "–"
                ) : (
                  "○"
                )}
              </span>
              <span className="m-exec-plan-body">
                <span className="m-exec-plan-step-title">{step.title}</span>
                {showLiveSub ? (
                  <span className="m-exec-plan-sub">{liveTargetLine}</span>
                ) : step.note ? (
                  <span className="m-exec-plan-sub">{step.note}</span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
});
