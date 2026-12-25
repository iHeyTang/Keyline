import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  MatterRunSummary,
  Run,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import {
  buildTurnDetailsFromMatterRun,
  buildTurnDetailsFromRun,
  computeTurnDetailsPopoverPosition,
  type TurnDetailsPopoverPosition,
} from "../shared/turn-details-presentation";
import { canDeepRetryRun } from "../../packages/agent/auto-router.ts";
import { useI18n } from "../shared/i18n";

export interface TurnDetailsButtonProps {
  run?: Run;
  matterRun?: MatterRunSummary;
  provider?: RuntimeProviderRecord;
  agent?: AgentProfile;
}

function TurnDetailsIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 7.3v3.3" />
      <circle cx="8" cy="5.1" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

function DeepRetryIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
      <path d="M12.6 11.2v2.4M11.4 12.4h2.4" />
    </svg>
  );
}

export const DeepRetryButton = memo(function DeepRetryButton({
  run,
  matterRun,
  provider,
  disabled = false,
  onDeepRetry,
}: {
  run?: Run;
  matterRun?: MatterRunSummary;
  provider?: RuntimeProviderRecord;
  disabled?: boolean;
  onDeepRetry?: () => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [busy, setBusy] = useState(false);

  const status = matterRun?.status ?? run?.status;
  const routing = matterRun?.routing ?? run?.routing;
  const currentModel = (matterRun?.usage?.model ?? matterRun?.runtimeModel)
    ?? (run?.usage?.model ?? run?.runtimeModel);

  if (!onDeepRetry) return null;
  if (!canDeepRetryRun({ status, routing, provider, currentModel })) return null;

  const handleClick = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onDeepRetry();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Tooltip
      content={tr("深度重做 · 使用深度模型与更高思考力度重新回答", "Deep retry · Re-run with deep model and higher reasoning")}
      placement="up"
      renderAnchor={(tooltipProps) => (
        <button
          {...tooltipProps}
          type="button"
          className="pp-msg-action-btn pp-msg-icon-btn"
          disabled={disabled || busy}
          aria-label={tr("深度重做", "Deep retry")}
          onClick={() => { void handleClick(); }}
        >
          <DeepRetryIcon />
        </button>
      )}
    />
  );
});

