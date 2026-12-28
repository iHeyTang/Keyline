import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveWakeupWatchSummary,
  AgentProfile,
  Artifact,
} from "../../../packages/agent/protocol.ts";
import {
  buildAsyncCommandDockSummary,
  formatAsyncByteSize,
  formatAsyncElapsed,
  formatAsyncTimeoutLimit,
  type AsyncCommandInspectSnapshot,
} from "../../shared/async-command-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { MatterQueuedFollowupItem } from "../../shared/matter-queue-dock.ts";
import {
  buildWakeupWatchDockSummary,
  formatWakeupAgoLabel,
  formatWakeupConvergenceLabel,
  formatWakeupDurationBrief,
  formatWakeupKindShortLabel,
  formatWakeupNextCheckLabel,
  formatWakeupTriggerRoleLabel,
  resolveWakeupWatchTriggers,
  supportsWakeupManualCheck,
  type WakeupWatchCheckNowResponse,
} from "../../shared/wakeup-watch-presentation.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

/* ============================================================================
   1. Mobile Composer Queue Tray (1-Line Sticky Bar + Bottom Sheet)
   ============================================================================ */

export const MobileQueueTray = memo(function MobileQueueTray({
  items,
  agentsById,
  workstationOnline = true,
  busyTaskId,
  onPrioritize,
  onEditItem,
  onCancel,
  onDownloadArtifact,
}: {
  items: readonly MatterQueuedFollowupItem[];
  agentsById?: ReadonlyMap<string, AgentProfile>;
  workstationOnline?: boolean;
  busyTaskId?: string | null;
  onPrioritize?: (taskId: string) => Promise<void> | void;
  onEditItem?: (item: MatterQueuedFollowupItem) => Promise<void> | void;
  onCancel?: (taskId: string) => Promise<void> | void;
  onDownloadArtifact?: (art: Artifact) => void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (items.length === 0) setSheetOpen(false);
  }, [items.length]);

  useEffect(() => {
    setExpandedIds((prev) => {
      const activeIds = new Set(items.map((item) => item.taskId));
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, open] of Object.entries(prev)) {
        if (open && activeIds.has(id)) next[id] = true;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [items]);

  if (items.length === 0) return null;

  const isMulti = items.length > 1;
  const allSynthetic = items.every((item) => item.isSynthetic);
  const isAnyBusy = Boolean(busyTaskId);
  const firstSummary = items[0]?.displaySummary ?? "";
  const sheetSubtitle = allSynthetic
    ? tr("本轮结束后自动续跑", "Auto-resumes after current turn")
    : tr("当前轮次结束后按顺序自动执行", "Runs in order after current turn");

  return (
    <>
      <section className="m-queue-dock" aria-label={tr("待发队列", "Queued follow-ups")}>
        <button
          type="button"
          className="m-dock-status-bar"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
        >
          <span className="m-queue-dock-title">
            {tr("待发队列 ({n})", "Queued ({n})", { n: items.length })}
          </span>
          {firstSummary && <span className="m-queue-dock-hint">{firstSummary}</span>}
          <span className="m-dock-bar-action">
            <span>{tr("管理", "Manage")}</span>
            <span className="m-sys-notice-chev" aria-hidden="true">›</span>
          </span>
        </button>
      </section>

      <MobileBottomSheet
        open={sheetOpen}
        title={tr("待发队列 ({n})", "Queued Follow-ups ({n})", { n: items.length })}
        subtitle={sheetSubtitle}
        onClose={() => setSheetOpen(false)}
      >
        <div className="m-queue-dock-list is-sheet" role="list">
          {items.map((item, idx) => {
            const isBusy = busyTaskId === item.taskId;
            const isExpanded = Boolean(expandedIds[item.taskId]);
            const interveningAgent = item.interveningAgentId
              ? agentsById?.get(item.interveningAgentId)
              : undefined;
            const canExpand = Boolean(
              isExpanded
              || item.expandedDetail
              || item.displaySummary.includes("\n")
              || item.displaySummary.length > 32,
            );
            const fallbackNames = item.attachments.length === 0 ? item.attachmentNames : [];

            return (
              <div
                key={item.taskId}
                className="m-queue-dock-item"
                role="listitem"
                data-expanded={isExpanded || undefined}
                data-busy={isBusy || undefined}
              >
                <div className="m-queue-dock-row">
                  {isMulti && <span className="m-queue-dock-idx">{idx + 1}</span>}
                  {item.sourceBadge && (
                    <span
                      className={`m-pill ${
                        item.sourceBadge.tone === "warn"
                          ? "is-warn"
                          : item.sourceBadge.tone === "accent"
                            ? "is-accent"
                            : "is-muted"
                      }`}
                    >
                      {item.sourceBadge.label}
                    </span>
                  )}
                  {interveningAgent && (
                    <span className="m-pill is-info">@{interveningAgent.name}</span>
                  )}
                  <button
                    type="button"
                    className="m-queue-dock-text-btn"
                    aria-expanded={canExpand ? isExpanded : undefined}
                    onClick={() => canExpand && setExpandedIds((prev) => ({ ...prev, [item.taskId]: !prev[item.taskId] }))}
                  >
                    <span className="m-queue-dock-text">{item.displaySummary}</span>
                  </button>
                  {item.metaHint && <span className="m-queue-dock-meta">{item.metaHint}</span>}
                </div>

                {(item.attachments.length > 0 || fallbackNames.length > 0) && (
                  <div className="m-queue-dock-atts">
                    {item.attachments.map((att) => (
                      <button
                        key={att.id}
                        type="button"
                        className="m-att-chip"
                        disabled={!workstationOnline || !onDownloadArtifact}
                        onClick={() => onDownloadArtifact?.(att)}
                      >
                        <span>📎 {att.name}</span>
                      </button>
                    ))}
                    {fallbackNames.map((name, i) => (
                      <span key={`${name}-${i}`} className="m-att-chip is-static">
                        <span>📎 {name}</span>
                      </span>
                    ))}
                  </div>
                )}

                {isExpanded && item.expandedDetail && (
                  <div className="m-queue-dock-detail">{item.expandedDetail}</div>
                )}

                {(onPrioritize || (onEditItem && item.canRestoreToComposer) || onCancel) && (
                  <div className="m-queue-dock-actions is-sheet">
                    {onPrioritize && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-accent is-sheet"
                        disabled={!workstationOnline || isAnyBusy}
                        onClick={() => { void onPrioritize(item.taskId); }}
                      >
                        {isBusy
                          ? tr("切换中…", "Switching…")
                          : item.isSynthetic
                            ? tr("立即续跑", "Run now")
                            : tr("立即发送", "Send now")}
                      </button>
                    )}
                    {onEditItem && item.canRestoreToComposer && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-sheet"
                        disabled={!workstationOnline || isAnyBusy}
                        onClick={() => {
                          setSheetOpen(false);
                          void onEditItem(item);
                        }}
                      >
                        {tr("回填编辑", "Edit")}
                      </button>
                    )}
                    {onCancel && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-danger is-sheet"
                        disabled={!workstationOnline || isAnyBusy}
                        onClick={() => { void onCancel(item.taskId); }}
                      >
                        {item.isSynthetic ? tr("取消续跑", "Dismiss") : tr("取消排队", "Remove")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
});

/* ============================================================================
   2. Mobile Active Async Command Dock (1-Line Sticky Bar + Tall Live-Log Sheet)
   ============================================================================ */

export const MobileAsyncCommandDock = memo(function MobileAsyncCommandDock({
  commands,
  partnerName,
  workstationOnline = true,
  onFetchStatus,
  onCancelCommand,
}: {
  commands: readonly ActiveAsyncCommandSummary[];
  partnerName?: string;
  workstationOnline?: boolean;
  onFetchStatus?: (jobId: string) => Promise<AsyncCommandInspectSnapshot | null>;
  onCancelCommand?: (jobId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [detailsByJob, setDetailsByJob] = useState<Record<string, AsyncCommandInspectSnapshot>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);

  const activeJobIdsKey = useMemo(
    () => commands.map((c) => c.jobId).join(","),
    [commands],
  );

  useEffect(() => {
    if (commands.length === 0) {
      setSheetOpen(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [commands.length]);

  const refreshDetails = useCallback(async () => {
    if (!onFetchStatus || !workstationOnline || commands.length === 0) return;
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
  }, [commands, onFetchStatus, workstationOnline]);

  useEffect(() => {
    if (!sheetOpen || !workstationOnline || commands.length === 0 || !onFetchStatus) return;
    void refreshDetails();
    const timer = window.setInterval(() => {
      void refreshDetails();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [sheetOpen, workstationOnline, activeJobIdsKey, commands.length, onFetchStatus, refreshDetails]);

  const handleCancel = useCallback(async (jobId: string) => {
    if (!onCancelCommand || cancellingIds[jobId]) return;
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

  if (commands.length === 0) return null;

  const summary = buildAsyncCommandDockSummary(commands, partnerName);
  const elapsedLabel = formatAsyncElapsed(nowMs - summary.oldestStartedAt);

  return (
    <>
      <section
        className="m-live-dock is-async-cmd"
        role="status"
        aria-label={tr("后台异步命令执行状态", "Background async command status")}
      >
        <button
          type="button"
          className="m-dock-status-bar"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
        >
          <span className="m-live-dot is-busy" aria-hidden="true" />
          <span className="m-live-dock-headline">{summary.headline}</span>
          <span className="m-live-dock-elapsed">{elapsedLabel}</span>
          <span className="m-dock-bar-action">
            <span>{tr("查看日志", "Logs")}</span>
            <span className="m-sys-notice-chev" aria-hidden="true">›</span>
          </span>
        </button>
      </section>

      <MobileBottomSheet
        open={sheetOpen}
        tall
        title={tr("后台命令运行中", "Running Background Commands")}
        subtitle={`${summary.wakeBadge} · ${tr("已运行 {elapsed}", "Running {elapsed}", { elapsed: elapsedLabel })}`}
        onClose={() => setSheetOpen(false)}
      >
        <div className="m-live-dock-sheet-list">
          {commands.map((cmd) => {
            const detail = detailsByJob[cmd.jobId];
            const itemElapsed = formatAsyncElapsed(nowMs - cmd.startedAt);
            const timeoutLabel = cmd.timeoutSec ? formatAsyncTimeoutLimit(cmd.timeoutSec) : "";
            const outputBytes = detail?.outputBytes ?? cmd.outputBytes ?? 0;
            const tailOutput = detail?.tailOutput?.trim() ?? "";
            const isCancelling = Boolean(cancellingIds[cmd.jobId]);

            return (
              <div key={cmd.jobId} className="m-live-dock-item">
                <div className="m-live-dock-item-head">
                  <strong className="m-live-dock-item-title">{cmd.label}</strong>
                  <span className="m-live-dock-item-meta">
                    {timeoutLabel
                      ? tr("{elapsed} / 上限 {limit}", "{elapsed} / limit {limit}", { elapsed: itemElapsed, limit: timeoutLabel })
                      : itemElapsed}
                  </span>
                </div>

                {cmd.command && (
                  <code className="m-live-dock-code">{cmd.command}</code>
                )}

                <div className="m-live-dock-item-foot">
                  <span className="m-live-dock-item-meta">
                    {tr("输出 {size}", "Output {size}", { size: formatAsyncByteSize(outputBytes) })}
                  </span>
                </div>

                <pre className="m-live-dock-log is-sheet">
                  {tailOutput || (loadingDetails
                    ? tr("正在读取实时输出…", "Loading live output…")
                    : tr("暂未产生输出，仍在宿主后台运行…", "No output yet; still running in background…"))}
                </pre>

                <div className="m-queue-dock-actions is-sheet">
                  {onFetchStatus && (
                    <button
                      type="button"
                      className="m-dock-chip-btn is-sheet"
                      disabled={!workstationOnline || loadingDetails}
                      onClick={() => { void refreshDetails(); }}
                    >
                      {loadingDetails ? tr("刷新中…", "Refreshing…") : tr("刷新日志", "Refresh log")}
                    </button>
                  )}
                  {onCancelCommand && (
                    <button
                      type="button"
                      className="m-dock-chip-btn is-danger is-sheet"
                      disabled={!workstationOnline || isCancelling}
                      onClick={() => { void handleCancel(cmd.jobId); }}
                    >
                      {isCancelling ? tr("取消中…", "Cancelling…") : tr("终止后台命令", "Cancel Command")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
});

/* ============================================================================
   3. Mobile Active Wakeup Watch Dock (1-Line Sticky Bar + Bottom Sheet)
   ============================================================================ */

export const MobileWakeupWatchDock = memo(function MobileWakeupWatchDock({
  watches,
  workstationOnline = true,
  onCheckWatchNow,
  onTriggerWatchNow,
  onCancelWatch,
}: {
  watches: readonly ActiveWakeupWatchSummary[];
  partnerName?: string;
  workstationOnline?: boolean;
  onCheckWatchNow?: (watchId: string, triggerId?: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWatchNow?: (watchId: string) => Promise<void> | void;
  onCancelWatch?: (watchId: string, triggerId?: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const activeWatches = useMemo(
    () => watches.filter((w) => w.status === "active"),
    [watches],
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [openTechnical, setOpenTechnical] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyCheck, setBusyCheck] = useState<Record<string, boolean>>({});
  const [busyTrigger, setBusyTrigger] = useState<Record<string, boolean>>({});
  const [busyCancel, setBusyCancel] = useState<Record<string, boolean>>({});
  const [lastManualNote, setLastManualNote] = useState<Record<string, string>>({});

  useEffect(() => {
    if (activeWatches.length === 0) {
      setSheetOpen(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [activeWatches.length]);

  const handleCheckNow = useCallback(async (watchId: string, triggerId?: string) => {
    const key = triggerId ? `${watchId}:${triggerId}` : watchId;
    if (!onCheckWatchNow || busyCheck[key]) return;
    setBusyCheck((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await onCheckWatchNow(watchId, triggerId);
      if (res?.summary) {
        setLastManualNote((prev) => ({ ...prev, [key]: res.summary }));
      }
    } finally {
      setBusyCheck((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, [busyCheck, onCheckWatchNow]);

  const handleTriggerNow = useCallback(async (watchId: string) => {
    if (!onTriggerWatchNow || busyTrigger[watchId]) return;
    setBusyTrigger((prev) => ({ ...prev, [watchId]: true }));
    try {
      await onTriggerWatchNow(watchId);
    } finally {
      setBusyTrigger((prev) => {
        const next = { ...prev };
        delete next[watchId];
        return next;
      });
    }
  }, [busyTrigger, onTriggerWatchNow]);

  const handleCancel = useCallback(async (watchId: string, triggerId?: string) => {
    const key = triggerId ? `${watchId}:${triggerId}` : watchId;
    if (!onCancelWatch || busyCancel[key]) return;
    setBusyCancel((prev) => ({ ...prev, [key]: true }));
    try {
      await onCancelWatch(watchId, triggerId);
    } finally {
      setBusyCancel((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, [busyCancel, onCancelWatch]);

  const handleCopySignal = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === key ? null : curr));
      }, 1_500);
    } catch { /* ignore clipboard errors */ }
  }, []);

  if (activeWatches.length === 0) return null;

  const summary = buildWakeupWatchDockSummary(activeWatches);
  const nextLabel = summary.soonestNextCheckAt
    ? formatWakeupNextCheckLabel(summary.soonestNextCheckAt, nowMs)
    : tr("已等待 {duration}", "Waited {duration}", {
        duration: formatWakeupDurationBrief(nowMs - summary.oldestCreatedAt),
      });

  const renderMobileTechnicalDetails = (
    w: ActiveWakeupWatchSummary,
    displayTriggers: ReturnType<typeof resolveWakeupWatchTriggers>,
  ) => {
    const hasDetails = Boolean(
      w.wakePrompt?.trim()
      || displayTriggers.some((t) => t.configSummary || t.signalUrl || t.branchHint || t.lastOutputPreview),
    );
    if (!hasDetails) return null;
    const opened = Boolean(openTechnical[w.watchId]);

    return (
      <div className="m-wakeup-tech-wrap">
        <button
          type="button"
          className="m-wakeup-tech-toggle"
          aria-expanded={opened}
          onClick={() => setOpenTechnical((prev) => ({ ...prev, [w.watchId]: !prev[w.watchId] }))}
        >
          <span>{opened ? "▾" : "▸"}</span>
          <span>
            {opened
              ? tr("收起续跑指令与规则配置", "Hide instructions & config")
              : tr("查看续跑指令与规则配置", "Instructions & rule config")}
          </span>
        </button>

        {opened && (
          <div className="m-wakeup-tech-panel">
            <div className="m-wakeup-tech-section">
              <div className="m-live-dock-item-meta">
                {w.wakePrompt?.trim() ? tr("命中后续跑指令", "Wake instructions") : tr("等待单编号", "Wait ID")} · {w.watchId}
              </div>
              {w.wakePrompt?.trim() && (
                <div className="m-live-dock-status-line">{w.wakePrompt}</div>
              )}
            </div>
            {displayTriggers.map((t) => {
              const kindLabel = formatWakeupKindShortLabel(t.kind);
              const triggerTitle = t.label?.trim() || kindLabel;
              const techHeading = triggerTitle !== kindLabel ? `${triggerTitle} · ${kindLabel}` : triggerTitle;
              const showConfig = Boolean(t.configSummary && (!t.signalUrl || !t.configSummary.includes(t.signalUrl)));
              if (!showConfig && !t.signalUrl && !t.branchHint && !t.lastOutputPreview) return null;
              return (
                <div key={`mtech:${t.triggerId}`} className="m-wakeup-tech-section">
                  <div className="m-live-dock-item-meta">{techHeading}</div>
                  {showConfig && <code className="m-live-dock-code">{t.configSummary}</code>}
                  {t.signalUrl && <code className="m-live-dock-code">POST {t.signalUrl}</code>}
                  {t.branchHint && <div className="m-live-dock-status-line">{t.branchHint}</div>}
                  {t.lastOutputPreview && <pre className="m-live-dock-log">{t.lastOutputPreview}</pre>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <section
        className="m-live-dock is-wakeup-watch"
        role="status"
        aria-label={tr("长周期异步唤醒监听状态", "Long-running async wakeup watch status")}
      >
        <button
          type="button"
          className="m-dock-status-bar"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
        >
          <span className="m-live-dot is-warn" aria-hidden="true" />
          <span className="m-live-dock-headline">{summary.headline}</span>
          <span className="m-live-dock-elapsed">{nextLabel}</span>
          <span className="m-dock-bar-action">
            <span>{tr("管理", "Manage")}</span>
            <span className="m-sys-notice-chev" aria-hidden="true">›</span>
          </span>
        </button>
      </section>

      <MobileBottomSheet
        open={sheetOpen}
        title={tr("监听等待中", "Active Wakeup Watches")}
        subtitle={`${summary.modeChip} · ${nextLabel}`}
        onClose={() => setSheetOpen(false)}
      >
        <div className="m-live-dock-sheet-list">
          {activeWatches.map((w) => {
            const triggers = resolveWakeupWatchTriggers(w);
            const visibleTriggers = triggers.filter((t) => t.status === "active" || t.status === "satisfied" || t.status === "failed");
            const displayTriggers = visibleTriggers.length > 0 ? visibleTriggers : triggers;
            const activeTriggerCount = triggers.filter((t) => t.status === "active").length;
            const isMulti = displayTriggers.length > 1 || w.convergenceMode === "all";
            const ttlRemain = w.expiresAt && w.expiresAt > nowMs
              ? tr("最长还等 {duration}", "Up to {duration} left", {
                  duration: formatWakeupDurationBrief(w.expiresAt - nowMs),
                })
              : "";

            if (!isMulti) {
              const only = displayTriggers[0]!;
              const kindLabel = formatWakeupKindShortLabel(only.kind);
              const itemNext = formatWakeupNextCheckLabel(only.nextCheckAt, nowMs);
              const itemAgo = formatWakeupAgoLabel(only.lastCheckedAt, nowMs);
              const checkKey = w.triggers?.length ? `${w.watchId}:${only.triggerId}` : w.watchId;
              const canCheck = supportsWakeupManualCheck(only.kind) && Boolean(onCheckWatchNow);
              const statusText = lastManualNote[checkKey] || lastManualNote[w.watchId] || only.lastSummary || w.lastSummary || tr("等待触发中…", "Waiting for trigger…");

              return (
                <div key={w.watchId} className="m-live-dock-item">
                  <div className="m-live-dock-item-head">
                    <strong className="m-live-dock-item-title">{w.label}</strong>
                    <span className="m-wakeup-trigger-kind">{kindLabel}</span>
                  </div>

                  <div className="m-live-dock-item-meta">
                    {[
                      only.checkCount > 0
                        ? tr("已检 {count} 次", "Checked {count}x", { count: only.checkCount })
                        : (only.kind === "timer" && itemNext ? "" : tr("实时值守", "Live")),
                      itemNext,
                      ttlRemain,
                    ].filter(Boolean).join(" · ")}
                  </div>

                  <div className="m-live-dock-status-line">
                    {statusText}
                    {itemAgo ? ` · ${itemAgo}` : ""}
                    {only.lastError ? ` · ${only.lastError}` : ""}
                  </div>

                  {renderMobileTechnicalDetails(w, displayTriggers)}

                  <div className="m-queue-dock-actions is-sheet">
                    {canCheck && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-accent is-sheet"
                        disabled={!workstationOnline || Boolean(busyCheck[checkKey])}
                        onClick={() => { void handleCheckNow(w.watchId, w.triggers?.length ? only.triggerId : undefined); }}
                      >
                        {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check")}
                      </button>
                    )}
                    {only.signalUrl && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-sheet"
                        onClick={() => { void handleCopySignal(w.watchId, only.signalUrl!); }}
                      >
                        {copiedId === w.watchId ? tr("已复制", "Copied") : tr("复制回调", "Copy URL")}
                      </button>
                    )}
                    {onTriggerWatchNow && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-sheet"
                        disabled={!workstationOnline || Boolean(busyTrigger[w.watchId])}
                        onClick={() => { void handleTriggerNow(w.watchId); }}
                      >
                        {busyTrigger[w.watchId] ? tr("唤醒中…", "Waking…") : tr("立即唤醒", "Wake now")}
                      </button>
                    )}
                    {onCancelWatch && (
                      <button
                        type="button"
                        className="m-dock-chip-btn is-danger is-sheet"
                        disabled={!workstationOnline || Boolean(busyCancel[w.watchId])}
                        onClick={() => { void handleCancel(w.watchId); }}
                      >
                        {busyCancel[w.watchId] ? tr("取消中…", "Cancelling…") : tr("取消监听", "Cancel")}
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div key={w.watchId} className="m-live-dock-item">
                <div className="m-live-dock-item-head">
                  <strong className="m-live-dock-item-title">{w.label}</strong>
                  {activeWatches.length > 1 && (
                    <span className="m-wakeup-trigger-kind">
                      {tr("{count} 路触发", "{count} triggers", { count: displayTriggers.length })}
                    </span>
                  )}
                </div>

                <div className="m-live-dock-item-meta">
                  {[formatWakeupConvergenceLabel(w.convergenceMode), ttlRemain].filter(Boolean).join(" · ")}
                </div>

                <div className="m-wakeup-trigger-list">
                  {displayTriggers.map((t) => {
                    const kindLabel = formatWakeupKindShortLabel(t.kind);
                    const isSatisfied = t.status === "satisfied";
                    const showRoleBadge = isSatisfied || t.role !== "primary";
                    const roleLabel = isSatisfied ? tr("已满足", "Ready") : formatWakeupTriggerRoleLabel(t.role);
                    const checkKey = `${w.watchId}:${t.triggerId}`;
                    const itemNext = t.status === "active" ? formatWakeupNextCheckLabel(t.nextCheckAt, nowMs) : "";
                    const itemAgo = formatWakeupAgoLabel(t.lastCheckedAt, nowMs);
                    const canCheck = t.status === "active" && supportsWakeupManualCheck(t.kind) && Boolean(onCheckWatchNow);
                    const canCopy = t.status === "active" && Boolean(t.signalUrl);
                    const canDisable = t.status === "active" && activeTriggerCount > 1 && Boolean(onCancelWatch);
                    const statusText = lastManualNote[checkKey]
                      || t.lastSummary
                      || (isSatisfied ? tr("前置条件已满足", "Ready") : tr("等待触发中…", "Waiting…"));
                    const waitLabel = (w.label ?? "").trim();
                    const displayLabel = t.label?.trim() && t.label.trim() !== waitLabel
                      ? t.label.trim()
                      : kindLabel;
                    const subMeta = [
                      displayLabel !== kindLabel ? kindLabel : "",
                      t.status === "cancelled"
                        ? tr("已停用", "Disabled")
                        : t.status === "failed"
                          ? tr("异常暂停", "Failed")
                          : t.status === "satisfied"
                            ? (t.checkCount > 0 ? tr("已检 {count} 次", "Checked {count}x", { count: t.checkCount }) : "")
                            : t.checkCount > 0
                              ? tr("已检 {count} 次", "Checked {count}x", { count: t.checkCount })
                              : (t.kind === "timer" && itemNext ? "" : tr("实时值守", "Live")),
                      itemNext,
                    ].filter(Boolean).join(" · ");

                    return (
                      <div key={t.triggerId} className="m-wakeup-trigger-row">
                        <div className="m-wakeup-trigger-top">
                          <div className="m-wakeup-trigger-title-row">
                            <span className="m-wakeup-trigger-dot" data-status={t.status} data-role={t.role} aria-hidden="true" />
                            <span className="m-wakeup-trigger-title">{displayLabel}</span>
                            {showRoleBadge && (
                              <span className="m-wakeup-role-badge" data-role={t.role} data-status={t.status}>
                                {roleLabel}
                              </span>
                            )}
                          </div>
                          <div className="m-wakeup-trigger-submeta">{subMeta}</div>
                        </div>

                        <div className="m-live-dock-status-line m-wakeup-trigger-status">
                          {statusText}
                          {itemAgo ? ` · ${itemAgo}` : ""}
                          {t.lastError ? ` · ${t.lastError}` : ""}
                        </div>

                        {(canCheck || canCopy || canDisable) && (
                          <div className="m-queue-dock-actions is-sheet">
                            {canCheck && (
                              <button
                                type="button"
                                className="m-dock-chip-btn is-accent is-sheet"
                                disabled={!workstationOnline || Boolean(busyCheck[checkKey])}
                                onClick={() => { void handleCheckNow(w.watchId, t.triggerId); }}
                              >
                                {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check")}
                              </button>
                            )}
                            {canCopy && (
                              <button
                                type="button"
                                className="m-dock-chip-btn is-sheet"
                                onClick={() => { void handleCopySignal(t.triggerId, t.signalUrl!); }}
                              >
                                {copiedId === t.triggerId ? tr("已复制", "Copied") : tr("复制回调", "Copy URL")}
                              </button>
                            )}
                            {canDisable && (
                              <button
                                type="button"
                                className="m-dock-chip-btn is-danger is-sheet"
                                disabled={!workstationOnline || Boolean(busyCancel[checkKey])}
                                onClick={() => { void handleCancel(w.watchId, t.triggerId); }}
                              >
                                {busyCancel[checkKey] ? tr("停用中…", "Disabling…") : tr("停用", "Disable")}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {renderMobileTechnicalDetails(w, displayTriggers)}

                <div className="m-queue-dock-actions is-sheet">
                  {onTriggerWatchNow && (
                    <button
                      type="button"
                      className="m-dock-chip-btn is-sheet"
                      disabled={!workstationOnline || Boolean(busyTrigger[w.watchId])}
                      onClick={() => { void handleTriggerNow(w.watchId); }}
                    >
                      {busyTrigger[w.watchId] ? tr("唤醒中…", "Waking…") : tr("立即唤醒", "Wake now")}
                    </button>
                  )}
                  {onCancelWatch && (
                    <button
                      type="button"
                      className="m-dock-chip-btn is-danger is-sheet"
                      disabled={!workstationOnline || Boolean(busyCancel[w.watchId])}
                      onClick={() => { void handleCancel(w.watchId); }}
                    >
                      {busyCancel[w.watchId] ? tr("取消中…", "Cancelling…") : tr("取消等待", "Cancel wait")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
});
