import { useMemo, useRef, useState, type FormEvent } from "react";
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
import { RuntimeModelSelect, useRuntimeModelCatalog } from "../panels/RuntimeModelSelect";
import { isKeylineRuntime, providerDisplayLabel } from "../panels/runtime-provider-picker";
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
      className="pp-org-modal pp-model-picker-modal"
      title={tr("选择主模型 · {provider}", "Select Source Models · {provider}", { provider: engineName || providerDisplayLabel(provider) })}
      onCancel={onClose}
      actions={(
        <div className="pp-em-footer">
          <span className="rt-slot-row-sub">
            {tr("已选 {count} 个模型", selectedModels.length === 1 ? "1 model selected" : "{count} models selected", { count: selectedModels.length })}
          </span>
          <Button variant="filled" className="rt-sheet-primary-btn" onClick={onClose}>
            {tr("完成", "Done")}
          </Button>
        </div>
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
              placeholder={builtin ? tr("筛选模型…", "Filter models…") : tr("筛选模型或输入自定义模型 ID…", "Filter models or enter custom model ID…")}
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

        <div className="pp-model-list pp-em-model-list" role="listbox" aria-multiselectable="true" aria-label={tr("主引擎可选模型", "Main engine models")}>
          {!trimmedQuery && customSelected.map((customId) => (
            <button
              key={`custom:${customId}`}
              type="button"
              role="option"
              aria-selected
              className="pp-model-option"
              data-selected="true"
              onClick={() => onToggle(customId)}
            >
              <span className="pp-model-option-main">
                <span className="pp-model-option-top">
                  <span className="pp-model-option-name pp-mono">{customId}</span>
                  <span className="pp-model-option-tag">{tr("自定义", "Custom")}</span>
                </span>
              </span>
              <span className="pp-model-option-check" aria-hidden="true">✓</span>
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
                className="pp-model-option"
                data-selected={isSelected || undefined}
                onClick={() => { if (!claimedRule) onToggle(model.id); }}
              >
                <span className="pp-model-option-main">
                  <span className="pp-model-option-top">
                    <span className="pp-model-option-name">{model.displayName}</span>
                    {showIdTag && <span className="pp-model-option-id pp-mono">{model.id}</span>}
                    {isDefaultTag && <span className="pp-model-option-tag">{tr("默认", "Default")}</span>}
                    {claimedRule && (
                      <span className="pp-model-option-tag">
                        {tr("已在规则 {n}", "In Rule {n}", { n: claimedRule })}
                      </span>
                    )}
                  </span>
                  {model.description && <span className="pp-model-option-desc">{model.description}</span>}
                </span>
                {isSelected && <span className="pp-model-option-check" aria-hidden="true">✓</span>}
              </button>
            );
          })}

          {!builtin && trimmedQuery && !exactMatch && !queryClaimedRule && trimmedQuery.length <= 160 && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="pp-model-option pp-model-option-custom"
              onClick={() => {
                onToggle(trimmedQuery);
                setQuery("");
              }}
            >
              <span className="pp-model-option-main">
                <span className="pp-model-option-top">
                  <span className="pp-model-option-name">{tr("添加自定义模型", "Add custom model")}</span>
                  <span className="pp-model-option-id pp-mono">{trimmedQuery}</span>
                </span>
                <span className="pp-model-option-desc">{tr("点击或按回车加入当前规则的主模型范围", "Click or press Enter to include this model ID")}</span>
              </span>
              <span className="pp-model-option-check" aria-hidden="true">+</span>
            </button>
          )}

          {loading && models.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">{tr("正在读取可用模型列表…", "Loading available models…")}</div>
          )}

          {!loading && filteredModels.length === 0 && !trimmedQuery && (
            <div className="pp-model-list-empty">
              {builtin
                ? loadFailed ? tr("模型列表加载失败，请刷新", "Couldn't load models. Refresh to retry.") : tr("暂无可选模型", "No models available")
                : tr("在上方输入框中直接输入模型 ID 并回车添加", "Type a model ID above and press Enter to add")}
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const {
    catalog: mainCatalog,
    loading: mainCatalogLoading,
    loadFailed: mainCatalogFailed,
    fetchCatalog: fetchMainCatalog,
  } = useRuntimeModelCatalog(effectiveMainProvider);

  const mainModelDisplayName = (modelId: string) => {
    const matched = mainCatalog?.models.find((m) => sameFailoverModelId(m.id, modelId));
    return matched?.displayName || modelId;
  };

  const choiceFor = (key: string) => allChoices.find((choice) => choice.key === key);
  const choiceDisplayName = (key: string) => {
    const choice = choiceFor(key);
    if (!choice) return tr("已停用或移除的引擎", "Disabled or removed engine");
    return choice.isSelf
      ? tr("{name}（当前引擎）", "{name} (Current Engine)", { name: choice.name })
      : choice.name;
  };
  const backupSummaryLabel = (row: DraftBackupRow, index: number) => {
    const choice = choiceFor(row.engineKey);
    const base = choice?.name ?? tr("已停用或移除", "Disabled or removed");
    const modelText = row.model.trim() || tr("默认模型", "Default");
    return `${index + 1}. ${base} · ${modelText}`;
  };

  const hasCloudBackup = rules.some((rule) =>
    rule.backups.some((row) => {
      const choice = choiceFor(row.engineKey);
      return Boolean(choice && isKeylineRuntime(choice.provider) && !choice.isSelf);
    }),
  );

  // Validate all non-empty rules
  const validationIssues = useMemo(() => {
    const ruleErrors = new Map<string, string>();
    const rowErrors = new Map<string, string>();
    let hasError = false;

    for (const rule of rules) {
      const usableBackups = rule.backups.filter((row) => Boolean(choiceFor(row.engineKey)));
      if (usableBackups.length === 0) continue;

      if (rule.scope === "specific" && rule.sourceModels.length === 0) {
        ruleErrors.set(rule.id, tr("请至少选择一个主模型，或切换为「全部模型」。", "Select at least one source model, or switch to All Models."));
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
          rowErrors.set(row.rowId, tr("从当前引擎选择备用时，必须指定具体模型。", "Choose a specific model when backing up within the same engine."));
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

  const addBackupRow = (ruleId: string, targetEngineKey: string) => {
    if (!targetEngineKey) return;
    const rowId = nextId();
    updateRule(ruleId, (rule) => ({
      ...rule,
      backups: [...rule.backups, { rowId, engineKey: targetEngineKey, model: "" }],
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
  const inlineQuickModels = mainCatalog && mainCatalog.models.length > 0 && mainCatalog.models.length <= 8
    ? mainCatalog.models
    : null;

  return (
    <Modal
      open
      className="rt-sheet-modal rt-failover-modal"
      title={tr("{name} 的备用模型", "Backup Models for {name}", { name: engineName })}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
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
      <form id="rt-failover-form" className="rt-slot-form" onSubmit={(event) => { void save(event); }}>
        <p className="rt-slot-row-sub">
          {tr(
            "按当前引擎的模型分组配置备用链路。主模型限流、不可用或低于额度阈值时，按顺序切换至备用模型（支持当前引擎的其他模型，或其他引擎的模型）。",
            "Configure backup model chains by source model group. When a primary model is rate-limited, unavailable, or below the quota threshold, Keyline switches in order to another model on this engine or another engine.",
          )}
        </p>

        <div className="rt-failover-rules-list">
          {rules.map((rule, ruleIndex) => {
            const otherHasAll = rules.some((other) => other.id !== rule.id && other.scope === "all");
            const claimed = claimedByOtherRule(rule.id);
            const usableBackups = rule.backups.filter((row) => Boolean(choiceFor(row.engineKey)));
            const automaticLabel = tr("自动切换", "Automatic");
            const preferredIdx = usableBackups.findIndex((row) => row.rowId === rule.preferredRowId);
            const modeLabel = preferredIdx >= 0
              ? backupSummaryLabel(usableBackups[preferredIdx]!, preferredIdx)
              : automaticLabel;
            const addBackupLabel = allChoices.length > 0
              ? tr("+ 添加备用模型（选择引擎）…", "+ Add backup model (pick engine)…")
              : tr("没有可用的备用引擎", "No engines available");
            const ruleError = validationIssues.ruleErrors.get(rule.id);
            const otherHasSpecificRule = rules.some((other) => other.id !== rule.id && other.scope === "specific");
            const allLabel = otherHasSpecificRule ? tr("其余模型", "Other Models") : tr("全部模型", "All Models");

            return (
              <section key={rule.id} className="rt-failover-rule-card" aria-label={tr("备用规则 {n}", "Backup Rule {n}", { n: ruleIndex + 1 })}>
                <div className="rt-failover-rule-head">
                  <span className="rt-failover-rule-title">
                    {rules.length > 1
                      ? tr("规则 {n}", "Rule {n}", { n: ruleIndex + 1 })
                      : tr("主模型与备用链路", "Source Models & Backup Chain")}
                  </span>
                  {(rules.length > 1 || rule.backups.length > 0 || rule.sourceModels.length > 0) && (
                    <button
                      type="button"
                      className="rt-failover-rule-remove"
                      disabled={saving}
                      onClick={() => removeRule(rule.id)}
                    >
                      {rules.length > 1 ? tr("移除规则", "Remove Rule") : tr("清空", "Clear")}
                    </button>
                  )}
                </div>

                {/* Step 1: Source Models on Main Engine */}
                <div className="rt-failover-section">
                  <div className="rt-failover-section-head">
                    <span className="rt-slot-row-label">
                      {tr("主模型（{name}）", "Source Models ({name})", { name: engineName })}
                    </span>
                    <div className="rt-slot-seg" role="tablist" aria-label={tr("主模型适用范围", "Source model scope")}>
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

                  {rule.scope === "all" ? (
                    <span className="rt-slot-row-sub">
                      {otherHasSpecificRule
                        ? tr("适用于 {name} 除上述已指定规则外的其余模型（含默认配置）。", "Applies to all other models on {name} not matched by specific rules above.", { name: engineName })
                        : tr("适用于 {name} 的全部模型（含默认配置）。", "Applies to all models on {name} (including default).", { name: engineName })}
                    </span>
                  ) : mainBuiltinOffline ? (
                    <span className="rt-slot-row-sub">
                      {tr("登录 Keyline 后可选择指定模型，或切换为「全部模型」。", "Sign in to Keyline to choose specific models, or switch to All Models.")}
                    </span>
                  ) : (
                    <div className="rt-failover-source-picker">
                      {inlineQuickModels ? (
                        <div className="rt-failover-model-chips" role="group" aria-label={tr("选择主模型", "Select source models")}>
                          {inlineQuickModels.map((model) => {
                            const lower = model.id.trim().toLowerCase();
                            const selected = rule.sourceModels.some((m) => sameFailoverModelId(m, model.id));
                            const claimedRule = claimed.get(lower);
                            return (
                              <button
                                key={model.id}
                                type="button"
                                className="rt-failover-model-chip"
                                data-selected={selected || undefined}
                                disabled={saving || Boolean(claimedRule)}
                                title={claimedRule
                                  ? tr("已在规则 {n} 中配置", "Already covered by Rule {n}", { n: claimedRule })
                                  : model.id}
                                onClick={() => toggleSourceModel(rule.id, model.id)}
                              >
                                <span>{model.displayName}</span>
                                {claimedRule && <span className="rt-failover-chip-badge">#{claimedRule}</span>}
                              </button>
                            );
                          })}
                          {rule.sourceModels
                            .filter((id) => !inlineQuickModels.some((m) => sameFailoverModelId(m.id, id)))
                            .map((customId) => (
                              <button
                                key={`custom:${customId}`}
                                type="button"
                                className="rt-failover-model-chip"
                                data-selected="true"
                                disabled={saving}
                                onClick={() => toggleSourceModel(rule.id, customId)}
                              >
                                <span className="pp-mono">{customId}</span>
                                <span aria-hidden="true">×</span>
                              </button>
                            ))}
                          {effectiveMainProvider && !isKeylineRuntime(effectiveMainProvider) && (
                            <button
                              type="button"
                              className="rt-failover-model-chip rt-failover-model-chip-add"
                              disabled={saving}
                              onClick={() => setSourcePickerRuleId(rule.id)}
                            >
                              {tr("+ 自定义…", "+ Custom…")}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="rt-failover-model-chips">
                          {rule.sourceModels.map((modelId) => (
                            <button
                              key={modelId}
                              type="button"
                              className="rt-failover-model-chip"
                              data-selected="true"
                              disabled={saving}
                              title={modelId}
                              onClick={() => toggleSourceModel(rule.id, modelId)}
                            >
                              <span>{mainModelDisplayName(modelId)}</span>
                              <span aria-hidden="true">×</span>
                            </button>
                          ))}
                          {effectiveMainProvider && (
                            <button
                              type="button"
                              className="rt-failover-model-chip rt-failover-model-chip-add"
                              aria-haspopup="dialog"
                              disabled={saving}
                              onClick={() => setSourcePickerRuleId(rule.id)}
                            >
                              {rule.sourceModels.length > 0
                                ? tr("+ 添加 / 编辑主模型…", "+ Add / Edit models…")
                                : mainCatalogLoading
                                  ? tr("加载模型列表…", "Loading models…")
                                  : tr("+ 选择主模型…", "+ Select source models…")}
                            </button>
                          )}
                        </div>
                      )}
                      {ruleError && <span className="rt-path-modal-error" role="alert">{ruleError}</span>}
                    </div>
                  )}
                </div>

                {/* Step 2: Ordered Backup Models (Same Engine or Other Engines) */}
                <div className="rt-failover-section">
                  <span className="rt-slot-row-label">{tr("备用模型（按顺序接力）", "Backup Models (in order)")}</span>
                  <div className="rt-slot-group">
                    {rule.backups.map((row, index) => {
                      const choice = choiceFor(row.engineKey);
                      const isSelf = Boolean(choice?.isSelf || (effectiveEngineKey && row.engineKey === effectiveEngineKey));
                      const label = choiceDisplayName(row.engineKey);
                      const builtin = isKeylineRuntime(choice?.provider);
                      const rowError = validationIssues.rowErrors.get(row.rowId);
                      return (
                        <div key={row.rowId} className="rt-slot-row rt-failover-entry" role="group" aria-label={label} inert={saving}>
                          <span className="rt-slot-row-label">{index + 1}. {label}</span>
                          <div className="rt-failover-order-actions">
                            <button
                              type="button"
                              className="rt-icon-btn"
                              disabled={saving || index === 0}
                              aria-label={tr("上移 {name}", "Move {name} up", { name: label })}
                              onClick={() => moveBackupRow(rule.id, index, -1)}
                            >↑</button>
                            <button
                              type="button"
                              className="rt-icon-btn"
                              disabled={saving || index === rule.backups.length - 1}
                              aria-label={tr("下移 {name}", "Move {name} down", { name: label })}
                              onClick={() => moveBackupRow(rule.id, index, 1)}
                            >↓</button>
                            <button
                              type="button"
                              className="rt-icon-btn"
                              disabled={saving}
                              aria-label={tr("移除 {name}", "Remove {name}", { name: label })}
                              onClick={() => removeBackupRow(rule.id, row.rowId)}
                            >×</button>
                          </div>
                          {choice && (builtin && !choice.provider.available ? (
                            <span className="rt-slot-row-sub">
                              {tr("登录 Keyline 后可选择模型。", "Sign in to Keyline to choose a model.")}
                            </span>
                          ) : (
                            <RuntimeModelSelect
                              provider={choice.provider}
                              value={row.model}
                              allowDefault={!isSelf}
                              excludedModelIds={isSelf && rule.scope === "specific" ? rule.sourceModels : undefined}
                              emptyLabel={isSelf ? tr("请选择具体备用模型", "Select a specific backup model") : undefined}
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
                          {rowError && (
                            <span className="rt-path-modal-error" role="alert">{rowError}</span>
                          )}
                        </div>
                      );
                    })}
                    <div className="rt-slot-row">
                      <SettingsSelect
                        className="rt-failover-select"
                        aria-label={tr("添加备用模型", "Add backup model")}
                        value=""
                        selectedLabel={addBackupLabel}
                        disabled={saving || !allChoices.length}
                        onChange={(event) => addBackupRow(rule.id, event.target.value)}
                      >
                        <option value="" disabled>{addBackupLabel}</option>
                        {allChoices.map((choice) => (
                          <option key={choice.key} value={choice.key}>
                            {choiceDisplayName(choice.key)}
                          </option>
                        ))}
                      </SettingsSelect>
                    </div>
                  </div>
                </div>

                {/* Step 3: Per-Rule Routing Mode & Quota Threshold */}
                <div className="rt-slot-group">
                  <div className="rt-slot-row rt-slot-row-tall">
                    <div className="rt-slot-row-stack">
                      <label className="rt-slot-row-label" htmlFor={`rt-failover-mode-${rule.id}`}>
                        {tr("新任务使用", "Run New Tasks On")}
                      </label>
                      <span className="rt-slot-row-sub">
                        {tr("手动切换后，选择「自动切换」即可恢复按额度和可用状态调度。",
                          "After switching manually, select Automatic to resume routing by quota and availability.")}
                      </span>
                    </div>
                    <SettingsSelect
                      id={`rt-failover-mode-${rule.id}`}
                      className="rt-failover-select"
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
                  <div className="rt-slot-row rt-slot-row-tall">
                    <div className="rt-slot-row-stack">
                      <label className="rt-slot-row-label" htmlFor={`rt-failover-reserve-${rule.id}`}>
                        {tr("自动切换阈值", "Automatic Switching Threshold")}
                      </label>
                      <span className="rt-slot-row-sub">
                        {tr("自动模式下，主模型对应剩余额度不高于此值时优先切换备用。备用都不可用时仍可使用剩余额度；设为 0 关闭。",
                          "In Automatic mode, prefer backups at or below this remaining quota. If all backups are unavailable, remaining quota can still be used. Set to 0 to disable.")}
                      </span>
                    </div>
                    <div className="rt-slot-num-control">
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
                  </div>
                </div>
              </section>
            );
          })}
        </div>

        <button
          type="button"
          className="rt-failover-add-rule-btn"
          disabled={saving}
          onClick={addRule}
        >
          {tr("+ 添加另一组模型备用规则", "+ Add another model backup rule")}
        </button>

        {!quotaReadable && (
          <p className="rt-slot-row-sub">
            {tr("当前引擎未读到额度百分比，仍可手动切换或在限流时自动接力。",
              "Quota percentage is currently unavailable for this engine. Manual switching and failover on rate limits remain available.")}
          </p>
        )}
        {hasCloudBackup && (
          <p className="rt-slot-row-sub">{keylineAiDisclosure()}</p>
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
    </Modal>
  );
}
