import { useEffect, useMemo, useRef, useState } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  ReasoningEffortLevel,
  RuntimeProviderRecord,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import {
  clampReasoningEffortForModel,
  formatReasoningEffortLabel,
  providerSupportsReasoningEffort,
  readProviderReasoningEffort,
  resolveModelReasoningEffortSpec,
} from "../../packages/agent/reasoning-effort.ts";
import { findRuntimeCatalogEntry, runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import {
  buildRuntimeHoverSummary,
  formatCompactModelLabel,
  resolveProviderDefaultModel,
  resolveRuntimeInheritance,
  resolveRuntimeTriggerLabel,
  type RuntimeSelectionValue,
} from "../shared/runtime-inheritance";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { useRuntimeModelCatalog } from "./RuntimeModelSelect";
import "./composer-runtime-tooltip.css";
import {
  groupRuntimeProvidersByEngine,
  isExternalRuntimeProvider,
  isKeylineRuntime,
  isRuntimeProviderReady,
  providerDisplayLabel,
  runtimeModelChoice,
  runtimeModelFromSearch,
  sortRuntimeProvidersByReadiness,
} from "./runtime-provider-picker";

export interface ComposerRuntimePickerProps {
  providers: readonly RuntimeProviderRecord[];
  /** Explicit task / draft override (blank fields inherit from Space or Partner default). */
  value?: RuntimeSelectionValue | null;
  /** Optional Space (project) default tier. */
  space?: Pick<TaskProject, "id" | "name" | "runtimeProviderId" | "runtimeOverride"> | null;
  /** Global Partner default tier. */
  partner?: Pick<AgentProfile, "id" | "name" | "runtimeProviderId" | "runtimeOverride" | "reasoningEffort"> | null;
  scopeLabel?: string;
  popoverPlacement?: "up" | "down";
  variant?: "composer" | "field";
  disabled?: boolean;
  /** Locks the picker to a read-only display chip (used once a Matter has started its primary model session). */
  locked?: boolean;
  lockedReason?: string;
  onChange: (next: RuntimeSelectionValue) => void;
  onResetToDefault?: () => void;
  onOpenRuntimeSettings?: () => void;
}

export type RuntimeSelectionPickerProps = ComposerRuntimePickerProps;

export interface RecentRuntimeSelection {
  providerId: string;
  modelId: string;
  effort: ReasoningEffortLevel | "";
  usedAt: number;
}

const RECENT_RUNTIMES_STORAGE_KEY = "keyline.recent_runtime_selections.v1";
const MAX_RECENT_RUNTIMES = 3;

export function loadRecentRuntimeSelections(): RecentRuntimeSelection[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(RECENT_RUNTIMES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is RecentRuntimeSelection => Boolean(
        item && typeof item === "object"
        && typeof (item as RecentRuntimeSelection).providerId === "string"
        && (item as RecentRuntimeSelection).providerId.trim().length > 0,
      ))
      .slice(0, MAX_RECENT_RUNTIMES)
      .map((item) => ({
        providerId: item.providerId.trim(),
        modelId: typeof item.modelId === "string" ? item.modelId.trim() : "",
        effort: (item.effort === "low" || item.effort === "medium" || item.effort === "high" || item.effort === "max" || item.effort === "xhigh")
          ? item.effort
          : "",
        usedAt: typeof item.usedAt === "number" ? item.usedAt : 0,
      }));
  } catch {
    return [];
  }
}

export function recordRecentRuntimeSelection(entry: {
  providerId: string;
  modelId: string;
  effort: ReasoningEffortLevel | "";
}): RecentRuntimeSelection[] {
  const providerId = entry.providerId.trim();
  if (!providerId) return loadRecentRuntimeSelections();
  const modelId = entry.modelId.trim();
  const effort = entry.effort;
  const dedupKey = `${providerId}|${modelId}|${effort}`;
  const current = loadRecentRuntimeSelections().filter(
    (item) => `${item.providerId}|${item.modelId}|${item.effort}` !== dedupKey,
  );
  const next: RecentRuntimeSelection[] = [
    { providerId, modelId, effort, usedAt: Date.now() },
    ...current,
  ].slice(0, MAX_RECENT_RUNTIMES);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(RECENT_RUNTIMES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota / private mode
  }
  return next;
}

