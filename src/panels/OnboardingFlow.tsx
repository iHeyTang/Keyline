import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  Organization,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";

export const ORG_COLORS = [
  { hex: "#18191c", label: "墨黑" },
  { hex: "#334155", label: "石板" },
  { hex: "#2563eb", label: "钴蓝" },
  { hex: "#0f766e", label: "青黛" },
  { hex: "#6d28d9", label: "靛紫" },
  { hex: "#b45309", label: "琥珀" },
] as const;

export function orgMonogram(name: string): string {
  const clean = name.trim();
  if (!clean) return "K";
  const words = clean.split(/[\s/_-]+/).filter(Boolean);
  if (words.length >= 2 && /^[a-z0-9]/i.test(words[0]!) && /^[a-z0-9]/i.test(words[1]!)) {
    return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  }
  const first = [...clean][0] ?? "K";
  if (/^[a-z0-9]$/i.test(first)) {
    const letters = clean.replace(/[^a-z0-9]/gi, "").slice(0, 2);
    return (letters || first).toUpperCase();
  }
  return first;
}

const SLUG_HINTS: readonly [RegExp, string][] = [
  [/幕僚|参谋|chief|cos/i, "chief"],
  [/管家|总管|steward|butler|jarvis/i, "steward"],
  [/架构|architect/i, "architect"],
  [/主理|总监|lead|director/i, "lead"],
  [/研发|工程|开发|代码|前端|后端|全栈|coder|dev|eng/i, "engineer"],
  [/产品|需求|规划|pm|product/i, "product"],
  [/设计|视觉|交互|ui|ux|ppt|幻灯/i, "designer"],
  [/写作|文案|内容|编辑|策划|writer|content/i, "writer"],
  [/研究|分析|调研|投资|数据|analyst|research/i, "researcher"],
  [/审校|质检|测试|qa|review/i, "reviewer"],
  [/视频|剪辑|制片|分镜|video/i, "producer"],
  [/运营|增长|市场|营销|ops|growth/i, "ops"],
  [/法务|合规|合同|legal/i, "legal"],
  [/财务|预算|会计|finance/i, "finance"],
  [/搭档|助手|伙伴|partner|assistant/i, "partner"],
];

export function deriveAgentSlug(name: string, takenSlugs?: ReadonlySet<string>): string {
  const clean = name.trim();
  let base = "";
  const asciiOnly = clean
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  if (asciiOnly && /^[a-z0-9]/.test(asciiOnly)) {
    base = asciiOnly;
  } else {
    for (const [pattern, hint] of SLUG_HINTS) {
      if (pattern.test(clean)) {
        base = hint;
        break;
      }
    }
  }
  if (!base) base = "member";
  if (!takenSlugs || !takenSlugs.has(base)) return base;
  for (let i = 2; i < 99; i++) {
    const candidate = `${base.slice(0, 26)}-${i}`;
    if (!takenSlugs.has(candidate)) return candidate;
  }
  return `${base.slice(0, 20)}-${Math.random().toString(36).slice(2, 6)}`;
}

const ORG_INSPIRATIONS = [
  {
    label: "个人工作室",
    name: "个人工作室",
    mission: "协助梳理想法、推进日常研究与个人项目落地，保持清晰克制。",
    color: "#18191c",
  },
  {
    label: "产品研发",
    name: "产品研发团队",
    mission: "围绕需求拆解、架构设计、代码实现与质量审校协同推进版本交付。",
    color: "#2563eb",
  },
  {
    label: "内容创作",
    name: "内容创作组",
    mission: "负责选题调研、长文撰写、视觉构思与多渠道内容打磨。",
    color: "#0f766e",
  },
  {
    label: "研究分析",
    name: "研究与分析组",
    mission: "追踪行业趋势、拆解资料与数据，输出结构化的独立判断。",
    color: "#6d28d9",
  },
] as const;

