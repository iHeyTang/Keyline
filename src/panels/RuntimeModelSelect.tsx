import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  RuntimeModelCatalog,
  RuntimeModelOption,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { KeylineAiAccess, keylineAiDisclosure } from "./KeylineAiAccess";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import {
  groupRuntimeProvidersByEngine,
  isBindOnlyOAuthSlot,
  isExternalRuntimeProvider,
  isKeylineRuntime,
  isRuntimeProviderReady,
  providerDisplayLabel,
  readProviderSlotLabel,
  readProviderSlotRole,
} from "./runtime-provider-picker";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { tr, useI18n } from "../shared/i18n";

const catalogCache = new Map<string, RuntimeModelCatalog>();

function cacheKeyFor(provider: RuntimeProviderRecord): string {
  return `${provider.id}:${provider.command ?? ""}:${provider.detectedVersion ?? ""}`;
}

function catalogSourceSubtitle(
  provider: RuntimeProviderRecord,
  catalog: RuntimeModelCatalog | null,
  loadFailed = false,
): string {
  if (loadFailed) {
    return tr(
      "读取模型列表失败，可直接输入模型 ID 或沿用默认。",
      "Failed to load model list. Enter a model ID directly or use the default.",
    );
  }
  if (!catalog) return tr("正在读取该引擎支持的模型列表…", "Loading supported models for this runtime…");
  const count = catalog.models.length;
  if (catalog.source === "live_cli") {
    return tr(
      "来自本机 {provider} 实时检测 · 共 {count} 个可用模型",
      count === 1
        ? "Detected live from local {provider} · 1 available model"
        : "Detected live from local {provider} · {count} available models",
      { provider: providerDisplayLabel(provider), count },
    );
  }
  if (catalog.source === "local_config" || catalog.source === "builtin_catalog" || catalog.source === "preset") {
    return count > 0
      ? tr(
        "来自本机配置与引擎支持列表 · 共 {count} 个模型",
        count === 1
          ? "From local config & runtime catalog · 1 model"
          : "From local config & runtime catalog · {count} models",
        { count },
      )
      : (catalog.note ?? tr("可直接输入模型 ID 覆盖默认设置。", "Enter a model ID directly to override the default."));
  }
  return catalog.note ?? tr(
    "该引擎未公开模型列表接口，可直接输入模型 ID 或沿用默认。",
    "This runtime does not expose a model list API. Enter a model ID directly or use the default.",
  );
}

function resolveDefaultHint(
  catalog: RuntimeModelCatalog | null,
): string {
  if (catalog?.configuredDefault) return catalog.configuredDefault;
  const flagged = catalog?.models.find((m) => m.isDefault);
  return flagged ? (flagged.displayName || flagged.id) : "";
}

