import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  RuntimeModelCatalog,
  RuntimeModelOption,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { isExternalRuntimeProvider, isRuntimeProviderReady, providerDisplayLabel } from "./runtime-provider-picker";
import { useImeCompositionGuard } from "../shared/useImeGuard";

const catalogCache = new Map<string, RuntimeModelCatalog>();

function cacheKeyFor(provider: RuntimeProviderRecord): string {
  return `${provider.id}:${provider.command ?? ""}:${provider.detectedVersion ?? ""}`;
}

function catalogSourceSubtitle(
  provider: RuntimeProviderRecord,
  catalog: RuntimeModelCatalog | null,
): string {
  if (!catalog) return "正在读取该引擎支持的模型列表…";
  const count = catalog.models.length;
  if (catalog.source === "live_cli") {
    return `来自本机 ${providerDisplayLabel(provider)} 实时检测 · 共 ${count} 个可用模型`;
  }
  if (catalog.source === "local_config" || catalog.source === "builtin_catalog" || catalog.source === "preset") {
    return count > 0
      ? `来自本机配置与引擎支持列表 · 共 ${count} 个模型`
      : (catalog.note ?? "可直接输入模型 ID 覆盖默认设置。");
  }
  return catalog.note ?? "该引擎未公开模型列表接口，可直接输入模型 ID 或沿用默认。";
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
  onRefresh,
  onSelect,
  onClose,
}: {
  open: boolean;
  provider: RuntimeProviderRecord;
  value: string;
  catalog: RuntimeModelCatalog | null;
  loading: boolean;
  onRefresh: () => void;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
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
      title={`选择模型 · ${providerDisplayLabel(provider)}`}
      description={catalogSourceSubtitle(provider, catalog)}
      onCancel={onClose}
      actions={(
        <button
          type="button"
          className="pp-org-ghost-btn"
          onClick={onClose}
        >
          关闭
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
              placeholder="筛选模型或直接输入自定义模型 ID…"
              aria-label="筛选或输入模型 ID"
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
              <Tooltip className="pp-engine-search-clear-anchor" content="清空搜索" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-engine-search-clear"
                  aria-label="清空搜索"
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
            title="重新获取该引擎支持的模型列表"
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
            <span>{loading ? "获取中…" : "刷新列表"}</span>
          </button>
        </div>

        <div className="pp-model-list" role="listbox" aria-label="支持的模型列表">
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
                  <span className="pp-model-option-name">沿用默认</span>
                  {defaultHint && (
                    <span className="pp-model-option-id pp-mono">{defaultHint}</span>
                  )}
                </span>
                <span className="pp-model-option-desc">
                  跟随该本地 CLI 自身的默认模型配置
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
                  <span className="pp-model-option-tag">自定义</span>
                </span>
                <span className="pp-model-option-desc">当前手动指定的模型 ID</span>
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
                      <span className="pp-model-option-tag">默认</span>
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
                  <span className="pp-model-option-name">使用自定义模型</span>
                  <span className="pp-model-option-id pp-mono">{trimmedQuery}</span>
                </span>
                <span className="pp-model-option-desc">按回车或点击直接应用此模型 ID</span>
              </span>
              <span className="pp-model-option-check" aria-hidden="true">↵</span>
            </button>
          )}

          {loading && models.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">正在读取可用模型列表…</div>
          )}

          {!loading && models.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">
              在上方输入框中可直接键入任意模型 ID 覆盖默认设置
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
  const requestSeq = useRef(0);

  const fetchCatalog = useCallback((refresh = false) => {
    if (!provider || !isExternalRuntimeProvider(provider)) {
      setCatalog(null);
      setLoading(false);
      return;
    }
    const key = cacheKeyFor(provider);
    if (!refresh) {
      const cached = catalogCache.get(key);
      if (cached) {
        setCatalog(cached);
        setLoading(false);
        return;
      }
      setCatalog(null);
    }
    const seq = ++requestSeq.current;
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
        setLoading(false);
      }
    }).catch(() => {
      if (requestSeq.current === seq) {
        setCatalog({
          providerId: provider.id,
          source: "none",
          models: [],
          note: "读取模型列表失败，可直接输入模型 ID 或沿用默认。",
        });
        setLoading(false);
      }
    });
  }, [provider?.id, provider?.kind, provider?.command, provider?.detectedVersion]);

  useEffect(() => {
    fetchCatalog(false);
  }, [fetchCatalog]);

  return { catalog, loading, fetchCatalog };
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
  const [open, setOpen] = useState(false);
  const { catalog, loading, fetchCatalog } = useRuntimeModelCatalog(provider);

  if (!provider || !isExternalRuntimeProvider(provider)) return null;

  const selectedId = value.trim();
  const matched = selectedId ? catalog?.models.find((m) => m.id === selectedId) : undefined;
  const defaultHint = resolveDefaultHint(catalog);
  const modelCount = catalog?.models.length ?? 0;

  const activeText = selectedId
    ? (matched?.displayName || selectedId)
    : (defaultHint ? `沿用默认 · ${defaultHint}` : "沿用默认模型");

  const metaBadge = loading && modelCount === 0
    ? "加载中…"
    : modelCount > 0
      ? `${modelCount} 个可选`
      : "自定义";

  return (
    <div className="pp-model-picker-row">
      <button
        type="button"
        className="pp-model-picker-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={selectedId ? `当前模型：${selectedId}` : `点击选择 ${providerDisplayLabel(provider)} 使用的模型`}
        onClick={() => setOpen(true)}
      >
        <span className="pp-model-picker-kicker">模型</span>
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
  probingCli,
  onDiscoverCli,
  onApply,
  onClose,
}: {
  open: boolean;
  providers: RuntimeProviderRecord[];
  providerId: string;
  modelId: string;
  probingCli?: boolean;
  onDiscoverCli?: () => Promise<void> | void;
  onApply: (nextProviderId: string, nextModelId: string) => void;
  onClose: () => void;
}) {
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );
  const [pendingProviderId, setPendingProviderId] = useState(providerId);
  const [modelByProvider, setModelByProvider] = useState<Record<string, string>>(() => ({
    [providerId]: modelId,
  }));
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchIme = useImeCompositionGuard();

  useEffect(() => {
    if (!open) return;
    const initialId = externalProviders.some((p) => p.id === providerId)
      ? providerId
      : (externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? "");
    setPendingProviderId(initialId);
    setModelByProvider(initialId ? { [initialId]: initialId === providerId ? modelId : "" } : {});
    setQuery("");
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, providerId, modelId, externalProviders]);

  const sortedProviders = useMemo(() => (
    [...externalProviders].sort((a, b) => Number(isRuntimeProviderReady(b)) - Number(isRuntimeProviderReady(a)))
  ), [externalProviders]);

  const pendingProvider = useMemo(
    () => externalProviders.find((p) => p.id === pendingProviderId) ?? sortedProviders[0],
    [externalProviders, pendingProviderId, sortedProviders],
  );

  const pendingModel = pendingProvider ? (modelByProvider[pendingProvider.id] ?? "") : "";
  const { catalog, loading, fetchCatalog } = useRuntimeModelCatalog(pendingProvider);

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
  const previewModelText = selectedId
    ? (matchedModel?.displayName || selectedId)
    : (defaultHint ? `沿用默认 · ${defaultHint}` : "沿用默认");

  const setPendingModel = (nextModel: string) => {
    if (!pendingProvider) return;
    setModelByProvider((prev) => ({ ...prev, [pendingProvider.id]: nextModel }));
  };

  const commitSelection = (overrideModel?: string) => {
    if (!pendingProvider) return;
    onApply(pendingProvider.id, overrideModel ?? pendingModel);
    onClose();
  };

  if (!open || !pendingProvider) return null;

  return (
    <Modal
      open
      className="pp-org-modal pp-engine-model-modal"
      title="选择引擎与模型"
      description="左侧选择执行引擎，右侧选择或输入该引擎使用的模型。"
      onCancel={onClose}
      actions={(
        <div className="pp-em-footer">
          <div className="pp-em-footer-summary" title={`${providerDisplayLabel(pendingProvider)} · ${previewModelText}`}>
            <span className="pp-em-footer-icon" aria-hidden="true">
              <RuntimeEngineIcon provider={pendingProvider} size={13} />
            </span>
            <span className="pp-em-footer-engine">{providerDisplayLabel(pendingProvider)}</span>
            <span className="pp-em-footer-sep" aria-hidden="true">·</span>
            <span className="pp-em-footer-model">{previewModelText}</span>
          </div>
          <div className="pp-em-footer-actions">
            <Button variant="text" onClick={onClose}>取消</Button>
            <Button variant="filled" className="agent-modal-primary" onClick={() => commitSelection()}>
              确定
            </Button>
          </div>
        </div>
      )}
    >
      <div className="pp-em-split">
        {/* Left Column: Execution Engines */}
        <div className="pp-em-engines">
          <div className="pp-em-col-head">
            <span>执行引擎</span>
            {onDiscoverCli && (
              <button
                type="button"
                className="pp-onboard-link-btn pp-runtime-refresh-btn"
                disabled={probingCli}
                title="重新探测本机 CLI 引擎"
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
                <span>{probingCli ? "检测中" : "刷新"}</span>
              </button>
            )}
          </div>
          <div className="pp-em-engine-list" role="listbox" aria-label="执行引擎列表">
            {sortedProviders.map((p) => {
              const selected = p.id === pendingProvider.id;
              const ready = isRuntimeProviderReady(p);
              const ver = compactEngineVersion(p.detectedVersion);
              const subText = ready ? (ver || "已就绪") : "未检测到";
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
                    if (p.id !== pendingProvider.id) {
                      setPendingProviderId(p.id);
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
            })}
          </div>
        </div>

        {/* Right Column: Models for Selected Engine */}
        <div className="pp-em-models">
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
                placeholder="筛选模型或输入自定义模型 ID…"
                aria-label="筛选或输入模型 ID"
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
                <Tooltip className="pp-engine-search-clear-anchor" content="清空搜索" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-engine-search-clear"
                    aria-label="清空搜索"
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
              title="重新获取该引擎支持的模型列表"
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
              <span>{loading ? "获取中…" : "刷新列表"}</span>
            </button>
          </div>

          <div
            className="pp-em-model-caption"
            title={catalogSourceSubtitle(pendingProvider, catalog)}
          >
            {catalogSourceSubtitle(pendingProvider, catalog)}
          </div>

          <div className="pp-model-list pp-em-model-list" role="listbox" aria-label="支持的模型列表">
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
                    <span className="pp-model-option-name">沿用默认</span>
                    {defaultHint && (
                      <span className="pp-model-option-id pp-mono">{defaultHint}</span>
                    )}
                  </span>
                  <span className="pp-model-option-desc">
                    跟随该本地 CLI 自身的默认模型配置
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
                    <span className="pp-model-option-tag">自定义</span>
                  </span>
                  <span className="pp-model-option-desc">当前手动指定的模型 ID</span>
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
                        <span className="pp-model-option-tag">默认</span>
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
                    <span className="pp-model-option-name">使用自定义模型</span>
                    <span className="pp-model-option-id pp-mono">{trimmedQuery}</span>
                  </span>
                  <span className="pp-model-option-desc">按回车或点击直接应用此模型 ID</span>
                </span>
                <span className="pp-model-option-check" aria-hidden="true">↵</span>
              </button>
            )}

            {loading && models.length === 0 && !trimmedQuery && (
              <div className="pp-model-list-empty">正在读取可用模型列表…</div>
            )}

            {!loading && models.length === 0 && !trimmedQuery && (
              <div className="pp-model-list-empty">
                在上方输入框中可直接键入任意模型 ID 覆盖默认设置
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

export function RuntimeEngineModelField({
  providers,
  providerId,
  modelId,
  probingCli,
  onDiscoverCli,
  onChange,
}: {
  providers: RuntimeProviderRecord[];
  providerId: string;
  modelId: string;
  probingCli?: boolean;
  onDiscoverCli?: () => Promise<void> | void;
  onChange: (nextProviderId: string, nextModelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );
  const selectedProvider = useMemo(
    () => externalProviders.find((p) => p.id === providerId),
    [externalProviders, providerId],
  );
  const { catalog } = useRuntimeModelCatalog(selectedProvider);

  if (externalProviders.length === 0) {
    return (
      <div className="pp-set-row pp-set-engine-summary">
        <div className="pp-set-engine-lead">
          <div className="pp-set-copy">
            <div className="pp-set-engine-title-row">
              <span className="pp-set-label">未检测到本地 CLI 引擎</span>
              <span className="pp-set-engine-warn">需配置</span>
            </div>
            <span className="pp-set-desc">
              请先安装 Codex、Claude Code、Gemini CLI 或在「设置 → 执行引擎」中添加自定义 CLI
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
              {probingCli ? "扫描中…" : "扫描本机 CLI"}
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
  const ver = selectedProvider ? compactEngineVersion(selectedProvider.detectedVersion) : "";
  const modelText = !selectedProvider
    ? "点击右侧选择一个本地 CLI 引擎与模型"
    : trimmedModel
      ? (matched?.displayName || trimmedModel)
      : (defaultHint ? `沿用默认 · ${defaultHint}` : "沿用默认模型");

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
              <span className="pp-set-label">
                {selectedProvider ? providerDisplayLabel(selectedProvider) : "未绑定执行引擎"}
              </span>
              {ver && <span className="pp-set-engine-ver pp-mono">{ver}</span>}
              {!ready && (
                <span className="pp-set-engine-warn">
                  {selectedProvider ? "未检测到" : "请选择引擎"}
                </span>
              )}
            </div>
            <span className="pp-set-desc">{modelText}</span>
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
            {selectedProvider ? "更改…" : "选择…"}
          </button>
        </div>
      </div>

      {open && (
        <RuntimeEngineModelModal
          open
          providers={externalProviders}
          providerId={selectedProvider?.id ?? ""}
          modelId={selectedProvider ? modelId : ""}
          probingCli={probingCli}
          onDiscoverCli={onDiscoverCli}
          onApply={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
