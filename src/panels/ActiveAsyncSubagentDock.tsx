import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActiveAsyncSubagentSummary,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { formatElapsedDuration } from "../../packages/agent/execution-trace.ts";
import {
  formatAsyncElapsed,
  formatAsyncTimeoutLimit,
} from "../shared/async-command-presentation";
import {
  buildAsyncSubagentDockSummary,
  type AsyncSubagentInspectSnapshot,
} from "../shared/async-subagent-presentation";
import { useI18n } from "../shared/i18n";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";

export interface ActiveAsyncSubagentDockProps {
  subagents: readonly ActiveAsyncSubagentSummary[];
  className?: string;
  onCancelSubagent: (jobId: string) => Promise<void> | void;
  onFetchStatus?: (jobId: string) => Promise<AsyncSubagentInspectSnapshot | null>;
}

function makeProviderStub(sub: Pick<ActiveAsyncSubagentSummary, "providerId" | "providerName" | "providerPreset">): RuntimeProviderRecord {
  return {
    id: sub.providerId,
    name: sub.providerName,
    preset: (sub.providerPreset as RuntimeProviderRecord["preset"]) ?? undefined,
    kind: "cli_process",
    command: "",
    available: true,
  } as RuntimeProviderRecord;
}

export const ActiveAsyncSubagentDock = memo(function ActiveAsyncSubagentDock({
  subagents,
  className,
  onCancelSubagent,
  onFetchStatus,
}: ActiveAsyncSubagentDockProps) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [detailsByJob, setDetailsByJob] = useState<Record<string, AsyncSubagentInspectSnapshot>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);
  const refreshSeqRef = useRef(0);
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  const onFetchStatusRef = useRef(onFetchStatus);
  onFetchStatusRef.current = onFetchStatus;
  const hasFetchStatus = Boolean(onFetchStatus);

  const activeJobIdsKey = useMemo(
    () => subagents.map((s) => s.jobId).join(","),
    [subagents],
  );

  useEffect(() => {
    if (subagents.length === 0) {
      setExpanded(false);
      refreshSeqRef.current += 1;
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [subagents.length]);

  const refreshDetails = useCallback(async () => {
    const fetchStatus = onFetchStatusRef.current;
    const currentList = subagentsRef.current;
    if (!fetchStatus || currentList.length === 0) return;
    const seq = ++refreshSeqRef.current;
    setLoadingDetails(true);
    try {
      const results = await Promise.all(
        currentList.map(async (sub) => {
          try {
            const snap = await fetchStatus(sub.jobId);
            return snap ? ([sub.jobId, snap] as const) : null;
          } catch {
            return null;
          }
        }),
      );
      if (seq !== refreshSeqRef.current) return;
      const liveIds = new Set(subagentsRef.current.map((s) => s.jobId));
      setDetailsByJob((prev) => {
        const next: Record<string, AsyncSubagentInspectSnapshot> = {};
        for (const id of liveIds) {
          if (prev[id]) next[id] = prev[id]!;
        }
        for (const item of results) {
          if (item && liveIds.has(item[0])) next[item[0]] = item[1];
        }
        return next;
      });
    } finally {
      if (seq === refreshSeqRef.current) {
        setLoadingDetails(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!expanded || !activeJobIdsKey || !hasFetchStatus) return;
    void refreshDetails();
    const timer = window.setInterval(() => {
      void refreshDetails();
    }, 2_500);
    return () => {
      refreshSeqRef.current += 1;
      window.clearInterval(timer);
    };
  }, [expanded, activeJobIdsKey, hasFetchStatus, refreshDetails]);

  const handleCancel = useCallback(async (jobId: string) => {
    if (cancellingIds[jobId]) return;
    setCancellingIds((prev) => ({ ...prev, [jobId]: true }));
    try {
      await onCancelSubagent(jobId);
    } finally {
      setCancellingIds((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }, [cancellingIds, onCancelSubagent]);

  if (subagents.length === 0) return null;

  const summary = buildAsyncSubagentDockSummary(subagents);
  const singleSubagent = subagents.length === 1 ? subagents[0] : undefined;
  const elapsedLabel = formatAsyncElapsed(nowMs - summary.oldestStartedAt);

  return (
    <section
      className={`pp-async-cmd-dock pp-async-subagent-dock${className ? ` ${className}` : ""}`}
      data-expanded={expanded || undefined}
      aria-label={tr("跨引擎异步子代理执行状态", "Async sub-agent execution status")}
      role="status"
      aria-live="polite"
    >
      <div className="pp-async-cmd-bar">
        <button
          type="button"
          className="pp-async-cmd-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          title={singleSubagent
            ? tr("{engine} · {title}（{jobId}）", "{engine} · {title} ({jobId})", {
                engine: singleSubagent.providerName,
                title: singleSubagent.title,
                jobId: singleSubagent.jobId,
              })
            : summary.headline}
        >
          <span className="pp-async-cmd-dot pp-async-subagent-dot" aria-hidden="true" />
          {singleSubagent && (
            <span className="pp-async-subagent-engine-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={makeProviderStub(singleSubagent)} size={13} />
            </span>
          )}
          <span className="pp-async-cmd-headline">{summary.headline}</span>
          {singleSubagent?.readOnly && (
            <span className="pp-async-subagent-pill">{tr("只读", "Read-only")}</span>
          )}
          {singleSubagent?.detachedFromSync && (
            <span className="pp-async-subagent-pill">{tr("已转后台", "Detached")}</span>
          )}
          <span
            className="pp-async-cmd-wake-chip pp-async-subagent-chip"
            data-wake={summary.wakeCount > 0 ? "auto" : "manual"}
          >
            {summary.wakeBadge}
          </span>
          <span className="pp-async-cmd-elapsed pp-mono">
            {summary.totalSteps > 0
              ? tr("{steps} 步 · {elapsed}", "{steps} steps · {elapsed}", {
                  steps: summary.totalSteps,
                  elapsed: elapsedLabel,
                })
              : tr("已运行 {elapsed}", "Running {elapsed}", { elapsed: elapsedLabel })}
          </span>
        </button>

        <div className="pp-async-cmd-bar-actions">
          <button
            type="button"
            className="pp-async-cmd-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            <span>{expanded ? tr("收起", "Collapse") : tr("详情", "Details")}</span>
            <svg
              className="pp-async-cmd-chev"
              data-open={expanded || undefined}
              width="11"
              height="11"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m3 4.5 3 3 3-3" />
            </svg>
          </button>
          {singleSubagent && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              data-destructive=""
              disabled={Boolean(cancellingIds[singleSubagent.jobId])}
              onClick={() => { void handleCancel(singleSubagent.jobId); }}
            >
              {cancellingIds[singleSubagent.jobId] ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="pp-async-cmd-drawer">
          {subagents.map((sub) => {
            const detail = detailsByJob[sub.jobId];
            const itemElapsed = formatAsyncElapsed(nowMs - sub.startedAt);
            const timeoutLabel = formatAsyncTimeoutLimit(sub.timeoutSec);
            const steps = (detail?.steps && detail.steps.length > 0 ? detail.steps : sub.steps) ?? [];
            const activeLabel = detail?.activeLabel ?? sub.activeLabel;
            const modelLabel = (detail?.model ?? sub.model) ? formatCompactModelLabel((detail?.model ?? sub.model)!) : "";
            const stepCount = Math.max(detail?.stepCount ?? 0, sub.stepCount ?? 0, steps.length);
            const isCancelling = Boolean(cancellingIds[sub.jobId]);

            return (
              <div key={sub.jobId} className="pp-async-cmd-item">
                <div className="pp-async-cmd-item-head">
                  <div className="pp-async-cmd-item-title-wrap">
                    <span className="pp-async-subagent-engine-icon" aria-hidden="true">
                      <RuntimeEngineIcon provider={makeProviderStub(sub)} size={13} />
                    </span>
                    <strong className="pp-async-cmd-item-label">
                      {sub.providerName} · {sub.title}
                    </strong>
                    {modelLabel && <span className="pp-async-subagent-pill">{modelLabel}</span>}
                    {sub.readOnly && <span className="pp-async-subagent-pill">{tr("只读", "Read-only")}</span>}
                    {sub.detachedFromSync && (
                      <span className="pp-async-subagent-pill">{tr("自动转后台", "Auto-detached")}</span>
                    )}
                    <code className="pp-async-cmd-id">{sub.jobId}</code>
                  </div>
                  <div className="pp-async-cmd-item-meta">
                    <span className="pp-mono">
                      {timeoutLabel
                        ? tr("已运行 {elapsed} / 上限 {limit}", "Running {elapsed} / limit {limit}", {
                            elapsed: itemElapsed,
                            limit: timeoutLabel,
                          })
                        : tr("已运行 {elapsed}", "Running {elapsed}", { elapsed: itemElapsed })}
                    </span>
                    {subagents.length > 1 && (
                      <button
                        type="button"
                        className="pp-async-cmd-btn"
                        data-destructive=""
                        disabled={isCancelling}
                        onClick={() => { void handleCancel(sub.jobId); }}
                      >
                        {isCancelling ? tr("停止中…", "Stopping…") : tr("停止", "Stop")}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pp-async-cmd-item-plan">
                  {sub.wakeOnComplete
                    ? (sub.wakeNote
                        ? tr(
                            "子代理结束后将自动唤醒当前主模型继续推进（主对话模型保持不变；{note}）。",
                            "Will automatically wake the locked main model when finished ({note}).",
                            { note: sub.wakeNote },
                          )
                        : tr(
                            "子代理结束后将自动唤醒当前主模型继续推进（主对话模型保持不变）。",
                            "Will automatically wake the locked main model when finished.",
                          ))
                    : tr(
                        "仅在独立后台节点运行，完成后不自动唤醒。",
                        "Running in an independent background node; will not auto-wake when done.",
                      )}
                </div>

                {activeLabel && (
                  <div className="pp-async-cmd-meta-row">
                    <code className="pp-async-cmd-command" title={activeLabel}>{activeLabel}</code>
                  </div>
                )}

                <div className="pp-async-cmd-log-head">
                  <span className="pp-async-cmd-log-meta">
                    {stepCount > 0
                      ? tr("实时执行步骤（共 {count} 步）", "Live steps ({count})", { count: stepCount })
                      : tr("实时执行步骤", "Live steps")}
                  </span>
                  <div className="pp-async-cmd-log-actions">
                    {onFetchStatus && (
                      <button
                        type="button"
                        className="pp-async-cmd-link-btn"
                        disabled={loadingDetails}
                        onClick={() => { void refreshDetails(); }}
                      >
                        {loadingDetails ? tr("刷新中…", "Refreshing…") : tr("刷新进展", "Refresh")}
                      </button>
                    )}
                  </div>
                </div>

                {steps.length > 0 ? (
                  <ul className="pp-subagent-step-list pp-async-subagent-dock-steps" role="list">
                    {steps.map((step) => {
                      const stepMs = step.finishedAt && step.finishedAt >= step.startedAt
                        ? step.finishedAt - step.startedAt
                        : (step.status === "running" ? Math.max(0, nowMs - step.startedAt) : undefined);
                      const stepDur = stepMs !== undefined && stepMs >= 1_000
                        ? formatElapsedDuration(Math.max(1, Math.round(stepMs / 1_000)), tr)
                        : undefined;
                      return (
                        <li key={step.id} className="pp-subagent-subitem" data-status={step.status} data-kind={step.kind}>
                          <span className="pp-subagent-subitem-mark" aria-hidden="true">
                            {step.status === "running" ? "●" : step.status === "failed" ? "×" : "✓"}
                          </span>
                          <span className="pp-subagent-subitem-label">{step.label}</span>
                          {stepDur && <span className="pp-subagent-subitem-dur">{stepDur}</span>}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="pp-async-subagent-empty">
                    {loadingDetails
                      ? tr("正在读取子代理实时步骤…", "Loading live sub-agent steps…")
                      : tr("子代理已启动，正在初始化检查…", "Sub-agent started and initializing…")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