function compactEngineName(provider?: RuntimeProviderRecord): string {
  if (!provider) return "";
  if (isKeylineRuntime(provider)) return "Keyline AI";
  return findRuntimeCatalogEntry(provider)?.shortName ?? providerDisplayLabel(provider);
}

function ensureSelectedVisible(container: HTMLElement | null) {
  if (!container) return;
  const selected = container.querySelector<HTMLElement>('[data-selected="true"]');
  if (!selected) return;
  const top = selected.offsetTop;
  const bottom = top + selected.offsetHeight;
  if (top < container.scrollTop) {
    container.scrollTop = Math.max(0, top - 4);
  } else if (bottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = bottom - container.clientHeight + 4;
  }
}

export function ComposerRuntimePicker({
  providers,
  value,
  space,
  partner,
  scopeLabel,
  popoverPlacement = "up",
  variant = "composer",
  disabled = false,
  locked = false,
  lockedReason,
  onChange,
  onResetToDefault,
  onOpenRuntimeSettings,
}: ComposerRuntimePickerProps) {
  const { tr, locale } = useI18n();
  const shortLocale: "zh" | "en" = locale.startsWith("en") ? "en" : "zh";
  const resolvedScopeLabel = scopeLabel ?? tr("当前任务", "this task");
  const [open, setOpen] = useState(false);
  const [catalogRequested, setCatalogRequested] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [recentSelections, setRecentSelections] = useState<RecentRuntimeSelection[]>(() => loadRecentRuntimeSelections());
  const rootRef = useRef<HTMLDivElement>(null);
  const engineListRef = useRef<HTMLDivElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const searchIme = useImeCompositionGuard();

  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const engineGroups = useMemo(
    () => groupRuntimeProvidersByEngine(externalProviders),
    [externalProviders],
  );
  const visibleGroups = useMemo(() => {
    const readyGroups = engineGroups.filter((g) => g.slots.some(isRuntimeProviderReady));
    return readyGroups.length > 0 ? readyGroups : engineGroups;
  }, [engineGroups]);

  const resolved = useMemo(
    () => resolveRuntimeInheritance({
      providers: externalProviders,
      override: value,
      space,
      partner,
    }),
    [externalProviders, value, space, partner],
  );

  const activeProvider = resolved.effectiveProvider
    ?? visibleGroups[0]?.primary
    ?? externalProviders[0];

  const { catalog, loading, fetchCatalog } = useRuntimeModelCatalog(
    (open || catalogRequested) ? activeProvider : undefined,
  );

  useEffect(() => {
    if (open) setCatalogRequested(true);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setModelQuery("");
      return;
    }
    setRecentSelections(loadRecentRuntimeSelections());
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
    const frameId = window.requestAnimationFrame(() => {
      ensureSelectedVisible(engineListRef.current);
      ensureSelectedVisible(modelListRef.current);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const frameId = window.requestAnimationFrame(() => {
      ensureSelectedVisible(modelListRef.current);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [open, activeProvider?.id, catalog?.providerId]);

  const providerById = useMemo(
    () => new Map(externalProviders.map((p) => [p.id, p])),
    [externalProviders],
  );
  const validRecentSelections = useMemo(
    () => recentSelections
      .map((item) => ({ item, provider: providerById.get(item.providerId) }))
      .filter((entry): entry is { item: RecentRuntimeSelection; provider: RuntimeProviderRecord } => Boolean(entry.provider))
      .slice(0, MAX_RECENT_RUNTIMES),
    [recentSelections, providerById],
  );

  if (externalProviders.length === 0) return null;

  const activeChoice = runtimeModelChoice(activeProvider, catalog, resolved.effectiveModel);
  const models = catalog?.providerId === activeProvider?.id ? catalog.models : [];
  const trimmedQuery = modelQuery.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const filteredModels = normalizedQuery
    ? models.filter((m) => (
        m.id.toLowerCase().includes(normalizedQuery)
        || m.displayName.toLowerCase().includes(normalizedQuery)
        || (m.description?.toLowerCase().includes(normalizedQuery) ?? false)
      ))
    : models;

  const activeEffortSpec = activeProvider
    ? resolveModelReasoningEffortSpec({
        provider: activeProvider,
        modelId: activeChoice.id || undefined,
        catalog,
      })
    : { supported: [] };
  const supportsEffort = Boolean(
    activeProvider
    && providerSupportsReasoningEffort(activeProvider)
    && activeEffortSpec.supported.length > 0,
  );
  const effectiveEffort: ReasoningEffortLevel | "" = resolved.effectiveReasoningEffort
    ? (clampReasoningEffortForModel(resolved.effectiveReasoningEffort, activeEffortSpec.supported) ?? "")
    : "";

  const builtin = isKeylineRuntime(activeProvider);
  const engineLabel = compactEngineName(activeProvider) || tr("选择引擎", "Select engine");
  const modelMatch = models.find((m) => m.id === resolved.effectiveModel);
  const compactModel = resolved.effectiveModel
    ? formatCompactModelLabel(resolved.effectiveModel, modelMatch?.displayName)
    : "";
  const effortShort = effectiveEffort
    ? formatReasoningEffortLabel(effectiveEffort, shortLocale)
    : "";
  const providerDefaultEffort = supportsEffort
    ? clampReasoningEffortForModel(
        readProviderReasoningEffort(activeProvider) ?? activeEffortSpec.defaultEffort,
        activeEffortSpec.supported,
      )
    : undefined;
  const providerDefaultEffortShort = providerDefaultEffort
    ? formatReasoningEffortLabel(providerDefaultEffort, shortLocale)
    : "";

  const triggerText = resolveRuntimeTriggerLabel({
    variant,
    engineLabel,
    compactModel,
    effortLabel: effortShort,
  });

  const inheritedLabel = resolved.inheritedSource === "space" && resolved.spaceName
    ? tr("跟随空间「{name}」", "Space: {name}", { name: resolved.spaceName })
    : tr("跟随全局默认", "Global default");

  const defaultModelHint = activeChoice.defaultHint || resolveProviderDefaultModel(activeProvider);
  const hoverSummary = buildRuntimeHoverSummary({
    engineLabel,
    effectiveModel: resolved.effectiveModel,
    modelDisplayName: modelMatch?.displayName,
    defaultModelHint,
    hideModelId: builtin,
    effectiveEffortLabel: effortShort,
    defaultEffortLabel: providerDefaultEffortShort,
    supportsEffort,
    isOverridden: resolved.isOverridden,
    scopeLabel: resolvedScopeLabel,
    inheritedLabel,
    locale: shortLocale,
  });

  const tooltipContent = (
    <span className="pp-runtime-tooltip-card">
      <span className="pp-runtime-tooltip-head">
        <span className="pp-runtime-tooltip-engine">
          {activeProvider && (
            <span className="pp-runtime-tooltip-engine-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={activeProvider} size={12} />
            </span>
          )}
          <span>{hoverSummary.engineLabel}</span>
        </span>
        <span
          className="pp-runtime-tooltip-source"
          data-overridden={(locked || hoverSummary.isOverridden) || undefined}
        >
          {locked ? tr("本任务已锁定", "Locked for task") : hoverSummary.sourceLabel}
        </span>
      </span>
      <span className="pp-runtime-tooltip-rows">
        {hoverSummary.rows.map((row) => (
          <span key={row.id} className="pp-runtime-tooltip-row">
            <span className="pp-runtime-tooltip-key">{row.label}</span>
            <span className="pp-runtime-tooltip-val" data-mono={row.mono || undefined}>
              <span>{row.value}</span>
              {row.secondary && (
                <span className="pp-runtime-tooltip-sub">{row.secondary}</span>
              )}
            </span>
          </span>
        ))}
        {locked && (
          <span className="pp-runtime-tooltip-row pp-runtime-tooltip-lock-note">
            <span>
              {lockedReason ?? tr(
                "主对话保持单模型以维持上下文与缓存连续；如需其他引擎协助，直接在对话中说明即可。",
                "Primary model stays locked to keep session & cache intact. Ask in chat to delegate a step to another engine.",
              )}
            </span>
          </span>
        )}
      </span>
    </span>
  );

  const emitRuntimeChange = (next: {
    providerId: string;
    modelId: string;
    effort: ReasoningEffortLevel | "";
  }) => {
    const matchesInherited = next.providerId === resolved.inheritedProviderId
      && next.modelId === resolved.inheritedModel
      && next.effort === resolved.inheritedReasoningEffort;
    if (matchesInherited) {
      if (onResetToDefault) {
        onResetToDefault();
      } else {
        onChange({ runtimeProviderId: null, runtimeModel: null, reasoningEffort: null });
      }
      return;
    }
    const providerOverride = next.providerId && next.providerId !== resolved.inheritedProviderId
      ? next.providerId
      : (next.modelId || next.effort ? (next.providerId || null) : null);
    if (next.providerId) {
      setRecentSelections(recordRecentRuntimeSelection(next));
    }
    onChange({
      runtimeProviderId: providerOverride,
      runtimeModel: next.modelId || null,
      reasoningEffort: next.effort || null,
    });
  };

  const handleSelectEngine = (targetProvider: RuntimeProviderRecord) => {
    const isSameEngine = Boolean(
      activeProvider && runtimeEngineKey(activeProvider) === runtimeEngineKey(targetProvider),
    );
    if (isSameEngine && targetProvider.id === resolved.effectiveProviderId) return;
    setModelQuery("");
    const matchesInheritedEngine = targetProvider.id === resolved.inheritedProviderId;
    emitRuntimeChange({
      providerId: targetProvider.id,
      modelId: matchesInheritedEngine ? resolved.inheritedModel : "",
      effort: matchesInheritedEngine ? resolved.inheritedReasoningEffort : "",
    });
  };

  const handleSelectModel = (nextModelId: string) => {
    if (!activeProvider) return;
    const nextSpec = resolveModelReasoningEffortSpec({
      provider: activeProvider,
      modelId: nextModelId || undefined,
      catalog,
    });
    const clampedEffort: ReasoningEffortLevel | "" = effectiveEffort
      ? (clampReasoningEffortForModel(effectiveEffort, nextSpec.supported) ?? "")
      : "";
    emitRuntimeChange({
      providerId: activeProvider.id,
      modelId: nextModelId,
      effort: clampedEffort,
    });
  };

  const handleSelectEffort = (nextEffort: ReasoningEffortLevel | "") => {
    if (!activeProvider) return;
    emitRuntimeChange({
      providerId: activeProvider.id,
      modelId: resolved.effectiveModel,
      effort: nextEffort,
    });
  };

  const handleReset = () => {
    if (onResetToDefault) {
      onResetToDefault();
    } else {
      onChange({ runtimeProviderId: null, runtimeModel: null, reasoningEffort: null });
    }
    setOpen(false);
  };

  const exactModelMatch = Boolean(
    trimmedQuery && models.some((m) => m.id.toLowerCase() === normalizedQuery),
  );

  return (
    <div
      className="pp-runtime-picker"
      data-variant={variant}
      data-open={open || undefined}
      onPointerEnter={() => setCatalogRequested(true)}
      ref={rootRef}
    >
      <Tooltip
        className="pp-runtime-tooltip-anchor"
        placement="up"
        delay={180}
        content={tooltipContent}
        renderAnchor={(tooltipProps) => locked ? (
          <span
            {...tooltipProps}
            className="pp-runtime-trigger pp-runtime-trigger-locked"
            data-locked="true"
            role="status"
            aria-label={tr("主模型已锁定：{label}", "Primary model locked: {label}", { label: triggerText })}
          >
            {activeProvider && (
              <span className="pp-runtime-trigger-icon" aria-hidden="true">
                <RuntimeEngineIcon provider={activeProvider} size={13} />
              </span>
            )}
            <span className="pp-runtime-trigger-label">{triggerText}</span>
            <svg
              className="pp-runtime-lock-icon"
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3.5" y="7.5" width="9" height="6.2" rx="1.6" />
              <path d="M5.5 7.5V5.3a2.5 2.5 0 0 1 5 0v2.2" />
            </svg>
          </span>
        ) : (
          <button
            {...tooltipProps}
            type="button"
            className="pp-runtime-trigger"
            data-open={open || undefined}
            data-overridden={resolved.isOverridden || undefined}
            disabled={disabled}
            aria-haspopup="dialog"
            aria-expanded={open}
            onFocus={() => setCatalogRequested(true)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setOpen((prev) => !prev)}
          >
            {activeProvider && (
              <span className="pp-runtime-trigger-icon" aria-hidden="true">
                <RuntimeEngineIcon provider={activeProvider} size={13} />
              </span>
            )}
            <span className="pp-runtime-trigger-label">{triggerText}</span>
            {resolved.isOverridden && <span className="pp-safety-override-dot" aria-hidden="true" />}
            <svg
              className="pp-safety-trigger-chevron"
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
              <path d="m3.5 4.75 2.5 2.5 2.5-2.5" />
            </svg>
          </button>
        )}
      />

      {!locked && open && (
        <div
          className="pp-runtime-popover"
          data-placement={popoverPlacement}
          role="dialog"
          aria-label={tr("选择执行引擎与基模", "Choose runtime and model")}
        >
          <div className="pp-runtime-popover-head">
            <span className="pp-runtime-popover-title">{tr("执行引擎与基模", "Runtime & Model")}</span>
            {resolved.isOverridden ? (
              <button type="button" className="pp-text-link pp-runtime-reset-link" onClick={handleReset}>
                {tr("恢复默认", "Reset")}
              </button>
            ) : (
              <span className="pp-runtime-popover-source">{inheritedLabel}</span>
            )}
          </div>

          {validRecentSelections.length > 0 && (
            <div className="pp-runtime-popover-section pp-runtime-recent-section">
              <div className="pp-runtime-section-label">{tr("最近常用", "Recent")}</div>
              <div className="pp-runtime-recent-row">
                {validRecentSelections.map(({ item, provider }) => {
                  const isCurrent = item.providerId === resolved.effectiveProviderId
                    && item.modelId === resolved.effectiveModel
                    && item.effort === effectiveEffort;
                  const recentParts = [
                    compactEngineName(provider),
                    item.modelId ? formatCompactModelLabel(item.modelId) : "",
                    item.effort ? formatReasoningEffortLabel(item.effort, shortLocale) : "",
                  ].filter(Boolean);
                  return (
                    <button
                      key={`${item.providerId}|${item.modelId}|${item.effort}`}
                      type="button"
                      className="pp-runtime-recent-chip"
                      data-selected={isCurrent || undefined}
                      onClick={() => {
                        emitRuntimeChange({
                          providerId: item.providerId,
                          modelId: item.modelId,
                          effort: item.effort,
                        });
                        setOpen(false);
                      }}
                    >
                      <RuntimeEngineIcon provider={provider} size={11} monochrome={!isCurrent} />
                      <span>{recentParts.join(" · ")}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="pp-runtime-popover-body" data-single-pane={!activeProvider || undefined}>
            <div className="pp-runtime-engine-pane">
              <div className="pp-runtime-section-head pp-runtime-pane-head">
                <span className="pp-runtime-section-label">{tr("引擎", "Engine")}</span>
              </div>
              <div
                ref={engineListRef}
                className="pp-runtime-engine-list"
                role="listbox"
                aria-label={tr("选择执行引擎", "Choose runtime engine")}
              >
                {visibleGroups.map((group) => {
                  const prov = group.primary;
                  const engineName = compactEngineName(prov);
                  const isSelected = Boolean(
                    activeProvider
                    && (group.slots.some((s) => s.id === activeProvider.id)
                      || runtimeEngineKey(prov) === runtimeEngineKey(activeProvider)),
                  );
                  const ready = group.slots.some(isRuntimeProviderReady);
                  return (
                    <button
                      key={group.key}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className="pp-runtime-engine-item"
                      data-selected={isSelected || undefined}
                      data-unavailable={!ready || undefined}
                      title={engineName}
                      onClick={() => handleSelectEngine(prov)}
                    >
                      <span className="pp-runtime-engine-item-icon" aria-hidden="true">
                        <RuntimeEngineIcon provider={prov} size={14} monochrome={!isSelected} />
                      </span>
                      <span className="pp-runtime-engine-item-name">{engineName}</span>
                      {isSelected && (
                        <svg
                          className="pp-runtime-engine-item-chevron"
                          width="11"
                          height="11"
                          viewBox="0 0 12 12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m4.5 2.75 3.25 3.25-3.25 3.25" />
                        </svg>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {activeProvider && (
              <div className="pp-runtime-model-pane">
                <div className="pp-runtime-model-section">
                  <div className="pp-runtime-section-head pp-runtime-pane-head">
                    <span className="pp-runtime-section-label">{tr("模型", "Model")}</span>
                    <button
                      type="button"
                      className="pp-runtime-refresh-link"
                      disabled={loading}
                      onClick={() => fetchCatalog(true)}
                    >
                      {loading ? tr("读取中…", "Loading…") : tr("刷新", "Refresh")}
                    </button>
                  </div>
                  {(models.length >= 6 || !builtin) && (
                    <input
                      type="text"
                      className="pp-runtime-model-search"
                      value={modelQuery}
                      placeholder={builtin
                        ? tr("筛选模型…", "Filter models…")
                        : tr("筛选或输入模型 ID…", "Filter or enter model ID…")}
                      aria-label={tr("筛选或输入模型 ID", "Filter or enter model ID")}
                      onChange={(e) => setModelQuery(e.target.value)}
                      onCompositionStart={searchIme.onCompositionStart}
                      onCompositionEnd={searchIme.onCompositionEnd}
                      onBlur={searchIme.onBlur}
                      onKeyDown={(e) => {
                        if (searchIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                        if (e.key !== "Enter") return;
                        e.preventDefault();
                        const picked = runtimeModelFromSearch(activeProvider, filteredModels, trimmedQuery);
                        if (picked) {
                          handleSelectModel(picked);
                          setModelQuery("");
                        }
                      }}
                    />
                  )}
                  <div
                    ref={modelListRef}
                    className="pp-runtime-model-list"
                    role="listbox"
                    aria-label={tr("选择模型", "Choose model")}
                  >
                    {!trimmedQuery && !activeChoice.defaultUnavailable && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={!activeChoice.id}
                        className="pp-runtime-model-option"
                        data-selected={!activeChoice.id || undefined}
                        onClick={() => handleSelectModel("")}
                      >
                        <span className="pp-runtime-model-option-copy">
                          <span className="pp-runtime-model-option-name">{tr("沿用引擎默认", "Engine default")}</span>
                          {activeChoice.defaultHint && (
                            <span className="pp-runtime-model-option-id pp-mono">{activeChoice.defaultHint}</span>
                          )}
                        </span>
                        {!activeChoice.id && <span className="pp-runtime-option-check" aria-hidden="true">✓</span>}
                      </button>
                    )}

                    {!builtin && activeChoice.id && !models.some((m) => m.id === activeChoice.id) && !trimmedQuery && (
                      <button
                        type="button"
                        role="option"
                        aria-selected
                        className="pp-runtime-model-option"
                        data-selected="true"
                        onClick={() => handleSelectModel(activeChoice.id)}
                      >
                        <span className="pp-runtime-model-option-copy">
                          <span className="pp-runtime-model-option-name pp-mono">{activeChoice.id}</span>
                          <span className="pp-runtime-model-option-id">{tr("自定义", "Custom")}</span>
                        </span>
                        <span className="pp-runtime-option-check" aria-hidden="true">✓</span>
                      </button>
                    )}

                    {filteredModels.map((model) => {
                      const isSelected = activeChoice.id === model.id;
                      const showId = !builtin && model.displayName.toLowerCase() !== model.id.toLowerCase();
                      return (
                        <button
                          key={model.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className="pp-runtime-model-option"
                          data-selected={isSelected || undefined}
                          onClick={() => handleSelectModel(model.id)}
                        >
                          <span className="pp-runtime-model-option-copy">
                            <span className="pp-runtime-model-option-name">{model.displayName}</span>
                            {showId && <span className="pp-runtime-model-option-id pp-mono">{model.id}</span>}
                          </span>
                          {isSelected && <span className="pp-runtime-option-check" aria-hidden="true">✓</span>}
                        </button>
                      );
                    })}

                    {!builtin && trimmedQuery && !exactModelMatch && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="pp-runtime-model-option"
                        onClick={() => {
                          handleSelectModel(trimmedQuery);
                          setModelQuery("");
                        }}
                      >
                        <span className="pp-runtime-model-option-copy">
                          <span className="pp-runtime-model-option-name">
                            {tr("使用自定义模型「{id}」", "Use custom model \"{id}\"", { id: trimmedQuery })}
                          </span>
                        </span>
                      </button>
                    )}

                    {builtin && trimmedQuery && filteredModels.length === 0 && (
                      <div className="pp-runtime-model-empty">
                        {tr("没有匹配的模型", "No matching models")}
                      </div>
                    )}
                  </div>
                </div>

                {supportsEffort && (
                  <div className="pp-runtime-effort-section">
                    <div className="pp-runtime-section-label">{tr("思考深度", "Reasoning Effort")}</div>
                    <div className="pp-runtime-effort-row" role="radiogroup" aria-label={tr("选择思考深度", "Choose reasoning effort")}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!effectiveEffort}
                        className="pp-runtime-effort-pill"
                        data-selected={!effectiveEffort || undefined}
                        onClick={() => handleSelectEffort("")}
                      >
                        {tr("默认", "Default")}
                      </button>
                      {activeEffortSpec.supported.map((level) => {
                        const selected = effectiveEffort === level;
                        return (
                          <button
                            key={level}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className="pp-runtime-effort-pill"
                            data-selected={selected || undefined}
                            onClick={() => handleSelectEffort(level)}
                          >
                            {formatReasoningEffortLabel(level, shortLocale)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="pp-runtime-popover-foot">
            <span
              className="pp-safety-popover-note"
              title={resolved.isOverridden
                ? tr("仅对{scopeLabel}生效 · 后续轮次将沿用本次选择", "Applies to {scopeLabel} and its upcoming turns", { scopeLabel: resolvedScopeLabel })
                : tr("当前{inherited} · 切换仅对{scopeLabel}生效", "Using {inherited} · changes apply to {scopeLabel}", {
                    inherited: inheritedLabel,
                    scopeLabel: resolvedScopeLabel,
                  })}
            >
              {tr("仅对{scopeLabel}生效", "Applies to {scopeLabel} only", { scopeLabel: resolvedScopeLabel })}
            </span>
            {onOpenRuntimeSettings && (
              <button
                type="button"
                className="pp-text-link pp-runtime-manage-link"
                onClick={() => {
                  setOpen(false);
                  onOpenRuntimeSettings();
                }}
              >
                {tr("管理执行引擎 →", "Manage runtimes →")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export const RuntimeSelectionPicker = ComposerRuntimePicker;