export const TurnDetailsButton = memo(function TurnDetailsButton({
  run,
  matterRun,
  provider,
  agent,
}: TurnDetailsButtonProps) {
  const { tr, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TurnDetailsPopoverPosition>({
    bottom: 64,
    left: 16,
    maxHeight: 320,
    placement: "up",
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return false;
    const rect = anchor.getBoundingClientRect();
    if (
      (rect.width === 0 && rect.height === 0)
      || rect.bottom < 0
      || rect.top > window.innerHeight
    ) {
      return false;
    }
    setPosition(
      computeTurnDetailsPopoverPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    if (!updatePosition()) {
      setOpen(false);
    }
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (!updatePosition()) {
        setOpen(false);
      }
    };
    const handleResize = () => {
      if (!updatePosition()) {
        setOpen(false);
      }
    };
    const handleBlur = () => setOpen(false);

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [open, updatePosition]);

  const details = useMemo(() => {
    if (!open) return null;
    if (matterRun) {
      return buildTurnDetailsFromMatterRun(matterRun, { provider, agent });
    }
    if (run) {
      return buildTurnDetailsFromRun(run, { provider, agent });
    }
    return null;
  }, [open, matterRun, run, provider, agent, locale]);

  if (!run && !matterRun) return null;

  const hasExecMeta = Boolean(
    details?.durationLabel || details?.toolsSummary || details?.finishedAtLabel,
  );

  return (
    <>
      <Tooltip
        content={open ? false : tr("本轮详情", "Turn details")}
        placement="up"
        renderAnchor={(tooltipProps) => (
          <button
            {...tooltipProps}
            ref={triggerRef}
            type="button"
            className="pp-msg-action-btn pp-msg-icon-btn"
            data-active={open || undefined}
            aria-label={tr("本轮详情", "Turn details")}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            onClick={() => setOpen((prev) => !prev)}
          >
            <TurnDetailsIcon />
          </button>
        )}
      />

      {open && details && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          className="pp-turn-details-popover"
          role="dialog"
          aria-label={tr("本轮任务详情", "Turn execution details")}
          data-placement={position.placement}
          style={{
            ...(position.top !== undefined ? { top: position.top } : {}),
            ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
            left: position.left,
            maxHeight: position.maxHeight,
          }}
        >
          <div className="pp-turn-details-head">
            <span className="pp-turn-details-title">{tr("本轮详情", "Turn Details")}</span>
            <span className="pp-turn-details-status" data-tone={details.statusTone}>
              <span className="pp-turn-details-status-dot" aria-hidden="true" />
              <span>{details.statusLabel}</span>
            </span>
          </div>

          <div className="pp-turn-details-section">
            <div className="pp-turn-details-row">
              <span className="pp-turn-details-key">{tr("模型", "Model")}</span>
              <span
                className="pp-turn-details-val pp-mono"
                data-muted={details.modelIsFallback || undefined}
                title={details.modelLabel}
              >
                {details.modelLabel}
              </span>
            </div>
            {details.engineLabel && (
              <div className="pp-turn-details-row">
                <span className="pp-turn-details-key">{tr("引擎", "Runtime")}</span>
                <span className="pp-turn-details-val" title={details.engineLabel}>
                  {details.engineLabel}
                </span>
              </div>
            )}
            {details.routingLabel && (
              <div className="pp-turn-details-row">
                <span className="pp-turn-details-key">{tr("选型", "Routing")}</span>
                <span className="pp-turn-details-val" title={details.routingReason ?? details.routingLabel}>
                  {details.routingLabel}
                </span>
              </div>
            )}
            {details.routingReason && (
              <div className="pp-turn-details-row">
                <span className="pp-turn-details-key">{tr("依据", "Reason")}</span>
                <span className="pp-turn-details-val" data-muted="true" title={details.routingReason}>
                  {details.routingReason}
                </span>
              </div>
            )}
            {details.effortLabel && (
              <div className="pp-turn-details-row">
                <span className="pp-turn-details-key">{tr("思考深度", "Reasoning")}</span>
                <span className="pp-turn-details-val" title={details.effortLabel}>
                  {details.effortLabel}
                </span>
              </div>
            )}
          </div>

          <div className="pp-turn-details-section" data-divided="">
            <div className="pp-turn-details-subhead">
              <span>{tr("Token 用量", "Token Usage")}</span>
              {details.tokens.totalCompactLabel && (
                <span className="pp-turn-details-total pp-mono">
                  {tr("共 {total}", "Total {total}", { total: details.tokens.totalCompactLabel })}
                </span>
              )}
            </div>
            {details.tokens.hasTokenUsage ? (
              <>
                <div className="pp-turn-details-token-grid">
                  <div className="pp-turn-details-token-card">
                    <span className="pp-turn-details-token-label">{tr("输入", "Input")}</span>
                    <span className="pp-turn-details-token-num pp-mono">
                      {details.tokens.inputLabel ?? "—"}
                    </span>
                  </div>
                  <div className="pp-turn-details-token-card">
                    <span className="pp-turn-details-token-label">{tr("输出", "Output")}</span>
                    <span className="pp-turn-details-token-num pp-mono">
                      {details.tokens.outputLabel ?? "—"}
                    </span>
                  </div>
                </div>
                {details.tokens.cachedInputLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("缓存命中", "Cache Read")}</span>
                    <span className="pp-turn-details-val pp-mono">
                      {details.tokens.cachedInputLabel}
                    </span>
                  </div>
                )}
                {details.tokens.uncachedInputLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("未命中缓存的输入", "Uncached input")}</span>
                    <span className="pp-turn-details-val pp-mono">{details.tokens.uncachedInputLabel}</span>
                  </div>
                )}
                {details.tokens.cacheWriteLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("缓存写入", "Cache Write")}</span>
                    <span className="pp-turn-details-val pp-mono">
                      {details.tokens.cacheWriteLabel}
                    </span>
                  </div>
                )}
                {details.tokens.reasoningLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("推理思考", "Reasoning")}</span>
                    <span className="pp-turn-details-val pp-mono">
                      {details.tokens.reasoningLabel}
                    </span>
                  </div>
                )}
                {details.tokens.costLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("预估费用", "Est. Cost")}</span>
                    <span className="pp-turn-details-val pp-mono">
                      {details.tokens.costLabel}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <>
                {details.tokens.costLabel && (
                  <div className="pp-turn-details-row">
                    <span className="pp-turn-details-key">{tr("预估费用", "Est. Cost")}</span>
                    <span className="pp-turn-details-val pp-mono">
                      {details.tokens.costLabel}
                    </span>
                  </div>
                )}
                <div className="pp-turn-details-empty">{tr("本次执行未上报 Token 用量", "No token usage reported for this run")}</div>
              </>
            )}
          </div>

          {hasExecMeta && (
            <div className="pp-turn-details-section" data-divided="">
              {details.durationLabel && (
                <div className="pp-turn-details-row">
                  <span className="pp-turn-details-key">{tr("耗时", "Duration")}</span>
                  <span className="pp-turn-details-val pp-mono">{details.durationLabel}</span>
                </div>
              )}
              {details.toolsSummary && (
                <div className="pp-turn-details-row">
                  <span className="pp-turn-details-key">{tr("工具调用", "Tool Calls")}</span>
                  <span className="pp-turn-details-val pp-mono">{details.toolsSummary}</span>
                </div>
              )}
              {details.finishedAtLabel && (
                <div className="pp-turn-details-row">
                  <span className="pp-turn-details-key">{tr("完成时间", "Finished At")}</span>
                  <span className="pp-turn-details-val pp-mono">{details.finishedAtLabel}</span>
                </div>
              )}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
});
