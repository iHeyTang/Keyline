import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  RuntimeEngineFailoverPolicy,
  RuntimeEngineFailoverRule,
  RuntimeFailoverTarget,
  RuntimeModelCatalog,
  RuntimeModelOption,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import {
  failoverTargetIdentity,
  getEngineFailoverRules,
  isSameFailoverTarget,
  normalizeEngineFailoverPolicy,
  sameFailoverModelId,
} from "../../packages/agent/runtime-failover-policy.ts";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { SettingsSelect } from "./controls";
import { keylineAiDisclosure } from "../panels/KeylineAiAccess";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { RuntimeModelSelect, useRuntimeModelCatalog } from "../panels/RuntimeModelSelect";
import { isKeylineRuntime, providerDisplayLabel, runtimeModelChoice } from "../panels/runtime-provider-picker";
import { errorMessage } from "./Preferences";

export interface BackupChoice {
  key: string;
  name: string;
  provider: RuntimeProviderRecord;
  isSelf?: boolean;
}

interface DraftBackupRow {
  rowId: string;
  engineKey: string;
  model: string;
}

interface DraftFailoverRule {
  id: string;
  scope: "specific" | "all";
  sourceModels: string[];
  backups: DraftBackupRow[];
  reserve: string;
  preferredRowId: string;
}

const MAX_INLINE_SOURCE_CHIPS = 10;

function SearchSvg() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="7" cy="7" r="4.8" />
      <path d="m10.7 10.7 3.1 3.1" />
    </svg>
  );
}

function RefreshSvg({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg className={spinning ? "rt-fo-spin" : undefined} width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.62" />
      <path d="M13.5 3.2v2.9h-2.9" />
    </svg>
  );
}

function PlusSvg() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function ArrowSvg({ direction }: { direction: "up" | "down" }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {direction === "up"
        ? <path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7" />
        : <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />}
    </svg>
  );
}

function CloseSvg({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
    </svg>
  );
}

function CheckSvg() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.5 8.5 3 3 6-6.5" />
    </svg>
  );
}

function InfoSvg() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.4v3.4" />
      <circle cx="8" cy="5.1" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function makeDraftRules(
  policy: RuntimeEngineFailoverPolicy | undefined,
  mainEngineKey: string,
  defaultSpecific: boolean,
  nextId: () => string,
): DraftFailoverRule[] {
  const existing = getEngineFailoverRules(policy, mainEngineKey || undefined);
  if (existing.length === 0) {
    return [{
      id: nextId(),
      scope: defaultSpecific ? "specific" : "all",
      sourceModels: [],
      backups: [],
      reserve: "0",
      preferredRowId: "",
    }];
  }
  return existing.map((rule) => {
    const backups: DraftBackupRow[] = rule.backups.map((target) => ({
      rowId: nextId(),
      engineKey: target.engineKey,
      model: target.model ?? "",
    }));
    const preferredRow = rule.preferredBackup
      ? backups.find((row) => isSameFailoverTarget(
        { engineKey: row.engineKey, ...(row.model ? { model: row.model } : {}) },
        rule.preferredBackup,
      ))
      : undefined;
    return {
      id: rule.id || nextId(),
      scope: rule.sourceModels.length > 0 ? "specific" : "all",
      sourceModels: [...rule.sourceModels],
      backups,
      reserve: String(rule.reservePercent ?? 0),
      preferredRowId: preferredRow?.rowId ?? "",
    };
  });
}

