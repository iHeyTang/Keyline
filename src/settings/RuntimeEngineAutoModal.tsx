import { useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AutoRoutingTier,
  ReasoningEffortLevel,
  RuntimeAutoTierTarget,
  RuntimeEngineAutoPolicy,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import {
  AUTO_ROUTING_TIERS,
  buildDefaultEngineTierPlan,
  providerSupportsReasoningEffort,
} from "../../packages/agent/auto-router.ts";
import { RuntimeModelSelect, useRuntimeModelCatalog } from "../panels/RuntimeModelSelect";
import { useI18n } from "../shared/i18n";
import { SettingsSelect } from "./controls";
import { errorMessage } from "./Preferences";

interface TierDraft {
  model: string;
  reasoningEffort: ReasoningEffortLevel | "";
}

export function RuntimeEngineAutoModal({
  engineName,
  mainProvider,
  policy,
  onClose,
  onSave,
}: {
  engineName: string;
  mainProvider: RuntimeProviderRecord;
  policy?: RuntimeEngineAutoPolicy;
  onClose: () => void;
  onSave: (nextPolicy: RuntimeEngineAutoPolicy) => Promise<void>;
}) {
  const { tr } = useI18n();
  const supportsEffort = providerSupportsReasoningEffort(mainProvider);
  const { catalog } = useRuntimeModelCatalog(mainProvider);

  const defaultPlan = useMemo(
    () => buildDefaultEngineTierPlan({ provider: mainProvider, catalog }),
    [mainProvider, catalog],
  );

  const [tiers, setTiers] = useState<Record<AutoRoutingTier, TierDraft>>(() => ({
    fast: {
      model: policy?.tiers?.fast?.model ?? "",
      reasoningEffort: policy?.tiers?.fast?.reasoningEffort ?? "",
    },
    standard: {
      model: policy?.tiers?.standard?.model ?? "",
      reasoningEffort: policy?.tiers?.standard?.reasoningEffort ?? "",
    },
    deep: {
      model: policy?.tiers?.deep?.model ?? "",
      reasoningEffort: policy?.tiers?.deep?.reasoningEffort ?? "",
    },
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const tierMeta: Record<AutoRoutingTier, { title: string; desc: string }> = {
    fast: {
      title: tr("轻量 / 速答", "Fast / Quick"),
      desc: tr("简短问答、翻译、润色与轻量整理", "Short Q&A, translation, polishing, and quick lookups"),
    },
    standard: {
      title: tr("常规 / 执行", "Standard / Everyday"),
      desc: tr("日常开发、文档处理、网页操作与普通排障", "Everyday coding, documents, browsing, and routine debugging"),
    },
    deep: {
      title: tr("深度 / 攻坚", "Deep / Complex"),
      desc: tr("复杂架构、跨模块重构、疑难根因排查与深度调研", "Architecture, multi-file refactoring, root-cause debugging, and deep research"),
    },
  };

  const effortOptions: Array<{ value: string; label: string }> = [
    { value: "", label: tr("沿用预设", "Preset default") },
    { value: "low", label: tr("简洁 (low)", "Low") },
    { value: "medium", label: tr("标准 (medium)", "Medium") },
    { value: "high", label: tr("深入 (high)", "High") },
    { value: "xhigh", label: tr("极深 (max)", "Max") },
  ];

  const handleResetDefaults = () => {
    setTiers({
      fast: { model: "", reasoningEffort: "" },
      standard: { model: "", reasoningEffort: "" },
      deep: { model: "", reasoningEffort: "" },
    });
    setError("");
  };

  const handleSubmit = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const nextTiers: Partial<Record<AutoRoutingTier, RuntimeAutoTierTarget>> = {};
      for (const tier of AUTO_ROUTING_TIERS) {
        const model = tiers[tier].model.trim();
        const effort = tiers[tier].reasoningEffort;
        if (model || effort) {
          nextTiers[tier] = {
            ...(model ? { model } : {}),
            ...(effort ? { reasoningEffort: effort } : {}),
          };
        }
      }
      await onSave({
        ...(Object.keys(nextTiers).length > 0 ? { tiers: nextTiers } : {}),
        ...(policy?.bias ? { bias: policy.bias } : {}),
      });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      className="rt-sheet-modal rt-auto-modal"
      title={tr("{name} · 自动选型配置", "{name} · Auto Routing", { name: engineName })}
      onCancel={onClose}
      actions={(
        <div className="rt-auto-modal-actions">
          <Button variant="text" disabled={saving} onClick={handleResetDefaults}>
            {tr("恢复默认预设", "Reset to Defaults")}
          </Button>
          <div className="rt-auto-modal-actions-right">
            <Button variant="text" disabled={saving} onClick={onClose}>
              {tr("取消", "Cancel")}
            </Button>
            <Button variant="filled" className="rt-sheet-primary-btn" disabled={saving} onClick={() => { void handleSubmit(); }}>
              {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="rt-auto-modal-body">
        <p className="rt-auto-modal-intro">
          {tr(
            "当伙伴将模型设为「自动」时，Keyline 会按任务难易起手定档并在同任务内保持粘性（只升不降，保护缓存与会话续接）。留空项自动沿用官方预设；命中后如遇限流将继续衔接「备用模型」。",
            "When a partner uses Auto model mode, Keyline classifies each task up front with upward-only session stickiness to preserve cache & resume. Leave any tier blank to follow the built-in preset; rate limits still hand off to configured Backup Models.",
          )}
        </p>

        {AUTO_ROUTING_TIERS.map((tier) => {
          const defTarget = defaultPlan.tiers[tier];
          const defSummary = [
            defTarget.model || tr("引擎默认模型", "Engine default"),
            supportsEffort && defTarget.reasoningEffort ? `effort: ${defTarget.reasoningEffort}` : "",
          ].filter(Boolean).join(" · ");
          return (
            <div key={tier} className="rt-auto-tier-card">
              <div className="rt-auto-tier-head">
                <span className="rt-auto-tier-title">{tierMeta[tier].title}</span>
                <span className="rt-auto-tier-default">
                  {tr("默认：{summary}", "Default: {summary}", { summary: defSummary })}
                </span>
              </div>
              <div className="rt-auto-tier-desc">{tierMeta[tier].desc}</div>
              <div className="rt-auto-tier-controls" data-has-effort={supportsEffort || undefined}>
                <RuntimeModelSelect
                  provider={mainProvider}
                  value={tiers[tier].model}
                  onChange={(nextModel) => {
                    setTiers((prev) => ({
                      ...prev,
                      [tier]: { ...prev[tier], model: nextModel },
                    }));
                  }}
                />
                {supportsEffort && (
                  <SettingsSelect
                    aria-label={tr("{tier} 思考深度", "{tier} reasoning effort", { tier: tierMeta[tier].title })}
                    selectedLabel={effortOptions.find((opt) => opt.value === tiers[tier].reasoningEffort)?.label ?? effortOptions[0]!.label}
                    value={tiers[tier].reasoningEffort}
                    onChange={(event) => {
                      const nextVal = event.target.value as ReasoningEffortLevel | "";
                      setTiers((prev) => ({
                        ...prev,
                        [tier]: { ...prev[tier], reasoningEffort: nextVal },
                      }));
                    }}
                  >
                    {effortOptions.map((opt) => (
                      <option key={opt.value || "default"} value={opt.value}>{opt.label}</option>
                    ))}
                  </SettingsSelect>
                )}
              </div>
            </div>
          );
        })}

        {error && (
          <div className="rt-auto-modal-error" role="alert">{error}</div>
        )}
      </div>
    </Modal>
  );
}
