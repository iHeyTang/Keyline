import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfile,
  MatterEngineSessionSummary,
  ReasoningEffortLevel,
  RuntimeProviderRecord,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import {
  clampReasoningEffortForModel,
  formatReasoningEffortLabel,
  providerSupportsReasoningEffort,
  resolveModelReasoningEffortSpec,
} from "../../packages/agent/reasoning-effort.ts";
import { findRuntimeCatalogEntry, runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import {
  formatCompactModelLabel,
  resolveRuntimeInheritance,
  type RuntimeSelectionValue,
} from "../shared/runtime-inheritance";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { useRuntimeModelCatalog } from "./RuntimeModelSelect";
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
  onChange: (next: RuntimeSelectionValue) => void;
  onResetToDefault?: () => void;
  onOpenRuntimeSettings?: () => void;
  /** Active preserved per-engine sessions in the current Matter (shows warm-session dots & cache reassurance). */
  engineSessions?: readonly MatterEngineSessionSummary[];
  /** Next-turn context mode (only rendered inside an active Matter when onContextModeChange is provided). */
  contextMode?: "continue" | "clean";
  onContextModeChange?: (mode: "continue" | "clean") => void;
  /** Candidate primary engine to return to when user opts into a one-shot cross-engine turn. */
  returnTargetProvider?: RuntimeProviderRecord | null;
  autoReturn?: boolean;
  onAutoReturnChange?: (enabled: boolean) => void;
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

export function ComposerRuntimePicker({
  providers,
  value,
  space,
  partner,
  scopeLabel,
  popoverPlacement = "up",
  variant = "composer",
  disabled = false,
  onChange,
  onResetToDefault,
  onOpenRuntimeSettings,
  engineSessions,
  contextMode = "continue",
  onContextModeChange,
  returnTargetProvider,
  autoReturn = false,
  onAutoReturnChange,
}: ComposerRuntimePickerProps) {
  const { tr, locale } = useI18n();
  const shortLocale: "zh" | "en" = locale.startsWith("en") ? "en" : "zh";
  const resolvedScopeLabel = scopeLabel ?? tr("当前任务", "this task");
  const [open, setOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [recentSelections, setRecentSelections] = useState<RecentRuntimeSelection[]>(() => loadRecentRuntimeSelections());
  const rootRef = useRef<HTMLDivElement>(null);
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

  const { catalog, loading, fetchCatalog } = useRuntimeModelCatalog(open ? activeProvider : undefined);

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
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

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

  const engineLabel = compactEngineName(activeProvider) || tr("选择引擎", "Select engine");
  const modelMatch = models.find((m) => m.id === resolved.effectiveModel);
  const compactModel = resolved.effectiveModel
    ? formatCompactModelLabel(resolved.effectiveModel, modelMatch?.displayName)
    : "";
  const effortShort = effectiveEffort
    ? formatReasoningEffortLabel(effectiveEffort, shortLocale)
    : "";

  const triggerParts = [engineLabel, compactModel, effortShort].filter(Boolean);
  const triggerText = triggerParts.join(" · ");

  const inheritedLabel = resolved.inheritedSource === "space" && resolved.spaceName
    ? tr("跟随空间「{name}」", "Space: {name}", { name: resolved.spaceName })
    : tr("跟随全局默认", "Global default");

  const tooltipTitle = resolved.isOverridden
    ? tr(
        "当前大脑：{current}（{scopeLabel}已指定 · 默认{inherited}）",
        "Active brain: {current} (custom for {scopeLabel} · default: {inherited})",
        { current: triggerText, scopeLabel: resolvedScopeLabel, inherited: inheritedLabel },
      )
    : tr(
        "当前大脑：{current}（{inherited}）· 点击随时切换引擎与基模",
        "Active brain: {current} ({inherited}) · Click to switch runtime & model",
        { current: triggerText, inherited: inheritedLabel },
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

  const providerById = useMemo(
    () => new Map(externalProviders.map((p) => [p.id, p])),
    [externalProviders],
  );
  const preservedSessionByEngineKey = useMemo(() => {
    const map = new Map<string, { turnCount: number; updatedAt: number; provider: RuntimeProviderRecord }>();
    if (!engineSessions?.length) return map;
    for (const session of engineSessions) {
      const prov = providerById.get(session.runtimeProviderId);
      if (!prov) continue;
      const key = runtimeEngineKey(prov);
      const prev = map.get(key);
      if (!prev || session.updatedAt > prev.updatedAt) {
        map.set(key, {
          turnCount: Math.max(prev?.turnCount ?? 0, session.turnCount ?? 0),
          updatedAt: session.updatedAt,
          provider: prov,
        });
      }
    }
    return map;
  }, [engineSessions, providerById]);

  const activeEngineKey = activeProvider ? runtimeEngineKey(activeProvider) : undefined;
  const activePreservedSession = activeEngineKey ? preservedSessionByEngineKey.get(activeEngineKey) : undefined;
  const latestOtherPreservedSession = useMemo(() => {
    let best: { turnCount: number; updatedAt: number; provider: RuntimeProviderRecord } | undefined;
    for (const [key, entry] of preservedSessionByEngineKey.entries()) {
      if (activeEngineKey && key === activeEngineKey) continue;
      if (!best || entry.updatedAt > best.updatedAt) best = entry;
    }
    return best;
  }, [preservedSessionByEngineKey, activeEngineKey]);

  const canToggleAutoReturn = Boolean(
    onAutoReturnChange
    && returnTargetProvider
    && activeProvider
    && returnTargetProvider.id !== activeProvider.id
    && runtimeEngineKey(returnTargetProvider) !== runtimeEngineKey(activeProvider),
  );
  const returnTargetName = returnTargetProvider ? compactEngineName(returnTargetProvider) : "";
  const showTurnModeControls = Boolean(onContextModeChange || canToggleAutoReturn);
  const hasOneShotModifier = contextMode === "clean" || Boolean(autoReturn && canToggleAutoReturn);
  const validRecentSelections = useMemo(
    () => recentSelections
      .map((item) => ({ item, provider: providerById.get(item.providerId) }))
      .filter((entry): entry is { item: RecentRuntimeSelection; provider: RuntimeProviderRecord } => Boolean(entry.provider))
      .slice(0, MAX_RECENT_RUNTIMES),
    [recentSelections, providerById],
  );

  const builtin = isKeylineRuntime(activeProvider);
  const exactModelMatch = Boolean(
    trimmedQuery && models.some((m) => m.id.toLowerCase() === normalizedQuery),
  );

  return (
    <div className="pp-runtime-picker" data-variant={variant} ref={rootRef}>
      <button
        type="button"
        className="pp-runtime-trigger"
        data-open={open || undefined}
        data-overridden={resolved.isOverridden || undefined}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tooltipTitle}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
      >
        {activeProvider && (
          <span className="pp-runtime-trigger-icon" aria-hidden="true">
            <RuntimeEngineIcon provider={activeProvider} size={13} />
          </span>
        )}
        <span className="pp-runtime-trigger-label">{triggerText}</span>
        {hasOneShotModifier ? (
          <span
            className="pp-runtime-mode-dot"
            aria-hidden="true"
            title={contextMode === "clean" && autoReturn && returnTargetName
              ? tr("本轮干净上下文，完成后自动切回 {name}", "Clean context for next turn, then auto-return to {name}", { name: returnTargetName })
              : contextMode === "clean"
                ? tr("本轮干净上下文（不污染主线缓存）", "Clean context for next turn (main session preserved)")
                : tr("仅跑本轮，完成后自动切回 {name}", "Next turn only, then auto-return to {name}", { name: returnTargetName })}
          />
        ) : (
          resolved.isOverridden && <span className="pp-safety-override-dot" aria-hidden="true" />
        )}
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

      {open && (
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

          <div className="pp-runtime-popover-section">
            <div className="pp-runtime-section-head">
              <span className="pp-runtime-section-label">{tr("引擎", "Engine")}</span>
              {preservedSessionByEngineKey.size > 0 && (
                <span className="pp-runtime-session-legend" title={tr("绿点表示该引擎在本任务中已有保留会话与缓存，切回即可续接", "Green dot marks engines with a preserved session & cache in this task")}>
                  <span className="pp-runtime-session-dot" aria-hidden="true" />
                  <span>{tr("会话保留", "Session saved")}</span>
                </span>
              )}
            </div>
            <div className="pp-runtime-engine-grid" role="listbox" aria-label={tr("选择执行引擎", "Choose runtime engine")}>
              {visibleGroups.map((group) => {
                const prov = group.primary;
                const isSelected = Boolean(
                  activeProvider
                  && (group.slots.some((s) => s.id === activeProvider.id)
                    || runtimeEngineKey(prov) === runtimeEngineKey(activeProvider)),
                );
                const ready = group.slots.some(isRuntimeProviderReady);
                const preserved = preservedSessionByEngineKey.get(group.key);
                const preservedTitle = preserved
                  ? (preserved.turnCount > 0
                    ? tr("已保留 {n} 轮会话 · 切回自动续接缓存", "{n} turns preserved · resumes cached session", { n: preserved.turnCount })
                    : tr("已保留会话 · 切回自动续接缓存", "Session preserved · resumes cache"))
                  : undefined;
                return (
                  <button
                    key={group.key}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="pp-runtime-engine-pill"
                    data-selected={isSelected || undefined}
                    data-unavailable={!ready || undefined}
                    title={preservedTitle}
                    onClick={() => handleSelectEngine(prov)}
                  >
                    <RuntimeEngineIcon provider={prov} size={13} monochrome={!isSelected} />
                    <span className="pp-runtime-engine-pill-name">{compactEngineName(prov)}</span>
                    {preserved && (
                      <span className="pp-runtime-session-dot" aria-label={tr("已保留会话", "Session preserved")} />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {activeProvider && (
            <div className="pp-runtime-popover-section">
              <div className="pp-runtime-section-head">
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
              <div className="pp-runtime-model-list" role="listbox" aria-label={tr("选择模型", "Choose model")}>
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
              </div>
            </div>
          )}

          {supportsEffort && (
            <div className="pp-runtime-popover-section">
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

          {showTurnModeControls && (
            <div className="pp-runtime-popover-section pp-runtime-turn-options">
              {canToggleAutoReturn && onAutoReturnChange && (
                <div className="pp-runtime-turn-group">
                  <div className="pp-runtime-section-head">
                    <span className="pp-runtime-section-label">{tr("切换方式", "Switch mode")}</span>
                    {autoReturn && (
                      <span className="pp-runtime-turn-once-tag">{tr("子任务 · 仅本轮", "Sub-task · next turn")}</span>
                    )}
                  </div>
                  <div className="pp-runtime-effort-row" role="radiogroup" aria-label={tr("选择切换方式", "Choose switch mode")}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!autoReturn}
                      className="pp-runtime-effort-pill"
                      data-selected={!autoReturn || undefined}
                      onClick={() => onAutoReturnChange(false)}
                    >
                      {tr("切换主大脑", "Switch main brain")}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={autoReturn}
                      className="pp-runtime-effort-pill"
                      data-selected={autoReturn || undefined}
                      onClick={() => onAutoReturnChange(true)}
                    >
                      {tr("派单并交回 {from}", "Delegate & return to {from}", { from: returnTargetName })}
                    </button>
                  </div>
                  <span className="pp-runtime-turn-hint">
                    {autoReturn
                      ? tr("以子任务收在对话流内，{to} 开新上下文完成后自动交回 {from} 续接原会话", "Runs as an inline sub-task on {to} and returns results to {from}'s preserved session", {
                          to: engineLabel,
                          from: returnTargetName,
                        })
                      : tr("改由 {to} 作为主大脑继续对话，原 {from} 会话与缓存仍保留", "Continue chatting with {to} as the main brain; {from}'s session & cache stay preserved", {
                          to: engineLabel,
                          from: returnTargetName,
                        })}
                  </span>
                </div>
              )}

              {onContextModeChange && (
                <div className="pp-runtime-turn-group">
                  <div className="pp-runtime-section-head">
                    <span className="pp-runtime-section-label">{tr("本轮上下文", "Next-turn context")}</span>
                    {contextMode === "clean" && !autoReturn && (
                      <span className="pp-runtime-turn-once-tag">{tr("仅本轮", "Next turn only")}</span>
                    )}
                  </div>
                  <div className="pp-runtime-effort-row" role="radiogroup" aria-label={tr("选择本轮上下文模式", "Choose context mode for next turn")}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={contextMode !== "clean"}
                      className="pp-runtime-effort-pill"
                      data-selected={contextMode !== "clean" || undefined}
                      onClick={() => onContextModeChange("continue")}
                    >
                      {tr("延续上下文", "Continue context")}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={contextMode === "clean"}
                      className="pp-runtime-effort-pill"
                      data-selected={contextMode === "clean" || undefined}
                      onClick={() => onContextModeChange("clean")}
                    >
                      {tr("干净上下文", "Clean context")}
                    </button>
                  </div>
                  {contextMode === "clean" && !autoReturn && (
                    <span className="pp-runtime-turn-hint">
                      {tr("不带此前讨论，跑在独立临时会话，不污染各引擎主会话与缓存", "Runs in an isolated fresh session without prior chat; existing sessions stay intact")}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="pp-runtime-popover-foot">
            <span className="pp-safety-popover-note">
              {contextMode === "clean"
                ? tr("本轮走干净上下文 · 各引擎原有会话与缓存均保持不变", "Clean context for this turn · all preserved engine sessions & caches stay intact")
                : autoReturn && canToggleAutoReturn
                  ? tr("原 {from} 会话保留中 · 本轮完成后自动切回并续接缓存", "{from}'s session is preserved · auto-returns with cache intact after this turn", { from: returnTargetName })
                  : latestOtherPreservedSession && !activePreservedSession
                    ? tr("原 {from} 会话保留中 · 切回不丢缓存", "{from}'s session stays preserved · switch back without losing cache", {
                        from: compactEngineName(latestOtherPreservedSession.provider),
                      })
                    : activePreservedSession
                      ? (activePreservedSession.turnCount > 0
                        ? tr("已保留 {n} 轮会话 · 发送即续接缓存{other}", "{n} turns preserved · resumes cached session{other}", {
                            n: activePreservedSession.turnCount,
                            other: latestOtherPreservedSession
                              ? tr("（{name} 会话同步保留）", " ({name} also preserved)", { name: compactEngineName(latestOtherPreservedSession.provider) })
                              : "",
                          })
                        : tr("已保留会话 · 发送即续接缓存", "Session preserved · resumes cache on next turn"))
                      : resolved.isOverridden
                        ? tr("仅对{scopeLabel}生效 · 后续轮次将沿用本次选择", "Applies to {scopeLabel} and its upcoming turns", { scopeLabel: resolvedScopeLabel })
                        : tr("当前{inherited} · 切换仅对{scopeLabel}生效", "Using {inherited} · changes apply to {scopeLabel}", {
                            inherited: inheritedLabel,
                            scopeLabel: resolvedScopeLabel,
                          })}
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
