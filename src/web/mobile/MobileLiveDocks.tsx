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
  formatWakeupDurationBrief,
  formatWakeupKindShortLabel,
  formatWakeupNextCheckLabel,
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
  partnerName,
  workstationOnline = true,
  onCheckWatchNow,
  onTriggerWatchNow,
  onCancelWatch,
}: {
  watches: readonly ActiveWakeupWatchSummary[];
  partnerName?: string;
  workstationOnline?: boolean;
  onCheckWatchNow?: (watchId: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWatchNow?: (watchId: string) => Promise<void> | void;
  onCancelWatch?: (watchId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const activeWatches = useMemo(
    () => watches.filter((w) => w.status === "active"),
    [watches],
  );
  const [sheetOpen, setSheetOpen] = useState(false);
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

  const handleCheckNow = useCallback(async (watchId: string) => {
    if (!onCheckWatchNow || busyCheck[watchId]) return;
    setBusyCheck((prev) => ({ ...prev, [watchId]: true }));
    try {
      const res = await onCheckWatchNow(watchId);
      if (res?.summary) {
        setLastManualNote((prev) => ({ ...prev, [watchId]: res.summary }));
      }
    } finally {
      setBusyCheck((prev) => {
        const next = { ...prev };
        delete next[watchId];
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

  const handleCancel = useCallback(async (watchId: string) => {
    if (!onCancelWatch || busyCancel[watchId]) return;
    setBusyCancel((prev) => ({ ...prev, [watchId]: true }));
    try {
      await onCancelWatch(watchId);
    } finally {
      setBusyCancel((prev) => {
        const next = { ...prev };
        delete next[watchId];
        return next;
      });
    }
  }, [busyCancel, onCancelWatch]);

  if (activeWatches.length === 0) return null;

  const summary = buildWakeupWatchDockSummary(activeWatches, partnerName);
  const nextLabel = summary.soonestNextCheckAt
    ? formatWakeupNextCheckLabel(summary.soonestNextCheckAt, nowMs)
    : tr("已等待 {duration}", "Waited {duration}", {
        duration: formatWakeupDurationBrief(nowMs - summary.oldestCreatedAt),
      });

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
            const kindLabel = formatWakeupKindShortLabel(w.kind);
            const itemNext = formatWakeupNextCheckLabel(w.nextCheckAt, nowMs);
            const itemAgo = formatWakeupAgoLabel(w.lastCheckedAt, nowMs);
            const canCheck = supportsWakeupManualCheck(w.kind) && Boolean(onCheckWatchNow);
            const statusText = lastManualNote[w.watchId] || w.lastSummary || tr("等待触发中…", "Waiting for trigger…");

            return (
              <div key={w.watchId} className="m-live-dock-item">
                <div className="m-live-dock-item-head">
                  <strong className="m-live-dock-item-title">{w.label}</strong>
                  <span className="m-pill is-purple">{kindLabel}</span>
                </div>

                {w.configSummary && (
                  <code className="m-live-dock-code">{w.configSummary}</code>
                )}

                <div className="m-live-dock-item-meta">
                  {[
                    w.checkCount > 0
                      ? tr("已检 {count} 次", "Checked {count}x", { count: w.checkCount })
                      : tr("实时值守", "Live watch"),
                    itemNext,
                    itemAgo ? tr("最近 {ago}", "Last {ago}", { ago: itemAgo }) : "",
                  ].filter(Boolean).join(" · ")}
                </div>

                <div className="m-live-dock-status-line">
                  {statusText}
                  {w.lastError ? ` · ${w.lastError}` : ""}
                </div>

                {w.lastOutputPreview && (
                  <pre className="m-live-dock-log">{w.lastOutputPreview}</pre>
                )}

                <div className="m-queue-dock-actions is-sheet">
                  {canCheck && (
                    <button
                      type="button"
                      className="m-dock-chip-btn is-accent is-sheet"
                      disabled={!workstationOnline || Boolean(busyCheck[w.watchId])}
                      onClick={() => { void handleCheckNow(w.watchId); }}
                    >
                      {busyCheck[w.watchId] ? tr("检测中…", "Checking…") : tr("立即检测", "Check now")}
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
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
});