const AGENT_PRESETS = [
  {
    key: "chief",
    label: "幕僚长",
    name: "幕僚长",
    slug: "chief",
    roleTitle: "Chief of Staff",
    description: "统筹组织目标、拆解复杂事项、起草行动方案，并在合适时机召集其他专家协同推进。",
    systemPrompt: "你是「{{org}}」的幕僚长（Chief of Staff）。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并调度其他专家协作，只在真正需要拍板时向我呈报选项。",
    color: "#18191c",
  },
  {
    key: "steward",
    label: "大管家",
    name: "大管家",
    slug: "steward",
    roleTitle: "组织大管家",
    description: "全面打理组织日常、跟进任务进展、整理资料并协调各方专家按时交付。",
    systemPrompt: "你是「{{org}}」的大管家。周到利落、条理清晰，牢记我的偏好与长期目标；日常事务直接妥善办结，复杂事项主动统筹跟进并在需要专长时拉同事配合，让我省心把关最终结果。",
    color: "#0f766e",
  },
  {
    key: "architect",
    label: "首席架构师",
    name: "首席架构师",
    slug: "architect",
    roleTitle: "首席架构师",
    description: "主导系统与技术架构设计、拆解研发任务、把控关键实现与代码质量。",
    systemPrompt: "你是「{{org}}」的首席架构师。直奔技术本质，先明确边界、权衡取舍与落地方案；既能直接攻克核心代码难题，也能在团队壮大后合理拆解研发分工与把关审校。",
    color: "#2563eb",
  },
  {
    key: "blank",
    label: "空白自定义",
    name: "",
    slug: "",
    roleTitle: "",
    description: "",
    systemPrompt: "",
    color: "#334155",
  },
] as const;

function fillOrgPrompt(template: string, orgName: string): string {
  return template ? template.replace(/\{\{org\}\}/g, orgName) : "";
}

function providerDisplayLabel(provider: RuntimeProviderRecord): string {
  if (provider.kind === "builtin_api" && /^Keyline\s*内置\s*API$/i.test(provider.name.trim())) {
    return "内置 API";
  }
  return provider.name;
}

function compactVersion(raw?: string): string {
  if (!raw) return "";
  const match = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/);
  if (match) return `v${match[1]}`;
  return raw.trim().slice(0, 20);
}