function SourceModelPickerModal({
  provider,
  engineName,
  catalog,
  loading,
  loadFailed,
  selectedModels,
  claimedByOtherRule,
  onRefresh,
  onToggle,
  onClose,
}: {
  provider: RuntimeProviderRecord;
  engineName: string;
  catalog: RuntimeModelCatalog | null;
  loading: boolean;
  loadFailed: boolean;
  selectedModels: readonly string[];
  claimedByOtherRule: ReadonlyMap<string, number>;
  onRefresh: () => void;
  onToggle: (modelId: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchIme = useImeCompositionGuard();

  useEffect(() => {
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);

  const builtin = isKeylineRuntime(provider);
  const models: RuntimeModelOption[] = catalog?.providerId === provider.id ? catalog.models : [];
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const selectedSet = useMemo(
    () => new Set(selectedModels.map((id) => id.trim().toLowerCase())),
    [selectedModels],
  );
  const filteredModels = useMemo(() => {
    if (!normalizedQuery) return models;
    return models.filter((m) => (
      m.id.toLowerCase().includes(normalizedQuery)
      || m.displayName.toLowerCase().includes(normalizedQuery)
      || (m.description?.toLowerCase().includes(normalizedQuery) ?? false)
    ));
  }, [models, normalizedQuery]);
  const customSelected = useMemo(
    () => selectedModels.filter((id) => !models.some((m) => sameFailoverModelId(m.id, id))),
    [selectedModels, models],
  );
  const exactMatch = Boolean(
    trimmedQuery && (
      models.some((m) => m.id.toLowerCase() === normalizedQuery)
      || selectedSet.has(normalizedQuery)
    ),
  );
  const queryClaimedRule = normalizedQuery ? claimedByOtherRule.get(normalizedQuery) : undefined;

  return (
    <Modal
      open
      className="rt-sheet-modal rt-fo-source-modal"
      title={tr("选择主模型 · {provider}", "Select Source Models · {provider}", { provider: engineName || providerDisplayLabel(provider) })}
      onCancel={onClose}
      actions={(
        <>
          <span className="rt-fo-footer-meta">
            {tr("已选 {count} 个模型", selectedModels.length === 1 ? "1 selected" : "{count} selected", { count: selectedModels.length })}
          </span>
          <div className="rt-path-modal-spacer" />
          <Button variant="filled" className="rt-sheet-primary-btn" onClick={onClose}>
            {tr("完成", "Done")}
          </Button>
        </>
      )}
    >
      <div className="rt-fo-picker-body">
        <div className="rt-fo-search-bar">
          <div className="rt-fo-search-wrap">
            <span className="rt-fo-search-icon"><SearchSvg /></span>
            <input
              ref={searchRef}
              type="text"
              className="rt-fo-search-input"
              value={query}
              placeholder={builtin ? tr("搜索模型…", "Filter models…") : tr("搜索模型或输入自定义模型 ID…", "Search models or enter custom model ID…")}
              aria-label={builtin ? tr("筛选模型", "Filter models") : tr("筛选或输入模型 ID", "Filter or enter model ID")}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={searchIme.onCompositionStart}
              onCompositionEnd={searchIme.onCompositionEnd}
              onBlur={searchIme.onBlur}
              onKeyDown={(e) => {
                if (searchIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                if (e.key !== "Enter") return;
                e.preventDefault();
                if (!trimmedQuery || queryClaimedRule) return;
                if (filteredModels.length === 1 && !claimedByOtherRule.has(filteredModels[0]!.id.toLowerCase())) {
                  onToggle(filteredModels[0]!.id);
                  setQuery("");
                } else if (!builtin && trimmedQuery.length <= 160) {
                  onToggle(trimmedQuery);
                  setQuery("");
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="rt-fo-search-clear"
                aria-label={tr("清空搜索", "Clear search")}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <CloseSvg size={10} />
              </button>
            )}
          </div>
          <button type="button" className="rt-fo-refresh-btn" disabled={loading} onClick={onRefresh}>
            <RefreshSvg spinning={loading} />
            <span>{loading ? tr("获取中", "Loading") : tr("刷新", "Refresh")}</span>
          </button>
        </div>

        <div className="rt-fo-option-list" role="listbox" aria-multiselectable="true" aria-label={tr("主引擎可选模型", "Main engine models")}>
          {!trimmedQuery && customSelected.map((customId) => (
            <button
              key={`custom:${customId}`}
              type="button"
              role="option"
              aria-selected
              className="rt-fo-option"
              data-selected="true"
              onClick={() => onToggle(customId)}
            >
              <span className="rt-fo-option-copy">
                <span className="rt-fo-option-top">
                  <span className="rt-fo-option-name rt-fo-mono">{customId}</span>
                  <span className="rt-fo-option-tag">{tr("自定义", "Custom")}</span>
                </span>
              </span>
              <span className="rt-fo-option-check"><CheckSvg /></span>
            </button>
          ))}

          {filteredModels.map((model) => {
            const lower = model.id.trim().toLowerCase();
            const isSelected = selectedSet.has(lower);
            const claimedRule = claimedByOtherRule.get(lower);
            const showIdTag = !builtin && model.displayName.toLowerCase() !== model.id.toLowerCase();
            const isDefaultTag = Boolean(model.isDefault || (catalog?.configuredDefault && catalog.configuredDefault === model.id));
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={Boolean(claimedRule)}
                className="rt-fo-option"
                data-selected={isSelected || undefined}
                onClick={() => { if (!claimedRule) onToggle(model.id); }}
              >
                <span className="rt-fo-option-copy">
                  <span className="rt-fo-option-top">
                    <span className="rt-fo-option-name">{model.displayName}</span>
                    {showIdTag && <span className="rt-fo-option-id rt-fo-mono">{model.id}</span>}
                    {isDefaultTag && <span className="rt-fo-option-tag">{tr("默认", "Default")}</span>}
                    {claimedRule && (
                      <span className="rt-fo-option-tag">
                        {tr("规则 {n}", "Rule {n}", { n: claimedRule })}
                      </span>
                    )}
                  </span>
                  {model.description && <span className="rt-fo-option-desc">{model.description}</span>}
                </span>
                <span className="rt-fo-option-check" data-checked={isSelected || undefined}>
                  {isSelected && <CheckSvg />}
                </span>
              </button>
            );
          })}

          {!builtin && trimmedQuery && !exactMatch && !queryClaimedRule && trimmedQuery.length <= 160 && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="rt-fo-option rt-fo-option-custom"
              onClick={() => {
                onToggle(trimmedQuery);
                setQuery("");
              }}
            >
              <span className="rt-fo-option-copy">
                <span className="rt-fo-option-top">
                  <span className="rt-fo-option-name">{tr("添加自定义模型", "Add custom model")}</span>
                  <span className="rt-fo-option-id rt-fo-mono">{trimmedQuery}</span>
                </span>
                <span className="rt-fo-option-desc">{tr("回车或点击直接加入主模型范围", "Press Enter or click to add")}</span>
              </span>
              <span className="rt-fo-option-check"><PlusSvg /></span>
            </button>
          )}

          {loading && models.length === 0 && !trimmedQuery && (
            <div className="rt-fo-option-empty">{tr("正在读取模型列表…", "Loading models…")}</div>
          )}

          {!loading && filteredModels.length === 0 && !trimmedQuery && (
            <div className="rt-fo-option-empty">
              {builtin
                ? loadFailed ? tr("模型列表加载失败，请刷新重试", "Couldn't load models. Refresh to retry.") : tr("暂无可选模型", "No models available")
                : tr("在上方搜索框输入任意模型 ID 回车添加", "Type a model ID above and press Enter")}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function BackupTargetPickerModal({
  choices,
  mainEngineKey,
  ruleScope,
  sourceModels,
  existingBackups,
  onAdd,
  onClose,
}: {
  choices: readonly BackupChoice[];
  mainEngineKey: string;
  ruleScope: "specific" | "all";
  sourceModels: readonly string[];
  existingBackups: readonly DraftBackupRow[];
  onAdd: (engineKey: string, model: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [selectedKey, setSelectedKey] = useState(choices[0]?.key ?? "");
  const [selectedModel, setSelectedModel] = useState("");
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchIme = useImeCompositionGuard();

  const activeChoice = useMemo(
    () => choices.find((c) => c.key === selectedKey) ?? choices[0],
    [choices, selectedKey],
  );
  const isSelf = Boolean(activeChoice?.isSelf || (mainEngineKey && activeChoice?.key === mainEngineKey));
  const builtin = isKeylineRuntime(activeChoice?.provider);
  const builtinOffline = Boolean(builtin && !activeChoice?.provider.available);

  const { catalog, loading, loadFailed, fetchCatalog } = useRuntimeModelCatalog(activeChoice?.provider);
  const models: RuntimeModelOption[] = catalog?.providerId === activeChoice?.provider.id ? catalog.models : [];

  const sourceSet = useMemo(
    () => new Set(sourceModels.map((m) => m.trim().toLowerCase())),
    [sourceModels],
  );
  const existingForEngine = useMemo(() => {
    const set = new Set<string>();
    if (!activeChoice) return set;
    for (const row of existingBackups) {
      if (row.engineKey === activeChoice.key) {
        set.add(row.model.trim().toLowerCase());
      }
    }
    return set;
  }, [existingBackups, activeChoice]);

  const isDisabledModel = (modelId: string): "source" | "added" | null => {
    const lower = modelId.trim().toLowerCase();
    if (isSelf && ruleScope === "specific" && lower && sourceSet.has(lower)) return "source";
    if (existingForEngine.has(lower)) return "added";
    return null;
  };

  // Auto-select first available concrete model when switching to current engine
  useEffect(() => {
    setQuery("");
    if (isSelf) {
      const firstValid = models.find((m) => !isDisabledModel(m.id));
      setSelectedModel(firstValid?.id ?? "");
    } else if (!existingForEngine.has("")) {
      setSelectedModel("");
    } else {
      const firstValid = models.find((m) => !isDisabledModel(m.id));
      setSelectedModel(firstValid?.id ?? "");
    }
  }, [selectedKey]);

  // Once catalog arrives for current engine, pick first valid model if none selected yet
  useEffect(() => {
    if (!isSelf || selectedModel) return;
    const firstValid = models.find((m) => !isDisabledModel(m.id));
    if (firstValid) setSelectedModel(firstValid.id);
  }, [isSelf, models, selectedModel]);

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
  const customDisabledReason = trimmedQuery ? isDisabledModel(trimmedQuery) : null;
  const defaultDisabledReason = !isSelf ? isDisabledModel("") : "source";
  const { defaultHint, defaultUnavailable } = runtimeModelChoice(activeChoice?.provider, catalog, selectedModel);

  const canConfirm = Boolean(
    activeChoice
    && (builtinOffline
      ? !isSelf && !existingForEngine.has("")
      : (isSelf ? Boolean(selectedModel.trim()) : (!defaultUnavailable || Boolean(selectedModel.trim())))
        && !isDisabledModel(selectedModel)
        && selectedModel.trim().length <= 160),
  );

  const commit = (overrideModel?: string) => {
    if (!activeChoice) return;
    const targetModel = (overrideModel ?? selectedModel).trim();
    if (isSelf && !targetModel) return;
    if (builtin && !builtinOffline && defaultUnavailable && !targetModel) return;
    if (isDisabledModel(targetModel)) return;
    if (targetModel.length > 160) return;
    onAdd(activeChoice.key, targetModel);
    onClose();
  };

  const previewModelLabel = (() => {
    if (!activeChoice) return "";
    if (builtinOffline) return tr("沿用默认", "Default");
    const clean = selectedModel.trim();
    if (!clean) return isSelf ? tr("请选择模型", "Select a model") : (defaultHint ? tr("默认 · {hint}", "Default · {hint}", { hint: defaultHint }) : tr("沿用默认", "Default"));
    return models.find((m) => sameFailoverModelId(m.id, clean))?.displayName || clean;
  })();

  if (!activeChoice) return null;

  return (
    <Modal
      open
      className="rt-sheet-modal rt-fo-split-modal"
      title={tr("添加备用模型", "Add Backup Model")}
      onCancel={onClose}
      actions={(
        <div className="rt-fo-split-footer">
          <div className="rt-fo-split-preview" title={`${activeChoice.name} · ${previewModelLabel}`}>
            <RuntimeEngineIcon provider={activeChoice.provider} size={14} />
            <span className="rt-fo-split-preview-engine">{activeChoice.name}</span>
            <span className="rt-fo-split-preview-sep" aria-hidden="true">·</span>
            <span className="rt-fo-split-preview-model">{previewModelLabel}</span>
          </div>
          <div className="rt-fo-split-actions">
            <Button variant="text" onClick={onClose}>{tr("取消", "Cancel")}</Button>
            <Button variant="filled" className="rt-sheet-primary-btn" disabled={!canConfirm} onClick={() => commit()}>
              {tr("添加", "Add")}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="rt-fo-split">
        <div className="rt-fo-split-engines">
          <div className="rt-fo-split-head">{tr("来源引擎", "Engine")}</div>
          <div className="rt-fo-engine-list" role="listbox" aria-label={tr("选择备用模型所属引擎", "Select engine for backup model")}>
            {choices.map((choice) => {
              const selected = choice.key === activeChoice.key;
              const sub = choice.isSelf
                ? tr("当前主引擎", "Current engine")
                : isKeylineRuntime(choice.provider)
                  ? (choice.provider.available ? tr("内置 · 已就绪", "Built-in · Ready") : tr("内置 · 未登录", "Built-in · Signed out"))
                  : choice.provider.available ? tr("已就绪", "Ready") : tr("未就绪", "Unavailable");
              return (
                <button
                  key={choice.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="rt-fo-engine-item"
                  data-selected={selected || undefined}
                  onClick={() => setSelectedKey(choice.key)}
                >
                  <span className="rt-fo-engine-item-icon">
                    <RuntimeEngineIcon provider={choice.provider} size={15} monochrome={!selected} />
                  </span>
                  <span className="rt-fo-engine-item-copy">
                    <span className="rt-fo-engine-item-top">
                      <span className="rt-fo-engine-item-name">{choice.name}</span>
                      {choice.isSelf && <span className="rt-fo-self-tag">{tr("当前", "Current")}</span>}
                    </span>
                    <span className="rt-fo-engine-item-sub">{sub}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rt-fo-split-models">
          <div className="rt-fo-search-bar">
            <div className="rt-fo-search-wrap">
              <span className="rt-fo-search-icon"><SearchSvg /></span>
              <input
                ref={searchRef}
                type="text"
                className="rt-fo-search-input"
                value={query}
                disabled={builtinOffline}
                placeholder={builtin ? tr("筛选模型…", "Filter models…") : tr("搜索或输入自定义模型 ID…", "Filter or enter custom model ID…")}
                aria-label={tr("筛选模型", "Filter models")}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={searchIme.onCompositionStart}
                onCompositionEnd={searchIme.onCompositionEnd}
                onBlur={searchIme.onBlur}
                onKeyDown={(e) => {
                  if (searchIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  if (!trimmedQuery) return;
                  if (filteredModels.length === 1 && !isDisabledModel(filteredModels[0]!.id)) {
                    commit(filteredModels[0]!.id);
                  } else if (!builtin && !customDisabledReason && trimmedQuery.length <= 160) {
                    commit(trimmedQuery);
                  }
                }}
              />
              {query && (
                <button type="button" className="rt-fo-search-clear" aria-label={tr("清空搜索", "Clear search")} onClick={() => setQuery("")}>
                  <CloseSvg size={10} />
                </button>
              )}
            </div>
            {!builtinOffline && (
              <button type="button" className="rt-fo-refresh-btn" disabled={loading} onClick={() => fetchCatalog(true)}>
                <RefreshSvg spinning={loading} />
                <span>{loading ? tr("获取中", "Loading") : tr("刷新", "Refresh")}</span>
              </button>
            )}
          </div>

          {builtinOffline ? (
            <div className="rt-fo-option-empty">
              {tr("登录 Keyline 后可选择具体模型，或直接点击下方「添加」以沿用默认。", "Sign in to Keyline to select a model, or click Add to use the default.")}
            </div>
          ) : (
            <div className="rt-fo-option-list" role="listbox" aria-label={tr("可用备用模型", "Available backup models")}>
              {!isSelf && !trimmedQuery && !defaultUnavailable && (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedModel === ""}
                  disabled={Boolean(defaultDisabledReason)}
                  className="rt-fo-option"
                  data-selected={selectedModel === "" || undefined}
                  onClick={() => setSelectedModel("")}
                  onDoubleClick={() => commit("")}
                >
                  <span className="rt-fo-option-copy">
                    <span className="rt-fo-option-top">
                      <span className="rt-fo-option-name">{tr("沿用默认模型", "Use Default Model")}</span>
                      {defaultHint && <span className="rt-fo-option-id rt-fo-mono">{defaultHint}</span>}
                      {defaultDisabledReason === "added" && <span className="rt-fo-option-tag">{tr("已添加", "Added")}</span>}
                    </span>
                    {!builtin && (
                      <span className="rt-fo-option-desc">{tr("跟随该引擎自身的默认模型配置", "Follow this engine's own default model")}</span>
                    )}
                  </span>
                  <span className="rt-fo-option-check" data-checked={selectedModel === "" || undefined}>
                    {selectedModel === "" && <CheckSvg />}
                  </span>
                </button>
              )}

              {filteredModels.map((model) => {
                const disabledReason = isDisabledModel(model.id);
                const isSelected = sameFailoverModelId(selectedModel, model.id);
                const showIdTag = !builtin && model.displayName.toLowerCase() !== model.id.toLowerCase();
                const isDefaultTag = Boolean(model.isDefault || (catalog?.configuredDefault && catalog.configuredDefault === model.id));
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={Boolean(disabledReason)}
                    className="rt-fo-option"
                    data-selected={isSelected || undefined}
                    onClick={() => { if (!disabledReason) setSelectedModel(model.id); }}
                    onDoubleClick={() => { if (!disabledReason) commit(model.id); }}
                  >
                    <span className="rt-fo-option-copy">
                      <span className="rt-fo-option-top">
                        <span className="rt-fo-option-name">{model.displayName}</span>
                        {showIdTag && <span className="rt-fo-option-id rt-fo-mono">{model.id}</span>}
                        {isDefaultTag && <span className="rt-fo-option-tag">{tr("默认", "Default")}</span>}
                        {disabledReason === "source" && <span className="rt-fo-option-tag">{tr("主模型", "Source")}</span>}
                        {disabledReason === "added" && <span className="rt-fo-option-tag">{tr("已添加", "Added")}</span>}
                      </span>
                      {model.description && <span className="rt-fo-option-desc">{model.description}</span>}
                    </span>
                    <span className="rt-fo-option-check" data-checked={isSelected || undefined}>
                      {isSelected && <CheckSvg />}
                    </span>
                  </button>
                );
              })}

              {!builtin && trimmedQuery && !exactMatch && !customDisabledReason && trimmedQuery.length <= 160 && (
                <button
                  type="button"
                  role="option"
                  aria-selected={sameFailoverModelId(selectedModel, trimmedQuery)}
                  className="rt-fo-option rt-fo-option-custom"
                  onClick={() => commit(trimmedQuery)}
                >
                  <span className="rt-fo-option-copy">
                    <span className="rt-fo-option-top">
                      <span className="rt-fo-option-name">{tr("使用自定义模型", "Use custom model")}</span>
                      <span className="rt-fo-option-id rt-fo-mono">{trimmedQuery}</span>
                    </span>
                    <span className="rt-fo-option-desc">{tr("回车或点击直接添加到备用列表", "Press Enter or click to add")}</span>
                  </span>
                  <span className="rt-fo-option-check"><PlusSvg /></span>
                </button>
              )}

              {loading && models.length === 0 && !trimmedQuery && (
                <div className="rt-fo-option-empty">{tr("正在读取可用模型…", "Loading models…")}</div>
              )}

              {!loading && filteredModels.length === 0 && !trimmedQuery && (
                <div className="rt-fo-option-empty">
                  {builtin
                    ? loadFailed ? tr("模型列表加载失败，请刷新重试", "Couldn't load models. Refresh to retry.") : tr("暂无可选模型", "No models available")
                    : tr("在上方搜索框输入模型 ID 回车添加", "Type a model ID above and press Enter")}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function RuntimeEngineFailoverModal({
  engineKey,
  engineName,
  mainProvider,
  policy,
  choices,
  quotaReadable,
  onClose,
  onSave,
}: {
  engineKey?: string;
  engineName: string;
  mainProvider?: RuntimeProviderRecord;
  policy?: RuntimeEngineFailoverPolicy;
  choices: BackupChoice[];
  quotaReadable: boolean;
  onClose: () => void;
  onSave: (policy: RuntimeEngineFailoverPolicy) => Promise<void>;
}) {
  const { tr } = useI18n();
  const idCounter = useRef(0);
  const nextId = () => `fo-${++idCounter.current}`;

  const selfChoice = useMemo(
    () => choices.find((c) => c.isSelf || (engineKey && c.key === engineKey)),
    [choices, engineKey],
  );
  const effectiveEngineKey = engineKey ?? selfChoice?.key ?? "";
  const effectiveMainProvider = mainProvider ?? selfChoice?.provider;

  const allChoices = useMemo<BackupChoice[]>(() => {
    const list: BackupChoice[] = [];
    const seen = new Set<string>();
    if (effectiveEngineKey && effectiveMainProvider && (!isKeylineRuntime(effectiveMainProvider) || effectiveMainProvider.available)) {
      list.push({
        key: effectiveEngineKey,
        name: selfChoice?.name ?? engineName,
        provider: effectiveMainProvider,
        isSelf: true,
      });
      seen.add(effectiveEngineKey);
    }
    for (const choice of choices) {
      if (seen.has(choice.key)) continue;
      seen.add(choice.key);
      list.push({ ...choice, isSelf: choice.key === effectiveEngineKey });
    }
    return list;
  }, [choices, effectiveEngineKey, effectiveMainProvider, selfChoice, engineName]);

  const mainBuiltinOffline = Boolean(
    effectiveMainProvider && isKeylineRuntime(effectiveMainProvider) && !effectiveMainProvider.available,
  );
  const [rules, setRules] = useState<DraftFailoverRule[]>(() =>
    makeDraftRules(policy, effectiveEngineKey, Boolean(effectiveMainProvider && !mainBuiltinOffline), nextId),
  );
  const [staleRows, setStaleRows] = useState<Record<string, boolean>>({});
  const [sourcePickerRuleId, setSourcePickerRuleId] = useState<string | null>(null);
  const [backupPickerRuleId, setBackupPickerRuleId] = useState<string | null>(null);
  const [customSourceDraft, setCustomSourceDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const {
    catalog: mainCatalog,
    loading: mainCatalogLoading,
    loadFailed: mainCatalogFailed,
    fetchCatalog: fetchMainCatalog,
  } = useRuntimeModelCatalog(effectiveMainProvider);

  const mainModels = mainCatalog?.models ?? [];

  const choiceFor = (key: string) => allChoices.find((choice) => choice.key === key);
  const choiceAriaName = (key: string) => {
    const choice = choiceFor(key);
    if (!choice) return tr("已停用或移除的引擎", "Disabled or removed engine");
    return choice.isSelf
      ? tr("{name}（当前引擎）", "{name} (Current Engine)", { name: choice.name })
      : choice.name;
  };
  const backupSummaryLabel = (row: DraftBackupRow, index: number) => {
    const choice = choiceFor(row.engineKey);
    const base = choice?.name ?? tr("已停用或移除", "Disabled or removed");
    const modelText = row.model.trim() || tr("默认", "Default");
    return `${index + 1}. ${base} · ${modelText}`;
  };

  const hasCloudBackup = rules.some((rule) =>
    rule.backups.some((row) => {
      const choice = choiceFor(row.engineKey);
      return Boolean(choice && isKeylineRuntime(choice.provider) && !choice.isSelf);
    }),
  );

  const validationIssues = useMemo(() => {
    const ruleErrors = new Map<string, string>();
    const rowErrors = new Map<string, string>();
    let hasError = false;

    for (const rule of rules) {
      const usableBackups = rule.backups.filter((row) => Boolean(choiceFor(row.engineKey)));
      if (usableBackups.length === 0) continue;

      if (rule.scope === "specific" && rule.sourceModels.length === 0) {
        ruleErrors.set(rule.id, tr("请先选择至少一个主模型，或切换为「全部模型」。", "Select at least one source model, or switch to All Models."));
        hasError = true;
      }

      const seenTargets = new Set<string>();
      for (const row of usableBackups) {
        const isSelf = Boolean(effectiveEngineKey && row.engineKey === effectiveEngineKey);
        const trimmedModel = row.model.trim();
        if (trimmedModel.length > 160) {
          rowErrors.set(row.rowId, tr("模型 ID 不能超过 160 个字符。", "Model IDs must be 160 characters or fewer."));
          hasError = true;
          continue;
        }
        if (isSelf && !trimmedModel) {
          rowErrors.set(row.rowId, tr("当前引擎备用必须指定具体模型。", "Choose a specific model when backing up within this engine."));
          hasError = true;
          continue;
        }
        if (
          isSelf
          && rule.scope === "specific"
          && rule.sourceModels.some((source) => sameFailoverModelId(source, trimmedModel))
        ) {
          rowErrors.set(row.rowId, tr("不能将当前规则的主模型设为自身的备用。", "A source model cannot be its own same-engine backup."));
          hasError = true;
          continue;
        }
        const identity = failoverTargetIdentity({ engineKey: row.engineKey, model: trimmedModel });
        if (seenTargets.has(identity)) {
          rowErrors.set(row.rowId, tr("同一规则中存在重复的备用模型。", "Duplicate backup target in this rule."));
          hasError = true;
          continue;
        }
        seenTargets.add(identity);

        const choice = choiceFor(row.engineKey);
        if (choice && isKeylineRuntime(choice.provider) && choice.provider.available && staleRows[row.rowId]) {
          hasError = true;
        }
      }
    }
    return { ruleErrors, rowErrors, hasError };
  }, [rules, allChoices, effectiveEngineKey, staleRows, tr]);

  const updateRule = (ruleId: string, updater: (rule: DraftFailoverRule) => DraftFailoverRule) => {
    setRules((current) => current.map((rule) => (rule.id === ruleId ? updater(rule) : rule)));
  };

  const toggleSourceModel = (ruleId: string, modelId: string) => {
    const clean = modelId.trim();
    if (!clean || clean.length > 160) return;
    updateRule(ruleId, (rule) => {
      const exists = rule.sourceModels.some((m) => sameFailoverModelId(m, clean));
      const nextSources = exists
        ? rule.sourceModels.filter((m) => !sameFailoverModelId(m, clean))
        : [...rule.sourceModels, clean];
      return { ...rule, scope: "specific", sourceModels: nextSources };
    });
  };

  const addBackupTarget = (ruleId: string, targetEngineKey: string, model: string) => {
    if (!targetEngineKey) return;
    const rowId = nextId();
    updateRule(ruleId, (rule) => ({
      ...rule,
      backups: [...rule.backups, { rowId, engineKey: targetEngineKey, model: model.trim() }],
    }));
  };

  const moveBackupRow = (ruleId: string, index: number, direction: -1 | 1) => {
    updateRule(ruleId, (rule) => {
      const target = index + direction;
      if (target < 0 || target >= rule.backups.length) return rule;
      const next = [...rule.backups];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return { ...rule, backups: next };
    });
  };

  const removeBackupRow = (ruleId: string, rowId: string) => {
    setStaleRows((current) => {
      if (!(rowId in current)) return current;
      const next = { ...current };
      delete next[rowId];
      return next;
    });
    updateRule(ruleId, (rule) => ({
      ...rule,
      backups: rule.backups.filter((row) => row.rowId !== rowId),
      preferredRowId: rule.preferredRowId === rowId ? "" : rule.preferredRowId,
    }));
  };

  const addRule = () => {
    const hasCatchAll = rules.some((rule) => rule.scope === "all");
    setRules((current) => [
      ...current,
      {
        id: nextId(),
        scope: hasCatchAll || (effectiveMainProvider && !mainBuiltinOffline) ? "specific" : "all",
        sourceModels: [],
        backups: [],
        reserve: "0",
        preferredRowId: "",
      },
    ]);
  };

  const removeRule = (ruleId: string) => {
    setRules((current) => {
      const remaining = current.filter((rule) => rule.id !== ruleId);
      if (remaining.length > 0) return remaining;
      return [{
        id: nextId(),
        scope: effectiveMainProvider && !mainBuiltinOffline ? "specific" : "all",
        sourceModels: [],
        backups: [],
        reserve: "0",
        preferredRowId: "",
      }];
    });
  };

  const claimedByOtherRule = (targetRuleId: string) => {
    const map = new Map<string, number>();
    rules.forEach((rule, idx) => {
      if (rule.id === targetRuleId || rule.scope !== "specific") return;
      for (const model of rule.sourceModels) {
        map.set(model.trim().toLowerCase(), idx + 1);
      }
    });
    return map;
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || validationIssues.hasError) return;
    setSaving(true);
    setError("");
    try {
      const compiledRules: RuntimeEngineFailoverRule[] = [];
      for (const rule of rules) {
        const usableBackups = rule.backups.filter((row) => Boolean(choiceFor(row.engineKey)));
        if (usableBackups.length === 0) continue;
        const backups: RuntimeFailoverTarget[] = usableBackups.map((row) => {
          const model = row.model.trim();
          return {
            engineKey: row.engineKey,
            ...(model ? { model } : {}),
          };
        });
        const prefRow = usableBackups.find((row) => row.rowId === rule.preferredRowId);
        const preferredBackup: RuntimeFailoverTarget | undefined = prefRow
          ? {
            engineKey: prefRow.engineKey,
            ...(prefRow.model.trim() ? { model: prefRow.model.trim() } : {}),
          }
          : undefined;
        compiledRules.push({
          id: rule.id,
          sourceModels: rule.scope === "specific" ? rule.sourceModels : [],
          backups,
          reservePercent: Number(rule.reserve) || 0,
          ...(preferredBackup ? { preferredBackup } : {}),
        });
      }
      const normalized = normalizeEngineFailoverPolicy({ rules: compiledRules }, effectiveEngineKey || "id:unknown");
      await onSave(normalized);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  const activeSourcePickerRule = sourcePickerRuleId
    ? rules.find((rule) => rule.id === sourcePickerRuleId)
    : undefined;
  const activeBackupPickerRule = backupPickerRuleId
    ? rules.find((rule) => rule.id === backupPickerRuleId)
    : undefined;

  const thresholdTooltip = quotaReadable
    ? tr(
      "自动模式下，主模型对应剩余额度不高于此值时优先切换备用；所有备用均不可用时仍会使用主模型剩余额度。设为 0 仅在限流或不可用时切换。",
      "In Automatic mode, switch when remaining quota reaches or falls below this level. If all backups are unavailable, remaining quota is still used. Set 0 to switch only on rate limits or errors.",
    )
    : tr(
      "当前引擎暂未读到额度百分比，仍可在限流时自动接力或手动指定新任务模型。",
      "Quota percentage is currently unavailable. Automatic failover on rate limits and manual switching still work.",
    );

  return (
    <Modal
      open
      className="rt-sheet-modal rt-fo-modal"
      title={tr("{name} 的备用模型", "Backup Models for {name}", { name: engineName })}
      description={tr("限流、不可用或低于阈值时，按顺序切至当前引擎或其他引擎的备用模型。", "Switch in order to backup models on this engine or another engine when rate-limited, unavailable, or below threshold.")}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <button
            type="button"
            className="rt-fo-footer-add-btn"
            disabled={saving}
            onClick={addRule}
          >
            <PlusSvg />
            <span>{tr("添加模型分组", "Add Rule")}</span>
          </button>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button
            variant="filled"
            className="rt-sheet-primary-btn"
            type="submit"
            form="rt-failover-form"
            disabled={saving || validationIssues.hasError}
          >
            {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
          </Button>
        </>
      )}
    >
      <form id="rt-failover-form" className="rt-fo-form" onSubmit={(event) => { void save(event); }}>
        <div className="rt-fo-rules">
          {rules.map((rule, ruleIndex) => {
            const otherHasAll = rules.some((other) => other.id !== rule.id && other.scope === "all");
            const otherHasSpecific = rules.some((other) => other.id !== rule.id && other.scope === "specific");
            const claimed = claimedByOtherRule(rule.id);
            const usableBackups = rule.backups.filter((row) => Boolean(choiceFor(row.engineKey)));
            const automaticLabel = tr("自动切换", "Automatic");
            const preferredIdx = usableBackups.findIndex((row) => row.rowId === rule.preferredRowId);
            const modeLabel = preferredIdx >= 0
              ? backupSummaryLabel(usableBackups[preferredIdx]!, preferredIdx)
              : automaticLabel;
            const ruleError = validationIssues.ruleErrors.get(rule.id);
            const allLabel = otherHasSpecific ? tr("其余模型", "Other") : tr("全部模型", "All");
            const hasContent = rule.backups.length > 0 || rule.sourceModels.length > 0;

            // Build inline chip list: selected models first + remaining catalog models up to MAX_INLINE_SOURCE_CHIPS
            const visibleCatalogModels = (() => {
              if (mainModels.length <= MAX_INLINE_SOURCE_CHIPS) return mainModels;
              const selectedLower = new Set(rule.sourceModels.map((id) => id.trim().toLowerCase()));
              const picked: RuntimeModelOption[] = [];
              const rest: RuntimeModelOption[] = [];
              for (const model of mainModels) {
                if (selectedLower.has(model.id.trim().toLowerCase())) picked.push(model);
                else rest.push(model);
              }
              return [...picked, ...rest].slice(0, Math.max(MAX_INLINE_SOURCE_CHIPS, picked.length));
            })();
            const hiddenModelCount = Math.max(0, mainModels.length - visibleCatalogModels.length);
            const customSourceIds = rule.sourceModels.filter(
              (id) => !mainModels.some((m) => sameFailoverModelId(m.id, id)),
            );

            return (
              <section key={rule.id} className="rt-fo-rule" aria-label={tr("备用规则 {n}", "Backup Rule {n}", { n: ruleIndex + 1 })}>
                {rules.length > 1 && (
                  <div className="rt-fo-rule-bar">
                    <span className="rt-fo-rule-index">{tr("分组 {n}", "Rule {n}", { n: ruleIndex + 1 })}</span>
                    <button
                      type="button"
                      className="rt-fo-text-action"
                      disabled={saving}
                      onClick={() => removeRule(rule.id)}
                    >
                      {tr("移除", "Remove")}
                    </button>
                  </div>
                )}

                {/* Band 1: Source models on this engine */}
                <div className="rt-fo-block">
                  <div className="rt-fo-block-head">
                    <div className="rt-fo-block-title-wrap">
                      {effectiveMainProvider && (
                        <RuntimeEngineIcon provider={effectiveMainProvider} size={14} />
                      )}
                      <span className="rt-fo-block-title">{tr("主模型", "Source Models")}</span>
                      <span className="rt-fo-block-meta">{engineName}</span>
                    </div>
                    <div className="rt-fo-head-right">
                      {rules.length === 1 && hasContent && (
                        <button
                          type="button"
                          className="rt-fo-text-action"
                          disabled={saving}
                          onClick={() => removeRule(rule.id)}
                        >
                          {tr("清空", "Clear")}
                        </button>
                      )}
                      <div className="rt-slot-segmented rt-fo-seg" role="tablist" aria-label={tr("主模型适用范围", "Source model scope")}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={rule.scope === "specific"}
                          className="rt-slot-seg-btn"
                          disabled={saving || !effectiveMainProvider || mainBuiltinOffline}
                          onClick={() => updateRule(rule.id, (cur) => ({ ...cur, scope: "specific" }))}
                        >
                          {tr("指定模型", "Specific")}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={rule.scope === "all"}
                          className="rt-slot-seg-btn"
                          disabled={saving || otherHasAll}
                          onClick={() => updateRule(rule.id, (cur) => ({ ...cur, scope: "all", sourceModels: [] }))}
                        >
                          {allLabel}
                        </button>
                      </div>
                    </div>
                  </div>

                  {rule.scope === "all" ? (
                    <p className="rt-fo-hint">
                      {otherHasSpecific
                        ? tr("匹配 {name} 除上述分组外的其余模型（含默认配置）。", "Matches all other models on {name} (including default).", { name: engineName })
                        : tr("匹配 {name} 的全部模型（含默认配置）。", "Matches all models on {name} (including default).", { name: engineName })}
                    </p>
                  ) : mainBuiltinOffline ? (
                    <p className="rt-fo-hint">
                      {tr("登录 Keyline 后可选择具体模型，或切换为「全部模型」。", "Sign in to Keyline to choose specific models, or switch to All.")}
                    </p>
                  ) : (
                    <div className="rt-fo-source-body">
                      {mainModels.length > 0 ? (
                        <div className="rt-fo-chips" role="group" aria-label={tr("选择主模型", "Select source models")}>
                          {visibleCatalogModels.map((model) => {
                            const lower = model.id.trim().toLowerCase();
                            const selected = rule.sourceModels.some((m) => sameFailoverModelId(m, model.id));
                            const claimedRule = claimed.get(lower);
                            return (
                              <button
                                key={model.id}
                                type="button"
                                className="rt-fo-chip"
                                data-selected={selected || undefined}
                                disabled={saving || Boolean(claimedRule)}
                                title={claimedRule
                                  ? tr("已在分组 {n} 中配置", "Covered by Rule {n}", { n: claimedRule })
                                  : model.id}
                                onClick={() => toggleSourceModel(rule.id, model.id)}
                              >
                                {selected && <CheckSvg />}
                                <span>{model.displayName}</span>
                                {claimedRule && <span className="rt-fo-chip-badge">#{claimedRule}</span>}
                              </button>
                            );
                          })}
                          {customSourceIds.map((customId) => (
                            <button
                              key={`custom:${customId}`}
                              type="button"
                              className="rt-fo-chip"
                              data-selected="true"
                              disabled={saving}
                              onClick={() => toggleSourceModel(rule.id, customId)}
                            >
                              <span className="rt-fo-mono">{customId}</span>
                              <CloseSvg size={9} />
                            </button>
                          ))}
                          {hiddenModelCount > 0 ? (
                            <button
                              type="button"
                              className="rt-fo-chip rt-fo-chip-more"
                              aria-haspopup="dialog"
                              disabled={saving}
                              onClick={() => setSourcePickerRuleId(rule.id)}
                            >
                              {tr("全部 {count} 个…", "All {count}…", { count: mainModels.length })}
                            </button>
                          ) : (effectiveMainProvider && !isKeylineRuntime(effectiveMainProvider)) && (
                            <button
                              type="button"
                              className="rt-fo-chip rt-fo-chip-more"
                              aria-haspopup="dialog"
                              disabled={saving}
                              onClick={() => setSourcePickerRuleId(rule.id)}
                            >
                              {tr("自定义…", "Custom…")}
                            </button>
                          )}
                        </div>
                      ) : mainCatalogLoading ? (
                        <div className="rt-fo-loading-row">
                          <span className="rt-fo-hint">{tr("正在读取 {name} 模型列表…", "Loading models for {name}…", { name: engineName })}</span>
                        </div>
                      ) : (
                        <div className="rt-fo-source-empty-wrap">
                          {customSourceIds.length > 0 && (
                            <div className="rt-fo-chips">
                              {customSourceIds.map((customId) => (
                                <button
                                  key={customId}
                                  type="button"
                                  className="rt-fo-chip"
                                  data-selected="true"
                                  disabled={saving}
                                  onClick={() => toggleSourceModel(rule.id, customId)}
                                >
                                  <span className="rt-fo-mono">{customId}</span>
                                  <CloseSvg size={9} />
                                </button>
                              ))}
                            </div>
                          )}
                          {effectiveMainProvider && !isKeylineRuntime(effectiveMainProvider) ? (
                            <div className="rt-fo-inline-custom">
                              <input
                                type="text"
                                className="rt-fo-inline-input"
                                value={customSourceDraft[rule.id] ?? ""}
                                disabled={saving}
                                placeholder={tr("输入主模型 ID，按回车添加…", "Enter source model ID and press Enter…")}
                                onChange={(e) => setCustomSourceDraft((cur) => ({ ...cur, [rule.id]: e.target.value }))}
                                onKeyDown={(e) => {
                                  if (e.key !== "Enter") return;
                                  e.preventDefault();
                                  const raw = (customSourceDraft[rule.id] ?? "").trim();
                                  if (!raw || claimed.has(raw.toLowerCase())) return;
                                  toggleSourceModel(rule.id, raw);
                                  setCustomSourceDraft((cur) => ({ ...cur, [rule.id]: "" }));
                                }}
                              />
                              <button
                                type="button"
                                className="rt-fo-inline-add-btn"
                                disabled={saving || !(customSourceDraft[rule.id] ?? "").trim()}
                                onClick={() => {
                                  const raw = (customSourceDraft[rule.id] ?? "").trim();
                                  if (!raw || claimed.has(raw.toLowerCase())) return;
                                  toggleSourceModel(rule.id, raw);
                                  setCustomSourceDraft((cur) => ({ ...cur, [rule.id]: "" }));
                                }}
                              >
                                {tr("添加", "Add")}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="rt-fo-chip rt-fo-chip-more"
                              disabled={saving}
                              onClick={() => fetchMainCatalog(true)}
                            >
                              <RefreshSvg spinning={mainCatalogLoading} />
                              <span>{tr("刷新模型列表", "Refresh models")}</span>
                            </button>
                          )}
                        </div>
                      )}
                      {ruleError && <span className="rt-path-modal-error" role="alert">{ruleError}</span>}
                    </div>
                  )}
                </div>

                {/* Band 2: Ordered backup targets */}
                <div className="rt-fo-block">
                  <div className="rt-fo-block-head">
                    <div className="rt-fo-block-title-wrap">
                      <span className="rt-fo-block-title">{tr("备用顺序", "Backup Order")}</span>
                      {rule.backups.length > 0 && (
                        <span className="rt-fo-block-meta">{tr("共 {n} 项", "{n} total", { n: rule.backups.length })}</span>
                      )}
                    </div>
                  </div>

                  {rule.backups.length > 0 && (
                    <div className="rt-fo-backup-list">
                      {rule.backups.map((row, index) => {
                        const choice = choiceFor(row.engineKey);
                        const isSelf = Boolean(choice?.isSelf || (effectiveEngineKey && row.engineKey === effectiveEngineKey));
                        const ariaLabel = choiceAriaName(row.engineKey);
                        const builtin = isKeylineRuntime(choice?.provider);
                        const rowError = validationIssues.rowErrors.get(row.rowId);
                        return (
                          <div key={row.rowId} className="rt-fo-backup-item" role="group" aria-label={ariaLabel} inert={saving}>
                            <div className="rt-fo-backup-row">
                              <span className="rt-fo-order-num">{index + 1}.</span>
                              <div className="rt-fo-backup-engine">
                                {choice && <RuntimeEngineIcon provider={choice.provider} size={15} />}
                                <span className="rt-fo-backup-engine-name">
                                  {choice?.name ?? tr("已移除", "Removed")}
                                </span>
                                {isSelf && <span className="rt-fo-self-tag">{tr("当前", "Current")}</span>}
                              </div>
                              <div className="rt-fo-backup-model">
                                {choice && (builtin && !choice.provider.available ? (
                                  <span className="rt-fo-hint">
                                    {tr("登录 Keyline 后可选择模型。", "Sign in to Keyline to choose a model.")}
                                  </span>
                                ) : (
                                  <RuntimeModelSelect
                                    provider={choice.provider}
                                    value={row.model}
                                    allowDefault={!isSelf}
                                    excludedModelIds={isSelf && rule.scope === "specific" ? rule.sourceModels : undefined}
                                    emptyLabel={isSelf ? tr("请选择具体模型", "Select a model") : undefined}
                                    onStaleModel={builtin
                                      ? (staleId) => setStaleRows((cur) => ({ ...cur, [row.rowId]: Boolean(staleId) }))
                                      : undefined}
                                    onChange={(id) => updateRule(rule.id, (cur) => ({
                                      ...cur,
                                      backups: cur.backups.map((item) => (
                                        item.rowId === row.rowId ? { ...item, model: id.trim() } : item
                                      )),
                                    }))}
                                  />
                                ))}
                              </div>
                              <div className="rt-fo-row-actions">
                                <button
                                  type="button"
                                  className="rt-fo-icon-btn"
                                  disabled={saving || index === 0}
                                  aria-label={tr("上移 {name}", "Move {name} up", { name: ariaLabel })}
                                  onClick={() => moveBackupRow(rule.id, index, -1)}
                                >
                                  <ArrowSvg direction="up" />
                                </button>
                                <button
                                  type="button"
                                  className="rt-fo-icon-btn"
                                  disabled={saving || index === rule.backups.length - 1}
                                  aria-label={tr("下移 {name}", "Move {name} down", { name: ariaLabel })}
                                  onClick={() => moveBackupRow(rule.id, index, 1)}
                                >
                                  <ArrowSvg direction="down" />
                                </button>
                                <button
                                  type="button"
                                  className="rt-fo-icon-btn rt-fo-icon-btn-remove"
                                  disabled={saving}
                                  aria-label={tr("移除 {name}", "Remove {name}", { name: ariaLabel })}
                                  onClick={() => removeBackupRow(rule.id, row.rowId)}
                                >
                                  <CloseSvg size={11} />
                                </button>
                              </div>
                            </div>
                            {rowError && <span className="rt-path-modal-error rt-fo-row-error" role="alert">{rowError}</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <button
                    type="button"
                    className="rt-fo-add-backup-btn"
                    aria-haspopup="dialog"
                    disabled={saving || !allChoices.length}
                    onClick={() => setBackupPickerRuleId(rule.id)}
                  >
                    <span className="rt-fo-add-backup-lead">
                      <PlusSvg />
                      <span>{tr("添加备用模型", "Add Backup Model")}</span>
                    </span>
                    <span className="rt-fo-add-backup-sub">
                      {allChoices.length > 0
                        ? tr("当前引擎或其他引擎 ›", "This or another engine ›")
                        : tr("暂无可用引擎", "No engines available")}
                    </span>
                  </button>
                </div>

                {/* Band 3: Compact 1-line routing policy bar */}
                <div className="rt-fo-policy-bar" data-disabled={!usableBackups.length || undefined}>
                  <div className="rt-fo-policy-group">
                    <label className="rt-fo-policy-label" htmlFor={`rt-failover-mode-${rule.id}`}>
                      {tr("新任务", "New Tasks")}
                    </label>
                    <SettingsSelect
                      id={`rt-failover-mode-${rule.id}`}
                      className="rt-fo-policy-select"
                      value={preferredIdx >= 0 ? rule.preferredRowId : ""}
                      selectedLabel={modeLabel}
                      disabled={saving || !usableBackups.length}
                      onChange={(event) => updateRule(rule.id, (cur) => ({ ...cur, preferredRowId: event.target.value }))}
                    >
                      <option value="">{automaticLabel}</option>
                      {usableBackups.map((row, idx) => (
                        <option key={row.rowId} value={row.rowId}>
                          {backupSummaryLabel(row, idx)}
                        </option>
                      ))}
                    </SettingsSelect>
                  </div>

                  <span className="rt-fo-policy-divider" aria-hidden="true" />

                  <div className="rt-fo-policy-group">
                    <label className="rt-fo-policy-label" htmlFor={`rt-failover-reserve-${rule.id}`}>
                      {tr("余量 ≤", "Quota ≤")}
                    </label>
                    <div className="rt-slot-num-control rt-fo-num-control">
                      <input
                        id={`rt-failover-reserve-${rule.id}`}
                        type="number"
                        min={0}
                        max={99}
                        className="rt-slot-num-input"
                        value={rule.reserve}
                        disabled={saving || !usableBackups.length}
                        onChange={(event) => updateRule(rule.id, (cur) => ({ ...cur, reserve: event.target.value }))}
                      />
                      <span className="rt-slot-num-unit">%</span>
                    </div>
                    <span className="rt-fo-policy-label">{tr("切换", "switch")}</span>
                    <Tooltip
                      content={thresholdTooltip}
                      placement="up"
                      renderAnchor={(props) => (
                        <button {...props} type="button" className="rt-fo-info-btn" aria-label={tr("查看阈值说明", "Threshold info")}>
                          <InfoSvg />
                        </button>
                      )}
                    />
                  </div>
                </div>
              </section>
            );
          })}
        </div>

        {hasCloudBackup && (
          <p className="rt-fo-disclosure">{keylineAiDisclosure()}</p>
        )}
        {error && <p className="rt-path-modal-error" role="alert">{error}</p>}
      </form>

      {activeSourcePickerRule && effectiveMainProvider && (
        <SourceModelPickerModal
          provider={effectiveMainProvider}
          engineName={engineName}
          catalog={mainCatalog}
          loading={mainCatalogLoading}
          loadFailed={mainCatalogFailed}
          selectedModels={activeSourcePickerRule.sourceModels}
          claimedByOtherRule={claimedByOtherRule(activeSourcePickerRule.id)}
          onRefresh={() => fetchMainCatalog(true)}
          onToggle={(modelId) => toggleSourceModel(activeSourcePickerRule.id, modelId)}
          onClose={() => setSourcePickerRuleId(null)}
        />
      )}

      {activeBackupPickerRule && (
        <BackupTargetPickerModal
          choices={allChoices}
          mainEngineKey={effectiveEngineKey}
          ruleScope={activeBackupPickerRule.scope}
          sourceModels={activeBackupPickerRule.sourceModels}
          existingBackups={activeBackupPickerRule.backups}
          onAdd={(targetEngineKey, model) => addBackupTarget(activeBackupPickerRule.id, targetEngineKey, model)}
          onClose={() => setBackupPickerRuleId(null)}
        />
      )}
    </Modal>
  );
}
