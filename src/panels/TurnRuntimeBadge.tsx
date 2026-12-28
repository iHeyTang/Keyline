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
import { findRuntimeCatalogEntry, runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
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
import { useRuntimeModelCatalog } from "./RuntimeModelSelect";
import { TurnDetailsCardContent } from "./TurnDetailsButton";
import {
  groupRuntimeProvidersByEngine,
  isExternalRuntimeProvider,
  isKeylineRuntime,
  isRuntimeProviderReady,
  providerDisplayLabel,
  sortRuntimeProvidersByReadiness,
} from "./runtime-provider-picker";

export interface TurnReanswerOptions {
  runtimeModel?: string;
  reasoningEffort?: ReasoningEffortLevel;
  sourceTurnText?: string;
  sourceProviderId?: string;
  sourceModel?: string;
}

function compactEngineLabel(provider?: RuntimeProviderRecord): string {
  if (!provider) return "";
  if (isKeylineRuntime(provider)) return "Keyline AI";
  return findRuntimeCatalogEntry(provider)?.shortName ?? providerDisplayLabel(provider);
}

export function TurnRuntimeBadge({
  provider,
  modelId,
  providers = [],
  canReanswer = false,
  disabled = false,
  buttonMode = "badge",
  sourceTurnText,
  onReanswer,
}: {
  provider?: RuntimeProviderRecord;
  modelId?: string;
  providers?: readonly RuntimeProviderRecord[];
  canReanswer?: boolean;
  disabled?: boolean;
  buttonMode?: "badge" | "action";
  sourceTurnText?: string;
  onReanswer?: (providerId: string, opts?: TurnReanswerOptions) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [pickedProviderId, setPickedProviderId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);

  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const readyGroups = useMemo(() => {
    const groups = groupRuntimeProvidersByEngine(externalProviders);
    const ready = groups.filter((g) => g.slots.some(isRuntimeProviderReady));
    return ready.length > 0 ? ready : groups;
  }, [externalProviders]);

  const selectedProvider = useMemo(() => {
    if (pickedProviderId) {
      return externalProviders.find((p) => p.id === pickedProviderId);
    }
    const otherGroup = readyGroups.find((g) => !provider || runtimeEngineKey(g.primary) !== runtimeEngineKey(provider));
    return otherGroup?.primary ?? readyGroups[0]?.primary;
  }, [pickedProviderId, externalProviders, readyGroups, provider]);

  const { catalog } = useRuntimeModelCatalog(open ? selectedProvider : undefined);
  const models = catalog && selectedProvider && catalog.providerId === selectedProvider.id ? catalog.models : [];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const engineLabel = compactEngineLabel(provider);
  const compactModel = modelId ? formatCompactModelLabel(modelId) : "";
  const badgeText = compactModel
    ? (engineLabel && !compactModel.toLowerCase().includes(engineLabel.toLowerCase())
      ? `${engineLabel} · ${compactModel}`
      : compactModel)
    : engineLabel;

  const interactive = Boolean(canReanswer && onReanswer && readyGroups.length > 0 && !disabled);

  if (buttonMode === "badge" && !badgeText) return null;
  if (buttonMode === "action" && !interactive) return null;

  const triggerReanswer = async (targetProviderId: string, targetModelId?: string) => {
    if (!onReanswer || submitting) return;
    setSubmitting(true);
    try {
      setOpen(false);
      await Promise.resolve(
        onReanswer(targetProviderId, {
          ...(targetModelId ? { runtimeModel: targetModelId } : {}),
          ...(sourceTurnText ? { sourceTurnText } : {}),
          ...(provider?.id ? { sourceProviderId: provider.id } : {}),
          ...(modelId ? { sourceModel: modelId } : {}),
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <span className="pp-turn-runtime-wrap" ref={rootRef}>
      {buttonMode === "action" ? (
        <button
          type="button"
          className="pp-xray-mini-btn pp-turn-reanswer-btn"
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled || submitting}
          title={tr("换用其他引擎或模型重答本轮（保留当前回复方便对比）", "Re-answer this turn with another engine or model (keeps current reply for comparison)")}
          onClick={() => setOpen((v) => !v)}
        >
          {submitting ? tr("重答中…", "Re-answering…") : tr("换引擎重答", "Re-answer")}
        </button>
      ) : interactive ? (
        <button
          type="button"
          className="pp-turn-runtime-badge is-interactive"
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={submitting}
          title={tr(
            "由 {label} 生成 · 点击可换引擎重答本轮（保留原回复）",
            "Generated by {label} · Click to re-answer with another engine",
            { label: badgeText },
          )}
          onClick={() => setOpen((v) => !v)}
        >
          {provider && <RuntimeEngineIcon provider={provider} size={11} />}
          <span>{badgeText}</span>
        </button>
      ) : (
        <span
          className="pp-turn-runtime-badge"
          title={tr("本轮执行引擎：{label}", "Executed by {label}", { label: badgeText })}
        >
          {provider && <RuntimeEngineIcon provider={provider} size={11} />}
          <span>{badgeText}</span>
        </span>
      )}

      {open && interactive && (
        <div
          className="pp-reanswer-popover"
          role="dialog"
          aria-label={tr("换引擎重答本轮", "Re-answer this turn with another engine")}
        >
          <div className="pp-reanswer-head">
            <span className="pp-reanswer-title">{tr("换引擎重答本轮", "Re-answer with another engine")}</span>
            <span className="pp-reanswer-hint">{tr("保留原回复方便对比", "Keeps original reply")}</span>
          </div>
          <div className="pp-reanswer-engine-list">
            {readyGroups.map((group) => {
              const prov = group.primary;
              const isSelected = selectedProvider?.id === prov.id;
              const isSameAsCurrent = Boolean(provider && runtimeEngineKey(prov) === runtimeEngineKey(provider));
              return (
                <button
                  key={group.key}
                  type="button"
                  className="pp-reanswer-engine-pill"
                  data-selected={isSelected || undefined}
                  onClick={() => setPickedProviderId(prov.id)}
                >
                  <RuntimeEngineIcon provider={prov} size={12} monochrome={!isSelected} />
                  <span>{compactEngineLabel(prov)}</span>
                  {isSameAsCurrent && (
                    <span className="pp-reanswer-tag">{tr("当前", "Now")}</span>
                  )}
                </button>
              );
            })}
          </div>
          {selectedProvider && (
            <div className="pp-reanswer-models">
              <button
                type="button"
                className="pp-reanswer-model-item is-primary"
                disabled={submitting}
                onClick={() => { void triggerReanswer(selectedProvider.id); }}
              >
                <span>
                  {tr("立即用 {name} 重答", "Re-answer with {name}", {
                    name: compactEngineLabel(selectedProvider),
                  })}
                </span>
                <span className="pp-reanswer-model-sub">
                  {catalog?.configuredDefault
                    ? formatCompactModelLabel(catalog.configuredDefault)
                    : tr("引擎默认模型", "Engine default")}
                </span>
              </button>
              {models.slice(0, 6).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="pp-reanswer-model-item"
                  disabled={submitting}
                  onClick={() => { void triggerReanswer(selectedProvider.id, m.id); }}
                >
                  <span>{m.displayName || m.id}</span>
                  {m.displayName && m.displayName.toLowerCase() !== m.id.toLowerCase() && (
                    <span className="pp-reanswer-model-sub pp-mono">{m.id}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </span>
  );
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
  providers = [],
  canReanswer = false,
  disabled = false,
  sourceTurnText,
  onReanswer,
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
  providers?: readonly RuntimeProviderRecord[];
  canReanswer?: boolean;
  disabled?: boolean;
  sourceTurnText?: string;
  onReanswer?: (providerId: string, opts?: TurnReanswerOptions) => Promise<void> | void;
}) {
  const { tr, locale } = useI18n();
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [mode, setMode] = useState<"details" | "reanswer">("details");
  const [pickedProviderId, setPickedProviderId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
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
      setMode("details");
    }, 180);
  }, [clearTimers, pinnedOpen]);

  const closeAll = useCallback(() => {
    clearTimers();
    setPinnedOpen(false);
    setHoverOpen(false);
    setMode("details");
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
      }, { preferredHeight: mode === "reanswer" ? 300 : 280 }),
    );
    return true;
  }, [mode]);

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

  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const readyGroups = useMemo(() => {
    const groups = groupRuntimeProvidersByEngine(externalProviders);
    const ready = groups.filter((g) => g.slots.some(isRuntimeProviderReady));
    return ready.length > 0 ? ready : groups;
  }, [externalProviders]);

  const selectedProvider = useMemo(() => {
    if (pickedProviderId) {
      return externalProviders.find((p) => p.id === pickedProviderId);
    }
    const otherGroup = readyGroups.find((g) => !provider || runtimeEngineKey(g.primary) !== runtimeEngineKey(provider));
    return otherGroup?.primary ?? readyGroups[0]?.primary;
  }, [pickedProviderId, externalProviders, readyGroups, provider]);

  const { catalog } = useRuntimeModelCatalog(open && mode === "reanswer" ? selectedProvider : undefined);
  const models = catalog && selectedProvider && catalog.providerId === selectedProvider.id ? catalog.models : [];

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

  const interactiveReanswer = Boolean(canReanswer && onReanswer && readyGroups.length > 0 && !disabled);

  const triggerReanswer = async (targetProviderId: string, targetModelId?: string) => {
    if (!onReanswer || submitting) return;
    setSubmitting(true);
    try {
      closeAll();
      await Promise.resolve(
        onReanswer(targetProviderId, {
          ...(targetModelId ? { runtimeModel: targetModelId } : {}),
          ...(sourceTurnText ? { sourceTurnText } : {}),
          ...(provider?.id ? { sourceProviderId: provider.id } : {}),
          ...(modelId ? { sourceModel: modelId } : {}),
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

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
              setMode("details");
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
          aria-label={mode === "reanswer"
            ? tr("换引擎重答本轮", "Re-answer this turn with another engine")
            : tr("本轮任务详情", "Turn execution details")}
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
          {mode === "reanswer" && interactiveReanswer ? (
            <>
              <div className="pp-reanswer-head">
                <span className="pp-reanswer-title">{tr("换引擎重答本轮", "Re-answer with another engine")}</span>
                <button
                  type="button"
                  className="pp-reanswer-back-btn"
                  onClick={() => setMode("details")}
                >
                  {tr("← 返回详情", "← Details")}
                </button>
              </div>
              <div className="pp-reanswer-engine-list">
                {readyGroups.map((group) => {
                  const prov = group.primary;
                  const isSelected = selectedProvider?.id === prov.id;
                  const isSameAsCurrent = Boolean(provider && runtimeEngineKey(prov) === runtimeEngineKey(provider));
                  return (
                    <button
                      key={group.key}
                      type="button"
                      className="pp-reanswer-engine-pill"
                      data-selected={isSelected || undefined}
                      onClick={() => setPickedProviderId(prov.id)}
                    >
                      <RuntimeEngineIcon provider={prov} size={12} monochrome={!isSelected} />
                      <span>{compactEngineLabel(prov)}</span>
                      {isSameAsCurrent && (
                        <span className="pp-reanswer-tag">{tr("当前", "Now")}</span>
                      )}
                    </button>
                  );
                })}
              </div>
              {selectedProvider && (
                <div className="pp-reanswer-models">
                  <button
                    type="button"
                    className="pp-reanswer-model-item is-primary"
                    disabled={submitting}
                    onClick={() => { void triggerReanswer(selectedProvider.id); }}
                  >
                    <span>
                      {tr("立即用 {name} 重答", "Re-answer with {name}", {
                        name: compactEngineLabel(selectedProvider),
                      })}
                    </span>
                    <span className="pp-reanswer-model-sub">
                      {catalog?.configuredDefault
                        ? formatCompactModelLabel(catalog.configuredDefault)
                        : tr("引擎默认模型", "Engine default")}
                    </span>
                  </button>
                  {models.slice(0, 6).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="pp-reanswer-model-item"
                      disabled={submitting}
                      onClick={() => { void triggerReanswer(selectedProvider.id, m.id); }}
                    >
                      <span>{m.displayName || m.id}</span>
                      {m.displayName && m.displayName.toLowerCase() !== m.id.toLowerCase() && (
                        <span className="pp-reanswer-model-sub pp-mono">{m.id}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <TurnDetailsCardContent
              details={details}
              footer={interactiveReanswer ? (
                <div className="pp-turn-details-section pp-turn-details-reanswer-foot" data-divided="">
                  <button
                    type="button"
                    className="pp-turn-details-reanswer-btn"
                    disabled={submitting}
                    onClick={() => {
                      setPinnedOpen(true);
                      setMode("reanswer");
                    }}
                  >
                    <span>{tr("换引擎重答本轮", "Re-answer with another engine")}</span>
                    <span aria-hidden="true">→</span>
                  </button>
                </div>
              ) : undefined}
            />
          )}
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
  contextMode = "continue",
  isWarmResume = false,
  returnToProvider,
  sameEngineModelChange = false,
  fromHasSession = false,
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
  const returnName = compactEngineLabel(returnToProvider);
  const modelText = toModel ? formatCompactModelLabel(toModel) : "";
  const targetLabel = modelText && !modelText.toLowerCase().includes(toName.toLowerCase())
    ? `${toName} · ${modelText}`
    : (modelText || toName);

  const isClean = contextMode === "clean";
  let text: string;
  if (sameEngineModelChange) {
    if (isClean) {
      text = modelText
        ? tr("已切至 {model} · 干净上下文 · 原 {engine} 会话保留中", "Switched to {model} · Clean context · {engine} session preserved", { model: modelText, engine: toName })
        : tr("干净上下文 · 原 {engine} 会话保留中", "Clean context · {engine} session preserved", { engine: toName });
    } else {
      text = modelText
        ? tr("已切至 {model} · 延续当前会话", "Switched to {model} · Continuing session", { model: modelText })
        : tr("已切换模型 · 延续当前会话", "Switched model · Continuing session");
    }
  } else if (returnName) {
    const modeLabel = isClean ? tr("干净上下文", "Clean context") : tr("延续上下文", "Continue context");
    text = fromName
      ? tr("{from} → {to} · {mode} · 原会话保留中（完成后自动切回）", "{from} → {to} · {mode} · Original session preserved (auto-returns)", {
          from: fromName,
          to: targetLabel,
          mode: modeLabel,
        })
      : tr("已切至 {to} · {mode} · 完成后自动切回 {ret}", "Switched to {to} · {mode} · Auto-returns to {ret}", {
          to: targetLabel,
          mode: modeLabel,
          ret: returnName,
        });
  } else if (isClean) {
    text = fromName
      ? tr("已切至 {to} · 干净上下文 · 原 {from} 会话保留中", "Switched to {to} · Clean context · {from} session preserved", { to: targetLabel, from: fromName })
      : tr("已切至 {to} · 干净上下文（不污染主会话）", "Switched to {to} · Clean context (main session untouched)", { to: targetLabel });
  } else if (isWarmResume) {
    text = fromName && fromHasSession
      ? tr("已切回 {to} · 已续接原会话（{from} 会话同步保留）", "Returned to {to} · Resumed session ({from} session preserved)", { to: targetLabel, from: fromName })
      : tr("已切回 {to} · 已续接原会话", "Returned to {to} · Resumed original session", { to: targetLabel });
  } else {
    text = fromName
      ? tr("已切至 {to} · 延续上下文 · 原 {from} 会话保留中", "Switched to {to} · Continue context · {from} session preserved", { to: targetLabel, from: fromName })
      : tr("已切至 {to} · 延续上下文", "Switched to {to} · Continue context", { to: targetLabel });
  }

  return (
    <div className="pp-engine-switch-divider" role="separator">
      <span
        className="pp-engine-switch-divider-pill"
        data-tone={isClean ? "accent" : isWarmResume ? "ready" : undefined}
      >
        <RuntimeEngineIcon provider={toProvider} size={11} />
        <span>{text}</span>
      </span>
    </div>
  );
}
