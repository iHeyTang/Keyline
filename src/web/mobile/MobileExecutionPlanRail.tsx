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

function MobilePlanChecklistIcon() {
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

function MobilePlanChevronIcon() {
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

function compactSingleLine(raw: string, maxChars = 72): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Compact in-thread step progress rail for mobile turns:
 * - Shows title, step counter, and a tight 3-row rolling window
 *   (last completed + active/blocked + next pending) on checklists > 4 steps.
 * - While live: nests active commands/subagents/watches directly under the active step.
 * - When completed: defaults to a clean 1-line summary bar expandable in place.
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
  const [cardExpandedOverride, setCardExpandedOverride] = useState<boolean | null>(null);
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
    let inProgress = 0;
    let remaining = 0;
    let blocked = 0;
    let skipped = 0;
    let firstInProgressIdx = -1;
    let firstBlockedIdx = -1;
    let firstPendingIdx = -1;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      if (s.status === "completed") {
        done += 1;
      } else if (s.status === "skipped") {
        skipped += 1;
      } else if (s.status === "in_progress") {
        inProgress += 1;
        if (firstInProgressIdx < 0) firstInProgressIdx = i;
      } else if (s.status === "blocked") {
        blocked += 1;
        if (firstBlockedIdx < 0) firstBlockedIdx = i;
      } else if (s.status === "pending") {
        remaining += 1;
        if (firstPendingIdx < 0) firstPendingIdx = i;
      }
    }
    const focusIndex = firstInProgressIdx >= 0
      ? firstInProgressIdx
      : (firstBlockedIdx >= 0 ? firstBlockedIdx : firstPendingIdx);
    const allDone = steps.length > 0 && !incomplete && blocked === 0 && remaining === 0 && inProgress === 0;
    return { done, inProgress, remaining, blocked, skipped, total: steps.length, focusIndex, allDone };
  }, [steps, incomplete]);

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

  const liveTargetLines = useMemo(() => {
    if (!live) return [] as string[];
    const lines: string[] = [];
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
      lines.push([head, actionPart, stepPart, dur].filter(Boolean).join(" · "));
    }
    if (activeCommands.length > 0) {
      const cmd = activeCommands[0]!;
      const elapsedSec = Math.max(0, Math.floor((nowMs - cmd.startedAt) / 1_000));
      const dur = elapsedSec >= 1 ? formatElapsedDuration(elapsedSec, tr) : "";
      const body = cmd.command?.trim()
        ? `$ ${compactSingleLine(cmd.command, 56)}`
        : compactSingleLine(cmd.label, 56);
      const suffix = activeCommands.length > 1
        ? tr(" · 等 {n} 项命令", " · +{n} cmds", { n: activeCommands.length })
        : "";
      lines.push((dur ? `${body} · ${dur}` : body) + suffix);
    }
    if (activeWatches.length > 0) {
      const w = activeWatches[0]!;
      const watchText = compactSingleLine(w.label || w.configSummary || tr("监听等待中", "Watching"), 60);
      lines.push(activeWatches.length > 1
        ? `${watchText} · ${tr("共 {n} 项监听", "{n} watches", { n: activeWatches.length })}`
        : watchText);
    }
    if (lines.length === 0 && liveActionLabel) {
      lines.push(compactSingleLine(liveActionLabel, 60));
    }
    return lines;
  }, [live, activeSubagents, activeCommands, activeWatches, nowMs, liveActionLabel, tr]);

  if (steps.length === 0) {
    if (!live || liveTargetLines.length === 0) return null;
    return (
      <div
        className="m-exec-plan-rail"
        data-live="true"
        role="region"
        aria-label={tr("任务执行进度", "Execution progress")}
      >
        {liveTargetLines.map((line, idx) => (
          <div key={`live-only-${idx}`} className="m-exec-plan-head">
            <span className="m-autowork-dot" aria-hidden="true" />
            <span className="m-exec-plan-live-sub">{line}</span>
          </div>
        ))}
      </div>
    );
  }

  const isWarnTone = incomplete || stats.blocked > 0;
  const planIsLive = live && !stats.allDone;
  const tone = isWarnTone ? "warn" : stats.allDone ? "done" : planIsLive ? "live" : "neutral";
  const cardExpanded = cardExpandedOverride !== null ? cardExpandedOverride : (live || isWarnTone);
  const planTitle = plan?.title?.trim() || "";
  const activeStepId = stats.focusIndex >= 0 ? steps[stats.focusIndex]?.id : undefined;
  const hasRealLiveTargets = activeSubagents.length > 0 || activeCommands.length > 0 || activeWatches.length > 0;
  const hasUnnestedLiveTargets = live
    && liveTargetLines.length > 0
    && (planIsLive ? (!cardExpanded || !activeStepId) : hasRealLiveTargets);

  const canToggleCard = !planIsLive && !isWarnTone;
  const headerInteractive = canToggleCard || canToggleAll;
  const headerOpen = canToggleCard ? cardExpanded : expanded;
  const handleHeaderToggle = () => {
    if (canToggleCard) {
      setCardExpandedOverride(!cardExpanded);
    } else if (canToggleAll) {
      setExpanded((v) => !v);
    }
  };
  const headerContent = (
    <>
      {planIsLive ? (
        <span className="m-autowork-dot" aria-hidden="true" />
      ) : (
        <span className="m-exec-plan-status-icon" data-tone={tone} aria-hidden="true">
          {isWarnTone ? "!" : "✓"}
        </span>
      )}
      <span className="m-exec-plan-kind-icon" aria-hidden="true">
        <MobilePlanChecklistIcon />
      </span>
      <strong className="m-exec-plan-title">
        {planTitle || tr("执行进度 · {done}/{total}", "Progress · {done}/{total}", {
          done: stats.done,
          total: stats.total,
        })}
      </strong>
      {planTitle && (
        <span className="m-exec-plan-count" data-tone={tone}>
          {stats.done}/{stats.total}
        </span>
      )}
      {headerInteractive && (
        <span className="m-exec-plan-head-end" aria-hidden="true">
          <span className="m-exec-plan-chev" data-open={headerOpen || undefined}>
            <MobilePlanChevronIcon />
          </span>
        </span>
      )}
    </>
  );

  return (
    <div
      className="m-exec-plan-rail"
      data-live={(planIsLive || hasUnnestedLiveTargets) || undefined}
      data-collapsed={(!cardExpanded) || undefined}
      data-tone={tone}
      role="region"
      aria-label={planTitle || tr("任务执行进度", "Execution progress")}
    >
      {headerInteractive ? (
        <button
          type="button"
          className="m-exec-plan-head m-exec-plan-head-btn"
          aria-expanded={headerOpen}
          onClick={handleHeaderToggle}
        >
          {headerContent}
        </button>
      ) : (
        <div className="m-exec-plan-head">{headerContent}</div>
      )}

      <div
        className="m-exec-plan-collapse"
        data-open={cardExpanded || undefined}
        aria-hidden={!cardExpanded}
      >
        <div className="m-exec-plan-collapse-inner">
          <ol className="m-exec-plan-list">
          {visibleSteps.map((step) => {
            const state = step.status === "in_progress"
              ? (planIsLive ? "live" : incomplete ? "warn" : "done")
              : step.status === "blocked"
                ? "warn"
                : step.status === "completed"
                  ? "done"
                  : step.status === "skipped"
                    ? "skipped"
                    : "pending";
            const showLiveSub = planIsLive && step.id === activeStepId && liveTargetLines.length > 0;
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
                  {step.note && (
                    <span className="m-exec-plan-sub">{step.note}</span>
                  )}
                  {showLiveSub && liveTargetLines.map((line, idx) => (
                    <span key={`${step.id}-live-${idx}`} className="m-exec-plan-sub">{line}</span>
                  ))}
                </span>
              </li>
            );
          })}
          </ol>
        </div>
      </div>

      {hasUnnestedLiveTargets && liveTargetLines.map((line, idx) => (
        <div key={`live-tail-${idx}`} className="m-exec-plan-head">
          <span className="m-autowork-dot" aria-hidden="true" />
          <span className="m-exec-plan-live-sub">{line}</span>
        </div>
      ))}
    </div>
  );
});
