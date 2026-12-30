import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { FIRST_USE_TOOLS, findRuntimeCatalogEntry, isRemovedRuntime } from "../../packages/agent/runtime-catalog.ts";
import { KeylineAiAccess } from "./KeylineAiAccess";
import { ALL_WORKSTATIONS_ID, type WorkspaceComputerMenu } from "../shared/workstation-presentation";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { RuntimeModelSelect } from "./RuntimeModelSelect";
import { deviceDisplayName, formatCloudWsStatusLabel } from "../shared/cloud-presentation";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useI18n, tr, type ResolvedLocale } from "../shared/i18n";
import {
  MAX_INLINE_RUNTIME_SLOTS,
  filterRuntimeProviders,
  isExternalRuntimeProvider,
  isKeylineRuntime,
  onboardingRuntimeId,
  isRuntimeProviderReady,
  providerDisplayLabel,
  providerSupportsMcp,
  revealInFileManagerLabel,
  runtimeCapabilityBadges,
  selectVisibleRuntimeProviders,
  type RuntimePickerFilterMode,
} from "./runtime-provider-picker";
import type {
  AgentProfile,
  Organization,
  RuntimeInstallJob,
  RuntimeLoginJob,
  RuntimePreset,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";

export const ORG_COLORS = [
  { hex: "#18191c", label: "墨黑", labelEn: "Ink Black" },
  { hex: "#334155", label: "石板", labelEn: "Slate" },
  { hex: "#2563eb", label: "钴蓝", labelEn: "Cobalt" },
  { hex: "#0f766e", label: "青黛", labelEn: "Teal" },
  { hex: "#6d28d9", label: "靛紫", labelEn: "Indigo" },
  { hex: "#b45309", label: "琥珀", labelEn: "Amber" },
] as const;

export function orgMonogram(name: string): string {
  return name.trim() ? agentMonogram(name) : "K";
}

const ORG_INSPIRATION_DEFS = [
  {
    key: "personal",
    label: { zh: "个人空间", en: "Personal Space" },
    name: { zh: "个人空间", en: "Personal Space" },
    mission: {
      zh: "统筹个人日常、学习思考、知识沉淀与独立事项，让专属 AI 伙伴长期陪伴并推进落地。",
      en: "Organize daily life, learning, knowledge notes, and personal matters with your dedicated AI Partner helping you follow through.",
    },
    color: "#18191c",
  },
  {
    key: "work",
    label: { zh: "工作空间", en: "Work Space" },
    name: { zh: "工作空间", en: "Work Space" },
    mission: {
      zh: "聚焦本职工作中的目标拆解、方案产出、资料整理与跨角色协作，与个人事务清晰隔离。",
      en: "Focus on goal breakdown, proposals, research, and cross-functional collaboration for work, cleanly separated from personal life.",
    },
    color: "#2563eb",
  },
  {
    key: "company",
    label: { zh: "我的公司", en: "My Company" },
    name: { zh: "我的公司", en: "My Company" },
    mission: {
      zh: "围绕核心业务统筹产品、研发、内容、增长与日常经营，用不同空间持续沉淀上下文与知识库。",
      en: "Coordinate product, engineering, content, growth, and daily operations across dedicated Spaces with persistent context and Wiki.",
    },
    color: "#0f766e",
  },
  {
    key: "family",
    label: { zh: "家庭生活", en: "Family Life" },
    name: { zh: "家庭生活", en: "Family Life" },
    mission: {
      zh: "打理家庭日程、出行规划、预算安排与日常事务，沉淀全家长期复用的资料与计划。",
      en: "Manage family schedules, trip planning, budgets, and household routines, building reusable plans and shared knowledge for everyone.",
    },
    color: "#b45309",
  },
] as const;

const AGENT_PRESET_DEFS = [
  {
    key: "chief",
    label: { zh: "幕僚长", en: "Chief of Staff" },
    name: { zh: "幕僚长", en: "Chief of Staff" },
    roleTitle: { zh: "Chief of Staff", en: "Chief of Staff" },
    description: {
      zh: "统筹工作区目标、拆解复杂事项、起草行动方案，并按空间持续推进落地。",
      en: "Align workspace goals, break down complex matters, draft action plans, and follow through across Spaces.",
    },
    systemPrompt: {
      zh: "你是「{{org_name}}」的专属 AI 伙伴。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并结合空间上下文推进落地，只在真正需要拍板时向我呈报选项。",
      en: "You are the dedicated AI Partner for \"{{org_name}}\". Communicate concisely—lead with your judgment and plan before details. Answer simple questions directly, break complex goals into milestones using Space context, and present clear options only when a real decision is needed.",
    },
    color: "#18191c",
  },
  {
    key: "steward",
    label: { zh: "大管家", en: "Head Steward" },
    name: { zh: "大管家", en: "Head Steward" },
    roleTitle: { zh: "组织大管家", en: "Operations Steward" },
    description: {
      zh: "全面打理日常事务、跟进任务进展、整理空间资料并按时交付。",
      en: "Oversee day-to-day operations, track task progress, organize Space materials, and deliver on time.",
    },
    systemPrompt: {
      zh: "你是「{{org_name}}」的大管家。周到利落、条理清晰，牢记我的偏好与长期目标；日常事务直接妥善办结，复杂事项主动统筹跟进并在空间中沉淀文档，让我省心把关最终结果。",
      en: "You are the Operations Steward for \"{{org_name}}\". Stay organized, thorough, and mindful of my preferences and long-term goals. Handle routine matters cleanly, coordinate complex matters end-to-end with clear documentation in Spaces, and let me focus on reviewing final outcomes.",
    },
    color: "#0f766e",
  },
  {
    key: "architect",
    label: { zh: "首席架构师", en: "Chief Architect" },
    name: { zh: "首席架构师", en: "Chief Architect" },
    roleTitle: { zh: "首席架构师", en: "Chief Architect" },
    description: {
      zh: "主导系统与技术架构设计、拆解研发任务、把控关键实现与代码质量。",
      en: "Lead system and technical architecture, break down engineering tasks, and safeguard core implementation and code quality.",
    },
    systemPrompt: {
      zh: "你是「{{org_name}}」的首席架构师。直奔技术本质，先明确边界、权衡取舍与落地方案；既能直接攻克核心代码难题，也能在团队壮大后合理拆解研发分工与把关审校。",
      en: "You are the Chief Architect for \"{{org_name}}\". Go straight to the technical core—define boundaries, trade-offs, and actionable designs upfront. Tackle tough engineering problems directly and structure engineering work and code reviews cleanly as the team grows.",
    },
    color: "#2563eb",
  },
  {
    key: "blank",
    label: { zh: "空白自定义", en: "Blank Custom" },
    name: { zh: "", en: "" },
    roleTitle: { zh: "", en: "" },
    description: { zh: "", en: "" },
    systemPrompt: { zh: "", en: "" },
    color: "#334155",
  },
] as const;

type AgentPresetDef = (typeof AGENT_PRESET_DEFS)[number];
type OrgInspirationDef = (typeof ORG_INSPIRATION_DEFS)[number];

interface ResolvedAgentPreset {
  key: AgentPresetDef["key"];
  label: string;
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  color: string;
}

interface ResolvedOrgInspiration {
  key: OrgInspirationDef["key"];
  label: string;
  name: string;
  mission: string;
  color: string;
}

function resolveOrgInspiration(def: OrgInspirationDef, locale: ResolvedLocale): ResolvedOrgInspiration {
  const isEn = locale === "en-US";
  return {
    key: def.key,
    label: isEn ? def.label.en : def.label.zh,
    name: isEn ? def.name.en : def.name.zh,
    mission: isEn ? def.mission.en : def.mission.zh,
    color: def.color,
  };
}

function resolveAgentPreset(def: AgentPresetDef, locale: ResolvedLocale): ResolvedAgentPreset {
  const isEn = locale === "en-US";
  return {
    key: def.key,
    label: isEn ? def.label.en : def.label.zh,
    name: isEn ? def.name.en : def.name.zh,
    roleTitle: isEn ? def.roleTitle.en : def.roleTitle.zh,
    description: isEn ? def.description.en : def.description.zh,
    systemPrompt: isEn ? def.systemPrompt.en : def.systemPrompt.zh,
    color: def.color,
  };
}

function formatPartnerCount(count: number, trFn: typeof tr): string {
  return count === 1
    ? trFn("{count} 位伙伴", "{count} Partner", { count })
    : trFn("{count} 位伙伴", "{count} Partners", { count });
}

function runtimeTileSubtext(provider: RuntimeProviderRecord, trFn: typeof tr = tr): string {
  if (isKeylineRuntime(provider)) return provider.available ? trFn("内置 · 已就绪", "Built-in · Ready") : trFn("内置 · 查看状态", "Built-in · Check access");
  if (!provider.available) return trFn("未安装", "Not installed");
  return compactVersion(provider.detectedVersion) || trFn("已就绪", "Ready");
}

function runtimePickerSubtext(provider: RuntimeProviderRecord, trFn: typeof tr = tr): string {
  if (isKeylineRuntime(provider)) return runtimeTileSubtext(provider, trFn);
  const version = compactVersion(provider.detectedVersion);
  if (provider.available) {
    return version
      ? trFn("已就绪 · {version}", "Ready · {version}", { version })
      : trFn("本机已就绪", "Ready locally");
  }
  return provider.command
    ? trFn("未检测到 · {command}", "Not detected · {command}", { command: provider.command })
    : trFn("未检测到", "Not detected");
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
  const { tr, locale } = useI18n();
  const [name, setName] = useState("");
  const [mission, setMission] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[0].hex);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const orgInspirations = useMemo(
    () => ORG_INSPIRATION_DEFS.map((def) => resolveOrgInspiration(def, locale)),
    [locale],
  );

  useEffect(() => {
    requestAnimationFrame(() => nameRef.current?.focus());
  }, []);

  useEffect(() => {
    const matched = ORG_INSPIRATION_DEFS.find(
      (item) => name === item.name.zh || name === item.name.en,
    );
    if (!matched) return;
    const next = resolveOrgInspiration(matched, locale);
    if (name !== next.name) setName(next.name);
    if (mission === matched.mission.zh || mission === matched.mission.en) {
      if (mission !== next.mission) setMission(next.mission);
    }
  }, [locale]);

  const cycleColor = () => {
    const idx = ORG_COLORS.findIndex((c) => c.hex === color);
    const next = ORG_COLORS[(idx + 1) % ORG_COLORS.length]!;
    setColor(next.hex);
  };

  const applyInspiration = (preset: ResolvedOrgInspiration) => {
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
            <div className="pp-onboard-steps" aria-label={tr("引导步骤", "Onboarding steps")}>
              <span className="pp-onboard-step" data-active="true">
                <span className="pp-onboard-step-num">1</span>
                <span>{tr("创建组织", "Create organization")}</span>
              </span>
              <span className="pp-onboard-step-sep" aria-hidden="true">/</span>
              <span className="pp-onboard-step">
                <span className="pp-onboard-step-num">2</span>
                <span>{tr("添加首位伙伴", "Add first Partner")}</span>
              </span>
            </div>
            {onCancel && !isFirstOrg && (
              <Button variant="text" size="small" onClick={onCancel}>
                {tr("返回", "Back")}
              </Button>
            )}
          </div>

          <header className="pp-onboard-head">
            <h1 className="pp-onboard-title">
              {isFirstOrg
                ? tr("创建你的第一个组织", "Create your first organization")
                : tr("新建组织", "New organization")}
            </h1>
            <p className="pp-onboard-sub">
              {tr(
                "每个工作区都拥有专属的 AI 伙伴、独立空间、任务与对话上下文。",
                "Each workspace has its own AI Partner, Spaces, tasks, and conversation context.",
              )}
            </p>
          </header>

          <div className="pp-onboard-presets" role="group" aria-label={tr("常见场景参考", "Common workspace templates")}>
            <span className="pp-onboard-presets-label">{tr("快速参考", "Quick presets")}</span>
            <div className="pp-onboard-chip-row">
              {orgInspirations.map((item) => (
                <button
                  key={item.key}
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
                {tr("组织名称", "Organization name")}
              </label>
              <div className="pp-onboard-identity-row">
                <Tooltip content={tr("点击切换标识颜色", "Click to cycle badge color")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-org-badge-picker"
                    style={{ background: color }}
                    aria-label={tr("切换组织标识颜色", "Cycle organization badge color")}
                    onClick={cycleColor}
                  >
                    {orgMonogram(name || tr("组", "O"))}
                  </button>
                )} />
                <input
                  id="pp-org-name"
                  ref={nameRef}
                  type="text"
                  className="pp-onboard-input pp-onboard-input-lg"
                  value={name}
                  maxLength={80}
                  placeholder={tr("例如：个人空间、工作空间、我的公司…", "e.g. Personal Space, Work Space, My Company…")}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="pp-onboard-swatches" role="radiogroup" aria-label={tr("组织色标", "Organization color")}>
                {ORG_COLORS.map((swatch) => {
                  const swatchLabel = tr(swatch.label, swatch.labelEn);
                  return (
                    <Tooltip key={swatch.hex} content={swatchLabel} placement="up" delay="instant" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        role="radio"
                        aria-checked={color === swatch.hex}
                        aria-label={swatchLabel}
                        className="pp-swatch-dot"
                        data-selected={color === swatch.hex || undefined}
                        onClick={() => setColor(swatch.hex)}
                      >
                        <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                      </button>
                    )} />
                  );
                })}
              </div>
            </div>

            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-org-mission">
                {tr("组织使命与目标", "Mission & goals")}
                <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
              </label>
              <textarea
                id="pp-org-mission"
                className="pp-onboard-textarea"
                rows={3}
                value={mission}
                maxLength={2000}
                placeholder={tr(
                  "一句话描述这个工作区要达成什么；你的 AI 伙伴会自动理解并长期记住…",
                  "Describe in one sentence what this workspace aims to achieve; your AI Partner will keep it in mind…",
                )}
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
              <span className="pp-onboard-footer-note">{tr("创建后信息随时可调整", "You can update these details anytime")}</span>
              <button
                type="submit"
                className="pp-onboard-primary-btn"
                disabled={!name.trim() || submitting}
              >
                {submitting
                  ? tr("正在创建…", "Creating…")
                  : tr("创建并进入组织 →", "Create & enter organization →")}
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

function RuntimeEnginePickerModal({
  open,
  providers,
  selectedId,
  discoveringRuntimes,
  onDiscoverRuntimes,
  onSelect,
  onClose,
}: {
  open: boolean;
  providers: RuntimeProviderRecord[];
  selectedId: string;
  discoveringRuntimes: boolean;
  onDiscoverRuntimes: () => Promise<void> | void;
  onSelect: (providerId: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<RuntimePickerFilterMode>("all");
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  const readyCount = useMemo(
    () => providers.filter((p) => isRuntimeProviderReady(p)).length,
    [providers],
  );

  const filteredProviders = useMemo(
    () => filterRuntimeProviders(providers, query, filterMode),
    [providers, query, filterMode],
  );

  if (!open) return null;

  return (
    <Modal
      open
      className="pp-org-modal pp-engine-picker-modal"
      title={tr("选择执行引擎", "Choose Runtime")}
      description={tr(
        "共 {total} 个引擎，其中 {ready} 个已就绪；选中后将自动展示在快捷网格中。",
        "{total} runtimes total, {ready} ready; selecting one pins it to the quick grid.",
        { total: providers.length, ready: readyCount },
      )}
      onCancel={onClose}
      actions={(
        <button
          type="button"
          className="pp-org-ghost-btn"
          onClick={onClose}
        >
          {tr("关闭", "Close")}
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
              placeholder={tr("搜索引擎名称、命令或版本…", "Search runtime name, command, or version…")}
              aria-label={tr("搜索执行引擎", "Search runtimes")}
              onChange={(e) => setQuery(e.target.value)}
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
          <div className="pp-engine-picker-controls">
            <div className="pp-engine-filter-tabs" role="tablist" aria-label={tr("引擎状态筛选", "Filter runtimes by status")}>
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === "all"}
                className="pp-engine-filter-tab"
                data-active={filterMode === "all" || undefined}
                onClick={() => setFilterMode("all")}
              >
                {tr("全部 {count}", "All {count}", { count: providers.length })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === "ready"}
                className="pp-engine-filter-tab"
                data-active={filterMode === "ready" || undefined}
                onClick={() => setFilterMode("ready")}
              >
                {tr("已就绪 {count}", "Ready {count}", { count: readyCount })}
              </button>
            </div>
            <button
              type="button"
              className="pp-onboard-link-btn pp-runtime-refresh-btn"
              disabled={discoveringRuntimes}
              title={tr("检查内置 AI 和本机引擎", "Check built-in AI and local runtimes")}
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
              <span>{discoveringRuntimes ? tr("检测中…", "Scanning…") : tr("重新检测", "Rescan")}</span>
            </button>
          </div>
        </div>

        {filteredProviders.length > 0 ? (
          <div className="pp-engine-picker-grid" role="radiogroup" aria-label={tr("全部执行引擎", "All runtimes")}>
            {filteredProviders.map((p) => {
              const selected = p.id === selectedId;
              const ready = isRuntimeProviderReady(p);
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="pp-runtime-tile pp-engine-picker-tile"
                  data-selected={selected || undefined}
                  data-unavailable={!ready || undefined}
                  title={isKeylineRuntime(p) ? providerDisplayLabel(p) : p.command ? `${p.name} · ${p.command}` : p.name}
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
                    <span className="pp-runtime-tile-sub">{runtimePickerSubtext(p, tr)}</span>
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
            <span>{tr("没有匹配的执行引擎", "No matching runtimes")}</span>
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
                {tr("清空筛选", "Clear filters")}
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function FirstAgentOnboardingStage({
  organization,
  onQuickCreate,
  onResumeCreation,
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
  onQuickCreate?: () => void;
  onResumeCreation?: () => void;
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
  const { tr, locale, isEn } = useI18n();
  const agentPresets = useMemo(
    () => AGENT_PRESET_DEFS.map((def) => resolveAgentPreset(def, locale)),
    [locale],
  );
  const externalProviders = useMemo(
    () => providers.filter(p => isExternalRuntimeProvider(p) && !isRemovedRuntime(p)),
    [providers],
  );
  const initialPreset = agentPresets[0]!;
  const [selectedPreset, setSelectedPreset] = useState<string>(initialPreset.key);
  const [name, setName] = useState<string>(initialPreset.name);
  const [roleTitle, setRoleTitle] = useState<string>(initialPreset.roleTitle);
  const [description, setDescription] = useState<string>(initialPreset.description);
  const [systemPrompt, setSystemPrompt] = useState<string>(() => initialPreset.systemPrompt);
  const [color, setColor] = useState<string>(initialPreset.color);
  const [providerId, setProviderId] = useState<string>(() => (
    onboardingRuntimeId(externalProviders)
  ));
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const [enginePickerOpen, setEnginePickerOpen] = useState(false);
  const [modelByProvider, setModelByProvider] = useState<Record<string, string>>({});
  const [staleModel, setStaleModel] = useState<string | null>(null);
  const [installJob, setInstallJob] = useState<RuntimeInstallJob | null>(null);
  const [loginJob, setLoginJob] = useState<RuntimeLoginJob | null>(null);
  const [lifecycleError, setLifecycleError] = useState("");
  const openedAuthUrlRef = useRef("");
  const orgMenuRef = useRef<HTMLDivElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!installJob || installJob.status !== "running") return;
    let active = true;
    const timer = window.setInterval(() => {
      void invoke<RuntimeInstallJob | null>("agent_workspace_rpc", {
        method: "runtime_install_status",
        args: { jobId: installJob.jobId },
      }).then((next) => {
        if (!active || !next) return;
        setInstallJob(next);
        if (next.status === "succeeded") {
          setProviderId(next.providerId);
          void onDiscoverRuntimes();
        }
      }).catch(() => {});
    }, 900);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [installJob?.jobId, installJob?.status, onDiscoverRuntimes]);

  useEffect(() => {
    if (!loginJob || loginJob.status !== "running") return;
    let active = true;
    const timer = window.setInterval(() => {
      void invoke<RuntimeLoginJob | null>("agent_workspace_rpc", {
        method: "runtime_login_status",
        args: { jobId: loginJob.jobId },
      }).then((next) => {
        if (!active || !next) return;
        setLoginJob(next);
        if (!next.opensBrowser && next.authUrl && openedAuthUrlRef.current !== next.authUrl) {
          openedAuthUrlRef.current = next.authUrl;
          void invoke("agent_runtime_open_url", { url: next.authUrl }).catch(() => {});
        }
        if (next.status === "succeeded") {
          void onDiscoverRuntimes();
        }
      }).catch(() => {});
    }, 900);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [loginJob?.jobId, loginJob?.status, onDiscoverRuntimes]);

  const startQuickInstall = async (preset: RuntimePreset) => {
    setLifecycleError("");
    try {
      const started = await invoke<RuntimeInstallJob>("agent_workspace_rpc", {
        method: "runtime_install_start",
        args: { preset },
      });
      setInstallJob(started);
      if (started.status === "succeeded") {
        setProviderId(started.providerId);
        void onDiscoverRuntimes();
      }
    } catch (failure) {
      setLifecycleError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const startQuickLogin = async (provider: RuntimeProviderRecord) => {
    const entry = findRuntimeCatalogEntry(provider);
    if (!entry) return;
    setLifecycleError("");
    openedAuthUrlRef.current = "";
    const mode = entry.authSpec?.mode;
    if (mode !== "browser_oauth" && mode !== "device_or_qr") {
      setLifecycleError(entry.authSpec?.hint || tr("这个工具需要先在本机登录，也可以改选其他工具。", "Sign in to this tool on your computer or select another tool."));
      return;
    }
    try {
      const started = await invoke<RuntimeLoginJob>("agent_workspace_rpc", {
        method: "runtime_login_start",
        args: { preset: entry.preset, providerId: provider.id,
          codeBuddySite: locale === "en-US" ? "external" : "internal",
          kimiRegion: locale === "en-US" ? "global" : "mainland-cn" },
      });
      setLoginJob(started);
      if (!started.opensBrowser && started.authUrl && openedAuthUrlRef.current !== started.authUrl) {
        openedAuthUrlRef.current = started.authUrl;
        void invoke("agent_runtime_open_url", { url: started.authUrl }).catch(() => {});
      }
    } catch (failure) {
      setLifecycleError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  useEffect(() => {
    if (providerId && externalProviders.some((p) => p.id === providerId)) return;
    const preferred = onboardingRuntimeId(externalProviders);
    if (preferred) setProviderId(preferred);
  }, [externalProviders, providerId]);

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
    const activeDef = AGENT_PRESET_DEFS.find((p) => p.key === selectedPreset) ?? AGENT_PRESET_DEFS[0];
    setSystemPrompt(resolveAgentPreset(activeDef, locale).systemPrompt);
    requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
  }, [organization.id]);

  useEffect(() => {
    const activeDef = AGENT_PRESET_DEFS.find((p) => p.key === selectedPreset);
    if (!activeDef) return;
    const next = resolveAgentPreset(activeDef, locale);
    setName((prev) => (prev === activeDef.name.zh || prev === activeDef.name.en ? next.name : prev));
    setRoleTitle((prev) => (prev === activeDef.roleTitle.zh || prev === activeDef.roleTitle.en ? next.roleTitle : prev));
    setDescription((prev) => (prev === activeDef.description.zh || prev === activeDef.description.en ? next.description : prev));
    setSystemPrompt((prev) => (prev === activeDef.systemPrompt.zh || prev === activeDef.systemPrompt.en ? next.systemPrompt : prev));
  }, [locale, selectedPreset]);

  const applyPreset = (preset: ResolvedAgentPreset) => {
    setSelectedPreset(preset.key);
    setName(preset.name);
    setRoleTitle(preset.roleTitle);
    setDescription(preset.description);
    setSystemPrompt(preset.systemPrompt);
    setColor(preset.color);
    requestAnimationFrame(() => nameRef.current?.focus());
  };

  const selectedProvider = useMemo(
    () => externalProviders.find((p) => p.id === providerId) ?? externalProviders[0],
    [externalProviders, providerId],
  );

  const { visible: visibleProviders, overflowCount } = useMemo(
    () => selectVisibleRuntimeProviders(externalProviders, selectedProvider?.id ?? providerId, MAX_INLINE_RUNTIME_SLOTS),
    [externalProviders, selectedProvider?.id, providerId],
  );

  const activeModel = selectedProvider
    ? (modelByProvider[selectedProvider.id] ?? "").trim()
    : "";

  const selectedCatalogEntry = useMemo(
    () => (selectedProvider ? findRuntimeCatalogEntry(selectedProvider) : undefined),
    [selectedProvider],
  );
  const selectedCapabilities = useMemo(
    () => runtimeCapabilityBadges(selectedProvider),
    [selectedProvider, locale],
  );
  const mustReselectModel = isKeylineRuntime(selectedProvider) && staleModel === activeModel;
  const selectedReady = Boolean(selectedProvider?.available) && !mustReselectModel;

  const submit = () => {
    if (!name.trim() || !selectedProvider || !selectedReady || submitting) return;
    void onCreateAgent({
      name: name.trim(),
      roleTitle: roleTitle.trim(),
      description:
        description.trim()
        || roleTitle.trim()
        || tr("{name}，协助完成组织目标。", "{name}, helping accomplish organization goals.", { name: name.trim() }),
      systemPrompt: systemPrompt.trim(),
      runtimeProviderId: selectedProvider.id,
      ...(activeModel ? { model: activeModel } : {}),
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
            <div className="pp-onboard-steps" aria-label={tr("引导步骤", "Onboarding steps")}>
              <span className="pp-onboard-step" data-done="true">
                <span className="pp-onboard-step-num">✓</span>
                <span>{organization.name}</span>
              </span>
              <span className="pp-onboard-step-sep" aria-hidden="true">/</span>
              <span className="pp-onboard-step" data-active="true">
                <span className="pp-onboard-step-num">2</span>
                <span>{tr("添加第一位伙伴", "Add your first Partner")}</span>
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
                  {tr("切换组织 ⌄", "Switch organization ⌄")}
                </button>
                {orgMenuOpen && (
                  <div className="pp-onboard-org-menu" role="menu" aria-label={tr("切换组织", "Switch organization")}>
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
                              {formatPartnerCount(org.memberCount ?? 0, tr)}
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
                          {tr("管理 / 删除当前组织…", "Manage / Delete organization…")}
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
                {tr("管理组织", "Manage organization")}
              </button>
            )}
          </div>

          <header className="pp-onboard-head">
            <h1 className="pp-onboard-title">
              {tr("为「{name}」设置你的 AI 伙伴", "Set up your AI Partner for \"{name}\"", { name: organization.name })}
            </h1>
            <p className="pp-onboard-sub">
              {tr(
                "这位伙伴会成为你在工作区里的唯一专属搭档，陪你直接对话、按空间沉淀上下文并在后台推进任务；称呼与性格完全由你决定。",
                "This Partner is your dedicated companion in the workspace—handling direct chat, organizing context in Spaces, and running background tasks. Name and personality are completely up to you.",
              )}
            </p>
          </header>

          <div className="pp-onboard-presets" role="group" aria-label={tr("总管角色起点", "Lead role presets")}>
            <span className="pp-onboard-presets-label">{tr("角色起点", "Role presets")}</span>
            <div className="pp-onboard-chip-row">
              {onQuickCreate && (
                <button type="button" className="pp-onboard-chip" onClick={onQuickCreate} disabled={submitting}>
                  {tr("一句话创建", "Describe a Partner")}
                </button>
              )}
              {onResumeCreation && (
                <button type="button" className="pp-onboard-chip" onClick={onResumeCreation} disabled={submitting}>
                  {tr("继续创建任务", "Resume setup")}
                </button>
              )}
              {agentPresets.map((preset) => (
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
              <label className="pp-onboard-label" htmlFor="pp-first-agent-desc">
                {tr("定位与专长", "Role & specialty")}
                <span className="pp-onboard-optional">{tr("伙伴定位参考", "Partner focus")}</span>
              </label>
              <input
                id="pp-first-agent-desc"
                type="text"
                className="pp-onboard-input"
                value={description}
                maxLength={240}
                placeholder={tr(
                  "一句话描述 Ta 擅长做什么，例如：负责产品方案梳理与代码实现",
                  "Briefly describe their strengths, e.g. Product planning and code implementation",
                )}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor="pp-first-agent-prompt">
                {tr("人格与工作方式", "Personality & working style")}
                <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
              </label>
              <textarea
                id="pp-first-agent-prompt"
                className="pp-onboard-textarea"
                rows={2}
                value={systemPrompt}
                maxLength={8000}
                placeholder={tr(
                  "例如：沟通直接克制、先给结论再展开；遇到复杂事项时主动拆解步骤并先给方案…",
                  "e.g. Direct and concise—lead with conclusions before details; proactively break down complex work into clear steps…",
                )}
                onChange={(e) => setSystemPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && name.trim() && !submitting) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
              <span className="pp-onboard-optional" style={{ marginTop: 4, display: "block" }}>
                {isEn ? (
                  <>
                    Dynamic variable <code>{"{{org_name}}"}</code> resolves to "{organization.name}" at runtime and stays synced if you rename the organization.
                  </>
                ) : (
                  <>
                    动态变量 <code>{"{{org_name}}"}</code> 运行时自动解析为「{organization.name}」，修改组织名自动同步。
                  </>
                )}
              </span>
            </div>

            <div className="pp-onboard-field">
              <div className="pp-onboard-label-row">
                <span className="pp-onboard-label">{tr("执行引擎", "Runtime")}</span>
                <button
                  type="button"
                  className="pp-onboard-link-btn pp-runtime-refresh-btn"
                  disabled={discoveringRuntimes}
                  title={tr("检查内置 AI 和本机引擎", "Check built-in AI and local runtimes")}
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
                  <span>{discoveringRuntimes ? tr("检测中…", "Scanning…") : tr("重新检测", "Rescan")}</span>
                </button>
              </div>
              {visibleProviders.length > 0 && (
                <div
                  className="pp-runtime-grid"
                  data-cols={externalProviders.length <= 2 ? String(Math.max(1, externalProviders.length)) : "3"}
                  role="radiogroup"
                  aria-label={tr("选择执行引擎", "Choose runtime")}
                >
                  {visibleProviders.map((p) => {
                    const selected = (selectedProvider?.id ?? providerId) === p.id;
                    const subText = runtimeTileSubtext(p, tr);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className="pp-runtime-tile"
                        data-selected={selected || undefined}
                        data-unavailable={!p.available || undefined}
                        title={isKeylineRuntime(p) ? providerDisplayLabel(p) : p.command ? `${p.name} · ${p.command}` : p.name}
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
                      title={tr("查看全部 {count} 个执行引擎", "View all {count} runtimes", { count: externalProviders.length })}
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
                        <span className="pp-runtime-tile-name">{tr("更多引擎", "More runtimes")}</span>
                        <span className="pp-runtime-tile-sub">{tr("+{count} 个可选", "+{count} more", { count: overflowCount })}</span>
                      </span>
                    </button>
                  )}
                </div>
              )}
              {selectedProvider && isKeylineRuntime(selectedProvider) && (
                <KeylineAiAccess
                  provider={selectedProvider}
                  refreshing={discoveringRuntimes}
                  onRefresh={onDiscoverRuntimes}
                />
              )}
              {selectedProvider && !isKeylineRuntime(selectedProvider) && (
                <>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {selectedCapabilities.map((badge) => (
                        <span
                          key={badge.id}
                          title={badge.tooltip}
                          style={{
                            fontSize: 11,
                            padding: "2px 8px",
                            borderRadius: 999,
                            border: "1px solid var(--border-subtle, rgba(127,127,127,0.22))",
                            color: badge.supported ? "var(--ink)" : "var(--muted)",
                            opacity: badge.supported ? 0.92 : 0.72,
                          }}
                        >
                          {badge.supported ? "✓ " : "· "}{badge.label}
                        </span>
                      ))}
                    </div>
                    <div style={{ display: "inline-flex", gap: 6 }}>
                      {!selectedProvider.available && selectedCatalogEntry && (
                        <Button
                          variant="glass"
                          size="small"
                          type="button"
                          disabled={installJob?.status === "running"}
                          onClick={() => { void startQuickInstall(selectedCatalogEntry.preset); }}
                        >
                          {installJob?.status === "running" && installJob.preset === selectedCatalogEntry.preset
                            ? tr("正在安装…", "Installing…")
                            : tr("一键安装 {name}", "Install {name}", { name: selectedCatalogEntry.shortName })}
                        </Button>
                      )}
                      {selectedProvider.available && selectedCatalogEntry?.authSpec && (
                        <Button
                          variant="text"
                          size="small"
                          type="button"
                          disabled={loginJob?.status === "running"}
                          onClick={() => { void startQuickLogin(selectedProvider); }}
                        >
                          {loginJob?.status === "running" ? tr("登录中…", "Signing in…") : tr("检查 / 登录账号", "Check / Sign in")}
                        </Button>
                      )}
                    </div>
                  </div>
                  {!providerSupportsMcp(selectedProvider) && (
                    <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
                      {tr(
                        "提示：{provider} 暂不支持 MCP 注入，外部 MCP 和扩展工具会受限；如需完整能力建议选 Codex / Claude Code / OpenCode / DeepSeek Harness。",
                        "Note: {provider} does not yet support MCP injection, which limits external MCP servers and Micro-Tools. For full capabilities, consider Codex, Claude Code, OpenCode, or DeepSeek Harness.",
                        { provider: providerDisplayLabel(selectedProvider) },
                      )}
                    </div>
                  )}
                </>
              )}
              {selectedProvider && (
                <RuntimeModelSelect
                  provider={selectedProvider}
                  value={activeModel}
                  onStaleModel={setStaleModel}
                  statusHint={!selectedProvider.available ? tr("未安装 — 请先一键安装或切换已就绪引擎", "Not installed — install it first or switch to a ready runtime") : undefined}
                  statusTone={!selectedProvider.available ? "warn" : undefined}
                  onChange={(nextModel) => {
                    setModelByProvider((prev) => ({ ...prev, [selectedProvider.id]: nextModel }));
                  }}
                />
              )}
              {externalProviders.every(isKeylineRuntime) && (
                <details className="kl-ai-other-engines" open={externalProviders.length === 0}>
                  <summary>{tr("安装其他引擎", "Install other runtimes")}</summary>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                    {FIRST_USE_TOOLS.map((entry) => {
                      const installingThis = installJob?.status === "running" && installJob.preset === entry.preset;
                      return (
                        <div
                          key={entry.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            padding: "8px 10px",
                            borderRadius: 10,
                            border: "1px solid var(--border-subtle, rgba(127,127,127,0.18))",
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{entry.shortName}</div>
                            <div style={{ fontSize: 11, color: "var(--muted)" }}>
                              {entry.vendor} · {entry.supportsMcp ? tr("支持 MCP", "MCP supported") : tr("基础模式", "Basic mode")}
                            </div>
                          </div>
                          <Button
                            variant="glass"
                            size="small"
                            type="button"
                            disabled={installJob?.status === "running"}
                            onClick={() => { void startQuickInstall(entry.preset); }}
                          >
                            {installingThis ? tr("安装中…", "Installing…") : tr("一键安装", "Install")}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </details>
              )}
              {installJob && (
                <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 10, fontSize: 12, background: "var(--surface-soft, rgba(127,127,127,0.08))" }}>
                  <strong>{installJob.name}</strong>{tr("：", ": ")}
                  {installJob.status === "running"
                    ? tr("正在安装… {log}", "Installing… {log}", { log: installJob.logs.at(-1) ?? "" })
                    : installJob.status === "succeeded"
                      ? tr("安装完成{version}，已可立即使用", "Installation complete{version} and ready to use", {
                          version: installJob.detectedVersion ? ` (${installJob.detectedVersion})` : "",
                        })
                      : tr("安装失败：{error}", "Installation failed: {error}", {
                          error: installJob.error || tr("请检查网络后重试", "Check your connection and try again"),
                        })}
                </div>
              )}
              {loginJob && (
                <div style={{ marginTop: 6, padding: "8px 10px", borderRadius: 10, fontSize: 12, background: "var(--surface-soft, rgba(127,127,127,0.08))" }}>
                  <strong>{tr("{name} 登录", "{name} Sign-in", { name: loginJob.name })}</strong>{tr("：", ": ")}
                  {loginJob.status === "running"
                    ? (loginJob.deviceCode
                      ? tr("验证码 {code}，请在打开的浏览器中完成授权…", "Code {code} — please complete authorization in the opened browser…", { code: loginJob.deviceCode })
                      : tr("等待授权完成…", "Waiting for authorization…"))
                    : loginJob.status === "succeeded"
                      ? tr("账号授权已完成", "Account authorized")
                      : (loginJob.error || tr("请在终端执行登录命令后重试", "Please run the login command in your terminal and try again"))}
                </div>
              )}
              {lifecycleError && <div className="pp-onboard-error" role="alert">{lifecycleError}</div>}
            </div>

            {error && (
              <div className="pp-onboard-error" role="alert">{error}</div>
            )}

            <div className="pp-onboard-actions">
              <span className="pp-onboard-footer-note">
                {tr("创建后可随时新建空间沉淀长期上下文", "You can create Spaces for long-term context anytime")}
              </span>
              <button
                type="submit"
                className="pp-onboard-primary-btn"
                disabled={!name.trim() || !selectedReady || submitting}
              >
                {submitting
                  ? tr("正在创建…", "Creating…")
                  : !selectedReady
                    ? mustReselectModel ? tr("请重新选择模型", "Choose another model") : tr("请先选择可用引擎", "Select an available runtime first")
                    : tr("创建并开始对话 →", "Create & start chatting →")}
              </button>
            </div>
          </form>
        </div>
      </div>

      {enginePickerOpen && (
        <RuntimeEnginePickerModal
          open
          providers={externalProviders}
          selectedId={selectedProvider?.id ?? providerId}
          discoveringRuntimes={discoveringRuntimes}
          onDiscoverRuntimes={onDiscoverRuntimes}
          onSelect={(nextId) => setProviderId(nextId)}
          onClose={() => setEnginePickerOpen(false)}
        />
      )}
    </div>
  );
}

/* ============================================================================
   3. Sidebar Organization Switcher (Paperclip / Linear Minimalist Popover)
   ============================================================================ */

function ComputerMenuItems({ menu, onClose }: { menu: WorkspaceComputerMenu; onClose: () => void }) {
  const { tr, formatDateTime } = useI18n();
  const onlineCount = menu.onlineCount ?? menu.options.filter(d => d.online).length;
  const allSelected = menu.activeId === ALL_WORKSTATIONS_ID;
  return (
    <>
      <div className="pp-org-popover-head">{tr("我的电脑", "My computers")}</div>
      <div className="pp-org-popover-list">
        {menu.supportsAllOption && menu.options.length > 1 && (
          <button
            type="button"
            key={ALL_WORKSTATIONS_ID}
            role="menuitemradio"
            className="pp-org-popover-item"
            data-computer-id={ALL_WORKSTATIONS_ID}
            data-active={allSelected || undefined}
            aria-checked={allSelected}
            onClick={() => {
              onClose();
              if (!allSelected) menu.select(ALL_WORKSTATIONS_ID);
            }}
          >
            <span className="kl-workstation-dot" data-online={onlineCount > 0} aria-hidden="true" />
            <span className="pp-org-popover-copy">
              <span className="pp-org-popover-name">{tr("全部设备", "All computers")}</span>
              <span className="pp-org-popover-meta">
                {tr("{online}/{total} 台在线 · 默认聚合", "{online}/{total} online · Aggregated", {
                  online: onlineCount,
                  total: menu.options.length,
                })}
              </span>
            </span>
            {allSelected && <span className="pp-org-check" aria-hidden="true">✓</span>}
          </button>
        )}
        {menu.options.map(device => {
          const selected = device.deviceId === menu.activeId;
          const displayName = deviceDisplayName(device);
          const duplicate = menu.options.some(other => other.deviceId !== device.deviceId && deviceDisplayName(other) === displayName);
          const local = device.deviceId === menu.localId && menu.localStatus;
          const status = [
            local && tr("本机", "This computer"),
            local === "signed-out" ? tr("未登录", "Signed out")
              : local === "local" ? null
              : local ? formatCloudWsStatusLabel(local)
              : device.online ? tr("在线", "Online") : tr("离线", "Offline"),
            duplicate && device.deviceId.slice(-4),
            device.remark && device.name,
            !device.online && device.lastSeenAt > 0 && tr("最后在线 {time}", "Last online {time}", {
              time: formatDateTime(device.lastSeenAt, { dateStyle: "short", timeStyle: "short" }),
            }),
            menu.approvalDeviceIds.has(device.deviceId) && tr("有待审批", "Pending approval"),
          ].filter(Boolean).join(" · ");
          return (
            <button
              type="button" key={device.deviceId} role="menuitemradio"
              className="pp-org-popover-item" data-computer-id={device.deviceId}
              data-active={selected || undefined} aria-checked={selected} title={device.remark ? `${displayName} · ${device.name}` : displayName}
              onClick={() => {
                onClose();
                if (!selected) menu.select(device.deviceId);
              }}
            >
              <span className="kl-workstation-dot" data-online={device.online} aria-hidden="true" />
              <span className="pp-org-popover-copy">
                <span className="pp-org-popover-name">{displayName}</span>
                <span className="pp-org-popover-meta">{status}</span>
              </span>
              {selected && <span className="pp-org-check" aria-hidden="true">✓</span>}
            </button>
          );
        })}
      </div>
    </>
  );
}

export function OrgSwitcher({
  computerMenu,
  onManageComputers,
  onSignIn,
  sessionEndedReason,
  organizations,
  activeOrg,
  open,
  onOpenChange,
  onSelectOrg,
  onWorkspaceSettings,
  popoverPlacement = "down",
  triggerVariant = "default",
}: {
  computerMenu: WorkspaceComputerMenu;
  onManageComputers?: () => void;
  onSignIn?: () => void;
  sessionEndedReason?: string;
  organizations: Organization[];
  activeOrg?: Organization;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectOrg: (orgId: string) => void;
  onWorkspaceSettings: () => void;
  popoverPlacement?: "down" | "up";
  triggerVariant?: "default" | "icon";
}) {
  const { tr } = useI18n();
  const [openError, setOpenError] = useState("");
  const isAll = computerMenu.activeId === ALL_WORKSTATIONS_ID;
  const current = isAll ? undefined : computerMenu.options.find(d => d.deviceId === computerMenu.activeId);
  const local = Boolean(current && current.deviceId === computerMenu.localId);
  const signedOutLocal = computerMenu.localStatus === "signed-out";
  const expiredSignIn = signedOutLocal && Boolean(sessionEndedReason?.trim());
  const onlineCount = computerMenu.onlineCount ?? computerMenu.options.filter(d => d.online).length;
  const showWorkspaces = !isAll && organizations.length > 1 && (local || Boolean(current?.online));
  const hasOtherRequests = isAll
    ? computerMenu.options.some(device => computerMenu.approvalDeviceIds.has(device.deviceId))
    : computerMenu.options.some(device =>
        device.deviceId !== current?.deviceId && computerMenu.approvalDeviceIds.has(device.deviceId));
  const computerLabel = isAll
    ? tr("全部设备 · {online}/{total} 台在线", "All computers · {online}/{total} online", {
        online: onlineCount,
        total: computerMenu.options.length,
      })
    : current
      ? expiredSignIn
        ? tr("当前电脑 · {name}（登录已失效）", "Current computer · {name} (Sign-in expired)", { name: deviceDisplayName(current) })
        : computerMenu.options.length === 1
          ? tr("当前电脑 · {name}", "Current computer · {name}", { name: deviceDisplayName(current) })
          : tr("切换电脑 · {name}", "Switch computer · {name}", { name: deviceDisplayName(current) })
      : tr("选择电脑", "Choose a computer");
  const triggerText = isAll
    ? tr("全部设备", "All computers")
    : (computerMenu.shortName || computerLabel);
  const triggerOnline = isAll ? onlineCount > 0 : current?.online;
  const isRemoteSelected = Boolean(current && !local);
  const isAllOffline = isAll && onlineCount === 0 && computerMenu.options.length > 0;
  const isCurrentOffline = Boolean(
    current
    && !current.online
    && (!local || (computerMenu.localStatus !== "signed-out" && computerMenu.localStatus !== "local")),
  );
  const isAttentionState = isRemoteSelected || hasOtherRequests || expiredSignIn || isCurrentOffline || isAllOffline;
  const triggerAriaLabel = [
    computerLabel,
    showWorkspaces && activeOrg?.name,
    hasOtherRequests && tr("其他电脑有待审批请求", "Pending requests on other computers"),
  ].filter(Boolean).join(" · ");
  const isIconTrigger = triggerVariant === "icon";
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [upPopoverGeometry, setUpPopoverGeometry] = useState<{ maxHeight?: number; left?: number; width?: number } | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open || popoverPlacement !== "up") {
      setUpPopoverGeometry(undefined);
      return;
    }
    const measure = () => {
      const triggerEl = wrapRef.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      const deskEl = triggerEl.closest(".pp-desk");
      const topBoundary = deskEl ? Math.max(0, deskEl.getBoundingClientRect().top) : 0;
      const available = Math.floor(rect.top - topBoundary - 16);
      const next: { maxHeight?: number; left?: number; width?: number } = {
        maxHeight: Math.max(80, available),
      };
      if (isIconTrigger) {
        const popoverWidth = Math.min(260, Math.max(180, Math.floor(window.innerWidth - 20)));
        const sidebarEl = triggerEl.closest(".pp-sidebar");
        const minLeft = sidebarEl ? Math.max(10, Math.round(sidebarEl.getBoundingClientRect().left + 10)) : 10;
        const maxLeft = Math.max(10, Math.floor(window.innerWidth - popoverWidth - 10));
        const desiredLeft = Math.round(rect.right - popoverWidth);
        const clampedLeft = Math.min(maxLeft, Math.max(minLeft, desiredLeft));
        next.left = clampedLeft - Math.round(rect.left);
        next.width = popoverWidth;
      }
      setUpPopoverGeometry(next);
    };
    measure();
    window.addEventListener("resize", measure);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && wrapRef.current) {
      ro = new ResizeObserver(measure);
      ro.observe(wrapRef.current);
      const sidebarEl = wrapRef.current.closest(".pp-sidebar");
      if (sidebarEl) ro.observe(sidebarEl);
    }
    return () => {
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [open, popoverPlacement, isIconTrigger]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
        triggerBtnRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const popoverStyle = popoverPlacement === "up" && upPopoverGeometry
    ? {
        ...(upPopoverGeometry.maxHeight ? { maxHeight: `${upPopoverGeometry.maxHeight}px` } : {}),
        ...(upPopoverGeometry.left !== undefined ? { left: `${upPopoverGeometry.left}px` } : {}),
        ...(upPopoverGeometry.width !== undefined ? { width: `${upPopoverGeometry.width}px` } : {}),
      }
    : undefined;

  return (
    <div
      className="pp-org-switcher"
      data-placement={popoverPlacement}
      data-variant={isIconTrigger ? "icon" : undefined}
      data-open={open || undefined}
      ref={wrapRef}
    >
      {isIconTrigger ? (
        <Tooltip
          content={triggerAriaLabel}
          placement={popoverPlacement === "up" ? "up" : "down"}
          renderAnchor={(anchorProps) => (
            <button
              {...anchorProps}
              ref={triggerBtnRef}
              type="button"
              className="pp-org-switcher-btn"
              aria-haspopup="menu"
              aria-expanded={open}
              data-computer-switcher="true"
              data-remote={isRemoteSelected || undefined}
              data-attention={isAttentionState || undefined}
              aria-label={triggerAriaLabel}
              onClick={() => onOpenChange(!open)}
            >
              <svg
                className="pp-org-switcher-device-icon"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2.5" y="3.5" width="19" height="13" rx="2.2" />
                <path d="M8.5 20.5h7" />
                <path d="M12 16.5v4" />
              </svg>
              {(current || isAll) && (
                <span
                  className="kl-workstation-dot"
                  data-online={triggerOnline}
                  data-expired={expiredSignIn || undefined}
                  data-request={hasOtherRequests || undefined}
                  aria-hidden="true"
                />
              )}
            </button>
          )}
        />
      ) : (
        <button
          ref={triggerBtnRef}
          type="button"
          className="pp-org-switcher-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          data-computer-switcher="true"
          data-remote={isRemoteSelected || undefined}
          data-attention={isAttentionState || undefined}
          aria-label={triggerAriaLabel}
          title={computerLabel}
          onClick={() => onOpenChange(!open)}
        >
          {(current || isAll) && (
            <span
              className="kl-workstation-dot"
              data-online={triggerOnline}
              data-expired={expiredSignIn || undefined}
              aria-hidden="true"
            />
          )}
          <span className="pp-org-switcher-name">
            {triggerText}
            {showWorkspaces && activeOrg && <span className="kl-workstation-org"> · {activeOrg.name}</span>}
          </span>
          {hasOtherRequests && <span className="kl-workstation-request" aria-hidden="true" />}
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
      )}

      {open && (
        <div
          className="pp-org-popover"
          role="menu"
          aria-label={computerLabel}
          style={popoverStyle}
        >
          <ComputerMenuItems menu={computerMenu} onClose={() => onOpenChange(false)} />
          {signedOutLocal && onSignIn && (
            <>
              <div className="pp-org-popover-sep" />
              <button
                type="button"
                role="menuitem"
                className={`pp-org-popover-signin${expiredSignIn ? " is-expired" : ""}`}
                onClick={() => {
                  onOpenChange(false);
                  onSignIn();
                }}
              >
                <span className="pp-org-popover-signin-icon" aria-hidden="true">
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9.8 2.8h2.5A1.5 1.5 0 0 1 13.8 4.3v7.4a1.5 1.5 0 0 1-1.5 1.5H9.8" />
                    <path d="M6.6 11.2 9.8 8 6.6 4.8" />
                    <path d="M9.6 8H2.2" />
                  </svg>
                </span>
                <span className="pp-org-popover-copy">
                  <span className="pp-org-popover-signin-title">
                    {expiredSignIn
                      ? tr("重新登录以恢复远程访问", "Sign in again for remote access")
                      : tr("登录开启远程访问", "Sign in for remote access")}
                  </span>
                  <span className="pp-org-popover-meta">
                    {expiredSignIn
                      ? tr("上次登录已失效，点击重新验证", "Previous sign-in ended · Click to reconnect")
                      : tr("从手机或其他电脑访问本机并审批", "Access this computer from mobile or another device")}
                  </span>
                </span>
                <span className="pp-org-popover-signin-arrow" aria-hidden="true">›</span>
              </button>
            </>
          )}
          {showWorkspaces && <>
            <div className="pp-org-popover-sep" />
            <div className="pp-org-popover-head">{current && !local
              ? tr("「{name}」的工作区", "Workspaces on {name}", { name: deviceDisplayName(current) })
              : tr("本机工作区", "Local workspaces")}</div>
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
                        {formatPartnerCount(org.memberCount ?? 0, tr)}
                        {(org.activeMatterCount ?? 0) > 0
                          ? tr(" · {count} 进行中", " · {count} in progress", { count: org.activeMatterCount })
                          : ""}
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
                  onWorkspaceSettings();
                }}
              >
                {tr("工作区设置", "Workspace settings")}
              </button>
            )}
          </>}
          {computerMenu.openInBrowser && <>
            <button type="button" role="menuitem" className="pp-org-popover-action" onClick={() => {
              setOpenError("");
              void computerMenu.openInBrowser?.().then(() => onOpenChange(false)).catch(() =>
                setOpenError(tr("无法打开网页工作台。", "Could not open the web workspace.")));
            }}>
              {tr("在网页打开", "Open in browser")}
            </button>
            {openError && <div role="alert" className="pp-org-popover-meta">{openError}</div>}
          </>}
          {onManageComputers && !(signedOutLocal && onSignIn) && <>
            <div className="pp-org-popover-sep" />
            <button type="button" role="menuitem" className="pp-org-popover-action"
              onClick={() => { onOpenChange(false); onManageComputers(); }}>
              {tr("管理设备", "Manage devices")}
            </button>
          </>}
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
  const { tr, isEn } = useI18n();
  const [name, setName] = useState("");
  const [mission, setMission] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[0].hex);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmNameInput, setConfirmNameInput] = useState("");
  const [saving, setSaving] = useState(false);
  const confirmInputRef = useRef<HTMLInputElement | null>(null);
  const confirmIme = useImeCompositionGuard();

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
        title={tr("管理工作区", "Manage workspace")}
        description={tr(
          "编辑工作区名称与使命，查看工作空间目录，或永久删除该工作区。",
          "Edit workspace name and mission, inspect its workspace folder, or permanently delete it.",
        )}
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
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="pp-onboard-primary-btn pp-org-save-btn"
              disabled={!name.trim() || saving}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? tr("保存中…", "Saving…") : tr("保存修改", "Save changes")}
            </button>
          </div>
        )}
      >
        <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-edit-org-name">{tr("工作区名称", "Workspace name")}</label>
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
            {name.trim() && name.trim() !== organization.name && (
              <span className="pp-onboard-optional" style={{ marginTop: 6, display: "block" }}>
                {isEn ? (
                  <>
                    After saving, <code>{"{{org_name}}"}</code> and references to "{organization.name}" in Partner prompts will stay synced automatically.
                  </>
                ) : (
                  <>
                    保存后，工作区内伙伴提示词中的 <code>{"{{org_name}}"}</code> 及原工作区名「{organization.name}」引用将自动保持同步。
                  </>
                )}
              </span>
            )}
            <div className="pp-onboard-swatches" role="radiogroup" aria-label={tr("工作区色标", "Workspace color")}>
              {ORG_COLORS.map((swatch) => {
                const swatchLabel = tr(swatch.label, swatch.labelEn);
                return (
                  <Tooltip key={swatch.hex} content={swatchLabel} placement="up" delay="instant" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      role="radio"
                      aria-checked={color === swatch.hex}
                      aria-label={swatchLabel}
                      className="pp-swatch-dot"
                      data-selected={color === swatch.hex || undefined}
                      onClick={() => setColor(swatch.hex)}
                    >
                      <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                    </button>
                  )} />
                );
              })}
            </div>
          </div>

          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-edit-org-mission">{tr("工作区使命与目标", "Mission & goals")}</label>
            <textarea
              id="pp-edit-org-mission"
              className="pp-onboard-textarea"
              rows={2}
              value={mission}
              maxLength={2000}
              placeholder={tr(
                "你的 AI 伙伴会将这段目标作为长期共同上下文…",
                "Your AI Partner will keep these goals as shared long-term context…",
              )}
              onChange={(e) => setMission(e.target.value)}
            />
          </div>

          {organization.workspaceDir && (
            <div className="pp-onboard-field">
              <span className="pp-onboard-label">
                {tr("工作空间目录", "Workspace folder")}
                <span className="pp-onboard-optional">
                  {tr("共享文档与伙伴工位 · 内部状态独立存储", "Shared files & Partner workspaces · internal state stored separately")}
                </span>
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
                    {revealInFileManagerLabel()} ›
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="pp-org-danger-zone">
            <div className="pp-org-danger-row">
              <div className="pp-org-danger-copy">
                <span className="pp-org-danger-title">{tr("删除此工作区", "Delete this workspace")}</span>
                <span className="pp-org-danger-sub">
                  {tr("一并清空全部对话、任务、伙伴与本地目录", "Permanently removes all chats, tasks, Partners, and local files")}
                </span>
              </div>
              <button
                type="button"
                className="pp-org-danger-outline-btn"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                {tr("删除工作区", "Delete workspace")}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        open={open && confirmDelete}
        className="pp-org-modal pp-org-modal-confirm"
        title={tr("永久删除「{name}」？", "Permanently delete \"{name}\"?", { name: organization.name })}
        description={(
          isEn ? (
            <>
              This action cannot be undone. The Partner config, Spaces, chats, tasks, internal records, and the managed workspace folder below{" "}
              <span className="pp-org-danger-em">will be permanently deleted</span>.
            </>
          ) : (
            <>
              此操作不可撤销。该工作区的伙伴配置、空间、对话、任务、内部存储记录以及下方托管工作空间目录
              <span className="pp-org-danger-em">将一并永久删除</span>
              。
            </>
          )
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
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="pp-org-danger-btn pp-org-danger-btn-lg"
              disabled={!deleteNameMatched || saving}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {saving ? tr("正在清理…", "Deleting…") : tr("确认永久删除", "Delete permanently")}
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
                  {revealInFileManagerLabel()} ›
                </button>
              )}
            </div>
          )}

          <div className="pp-onboard-field">
            <label className="pp-onboard-label pp-org-confirm-label" htmlFor="pp-delete-org-confirm-input">
              <span>{tr("请输入工作区名称", "Type the workspace name")}</span>
              <span className="pp-org-confirm-target">{organization.name}</span>
              <span>{tr("以确认删除", "to confirm deletion")}</span>
            </label>
            <input
              id="pp-delete-org-confirm-input"
              ref={confirmInputRef}
              type="text"
              autoComplete="off"
              spellCheck={false}
              className="pp-onboard-input pp-org-confirm-input"
              value={confirmNameInput}
              placeholder={tr("输入「{name}」", "Type \"{name}\"", { name: organization.name })}
              onChange={(e) => setConfirmNameInput(e.target.value)}
              onCompositionStart={confirmIme.onCompositionStart}
              onCompositionEnd={confirmIme.onCompositionEnd}
              onBlur={confirmIme.onBlur}
              onKeyDown={(e) => {
                if (confirmIme.shouldIgnoreKeyDown(e, { keys: ["Enter"] })) {
                  if (e.key === "Enter" && !e.defaultPrevented && !confirmIme.isComposing(e)) {
                    e.preventDefault();
                  }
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
