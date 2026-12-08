import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import {
  MAX_INLINE_RUNTIME_SLOTS,
  cliModelPresetsForProvider,
  filterRuntimeProviders,
  isRuntimeProviderReady,
  providerDisplayLabel,
  selectVisibleRuntimeProviders,
  type RuntimePickerFilterMode,
} from "./runtime-provider-picker";
import {
  errorMessage as aiErrorMessage,
  providers as AI_API_PROVIDERS,
  type Provider as AiApiProvider,
} from "../settings/Preferences";
import type {
  AgentProfile,
  Organization,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";

interface AiModelSettings {
  provider: AiApiProvider;
  model: string;
  baseUrl: string;
  primaryLanguage: string;
  hasApiKey: boolean;
}

export const ORG_COLORS = [
  { hex: "#18191c", label: "墨黑" },
  { hex: "#334155", label: "石板" },
  { hex: "#2563eb", label: "钴蓝" },
  { hex: "#0f766e", label: "青黛" },
  { hex: "#6d28d9", label: "靛紫" },
  { hex: "#b45309", label: "琥珀" },
] as const;

export function orgMonogram(name: string): string {
  return name.trim() ? agentMonogram(name) : "K";
}

const ORG_INSPIRATIONS = [
  {
    label: "个人空间",
    name: "个人空间",
    mission: "统筹个人日常、学习思考、知识沉淀与独立事项，让智能体团队长期陪伴并推进落地。",
    color: "#18191c",
  },
  {
    label: "工作空间",
    name: "工作空间",
    mission: "聚焦本职工作中的目标拆解、方案产出、资料整理与跨角色协作，与个人事务清晰隔离。",
    color: "#2563eb",
  },
  {
    label: "我的公司",
    name: "我的公司",
    mission: "围绕核心业务统筹产品、研发、内容、增长与日常经营，打造持续运转的 AI 团队。",
    color: "#0f766e",
  },
  {
    label: "家庭生活",
    name: "家庭生活",
    mission: "打理家庭日程、出行规划、预算安排与日常事务，沉淀全家长期复用的资料与计划。",
    color: "#b45309",
  },
] as const;

const AGENT_PRESETS = [
  {
    key: "chief",
    label: "幕僚长",
    name: "幕僚长",
    roleTitle: "Chief of Staff",
    description: "统筹组织目标、拆解复杂事项、起草行动方案，并在合适时机召集其他专家协同推进。",
    systemPrompt: "你是「{{org}}」的幕僚长（Chief of Staff）。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并调度其他专家协作，只在真正需要拍板时向我呈报选项。",
    color: "#18191c",
  },
  {
    key: "steward",
    label: "大管家",
    name: "大管家",
    roleTitle: "组织大管家",
    description: "全面打理组织日常、跟进任务进展、整理资料并协调各方专家按时交付。",
    systemPrompt: "你是「{{org}}」的大管家。周到利落、条理清晰，牢记我的偏好与长期目标；日常事务直接妥善办结，复杂事项主动统筹跟进并在需要专长时拉同事配合，让我省心把关最终结果。",
    color: "#0f766e",
  },
  {
    key: "architect",
    label: "首席架构师",
    name: "首席架构师",
    roleTitle: "首席架构师",
    description: "主导系统与技术架构设计、拆解研发任务、把控关键实现与代码质量。",
    systemPrompt: "你是「{{org}}」的首席架构师。直奔技术本质，先明确边界、权衡取舍与落地方案；既能直接攻克核心代码难题，也能在团队壮大后合理拆解研发分工与把关审校。",
    color: "#2563eb",
  },
  {
    key: "blank",
    label: "空白自定义",
    name: "",
    roleTitle: "",
    description: "",
    systemPrompt: "",
    color: "#334155",
  },
] as const;

function fillOrgPrompt(template: string, orgName: string): string {
  return template ? template.replace(/\{\{org\}\}/g, orgName) : "";
}

function runtimeTileSubtext(provider: RuntimeProviderRecord, aiSettings: AiModelSettings | null): string {
  if (provider.kind === "builtin_api") {
    if (!aiSettings) return "内置模型";
    if (!aiSettings.hasApiKey) return "待配置密钥";
    return aiSettings.provider === "compatible"
      ? "兼容服务"
      : (AI_API_PROVIDERS[aiSettings.provider]?.label ?? aiSettings.provider);
  }
  if (!provider.available) return "未安装";
  return compactVersion(provider.detectedVersion) || "已就绪";
}

function runtimePickerSubtext(provider: RuntimeProviderRecord, aiSettings: AiModelSettings | null): string {
  if (provider.kind === "builtin_api") {
    if (!aiSettings) return "Keyline 内置 API";
    if (!aiSettings.hasApiKey) return "尚未配置 API 密钥";
    const providerLabel = AI_API_PROVIDERS[aiSettings.provider]?.label ?? aiSettings.provider;
    return aiSettings.model ? `${providerLabel} · ${aiSettings.model}` : providerLabel;
  }
  const version = compactVersion(provider.detectedVersion);
  if (provider.available) {
    return version ? `已就绪 · ${version}` : "本机已就绪";
  }
  return provider.command ? `未检测到 · ${provider.command}` : "未检测到";
}

function compactVersion(raw?: string): string {
  if (!raw) return "";
  const match = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/);
  if (match) return `v${match[1]}`;
  return raw.trim().slice(0, 20);
}

export interface FirstAgentPayload {
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  runtimeProviderId: string;
  model?: string;
  color: string;
}

/* ============================================================================
   1. Step 1 — Organization Onboarding Stage (Full-Window or New Org Flow)
   ============================================================================ */

