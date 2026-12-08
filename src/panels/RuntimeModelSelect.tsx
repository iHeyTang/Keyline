import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Modal } from "../../packages/ui/index.js";
import type {
  RuntimeModelCatalog,
  RuntimeModelOption,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { providers as AI_API_PROVIDERS, type Provider as AiApiProvider } from "../settings/Preferences";
import { providerDisplayLabel } from "./runtime-provider-picker";

export interface RuntimeModelAiContext {
  provider: string;
  model: string;
  hasApiKey: boolean;
}

const catalogCache = new Map<string, RuntimeModelCatalog>();

function cacheKeyFor(provider: RuntimeProviderRecord, aiSettings?: RuntimeModelAiContext | null): string {
  if (provider.kind === "builtin_api") {
    return `builtin:${aiSettings?.provider ?? ""}:${aiSettings?.model ?? ""}`;
  }
  return `${provider.id}:${provider.command ?? ""}:${provider.detectedVersion ?? ""}`;
}

function catalogSourceSubtitle(
  provider: RuntimeProviderRecord,
  catalog: RuntimeModelCatalog | null,
  aiSettings?: RuntimeModelAiContext | null,
): string {
  if (!catalog) return "正在读取该引擎支持的模型列表…";
  const count = catalog.models.length;
  if (provider.kind === "builtin_api") {
    const label = aiSettings?.provider
      ? (AI_API_PROVIDERS[aiSettings.provider as AiApiProvider]?.label ?? aiSettings.provider)
      : "内置 API";
    return count > 0
      ? `来自 Keyline 内置 API（${label}）· 共 ${count} 个模型`
      : `当前服务商（${label}）未提供预设列表，可直接输入模型 ID。`;
  }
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
  provider: RuntimeProviderRecord,
  catalog: RuntimeModelCatalog | null,
  aiSettings?: RuntimeModelAiContext | null,
): string {
  if (provider.kind === "builtin_api") {
    return aiSettings?.model?.trim() || catalog?.configuredDefault || "";
  }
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
  aiSettings,
  onRefresh,
  onSelect,
  onClose,
}: {
  open: boolean;
  provider: RuntimeProviderRecord;
  value: string;
  catalog: RuntimeModelCatalog | null;
  loading: boolean;
  aiSettings?: RuntimeModelAiContext | null;
  onRefresh: () => void;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);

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
  const defaultHint = resolveDefaultHint(provider, catalog, aiSettings);
  const selectedId = value.trim();

  if (!open) return null;

  return (
    <Modal
      open
      className="pp-org-modal pp-model-picker-modal"
      title={`选择模型 · ${providerDisplayLabel(provider)}`}
      description={catalogSourceSubtitle(provider, catalog, aiSettings)}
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
              onKeyDown={(e) => {
                if (e.key === "Enter" && trimmedQuery) {
                  e.preventDefault();
                  const target = filteredModels.length === 1 ? filteredModels[0]!.id : trimmedQuery;
                  onSelect(target);
                  onClose();
                }
              }}
            />
            {query && (
              <button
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
                  {provider.kind === "builtin_api"
                    ? "跟随「AI 服务」中的全局默认模型设置"
                    : "跟随该本地 CLI 自身的默认模型配置"}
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

export function RuntimeModelSelect({
  provider,
  value,
  onChange,
  aiSettings,
  trailingAction,
  statusHint,
  statusTone,
}: {
  provider: RuntimeProviderRecord | undefined;
  value: string;
  onChange: (modelId: string) => void;
  aiSettings?: RuntimeModelAiContext | null;
  trailingAction?: ReactNode;
  statusHint?: string;
  statusTone?: "ready" | "warn";
}) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<RuntimeModelCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const requestSeq = useRef(0);

  const fetchCatalog = useCallback((refresh = false) => {
    if (!provider) {
      setCatalog(null);
      return;
    }
    const key = cacheKeyFor(provider, aiSettings);
    if (!refresh) {
      const cached = catalogCache.get(key);
      if (cached) {
        setCatalog(cached);
        setLoading(false);
        return;
      }
    }
    const seq = ++requestSeq.current;
    setLoading(true);
    void invoke<RuntimeModelCatalog>("agent_workspace_rpc", {
      method: "runtime_models",
      args: {
        providerId: provider.id,
        ...(provider.kind === "builtin_api" && aiSettings?.provider ? { aiProvider: aiSettings.provider } : {}),
        ...(provider.kind === "builtin_api" && aiSettings?.model ? { configuredModel: aiSettings.model } : {}),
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
  }, [provider?.id, provider?.kind, provider?.command, provider?.detectedVersion, aiSettings?.provider, aiSettings?.model]);

  useEffect(() => {
    fetchCatalog(false);
  }, [fetchCatalog]);

  if (!provider) return null;

  const selectedId = value.trim();
  const matched = selectedId ? catalog?.models.find((m) => m.id === selectedId) : undefined;
  const defaultHint = resolveDefaultHint(provider, catalog, aiSettings);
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
          aiSettings={aiSettings}
          onRefresh={() => fetchCatalog(true)}
          onSelect={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
