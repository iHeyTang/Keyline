import { memo, useCallback, useEffect, useState } from "react";
import type { ActiveWakeupTriggerSummary, ActiveWakeupWatchSummary } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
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
} from "../shared/wakeup-watch-presentation";

export interface ActiveWakeupWatchDockProps {
  watches: readonly ActiveWakeupWatchSummary[];
  className?: string;
  partnerName?: string;
  defaultExpanded?: boolean;
  defaultShowTechnical?: boolean;
  onCancelWatch: (watchId: string, triggerId?: string) => Promise<void> | void;
  onCheckWatchNow?: (watchId: string, triggerId?: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWatchNow?: (watchId: string) => Promise<void> | void;
}

export const ActiveWakeupWatchDock = memo(function ActiveWakeupWatchDock({
  watches,
  className,
  defaultExpanded = false,
  defaultShowTechnical = false,
  onCancelWatch,
  onCheckWatchNow,
  onTriggerWatchNow,
}: ActiveWakeupWatchDockProps) {
  const { tr } = useI18n();
  const activeWatches = watches.filter((w) => w.status === "active");
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [openTechnical, setOpenTechnical] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyCancel, setBusyCancel] = useState<Record<string, boolean>>({});
  const [busyCheck, setBusyCheck] = useState<Record<string, boolean>>({});
  const [busyTrigger, setBusyTrigger] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [lastManualNote, setLastManualNote] = useState<Record<string, string>>({});

  useEffect(() => {
    if (activeWatches.length === 0) {
      setExpanded(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [activeWatches.length]);

  const handleCancel = useCallback(async (watchId: string, triggerId?: string) => {
    const busyKey = triggerId ? `${watchId}:${triggerId}` : watchId;
    if (busyCancel[busyKey]) return;
    setBusyCancel((prev) => ({ ...prev, [busyKey]: true }));
    try {
      await onCancelWatch(watchId, triggerId);
    } finally {
      setBusyCancel((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
    }
  }, [busyCancel, onCancelWatch]);

  const handleCheckNow = useCallback(async (watchId: string, triggerId?: string) => {
    const busyKey = triggerId ? `${watchId}:${triggerId}` : watchId;
    if (!onCheckWatchNow || busyCheck[busyKey]) return;
    setBusyCheck((prev) => ({ ...prev, [busyKey]: true }));
    try {
      const res = await onCheckWatchNow(watchId, triggerId);
      if (res?.summary) {
        setLastManualNote((prev) => ({ ...prev, [busyKey]: res.summary }));
      }
    } finally {
      setBusyCheck((prev) => {
        const next = { ...prev };
        delete next[busyKey];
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
  const singleWatch = activeWatches.length === 1 ? activeWatches[0] : undefined;
  const singleWatchTriggers = singleWatch ? resolveWakeupWatchTriggers(singleWatch) : [];
  const singleVisibleTriggers = singleWatchTriggers.filter((t) => t.status === "active" || t.status === "satisfied" || t.status === "failed");
  const singleDisplayTriggers = singleVisibleTriggers.length > 0 ? singleVisibleTriggers : singleWatchTriggers;
  const singleIsMultiTrigger = Boolean(singleWatch && (singleDisplayTriggers.length > 1 || singleWatch.convergenceMode === "all"));
  const singleActiveTriggers = singleWatchTriggers.filter((t) => t.status === "active");
  const singleCheckableTrigger = singleWatch && !singleIsMultiTrigger && singleActiveTriggers.length === 1
    && supportsWakeupManualCheck(singleActiveTriggers[0]!.kind)
    ? singleActiveTriggers[0]
    : undefined;
  const singleBarCheckKey = singleWatch && singleCheckableTrigger
    ? (singleWatch.triggers?.length ? `${singleWatch.watchId}:${singleCheckableTrigger.triggerId}` : singleWatch.watchId)
    : "";

  const nextLabel = summary.soonestNextCheckAt
    ? formatWakeupNextCheckLabel(summary.soonestNextCheckAt, nowMs)
    : tr("已等待 {duration}", "Waited {duration}", {
        duration: formatWakeupDurationBrief(nowMs - summary.oldestCreatedAt),
      });

  const isTechOpen = (watchId: string): boolean => (
    openTechnical[watchId] !== undefined ? openTechnical[watchId]! : defaultShowTechnical
  );

  const toggleTech = (watchId: string) => {
    setOpenTechnical((prev) => {
      const current = prev[watchId] !== undefined ? prev[watchId]! : defaultShowTechnical;
      return { ...prev, [watchId]: !current };
    });
  };

  const renderTriggerRow = (
    w: ActiveWakeupWatchSummary,
    t: ActiveWakeupTriggerSummary,
    activeTriggerCount: number,
  ) => {
    const kindLabel = formatWakeupKindShortLabel(t.kind);
    const isActive = t.status === "active";
    const isSatisfied = t.status === "satisfied";
    const showRoleBadge = isSatisfied || t.role !== "primary";
    const roleLabel = isSatisfied ? tr("已满足", "Ready") : formatWakeupTriggerRoleLabel(t.role);
    const checkKey = `${w.watchId}:${t.triggerId}`;
    const itemNext = isActive ? formatWakeupNextCheckLabel(t.nextCheckAt, nowMs) : "";
    const itemAgo = formatWakeupAgoLabel(t.lastCheckedAt, nowMs);
    const canCheck = isActive && supportsWakeupManualCheck(t.kind) && Boolean(onCheckWatchNow);
    const canDisableTrigger = isActive && activeTriggerCount > 1;
    const statusText = lastManualNote[checkKey]
      || t.lastSummary
      || (isSatisfied
        ? tr("前置条件已满足", "Condition satisfied")
        : tr("等待触发中…", "Waiting for trigger…"));
    const waitLabel = (w.label ?? "").trim();
    const displayLabel = t.label?.trim() && t.label.trim() !== waitLabel
      ? t.label.trim()
      : kindLabel;
    const showKindSuffix = displayLabel !== kindLabel;
    const statText = [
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
      <div
        key={t.triggerId}
        className="pp-wakeup-trigger-row"
        data-status={t.status}
        data-role={t.role}
      >
        <div className="pp-wakeup-trigger-head">
          <div className="pp-wakeup-trigger-title-wrap">
            <span className="pp-wakeup-trigger-dot" data-status={t.status} data-role={t.role} aria-hidden="true" />
            <span className="pp-wakeup-trigger-label" title={displayLabel}>{displayLabel}</span>
            {showKindSuffix && <span className="pp-wakeup-trigger-kind">{kindLabel}</span>}
            {showRoleBadge && (
              <span className="pp-wakeup-role-chip" data-role={t.role} data-status={t.status}>
                {roleLabel}
              </span>
            )}
          </div>
          <div className="pp-async-cmd-item-meta">
            <span className="pp-mono pp-wakeup-trigger-stat">{statText}</span>
            {canCheck && (
              <button
                type="button"
                className="pp-async-cmd-btn"
                disabled={Boolean(busyCheck[checkKey])}
                onClick={() => { void handleCheckNow(w.watchId, t.triggerId); }}
              >
                {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check")}
              </button>
            )}
            {t.signalUrl && isActive && (
              <button
                type="button"
                className="pp-async-cmd-btn"
                onClick={() => { void handleCopySignal(t.triggerId, t.signalUrl!); }}
              >
                {copiedId === t.triggerId ? tr("已复制", "Copied") : tr("复制回调", "Copy URL")}
              </button>
            )}
            {canDisableTrigger && (
              <button
                type="button"
                className="pp-async-cmd-btn"
                data-destructive=""
                disabled={Boolean(busyCancel[checkKey])}
                onClick={() => { void handleCancel(w.watchId, t.triggerId); }}
              >
                {busyCancel[checkKey] ? tr("停用中…", "Disabling…") : tr("停用", "Disable")}
              </button>
            )}
          </div>
        </div>

        <div className="pp-wakeup-trigger-status">
          <span>
            {statusText}
            {itemAgo ? ` · ${itemAgo}` : ""}
          </span>
          {t.lastError && (
            <span className="pp-wakeup-trigger-error"> · {t.lastError}</span>
          )}
        </div>
      </div>
    );
  };

  const renderTechnicalDetails = (
    w: ActiveWakeupWatchSummary,
    displayTriggers: readonly ActiveWakeupTriggerSummary[],
  ) => {
    const opened = isTechOpen(w.watchId);
    const hasDetails = Boolean(
      w.wakePrompt?.trim()
      || displayTriggers.some((t) => t.configSummary || t.signalUrl || t.branchHint || t.lastOutputPreview),
    );
    if (!hasDetails) return null;

    return (
      <div className="pp-wakeup-tech-wrap">
        <button
          type="button"
          className="pp-wakeup-tech-toggle"
          aria-expanded={opened}
          onClick={() => toggleTech(w.watchId)}
        >
          <svg
            className="pp-async-cmd-chev"
            data-open={opened || undefined}
            width="10"
            height="10"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m4.5 3 3 3-3 3" />
          </svg>
          <span>
            {opened
              ? tr("收起续跑指令与规则配置", "Hide instructions & config")
              : tr("查看续跑指令与规则配置", "Instructions & rule config")}
          </span>
        </button>

        {opened && (
          <div className="pp-wakeup-tech-panel">
            <div className="pp-wakeup-tech-section">
              <div className="pp-wakeup-tech-heading">
                <span>{w.wakePrompt?.trim() ? tr("命中后续跑指令", "Wake instructions") : tr("等待单编号", "Wait ID")}</span>
                <code className="pp-async-cmd-id">{w.watchId}</code>
              </div>
              {w.wakePrompt?.trim() && (
                <div className="pp-wakeup-tech-prompt">{w.wakePrompt}</div>
              )}
            </div>

            {displayTriggers.map((t) => {
              const kindLabel = formatWakeupKindShortLabel(t.kind);
              const triggerTitle = t.label?.trim() || kindLabel;
              const showTechKind = triggerTitle !== kindLabel;
              const showConfig = Boolean(t.configSummary && (!t.signalUrl || !t.configSummary.includes(t.signalUrl)));
              if (!showConfig && !t.signalUrl && !t.branchHint && !t.lastOutputPreview) return null;
              return (
                <div key={`tech:${t.triggerId}`} className="pp-wakeup-tech-section">
                  <div className="pp-wakeup-tech-heading">
                    <span>{triggerTitle}</span>
                    {showTechKind && <span className="pp-wakeup-trigger-kind">{kindLabel}</span>}
                  </div>
                  {showConfig && (
                    <code className="pp-async-cmd-command" title={t.configSummary}>{t.configSummary}</code>
                  )}
                  {t.signalUrl && (
                    <div className="pp-async-cmd-log-head">
                      <code className="pp-async-cmd-id">POST {t.signalUrl}</code>
                      <button
                        type="button"
                        className="pp-async-cmd-link-btn"
                        onClick={() => { void handleCopySignal(`tech:${t.triggerId}`, t.signalUrl!); }}
                      >
                        {copiedId === `tech:${t.triggerId}` ? tr("已复制", "Copied") : tr("复制地址", "Copy URL")}
                      </button>
                    </div>
                  )}
                  {t.branchHint && (
                    <div className="pp-wakeup-trigger-hint">{t.branchHint}</div>
                  )}
                  {t.lastOutputPreview && (
                    <pre className="pp-async-cmd-log-tail">{t.lastOutputPreview}</pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      className={`pp-async-cmd-dock pp-wakeup-watch-dock${className ? ` ${className}` : ""}`}
      data-expanded={expanded || undefined}
      aria-label={tr("长周期异步唤醒监听状态", "Long-running async wakeup watch status")}
      role="status"
      aria-live="polite"
    >
      <div className="pp-async-cmd-bar">
        <button
          type="button"
          className="pp-async-cmd-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          title={singleWatch ? singleWatch.label : summary.headline}
        >
          <span className="pp-async-cmd-dot pp-wakeup-watch-dot" aria-hidden="true" />
          <span className="pp-async-cmd-headline">{summary.headline}</span>
          {summary.modeChip && (
            <span className="pp-async-cmd-wake-chip pp-wakeup-watch-chip">
              {summary.modeChip}
            </span>
          )}
          <span className="pp-async-cmd-elapsed pp-mono">{nextLabel}</span>
        </button>

        <div className="pp-async-cmd-bar-actions">
          {singleWatch && singleCheckableTrigger && onCheckWatchNow && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              disabled={Boolean(busyCheck[singleBarCheckKey])}
              onClick={() => {
                void handleCheckNow(
                  singleWatch.watchId,
                  singleWatch.triggers?.length ? singleCheckableTrigger.triggerId : undefined,
                );
              }}
            >
              {busyCheck[singleBarCheckKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check")}
            </button>
          )}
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
          {singleWatch && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              data-destructive=""
              disabled={Boolean(busyCancel[singleWatch.watchId])}
              onClick={() => { void handleCancel(singleWatch.watchId); }}
            >
              {busyCancel[singleWatch.watchId] ? tr("取消中…", "Canceling…") : tr("取消", "Cancel")}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="pp-async-cmd-drawer">
          {activeWatches.map((w) => {
            const triggers = resolveWakeupWatchTriggers(w);
            const visibleTriggers = triggers.filter((t) => t.status === "active" || t.status === "satisfied" || t.status === "failed");
            const displayTriggers = visibleTriggers.length > 0 ? visibleTriggers : triggers;
            const activeTriggerCount = triggers.filter((t) => t.status === "active").length;
            const isMultiTrigger = displayTriggers.length > 1 || w.convergenceMode === "all";
            const showWatchTitle = activeWatches.length > 1;

            const ttlRemain = w.expiresAt && w.expiresAt > nowMs
              ? tr("最长还等 {duration}", "Up to {duration} left", {
                  duration: formatWakeupDurationBrief(w.expiresAt - nowMs),
                })
              : "";

            // Compact single-trigger layout
            if (!isMultiTrigger) {
              const only = displayTriggers[0]!;
              const itemNext = formatWakeupNextCheckLabel(only.nextCheckAt, nowMs);
              const itemAgo = formatWakeupAgoLabel(only.lastCheckedAt, nowMs);
              const checkKey = w.triggers?.length ? `${w.watchId}:${only.triggerId}` : w.watchId;
              const canCheck = supportsWakeupManualCheck(only.kind) && Boolean(onCheckWatchNow);
              const statusText = lastManualNote[checkKey]
                || lastManualNote[w.watchId]
                || only.lastSummary
                || w.lastSummary
                || tr("等待触发中…", "Waiting for trigger…");
              const singleMeta = [
                only.checkCount > 0
                  ? tr("已检 {count} 次", "Checked {count}x", { count: only.checkCount })
                  : (only.kind === "timer" && itemNext ? "" : tr("实时值守", "Live")),
                itemNext,
                ttlRemain,
              ].filter(Boolean).join(" · ");

              return (
                <div key={w.watchId} className="pp-async-cmd-item pp-wakeup-wait-compact">
                  <div className="pp-wakeup-wait-meta-bar">
                    <div className="pp-wakeup-wait-meta-left">
                      {showWatchTitle && <strong className="pp-async-cmd-item-label">{w.label}</strong>}
                      <span className="pp-mono pp-wakeup-meta-text">{singleMeta}</span>
                    </div>
                    <div className="pp-async-cmd-item-meta">
                      {canCheck && showWatchTitle && (
                        <button
                          type="button"
                          className="pp-async-cmd-btn"
                          disabled={Boolean(busyCheck[checkKey])}
                          onClick={() => {
                            void handleCheckNow(w.watchId, w.triggers?.length ? only.triggerId : undefined);
                          }}
                        >
                          {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check")}
                        </button>
                      )}
                      {only.signalUrl && (
                        <button
                          type="button"
                          className="pp-async-cmd-btn"
                          onClick={() => { void handleCopySignal(w.watchId, only.signalUrl!); }}
                        >
                          {copiedId === w.watchId ? tr("已复制", "Copied") : tr("复制回调", "Copy URL")}
                        </button>
                      )}
                      {onTriggerWatchNow && (
                        <button
                          type="button"
                          className="pp-async-cmd-btn"
                          disabled={Boolean(busyTrigger[w.watchId])}
                          onClick={() => { void handleTriggerNow(w.watchId); }}
                        >
                          {busyTrigger[w.watchId] ? tr("唤醒中…", "Waking…") : tr("立即唤醒", "Wake Now")}
                        </button>
                      )}
                      {showWatchTitle && (
                        <button
                          type="button"
                          className="pp-async-cmd-btn"
                          data-destructive=""
                          disabled={Boolean(busyCancel[w.watchId])}
                          onClick={() => { void handleCancel(w.watchId); }}
                        >
                          {busyCancel[w.watchId] ? tr("取消中…", "Canceling…") : tr("取消", "Cancel")}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="pp-wakeup-trigger-status is-single">
                    <span>
                      {statusText}
                      {itemAgo ? ` · ${itemAgo}` : ""}
                    </span>
                    {only.lastError && <span className="pp-wakeup-trigger-error"> · {only.lastError}</span>}
                  </div>

                  {renderTechnicalDetails(w, displayTriggers)}
                </div>
              );
            }

            // Unified multi-trigger Wait Card: clean meta bar + 2-line trigger rows + collapsible technical details
            const multiMeta = [
              formatWakeupConvergenceLabel(w.convergenceMode),
              ttlRemain,
            ].filter(Boolean).join(" · ");

            return (
              <div key={w.watchId} className="pp-async-cmd-item pp-wakeup-wait-compact">
                <div className="pp-wakeup-wait-meta-bar">
                  <div className="pp-wakeup-wait-meta-left">
                    {showWatchTitle && <strong className="pp-async-cmd-item-label">{w.label}</strong>}
                    <span className="pp-wakeup-meta-text">{multiMeta}</span>
                  </div>
                  <div className="pp-async-cmd-item-meta">
                    {onTriggerWatchNow && (
                      <button
                        type="button"
                        className="pp-async-cmd-btn"
                        disabled={Boolean(busyTrigger[w.watchId])}
                        onClick={() => { void handleTriggerNow(w.watchId); }}
                      >
                        {busyTrigger[w.watchId] ? tr("唤醒中…", "Waking…") : tr("立即唤醒", "Wake Now")}
                      </button>
                    )}
                    {showWatchTitle && (
                      <button
                        type="button"
                        className="pp-async-cmd-btn"
                        data-destructive=""
                        disabled={Boolean(busyCancel[w.watchId])}
                        onClick={() => { void handleCancel(w.watchId); }}
                      >
                        {busyCancel[w.watchId] ? tr("取消中…", "Canceling…") : tr("取消等待", "Cancel")}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pp-wakeup-trigger-list" role="list" aria-label={tr("触发通道列表", "Trigger channels")}>
                  {displayTriggers.map((t) => renderTriggerRow(w, t, activeTriggerCount))}
                </div>

                {renderTechnicalDetails(w, displayTriggers)}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
