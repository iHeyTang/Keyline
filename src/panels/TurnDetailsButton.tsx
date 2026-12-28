import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  type TurnDetailsViewModel,
} from "../shared/turn-details-presentation";
import { useI18n } from "../shared/i18n";

export function TurnDetailsCardContent({
  details,
  footer,
}: {
  details: TurnDetailsViewModel;
  footer?: ReactNode;
}) {
  const { tr } = useI18n();
  const hasExecMeta = Boolean(
    details.durationLabel || details.toolsSummary || details.finishedAtLabel,
  );
  return (
    <>
      <div className="pp-turn-details-head">
        <span className="pp-turn-details-title">{tr("本轮详情", "Turn Details")}</span>
        <span
          className="pp-turn-details-status"
          data-tone={details.statusTone}
          data-running={details.isRunning || undefined}
        >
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
        {details.effortLabel && (
          <div className="pp-turn-details-row">
            <span className="pp-turn-details-key">{tr("思考深度", "Reasoning")}</span>
            <span className="pp-turn-details-val" title={details.effortLabel}>
              {details.effortLabel}
            </span>
          </div>
        )}
        {details.sessionLabel && (
          <div className="pp-turn-details-row">
            <span className="pp-turn-details-key">{tr("会话", "Session")}</span>
            <span
              className="pp-turn-details-val"
              data-session-tone={details.sessionTone}
              title={details.sessionLabel}
            >
              {details.sessionLabel}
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
            <div className="pp-turn-details-empty">
              {details.isRunning
                ? tr("执行中，实时统计 Token 用量…", "Running — collecting live token usage…")
                : tr("本次执行未上报 Token 用量", "No token usage reported for this run")}
            </div>
          </>
        )}
      </div>

      {hasExecMeta && (
        <div className="pp-turn-details-section" data-divided="">
          {details.durationLabel && (
            <div className="pp-turn-details-row">
              <span className="pp-turn-details-key">
                {details.isRunning ? tr("已耗时", "Elapsed") : tr("耗时", "Duration")}
              </span>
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

      {footer}
    </>
  );
}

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

  const isRunning = (matterRun?.status ?? run?.status) === "running";
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!open || !isRunning) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [open, isRunning]);

  const details = useMemo(() => {
    if (!open) return null;
    if (matterRun) {
      return buildTurnDetailsFromMatterRun(matterRun, { provider, agent, nowMs: liveNowMs });
    }
    if (run) {
      return buildTurnDetailsFromRun(run, { provider, agent, nowMs: liveNowMs });
    }
    return null;
  }, [open, matterRun, run, provider, agent, locale, liveNowMs]);

  if (!run && !matterRun) return null;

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
          <TurnDetailsCardContent details={details} />
        </div>,
        document.body,
      )}
    </>
  );
});