function RuntimeModelPickerModal({
  open,
  provider,
  value,
  catalog,
  loading,
  loadFailed = false,
  onRefresh,
  onSelect,
  onClose,
}: {
  open: boolean;
  provider: RuntimeProviderRecord;
  value: string;
  catalog: RuntimeModelCatalog | null;
  loading: boolean;
  loadFailed?: boolean;
  onRefresh: () => void;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchIme = useImeCompositionGuard();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, provider.id]);

  const models: RuntimeModelOption[] = catalog?.models ?? [];
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredModels = useMemo(() => {
    if (!normalizedQuery) return models;
    return models.filter((m) => (
      m.id.toLowerCase().includes(normalizedQuery)
      || m.displayName.toLowerCase().includes(normalizedQuery)
      || (m.description?.toLowerCase().includes(normalizedQuery) ?? false)
    ));
  }, [models, normalizedQuery]);

  const exactMatch = Boolean(
    trimmedQuery && models.some((m) => m.id.toLowerCase() === normalizedQuery),
  );
  const defaultHint = resolveDefaultHint(catalog);
  const selectedId = value.trim();

  if (!open) return null;

  return (
    <Modal
      open
      className="pp-org-modal pp-model-picker-modal"
      title={tr("选择模型 · {provider}", "Select Model · {provider}", { provider: providerDisplayLabel(provider) })}
      description={catalogSourceSubtitle(provider, catalog, loadFailed)}
      onCancel={onClose}
      actions={(
        <button
          type="button"
          className="pp-org-ghost-btn"
          onClick={onClose}
        >
          {tr("关闭", "Close")}
        </button>
      )}
    >
      <div className="pp-model-picker-body">
        <div className="pp-model-picker-toolbar">
          <div className="pp-engine-search-wrap">
            <svg
              className="pp-engine-search-icon"
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="7" cy="7" r="4.8" />
              <path d="m10.7 10.7 3.1 3.1" />
            </svg>
            <input
              ref={searchRef}
              type="text"
              className="pp-onboard-input pp-engine-search-input"
              value={query}
              placeholder={tr("筛选模型或直接输入自定义模型 ID…", "Filter models or enter a custom model ID…")}
              aria-label={tr("筛选或输入模型 ID", "Filter or enter model ID")}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={searchIme.onCompositionStart}
              onCompositionEnd={searchIme.onCompositionEnd}
              onBlur={searchIme.onBlur}
              onKeyDown={(e) => {
                if (searchIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                if (e.key === "Enter" && trimmedQuery) {
                  e.preventDefault();
                  const target = filteredModels.length === 1 ? filteredModels[0]!.id : trimmedQuery;
                  onSelect(target);
                  onClose();
                }
              }}
            />
            {query && (
              <Tooltip className="pp-engine-search-clear-anchor" content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-engine-search-clear"
                  aria-label={tr("清空搜索", "Clear search")}
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  ×
                </button>
              )} />
            )}
          </div>
          <button
            type="button"
            className="pp-onboard-link-btn pp-runtime-refresh-btn"
            disabled={loading}
            title={tr("重新获取该引擎支持的模型列表", "Refresh supported models for this runtime")}
            onClick={onRefresh}
          >
            <svg
              className={loading ? "pp-spin" : undefined}
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.62" />
              <path d="M13.5 3.2v2.9h-2.9" />
            </svg>
            <span>{loading ? tr("获取中…", "Loading…") : tr("刷新列表", "Refresh")}</span>
          </button>
        </div>

        <div className="pp-model-list" role="listbox" aria-label={tr("支持的模型列表", "Supported models")}>
          {!trimmedQuery && (
            <button
              type="button"
              role="option"
              aria-selected={!selectedId}
              className="pp-model-option"
              data-selected={!selectedId || undefined}
              onClick={() => {
                onSelect("");
                onClose();
              }}
            >
              <span className="pp-model-option-main">
                <span className="pp-model-option-top">
                  <span className="pp-model-option-name">{tr("沿用默认", "Use Default")}</span>
                  {defaultHint && (
                    <span className="pp-model-option-id pp-mono">{defaultHint}</span>
                  )}
                </span>
                <span className="pp-model-option-desc">
                  {tr("跟随该本地 CLI 自身的默认模型配置", "Follow this local CLI's own default model setting")}
                </span>
              </span>
              {!selectedId && <span className="pp-model-option-check" aria-hidden="true">✓</span>}
            </button>
          )}

          {selectedId && !models.some((m) => m.id === selectedId) && !trimmedQuery && (
            <button
              type="button"
              role="option"
              aria-selected
              className="pp-model-option"
              data-selected="true"
              onClick={() => {
                onSelect(selectedId);
                onClose();
              }}
            >
              <span className="pp-model-option-main">
                <span className="pp-model-option-top">
                  <span className="pp-model-option-name pp-mono">{selectedId}</span>
                  <span className="pp-model-option-tag">{tr("自定义", "Custom")}</span>
                </span>
                <span className="pp-model-option-desc">{tr("当前手动指定的模型 ID", "Currently manually specified model ID")}</span>
              </span>
              <span className="pp-model-option-check" aria-hidden="true">✓</span>
            </button>
          )}

          {filteredModels.map((model) => {
            const isSelected = selectedId === model.id;
            const showIdTag = model.displayName.toLowerCase() !== model.id.toLowerCase();
            const isDefaultTag = Boolean(model.isDefault || (catalog?.configuredDefault && catalog.configuredDefault === model.id));
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                className="pp-model-option"
                data-selected={isSelected || undefined}
                onClick={() => {
                  onSelect(model.id);
                  onClose();
                }}
              >
                <span className="pp-model-option-main">
                  <span className="pp-model-option-top">
                    <span className="pp-model-option-name">{model.displayName}</span>
                    {showIdTag && (
                      <span className="pp-model-option-id pp-mono">{model.id}</span>
                    )}
                    {isDefaultTag && (
                      <span className="pp-model-option-tag">{tr("默认", "Default")}</span>
                    )}
                  </span>
                  {model.description && (
                    <span className="pp-model-option-desc">{model.description}</span>
                  )}
                </span>
                {isSelected && <span className="pp-model-option-check" aria-hidden="true">✓</span>}
              </button>
            );
          })}

          {trimmedQuery && !exactMatch && (
            <button
              type="button"
              role="option"
              aria-selected={selectedId === trimmedQuery}
              className="pp-model-option pp-model-option-custom"
              onClick={() => {
                onSelect(trimmedQuery);
                onClose();
              }}
            >
              <span className="pp-model-option-main">
                <span className="pp-model-option-top">
                  <span className="pp-model-option-name">{tr("使用自定义模型", "Use custom model")}</span>
                  <span className="pp-model-option-id pp-mono">{trimmedQuery}</span>
                </span>
                <span className="pp-model-option-desc">{tr("按回车或点击直接应用此模型 ID", "Press Enter or click to apply this model ID")}</span>
              </span>
              <span className="pp-model-option-check" aria-hidden="true">↵</span>
            </button>
          )}

          {loading && models.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">{tr("正在读取可用模型列表…", "Loading available models…")}</div>
          )}

          {!loading && models.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">
              {tr("在上方输入框中可直接键入任意模型 ID 覆盖默认设置", "Type any model ID above to override the default setting")}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function compactEngineVersion(raw?: string): string {
  if (!raw) return "";
  const match = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/);
  return match ? `v${match[1]}` : raw.trim().slice(0, 18);
}

