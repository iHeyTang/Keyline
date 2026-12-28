import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ReasoningEffortLevel,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry, runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
import { useI18n } from "../shared/i18n";
import { formatCompactModelLabel } from "../shared/runtime-inheritance";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { useRuntimeModelCatalog } from "./RuntimeModelSelect";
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

export function EngineSwitchDivider({
  fromProvider,
  toProvider,
  toModel,
}: {
  fromProvider?: RuntimeProviderRecord;
  toProvider?: RuntimeProviderRecord;
  toModel?: string;
}) {
  const { tr } = useI18n();
  if (!toProvider) return null;
  const fromName = compactEngineLabel(fromProvider);
  const toName = compactEngineLabel(toProvider);
  const modelText = toModel ? formatCompactModelLabel(toModel) : "";
  const targetLabel = modelText && !modelText.toLowerCase().includes(toName.toLowerCase())
    ? `${toName} · ${modelText}`
    : (modelText || toName);
  return (
    <div className="pp-engine-switch-divider" role="separator">
      <span className="pp-engine-switch-divider-pill">
        <RuntimeEngineIcon provider={toProvider} size={11} />
        <span>
          {fromName
            ? tr("已从 {from} 切换至 {to}", "Switched from {from} to {to}", { from: fromName, to: targetLabel })
            : tr("已切换至 {to}", "Switched to {to}", { to: targetLabel })}
        </span>
      </span>
    </div>
  );
}
