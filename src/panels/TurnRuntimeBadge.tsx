import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AgentProfile,
  MatterRunSummary,
  ReasoningEffortLevel,
  Run,
  RunStatus,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import {
  buildTurnDetails,
  buildTurnDetailsFromMatterRun,
  buildTurnDetailsFromRun,
  computeTurnDetailsPopoverPosition,
  type TurnDetailsPopoverPosition,
} from "../shared/turn-details-presentation";
import { PartnerAvatar, type PartnerAvatarSize } from "./PartnerAvatar";
import type { PartnerCompanionScene, PartnerIdentityLike } from "./mofli-partner";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { TurnDetailsCardContent } from "./TurnDetailsButton";
import {
  isKeylineRuntime,
  providerDisplayLabel,
} from "./runtime-provider-picker";

function compactEngineLabel(provider?: RuntimeProviderRecord): string {
  if (!provider) return "";
  if (isKeylineRuntime(provider)) return "Keyline AI";
  return findRuntimeCatalogEntry(provider)?.shortName ?? providerDisplayLabel(provider);
}

export function TurnAvatarWithEngine({
  agent,
  size = "md",
  animated = false,
  scene = "idle",
  fallbackLabel = "AI",
  run,
  matterRun,
  status,
  startedAt,
  provider,
  modelId,
  reasoningEffort,
}: {
  agent?: AgentProfile | Partial<PartnerIdentityLike> | null;
  size?: PartnerAvatarSize;
  animated?: boolean;
  scene?: PartnerCompanionScene;
  fallbackLabel?: string;
  run?: Run;
  matterRun?: MatterRunSummary;
  status?: RunStatus;
  startedAt?: number;
  provider?: RuntimeProviderRecord;
  modelId?: string;
  reasoningEffort?: ReasoningEffortLevel;
}) {
  const { tr, locale } = useI18n();
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [position, setPosition] = useState<TurnDetailsPopoverPosition>({
    bottom: 64,
    left: 16,
    maxHeight: 360,
    placement: "down",
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const popoverId = useId();

  const open = pinnedOpen || hoverOpen;
  const effectiveStatus: RunStatus = matterRun?.status ?? run?.status ?? status ?? (animated ? "running" : "completed");
  const isRunning = effectiveStatus === "running";
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = undefined;
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const scheduleHoverOpen = useCallback(() => {
    clearTimers();
    if (pinnedOpen || hoverOpen) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = undefined;
      setHoverOpen(true);
    }, 100);
  }, [clearTimers, pinnedOpen, hoverOpen]);

  const scheduleHoverClose = useCallback(() => {
    clearTimers();
    if (pinnedOpen) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      setHoverOpen(false);
    }, 180);
  }, [clearTimers, pinnedOpen]);

  const closeAll = useCallback(() => {
    clearTimers();
    setPinnedOpen(false);
    setHoverOpen(false);
  }, [clearTimers]);

  useEffect(() => {
    if (!open || !isRunning) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [open, isRunning]);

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
      }, { preferredHeight: 280 }),
    );
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    if (!updatePosition()) {
      closeAll();
    }
  }, [open, updatePosition, closeAll]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      closeAll();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeAll();
        triggerRef.current?.focus();
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (!updatePosition()) closeAll();
    };
    const onResize = () => {
      if (!updatePosition()) closeAll();
    };
    const onBlur = () => closeAll();

    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, updatePosition, closeAll]);

  const fullAgent = agent && "runtimeProviderId" in agent ? agent as AgentProfile : undefined;
  const details = useMemo(() => {
    if (!open) return null;
    if (matterRun) {
      return buildTurnDetailsFromMatterRun(
        {
          ...matterRun,
          ...(modelId && !matterRun.runtimeModel ? { runtimeModel: modelId } : {}),
          ...(reasoningEffort && !matterRun.reasoningEffort ? { reasoningEffort } : {}),
        },
        { provider, agent: fullAgent, nowMs: liveNowMs },
      );
    }
    if (run) {
      return buildTurnDetailsFromRun(run, { provider, agent: fullAgent, nowMs: liveNowMs });
    }
    return buildTurnDetails({
      status: effectiveStatus,
      runtimeKind: provider?.kind,
      runtimeProviderId: provider?.id,
      runtimeModel: modelId,
      reasoningEffort,
      startedAt,
      nowMs: liveNowMs,
      provider,
      agent: fullAgent,
    });
  }, [open, matterRun, run, effectiveStatus, provider, modelId, reasoningEffort, startedAt, fullAgent, liveNowMs, locale]);

  return (
    <span
      className="pp-turn-avatar-wrap"
      onMouseEnter={scheduleHoverOpen}
      onMouseLeave={scheduleHoverClose}
    >
      <button
        ref={triggerRef}
        type="button"
        className="pp-turn-avatar-trigger is-interactive"
        aria-label={tr("查看本轮详情", "Inspect turn details")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => {
          clearTimers();
          setPinnedOpen((prev) => {
            const next = !prev;
            if (!next) {
              setHoverOpen(false);
            }
            return next;
          });
        }}
      >
        <PartnerAvatar
          agent={agent}
          size={size}
          animated={animated}
          scene={scene}
          fallbackLabel={fallbackLabel}
        />
      </button>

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
          onMouseEnter={clearTimers}
          onMouseLeave={scheduleHoverClose}
        >
          <TurnDetailsCardContent details={details} />
        </div>,
        document.body,
      )}
    </span>
  );
}

export function EngineSwitchDivider({
  fromProvider,
  toProvider,
  toModel,
  sameEngineModelChange = false,
}: {
  fromProvider?: RuntimeProviderRecord;
  toProvider?: RuntimeProviderRecord;
  toModel?: string;
  contextMode?: "continue" | "clean";
  isWarmResume?: boolean;
  returnToProvider?: RuntimeProviderRecord;
  sameEngineModelChange?: boolean;
  fromHasSession?: boolean;
}) {
  const { tr } = useI18n();
  if (!toProvider) return null;
  const fromName = compactEngineLabel(fromProvider);
  const toName = compactEngineLabel(toProvider);
  const modelText = toModel ? formatCompactModelLabel(toModel) : "";
  const targetLabel = modelText && !modelText.toLowerCase().includes(toName.toLowerCase())
    ? `${toName} · ${modelText}`
    : (modelText || toName);

  const text = sameEngineModelChange
    ? (modelText
      ? tr("已切换模型至 {model}", "Switched model to {model}", { model: modelText })
      : tr("已切换模型", "Switched model"))
    : (fromName && fromName !== toName
      ? tr("已从 {from} 切换至 {to}", "Switched from {from} to {to}", { from: fromName, to: targetLabel })
      : tr("已切换至 {to}", "Switched to {to}", { to: targetLabel }));

  return (
    <div className="pp-engine-switch-divider" role="separator">
      <span className="pp-engine-switch-divider-pill">
        <RuntimeEngineIcon provider={toProvider} size={11} />
        <span>{text}</span>
      </span>
    </div>
  );
}
