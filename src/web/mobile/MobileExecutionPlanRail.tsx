import { memo, useEffect, useMemo, useState } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  MatterDocument,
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
  documents?: readonly MatterDocument[];
  onOpenDocument?: (doc: MatterDocument) => void;
}

export function resolveMobileLinkedPlanDocument(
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

export function excludeMobileLinkedPlanDocument(
  docs: readonly MatterDocument[] | undefined,
  plan?: MatterExecutionPlan,
  allDocuments?: readonly MatterDocument[],
  canOpenDocument = true,
): readonly MatterDocument[] | undefined {
  if (!docs?.length || !plan || !canOpenDocument) return docs;
  const linked = resolveMobileLinkedPlanDocument(plan, allDocuments ?? docs);
  if (!linked) return docs;
  const filtered = docs.filter((d) => d.id !== linked.id);
  return filtered.length > 0 ? filtered : undefined;
}

function compactSingleLine(raw: string, maxChars = 72): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Compact in-thread Live Plan Card for mobile turns:
 * - Shows title, progress bar, step counter, linked proposal document shortcut, and a tight
 *   3-row rolling window (last completed + active/blocked + next pending) on plans > 4 steps.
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
  documents,
  onOpenDocument,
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
  const linkedDoc = useMemo(() => resolveMobileLinkedPlanDocument(plan, documents), [plan, documents]);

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
    const effectiveTotal = Math.max(1, steps.length - skipped);
    const rawPct = Math.round((done / effectiveTotal) * 100);
    const progressPct = live && rawPct === 0 && inProgress > 0 ? 8 : Math.min(100, Math.max(0, rawPct));
    const allDone = steps.length > 0 && !live && !incomplete && blocked === 0 && remaining === 0 && inProgress === 0;
    return { done, inProgress, remaining, blocked, skipped, total: steps.length, focusIndex, progressPct, allDone };
  }, [steps, live, incomplete]);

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
  const tone = isWarnTone ? "warn" : stats.allDone ? "done" : live ? "live" : "neutral";
  const cardExpanded = cardExpandedOverride !== null ? cardExpandedOverride : (live || isWarnTone);
  const planTitle = plan?.title?.trim() || "";
  const activeStepId = stats.focusIndex >= 0 ? steps[stats.focusIndex]?.id : undefined;

  return (
    <div
      className="m-exec-plan-rail"
      data-live={live || undefined}
      data-collapsed={(!cardExpanded) || undefined}
      data-tone={tone}
      role="region"
      aria-label={planTitle || tr("任务执行进度", "Execution progress")}
    >
      <div className="m-exec-plan-head">
        {live ? (
          <span className="m-autowork-dot" aria-hidden="true" />
        ) : (
          <span className="m-exec-plan-status-icon" data-tone={tone} aria-hidden="true">
            {isWarnTone ? "!" : "✓"}
          </span>
        )}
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
        {live && stats.remaining > 0 && (
          <span className="m-exec-plan-rem">
            {tr("还差 {n} 步", "{n} left", { n: stats.remaining })}
          </span>
        )}
        <span className="m-exec-plan-head-end">
          {linkedDoc && onOpenDocument && (
            <button
              type="button"
              className="m-exec-plan-doc-link"
              onClick={() => onOpenDocument(linkedDoc)}
            >
              {tr("方案 v{rev} →", "Proposal v{rev} →", { rev: linkedDoc.currentRevision ?? 1 })}
            </button>
          )}
          {!live && !isWarnTone ? (
            <button
              type="button"
              className="m-exec-plan-toggle"
              aria-expanded={cardExpanded}
              onClick={() => setCardExpandedOverride(!cardExpanded)}
            >
              {cardExpanded ? tr("收起 ▴", "Less ▴") : tr("展开 ▾", "Steps ▾")}
            </button>
          ) : canToggleAll ? (
            <button
              type="button"
              className="m-exec-plan-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? tr("收起 ▴", "Less ▴") : tr("全部 ▾", "All ▾")}
            </button>
          ) : null}
        </span>
      </div>

      {cardExpanded && (
        <>
          <div className="m-exec-plan-bar-track" aria-hidden="true">
            <div
              className="m-exec-plan-bar-fill"
              data-tone={tone}
              style={{ width: `${stats.progressPct}%` }}
            />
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
              const showLiveSub = live && step.id === activeStepId && liveTargetLines.length > 0;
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
        </>
      )}
    </div>
  );
});
