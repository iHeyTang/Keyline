import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, CapsuleSelect, Modal, TextField } from "../../packages/ui/index.js";
import type {
  AgentMofliConfig,
  AgentProfile,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { PartnerAvatar } from "./PartnerAvatar";
import {
  describePartnerAppearance,
  randomizePartnerMofli,
  resolvePartnerMofliConfig,
} from "./mofli-partner";
import {
  isExternalRuntimeProvider,
  sortRuntimeProvidersByReadiness,
} from "./runtime-provider-picker";
import type { PartnerSavePayload } from "./PartnerSettingsView";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorMessageText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "生成失败，请重试或切换到手动配置。";
}

function runtimeShortLabel(provider?: RuntimeProviderRecord): string {
  if (!provider || !isExternalRuntimeProvider(provider)) return "未绑定引擎";
  const base = provider.name.replace(/\s*CLI$/i, "").trim();
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  return ver ? `${base} ${ver}` : base;
}

const EXAMPLE_BRIEFS: readonly string[] = [
  "审查 ~/Projects 里的代码变更并按 P0/P1 分级输出只读报告",
  "每天追踪 AI 行业动态与竞品更新，提炼简报",
  "帮我润色公众号文章、周报与对外沟通文案",
  "分析 CSV 与业务报表数据，自动生成趋势图表",
];