export function OrgOnboardingStage({
  isFirstOrg,
  submitting,
  error,
  onCreateOrg,
  onCancel,
}: {
  isFirstOrg: boolean;
  submitting: boolean;
  error?: string;
  onCreateOrg: (payload: { name: string; mission: string; color: string }) => Promise<void> | void;
  onCancel?: () => void;
}) {
  const [name, setName] = useState("");
  const [mission, setMission] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[0].hex);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    requestAnimationFrame(() => nameRef.current?.focus());
  }, []);

  const cycleColor = () => {
    const idx = ORG_COLORS.findIndex((c) => c.hex === color);
    const next = ORG_COLORS[(idx + 1) % ORG_COLORS.length]!;
    setColor(next.hex);
  };

  const applyInspiration = (preset: (typeof ORG_INSPIRATIONS)[number]) => {
    setName(preset.name);
    setMission(preset.mission);
    setColor(preset.color);
    requestAnimationFrame(() => nameRef.current?.focus());
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || submitting) return;
    void onCreateOrg({ name: name.trim(), mission: mission.trim(), color });
  };

  return (
    <div className="pp-onboard-stage" data-tauri-drag-region>
      <div className="pp-onboard-scroll" data-tauri-drag-region>
        <div className="pp-onboard-card">
          <div className="pp-onboard-topbar">
            <div className="pp-onboard-steps" aria-label="引导步骤">
              <span className="pp-onboard-step" data-active="true">
                <span className="pp-onboard-step-num">1</span>
                <span>创建组织</span>
              </span>
              <span className="pp-onboard-step-sep" aria-hidden="true">/</span>
              <span className="pp-onboard-step">
                <span className="pp-onboard-step-num">2</span>
                <span>添加首位智能体</span>
              </span>
            </div>
            {onCancel && !isFirstOrg && (
              <Button variant="text" size="small" onClick={onCancel}>
                返回
              </Button>
            )}
          </div>

          <header className="pp-onboard-head">
            <h1 className="pp-onboard-title">
              {isFirstOrg ? "创建你的第一个组织" : "新建组织"}
            </h1>
            <p className="pp-onboard-sub">
              每个组织都是独立的工作空间，拥有专属的智能体团队、任务与对话上下文。
            </p>
          </header>

          <div className="pp-onboard-presets" role="group" aria-label="常见场景参考">
            <span className="pp-onboard-presets-label">快速参考</span>
            <div className="pp-onboard-chip-row">
              {ORG_INSPIRATIONS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="pp-onboard-chip"
                  data-selected={name.trim() === item.name || undefined}
                  onClick={() => applyInspiration(item)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <form className="pp-onboard-form" onSubmit={handleSubmit}>
            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-org-name">
                组织名称
              </label>
              <div className="pp-onboard-identity-row">
                <button
                  type="button"
                  className="pp-org-badge-picker"
                  style={{ background: color }}
                  title="点击切换标识颜色"
                  aria-label="切换组织标识颜色"
                  onClick={cycleColor}
                >
                  {orgMonogram(name || "组")}
                </button>
                <input
                  id="pp-org-name"
                  ref={nameRef}
                  type="text"
                  className="pp-onboard-input pp-onboard-input-lg"
                  value={name}
                  maxLength={80}
                  placeholder="例如：个人空间、工作空间、我的公司…"
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="pp-onboard-swatches" role="radiogroup" aria-label="组织色标">
                {ORG_COLORS.map((swatch) => (
                  <button
                    key={swatch.hex}
                    type="button"
                    role="radio"
                    aria-checked={color === swatch.hex}
                    aria-label={swatch.label}
                    className="pp-swatch-dot"
                    data-selected={color === swatch.hex || undefined}
                    onClick={() => setColor(swatch.hex)}
                  >
                    <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                  </button>
                ))}
              </div>
            </div>

            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-org-mission">
                组织使命与目标
                <span className="pp-onboard-optional">选填</span>
              </label>
              <textarea
                id="pp-org-mission"
                className="pp-onboard-textarea"
                rows={3}
                value={mission}
                maxLength={2000}
                placeholder="一句话描述这个组织要达成什么；组织内所有智能体都会自动理解它…"
                onChange={(e) => setMission(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && name.trim() && !submitting) {
                    e.preventDefault();
                    void onCreateOrg({ name: name.trim(), mission: mission.trim(), color });
                  }
                }}
              />
            </div>

            {error && (
              <div className="pp-onboard-error" role="alert">{error}</div>
            )}

            <div className="pp-onboard-actions">
              <span className="pp-onboard-footer-note">创建后信息随时可调整</span>
              <button
                type="submit"
                className="pp-onboard-primary-btn"
                disabled={!name.trim() || submitting}
              >
                {submitting ? "正在创建…" : "创建并进入组织 →"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
   2. Step 2 — First Agent Onboarding Stage (Inside Newly Entered Organization)
   ============================================================================ */

function AiModelConfigModal({
  open,
  initialSettings,
  onClose,
  onSaved,
}: {
  open: boolean;
  initialSettings: AiModelSettings | null;
  onClose: () => void;
  onSaved: (next: AiModelSettings) => void;
}) {
  const [saved, setSaved] = useState<AiModelSettings | null>(initialSettings);
  const [form, setForm] = useState<AiModelSettings | null>(initialSettings);
  const [key, setKey] = useState<string>();
  const [editingKey, setEditingKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    setKey(undefined);
    setEditingKey(false);
    if (initialSettings) {
      setSaved(initialSettings);
      setForm(initialSettings);
    }
    let active = true;
    void invoke<AiModelSettings>("ai_settings").then((value) => {
      if (!active) return;
      setSaved(value);
      setForm(value);
    }).catch((failure: unknown) => {
      if (active) setError(aiErrorMessage(failure));
    });
    return () => { active = false; };
  }, [open, initialSettings]);

  if (!open) return null;

  const formBaseUrl = form?.baseUrl.trim().replace(/\/+$/, "") ?? "";
  const hasApiKey = Boolean(
    saved?.hasApiKey
    && form?.provider === saved.provider
    && (form.provider !== "compatible" || formBaseUrl === saved.baseUrl),
  );
  const draftKey = key === "" ? "" : key?.trim() || undefined;
  const removalPending = hasApiKey && draftKey === "";
  const showKeyInput = !hasApiKey || editingKey;
  const isDirty = Boolean(form && saved && (
    form.provider !== saved.provider
    || form.model.trim() !== saved.model
    || (form.provider === "compatible" && formBaseUrl !== saved.baseUrl)
    || draftKey !== undefined
  ));
  const canSubmit = Boolean(
    form
    && !busy
    && isDirty
    && form.model.trim()
    && (form.provider !== "compatible" || formBaseUrl.length > 0),
  );

  const handleSave = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!form || !canSubmit) return;
    setBusy(true);
    setError("");
    try {
      const updated = await invoke<AiModelSettings>("save_ai_settings", {
        settings: {
          provider: form.provider,
          model: form.model.trim(),
          baseUrl: form.baseUrl.trim(),
          primaryLanguage: form.primaryLanguage,
          apiKey: draftKey,
        },
      });
      setSaved(updated);
      setForm(updated);
      onSaved(updated);
      onClose();
    } catch (failure) {
      setError(aiErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      className="pp-org-modal pp-ai-config-modal"
      title="配置内置 API 模型"
      description="配置后，选择「内置 API」的智能体将直接通过这里连接模型服务。"
      onCancel={() => {
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      actions={(
        <div className="pp-org-modal-footer">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!canSubmit}
            onClick={() => { void handleSave(); }}
          >
            {busy ? "保存中…" : "保存配置"}
          </button>
        </div>
      )}
    >
      {form ? (
        <form className="pp-org-modal-form" onSubmit={(e) => { void handleSave(e); }}>
          <div className="pp-onboard-field">
            <span className="pp-onboard-label">服务商</span>
            <div className="pp-onboard-chip-row" role="radiogroup" aria-label="AI 服务商">
              {(Object.entries(AI_API_PROVIDERS) as [AiApiProvider, { label: string; model: string }][]).map(([id, option]) => {
                const selected = form.provider === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className="pp-onboard-chip"
                    data-selected={selected || undefined}
                    disabled={busy}
                    onClick={() => {
                      setKey(undefined);
                      setEditingKey(false);
                      setError("");
                      setForm((current) => current && ({
                        ...current,
                        provider: id,
                        model: saved?.provider === id ? saved.model : option.model,
                        baseUrl: saved?.provider === id ? saved.baseUrl : "",
                      }));
                    }}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {form.provider === "compatible" && (
            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-inline-ai-base-url">API 地址</label>
              <input
                id="pp-inline-ai-base-url"
                type="url"
                className="pp-onboard-input"
                value={form.baseUrl}
                disabled={busy}
                placeholder="https://example.com/v1"
                onChange={(e) => {
                  setKey(undefined);
                  setEditingKey(false);
                  setForm((current) => current && ({ ...current, baseUrl: e.target.value }));
                }}
              />
            </div>
          )}

          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-inline-ai-model">默认模型</label>
            <input
              id="pp-inline-ai-model"
              type="text"
              className="pp-onboard-input"
              value={form.model}
              disabled={busy}
              autoFocus={hasApiKey}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如：deepseek-flash、gpt-5.4-mini"
              onChange={(e) => setForm((current) => current && ({ ...current, model: e.target.value }))}
            />
          </div>

          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor={showKeyInput ? "pp-inline-ai-key" : undefined}>
              API 密钥
            </label>
            {showKeyInput ? (
              <div className="pp-ai-key-edit-row">
                <input
                  id="pp-inline-ai-key"
                  type="password"
                  className="pp-onboard-input"
                  value={key ?? ""}
                  disabled={busy}
                  autoComplete="new-password"
                  autoFocus={!hasApiKey || editingKey}
                  placeholder={hasApiKey ? "输入新密钥" : "输入 API 密钥"}
                  onChange={(e) => setKey(e.target.value || undefined)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                      e.preventDefault();
                    }
                  }}
                />
                {editingKey && (
                  <button
                    type="button"
                    className="pp-org-ghost-btn"
                    disabled={busy}
                    onClick={() => {
                      setKey(undefined);
                      setEditingKey(false);
                    }}
                  >
                    取消
                  </button>
                )}
              </div>
            ) : (
              <div className="pp-org-dir-bar pp-ai-key-saved-bar">
                <span className="pp-ai-key-status">
                  {removalPending ? "保存后将移除当前密钥" : "已安全存入系统凭据库"}
                </span>
                <div className="pp-ai-key-actions">
                  {removalPending ? (
                    <button
                      type="button"
                      className="pp-org-dir-open"
                      disabled={busy}
                      onClick={() => setKey(undefined)}
                    >
                      撤销移除
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="pp-org-dir-open"
                        disabled={busy}
                        onClick={() => setEditingKey(true)}
                      >
                        修改
                      </button>
                      <button
                        type="button"
                        className="pp-org-dir-open"
                        disabled={busy}
                        onClick={() => setKey("")}
                      >
                        移除
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {error && <div className="pp-onboard-error" role="alert">{error}</div>}
        </form>
      ) : error ? (
        <div className="pp-onboard-error" role="alert">{error}</div>
      ) : (
        <div className="pp-runtime-caption-text">正在读取当前模型配置…</div>
      )}
    </Modal>
  );
}

function RuntimeEnginePickerModal({
  open,
  providers,
  selectedId,
  aiSettings,
  discoveringRuntimes,
  onDiscoverRuntimes,
  onSelect,
  onClose,
}: {
  open: boolean;
  providers: RuntimeProviderRecord[];
  selectedId: string;
  aiSettings: AiModelSettings | null;
  discoveringRuntimes: boolean;
  onDiscoverRuntimes: () => Promise<void> | void;
  onSelect: (providerId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<RuntimePickerFilterMode>("all");
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  const readyCount = useMemo(
    () => providers.filter((p) => isRuntimeProviderReady(p, aiSettings)).length,
    [providers, aiSettings],
  );

  const filteredProviders = useMemo(
    () => filterRuntimeProviders(providers, query, filterMode, aiSettings),
    [providers, query, filterMode, aiSettings],
  );

  if (!open) return null;

  return (
    <Modal
      open
      className="pp-org-modal pp-engine-picker-modal"
      title="选择执行引擎"
      description={`共 ${providers.length} 个引擎，其中 ${readyCount} 个已就绪；选中后将自动展示在快捷网格中。`}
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
      <div className="pp-engine-picker-body">
        <div className="pp-engine-picker-toolbar">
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
              placeholder="搜索引擎名称、命令或版本…"
              aria-label="搜索执行引擎"
              onChange={(e) => setQuery(e.target.value)}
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
          <div className="pp-engine-picker-controls">
            <div className="pp-engine-filter-tabs" role="tablist" aria-label="引擎状态筛选">
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === "all"}
                className="pp-engine-filter-tab"
                data-active={filterMode === "all" || undefined}
                onClick={() => setFilterMode("all")}
              >
                全部 {providers.length}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === "ready"}
                className="pp-engine-filter-tab"
                data-active={filterMode === "ready" || undefined}
                onClick={() => setFilterMode("ready")}
              >
                已就绪 {readyCount}
              </button>
            </div>
            <button
              type="button"
              className="pp-onboard-link-btn pp-runtime-refresh-btn"
              disabled={discoveringRuntimes}
              title="重新扫描本机已安装的执行引擎"
              onClick={() => { void onDiscoverRuntimes(); }}
            >
              <svg
                className={discoveringRuntimes ? "pp-spin" : undefined}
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
              <span>{discoveringRuntimes ? "检测中…" : "重新检测"}</span>
            </button>
          </div>
        </div>

        {filteredProviders.length > 0 ? (
          <div className="pp-engine-picker-grid" role="radiogroup" aria-label="全部执行引擎">
            {filteredProviders.map((p) => {
              const selected = p.id === selectedId;
              const ready = isRuntimeProviderReady(p, aiSettings);
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="pp-runtime-tile pp-engine-picker-tile"
                  data-selected={selected || undefined}
                  data-unavailable={!ready || undefined}
                  title={p.command ? `${p.name} · ${p.command}` : p.name}
                  onClick={() => {
                    onSelect(p.id);
                    onClose();
                  }}
                >
                  <span className="pp-runtime-tile-icon" aria-hidden="true">
                    <RuntimeEngineIcon provider={p} size={17} monochrome={!selected} />
                  </span>
                  <span className="pp-runtime-tile-copy">
                    <span className="pp-runtime-tile-name">{providerDisplayLabel(p)}</span>
                    <span className="pp-runtime-tile-sub">{runtimePickerSubtext(p, aiSettings)}</span>
                  </span>
                  {selected && (
                    <span className="pp-engine-picker-check" aria-hidden="true">✓</span>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="pp-engine-picker-empty">
            <span>没有匹配的执行引擎</span>
            {(query || filterMode !== "all") && (
              <button
                type="button"
                className="pp-onboard-link-btn"
                onClick={() => {
                  setQuery("");
                  setFilterMode("all");
                  searchRef.current?.focus();
                }}
              >
                清空筛选
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function CliModelOverrideModal({
  open,
  provider,
  value,
  onSave,
  onClose,
}: {
  open: boolean;
  provider: RuntimeProviderRecord;
  value: string;
  onSave: (model: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const presetSpec = useMemo(() => cliModelPresetsForProvider(provider), [provider]);

  useEffect(() => {
    if (!open) return;
    setDraft(value);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open, value, provider.id]);

  if (!open) return null;

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault();
    onSave(draft.trim());
    onClose();
  };

  return (
    <Modal
      open
      className="pp-org-modal pp-cli-model-modal"
      title={`为「${providerDisplayLabel(provider)}」指定模型`}
      description={presetSpec.hint}
      onCancel={onClose}
      actions={(
        <div className="pp-org-modal-footer">
          <button
            type="button"
            className="pp-org-ghost-btn"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            onClick={() => handleSubmit()}
          >
            应用
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={handleSubmit}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-cli-model-input">
            模型名称
            <span className="pp-onboard-optional">留空沿用本机默认</span>
          </label>
          <input
            id="pp-cli-model-input"
            ref={inputRef}
            type="text"
            autoComplete="off"
            spellCheck={false}
            className="pp-onboard-input pp-mono"
            value={draft}
            maxLength={120}
            placeholder={presetSpec.placeholder}
            onChange={(e) => setDraft(e.target.value)}
          />
          {presetSpec.suggestions.length > 0 && (
            <div className="pp-cli-model-chips" role="group" aria-label="常用模型">
              <button
                type="button"
                className="pp-onboard-chip"
                data-selected={!draft.trim() || undefined}
                onClick={() => setDraft("")}
              >
                沿用默认
              </button>
              {presetSpec.suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="pp-onboard-chip pp-mono"
                  data-selected={draft.trim() === item || undefined}
                  onClick={() => setDraft(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
}

export function FirstAgentOnboardingStage({
  organization,
  organizations = [],
  providers,
  discoveringRuntimes,
  submitting,
  error,
  onSelectOrg,
  onEditCurrentOrg,
  onDiscoverRuntimes,
  onCreateAgent,
}: {
  organization: Organization;
  organizations?: Organization[];
  providers: RuntimeProviderRecord[];
  discoveringRuntimes: boolean;
  submitting: boolean;
  error?: string;
  onSelectOrg?: (orgId: string) => void;
  onEditCurrentOrg?: (org: Organization) => void;
  onDiscoverRuntimes: () => Promise<void> | void;
  onCreateAgent: (payload: FirstAgentPayload) => Promise<void> | void;
}) {
  const [selectedPreset, setSelectedPreset] = useState<string>(AGENT_PRESETS[0].key);
  const [name, setName] = useState<string>(AGENT_PRESETS[0].name);
  const [roleTitle, setRoleTitle] = useState<string>(AGENT_PRESETS[0].roleTitle);
  const [description, setDescription] = useState<string>(AGENT_PRESETS[0].description);
  const [systemPrompt, setSystemPrompt] = useState<string>(() => fillOrgPrompt(AGENT_PRESETS[0].systemPrompt, organization.name));
  const [color, setColor] = useState<string>(AGENT_PRESETS[0].color);
  const [providerId, setProviderId] = useState<string>("builtin-api");
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const [aiSettings, setAiSettings] = useState<AiModelSettings | null>(null);
  const [aiConfigOpen, setAiConfigOpen] = useState(false);
  const [enginePickerOpen, setEnginePickerOpen] = useState(false);
  const [cliModelByProvider, setCliModelByProvider] = useState<Record<string, string>>({});
  const [cliModelModalOpen, setCliModelModalOpen] = useState(false);
  const orgMenuRef = useRef<HTMLDivElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const loadAiSettings = useCallback(() => {
    void invoke<AiModelSettings>("ai_settings").then((value) => {
      setAiSettings(value);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    loadAiSettings();
  }, [loadAiSettings]);

  useEffect(() => {
    if (!orgMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (orgMenuRef.current && !orgMenuRef.current.contains(event.target as Node)) {
        setOrgMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOrgMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [orgMenuOpen]);

  useEffect(() => {
    const activePreset = AGENT_PRESETS.find((p) => p.key === selectedPreset) ?? AGENT_PRESETS[0];
    setSystemPrompt(fillOrgPrompt(activePreset.systemPrompt, organization.name));
    requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
  }, [organization.id, organization.name]);

  const applyPreset = (preset: (typeof AGENT_PRESETS)[number]) => {
    setSelectedPreset(preset.key);
    setName(preset.name);
    setRoleTitle(preset.roleTitle);
    setDescription(preset.description);
    setSystemPrompt(fillOrgPrompt(preset.systemPrompt, organization.name));
    setColor(preset.color);
    requestAnimationFrame(() => nameRef.current?.focus());
  };

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? providers[0],
    [providers, providerId],
  );

  const { visible: visibleProviders, overflowCount } = useMemo(
    () => selectVisibleRuntimeProviders(providers, selectedProvider?.id ?? providerId, MAX_INLINE_RUNTIME_SLOTS),
    [providers, selectedProvider?.id, providerId],
  );

  const activeCliModel = selectedProvider && selectedProvider.kind === "cli_process"
    ? (cliModelByProvider[selectedProvider.id] ?? "").trim()
    : "";

  const submit = () => {
    if (!name.trim() || submitting) return;
    void onCreateAgent({
      name: name.trim(),
      roleTitle: roleTitle.trim(),
      description: description.trim() || roleTitle.trim() || `${name.trim()}，协助完成组织目标。`,
      systemPrompt: systemPrompt.trim(),
      runtimeProviderId: selectedProvider?.id ?? providerId,
      ...(activeCliModel ? { model: activeCliModel } : {}),
      color,
    });
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit();
  };

  return (
    <div className="pp-onboard-stage pp-onboard-stage-inorg" data-tauri-drag-region>
      <div className="pp-onboard-scroll" data-tauri-drag-region>
        <div className="pp-onboard-card pp-onboard-card-wide">
          <div className="pp-onboard-topbar">
            <div className="pp-onboard-steps" aria-label="引导步骤">
              <span className="pp-onboard-step" data-done="true">
                <span className="pp-onboard-step-num">✓</span>
                <span>{organization.name}</span>
              </span>
              <span className="pp-onboard-step-sep" aria-hidden="true">/</span>
              <span className="pp-onboard-step" data-active="true">
                <span className="pp-onboard-step-num">2</span>
                <span>添加第一位智能体</span>
              </span>
            </div>
            {organizations.length > 1 && onSelectOrg && (
              <div className="pp-onboard-org-jump" ref={orgMenuRef}>
                <button
                  type="button"
                  className="pp-onboard-link-btn"
                  aria-haspopup="menu"
                  aria-expanded={orgMenuOpen}
                  onClick={() => setOrgMenuOpen((prev) => !prev)}
                >
                  切换组织 ⌄
                </button>
                {orgMenuOpen && (
                  <div className="pp-onboard-org-menu" role="menu" aria-label="切换组织">
                    {organizations.map((org) => {
                      const active = org.id === organization.id;
                      return (
                        <button
                          key={org.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className="pp-org-popover-item"
                          data-active={active || undefined}
                          onClick={() => {
                            setOrgMenuOpen(false);
                            if (!active) onSelectOrg(org.id);
                          }}
                        >
                          <span
                            className="pp-org-avatar pp-org-avatar-sm"
                            style={{ background: org.color || "#18191c" }}
                            aria-hidden="true"
                          >
                            {orgMonogram(org.name)}
                          </span>
                          <span className="pp-org-popover-copy">
                            <span className="pp-org-popover-name">{org.name}</span>
                            <span className="pp-org-popover-meta">
                              {org.memberCount ?? 0} 位智能体
                            </span>
                          </span>
                          {active && <span className="pp-org-check" aria-hidden="true">✓</span>}
                        </button>
                      );
                    })}
                    {onEditCurrentOrg && (
                      <>
                        <div className="pp-org-popover-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="pp-org-popover-action"
                          onClick={() => {
                            setOrgMenuOpen(false);
                            onEditCurrentOrg(organization);
                          }}
                        >
                          管理 / 删除当前组织…
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
            {organizations.length <= 1 && onEditCurrentOrg && (
              <button
                type="button"
                className="pp-onboard-link-btn"
                onClick={() => onEditCurrentOrg(organization)}
              >
                管理组织
              </button>
            )}
          </div>

          <header className="pp-onboard-head">
            <h1 className="pp-onboard-title">
              为「{organization.name}」任命第一位智能体
            </h1>
            <p className="pp-onboard-sub">
              首位智能体通常是你的总管（如幕僚长、大管家或首席架构师），负责承接目标、统筹推进并在需要时召集其他专家协作；称呼与性格完全由你决定。
            </p>
          </header>

          <div className="pp-onboard-presets" role="group" aria-label="总管角色起点">
            <span className="pp-onboard-presets-label">角色起点</span>
            <div className="pp-onboard-chip-row">
              {AGENT_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="pp-onboard-chip"
                  data-selected={selectedPreset === preset.key || undefined}
                  onClick={() => applyPreset(preset)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <form className="pp-onboard-form" onSubmit={handleFormSubmit}>
            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-first-agent-name">
                称呼
              </label>
              <div className="pp-onboard-identity-row">
                <button
                  type="button"
                  className="pp-org-badge-picker"
                  style={{ background: color }}
                  title="点击切换头像颜色"
                  aria-label="切换智能体颜色"
                  onClick={() => {
                    const idx = ORG_COLORS.findIndex((c) => c.hex === color);
                    setColor(ORG_COLORS[(idx + 1) % ORG_COLORS.length]!.hex);
                  }}
                >
                  {orgMonogram(name || "A")}
                </button>
                <input
                  id="pp-first-agent-name"
                  ref={nameRef}
                  type="text"
                  className="pp-onboard-input pp-onboard-input-lg"
                  value={name}
                  maxLength={80}
                  placeholder="例如：幕僚长、大管家、阿福、贾维斯"
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </div>

            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-first-agent-desc">
                定位与专长
                <span className="pp-onboard-optional">任务自动分派参考</span>
              </label>
              <input
                id="pp-first-agent-desc"
                type="text"
                className="pp-onboard-input"
                value={description}
                maxLength={240}
                placeholder="一句话描述 Ta 擅长做什么，例如：负责产品方案梳理与代码实现"
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-first-agent-prompt">
                人格与工作方式
                <span className="pp-onboard-optional">选填</span>
              </label>
              <textarea
                id="pp-first-agent-prompt"
                className="pp-onboard-textarea"
                rows={2}
                value={systemPrompt}
                maxLength={8000}
                placeholder="例如：沟通直接克制、先给结论再展开；需要多人配合时主动拆解并拉同事协作…"
                onChange={(e) => setSystemPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && name.trim() && !submitting) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </div>

            <div className="pp-onboard-field">
              <div className="pp-onboard-label-row">
                <span className="pp-onboard-label">执行引擎</span>
                <button
                  type="button"
                  className="pp-onboard-link-btn pp-runtime-refresh-btn"
                  disabled={discoveringRuntimes}
                  title="实时重新扫描本机已安装的 CLI 与执行引擎"
                  onClick={() => { void onDiscoverRuntimes(); }}
                >
                  <svg
                    className={discoveringRuntimes ? "pp-spin" : undefined}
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
                  <span>{discoveringRuntimes ? "检测中…" : "重新检测"}</span>
                </button>
              </div>
              <div
                className="pp-runtime-grid"
                data-cols={providers.length <= 2 ? String(Math.max(1, providers.length)) : "3"}
                role="radiogroup"
                aria-label="选择执行引擎"
              >
                {visibleProviders.map((p) => {
                  const selected = (selectedProvider?.id ?? providerId) === p.id;
                  const subText = runtimeTileSubtext(p, aiSettings);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="pp-runtime-tile"
                      data-selected={selected || undefined}
                      data-unavailable={!p.available || undefined}
                      title={p.command ? `${p.name} · ${p.command}` : p.name}
                      onClick={() => setProviderId(p.id)}
                    >
                      <span className="pp-runtime-tile-icon" aria-hidden="true">
                        <RuntimeEngineIcon provider={p} size={17} monochrome={!selected} />
                      </span>
                      <span className="pp-runtime-tile-copy">
                        <span className="pp-runtime-tile-name">{providerDisplayLabel(p)}</span>
                        <span className="pp-runtime-tile-sub">{subText}</span>
                      </span>
                    </button>
                  );
                })}
                {overflowCount > 0 && (
                  <button
                    type="button"
                    className="pp-runtime-tile pp-runtime-tile-more"
                    aria-haspopup="dialog"
                    aria-expanded={enginePickerOpen}
                    title={`查看全部 ${providers.length} 个执行引擎`}
                    onClick={() => setEnginePickerOpen(true)}
                  >
                    <span className="pp-runtime-tile-icon" aria-hidden="true">
                      <svg
                        width="15"
                        height="15"
                        viewBox="0 0 16 16"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <rect x="2" y="2" width="5" height="5" rx="1.4" />
                        <rect x="9" y="2" width="5" height="5" rx="1.4" />
                        <rect x="2" y="9" width="5" height="5" rx="1.4" />
                        <rect x="9" y="9" width="5" height="5" rx="1.4" opacity="0.55" />
                      </svg>
                    </span>
                    <span className="pp-runtime-tile-copy">
                      <span className="pp-runtime-tile-name">更多引擎</span>
                      <span className="pp-runtime-tile-sub">+{overflowCount} 个可选</span>
                    </span>
                  </button>
                )}
              </div>
              {selectedProvider && (
                <div className="pp-runtime-caption">
                  {selectedProvider.kind === "builtin_api" ? (
                    <>
                      <span
                        className="pp-runtime-caption-text"
                        data-tone={aiSettings && !aiSettings.hasApiKey ? "warn" : undefined}
                      >
                        {aiSettings
                          ? aiSettings.hasApiKey
                            ? `${AI_API_PROVIDERS[aiSettings.provider]?.label ?? aiSettings.provider} · ${aiSettings.model || "未设置模型"} · 已配置`
                            : "尚未配置 API 密钥，点击右侧可就地配置"
                          : "正在读取当前模型配置…"}
                      </span>
                      <button
                        type="button"
                        className="pp-onboard-link-btn"
                        onClick={() => setAiConfigOpen(true)}
                      >
                        {aiSettings?.hasApiKey ? "修改配置" : "配置模型与密钥"}
                      </button>
                    </>
                  ) : (
                    <>
                      <span
                        className="pp-runtime-caption-text"
                        data-tone={selectedProvider.available ? "ready" : "warn"}
                      >
                        {selectedProvider.available
                          ? `本机已就绪${compactVersion(selectedProvider.detectedVersion) ? ` · ${compactVersion(selectedProvider.detectedVersion)}` : ""}${activeCliModel ? ` · 模型 ${activeCliModel}` : ""}`
                          : "未在 PATH 中检测到该 CLI，请先安装或切换其他引擎"}
                      </span>
                      {selectedProvider.kind === "cli_process" && (
                        <button
                          type="button"
                          className="pp-onboard-link-btn"
                          onClick={() => setCliModelModalOpen(true)}
                        >
                          {activeCliModel ? "修改模型" : "指定模型"}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {error && (
              <div className="pp-onboard-error" role="alert">{error}</div>
            )}

            <div className="pp-onboard-actions">
              <span className="pp-onboard-footer-note">创建后可随时招募更多专家协作</span>
              <button
                type="submit"
                className="pp-onboard-primary-btn"
                disabled={!name.trim() || submitting}
              >
                {submitting ? "正在创建…" : "创建并开始对话 →"}
              </button>
            </div>
          </form>
        </div>
      </div>

      {aiConfigOpen && (
        <AiModelConfigModal
          open
          initialSettings={aiSettings}
          onClose={() => setAiConfigOpen(false)}
          onSaved={(updated) => setAiSettings(updated)}
        />
      )}

      {enginePickerOpen && (
        <RuntimeEnginePickerModal
          open
          providers={providers}
          selectedId={selectedProvider?.id ?? providerId}
          aiSettings={aiSettings}
          discoveringRuntimes={discoveringRuntimes}
          onDiscoverRuntimes={onDiscoverRuntimes}
          onSelect={(nextId) => setProviderId(nextId)}
          onClose={() => setEnginePickerOpen(false)}
        />
      )}

      {cliModelModalOpen && selectedProvider && selectedProvider.kind === "cli_process" && (
        <CliModelOverrideModal
          open
          provider={selectedProvider}
          value={activeCliModel}
          onSave={(model) => {
            setCliModelByProvider((prev) => ({ ...prev, [selectedProvider.id]: model }));
          }}
          onClose={() => setCliModelModalOpen(false)}
        />
      )}
    </div>
  );
}

/* ============================================================================
   3. Sidebar Organization Switcher (Paperclip / Linear Minimalist Popover)
   ============================================================================ */

export function OrgSwitcher({
  organizations,
  activeOrg,
  open,
  onOpenChange,
  onSelectOrg,
  onCreateNewOrg,
  onEditCurrentOrg,
}: {
  organizations: Organization[];
  activeOrg?: Organization;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectOrg: (orgId: string) => void;
  onCreateNewOrg: () => void;
  onEditCurrentOrg: (org: Organization) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  return (
    <div className="pp-org-switcher" ref={wrapRef}>
      <button
        type="button"
        className="pp-org-switcher-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title={activeOrg ? `${activeOrg.name} · 切换或管理组织 (⌘⇧O)` : "切换组织"}
        onClick={() => onOpenChange(!open)}
      >
        <span
          className="pp-org-avatar"
          style={{ background: activeOrg?.color || "#18191c" }}
          aria-hidden="true"
        >
          {orgMonogram(activeOrg?.name || "K")}
        </span>
        <span className="pp-org-switcher-name">
          {activeOrg?.name || "选择组织"}
        </span>
        <svg
          className="pp-org-switcher-chevron"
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
          <path d="m5 6.2 3-2.7 3 2.7" />
          <path d="m5 9.8 3 2.7 3-2.7" />
        </svg>
      </button>

      {open && (
        <div className="pp-org-popover" role="menu" aria-label="组织列表">
          <div className="pp-org-popover-head">组织空间</div>
          <div className="pp-org-popover-list">
            {organizations.map((org) => {
              const isActive = org.id === activeOrg?.id;
              return (
                <button
                  key={org.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  className="pp-org-popover-item"
                  data-active={isActive || undefined}
                  onClick={() => {
                    onOpenChange(false);
                    if (!isActive) onSelectOrg(org.id);
                  }}
                >
                  <span
                    className="pp-org-avatar"
                    style={{ background: org.color || "#18191c" }}
                    aria-hidden="true"
                  >
                    {orgMonogram(org.name)}
                  </span>
                  <span className="pp-org-popover-copy">
                    <span className="pp-org-popover-name">{org.name}</span>
                    <span className="pp-org-popover-meta">
                      {org.memberCount ?? 0} 位智能体
                      {(org.activeMatterCount ?? 0) > 0 ? ` · ${org.activeMatterCount} 进行中` : ""}
                    </span>
                  </span>
                  {isActive && (
                    <span className="pp-org-check" aria-hidden="true">✓</span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="pp-org-popover-sep" />
          {activeOrg && (
            <button
              type="button"
              role="menuitem"
              className="pp-org-popover-action"
              onClick={() => {
                onOpenChange(false);
                onEditCurrentOrg(activeOrg);
              }}
            >
              管理 / 删除当前组织…
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="pp-org-popover-action pp-org-popover-action-create"
            onClick={() => {
              onOpenChange(false);
              onCreateNewOrg();
            }}
          >
            + 创建新组织
          </button>
        </div>
      )}
    </div>
  );
}

/* ============================================================================
   4. Organization Edit / Delete Modal
   ============================================================================ */

function shortOrgDirLabel(fullPath: string): string {
  const normalized = fullPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return fullPath;
}

export function OrgEditModal({
  open,
  organization,
  onClose,
  onSave,
  onDelete,
  onOpenWorkspaceDir,
}: {
  open: boolean;
  organization: Organization | null;
  onClose: () => void;
  onSave: (payload: { id: string; name: string; mission: string; color: string }) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
  onOpenWorkspaceDir?: (dir: string) => void;
}) {
  const [name, setName] = useState("");
  const [mission, setMission] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[0].hex);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmNameInput, setConfirmNameInput] = useState("");
  const [saving, setSaving] = useState(false);
  const confirmInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open && organization) {
      setName(organization.name);
      setMission(organization.mission);
      setColor(organization.color || ORG_COLORS[0].hex);
      setConfirmDelete(false);
      setConfirmNameInput("");
    }
  }, [open, organization]);

  useEffect(() => {
    if (!confirmDelete) return;
    setConfirmNameInput("");
    requestAnimationFrame(() => confirmInputRef.current?.focus());
  }, [confirmDelete]);

  if (!open || !organization) return null;

  const expectedOrgName = organization.name.trim();
  const deleteNameMatched = confirmNameInput.trim() === expectedOrgName && expectedOrgName.length > 0;

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await onSave({ id: organization.id, name: name.trim(), mission: mission.trim(), color });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!deleteNameMatched || saving) return;
    setSaving(true);
    try {
      await onDelete(organization.id);
      setConfirmDelete(false);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        className="pp-org-modal"
        title="管理组织"
        description="编辑组织名称与使命，查看工作空间目录，或永久删除该组织。"
        onCancel={() => {
          if (!confirmDelete && !saving) onClose();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !confirmDelete && !saving) onClose();
        }}
        actions={(
          <div className="pp-org-modal-footer">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={saving}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="pp-onboard-primary-btn pp-org-save-btn"
              disabled={!name.trim() || saving}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? "保存中…" : "保存修改"}
            </button>
          </div>
        )}
      >
        <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-edit-org-name">组织名称</label>
            <div className="pp-onboard-identity-row">
              <span
                className="pp-org-badge-picker"
                style={{ background: color, cursor: "default" }}
                aria-hidden="true"
              >
                {orgMonogram(name || organization.name)}
              </span>
              <input
                id="pp-edit-org-name"
                type="text"
                className="pp-onboard-input"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="pp-onboard-swatches" role="radiogroup" aria-label="组织色标">
              {ORG_COLORS.map((swatch) => (
                <button
                  key={swatch.hex}
                  type="button"
                  role="radio"
                  aria-checked={color === swatch.hex}
                  aria-label={swatch.label}
                  className="pp-swatch-dot"
                  data-selected={color === swatch.hex || undefined}
                  onClick={() => setColor(swatch.hex)}
                >
                  <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                </button>
              ))}
            </div>
          </div>

          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-edit-org-mission">组织使命与目标</label>
            <textarea
              id="pp-edit-org-mission"
              className="pp-onboard-textarea"
              rows={2}
              value={mission}
              maxLength={2000}
              placeholder="组织内所有智能体都会将这段目标作为共同上下文…"
              onChange={(e) => setMission(e.target.value)}
            />
          </div>

          {organization.workspaceDir && (
            <div className="pp-onboard-field">
              <span className="pp-onboard-label">
                工作空间目录
                <span className="pp-onboard-optional">共享文档与智能体工位 · 内部状态独立存储</span>
              </span>
              <div className="pp-org-dir-bar">
                <svg className="pp-org-dir-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4H12.8A1.2 1.2 0 0 1 14 5.6v6.2A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" />
                </svg>
                <span className="pp-org-dir-path pp-mono" title={organization.workspaceDir}>
                  {shortOrgDirLabel(organization.workspaceDir)}
                </span>
                {onOpenWorkspaceDir && (
                  <button
                    type="button"
                    className="pp-org-dir-open"
                    onClick={() => onOpenWorkspaceDir(organization.workspaceDir!)}
                  >
                    访达打开 ›
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="pp-org-danger-zone">
            <div className="pp-org-danger-row">
              <div className="pp-org-danger-copy">
                <span className="pp-org-danger-title">删除此组织</span>
                <span className="pp-org-danger-sub">一并清空全部对话、任务、智能体与本地目录</span>
              </div>
              <button
                type="button"
                className="pp-org-danger-outline-btn"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                删除组织
              </button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        open={open && confirmDelete}
        className="pp-org-modal pp-org-modal-confirm"
        title={`永久删除「${organization.name}」？`}
        description={(
          <>
            此操作不可撤销。该组织的全部智能体、对话、任务、内部存储记录以及下方托管工作空间目录
            <span className="pp-org-danger-em">将一并永久删除</span>
            。
          </>
        )}
        onCancel={() => {
          if (!saving) setConfirmDelete(false);
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !saving) setConfirmDelete(false);
        }}
        actions={(
          <div className="pp-org-modal-footer">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={saving}
              onClick={() => setConfirmDelete(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="pp-org-danger-btn pp-org-danger-btn-lg"
              disabled={!deleteNameMatched || saving}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {saving ? "正在清理…" : "确认永久删除"}
            </button>
          </div>
        )}
      >
        <form className="pp-org-modal-form" onSubmit={(e) => { void handleConfirmDelete(e); }}>
          {organization.workspaceDir && (
            <div className="pp-org-dir-bar pp-org-dir-bar-danger">
              <svg className="pp-org-dir-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4H12.8A1.2 1.2 0 0 1 14 5.6v6.2A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" />
              </svg>
              <span className="pp-org-dir-path pp-mono" title={organization.workspaceDir}>
                {shortOrgDirLabel(organization.workspaceDir)}
              </span>
              {onOpenWorkspaceDir && (
                <button
                  type="button"
                  className="pp-org-dir-open"
                  onClick={() => onOpenWorkspaceDir(organization.workspaceDir!)}
                >
                  访达打开 ›
                </button>
              )}
            </div>
          )}

          <div className="pp-onboard-field">
            <label className="pp-onboard-label pp-org-confirm-label" htmlFor="pp-delete-org-confirm-input">
              <span>请输入组织名称</span>
              <span className="pp-org-confirm-target">{organization.name}</span>
              <span>以确认删除</span>
            </label>
            <input
              id="pp-delete-org-confirm-input"
              ref={confirmInputRef}
              type="text"
              autoComplete="off"
              spellCheck={false}
              className="pp-onboard-input pp-org-confirm-input"
              value={confirmNameInput}
              placeholder={`输入「${organization.name}」`}
              onChange={(e) => setConfirmNameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                  e.preventDefault();
                }
              }}
            />
          </div>
        </form>
      </Modal>
    </>
  );
}

export type AgentProfileRef = AgentProfile;