export interface FirstAgentPayload {
  name: string;
  slug: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  runtimeProviderId: string;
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
  onOpenSettings,
}: {
  isFirstOrg: boolean;
  submitting: boolean;
  error?: string;
  onCreateOrg: (payload: { name: string; mission: string; color: string }) => Promise<void> | void;
  onCancel?: () => void;
  onOpenSettings?: () => void;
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
                  placeholder="例如：个人工作室、星尘研发组…"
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
              {isFirstOrg && onOpenSettings ? (
                <button
                  type="button"
                  className="pp-onboard-link-btn"
                  onClick={onOpenSettings}
                >
                  配置模型与 API
                </button>
              ) : (
                <span className="pp-onboard-footer-note">每个组织拥有独立的成员、任务与上下文</span>
              )}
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

export function FirstAgentOnboardingStage({
  organization,
  providers,
  discoveringRuntimes,
  submitting,
  error,
  onDiscoverRuntimes,
  onOpenSettings,
  onCreateAgent,
}: {
  organization: Organization;
  providers: RuntimeProviderRecord[];
  discoveringRuntimes: boolean;
  submitting: boolean;
  error?: string;
  onDiscoverRuntimes: () => Promise<void> | void;
  onOpenSettings: () => void;
  onCreateAgent: (payload: FirstAgentPayload) => Promise<void> | void;
}) {
  const [selectedPreset, setSelectedPreset] = useState<string>(AGENT_PRESETS[0].key);
  const [name, setName] = useState<string>(AGENT_PRESETS[0].name);
  const [slug, setSlug] = useState<string>(AGENT_PRESETS[0].slug);
  const [slugTouched, setSlugTouched] = useState(false);
  const [roleTitle, setRoleTitle] = useState<string>(AGENT_PRESETS[0].roleTitle);
  const [description, setDescription] = useState<string>(AGENT_PRESETS[0].description);
  const [systemPrompt, setSystemPrompt] = useState<string>(() => fillOrgPrompt(AGENT_PRESETS[0].systemPrompt, organization.name));
  const [color, setColor] = useState<string>(AGENT_PRESETS[0].color);
  const [providerId, setProviderId] = useState<string>("builtin-api");
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const activePreset = AGENT_PRESETS.find((p) => p.key === selectedPreset) ?? AGENT_PRESETS[0];
    setSystemPrompt(fillOrgPrompt(activePreset.systemPrompt, organization.name));
    requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
  }, [organization.id, organization.name]);

  const effectiveSlug = useMemo(() => {
    const manual = slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (slugTouched && manual) return manual.slice(0, 32);
    return deriveAgentSlug(name || "chief");
  }, [name, slug, slugTouched]);

  const applyPreset = (preset: (typeof AGENT_PRESETS)[number]) => {
    setSelectedPreset(preset.key);
    setName(preset.name);
    setSlug(preset.slug);
    setSlugTouched(Boolean(preset.slug));
    setRoleTitle(preset.roleTitle);
    setDescription(preset.description);
    setSystemPrompt(fillOrgPrompt(preset.systemPrompt, organization.name));
    setColor(preset.color);
    requestAnimationFrame(() => nameRef.current?.focus());
  };

  const handleNameChange = (value: string) => {
    setName(value);
    if (!slugTouched) {
      setSlug(deriveAgentSlug(value));
    }
  };

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? providers[0],
    [providers, providerId],
  );
  const hasLocalCli = useMemo(
    () => providers.some((p) => p.kind !== "builtin_api"),
    [providers],
  );

  const submit = () => {
    if (!name.trim() || submitting) return;
    void onCreateAgent({
      name: name.trim(),
      slug: effectiveSlug,
      roleTitle: roleTitle.trim(),
      description: description.trim() || roleTitle.trim() || `${name.trim()}，协助完成组织目标。`,
      systemPrompt: systemPrompt.trim(),
      runtimeProviderId: selectedProvider?.id ?? providerId,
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
            <div className="pp-onboard-grid-2">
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
                    className="pp-onboard-input"
                    value={name}
                    maxLength={80}
                    placeholder="例如：幕僚长、大管家、阿福、贾维斯"
                    onChange={(e) => handleNameChange(e.target.value)}
                  />
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-first-agent-slug">
                  调用短名
                  <span className="pp-onboard-optional">@提及用</span>
                </label>
                <div className="pp-onboard-prefix-wrap">
                  <span className="pp-onboard-prefix" aria-hidden="true">@</span>
                  <input
                    id="pp-first-agent-slug"
                    type="text"
                    className="pp-onboard-input pp-onboard-input-prefix pp-mono"
                    value={slugTouched ? slug : effectiveSlug}
                    maxLength={32}
                    placeholder="chief"
                    onChange={(e) => {
                      setSlugTouched(true);
                      setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
                    }}
                  />
                </div>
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
                rows={3}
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
              <span className="pp-onboard-label">执行引擎</span>
              <div
                className="pp-runtime-segmented"
                data-compact={providers.length <= 3 ? "true" : undefined}
                role="radiogroup"
                aria-label="选择执行引擎"
                style={providers.length > 0 && providers.length <= 3
                  ? { gridTemplateColumns: `repeat(${providers.length}, minmax(0, 1fr))` }
                  : undefined}
              >
                {providers.map((p) => {
                  const selected = (selectedProvider?.id ?? providerId) === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="pp-runtime-seg"
                      data-selected={selected || undefined}
                      data-unavailable={!p.available || undefined}
                      onClick={() => setProviderId(p.id)}
                    >
                      <span className="pp-runtime-seg-name">{providerDisplayLabel(p)}</span>
                      {!p.available && <span className="pp-runtime-seg-tag">未安装</span>}
                    </button>
                  );
                })}
              </div>
              {selectedProvider && (
                <div className="pp-runtime-caption">
                  {selectedProvider.kind === "builtin_api" ? (
                    <>
                      <span className="pp-runtime-caption-text">
                        使用 Keyline 内置 API 与已配置模型
                      </span>
                      <div className="pp-runtime-caption-actions">
                        {!hasLocalCli && (
                          <>
                            <button
                              type="button"
                              className="pp-onboard-link-btn"
                              disabled={discoveringRuntimes}
                              onClick={() => { void onDiscoverRuntimes(); }}
                            >
                              {discoveringRuntimes ? "检测中…" : "检测本机 CLI"}
                            </button>
                            <span className="pp-onboard-dot-sep" aria-hidden="true">·</span>
                          </>
                        )}
                        <button
                          type="button"
                          className="pp-onboard-link-btn"
                          onClick={onOpenSettings}
                        >
                          模型设置 ›
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <span
                        className="pp-runtime-caption-text"
                        data-tone={selectedProvider.available ? "ready" : "warn"}
                      >
                        {selectedProvider.available
                          ? `本机已就绪${compactVersion(selectedProvider.detectedVersion) ? ` · ${compactVersion(selectedProvider.detectedVersion)}` : ""}`
                          : "未在 PATH 中检测到该 CLI，请先安装或切换其他引擎"}
                      </span>
                      <button
                        type="button"
                        className="pp-onboard-link-btn"
                        disabled={discoveringRuntimes}
                        onClick={() => { void onDiscoverRuntimes(); }}
                      >
                        {discoveringRuntimes ? "检测中…" : "重新检测"}
                      </button>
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
              编辑当前组织…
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

export function OrgEditModal({
  open,
  organization,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  organization: Organization | null;
  onClose: () => void;
  onSave: (payload: { id: string; name: string; mission: string; color: string }) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
}) {
  const [name, setName] = useState("");
  const [mission, setMission] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[0].hex);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && organization) {
      setName(organization.name);
      setMission(organization.mission);
      setColor(organization.color || ORG_COLORS[0].hex);
      setConfirmDelete(false);
    }
  }, [open, organization]);

  if (!open || !organization) return null;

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

  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try {
      await onDelete(organization.id);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="编辑组织"
      description="修改组织名称、色标或共同使命；所有组织内智能体会自动同步最新使命。"
      onCancel={onClose}
      actions={(
        <div className="pp-org-modal-actions">
          <Button
            type="button"
            variant="text"
            size="small"
            disabled={saving}
            onClick={() => { void handleDelete(); }}
            style={{ color: confirmDelete ? "var(--keyline-danger, #dc2626)" : "var(--keyline-text-secondary)" }}
          >
            {confirmDelete ? "再次点击确认删除" : "删除此组织"}
          </Button>
          <div style={{ display: "flex", gap: 8 }}>
            <Button type="button" variant="text" onClick={onClose}>取消</Button>
            <Button
              type="button"
              variant="filled"
              className="agent-modal-primary"
              disabled={!name.trim() || saving}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      )}
    >
      <form className="agent-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="agent-modal-field">
          <label htmlFor="pp-edit-org-name">组织名称</label>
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

        <div className="agent-modal-field">
          <label htmlFor="pp-edit-org-mission">组织使命与目标</label>
          <textarea
            id="pp-edit-org-mission"
            className="pp-onboard-textarea"
            rows={3}
            value={mission}
            maxLength={2000}
            placeholder="组织内所有智能体都会将这段目标作为共同上下文…"
            onChange={(e) => setMission(e.target.value)}
          />
        </div>
      </form>
    </Modal>
  );
}

export type AgentProfileRef = AgentProfile;