function useRuntimeModelCatalog(
  provider: RuntimeProviderRecord | undefined,
) {
  const [catalog, setCatalog] = useState<RuntimeModelCatalog | null>(() => (
    provider && isExternalRuntimeProvider(provider) ? (catalogCache.get(cacheKeyFor(provider)) ?? null) : null
  ));
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const requestSeq = useRef(0);

  const fetchCatalog = useCallback((refresh = false) => {
    const seq = ++requestSeq.current;
    if (!provider || !isExternalRuntimeProvider(provider) || isKeylineRuntime(provider)) {
      setCatalog(null);
      setLoading(false);
      setLoadFailed(false);
      return;
    }
    const key = cacheKeyFor(provider);
    setLoadFailed(false);
    if (!refresh) {
      const cached = catalogCache.get(key);
      if (cached) {
        setCatalog(cached);
        setLoading(false);
        return;
      }
      setCatalog(null);
    }
    setLoading(true);
    void invoke<RuntimeModelCatalog>("agent_workspace_rpc", {
      method: "runtime_models",
      args: {
        providerId: provider.id,
        refresh,
      },
    }).then((result) => {
      catalogCache.set(key, result);
      if (requestSeq.current === seq) {
        setCatalog(result);
        setLoadFailed(false);
        setLoading(false);
      }
    }).catch(() => {
      if (requestSeq.current === seq) {
        setCatalog({
          providerId: provider.id,
          source: "none",
          models: [],
        });
        setLoadFailed(true);
        setLoading(false);
      }
    });
  }, [provider?.id, provider?.kind, provider?.command, provider?.detectedVersion]);

  useEffect(() => {
    fetchCatalog(false);
  }, [fetchCatalog]);

  return { catalog, loading, loadFailed, fetchCatalog };
}

