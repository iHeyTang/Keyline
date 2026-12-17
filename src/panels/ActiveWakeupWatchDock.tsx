import { memo, useCallback, useEffect, useState } from "react";
import type { ActiveWakeupWatchSummary } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import {
  buildWakeupWatchDockSummary,
  formatWakeupAgoLabel,
  formatWakeupDurationBrief,
  formatWakeupKindShortLabel,
  formatWakeupNextCheckLabel,
  supportsWakeupManualCheck,
  type WakeupWatchCheckNowResponse,
} from "../shared/wakeup-watch-presentation";

export interface ActiveWakeupWatchDockProps {
  watches: readonly ActiveWakeupWatchSummary[];
  className?: string;
  partnerName?: string;
  onCancelWatch: (watchId: string) => Promise<void> | void;
  onCheckWatchNow?: (watchId: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWatchNow?: (watchId: string) => Promise<void> | void;
}

export const ActiveWakeupWatchDock = memo(function ActiveWakeupWatchDock({
  watches,
  className,
  partnerName,
  onCancelWatch,
  onCheckWatchNow,
  onTriggerWatchNow,
}: ActiveWakeupWatchDockProps) {
  const { tr } = useI18n();
  const activeWatches = watches.filter((w) => w.status === "active");
  const [expanded, setExpanded] = useState(false);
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

  const handleCancel = useCallback(async (watchId: string) => {
    if (busyCancel[watchId]) return;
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

  const handleCopySignal = useCallback(async (watchId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(watchId);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === watchId ? null : curr));
      }, 1_500);
    } catch { /* ignore clipboard errors */ }
  }, []);

  if (activeWatches.length === 0) return null;

  const summary = buildWakeupWatchDockSummary(activeWatches, partnerName);
  const singleWatch = activeWatches.length === 1 ? activeWatches[0] : undefined;
  const nextLabel = summary.soonestNextCheckAt
    ? formatWakeupNextCheckLabel(summary.soonestNextCheckAt, nowMs)
    : tr("已等待 {duration}", "Waited {duration}", {
        duration: formatWakeupDurationBrief(nowMs - summary.oldestCreatedAt),
      });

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
          title={singleWatch
            ? tr("{label}（{config}）", "{label} ({config})", {
                label: singleWatch.label,
                config: singleWatch.configSummary,
              })
            : summary.headline}
        >
          <span className="pp-async-cmd-dot pp-wakeup-watch-dot" aria-hidden="true" />
          <span className="pp-async-cmd-headline">{summary.headline}</span>
          <span className="pp-async-cmd-wake-chip pp-wakeup-watch-chip">
            {summary.modeChip}
          </span>
          <span className="pp-async-cmd-elapsed pp-mono">{nextLabel}</span>
        </button>

        <div className="pp-async-cmd-bar-actions">
          {singleWatch && supportsWakeupManualCheck(singleWatch.kind) && onCheckWatchNow && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              disabled={Boolean(busyCheck[singleWatch.watchId])}
              onClick={() => { void handleCheckNow(singleWatch.watchId); }}
            >
              {busyCheck[singleWatch.watchId] ? tr("检测中…", "Checking…") : tr("立即检测", "Check Now")}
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
            const kindLabel = formatWakeupKindShortLabel(w.kind);
            const itemNext = formatWakeupNextCheckLabel(w.nextCheckAt, nowMs);
            const itemAgo = formatWakeupAgoLabel(w.lastCheckedAt, nowMs);
            const ttlRemain = w.expiresAt && w.expiresAt > nowMs
              ? tr("最长还等 {duration}", "Up to {duration} left", {
                  duration: formatWakeupDurationBrief(w.expiresAt - nowMs),
                })
              : "";
            const canCheck = supportsWakeupManualCheck(w.kind) && Boolean(onCheckWatchNow);
            const statusText = lastManualNote[w.watchId] || w.lastSummary || tr("等待触发中…", "Waiting for trigger…");

            return (
              <div key={w.watchId} className="pp-async-cmd-item">
                <div className="pp-async-cmd-item-head">
                  <div className="pp-async-cmd-item-title-wrap">
                    <strong className="pp-async-cmd-item-label">{w.label}</strong>
                    <span className="pp-async-cmd-wake-chip pp-wakeup-watch-chip">{kindLabel}</span>
                    <code className="pp-async-cmd-id">{w.watchId}</code>
                  </div>
                  <div className="pp-async-cmd-item-meta">
                    <span className="pp-mono">
                      {[
                        w.checkCount > 0
                          ? tr("已检 {count} 次", "Checked {count}x", { count: w.checkCount })
                          : tr("实时值守", "Live watch"),
                        itemNext,
                        ttlRemain,
                      ].filter(Boolean).join(" · ")}
                    </span>
                    {canCheck && (
                      <button
                        type="button"
                        className="pp-async-cmd-btn"
                        disabled={Boolean(busyCheck[w.watchId])}
                        onClick={() => { void handleCheckNow(w.watchId); }}
                      >
                        {busyCheck[w.watchId] ? tr("检测中…", "Checking…") : tr("立即检测", "Check Now")}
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
                    {activeWatches.length > 1 && (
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

                <div className="pp-async-cmd-meta-row">
                  <code className="pp-async-cmd-command" title={w.configSummary}>{w.configSummary}</code>
                </div>

                {w.signalUrl && (
                  <div className="pp-async-cmd-log-head">
                    <span className="pp-async-cmd-log-meta">
                      {tr("本地回调地址：", "Local callback URL: ")}<code className="pp-async-cmd-id">{w.signalUrl}</code>
                    </span>
                    <button
                      type="button"
                      className="pp-async-cmd-link-btn"
                      onClick={() => { void handleCopySignal(w.watchId, w.signalUrl!); }}
                    >
                      {copiedId === w.watchId ? tr("已复制回调地址", "Callback URL copied") : tr("复制回调地址", "Copy callback URL")}
                    </button>
                  </div>
                )}

                <div className="pp-async-cmd-item-plan">
                  {tr(
                    "命中后将自动唤醒 {partner}：{prompt}",
                    "Will automatically wake {partner} when matched: {prompt}",
                    {
                      partner: partnerName?.trim() || tr("伙伴", "Partner"),
                      prompt: w.wakePrompt,
                    },
                  )}
                </div>

                <div className="pp-async-cmd-log-head">
                  <span className="pp-async-cmd-log-meta">
                    {itemAgo
                      ? tr("最近状态（{ago}）：{status}", "Latest status ({ago}): {status}", { ago: itemAgo, status: statusText })
                      : tr("最近状态：{status}", "Latest status: {status}", { status: statusText })}
                    {w.lastError ? tr(" · 最近错误：{error}", " · Last error: {error}", { error: w.lastError }) : ""}
                  </span>
                </div>

                {w.lastOutputPreview && (
                  <pre className="pp-async-cmd-log-tail">{w.lastOutputPreview}</pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