export function QuickCreatePartnerModal({
  open,
  providers,
  isFirstPartner,
  onClose,
  onOpenDetailedConfig,
  onSaveAgent,
  onCreated,
}: {
  open: boolean;
  providers: RuntimeProviderRecord[];
  isFirstPartner: boolean;
  onClose: () => void;
  onOpenDetailedConfig: (draft?: PartnerArchitectDraft, providerId?: string) => void;
  onSaveAgent: (payload: PartnerSavePayload) => Promise<AgentProfile | undefined>;
  onCreated: (saved: AgentProfile) => void;
}) {
  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const defaultProviderId = useMemo(
    () => externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? "",
    [externalProviders],
  );

  const [brief, setBrief] = useState("");
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<PartnerArchitectDraft | null>(null);
  const [customName, setCustomName] = useState("");
  const [customMofli, setCustomMofli] = useState<AgentMofliConfig | null>(null);
  const [providerId, setProviderId] = useState(defaultProviderId);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ime = useImeCompositionGuard();

  useEffect(() => {
    if (!open) return;
    setBrief("");
    setGenerating(false);
    setSaving(false);
    setError(null);
    setGenerated(null);
    setCustomName("");
    setCustomMofli(null);
    setProviderId(defaultProviderId);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [open, defaultProviderId]);

  const selectedProvider = useMemo(
    () => externalProviders.find((p) => p.id === providerId) ?? externalProviders[0],
    [externalProviders, providerId],
  );

  const previewIdentity = useMemo(() => ({
    name: customName.trim() || generated?.name || "新伙伴",
    roleTitle: generated?.roleTitle,
    description: generated?.description,
    isSecretary: isFirstPartner,
  }), [customName, generated, isFirstPartner]);

  const previewMofli = useMemo(
    () => resolvePartnerMofliConfig(previewIdentity, customMofli ?? generated?.avatarMofli),
    [customMofli, generated?.avatarMofli, previewIdentity],
  );
  const previewAppearanceSummary = useMemo(
    () => describePartnerAppearance(previewMofli),
    [previewMofli],
  );

  const handleGenerate = async (overrideBrief?: string) => {
    const text = (overrideBrief ?? brief).trim();
    if (!text || generating) return;
    if (overrideBrief !== undefined) setBrief(overrideBrief);
    setGenerating(true);
    setError(null);
    try {
      const draft = await workspaceRpc<PartnerArchitectDraft>("partner_architect_draft", { brief: text });
      setGenerated(draft);
      setCustomName(draft.name);
      setCustomMofli(draft.avatarMofli ?? null);
      if (!providerId && defaultProviderId) setProviderId(defaultProviderId);
    } catch (failure) {
      setError(errorMessageText(failure));
    } finally {
      setGenerating(false);
    }
  };

  const handleConfirmCreate = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!generated || saving) return;
    const finalName = customName.trim() || generated.name;
    const effectiveProviderId = providerId || defaultProviderId;
    if (!finalName || !effectiveProviderId) {
      setError("请先在系统设置中配置至少一个可用的执行引擎，或点击左下角进入详细配置。");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await onSaveAgent({
        draft: {
          name: finalName,
          roleTitle: generated.roleTitle,
          description: generated.description,
          avatarMofli: previewMofli as unknown as AgentMofliConfig,
          runtimeProviderId: effectiveProviderId,
          defaultCwd: generated.defaultCwd.trim() || undefined,
          workspacePolicy: generated.workspacePolicy,
          memoryMode: "read_global_write_private",
          systemPrompt: generated.systemPrompt,
          skillIds: generated.skillIds,
          extensionIds: ["*"],
          mcpPolicy: {
            team: true,
            extensions: true,
            partnerAdmin: isFirstPartner,
            serverIds: [],
          },
          contextRules: {
            enabled: true,
            resources: generated.ruleResources.length > 0 ? generated.ruleResources : ["text", "file"],
            ...(generated.ruleKeywords.length > 0 ? { keywords: generated.ruleKeywords } : {}),
            ...(generated.ruleActionLabel.trim() ? { actionLabel: generated.ruleActionLabel.trim() } : {}),
          },
        },
      });
      if (saved) {
        onCreated(saved);
        onClose();
      }
    } catch (failure) {
      setError(errorMessageText(failure));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenDetailed = () => {
    const editedDraft = generated
      ? {
          ...generated,
          name: customName.trim() || generated.name,
          avatarMofli: previewMofli as unknown as AgentMofliConfig,
        }
      : undefined;
    onClose();
    onOpenDetailedConfig(editedDraft, providerId || defaultProviderId);
  };

  return (
    <Modal
      open={open}
      title={generated ? "确认新伙伴配置" : "新建伙伴"}
      onCancel={onClose}
      className="pp-quick-partner-modal"
      actions={(
        <div className="pp-quick-partner-actions">
          <button
            type="button"
            className="pp-quick-partner-manual-link"
            disabled={generating || saving}
            onClick={handleOpenDetailed}
          >
            {generated ? "进入详细配置 →" : "手动详细配置 →"}
          </button>
          <div className="pp-quick-partner-actions-right">
            {generated ? (
              <>
                <Button
                  variant="text"
                  disabled={saving}
                  onClick={() => {
                    setGenerated(null);
                    setError(null);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                >
                  重新描述
                </Button>
                <Button
                  variant="filled"
                  disabled={saving || !customName.trim() || !selectedProvider}
                  onClick={() => { void handleConfirmCreate(); }}
                >
                  {saving ? "创建中…" : "确认创建"}
                </Button>
              </>
            ) : (
              <>
                <Button variant="text" disabled={generating} onClick={onClose}>
                  取消
                </Button>
                <Button
                  variant="filled"
                  disabled={generating || !brief.trim()}
                  onClick={() => { void handleGenerate(); }}
                >
                  {generating ? "智能装配中…" : "一键生成"}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    >
      {!generated ? (
        <div className="pp-quick-partner-body">
          <p className="pp-quick-partner-lead">
            用一句话描述这位伙伴要帮你做什么，自动装配人设、专属提示词、匹配技能与工作目录。
          </p>
          <textarea
            ref={textareaRef}
            className="keyline-input pp-quick-partner-textarea"
            rows={3}
            value={brief}
            disabled={generating}
            placeholder="例如：帮我审查 ~/Projects/app 代码，按 P0/P1 分级输出只读报告"
            onChange={(e) => {
              setBrief(e.target.value);
              if (error) setError(null);
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={(e) => {
              if (ime.shouldIgnoreKeyDown(e)) return;
              if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                void handleGenerate();
              }
            }}
          />
          <div className="pp-quick-partner-examples" role="group" aria-label="示例灵感">
            {EXAMPLE_BRIEFS.map((example) => (
              <button
                key={example}
                type="button"
                className="pp-architect-chip"
                disabled={generating}
                onClick={() => {
                  setBrief(example);
                  setError(null);
                  requestAnimationFrame(() => textareaRef.current?.focus());
                }}
              >
                {example}
              </button>
            ))}
          </div>
          {error && <p className="pp-field-error" role="alert">{error}</p>}
        </div>
      ) : (
        <form className="pp-quick-partner-preview" onSubmit={(e) => { void handleConfirmCreate(e); }}>
          <div className="pp-quick-partner-card">
            <div className="pp-quick-partner-card-head">
              <PartnerAvatar
                agent={previewIdentity}
                mofliConfig={previewMofli}
                size="md"
              />
              <div className="pp-quick-partner-card-meta">
                <TextField
                  value={customName}
                  aria-label="伙伴名称"
                  placeholder="伙伴名称"
                  onChange={(e) => setCustomName(e.target.value)}
                />
                {generated.roleTitle && (
                  <span className="pp-quick-partner-role">{generated.roleTitle}</span>
                )}
              </div>
              <Button
                type="button"
                variant="text"
                size="small"
                disabled={saving}
                onClick={() => setCustomMofli(randomizePartnerMofli(previewMofli) as unknown as AgentMofliConfig)}
              >
                换个造型
              </Button>
            </div>
            <p className="pp-quick-partner-desc">{generated.description}</p>
            <div className="pp-quick-partner-tags">
              {previewAppearanceSummary && (
                <span className="pp-quick-partner-tag is-appearance">
                  <span
                    className="pp-quick-partner-swatch"
                    style={{ background: previewAppearanceSummary.colorHex }}
                    aria-hidden="true"
                  />
                  形象 · {previewAppearanceSummary.summary}
                </span>
              )}
              {generated.matchedSkillNames.map((skillName) => (
                <span key={skillName} className="pp-quick-partner-tag">技能 · {skillName}</span>
              ))}
              {generated.defaultCwd && (
                <span className="pp-quick-partner-tag is-mono">目录 · {generated.defaultCwd}</span>
              )}
            </div>
          </div>

          <div className="pp-quick-partner-engine-row">
            <label htmlFor="quick-partner-engine" className="pp-quick-partner-engine-label">
              执行引擎
            </label>
            <CapsuleSelect
              id="quick-partner-engine"
              variant="compact"
              selectedLabel={runtimeShortLabel(selectedProvider)}
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
            >
              {externalProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {runtimeShortLabel(p)}{p.available ? "" : "（未就绪）"}
                </option>
              ))}
            </CapsuleSelect>
          </div>

          <p className="pp-quick-partner-summary">{generated.summaryNote}</p>
          {error && <p className="pp-field-error" role="alert">{error}</p>}
        </form>
      )}
    </Modal>
  );
}