export function RuntimeModelSelect({
  provider,
  value,
  onChange,
  trailingAction,
  statusHint,
  statusTone,
}: {
  provider: RuntimeProviderRecord | undefined;
  value: string;
  onChange: (modelId: string) => void;
  trailingAction?: ReactNode;
  statusHint?: string;
  statusTone?: "ready" | "warn";
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const { catalog, loading, loadFailed, fetchCatalog } = useRuntimeModelCatalog(provider);

  if (!provider || !isExternalRuntimeProvider(provider)) return null;

  if (isKeylineRuntime(provider)) return null;

  const selectedId = value.trim();
  const matched = selectedId ? catalog?.models.find((m) => m.id === selectedId) : undefined;
  const defaultHint = resolveDefaultHint(catalog);
  const modelCount = catalog?.models.length ?? 0;

  const activeText = selectedId
    ? (matched?.displayName || selectedId)
    : (defaultHint
      ? tr("沿用默认 · {hint}", "Default · {hint}", { hint: defaultHint })
      : tr("沿用默认模型", "Use default model"));

  const metaBadge = loading && modelCount === 0
    ? tr("加载中…", "Loading…")
    : modelCount > 0
      ? tr("{count} 个可选", modelCount === 1 ? "1 option" : "{count} options", { count: modelCount })
      : tr("自定义", "Custom");

  return (
    <div className="pp-model-picker-row">
      <button
        type="button"
        className="pp-model-picker-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          selectedId
            ? tr("当前模型：{id}", "Current model: {id}", { id: selectedId })
            : tr("点击选择 {provider} 使用的模型", "Click to select model for {provider}", { provider: providerDisplayLabel(provider) })
        }
        onClick={() => setOpen(true)}
      >
        <span className="pp-model-picker-kicker">{tr("模型", "Model")}</span>
        <span className="pp-model-picker-value" data-custom={selectedId ? "true" : undefined}>
          {activeText}
        </span>
        {statusHint && (
          <span className="pp-model-picker-status" data-tone={statusTone}>
            {statusHint}
          </span>
        )}
        <span className="pp-model-picker-meta">
          <span>{metaBadge}</span>
          <span className="pp-model-picker-chevron" aria-hidden="true">⌄</span>
        </span>
      </button>
      {trailingAction && (
        <div className="pp-model-picker-trailing">{trailingAction}</div>
      )}

      {open && (
        <RuntimeModelPickerModal
          open
          provider={provider}
          value={value}
          catalog={catalog}
          loading={loading}
          loadFailed={loadFailed}
          onRefresh={() => fetchCatalog(true)}
          onSelect={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function RuntimeEngineModelModal({
  open,
  providers,
  providerId,
  modelId,
  pinProviderSlot = false,
  probingCli,
  onDiscoverCli,
  onApply,
  onClose,
}: {
  open: boolean;
  providers: RuntimeProviderRecord[];
  providerId: string;
  modelId: string;
  pinProviderSlot?: boolean;
  probingCli?: boolean;
  onDiscoverCli?: () => Promise<void> | void;
  onApply: (nextProviderId: string, nextModelId: string, nextPinProviderSlot?: boolean) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );
  const [pendingProviderId, setPendingProviderId] = useState(providerId);
  const [pendingPinned, setPendingPinned] = useState(pinProviderSlot);
  const [modelByProvider, setModelByProvider] = useState<Record<string, string>>(() => ({
    [providerId]: modelId,
  }));
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchIme = useImeCompositionGuard();

  const initialized = useRef(false);
  useEffect(() => {
    if (!open) {
      initialized.current = false;
      return;
    }
    // A sign-in or scan refreshes the provider list while this picker is open.
    // Keep the user's pending choice and search input in that case.
    if (initialized.current && externalProviders.some((p) => p.id === pendingProviderId)) return;
    initialized.current = true;
    const initialId = externalProviders.some((p) => p.id === providerId)
      ? providerId
      : (externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? "");
    setPendingProviderId(initialId);
    setPendingPinned(pinProviderSlot);
    setModelByProvider(initialId ? { [initialId]: initialId === providerId ? modelId : "" } : {});
    setQuery("");
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, providerId, modelId, pinProviderSlot, externalProviders, pendingProviderId]);

  const engineGroups = useMemo(() => {
    const groups = groupRuntimeProvidersByEngine(externalProviders);
    return [...groups].sort((a, b) => {
      const aReady = a.slots.some(isRuntimeProviderReady);
      const bReady = b.slots.some(isRuntimeProviderReady);
      return Number(isKeylineRuntime(b.primary)) - Number(isKeylineRuntime(a.primary))
        || Number(bReady) - Number(aReady);
    });
  }, [externalProviders]);

  const sortedProviders = useMemo(
    () => engineGroups.flatMap((g) => g.slots),
    [engineGroups],
  );

  const pendingProvider = useMemo(
    () => externalProviders.find((p) => p.id === pendingProviderId) ?? sortedProviders[0],
    [externalProviders, pendingProviderId, sortedProviders],
  );

  const pendingGroup = useMemo(
    () => engineGroups.find((g) => g.slots.some((s) => s.id === pendingProvider?.id)),
    [engineGroups, pendingProvider?.id],
  );

  const pendingModel = pendingProvider ? (modelByProvider[pendingProvider.id] ?? "") : "";
  const { catalog, loading, loadFailed, fetchCatalog } = useRuntimeModelCatalog(pendingProvider);

  const models: RuntimeModelOption[] = catalog?.models ?? [];
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredModels = useMemo(() => {
    if (!normalizedQuery) return models;
    return models.filter((m) => (
      m.id.toLowerCase().includes(normalizedQuery)
      || m.displayName.toLowerCase().includes(normalizedQuery)
      || (m.description?.toLowerCase().includes(normalizedQuery) ?? false)
    ));
  }, [models, normalizedQuery]);

  const exactMatch = Boolean(
    trimmedQuery && models.some((m) => m.id.toLowerCase() === normalizedQuery),
  );
  const selectedId = pendingModel.trim();
  const defaultHint = resolveDefaultHint(catalog);
  const matchedModel = selectedId ? models.find((m) => m.id === selectedId) : undefined;
  const builtin = isKeylineRuntime(pendingProvider);
  const previewModelText = builtin ? "DeepSeek Flash" : selectedId
    ? (matchedModel?.displayName || selectedId)
    : (defaultHint
      ? tr("沿用默认 · {hint}", "Default · {hint}", { hint: defaultHint })
      : tr("沿用默认", "Use Default"));

  const setPendingModel = (nextModel: string) => {
    if (!pendingProvider) return;
    setModelByProvider((prev) => ({ ...prev, [pendingProvider.id]: nextModel }));
  };

  const commitSelection = (overrideModel?: string) => {
    if (!pendingProvider || (builtin && !pendingProvider.available)) return;
    const isMulti = Boolean(pendingGroup?.hasMultiSlots);
    const bindOnly = isBindOnlyOAuthSlot(pendingProvider);
    const canUsePool = Boolean(pendingGroup?.hasAutoPool) && !bindOnly;
    const targetId = canUsePool && !pendingPinned ? pendingGroup!.primary.id : pendingProvider.id;
    const nextPinned = isMulti ? (bindOnly || !pendingGroup?.hasAutoPool ? true : pendingPinned) : false;
    onApply(targetId, builtin ? "" : overrideModel ?? pendingModel, nextPinned);
    onClose();
  };

  if (!open || !pendingProvider) return null;

  const pendingEngineLabel = (() => {
    if (pendingGroup?.hasMultiSlots) {
      const baseName = findRuntimeCatalogEntry(pendingGroup.primary)?.shortName ?? providerDisplayLabel(pendingGroup.primary);
      const isPoolActive = pendingGroup.hasAutoPool && !pendingPinned && !isBindOnlyOAuthSlot(pendingProvider);
      return isPoolActive
        ? tr("{name}（自动调度）", "{name} (Auto Pool)", { name: baseName })
        : `${baseName} · ${readProviderSlotLabel(pendingProvider)}`;
    }
    return providerDisplayLabel(pendingProvider);
  })();

  return (
    <Modal
      open
      className="pp-org-modal pp-engine-model-modal"
      title={tr("选择引擎与模型", "Select Runtime & Model")}
      description={tr("左侧选择执行引擎（多槽位引擎可选择自动轮换池或锁定单个槽位），右侧选择模型。", "Choose a runtime or specific slot on the left, then pick or enter a model on the right.")}
      onCancel={onClose}
      actions={(
        <div className="pp-em-footer">
          <div className="pp-em-footer-summary" title={`${pendingEngineLabel} · ${previewModelText}`}>
            <span className="pp-em-footer-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={pendingProvider} size={13} />
            </span>
            <span className="pp-em-footer-engine">{pendingEngineLabel}</span>
            <span className="pp-em-footer-sep" aria-hidden="true">·</span>
            <span className="pp-em-footer-model">{previewModelText}</span>
          </div>
          <div className="pp-em-footer-actions">
            <Button variant="text" onClick={onClose}>{tr("取消", "Cancel")}</Button>
            <Button variant="filled" className="agent-modal-primary" disabled={builtin && !pendingProvider.available} onClick={() => commitSelection()}>
              {tr("确定", "Confirm")}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="pp-em-split">
        {/* Left Column: Execution Engines */}
        <div className="pp-em-engines">
          <div className="pp-em-col-head">
            <span>{tr("执行引擎", "Runtimes")}</span>
            {onDiscoverCli && (
              <button
                type="button"
                className="pp-onboard-link-btn pp-runtime-refresh-btn"
                disabled={probingCli}
                title={tr("检查内置 AI 和本机引擎", "Check built-in AI and local runtimes")}
                onClick={() => {
                  void Promise.resolve(onDiscoverCli()).finally(() => fetchCatalog(true));
                }}
              >
                <svg
                  className={probingCli ? "pp-spin" : undefined}
                  width="11"
                  height="11"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.62" />
                  <path d="M13.5 3.2v2.9h-2.9" />
                </svg>
                <span>{probingCli ? tr("检测中", "Scanning") : tr("刷新", "Refresh")}</span>
              </button>
            )}
          </div>
          <div className="pp-em-engine-list" role="listbox" aria-label={tr("执行引擎列表", "Runtimes list")}>
            {engineGroups.map((group) => {
              const p = group.primary;
              const ready = group.slots.some(isRuntimeProviderReady);
              const ver = compactEngineVersion(p.detectedVersion);
              const baseName = findRuntimeCatalogEntry(p)?.shortName ?? providerDisplayLabel(p);

              if (!group.hasMultiSlots) {
                const selected = p.id === pendingProvider.id;
                const subText = isKeylineRuntime(p)
                  ? (ready ? tr("内置 · 已就绪", "Built-in · Ready") : tr("内置 · 查看状态", "Built-in · Check access"))
                  : ready ? (ver || tr("已就绪", "Ready")) : tr("未检测到", "Not detected");
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="pp-em-engine-item"
                    data-selected={selected || undefined}
                    data-unavailable={!ready || undefined}
                    onClick={() => {
                      if (p.id !== pendingProvider.id || pendingPinned) {
                        setPendingProviderId(p.id);
                        setPendingPinned(false);
                        setQuery("");
                      }
                    }}
                  >
                    <span className="pp-em-engine-icon" aria-hidden="true">
                      <RuntimeEngineIcon provider={p} size={15} monochrome={!selected} />
                    </span>
                    <span className="pp-em-engine-copy">
                      <span className="pp-em-engine-name">{providerDisplayLabel(p)}</span>
                      <span className="pp-em-engine-sub">{subText}</span>
                    </span>
                  </button>
                );
              }

              const poolSelected = group.hasAutoPool
                && !pendingPinned
                && !isBindOnlyOAuthSlot(pendingProvider)
                && group.slots.some((s) => s.id === pendingProvider.id);
              const poolCount = group.poolEligibleSlots.length;
              const poolSubText = !ready
                ? tr("未检测到", "Not detected")
                : group.hasAutoPool
                  ? tr("合规凭据池 · {count} 槽位", "Compliant pool · {count} slots", { count: poolCount })
                  : tr("多账号隔离 · 按槽位独立绑定", "Isolated accounts · Bind per slot");

              return (
                <div key={group.key} className="pp-em-engine-group">
                  <button
                    type="button"
                    role="option"
                    aria-selected={poolSelected}
                    className="pp-em-engine-item"
                    data-selected={poolSelected || undefined}
                    data-unavailable={!ready || undefined}
                    onClick={() => {
                      setPendingProviderId(p.id);
                      setPendingPinned(!group.hasAutoPool);
                      setQuery("");
                    }}
                  >
                    <span className="pp-em-engine-icon" aria-hidden="true">
                      <RuntimeEngineIcon provider={p} size={15} monochrome={!poolSelected} />
                    </span>
                    <span className="pp-em-engine-copy">
                      <span className="pp-em-engine-name">{baseName}</span>
                      <span className="pp-em-engine-sub">{poolSubText}</span>
                    </span>
                  </button>
                  <div className="pp-em-slot-children">
                    {group.slots.map((slot) => {
                      const bindOnly = isBindOnlyOAuthSlot(slot);
                      const slotSelected = (pendingPinned || !group.hasAutoPool || bindOnly) && slot.id === pendingProvider.id;
                      const slotReady = isRuntimeProviderReady(slot);
                      const role = readProviderSlotRole(slot);
                      const roleSuffix = role === "disabled"
                        ? tr(" · 已停用", " · Disabled")
                        : bindOnly
                          ? tr(" · 仅独立绑定", " · Bind-Only")
                          : role === "fallback_only"
                            ? tr(" · 仅兜底", " · Fallback")
                            : "";
                      return (
                        <button
                          key={slot.id}
                          type="button"
                          role="option"
                          aria-selected={slotSelected}
                          className="pp-em-engine-slot-item"
                          data-selected={slotSelected || undefined}
                          data-unavailable={!slotReady || role === "disabled" || undefined}
                          onClick={() => {
                            setPendingProviderId(slot.id);
                            setPendingPinned(true);
                            setQuery("");
                          }}
                        >
                          <span className="pp-em-slot-dot" aria-hidden="true" />
                          <span className="pp-em-slot-label">
                            {readProviderSlotLabel(slot)}{roleSuffix}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Column: Models for Selected Engine */}
        <div className="pp-em-models">
          {builtin ? (
            <KeylineAiAccess provider={pendingProvider} onRefresh={() => onDiscoverCli?.()} refreshing={probingCli} />
          ) : (
          <>
          <div className="pp-model-picker-toolbar">
            <div className="pp-engine-search-wrap">
              <svg
                className="pp-engine-search-icon"
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="7" cy="7" r="4.8" />
                <path d="m10.7 10.7 3.1 3.1" />
              </svg>
              <input
                ref={searchRef}
                type="text"
                className="pp-onboard-input pp-engine-search-input"
                value={query}
                placeholder={tr("筛选模型或输入自定义模型 ID…", "Filter models or enter a custom model ID…")}
                aria-label={tr("筛选或输入模型 ID", "Filter or enter model ID")}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={searchIme.onCompositionStart}
                onCompositionEnd={searchIme.onCompositionEnd}
                onBlur={searchIme.onBlur}
                onKeyDown={(e) => {
                  if (searchIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                  if (e.key === "Enter" && trimmedQuery) {
                    e.preventDefault();
                    const target = filteredModels.length === 1 ? filteredModels[0]!.id : trimmedQuery;
                    commitSelection(target);
                  }
                }}
              />
              {query && (
                <Tooltip className="pp-engine-search-clear-anchor" content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-engine-search-clear"
                    aria-label={tr("清空搜索", "Clear search")}
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )} />
              )}
            </div>
            <button
              type="button"
              className="pp-onboard-link-btn pp-runtime-refresh-btn"
              disabled={loading}
              title={tr("重新获取该引擎支持的模型列表", "Refresh supported models for this runtime")}
              onClick={() => fetchCatalog(true)}
            >
              <svg
                className={loading ? "pp-spin" : undefined}
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.62" />
                <path d="M13.5 3.2v2.9h-2.9" />
              </svg>
              <span>{loading ? tr("获取中…", "Loading…") : tr("刷新列表", "Refresh")}</span>
            </button>
          </div>

          <div
            className="pp-em-model-caption"
            title={catalogSourceSubtitle(pendingProvider, catalog, loadFailed)}
          >
            {catalogSourceSubtitle(pendingProvider, catalog, loadFailed)}
          </div>

          <div className="pp-model-list pp-em-model-list" role="listbox" aria-label={tr("支持的模型列表", "Supported models")}>
            {!trimmedQuery && (
              <button
                type="button"
                role="option"
                aria-selected={!selectedId}
                className="pp-model-option"
                data-selected={!selectedId || undefined}
                onClick={() => setPendingModel("")}
                onDoubleClick={() => commitSelection("")}
              >
                <span className="pp-model-option-main">
                  <span className="pp-model-option-top">
                    <span className="pp-model-option-name">{tr("沿用默认", "Use Default")}</span>
                    {defaultHint && (
                      <span className="pp-model-option-id pp-mono">{defaultHint}</span>
                    )}
                  </span>
                  <span className="pp-model-option-desc">
                    {tr("跟随该本地 CLI 自身的默认模型配置", "Follow this local CLI's own default model setting")}
                  </span>
                </span>
                {!selectedId && <span className="pp-model-option-check" aria-hidden="true">✓</span>}
              </button>
            )}

            {selectedId && !models.some((m) => m.id === selectedId) && !trimmedQuery && (
              <button
                type="button"
                role="option"
                aria-selected
                className="pp-model-option"
                data-selected="true"
                onClick={() => setPendingModel(selectedId)}
                onDoubleClick={() => commitSelection(selectedId)}
              >
                <span className="pp-model-option-main">
                  <span className="pp-model-option-top">
                    <span className="pp-model-option-name pp-mono">{selectedId}</span>
                    <span className="pp-model-option-tag">{tr("自定义", "Custom")}</span>
                  </span>
                  <span className="pp-model-option-desc">{tr("当前手动指定的模型 ID", "Currently manually specified model ID")}</span>
                </span>
                <span className="pp-model-option-check" aria-hidden="true">✓</span>
              </button>
            )}

            {filteredModels.map((model) => {
              const isSelected = selectedId === model.id;
              const showIdTag = model.displayName.toLowerCase() !== model.id.toLowerCase();
              const isDefaultTag = Boolean(model.isDefault || (catalog?.configuredDefault && catalog.configuredDefault === model.id));
              return (
                <button
                  key={model.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className="pp-model-option"
                  data-selected={isSelected || undefined}
                  onClick={() => setPendingModel(model.id)}
                  onDoubleClick={() => commitSelection(model.id)}
                >
                  <span className="pp-model-option-main">
                    <span className="pp-model-option-top">
                      <span className="pp-model-option-name">{model.displayName}</span>
                      {showIdTag && (
                        <span className="pp-model-option-id pp-mono">{model.id}</span>
                      )}
                      {isDefaultTag && (
                        <span className="pp-model-option-tag">{tr("默认", "Default")}</span>
                      )}
                    </span>
                    {model.description && (
                      <span className="pp-model-option-desc">{model.description}</span>
                    )}
                  </span>
                  {isSelected && <span className="pp-model-option-check" aria-hidden="true">✓</span>}
                </button>
              );
            })}

            {trimmedQuery && !exactMatch && (
              <button
                type="button"
                role="option"
                aria-selected={selectedId === trimmedQuery}
                className="pp-model-option pp-model-option-custom"
                onClick={() => commitSelection(trimmedQuery)}
              >
                <span className="pp-model-option-main">
                  <span className="pp-model-option-top">
                    <span className="pp-model-option-name">{tr("使用自定义模型", "Use custom model")}</span>
                    <span className="pp-model-option-id pp-mono">{trimmedQuery}</span>
                  </span>
                  <span className="pp-model-option-desc">{tr("按回车或点击直接应用此模型 ID", "Press Enter or click to apply this model ID")}</span>
                </span>
                <span className="pp-model-option-check" aria-hidden="true">↵</span>
              </button>
            )}

            {loading && models.length === 0 && !trimmedQuery && (
              <div className="pp-model-list-empty">{tr("正在读取可用模型列表…", "Loading available models…")}</div>
            )}

            {!loading && models.length === 0 && !trimmedQuery && (
              <div className="pp-model-list-empty">
                {tr("在上方输入框中可直接键入任意模型 ID 覆盖默认设置", "Type any model ID above to override the default setting")}
              </div>
            )}
          </div>
          </>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function RuntimeEngineModelField({
  providers,
  providerId,
  modelId,
  pinProviderSlot = false,
  probingCli,
  onDiscoverCli,
  onChange,
}: {
  providers: RuntimeProviderRecord[];
  providerId: string;
  modelId: string;
  pinProviderSlot?: boolean;
  probingCli?: boolean;
  onDiscoverCli?: () => Promise<void> | void;
  onChange: (nextProviderId: string, nextModelId: string, nextPinProviderSlot?: boolean) => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );
  const engineGroups = useMemo(
    () => groupRuntimeProvidersByEngine(externalProviders),
    [externalProviders],
  );
  const selectedProvider = useMemo(
    () => externalProviders.find((p) => p.id === providerId),
    [externalProviders, providerId],
  );
  const selectedGroup = useMemo(
    () => engineGroups.find((g) => g.slots.some((s) => s.id === selectedProvider?.id)),
    [engineGroups, selectedProvider?.id],
  );
  const { catalog } = useRuntimeModelCatalog(selectedProvider);

  if (externalProviders.length === 0) {
    return (
      <div className="pp-set-row pp-set-engine-summary">
        <div className="pp-set-engine-lead">
          <div className="pp-set-copy">
            <div className="pp-set-engine-title-row">
              <span className="pp-set-label">{tr("未检测到本地 CLI 引擎", "No local CLI runtime detected")}</span>
              <span className="pp-set-engine-warn">{tr("需配置", "Setup needed")}</span>
            </div>
            <span className="pp-set-desc">
              {tr("请先安装 Codex、Claude Code、Gemini CLI 或在「设置 → 执行引擎」中添加自定义 CLI", "Install Codex, Claude Code, or Gemini CLI first, or add a custom CLI in Settings → Runtimes")}
            </span>
          </div>
        </div>
        {onDiscoverCli && (
          <div className="pp-set-control">
            <button
              type="button"
              className="pp-set-action-btn"
              disabled={probingCli}
              onClick={() => { void onDiscoverCli(); }}
            >
              {probingCli ? tr("扫描中…", "Scanning…") : tr("扫描本机 CLI", "Scan local CLIs")}
            </button>
          </div>
        )}
      </div>
    );
  }

  const trimmedModel = modelId.trim();
  const matched = trimmedModel ? catalog?.models.find((m) => m.id === trimmedModel) : undefined;
  const defaultHint = resolveDefaultHint(catalog);
  const ready = selectedProvider ? isRuntimeProviderReady(selectedProvider) : false;
  const builtin = isKeylineRuntime(selectedProvider);
  const ver = selectedProvider && !builtin ? compactEngineVersion(selectedProvider.detectedVersion) : "";
  const modelText = builtin ? "DeepSeek Flash" : !selectedProvider
    ? tr("选择执行引擎与模型", "Choose a runtime and model")
    : trimmedModel
      ? (matched?.displayName || trimmedModel)
      : (defaultHint
        ? tr("沿用默认 · {hint}", "Default · {hint}", { hint: defaultHint })
        : tr("沿用默认模型", "Use default model"));

  const isMultiSlot = Boolean(selectedGroup?.hasMultiSlots);
  const selectedIsBindOnly = isBindOnlyOAuthSlot(selectedProvider);
  const effectivePoolActive = Boolean(selectedGroup?.hasAutoPool) && !pinProviderSlot && !selectedIsBindOnly;
  const summaryTitle = (() => {
    if (!selectedProvider) return tr("未绑定执行引擎", "No runtime bound");
    if (isMultiSlot && selectedGroup) {
      const baseName = findRuntimeCatalogEntry(selectedGroup.primary)?.shortName ?? providerDisplayLabel(selectedGroup.primary);
      return effectivePoolActive
        ? baseName
        : `${baseName} · ${readProviderSlotLabel(selectedProvider)}`;
    }
    return providerDisplayLabel(selectedProvider);
  })();

  return (
    <>
      <div
        className="pp-set-row pp-set-engine-summary"
        role="button"
        tabIndex={0}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <div className="pp-set-engine-lead">
          {selectedProvider && (
            <span className="pp-set-engine-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={selectedProvider} size={17} />
            </span>
          )}
          <div className="pp-set-copy">
            <div className="pp-set-engine-title-row">
              <span className="pp-set-label">{summaryTitle}</span>
              {isMultiSlot && selectedGroup && (
                <span className="pp-set-engine-pool-badge" data-pinned={!effectivePoolActive || undefined}>
                  {effectivePoolActive
                    ? tr("凭据池 · {count} 槽位", "Pool · {count} slots", {
                      count: selectedGroup.poolEligibleSlots.length,
                    })
                    : selectedIsBindOnly
                      ? tr("独立绑定", "Bind-Only")
                      : tr("锁定单槽位", "Pinned Slot")}
                </span>
              )}
              {ver && <span className="pp-set-engine-ver pp-mono">{ver}</span>}
              {!ready && (
                <span className="pp-set-engine-warn">
                  {builtin ? tr("暂不可用", "Unavailable") : selectedProvider ? tr("未检测到", "Not detected") : tr("请选择引擎", "Select runtime")}
                </span>
              )}
            </div>
            <span className="pp-set-desc">{modelText}</span>
            {builtin && <span className="pp-set-hint">{keylineAiDisclosure()}</span>}
          </div>
        </div>
        <div className="pp-set-control">
          <button
            type="button"
            className="pp-set-action-btn"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(true);
            }}
          >
            {selectedProvider ? tr("更改…", "Change…") : tr("选择…", "Select…")}
          </button>
        </div>
      </div>

      {open && (
        <RuntimeEngineModelModal
          open
          providers={externalProviders}
          providerId={selectedProvider?.id ?? ""}
          modelId={selectedProvider ? modelId : ""}
          pinProviderSlot={pinProviderSlot}
          probingCli={probingCli}
          onDiscoverCli={onDiscoverCli}
          onApply={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
