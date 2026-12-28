import { useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  RuntimeEngineFailoverPolicy,
  RuntimeEngineFailoverRule,
  RuntimeFailoverTarget,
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
import { isKeylineRuntime, runtimeModelChoice } from "../panels/runtime-provider-picker";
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

interface DraftGroup {
  id: string;
  sourceModels: string[];
  backups: DraftBackupRow[];
  reserve: string;
  preferredRowId: string;
}

interface DraftDefaultRule {
  id: string;
  backups: DraftBackupRow[];
  reserve: string;
  preferredRowId: string;
}

interface DragSession {
  modelIds: string[];
  primaryLabel: string;
  fromZone: string;
  x: number;
  y: number;
  overZone: string | null;
}

interface PendingDrag {
  pointerId: number;
  startX: number;
  startY: number;
  modelIds: string[];
  primaryLabel: string;
  fromZone: string;
  active: boolean;
}

const DEFAULT_RULE_TARGET = "__default__";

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

function GripSvg() {
  return (
    <svg width="10" height="12" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="3" r="1.05" />
      <circle cx="7" cy="3" r="1.05" />
      <circle cx="3" cy="7" r="1.05" />
      <circle cx="7" cy="7" r="1.05" />
      <circle cx="3" cy="11" r="1.05" />
      <circle cx="7" cy="11" r="1.05" />
    </svg>
  );
}

function ArrowRightSvg({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
    </svg>
  );
}

function ArrowSvg({ direction }: { direction: "up" | "down" }) {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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

function toDraftBackups(
  rule: RuntimeEngineFailoverRule,
  nextId: () => string,
): { backups: DraftBackupRow[]; preferredRowId: string } {
  const backups: DraftBackupRow[] = rule.backups.map((target) => ({
    rowId: nextId(),
    engineKey: target.engineKey,
    model: target.model ?? "",
  }));
  const pref = rule.preferredBackup
    ? backups.find((row) => isSameFailoverTarget(
      { engineKey: row.engineKey, ...(row.model ? { model: row.model } : {}) },
      rule.preferredBackup,
    ))
    : undefined;
  return { backups, preferredRowId: pref?.rowId ?? "" };
}

function buildInitialDraftState(
  policy: RuntimeEngineFailoverPolicy | undefined,
  mainEngineKey: string,
  mainBuiltinOffline: boolean,
  nextId: () => string,
): {
  groups: DraftGroup[];
  defaultRule: DraftDefaultRule;
  defaultExpanded: boolean;
} {
  const existing = getEngineFailoverRules(policy, mainEngineKey || undefined);
  const groups: DraftGroup[] = [];
  let defaultRule: DraftDefaultRule = { id: "default", backups: [], reserve: "0", preferredRowId: "" };
  let hasSavedDefault = false;

  for (const rule of existing) {
    const { backups, preferredRowId } = toDraftBackups(rule, nextId);
    if (rule.sourceModels.length === 0) {
      defaultRule = {
        id: rule.id || "default",
        backups,
        reserve: String(rule.reservePercent ?? 0),
        preferredRowId,
      };
      hasSavedDefault = backups.length > 0;
    } else {
      groups.push({
        id: rule.id || nextId(),
        sourceModels: [...rule.sourceModels],
        backups,
        reserve: String(rule.reservePercent ?? 0),
        preferredRowId,
      });
    }
  }

  if (groups.length === 0 && !hasSavedDefault && !mainBuiltinOffline) {
    groups.push({
      id: nextId(),
      sourceModels: [],
      backups: [],
      reserve: "0",
      preferredRowId: "",
    });
  }

  return {
    groups,
    defaultRule,
    defaultExpanded: hasSavedDefault || mainBuiltinOffline,
  };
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
  const mainBuiltin = isKeylineRuntime(effectiveMainProvider);
  const mainBuiltinOffline = Boolean(mainBuiltin && !effectiveMainProvider?.available);

  const allChoices = useMemo<BackupChoice[]>(() => {
    const list: BackupChoice[] = [];
    const seen = new Set<string>();
    if (effectiveEngineKey && effectiveMainProvider && (!mainBuiltin || effectiveMainProvider.available)) {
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
  }, [choices, effectiveEngineKey, effectiveMainProvider, mainBuiltin, selfChoice, engineName]);

  const initial = useMemo(
    () => buildInitialDraftState(policy, effectiveEngineKey, mainBuiltinOffline, nextId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [groups, setGroups] = useState<DraftGroup[]>(initial.groups);
  const [defaultRule, setDefaultRule] = useState<DraftDefaultRule>(initial.defaultRule);
  const [defaultExpanded, setDefaultExpanded] = useState(initial.defaultExpanded);
  const [activeGroupId, setActiveGroupId] = useState<string>(initial.groups[0]?.id ?? "");
  const [poolQuery, setPoolQuery] = useState("");
  const [selectedPoolIds, setSelectedPoolIds] = useState<string[]>([]);
  const [customPoolModels, setCustomPoolModels] = useState<string[]>([]);
  const [customInput, setCustomInput] = useState("");
  const [backupPickerTarget, setBackupPickerTarget] = useState<string | null>(null);
  const [staleRows, setStaleRows] = useState<Record<string, boolean>>({});
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const customInputIme = useImeCompositionGuard();
  const dragPendingRef = useRef<PendingDrag | null>(null);
  const suppressClickUntilRef = useRef(0);

  const {
    catalog: mainCatalog,
    loading: mainCatalogLoading,
    loadFailed: mainCatalogFailed,
    fetchCatalog: fetchMainCatalog,
  } = useRuntimeModelCatalog(effectiveMainProvider);

  const catalogModels = mainCatalog?.models ?? [];

  const modelMetaByLower = useMemo(() => {
    const map = new Map<string, RuntimeModelOption>();
    for (const m of catalogModels) {
      map.set(m.id.trim().toLowerCase(), m);
    }
    return map;
  }, [catalogModels]);

  const displayNameForModel = (modelId: string) =>
    modelMetaByLower.get(modelId.trim().toLowerCase())?.displayName || modelId;

  const assignedLowerSet = useMemo(() => {
    const set = new Set<string>();
    for (const group of groups) {
      for (const m of group.sourceModels) {
        set.add(m.trim().toLowerCase());
      }
    }
    return set;
  }, [groups]);

  // All ungrouped models = (catalog models + manually added custom pool models) minus assigned models
  const ungroupedModels = useMemo(() => {
    const list: Array<{ id: string; displayName: string; isDefault: boolean; isCustom: boolean }> = [];
    const seen = new Set<string>();
    for (const m of catalogModels) {
      const lower = m.id.trim().toLowerCase();
      if (assignedLowerSet.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      list.push({
        id: m.id,
        displayName: m.displayName,
        isDefault: Boolean(m.isDefault || (mainCatalog?.configuredDefault && sameFailoverModelId(mainCatalog.configuredDefault, m.id))),
        isCustom: false,
      });
    }
    for (const customId of customPoolModels) {
      const lower = customId.trim().toLowerCase();
      if (!lower || assignedLowerSet.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      list.push({ id: customId, displayName: customId, isDefault: false, isCustom: true });
    }
    return list;
  }, [catalogModels, mainCatalog?.configuredDefault, customPoolModels, assignedLowerSet]);

  const filteredUngrouped = useMemo(() => {
    const q = poolQuery.trim().toLowerCase();
    if (!q) return ungroupedModels;
    return ungroupedModels.filter((m) =>
      m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q),
    );
  }, [ungroupedModels, poolQuery]);

  // Keep selectedPoolIds pruned to only currently ungrouped models
  const activeSelectedPoolIds = useMemo(
    () => selectedPoolIds.filter((id) => !assignedLowerSet.has(id.trim().toLowerCase())),
    [selectedPoolIds, assignedLowerSet],
  );

  const effectiveActiveGroupId = groups.some((g) => g.id === activeGroupId)
    ? activeGroupId
    : (groups[0]?.id ?? "");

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

  // --- Exclusive 1-to-1 model movement helpers ---
  const moveModelsToGroup = (modelIds: readonly string[], targetGroupId: string) => {
    const cleaned = modelIds.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    const moveSet = new Set(cleaned.map((id) => id.toLowerCase()));
    setGroups((current) => current.map((group) => {
      const remaining = group.sourceModels.filter((m) => !moveSet.has(m.trim().toLowerCase()));
      if (group.id !== targetGroupId) return { ...group, sourceModels: remaining };
      const existingLower = new Set(remaining.map((m) => m.trim().toLowerCase()));
      const additions = cleaned.filter((id) => !existingLower.has(id.toLowerCase()));
      return { ...group, sourceModels: [...remaining, ...additions] };
    }));
    setActiveGroupId(targetGroupId);
    setSelectedPoolIds((cur) => cur.filter((id) => !moveSet.has(id.trim().toLowerCase())));
  };

  const moveModelsToUngrouped = (modelIds: readonly string[]) => {
    const cleaned = modelIds.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    const moveSet = new Set(cleaned.map((id) => id.toLowerCase()));
    // Keep custom models visible in the ungrouped pool if they aren't in catalogModels
    const customReturnees = cleaned.filter((id) => !modelMetaByLower.has(id.toLowerCase()));
    if (customReturnees.length > 0) {
      setCustomPoolModels((cur) => {
        const curLower = new Set(cur.map((id) => id.toLowerCase()));
        const extras = customReturnees.filter((id) => !curLower.has(id.toLowerCase()));
        return extras.length ? [...cur, ...extras] : cur;
      });
    }
    setGroups((current) => current.map((group) => ({
      ...group,
      sourceModels: group.sourceModels.filter((m) => !moveSet.has(m.trim().toLowerCase())),
    })));
  };

  const createGroupWithModels = (modelIds: readonly string[] = []) => {
    const cleaned = modelIds.map((id) => id.trim()).filter(Boolean);
    const moveSet = new Set(cleaned.map((id) => id.toLowerCase()));
    const newId = nextId();
    setGroups((current) => [
      ...current.map((group) => ({
        ...group,
        sourceModels: moveSet.size
          ? group.sourceModels.filter((m) => !moveSet.has(m.trim().toLowerCase()))
          : group.sourceModels,
      })),
      {
        id: newId,
        sourceModels: cleaned,
        backups: [],
        reserve: "0",
        preferredRowId: "",
      },
    ]);
    setActiveGroupId(newId);
    if (moveSet.size) {
      setSelectedPoolIds((cur) => cur.filter((id) => !moveSet.has(id.trim().toLowerCase())));
    }
  };

  const quickAssignToActiveGroup = (modelIds: readonly string[]) => {
    if (effectiveActiveGroupId) {
      moveModelsToGroup(modelIds, effectiveActiveGroupId);
    } else {
      createGroupWithModels(modelIds);
    }
  };

  const removeGroup = (groupId: string) => {
    const target = groups.find((g) => g.id === groupId);
    if (target) {
      const customReturnees = target.sourceModels.filter((id) => !modelMetaByLower.has(id.trim().toLowerCase()));
      if (customReturnees.length > 0) {
        setCustomPoolModels((cur) => {
          const curLower = new Set(cur.map((id) => id.toLowerCase()));
          const extras = customReturnees.filter((id) => !curLower.has(id.toLowerCase()));
          return extras.length ? [...cur, ...extras] : cur;
        });
      }
      for (const row of target.backups) {
        setStaleRows((cur) => {
          if (!(row.rowId in cur)) return cur;
          const next = { ...cur };
          delete next[row.rowId];
          return next;
        });
      }
    }
    setGroups((current) => current.filter((g) => g.id !== groupId));
  };

  // --- Pointer-event cross-container drag-and-drop (WKWebView-safe) ---
  const moveHandlersRef = useRef({ moveModelsToGroup, moveModelsToUngrouped, createGroupWithModels });
  moveHandlersRef.current = { moveModelsToGroup, moveModelsToUngrouped, createGroupWithModels };

  useEffect(() => {
    const findDropZone = (x: number, y: number): string | null => {
      if (typeof document === "undefined" || typeof document.elementsFromPoint !== "function") return null;
      const elements = document.elementsFromPoint(x, y);
      for (const el of elements) {
        const zone = (el as HTMLElement).closest?.("[data-fo-drop-zone]")?.getAttribute("data-fo-drop-zone");
        if (zone) return zone;
      }
      return null;
    };

    const handleMove = (event: PointerEvent) => {
      const pending = dragPendingRef.current;
      if (!pending || event.pointerId !== pending.pointerId) return;
      const dist = Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY);
      if (!pending.active) {
        if (dist < 5) return;
        pending.active = true;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }
      const overZone = findDropZone(event.clientX, event.clientY);
      setDragSession({
        modelIds: pending.modelIds,
        primaryLabel: pending.primaryLabel,
        fromZone: pending.fromZone,
        x: event.clientX,
        y: event.clientY,
        overZone,
      });
    };

    const finishDrag = (event: PointerEvent, commitDrop: boolean) => {
      const pending = dragPendingRef.current;
      if (!pending || event.pointerId !== pending.pointerId) return;
      dragPendingRef.current = null;
      if (!pending.active) return;

      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      suppressClickUntilRef.current = Date.now() + 140;

      const overZone = commitDrop ? findDropZone(event.clientX, event.clientY) : null;
      setDragSession(null);

      if (!overZone || overZone === pending.fromZone) return;
      if (overZone === "ungrouped") {
        moveHandlersRef.current.moveModelsToUngrouped(pending.modelIds);
      } else if (overZone === "new-group") {
        moveHandlersRef.current.createGroupWithModels(pending.modelIds);
      } else if (overZone.startsWith("group:")) {
        moveHandlersRef.current.moveModelsToGroup(pending.modelIds, overZone.slice("group:".length));
      }
    };

    const handleUp = (event: PointerEvent) => finishDrag(event, true);
    const handleCancel = (event: PointerEvent) => finishDrag(event, false);

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, []);

  const startModelPointerDrag = (
    event: ReactPointerEvent<HTMLElement>,
    modelId: string,
    fromZone: string,
  ) => {
    if (saving || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, input, select")) return;

    const isSelectedInPool = fromZone === "ungrouped"
      && activeSelectedPoolIds.some((id) => sameFailoverModelId(id, modelId));
    const modelIds = isSelectedInPool && activeSelectedPoolIds.length > 1
      ? activeSelectedPoolIds
      : [modelId];
    dragPendingRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      modelIds,
      primaryLabel: displayNameForModel(modelId),
      fromZone,
      active: false,
    };
  };

  // --- Backup target editing helpers (works uniformly for groups and defaultRule) ---
  const updateTargetRuleBackups = (
    targetId: string,
    updater: (state: { backups: DraftBackupRow[]; reserve: string; preferredRowId: string }) => {
      backups: DraftBackupRow[];
      reserve: string;
      preferredRowId: string;
    },
  ) => {
    if (targetId === DEFAULT_RULE_TARGET) {
      setDefaultRule((cur) => ({ ...cur, ...updater(cur) }));
      return;
    }
    setGroups((cur) => cur.map((group) => (group.id === targetId ? { ...group, ...updater(group) } : group)));
  };

  const addBackupTarget = (targetId: string, backupEngineKey: string, model: string) => {
    if (!backupEngineKey) return;
    const rowId = nextId();
    updateTargetRuleBackups(targetId, (cur) => ({
      ...cur,
      backups: [...cur.backups, { rowId, engineKey: backupEngineKey, model: model.trim() }],
    }));
  };

  const moveBackupRow = (targetId: string, index: number, direction: -1 | 1) => {
    updateTargetRuleBackups(targetId, (cur) => {
      const target = index + direction;
      if (target < 0 || target >= cur.backups.length) return cur;
      const next = [...cur.backups];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return { ...cur, backups: next };
    });
  };

  const removeBackupRow = (targetId: string, rowId: string) => {
    setStaleRows((cur) => {
      if (!(rowId in cur)) return cur;
      const next = { ...cur };
      delete next[rowId];
      return next;
    });
    updateTargetRuleBackups(targetId, (cur) => ({
      ...cur,
      backups: cur.backups.filter((row) => row.rowId !== rowId),
      preferredRowId: cur.preferredRowId === rowId ? "" : cur.preferredRowId,
    }));
  };

  const addCustomModel = () => {
    const clean = customInput.trim();
    if (!clean || clean.length > 160) return;
    setCustomInput("");
    if (assignedLowerSet.has(clean.toLowerCase())) return;
    if (effectiveActiveGroupId) {
      moveModelsToGroup([clean], effectiveActiveGroupId);
    } else {
      setCustomPoolModels((cur) => (
        cur.some((id) => sameFailoverModelId(id, clean)) ? cur : [...cur, clean]
      ));
    }
  };

  // --- Validation across groups and defaultRule ---
  const validationIssues = useMemo(() => {
    const ruleErrors = new Map<string, string>();
    const rowErrors = new Map<string, string>();
    let hasError = false;

    const validateBackups = (
      ownerId: string,
      backups: readonly DraftBackupRow[],
      specificSources: readonly string[] | null,
    ) => {
      const usableBackups = backups.filter((row) => Boolean(choiceFor(row.engineKey)));
      if (usableBackups.length === 0) return;
      if (specificSources !== null && specificSources.length === 0) {
        ruleErrors.set(ownerId, tr("请从左侧拖入至少一个主模型，或移除此分组。", "Drag at least one source model into this group, or remove it."));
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
        if (isSelf && specificSources && specificSources.some((src) => sameFailoverModelId(src, trimmedModel))) {
          rowErrors.set(row.rowId, tr("不能将当前分组的主模型设为自身的备用。", "A source model cannot be its own same-engine backup."));
          hasError = true;
          continue;
        }
        const identity = failoverTargetIdentity({ engineKey: row.engineKey, model: trimmedModel });
        if (seenTargets.has(identity)) {
          rowErrors.set(row.rowId, tr("同一分组中存在重复的备用模型。", "Duplicate backup target in this group."));
          hasError = true;
          continue;
        }
        seenTargets.add(identity);

        const choice = choiceFor(row.engineKey);
        if (choice && isKeylineRuntime(choice.provider) && choice.provider.available && staleRows[row.rowId]) {
          hasError = true;
        }
      }
    };

    for (const group of groups) {
      validateBackups(group.id, group.backups, group.sourceModels);
    }
    validateBackups(DEFAULT_RULE_TARGET, defaultRule.backups, null);

    return { ruleErrors, rowErrors, hasError };
  }, [groups, defaultRule, allChoices, effectiveEngineKey, staleRows, tr]);

  const hasCloudBackup = [...groups.flatMap((g) => g.backups), ...defaultRule.backups].some((row) => {
    const choice = choiceFor(row.engineKey);
    return Boolean(choice && isKeylineRuntime(choice.provider) && !choice.isSelf);
  });

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || validationIssues.hasError) return;
    setSaving(true);
    setError("");
    try {
      const compiledRules: RuntimeEngineFailoverRule[] = [];
      const pushCompiled = (
        id: string,
        sourceModels: string[],
        backups: DraftBackupRow[],
        reserve: string,
        preferredRowId: string,
      ) => {
        const usable = backups.filter((row) => Boolean(choiceFor(row.engineKey)));
        if (usable.length === 0) return;
        const normalizedBackups: RuntimeFailoverTarget[] = usable.map((row) => {
          const model = row.model.trim();
          return { engineKey: row.engineKey, ...(model ? { model } : {}) };
        });
        const prefRow = usable.find((row) => row.rowId === preferredRowId);
        const preferredBackup: RuntimeFailoverTarget | undefined = prefRow
          ? { engineKey: prefRow.engineKey, ...(prefRow.model.trim() ? { model: prefRow.model.trim() } : {}) }
          : undefined;
        compiledRules.push({
          id,
          sourceModels,
          backups: normalizedBackups,
          reservePercent: Number(reserve) || 0,
          ...(preferredBackup ? { preferredBackup } : {}),
        });
      };

      for (const group of groups) {
        if (group.sourceModels.length === 0) continue;
        pushCompiled(group.id, group.sourceModels, group.backups, group.reserve, group.preferredRowId);
      }
      pushCompiled(defaultRule.id, [], defaultRule.backups, defaultRule.reserve, defaultRule.preferredRowId);

      const normalized = normalizeEngineFailoverPolicy({ rules: compiledRules }, effectiveEngineKey || "id:unknown");
      await onSave(normalized);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  const thresholdTooltip = quotaReadable
    ? tr(
      "自动模式下，主模型对应剩余额度不高于此值时优先切换备用；所有备用均不可用时仍会使用主模型剩余额度。设为 0 仅在限流或不可用时切换。",
      "In Automatic mode, switch when remaining quota reaches or falls below this level. If all backups are unavailable, remaining quota is still used. Set 0 to switch only on rate limits or errors.",
    )
    : tr(
      "当前引擎暂未读到额度百分比，仍可在限流时自动接力或手动指定新任务模型。",
      "Quota percentage is currently unavailable. Automatic failover on rate limits and manual switching still work.",
    );

  const renderBackupChainAndPolicy = (
    ownerId: string,
    backups: DraftBackupRow[],
    reserve: string,
    preferredRowId: string,
    specificSources: readonly string[] | null,
  ) => {
    const usableBackups = backups.filter((row) => Boolean(choiceFor(row.engineKey)));
    const automaticLabel = tr("自动切换", "Automatic");
    const preferredIdx = usableBackups.findIndex((row) => row.rowId === preferredRowId);
    const modeLabel = preferredIdx >= 0
      ? backupSummaryLabel(usableBackups[preferredIdx]!, preferredIdx)
      : automaticLabel;

    return {
      backupHead: (
        <div className="rt-fo-subcol-head rt-fo-subcol-head-backups">
          <span>{tr("备用顺序", "Backup Order")}</span>
          {backups.length > 0 && (
            <span className="rt-fo-subcol-count">{tr("{n} 项", "{n}", { n: backups.length })}</span>
          )}
        </div>
      ),
      backupBody: (
        <div className="rt-fo-backups-body">
          {backups.length > 0 && (
            <div className="rt-fo-backup-list">
              {backups.map((row, index) => {
                const choice = choiceFor(row.engineKey);
                const isSelf = Boolean(choice?.isSelf || (effectiveEngineKey && row.engineKey === effectiveEngineKey));
                const ariaLabel = choiceAriaName(row.engineKey);
                const builtin = isKeylineRuntime(choice?.provider);
                const rowError = validationIssues.rowErrors.get(row.rowId);
                return (
                  <div key={row.rowId} className="rt-fo-backup-item" role="group" aria-label={ariaLabel} inert={saving}>
                    <div className="rt-fo-backup-row">
                      <div className="rt-fo-backup-lead">
                        <span className="rt-fo-order-num">{index + 1}.</span>
                        <div className="rt-fo-backup-engine">
                          {choice && <RuntimeEngineIcon provider={choice.provider} size={14} />}
                          <span className="rt-fo-backup-engine-name">
                            {choice?.name ?? tr("已移除", "Removed")}
                          </span>
                          {isSelf && <span className="rt-fo-self-tag">{tr("当前", "Self")}</span>}
                        </div>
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
                            excludedModelIds={isSelf && specificSources ? specificSources : undefined}
                            emptyLabel={isSelf ? tr("选择模型", "Select model") : undefined}
                            onStaleModel={builtin
                              ? (staleId) => setStaleRows((cur) => ({ ...cur, [row.rowId]: Boolean(staleId) }))
                              : undefined}
                            onChange={(id) => updateTargetRuleBackups(ownerId, (cur) => ({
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
                          onClick={() => moveBackupRow(ownerId, index, -1)}
                        >
                          <ArrowSvg direction="up" />
                        </button>
                        <button
                          type="button"
                          className="rt-fo-icon-btn"
                          disabled={saving || index === backups.length - 1}
                          aria-label={tr("下移 {name}", "Move {name} down", { name: ariaLabel })}
                          onClick={() => moveBackupRow(ownerId, index, 1)}
                        >
                          <ArrowSvg direction="down" />
                        </button>
                        <button
                          type="button"
                          className="rt-fo-icon-btn rt-fo-icon-btn-remove"
                          disabled={saving}
                          aria-label={tr("移除 {name}", "Remove {name}", { name: ariaLabel })}
                          onClick={() => removeBackupRow(ownerId, row.rowId)}
                        >
                          <CloseSvg size={10} />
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
            data-empty={backups.length === 0 || undefined}
            aria-haspopup="dialog"
            disabled={saving || !allChoices.length}
            onClick={() => setBackupPickerTarget(ownerId)}
          >
            <span className="rt-fo-add-backup-lead">
              <PlusSvg />
              <span>{tr("添加备用模型", "Add Backup")}</span>
            </span>
            <span className="rt-fo-add-backup-sub">{tr("选择引擎 ›", "Pick engine ›")}</span>
          </button>
        </div>
      ),
      policyBar: (
        <div className="rt-fo-policy-bar" data-disabled={!usableBackups.length || undefined}>
          <div className="rt-fo-policy-group">
            <label className="rt-fo-policy-label" htmlFor={`rt-failover-mode-${ownerId}`}>
              {tr("新任务", "New Tasks")}
            </label>
            <SettingsSelect
              id={`rt-failover-mode-${ownerId}`}
              className="rt-fo-policy-select"
              value={preferredIdx >= 0 ? preferredRowId : ""}
              selectedLabel={modeLabel}
              disabled={saving || !usableBackups.length}
              onChange={(event) => updateTargetRuleBackups(ownerId, (cur) => ({ ...cur, preferredRowId: event.target.value }))}
            >
              <option value="">{automaticLabel}</option>
              {usableBackups.map((row, idx) => (
                <option key={row.rowId} value={row.rowId}>
                  {backupSummaryLabel(row, idx)}
                </option>
              ))}
            </SettingsSelect>
          </div>
          <div className="rt-fo-policy-group">
            <label className="rt-fo-policy-label" htmlFor={`rt-failover-reserve-${ownerId}`}>
              {tr("余量 ≤", "Quota ≤")}
            </label>
            <div className="rt-slot-num-control rt-fo-num-control">
              <input
                id={`rt-failover-reserve-${ownerId}`}
                type="number"
                inputMode="numeric"
                min={0}
                max={99}
                className="rt-slot-num-input"
                value={reserve}
                disabled={saving || !usableBackups.length}
                onChange={(event) => updateTargetRuleBackups(ownerId, (cur) => ({ ...cur, reserve: event.target.value }))}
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
      ),
    };
  };

  const activePickerContext = (() => {
    if (!backupPickerTarget) return null;
    if (backupPickerTarget === DEFAULT_RULE_TARGET) {
      return {
        targetId: DEFAULT_RULE_TARGET,
        scope: "all" as const,
        sourceModels: [] as string[],
        existingBackups: defaultRule.backups,
      };
    }
    const group = groups.find((g) => g.id === backupPickerTarget);
    if (!group) return null;
    return {
      targetId: group.id,
      scope: "specific" as const,
      sourceModels: group.sourceModels,
      existingBackups: group.backups,
    };
  })();

  const isDraggingFromGroup = Boolean(dragSession && dragSession.fromZone.startsWith("group:"));
  const isOverUngrouped = Boolean(dragSession && isDraggingFromGroup && dragSession.overZone === "ungrouped");
  const isOverNewGroup = Boolean(dragSession && dragSession.overZone === "new-group");
  const activeGroupIndex = groups.findIndex((g) => g.id === effectiveActiveGroupId);

  return (
    <Modal
      open
      className="rt-sheet-modal rt-fo-board-modal"
      title={tr("{name} 的备用模型", "Backup Models for {name}", { name: engineName })}
      description={tr("拖入右侧分组即可独立配置备用顺序，未分组模型保留在左侧默认区。", "Drag models into groups to set backup chains; ungrouped models stay on the left.")}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <span className="rt-fo-footer-hint">
            {tr("支持拖拽或点击 → 调整分组，可多选批量移动", "Drag or click → to move models; multi-select supported")}
          </span>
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
      <form id="rt-failover-form" className="rt-fo-board-form" onSubmit={(event) => { void save(event); }}>
        <div className="rt-fo-board">
          {/* LEFT COLUMN: Dedicated Ungrouped / Default Model Pool */}
          <div
            className="rt-fo-pool-pane"
            data-fo-drop-zone="ungrouped"
            data-drop-active={isOverUngrouped || undefined}
          >
            <div className="rt-fo-pane-head">
              <div className="rt-fo-pane-title-wrap">
                {effectiveMainProvider && <RuntimeEngineIcon provider={effectiveMainProvider} size={14} />}
                <span className="rt-fo-pane-title">{tr("未分组模型", "Ungrouped")}</span>
                <span className="rt-fo-count-pill">{ungroupedModels.length}</span>
              </div>
              {effectiveMainProvider && !mainBuiltinOffline && (
                <button
                  type="button"
                  className="rt-fo-icon-btn"
                  disabled={mainCatalogLoading}
                  title={tr("刷新模型列表", "Refresh model list")}
                  aria-label={tr("刷新模型列表", "Refresh model list")}
                  onClick={() => fetchMainCatalog(true)}
                >
                  <RefreshSvg spinning={mainCatalogLoading} />
                </button>
              )}
            </div>

            <aside
              className="rt-fo-pool"
              aria-label={tr("未分组模型列表", "Ungrouped models")}
            >
              {!mainBuiltinOffline && (
                <div className="rt-fo-pool-search">
                  <div className="rt-fo-search-wrap">
                    <span className="rt-fo-search-icon"><SearchSvg /></span>
                    <input
                      type="text"
                      className="rt-fo-search-input"
                      value={poolQuery}
                      placeholder={tr("筛选模型…", "Filter models…")}
                      aria-label={tr("筛选未分组模型", "Filter ungrouped models")}
                      onChange={(e) => setPoolQuery(e.target.value)}
                    />
                    {poolQuery && (
                      <button
                        type="button"
                        className="rt-fo-search-clear"
                        aria-label={tr("清空搜索", "Clear search")}
                        onClick={() => setPoolQuery("")}
                      >
                        <CloseSvg size={9} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {activeSelectedPoolIds.length > 0 && (
                <div className="rt-fo-batch-bar">
                  <span className="rt-fo-batch-count">
                    {tr("已选 {n} 个", "{n} selected", { n: activeSelectedPoolIds.length })}
                  </span>
                  <div className="rt-fo-batch-actions">
                    <button
                      type="button"
                      className="rt-fo-batch-btn"
                      onClick={() => quickAssignToActiveGroup(activeSelectedPoolIds)}
                    >
                      {activeGroupIndex >= 0
                        ? tr("移入分组 {n}", "Move to #{n}", { n: activeGroupIndex + 1 })
                        : tr("新建分组", "New group")}
                    </button>
                    <button
                      type="button"
                      className="rt-fo-text-action"
                      onClick={() => setSelectedPoolIds([])}
                    >
                      {tr("取消", "Clear")}
                    </button>
                  </div>
                </div>
              )}

              <div className="rt-fo-pool-list" role="listbox" aria-multiselectable="true" aria-label={tr("未分组模型", "Ungrouped models")}>
                {isOverUngrouped && (
                  <div className="rt-fo-drop-banner">
                    {tr("松开移回未分组", "Drop to ungroup")}
                  </div>
                )}

                {mainBuiltinOffline ? (
                  <div className="rt-fo-list-empty">
                    {tr("登录 Keyline 后可读取模型列表，右侧仍可配置默认备用。", "Sign in to Keyline to load models. You can still configure default backups on the right.")}
                  </div>
                ) : mainCatalogLoading && ungroupedModels.length === 0 ? (
                  <div className="rt-fo-list-empty">
                    {tr("正在读取模型列表…", "Loading models…")}
                  </div>
                ) : filteredUngrouped.length === 0 ? (
                  <div className="rt-fo-list-empty">
                    {poolQuery.trim()
                      ? tr("没有匹配的未分组模型", "No matching ungrouped models")
                      : catalogModels.length > 0
                        ? tr("全部模型已分配至右侧分组，拖回此处可移出。", "All models are grouped. Drag back here to ungroup.")
                        : mainCatalogFailed
                          ? tr("模型列表加载失败，可刷新或在下方输入模型 ID。", "Failed to load models. Refresh or add a model ID below.")
                          : tr("未检测到预设列表，可在下方输入模型 ID 添加。", "No catalog models found. Enter a model ID below.")}
                  </div>
                ) : (
                  filteredUngrouped.map((model) => {
                    const selected = activeSelectedPoolIds.some((id) => sameFailoverModelId(id, model.id));
                    const draggingThis = Boolean(
                      dragSession
                      && dragSession.fromZone === "ungrouped"
                      && dragSession.modelIds.some((id) => sameFailoverModelId(id, model.id)),
                    );
                    return (
                      <div
                        key={model.id}
                        role="option"
                        aria-selected={selected}
                        className="rt-fo-model-row"
                        data-selected={selected || undefined}
                        data-dragging={draggingThis || undefined}
                        draggable={false}
                        onDragStart={(e) => e.preventDefault()}
                        onPointerDown={(e) => startModelPointerDrag(e, model.id, "ungrouped")}
                        onClick={() => {
                          if (Date.now() < suppressClickUntilRef.current) return;
                          setSelectedPoolIds((cur) => (
                            cur.some((id) => sameFailoverModelId(id, model.id))
                              ? cur.filter((id) => !sameFailoverModelId(id, model.id))
                              : [...cur, model.id]
                          ));
                        }}
                        title={model.displayName !== model.id ? `${model.displayName} (${model.id})` : model.id}
                      >
                        <span className="rt-fo-grip"><GripSvg /></span>
                        <span className="rt-fo-model-row-name">{model.displayName}</span>
                        {model.isDefault && <span className="rt-fo-mini-tag">{tr("默认", "Default")}</span>}
                        <button
                          type="button"
                          className="rt-fo-row-quick-btn"
                          aria-label={tr("移入右侧分组：{name}", "Move {name} to active group", { name: model.displayName })}
                          title={activeGroupIndex >= 0
                            ? tr("移入分组 {n}", "Move to Group {n}", { n: activeGroupIndex + 1 })
                            : tr("新建分组并加入", "Create group with model")}
                          onClick={(e) => {
                            e.stopPropagation();
                            quickAssignToActiveGroup([model.id]);
                          }}
                        >
                          <ArrowRightSvg size={11} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {effectiveMainProvider && !mainBuiltin && (
                <div className="rt-fo-pool-custom">
                  <input
                    type="text"
                    className="rt-fo-pool-custom-input"
                    value={customInput}
                    disabled={saving}
                    placeholder={tr("输入自定义模型 ID…", "Custom model ID…")}
                    onChange={(e) => setCustomInput(e.target.value)}
                    onCompositionStart={customInputIme.onCompositionStart}
                    onCompositionEnd={customInputIme.onCompositionEnd}
                    onBlur={customInputIme.onBlur}
                    onKeyDown={(e) => {
                      if (customInputIme.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) return;
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      addCustomModel();
                    }}
                  />
                  <button
                    type="button"
                    className="rt-fo-pool-custom-btn"
                    disabled={saving || !customInput.trim()}
                    onClick={addCustomModel}
                  >
                    <PlusSvg />
                  </button>
                </div>
              )}
            </aside>
          </div>

          {/* RIGHT COLUMN: Backup Groups + Optional Default Catch-all Area */}
          <div className="rt-fo-groups-pane">
            <div className="rt-fo-pane-head">
              <div className="rt-fo-pane-title-wrap">
                <span className="rt-fo-pane-title">{tr("备用分组", "Backup Groups")}</span>
                <span className="rt-fo-count-pill">{groups.length}</span>
              </div>
              <button
                type="button"
                className="rt-fo-new-group-btn"
                disabled={saving}
                onClick={() => createGroupWithModels()}
              >
                <PlusSvg />
                <span>{tr("新建分组", "New Group")}</span>
              </button>
            </div>

            <div className="rt-fo-groups-scroll">
              {groups.map((group, groupIndex) => {
                const dropZoneId = `group:${group.id}`;
                const isActive = group.id === effectiveActiveGroupId;
                const isDropOver = Boolean(dragSession && dragSession.fromZone !== dropZoneId && dragSession.overZone === dropZoneId);
                const ruleError = validationIssues.ruleErrors.get(group.id);
                const { backupHead, backupBody, policyBar } = renderBackupChainAndPolicy(
                  group.id,
                  group.backups,
                  group.reserve,
                  group.preferredRowId,
                  group.sourceModels,
                );

                return (
                  <section
                    key={group.id}
                    className="rt-fo-group-card"
                    data-active={(groups.length > 1 && isActive) || undefined}
                    data-drop-active={isDropOver || undefined}
                    data-fo-drop-zone={dropZoneId}
                    aria-label={tr("分组 {n}", "Group {n}", { n: groupIndex + 1 })}
                    onClick={() => setActiveGroupId(group.id)}
                  >
                    <div className="rt-fo-group-head">
                      <div className="rt-fo-group-head-left">
                        <span className="rt-fo-group-title">{tr("分组 {n}", "Group {n}", { n: groupIndex + 1 })}</span>
                        <span className="rt-fo-group-dot" aria-hidden="true">·</span>
                        <span className="rt-fo-group-meta">
                          {tr("{count} 个主模型", group.sourceModels.length === 1 ? "1 model" : "{count} models", { count: group.sourceModels.length })}
                        </span>
                        {groups.length > 1 && isActive && (
                          <span className="rt-fo-active-tag">{tr("当前目标", "Target")}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="rt-fo-text-action rt-fo-group-remove-btn"
                        disabled={saving}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeGroup(group.id);
                        }}
                      >
                        {tr("删除分组", "Remove")}
                      </button>
                    </div>

                    <div className="rt-fo-group-split">
                      {/* Row 1, Col 1: Source Models Header */}
                      <div className="rt-fo-subcol-head rt-fo-subcol-head-sources">
                        <span>{tr("主模型", "Source Models")}</span>
                        {isDropOver && (
                          <span className="rt-fo-drop-tag">{tr("松开放入", "Drop here")}</span>
                        )}
                      </div>

                      {/* Row 1, Col 3: Backup Order Header */}
                      {backupHead}

                      {/* Row 2, Col 1: Assigned Source Models List */}
                      <div className="rt-fo-sources-body">
                        {group.sourceModels.length === 0 ? (
                          <div className="rt-fo-sources-empty">
                            <span>
                              {isDropOver
                                ? tr("松开放入分组 {n}", "Drop into Group {n}", { n: groupIndex + 1 })
                                : tr("拖入左侧模型", "Drop models here")}
                            </span>
                          </div>
                        ) : (
                          <div className="rt-fo-group-model-list" role="list" aria-label={tr("分组 {n} 的主模型", "Source models in Group {n}", { n: groupIndex + 1 })}>
                            {group.sourceModels.map((modelId) => {
                              const label = displayNameForModel(modelId);
                              const draggingThis = Boolean(
                                dragSession
                                && dragSession.fromZone === dropZoneId
                                && dragSession.modelIds.some((id) => sameFailoverModelId(id, modelId)),
                              );
                              return (
                                <div
                                  key={modelId}
                                  role="listitem"
                                  className="rt-fo-model-row rt-fo-model-row-assigned"
                                  data-dragging={draggingThis || undefined}
                                  draggable={false}
                                  onDragStart={(e) => e.preventDefault()}
                                  onPointerDown={(e) => startModelPointerDrag(e, modelId, dropZoneId)}
                                  title={label !== modelId ? `${label} (${modelId})` : modelId}
                                >
                                  <span className="rt-fo-grip"><GripSvg /></span>
                                  <span className="rt-fo-model-row-name">{label}</span>
                                  <button
                                    type="button"
                                    className="rt-fo-row-quick-btn rt-fo-row-remove-btn"
                                    aria-label={tr("移回未分组：{name}", "Move {name} back to ungrouped", { name: label })}
                                    title={tr("移回未分组", "Return to Ungrouped")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      moveModelsToUngrouped([modelId]);
                                    }}
                                  >
                                    <CloseSvg size={9} />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {ruleError && <span className="rt-path-modal-error" role="alert">{ruleError}</span>}
                      </div>

                      {/* Row 2, Col 2: Vertically Centered Flow Arrow */}
                      <div className="rt-fo-flow-arrow" aria-hidden="true">
                        <ArrowRightSvg size={13} />
                      </div>

                      {/* Row 2, Col 3: Ordered Backup Models */}
                      {backupBody}
                    </div>

                    {policyBar}
                  </section>
                );
              })}

              {/* Drop-to-create new group strip */}
              <button
                type="button"
                className="rt-fo-new-group-drop"
                data-fo-drop-zone="new-group"
                data-drop-active={isOverNewGroup || undefined}
                data-dragging-any={Boolean(dragSession) || undefined}
                disabled={saving}
                onClick={() => createGroupWithModels()}
              >
                <PlusSvg />
                <span>
                  {isOverNewGroup
                    ? tr("松开以新建分组", "Drop to create a new group")
                    : tr("拖入模型新建分组", "Drop models here to create a new group")}
                </span>
              </button>

              {/* Dedicated Ungrouped (Default) Fallback Section */}
              <section className="rt-fo-default-card" aria-label={tr("未分组默认备用", "Default fallback for ungrouped models")}>
                {!defaultExpanded && defaultRule.backups.length === 0 ? (
                  <div className="rt-fo-default-collapsed">
                    <div className="rt-fo-default-copy">
                      <span className="rt-fo-group-title">{tr("未分组（默认）兜底", "Ungrouped Default")}</span>
                      <span className="rt-fo-hint rt-fo-default-hint">
                        {tr("其余 {count} 个未分组模型当前不做自动切换", "{count} ungrouped models do not fail over", { count: ungroupedModels.length })}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="rt-fo-default-enable-btn"
                      disabled={saving}
                      onClick={() => setDefaultExpanded(true)}
                    >
                      {tr("配置默认备用", "Configure")}
                    </button>
                  </div>
                ) : (
                  (() => {
                    const { backupHead, backupBody, policyBar } = renderBackupChainAndPolicy(
                      DEFAULT_RULE_TARGET,
                      defaultRule.backups,
                      defaultRule.reserve,
                      defaultRule.preferredRowId,
                      null,
                    );
                    return (
                      <>
                        <div className="rt-fo-group-head">
                          <div className="rt-fo-group-head-left">
                            <span className="rt-fo-group-title">{tr("未分组（默认）兜底", "Ungrouped Default")}</span>
                            <span className="rt-fo-group-dot" aria-hidden="true">·</span>
                            <span className="rt-fo-group-meta">
                              {groups.length > 0
                                ? tr("覆盖左侧其余 {count} 个模型", "Applies to {count} remaining models", { count: ungroupedModels.length })
                                : tr("覆盖 {name} 全部模型", "Applies to all {name} models", { name: engineName })}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="rt-fo-text-action rt-fo-group-remove-btn"
                            disabled={saving}
                            onClick={() => {
                              setDefaultRule({ id: defaultRule.id, backups: [], reserve: "0", preferredRowId: "" });
                              setDefaultExpanded(false);
                            }}
                          >
                            {tr("清空并关闭", "Clear")}
                          </button>
                        </div>
                        <div className="rt-fo-default-body">
                          {backupHead}
                          {backupBody}
                        </div>
                        {policyBar}
                      </>
                    );
                  })()
                )}
              </section>

              {hasCloudBackup && (
                <p className="rt-fo-disclosure">{keylineAiDisclosure()}</p>
              )}
              {error && <p className="rt-path-modal-error" role="alert">{error}</p>}
            </div>
          </div>
        </div>
      </form>

      {/* Floating drag ghost (inside <dialog> so it renders cleanly in browser top-layer) */}
      {dragSession && (
        <div
          className="rt-fo-drag-ghost"
          style={{ left: `${dragSession.x + 14}px`, top: `${dragSession.y + 12}px` }}
          aria-hidden="true"
        >
          <span className="rt-fo-grip"><GripSvg /></span>
          <span className="rt-fo-drag-ghost-label">{dragSession.primaryLabel}</span>
          {dragSession.modelIds.length > 1 && (
            <span className="rt-fo-drag-ghost-count">+{dragSession.modelIds.length - 1}</span>
          )}
        </div>
      )}

      {activePickerContext && (
        <BackupTargetPickerModal
          choices={allChoices}
          mainEngineKey={effectiveEngineKey}
          ruleScope={activePickerContext.scope}
          sourceModels={activePickerContext.sourceModels}
          existingBackups={activePickerContext.existingBackups}
          onAdd={(targetEngineKey, model) => addBackupTarget(activePickerContext.targetId, targetEngineKey, model)}
          onClose={() => setBackupPickerTarget(null)}
        />
      )}
    </Modal>
  );
}
