import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { ActiveAsyncCommandSummary } from "../../packages/agent/protocol.ts";
import type { ResolvedContextActionContribution } from "../../packages/agent/plugins/types.ts";
import {
  buildAsyncCommandDockSummary,
  formatAsyncByteSize,
  formatAsyncElapsed,
  formatAsyncTimeoutLimit,
  type AsyncCommandInspectSnapshot,
} from "../shared/async-command-presentation";
import { useI18n } from "../shared/i18n";

export interface ActiveAsyncCommandDockProps {
  commands: readonly ActiveAsyncCommandSummary[];
  className?: string;
  partnerName?: string;
  onCancelCommand: (jobId: string) => Promise<void> | void;
  onFetchStatus?: (jobId: string) => Promise<AsyncCommandInspectSnapshot | null>;
  pluginActions?: readonly ResolvedContextActionContribution[];
  onTriggerPluginAction?: (action: ResolvedContextActionContribution, cmd: ActiveAsyncCommandSummary) => void;
}

export const ActiveAsyncCommandDock = memo(function ActiveAsyncCommandDock({
  commands,
  className,
  partnerName,
  onCancelCommand,
  onFetchStatus,
  pluginActions,
  onTriggerPluginAction,
}: ActiveAsyncCommandDockProps) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [copiedPathId, setCopiedPathId] = useState<string | null>(null);
  const [detailsByJob, setDetailsByJob] = useState<Record<string, AsyncCommandInspectSnapshot>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);

  const activeJobIdsKey = useMemo(
    () => commands.map((c) => c.jobId).join(","),
    [commands],
  );

  // Tick elapsed time once per second only while active commands are visible.
  useEffect(() => {
    if (commands.length === 0) {
      setExpanded(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [commands.length]);

  const refreshDetails = useCallback(async () => {
    if (!onFetchStatus || commands.length === 0) return;
    setLoadingDetails(true);
    try {
      const results = await Promise.all(
        commands.map(async (cmd) => {
          try {
            const snap = await onFetchStatus(cmd.jobId);
            return snap ? ([cmd.jobId, snap] as const) : null;
          } catch {
            return null;
          }
        }),
      );
      setDetailsByJob((prev) => {
        const next: Record<string, AsyncCommandInspectSnapshot> = {};
        for (const cmd of commands) {
          if (prev[cmd.jobId]) next[cmd.jobId] = prev[cmd.jobId]!;
        }
        for (const item of results) {
          if (item) next[item[0]] = item[1];
        }
        return next;
      });
    } finally {
      setLoadingDetails(false);
    }
  }, [commands, onFetchStatus]);

  // Fetch live log tails only when expanded, and poll gently while open.
  useEffect(() => {
    if (!expanded || commands.length === 0 || !onFetchStatus) return;
    void refreshDetails();
    const timer = window.setInterval(() => {
      void refreshDetails();
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [expanded, activeJobIdsKey, commands.length, onFetchStatus, refreshDetails]);

  const handleCancel = useCallback(async (jobId: string) => {
    if (cancellingIds[jobId]) return;
    setCancellingIds((prev) => ({ ...prev, [jobId]: true }));
    try {
      await onCancelCommand(jobId);
    } finally {
      setCancellingIds((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }, [cancellingIds, onCancelCommand]);

  const handleCopyLogPath = useCallback(async (jobId: string, logPath: string) => {
    try {
      await navigator.clipboard.writeText(logPath);
      setCopiedPathId(jobId);
      window.setTimeout(() => {
        setCopiedPathId((curr) => (curr === jobId ? null : curr));
      }, 1_500);
    } catch { /* ignore clipboard failure */ }
  }, []);

  if (commands.length === 0) return null;

  const summary = buildAsyncCommandDockSummary(commands, partnerName);
  const singleCommand = commands.length === 1 ? commands[0] : undefined;
  const elapsedLabel = formatAsyncElapsed(nowMs - summary.oldestStartedAt);

  return (
    <section
      className={`pp-async-cmd-dock${className ? ` ${className}` : ""}`}
      data-expanded={expanded || undefined}
      aria-label={tr("后台异步命令执行状态", "Background async command status")}
      role="status"
      aria-live="polite"
    >
      <div className="pp-async-cmd-bar">
        <button
          type="button"
          className="pp-async-cmd-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          title={singleCommand
            ? tr("{label}（{jobId}）", "{label} ({jobId})", { label: singleCommand.label, jobId: singleCommand.jobId })
            : summary.headline}
        >
          <span className="pp-async-cmd-dot" aria-hidden="true" />
          <span className="pp-async-cmd-headline">{summary.headline}</span>
          <span className="pp-async-cmd-wake-chip" data-wake={summary.wakeCount > 0 ? "auto" : "manual"}>
            {summary.wakeBadge}
          </span>
          <span className="pp-async-cmd-elapsed pp-mono">{tr("已运行 {elapsed}", "Running {elapsed}", { elapsed: elapsedLabel })}</span>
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
          {singleCommand && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              data-destructive=""
              disabled={Boolean(cancellingIds[singleCommand.jobId])}
              onClick={() => { void handleCancel(singleCommand.jobId); }}
            >
              {cancellingIds[singleCommand.jobId] ? tr("取消中…", "Cancelling…") : tr("取消", "Cancel")}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="pp-async-cmd-drawer">
          {commands.map((cmd) => {
            const detail = detailsByJob[cmd.jobId];
            const itemElapsed = formatAsyncElapsed(nowMs - cmd.startedAt);
            const timeoutLabel = formatAsyncTimeoutLimit(cmd.timeoutSec);
            const outputBytes = detail?.outputBytes ?? cmd.outputBytes;
            const tailOutput = detail?.tailOutput?.trim() ?? "";
            const isCancelling = Boolean(cancellingIds[cmd.jobId]);
            return (
              <div key={cmd.jobId} className="pp-async-cmd-item">
                <div className="pp-async-cmd-item-head">
                  <div className="pp-async-cmd-item-title-wrap">
                    <strong className="pp-async-cmd-item-label">{cmd.label}</strong>
                    <code className="pp-async-cmd-id">{cmd.jobId}</code>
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
                    {commands.length > 1 && (
                      <button
                        type="button"
                        className="pp-async-cmd-btn"
                        data-destructive=""
                        disabled={isCancelling}
                        onClick={() => { void handleCancel(cmd.jobId); }}
                      >
                        {isCancelling ? tr("取消中…", "Cancelling…") : tr("取消", "Cancel")}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pp-async-cmd-item-plan">
                  {cmd.wakeOnComplete
                    ? (cmd.wakeNote
                        ? tr(
                            "命令结束或异常退出后将自动唤醒 {partner} 继续推进（{note}）。",
                            "Will automatically wake {partner} to continue when the command finishes or exits with an error ({note}).",
                            { partner: partnerName?.trim() || tr("伙伴", "Partner"), note: cmd.wakeNote },
                          )
                        : tr(
                            "命令结束或异常退出后将自动唤醒 {partner} 继续推进。",
                            "Will automatically wake {partner} to continue when the command finishes or exits with an error.",
                            { partner: partnerName?.trim() || tr("伙伴", "Partner") },
                          ))
                    : tr(
                        "仅在宿主后台执行，完成后不会自动唤醒伙伴。",
                        "Running in the host background only; will not automatically wake the Partner when done.",
                      )}
                </div>

                <div className="pp-async-cmd-meta-row">
                  <code className="pp-async-cmd-command" title={cmd.command}>{cmd.command}</code>
                </div>

                <div className="pp-async-cmd-log-head">
                  <span className="pp-async-cmd-log-meta">
                    {tr("实时输出（{size}）", "Live output ({size})", { size: formatAsyncByteSize(outputBytes) })}
                  </span>
                  <div className="pp-async-cmd-log-actions">
                    {onFetchStatus && (
                      <button
                        type="button"
                        className="pp-async-cmd-link-btn"
                        disabled={loadingDetails}
                        onClick={() => { void refreshDetails(); }}
                      >
                        {loadingDetails ? tr("刷新中…", "Refreshing…") : tr("刷新输出", "Refresh output")}
                      </button>
                    )}
                    {pluginActions && pluginActions.length > 0 && onTriggerPluginAction && pluginActions.map((act) => (
                      <button
                        key={`${act.pluginSlug}:${act.actionId}`}
                        type="button"
                        className="kl-plugin-ctx-btn"
                        data-tone={act.tone}
                        onClick={() => onTriggerPluginAction(act, cmd)}
                      >
                        {act.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="pp-async-cmd-link-btn"
                      onClick={() => { void handleCopyLogPath(cmd.jobId, cmd.logPath); }}
                    >
                      {copiedPathId === cmd.jobId ? tr("已复制日志路径", "Log path copied") : tr("复制日志路径", "Copy log path")}
                    </button>
                  </div>
                </div>
                <pre className="pp-async-cmd-log-tail">
                  {tailOutput || (loadingDetails
                    ? tr("正在读取实时输出…", "Loading live output…")
                    : tr("暂未产生标准输出，仍在后台运行中…", "No standard output yet; still running in the background…"))}
                </pre>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
