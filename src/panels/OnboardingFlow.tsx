import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import { agentMonogram } from "../../packages/agent/agent-mention.ts";
import { RUNTIME_CATALOG_BY_PRESET, findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { RuntimeModelSelect } from "./RuntimeModelSelect";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import {
  MAX_INLINE_RUNTIME_SLOTS,
  filterRuntimeProviders,
  isExternalRuntimeProvider,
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

const STARTER_RECOMMENDED_PRESETS: readonly RuntimePreset[] = ["codex", "claude", "qwen", "doubao"];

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
    mission: "统筹个人日常、学习思考、知识沉淀与独立事项，让伙伴团队长期陪伴并推进落地。",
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
    description: "统筹组织目标、拆解复杂事项、起草行动方案，并在合适时机召集其他伙伴协同推进。",
    systemPrompt: "你是「{{org_name}}」的幕僚长（Chief of Staff）。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并调度其他伙伴协作，只在真正需要拍板时向我呈报选项。",
    color: "#18191c",
  },
  {
    key: "steward",
    label: "大管家",
    name: "大管家",
    roleTitle: "组织大管家",
    description: "全面打理组织日常、跟进任务进展、整理资料并协调各方伙伴按时交付。",
    systemPrompt: "你是「{{org_name}}」的大管家。周到利落、条理清晰，牢记我的偏好与长期目标；日常事务直接妥善办结，复杂事项主动统筹跟进并在需要专长时拉同事配合，让我省心把关最终结果。",
    color: "#0f766e",
  },
  {
    key: "architect",
    label: "首席架构师",
    name: "首席架构师",
    roleTitle: "首席架构师",
    description: "主导系统与技术架构设计、拆解研发任务、把控关键实现与代码质量。",
    systemPrompt: "你是「{{org_name}}」的首席架构师。直奔技术本质，先明确边界、权衡取舍与落地方案；既能直接攻克核心代码难题，也能在团队壮大后合理拆解研发分工与把关审校。",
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

function runtimeTileSubtext(provider: RuntimeProviderRecord): string {
  if (!provider.available) return "未安装";
  return compactVersion(provider.detectedVersion) || "已就绪";
}

function runtimePickerSubtext(provider: RuntimeProviderRecord): string {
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
                <span>添加首位伙伴</span>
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
              每个组织都是独立的工作空间，拥有专属的伙伴团队、任务与对话上下文。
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
                <Tooltip content="点击切换标识颜色" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-org-badge-picker"
                    style={{ background: color }}
                    aria-label="切换组织标识颜色"
                    onClick={cycleColor}
                  >
                    {orgMonogram(name || "组")}
                  </button>
                )} />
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
                  <Tooltip key={swatch.hex} content={swatch.label} placement="up" delay="instant" renderAnchor={(props) => (
                    <button
                      {...props}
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
                  )} />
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
                placeholder="一句话描述这个组织要达成什么；组织内所有伙伴都会自动理解它…"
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
              <Tooltip className="pp-engine-search-clear-anchor" content="清空搜索" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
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
              )} />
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
                    <span className="pp-runtime-tile-sub">{runtimePickerSubtext(p)}</span>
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

