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
  onCancelWatch: (watchId: string, triggerId?: string) => Promise<void> | void;
  onCheckWatchNow?: (watchId: string, triggerId?: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWatchNow?: (watchId: string) => Promise<void> | void;
}

const PLAN_COLLAPSE_THRESHOLD = 180;

export const ActiveWakeupWatchDock = memo(function ActiveWakeupWatchDock({
  watches,
  className,
  partnerName,
  defaultExpanded = false,
  onCancelWatch,
  onCheckWatchNow,
  onTriggerWatchNow,
}: ActiveWakeupWatchDockProps) {
  const { tr } = useI18n();
  const activeWatches = watches.filter((w) => w.status === "active");
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [expandedPlans, setExpandedPlans] = useState<Record<string, boolean>>({});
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

  const summary = buildWakeupWatchDockSummary(activeWatches, partnerName);
  const singleWatch = activeWatches.length === 1 ? activeWatches[0] : undefined;
  const singleWatchTriggers = singleWatch ? resolveWakeupWatchTriggers(singleWatch) : [];
  const singleActiveTriggers = singleWatchTriggers.filter((t) => t.status === "active");
  const singleCheckableTrigger = singleWatch && singleActiveTriggers.length === 1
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

  const renderTriggerRow = (
    w: ActiveWakeupWatchSummary,
    t: ActiveWakeupTriggerSummary,
    activeTriggerCount: number,
  ) => {
    const kindLabel = formatWakeupKindShortLabel(t.kind);
    const roleLabel = formatWakeupTriggerRoleLabel(t.role);
    const isActive = t.status === "active";
    const isSatisfied = t.status === "satisfied";
    const checkKey = `${w.watchId}:${t.triggerId}`;
    const itemNext = isActive ? formatWakeupNextCheckLabel(t.nextCheckAt, nowMs) : "";
    const itemAgo = formatWakeupAgoLabel(t.lastCheckedAt, nowMs);
    const canCheck = isActive && supportsWakeupManualCheck(t.kind) && Boolean(onCheckWatchNow);
    const canDisableTrigger = isActive && activeTriggerCount > 1;
    const statusText = lastManualNote[checkKey]
      || t.lastSummary
      || (isSatisfied
        ? tr("该前置条件已满足", "Condition satisfied")
        : tr("等待触发中…", "Waiting for trigger…"));
    const showDistinctLabel = Boolean(t.label && t.label.trim() && t.label.trim() !== w.label.trim());

    return (
      <div
        key={t.triggerId}
        className="pp-wakeup-trigger-row"
        data-status={t.status}
        data-role={t.role}
      >
        <div className="pp-wakeup-trigger-head">
          <div className="pp-wakeup-trigger-title-wrap">
            <span className="pp-wakeup-role-chip" data-role={t.role} data-status={t.status}>
              {isSatisfied ? tr("已满足", "Ready") : roleLabel}
            </span>
            <span className="pp-async-cmd-wake-chip pp-wakeup-watch-chip">{kindLabel}</span>
            {showDistinctLabel && (
              <span className="pp-wakeup-trigger-label" title={t.label}>{t.label}</span>
            )}
          </div>
          <div className="pp-async-cmd-item-meta">
            <span className="pp-mono">
              {[
                t.status === "cancelled"
                  ? tr("已停用", "Disabled")
                  : t.status === "failed"
                    ? tr("异常暂停", "Failed")
                    : t.checkCount > 0
                      ? tr("已检 {count} 次", "Checked {count}x", { count: t.checkCount })
                      : tr("实时值守", "Live watch"),
                itemNext,
              ].filter(Boolean).join(" · ")}
            </span>
            {canCheck && (
              <button
                type="button"
                className="pp-async-cmd-btn"
                disabled={Boolean(busyCheck[checkKey])}
                onClick={() => { void handleCheckNow(w.watchId, t.triggerId); }}
              >
                {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check Now")}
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

        <div className="pp-async-cmd-meta-row">
          <code className="pp-async-cmd-command" title={t.configSummary}>{t.configSummary}</code>
        </div>

        {t.signalUrl && (
          <div className="pp-async-cmd-log-head">
            <span className="pp-async-cmd-log-meta">
              {tr("本地回调地址：", "Local callback URL: ")}<code className="pp-async-cmd-id">{t.signalUrl}</code>
            </span>
            <button
              type="button"
              className="pp-async-cmd-link-btn"
              onClick={() => { void handleCopySignal(t.triggerId, t.signalUrl!); }}
            >
              {copiedId === t.triggerId ? tr("已复制回调地址", "Callback URL copied") : tr("复制回调地址", "Copy callback URL")}
            </button>
          </div>
        )}

        {t.branchHint && (
          <div className="pp-wakeup-trigger-hint">
            {tr("通道说明：{hint}", "Channel note: {hint}", { hint: t.branchHint })}
          </div>
        )}

        <div className="pp-async-cmd-log-head">
          <span className="pp-async-cmd-log-meta">
            {itemAgo
              ? tr("最近状态（{ago}）：{status}", "Latest status ({ago}): {status}", { ago: itemAgo, status: statusText })
              : tr("最近状态：{status}", "Latest status: {status}", { status: statusText })}
            {t.lastError ? tr(" · 最近错误：{error}", " · Last error: {error}", { error: t.lastError }) : ""}
          </span>
        </div>

        {t.lastOutputPreview && (
          <pre className="pp-async-cmd-log-tail">{t.lastOutputPreview}</pre>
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
              {busyCheck[singleBarCheckKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check Now")}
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

            const ttlRemain = w.expiresAt && w.expiresAt > nowMs
              ? tr("最长还等 {duration}", "Up to {duration} left", {
                  duration: formatWakeupDurationBrief(w.expiresAt - nowMs),
                })
              : "";
            const planText = w.wakePrompt ?? "";
            const isLongPlan = planText.length > PLAN_COLLAPSE_THRESHOLD;
            const planOpen = Boolean(expandedPlans[w.watchId]);

            // Compact single-trigger layout
            if (!isMultiTrigger) {
              const only = displayTriggers[0]!;
              const kindLabel = formatWakeupKindShortLabel(only.kind);
              const itemNext = formatWakeupNextCheckLabel(only.nextCheckAt, nowMs);
              const itemAgo = formatWakeupAgoLabel(only.lastCheckedAt, nowMs);
              const checkKey = w.triggers?.length ? `${w.watchId}:${only.triggerId}` : w.watchId;
              const canCheck = supportsWakeupManualCheck(only.kind) && Boolean(onCheckWatchNow);
              const statusText = lastManualNote[checkKey] || lastManualNote[w.watchId] || only.lastSummary || w.lastSummary || tr("等待触发中…", "Waiting for trigger…");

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
                          only.checkCount > 0
                            ? tr("已检 {count} 次", "Checked {count}x", { count: only.checkCount })
                            : tr("实时值守", "Live watch"),
                          itemNext,
                          ttlRemain,
                        ].filter(Boolean).join(" · ")}
                      </span>
                      {canCheck && (
                        <button
                          type="button"
                          className="pp-async-cmd-btn"
                          disabled={Boolean(busyCheck[checkKey])}
                          onClick={() => {
                            void handleCheckNow(w.watchId, w.triggers?.length ? only.triggerId : undefined);
                          }}
                        >
                          {busyCheck[checkKey] ? tr("检测中…", "Checking…") : tr("立即检测", "Check Now")}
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
                    <code className="pp-async-cmd-command" title={only.configSummary}>{only.configSummary}</code>
                  </div>

                  {only.signalUrl && (
                    <div className="pp-async-cmd-log-head">
                      <span className="pp-async-cmd-log-meta">
                        {tr("本地回调地址：", "Local callback URL: ")}<code className="pp-async-cmd-id">{only.signalUrl}</code>
                      </span>
                      <button
                        type="button"
                        className="pp-async-cmd-link-btn"
                        onClick={() => { void handleCopySignal(w.watchId, only.signalUrl!); }}
                      >
                        {copiedId === w.watchId ? tr("已复制回调地址", "Callback URL copied") : tr("复制回调地址", "Copy callback URL")}
                      </button>
                    </div>
                  )}

                  <div className="pp-wakeup-plan-wrap">
                    <div className={`pp-async-cmd-item-plan${isLongPlan && !planOpen ? " is-clamped" : ""}`}>
                      {tr(
                        "命中后将自动唤醒 {partner}：{prompt}",
                        "Will automatically wake {partner} when matched: {prompt}",
                        {
                          partner: partnerName?.trim() || tr("伙伴", "Partner"),
                          prompt: w.wakePrompt,
                        },
                      )}
                    </div>
                    {isLongPlan && (
                      <button
                        type="button"
                        className="pp-async-cmd-link-btn pp-wakeup-plan-toggle"
                        onClick={() => setExpandedPlans((prev) => ({ ...prev, [w.watchId]: !prev[w.watchId] }))}
                      >
                        {planOpen ? tr("收起指令", "Show less") : tr("展开完整指令", "Show full instructions")}
                      </button>
                    )}
                  </div>

                  <div className="pp-async-cmd-log-head">
                    <span className="pp-async-cmd-log-meta">
                      {itemAgo
                        ? tr("最近状态（{ago}）：{status}", "Latest status ({ago}): {status}", { ago: itemAgo, status: statusText })
                        : tr("最近状态：{status}", "Latest status: {status}", { status: statusText })}
                      {only.lastError ? tr(" · 最近错误：{error}", " · Last error: {error}", { error: only.lastError }) : ""}
                    </span>
                  </div>

                  {only.lastOutputPreview && (
                    <pre className="pp-async-cmd-log-tail">{only.lastOutputPreview}</pre>
                  )}
                </div>
              );
            }

            // Unified multi-trigger Wait Card: 1 Goal + 1 Shared Wake Plan + N Trigger Channels
            return (
              <div key={w.watchId} className="pp-async-cmd-item pp-wakeup-wait-group">
                <div className="pp-async-cmd-item-head">
                  <div className="pp-async-cmd-item-title-wrap">
                    <strong className="pp-async-cmd-item-label">{w.label}</strong>
                    <span className="pp-wakeup-convergence-chip">
                      {tr("{count} 路触发 · {mode}", "{count} triggers · {mode}", {
                        count: displayTriggers.length,
                        mode: formatWakeupConvergenceLabel(w.convergenceMode),
                      })}
                    </span>
                    <code className="pp-async-cmd-id">{w.watchId}</code>
                  </div>
                  <div className="pp-async-cmd-item-meta">
                    {ttlRemain && <span className="pp-mono">{ttlRemain}</span>}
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
                        {busyCancel[w.watchId] ? tr("取消中…", "Canceling…") : tr("取消等待", "Cancel Wait")}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pp-wakeup-plan-wrap">
                  <div className={`pp-async-cmd-item-plan${isLongPlan && !planOpen ? " is-clamped" : ""}`}>
                    {tr(
                      "命中后将自动唤醒 {partner}：{prompt}",
                      "Will automatically wake {partner} when matched: {prompt}",
                      {
                        partner: partnerName?.trim() || tr("伙伴", "Partner"),
                        prompt: w.wakePrompt,
                      },
                    )}
                  </div>
                  {isLongPlan && (
                    <button
                      type="button"
                      className="pp-async-cmd-link-btn pp-wakeup-plan-toggle"
                      onClick={() => setExpandedPlans((prev) => ({ ...prev, [w.watchId]: !prev[w.watchId] }))}
                    >
                      {planOpen ? tr("收起指令", "Show less") : tr("展开完整指令", "Show full instructions")}
                    </button>
                  )}
                </div>

                <div className="pp-wakeup-trigger-list" role="list" aria-label={tr("触发通道列表", "Trigger channels")}>
                  {displayTriggers.map((t) => renderTriggerRow(w, t, activeTriggerCount))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