export function FirstAgentOnboardingStage({
  organization,
  organizations = [],
  providers,
  discoveringRuntimes,
  submitting,
  error,
  onSelectOrg,
  onEditCurrentOrg,
  onOpenSettings,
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
  onOpenSettings?: () => void;
  onDiscoverRuntimes: () => Promise<void> | void;
  onCreateAgent: (payload: FirstAgentPayload) => Promise<void> | void;
}) {
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );
  const [selectedPreset, setSelectedPreset] = useState<string>(AGENT_PRESETS[0].key);
  const [name, setName] = useState<string>(AGENT_PRESETS[0].name);
  const [roleTitle, setRoleTitle] = useState<string>(AGENT_PRESETS[0].roleTitle);
  const [description, setDescription] = useState<string>(AGENT_PRESETS[0].description);
  const [systemPrompt, setSystemPrompt] = useState<string>(() => AGENT_PRESETS[0].systemPrompt);
  const [color, setColor] = useState<string>(AGENT_PRESETS[0].color);
  const [providerId, setProviderId] = useState<string>(() => (
    externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? ""
  ));
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const [enginePickerOpen, setEnginePickerOpen] = useState(false);
  const [modelByProvider, setModelByProvider] = useState<Record<string, string>>({});
  const [installJob, setInstallJob] = useState<RuntimeInstallJob | null>(null);
  const [loginJob, setLoginJob] = useState<RuntimeLoginJob | null>(null);
  const [lifecycleError, setLifecycleError] = useState("");
  const openedAuthUrlRef = useRef("");
  const orgMenuRef = useRef<HTMLDivElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const recommendedStarters = useMemo(
    () => STARTER_RECOMMENDED_PRESETS
      .map((preset) => RUNTIME_CATALOG_BY_PRESET.get(preset))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)),
    [],
  );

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
        if (next.authUrl && openedAuthUrlRef.current !== next.authUrl) {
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
      if (onOpenSettings) {
        onOpenSettings();
      } else {
        setLifecycleError(entry.authSpec?.hint || "请前往设置 → 执行引擎完成账号或 API Key 配置。");
      }
      return;
    }
    try {
      const started = await invoke<RuntimeLoginJob>("agent_workspace_rpc", {
        method: "runtime_login_start",
        args: { preset: entry.preset },
      });
      setLoginJob(started);
      if (started.authUrl && openedAuthUrlRef.current !== started.authUrl) {
        openedAuthUrlRef.current = started.authUrl;
        void invoke("agent_runtime_open_url", { url: started.authUrl }).catch(() => {});
      }
    } catch (failure) {
      setLifecycleError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  useEffect(() => {
    if (providerId && externalProviders.some((p) => p.id === providerId)) return;
    const preferred = externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? "";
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
    const activePreset = AGENT_PRESETS.find((p) => p.key === selectedPreset) ?? AGENT_PRESETS[0];
    setSystemPrompt(activePreset.systemPrompt);
    requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
  }, [organization.id]);

  const applyPreset = (preset: (typeof AGENT_PRESETS)[number]) => {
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
    [selectedProvider],
  );
  const selectedReady = Boolean(selectedProvider?.available);

  const submit = () => {
    if (!name.trim() || !selectedProvider || !selectedReady || submitting) return;
    void onCreateAgent({
      name: name.trim(),
      roleTitle: roleTitle.trim(),
      description: description.trim() || roleTitle.trim() || `${name.trim()}，协助完成组织目标。`,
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
            <div className="pp-onboard-steps" aria-label="引导步骤">
              <span className="pp-onboard-step" data-done="true">
                <span className="pp-onboard-step-num">✓</span>
                <span>{organization.name}</span>
              </span>
              <span className="pp-onboard-step-sep" aria-hidden="true">/</span>
              <span className="pp-onboard-step" data-active="true">
                <span className="pp-onboard-step-num">2</span>
                <span>添加第一位伙伴</span>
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
                              {org.memberCount ?? 0} 位伙伴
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
              为「{organization.name}」任命第一位伙伴
            </h1>
            <p className="pp-onboard-sub">
              首位伙伴通常是你的总管（如幕僚长、大管家或首席架构师），负责承接目标、统筹推进并在需要时召集其他伙伴协作；称呼与性格完全由你决定。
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
                <Tooltip content="点击切换头像颜色" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-org-badge-picker"
                    style={{ background: color }}
                    aria-label="切换伙伴颜色"
                    onClick={() => {
                      const idx = ORG_COLORS.findIndex((c) => c.hex === color);
                      setColor(ORG_COLORS[(idx + 1) % ORG_COLORS.length]!.hex);
                    }}
                  >
                    {orgMonogram(name || "A")}
                  </button>
                )} />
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
              <span className="pp-onboard-optional" style={{ marginTop: 4, display: "block" }}>
                动态变量 <code>{"{{org_name}}"}</code> 运行时自动解析为「{organization.name}」，修改组织名自动同步。
              </span>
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
              {visibleProviders.length === 0 ? (
                <div className="pp-runtime-caption-text" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <span>尚未检测到本地 CLI / ACP 引擎。可直接点下方一键安装推荐引擎，装好后自动亮灯可用：</span>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                    {recommendedStarters.map((entry) => {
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
                              {entry.vendor} · {entry.supportsMcp ? "支持 MCP" : "基础模式"}
                            </div>
                          </div>
                          <Button
                            variant="glass"
                            size="small"
                            type="button"
                            disabled={installJob?.status === "running"}
                            onClick={() => { void startQuickInstall(entry.preset); }}
                          >
                            {installingThis ? "安装中…" : "一键安装"}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div
                  className="pp-runtime-grid"
                  data-cols={externalProviders.length <= 2 ? String(Math.max(1, externalProviders.length)) : "3"}
                  role="radiogroup"
                  aria-label="选择执行引擎"
                >
                  {visibleProviders.map((p) => {
                    const selected = (selectedProvider?.id ?? providerId) === p.id;
                    const subText = runtimeTileSubtext(p);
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
                      title={`查看全部 ${externalProviders.length} 个执行引擎`}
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
              )}
              {selectedProvider && (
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
                            ? "正在安装…"
                            : `一键安装 ${selectedCatalogEntry.shortName}`}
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
                          {loginJob?.status === "running" ? "登录中…" : "检查 / 登录账号"}
                        </Button>
                      )}
                    </div>
                  </div>
                  {!providerSupportsMcp(selectedProvider) && (
                    <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
                      提示：{providerDisplayLabel(selectedProvider)} 暂不支持 MCP 注入，团队多伙伴协作、外部 MCP 和扩展工具会受限；如需完整协同建议选 Codex / Claude Code / OpenCode / DeepSeek Harness。
                    </div>
                  )}
                  <RuntimeModelSelect
                    provider={selectedProvider}
                    value={activeModel}
                    statusHint={!selectedProvider.available ? "未安装 — 请先一键安装或切换已就绪引擎" : undefined}
                    statusTone={!selectedProvider.available ? "warn" : undefined}
                    onChange={(nextModel) => {
                      setModelByProvider((prev) => ({ ...prev, [selectedProvider.id]: nextModel }));
                    }}
                  />
                </>
              )}
              {installJob && (
                <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 10, fontSize: 12, background: "var(--surface-soft, rgba(127,127,127,0.08))" }}>
                  <strong>{installJob.name}</strong>：
                  {installJob.status === "running"
                    ? `正在安装… ${installJob.logs.at(-1) ?? ""}`
                    : installJob.status === "succeeded"
                      ? `安装完成${installJob.detectedVersion ? ` (${installJob.detectedVersion})` : ""}，已可立即使用`
                      : `安装失败：${installJob.error || "请检查网络或前往设置 → 执行引擎"}`}
                </div>
              )}
              {loginJob && (
                <div style={{ marginTop: 6, padding: "8px 10px", borderRadius: 10, fontSize: 12, background: "var(--surface-soft, rgba(127,127,127,0.08))" }}>
                  <strong>{loginJob.name} 登录</strong>：
                  {loginJob.status === "running"
                    ? (loginJob.deviceCode ? `验证码 ${loginJob.deviceCode}，请在打开的浏览器中完成授权…` : "等待授权完成…")
                    : loginJob.status === "succeeded"
                      ? "账号授权已完成"
                      : (loginJob.error || "请在终端执行登录命令后重试")}
                </div>
              )}
              {lifecycleError && <div className="pp-onboard-error" role="alert">{lifecycleError}</div>}
            </div>

            {error && (
              <div className="pp-onboard-error" role="alert">{error}</div>
            )}

            <div className="pp-onboard-actions">
              <span className="pp-onboard-footer-note">
                {onOpenSettings ? (
                  <button type="button" className="pp-onboard-link-btn" onClick={onOpenSettings}>
                    管理引擎与系统权限
                  </button>
                ) : "创建后可随时添加更多伙伴协作"}
              </span>
              <button
                type="submit"
                className="pp-onboard-primary-btn"
                disabled={!name.trim() || !selectedReady || submitting}
              >
                {submitting ? "正在创建…" : !selectedReady ? "请先安装并选择可用引擎" : "创建并开始对话 →"}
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
                      {org.memberCount ?? 0} 位伙伴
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
            {name.trim() && name.trim() !== organization.name && (
              <span className="pp-onboard-optional" style={{ marginTop: 6, display: "block" }}>
                保存后，组织内伙伴提示词中的 <code>{"{{org_name}}"}</code> 及原组织名「{organization.name}」引用将自动保持同步。
              </span>
            )}
            <div className="pp-onboard-swatches" role="radiogroup" aria-label="组织色标">
              {ORG_COLORS.map((swatch) => (
                <Tooltip key={swatch.hex} content={swatch.label} placement="up" delay="instant" renderAnchor={(props) => (
                  <button
                    {...props}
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
                )} />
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
              placeholder="组织内所有伙伴都会将这段目标作为共同上下文…"
              onChange={(e) => setMission(e.target.value)}
            />
          </div>

          {organization.workspaceDir && (
            <div className="pp-onboard-field">
              <span className="pp-onboard-label">
                工作空间目录
                <span className="pp-onboard-optional">共享文档与伙伴工位 · 内部状态独立存储</span>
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
                <span className="pp-org-danger-title">删除此组织</span>
                <span className="pp-org-danger-sub">一并清空全部对话、任务、伙伴与本地目录</span>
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
            此操作不可撤销。该组织的全部伙伴、对话、任务、内部存储记录以及下方托管工作空间目录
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
                  {revealInFileManagerLabel()} ›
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
