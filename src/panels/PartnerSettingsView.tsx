import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, CapsuleSelect, Switch } from "../../packages/ui/index.js";
import type {
  AgentContextResource,
  AgentMemoryMode,
  AgentProfile,
  MatterSummary,
  RuntimeProviderRecord,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { DeskHeader } from "./DeskHeader";
import { agentCode, MATTER_PHASE_META } from "./PaperclipViews";
import { readAgentModelOverride, withAgentModelOverride } from "./runtime-provider-picker";
import { RuntimeModelSelect, type RuntimeModelAiContext } from "./RuntimeModelSelect";

const WORKSPACE_POLICY_LABELS: Record<WorkspacePolicy, string> = {
  isolated_dir: "安全隔离（自动）",
  git_worktree: "安全隔离（自动）",
  shared: "直接修改原目录",
};

const MEMORY_MODE_LABELS: Record<AgentMemoryMode, string> = {
  read_global_write_private: "读全局偏好 · 写私有记忆",
  private_only: "仅私有记忆",
  shared_global: "共享全局记忆",
};

const ALL_RESOURCES: AgentContextResource[] = ["text", "code", "image", "file", "url"];

interface PartnerPreset {
  id: string;
  label: string;
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  resources: AgentContextResource[];
}

const PARTNER_PRESETS: PartnerPreset[] = [
  {
    id: "blank",
    label: "空白自定义",
    name: "",
    roleTitle: "",
    description: "",
    systemPrompt: "",
    resources: ["text", "file"],
  },
  {
    id: "chief",
    label: "幕僚长",
    name: "幕僚长",
    roleTitle: "Chief of Staff",
    description: "统筹目标、拆解复杂事项、起草行动方案，并在合适时机召集其他伙伴协同推进。",
    systemPrompt: "你是本空间的幕僚长（Chief of Staff）。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并调度其他伙伴协作，只在真正需要确认时呈报选项。",
    resources: ["text", "file", "url"],
  },
  {
    id: "dev",
    label: "研发伙伴",
    name: "研发伙伴",
    roleTitle: "Software Engineer",
    description: "负责代码实现、报错排查、架构评审与自动化测试验证。",
    systemPrompt: "你是资深研发伙伴。动手前先核对现有代码与约束，改动保持最小且可验证，完成后说明改动要点与测试结果。",
    resources: ["code", "text", "file"],
  },
  {
    id: "writer",
    label: "写作伙伴",
    name: "写作伙伴",
    roleTitle: "Editorial & Strategy",
    description: "负责方案起草、调研提炼、汇报大纲与文字润色。",
    systemPrompt: "你是克制高效的写作与策略伙伴。结构清晰、结论先行、避免空话套话，按受众和场景调整语气与篇幅。",
    resources: ["text", "url", "file"],
  },
];

function runtimeShortLabel(provider?: RuntimeProviderRecord): string {
  if (!provider) return "内置模型";
  if (provider.kind === "builtin_api") return "内置模型";
  const base = provider.name.replace(/\s*CLI$/i, "").trim();
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  return ver ? `${base} ${ver}` : base;
}

interface PartnerDraft {
  name: string;
  roleTitle: string;
  description: string;
  providerId: string;
  cliModel: string;
  systemPrompt: string;
  workspacePolicy: WorkspacePolicy;
  memoryMode: AgentMemoryMode;
  defaultCwd: string;
  ruleEnabled: boolean;
  ruleResources: AgentContextResource[];
  ruleExtensions: string;
  ruleKeywords: string;
  ruleActionLabel: string;
  rulePromptTemplate: string;
}

function draftFromAgent(agent: AgentProfile, fallbackProviderId: string): PartnerDraft {
  return {
    name: agent.name,
    roleTitle: agent.roleTitle ?? "",
    description: agent.description ?? "",
    providerId: agent.runtimeProviderId || fallbackProviderId,
    cliModel: readAgentModelOverride(agent),
    systemPrompt: agent.systemPrompt ?? "",
    workspacePolicy: agent.workspacePolicy === "shared" ? "shared" : "isolated_dir",
    memoryMode: agent.memoryMode ?? "read_global_write_private",
    defaultCwd: agent.defaultCwd ?? "",
    ruleEnabled: agent.contextRules?.enabled !== false,
    ruleResources: [...(agent.contextRules?.resources ?? ["text"])],
    ruleExtensions: (agent.contextRules?.extensions ?? []).join(", "),
    ruleKeywords: (agent.contextRules?.keywords ?? []).join(", "),
    ruleActionLabel: agent.contextRules?.actionLabel ?? "",
    rulePromptTemplate: agent.contextRules?.promptTemplate ?? "",
  };
}

function emptyDraft(fallbackProviderId: string): PartnerDraft {
  return {
    name: "",
    roleTitle: "",
    description: "",
    providerId: fallbackProviderId,
    cliModel: "",
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    memoryMode: "read_global_write_private",
    defaultCwd: "",
    ruleEnabled: true,
    ruleResources: ["text", "file"],
    ruleExtensions: "",
    ruleKeywords: "",
    ruleActionLabel: "",
    rulePromptTemplate: "",
  };
}

function sameDraft(a: PartnerDraft, b: PartnerDraft): boolean {
  return (
    a.name === b.name
    && a.roleTitle === b.roleTitle
    && a.description === b.description
    && a.providerId === b.providerId
    && a.cliModel === b.cliModel
    && a.systemPrompt === b.systemPrompt
    && a.workspacePolicy === b.workspacePolicy
    && a.memoryMode === b.memoryMode
    && a.defaultCwd === b.defaultCwd
    && a.ruleEnabled === b.ruleEnabled
    && a.ruleExtensions === b.ruleExtensions
    && a.ruleKeywords === b.ruleKeywords
    && a.ruleActionLabel === b.ruleActionLabel
    && a.rulePromptTemplate === b.rulePromptTemplate
    && a.ruleResources.length === b.ruleResources.length
    && a.ruleResources.every((r, idx) => r === b.ruleResources[idx])
  );
}

export interface PartnerSavePayload {
  existing?: AgentProfile;
  draft: {
    name: string;
    roleTitle: string;
    description: string;
    runtimeProviderId: string;
    runtimeOverride?: Record<string, unknown>;
    defaultCwd?: string;
    workspacePolicy: WorkspacePolicy;
    memoryMode: AgentMemoryMode;
    systemPrompt: string;
    contextRules: {
      enabled: boolean;
      resources: AgentContextResource[];
      extensions?: string[];
      keywords?: string[];
      actionLabel?: string;
      promptTemplate?: string;
    };
  };
}

export interface PartnerSettingsViewProps {
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  matters: MatterSummary[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  aiSettings?: RuntimeModelAiContext | null;
  probingCli: boolean;
  cliFeedback: { tone: "success" | "error"; text: string } | null;
  startInCreateMode?: boolean;
  onCreateModeEntered?: () => void;
  onSaveAgent: (payload: PartnerSavePayload) => Promise<AgentProfile | undefined>;
  onArchiveAgent: (agentId: string) => Promise<void>;
  onDiscoverCli: () => Promise<void>;
  onOpenAgentChat: (agentId: string) => void;
  onOpenNewTask: (agentId: string) => void;
  onOpenMatterXray: (rootTaskId: string, tab?: "overview" | "dag" | "handoff") => void;
}

export function PartnerSettingsView({
  agents,
  providers,
  matters,
  activeRunCounts,
  aiSettings,
  probingCli,
  cliFeedback,
  startInCreateMode,
  onCreateModeEntered,
  onSaveAgent,
  onArchiveAgent,
  onDiscoverCli,
  onOpenAgentChat,
  onOpenNewTask,
  onOpenMatterXray,
}: PartnerSettingsViewProps) {
  const providersById = useMemo(
    () => new Map(providers.map((p) => [p.id, p])),
    [providers],
  );

  const defaultProviderId = useMemo(
    () => providers.find((p) => p.kind !== "builtin_api" && p.available)?.id
      ?? providers.find((p) => p.available)?.id
      ?? providers[0]?.id
      ?? "builtin-api",
    [providers],
  );

  const [selectedId, setSelectedId] = useState<string>(() => agents[0]?.id ?? "");
  const [creating, setCreating] = useState<boolean>(() => Boolean(startInCreateMode) || agents.length === 0);
  const [activePresetId, setActivePresetId] = useState<string>("blank");
  const [searchQuery, setSearchQuery] = useState("");
  const [draft, setDraft] = useState<PartnerDraft>(() => (
    !startInCreateMode && agents[0] ? draftFromAgent(agents[0], defaultProviderId) : emptyDraft(defaultProviderId)
  ));
  const [advancedRulesOpen, setAdvancedRulesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const selectedAgent = useMemo(
    () => (creating ? undefined : agents.find((a) => a.id === selectedId) ?? agents[0]),
    [agents, creating, selectedId],
  );

  // Keep selectedId synchronized when agents list loads or changes
  useEffect(() => {
    if (creating) return;
    if (agents.length === 0) {
      setCreating(true);
      setActivePresetId("blank");
      setDraft(emptyDraft(defaultProviderId));
      setAdvancedRulesOpen(false);
      return;
    }
    if (!selectedId || !agents.some((a) => a.id === selectedId)) {
      const first = agents[0]!;
      setSelectedId(first.id);
      setDraft(draftFromAgent(first, defaultProviderId));
      setAdvancedRulesOpen(false);
    }
  }, [agents, creating, defaultProviderId, selectedId]);

  // Enter Create Mode when triggered externally (e.g. from Chat rail "+ 新建")
  useEffect(() => {
    if (!startInCreateMode) return;
    setCreating(true);
    setActivePresetId("blank");
    setDraft(emptyDraft(defaultProviderId));
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
    onCreateModeEntered?.();
  }, [startInCreateMode, defaultProviderId, onCreateModeEntered]);

  // Sync draft when switching selected partner or after backend save updates the agent
  const selectedAgentKey = selectedAgent
    ? `${selectedAgent.id}:${selectedAgent.updatedAt}`
    : "";
  useEffect(() => {
    if (creating || !selectedAgent) return;
    setDraft(draftFromAgent(selectedAgent, defaultProviderId));
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
  }, [creating, selectedAgentKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Close more menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
      setConfirmRemove(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        setConfirmRemove(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  const baselineDraft = useMemo(
    () => (selectedAgent ? draftFromAgent(selectedAgent, defaultProviderId) : emptyDraft(defaultProviderId)),
    [selectedAgent, defaultProviderId],
  );
  const isDirty = creating ? draft.name.trim().length > 0 : !sameDraft(draft, baselineDraft);

  const filteredAgents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter((a) => (
      a.name.toLowerCase().includes(q)
      || (a.roleTitle ?? "").toLowerCase().includes(q)
      || (a.description ?? "").toLowerCase().includes(q)
    ));
  }, [agents, searchQuery]);

  const selectedProvider = providersById.get(draft.providerId) ?? providers[0];

  const selectedAgentMatters = useMemo(() => {
    if (!selectedAgent) return [];
    return matters.filter(
      (m) => m.ownerAgentId === selectedAgent.id || m.collaboratorIds.includes(selectedAgent.id),
    );
  }, [matters, selectedAgent]);

  const handleStartCreate = useCallback(() => {
    setCreating(true);
    setActivePresetId("blank");
    setDraft(emptyDraft(defaultProviderId));
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
  }, [defaultProviderId]);

  const handleSelectAgent = useCallback((agent: AgentProfile) => {
    setCreating(false);
    setSelectedId(agent.id);
    setDraft(draftFromAgent(agent, defaultProviderId));
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
  }, [defaultProviderId]);

  const handleApplyPreset = useCallback((preset: PartnerPreset) => {
    setActivePresetId(preset.id);
    setDraft((prev) => ({
      ...prev,
      name: preset.name,
      roleTitle: preset.roleTitle,
      description: preset.description,
      systemPrompt: preset.systemPrompt,
      ruleResources: [...preset.resources],
    }));
  }, []);

  const handleReset = useCallback(() => {
    if (creating) {
      if (agents[0]) {
        handleSelectAgent(agents[0]);
      } else {
        setDraft(emptyDraft(defaultProviderId));
      }
      return;
    }
    if (selectedAgent) {
      setDraft(draftFromAgent(selectedAgent, defaultProviderId));
    }
  }, [agents, creating, defaultProviderId, handleSelectAgent, selectedAgent]);

  const handleSubmit = useCallback(async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmedName = draft.name.trim();
    if (!trimmedName || saving) return;
    if (!creating && !isDirty) return;

    const existing = creating ? undefined : selectedAgent;
    const nextRuntimeOverride = withAgentModelOverride(existing?.runtimeOverride, draft.cliModel);
    const extensionsList = draft.ruleExtensions.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const keywordsList = draft.ruleKeywords.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);

    setSaving(true);
    try {
      const saved = await onSaveAgent({
        existing,
        draft: {
          name: trimmedName,
          roleTitle: draft.roleTitle.trim(),
          description: draft.description.trim(),
          runtimeProviderId: draft.providerId,
          ...(nextRuntimeOverride ? { runtimeOverride: nextRuntimeOverride } : {}),
          defaultCwd: draft.defaultCwd.trim() || undefined,
          workspacePolicy: draft.workspacePolicy,
          memoryMode: draft.memoryMode,
          systemPrompt: draft.systemPrompt.trim(),
          contextRules: {
            enabled: draft.ruleEnabled,
            resources: draft.ruleResources,
            ...(extensionsList.length ? { extensions: extensionsList } : {}),
            ...(keywordsList.length ? { keywords: keywordsList } : {}),
            ...(draft.ruleActionLabel.trim() ? { actionLabel: draft.ruleActionLabel.trim() } : {}),
            ...(draft.rulePromptTemplate.trim() ? { promptTemplate: draft.rulePromptTemplate.trim() } : {}),
          },
        },
      });
      if (saved) {
        setCreating(false);
        setSelectedId(saved.id);
        setDraft(draftFromAgent(saved, defaultProviderId));
        setSavedToast(true);
        window.setTimeout(() => setSavedToast(false), 1800);
      }
    } finally {
      setSaving(false);
    }
  }, [creating, defaultProviderId, draft, isDirty, onSaveAgent, saving, selectedAgent]);

  // Support Cmd+S / Ctrl+S inside partner settings
  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "s") return;
      if (!draft.name.trim() || (!creating && !isDirty)) return;
      event.preventDefault();
      void handleSubmit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating, draft.name, handleSubmit, isDirty]);

  const handleConfirmRemove = async () => {
    if (!selectedAgent || removing) return;
    setRemoving(true);
    try {
      const remaining = agents.filter((a) => a.id !== selectedAgent.id);
      await onArchiveAgent(selectedAgent.id);
      setMoreMenuOpen(false);
      setConfirmRemove(false);
      if (remaining[0]) {
        setSelectedId(remaining[0].id);
      } else {
        setCreating(true);
        setDraft(emptyDraft(defaultProviderId));
      }
    } finally {
      setRemoving(false);
    }
  };

  const selectedBusy = selectedAgent ? (activeRunCounts.byAgent[selectedAgent.id] ?? 0) > 0 : false;
  const selectedProviderLive = selectedAgent ? providersById.get(selectedAgent.runtimeProviderId) : selectedProvider;
  const selectedStatus: "busy" | "ready" | "offline" = selectedBusy
    ? "busy"
    : selectedProviderLive?.available
      ? "ready"
      : "offline";

  const advancedRulesConfiguredCount = [
    draft.ruleExtensions.trim(),
    draft.ruleKeywords.trim(),
    draft.ruleActionLabel.trim(),
    draft.rulePromptTemplate.trim(),
  ].filter(Boolean).length;

  const toggleResource = (res: AgentContextResource) => {
    setDraft((prev) => ({
      ...prev,
      ruleResources: prev.ruleResources.includes(res)
        ? prev.ruleResources.filter((x) => x !== res)
        : [...prev.ruleResources, res],
    }));
  };

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="伙伴"
        actions={(
          <Button
            variant="glass"
            disabled={creating}
            onClick={handleStartCreate}
          >
            + 新建伙伴
          </Button>
        )}
      />

      <div className="pp-partner-layout">
        {/* Left Directory Rail (Same 238px visual rhythm as Chat rail) */}
        <aside className="pp-partner-rail" aria-label="伙伴列表">
          {agents.length > 4 && (
            <div className="pp-chat-sessions-search">
              <label className="pp-chat-search">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <circle cx="7.2" cy="7.2" r="4.6" />
                  <path d="m10.7 10.7 2.8 2.8" />
                </svg>
                <input
                  type="text"
                  value={searchQuery}
                  aria-label="搜索伙伴"
                  placeholder="搜索伙伴"
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="pp-chat-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery("")}
                  >
                    ×
                  </button>
                )}
              </label>
            </div>
          )}

          <div className="pp-partner-rail-scroll">
            <div className="pp-conv-group">
              {filteredAgents.map((ag) => {
                const p = providersById.get(ag.runtimeProviderId);
                const busy = (activeRunCounts.byAgent[ag.id] ?? 0) > 0;
                const dotState: "busy" | "ready" | "offline" = busy ? "busy" : p?.available ? "ready" : "offline";
                const isSelected = !creating && selectedAgent?.id === ag.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    className="pp-conv-row"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => handleSelectAgent(ag)}
                  >
                    <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                      <span>{agentCode(ag)}</span>
                      <span className="pp-conv-dot" data-state={dotState} />
                    </span>
                    <span className="pp-conv-copy">
                      <span className="pp-conv-top">
                        <span className="pp-conv-name">{ag.name}</span>
                      </span>
                      <span className="pp-conv-sub">
                        {ag.roleTitle || runtimeShortLabel(p)}
                      </span>
                    </span>
                  </button>
                );
              })}

              {creating && (
                <div className="pp-conv-row pp-partner-draft-row" aria-current="true">
                  <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                    <span>{draft.name.trim() ? draft.name.trim().slice(0, 1) : "+"}</span>
                  </span>
                  <span className="pp-conv-copy">
                    <span className="pp-conv-top">
                      <span className="pp-conv-name">{draft.name.trim() || "新伙伴"}</span>
                    </span>
                    <span className="pp-conv-sub">创建中…</span>
                  </span>
                </div>
              )}

              {agents.length > 0 && filteredAgents.length === 0 && !creating && (
                <div className="pp-empty-note" style={{ padding: "14px 8px" }}>
                  未找到匹配的伙伴
                </div>
              )}
            </div>
          </div>
        </aside>

        {/* Right Main Apple System Settings Canvas */}
        <section className="pp-partner-stage" aria-label={creating ? "新建伙伴" : `${selectedAgent?.name ?? "伙伴"}设定`}>
          <div className="pp-partner-scroll">
            <form className="pp-partner-sheet" onSubmit={(e) => { void handleSubmit(e); }}>
              {/* Hero Header */}
              {creating ? (
                <div className="pp-partner-create-head">
                  <div>
                    <h2 className="pp-partner-hero-name">新建伙伴</h2>
                    <p className="pp-partner-hero-sub">选择模板快速起手，或按需自由定制身份、引擎与提示词。</p>
                  </div>
                  <div className="pp-partner-presets" role="group" aria-label="快捷模板">
                    {PARTNER_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="pp-partner-preset-chip"
                        data-active={activePresetId === preset.id || undefined}
                        onClick={() => handleApplyPreset(preset)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : selectedAgent ? (
                <div className="pp-partner-hero">
                  <div className="pp-partner-hero-lead">
                    <span className="pp-partner-hero-avatar" aria-hidden="true">
                      <span>{agentCode(selectedAgent)}</span>
                      <span className="pp-conv-dot" data-state={selectedStatus} />
                    </span>
                    <div className="pp-partner-hero-copy">
                      <h2 className="pp-partner-hero-name">{selectedAgent.name}</h2>
                      <p className="pp-partner-hero-sub">
                        {selectedAgent.roleTitle ? `${selectedAgent.roleTitle} · ` : ""}
                        {runtimeShortLabel(selectedProviderLive)}
                        {selectedStatus === "busy" ? " · 工作中" : selectedStatus === "offline" ? " · 引擎未就绪" : " · 就绪"}
                      </p>
                    </div>
                  </div>
                  <div className="pp-partner-hero-actions">
                    <button
                      type="button"
                      className="pp-btn-primary"
                      onClick={() => onOpenAgentChat(selectedAgent.id)}
                    >
                      开始对话
                    </button>
                    <Button variant="glass" onClick={() => onOpenNewTask(selectedAgent.id)}>
                      派发任务
                    </Button>
                    <div className="pp-header-more" ref={moreMenuRef}>
                      <button
                        type="button"
                        className="pp-topbar-icon-btn"
                        data-active={moreMenuOpen || undefined}
                        aria-label="更多操作"
                        title="更多操作"
                        aria-haspopup="menu"
                        aria-expanded={moreMenuOpen}
                        onClick={() => {
                          setMoreMenuOpen((open) => !open);
                          setConfirmRemove(false);
                        }}
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                          <circle cx="8" cy="4.25" r="1.05" />
                          <circle cx="8" cy="8" r="1.05" />
                          <circle cx="8" cy="11.75" r="1.05" />
                        </svg>
                      </button>
                      {moreMenuOpen && (
                        <div className="pp-header-menu pp-partner-more-menu" role="menu" aria-label="伙伴操作">
                          {confirmRemove ? (
                            <div className="pp-partner-remove-confirm">
                              <span className="pp-header-menu-title">确认移除「{selectedAgent.name}」？</span>
                              <span className="pp-header-menu-sub">历史对话与记忆仍会安全保留。</span>
                              <div className="pp-partner-remove-btns">
                                <Button variant="text" size="small" disabled={removing} onClick={() => setConfirmRemove(false)}>
                                  取消
                                </Button>
                                <Button variant="glass" size="small" data-destructive="" disabled={removing}
                                  onClick={() => { void handleConfirmRemove(); }}>
                                  {removing ? "移除中…" : "确认移除"}
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              role="menuitem"
                              className="pp-header-menu-item pp-header-menu-item-danger"
                              onClick={() => setConfirmRemove(true)}
                            >
                              <span className="pp-header-menu-copy">
                                <span className="pp-header-menu-title">移除伙伴</span>
                                <span className="pp-header-menu-sub">从当前空间归档，不再参与协作</span>
                              </span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Section 1: 基本资料 */}
              <div className="pp-set-section">
                <div className="pp-set-section-head">
                  <h3>基本资料</h3>
                </div>
                <div className="pp-set-card">
                  <div className="pp-set-row">
                    <label className="pp-set-label" htmlFor="partner-name">名称</label>
                    <input
                      id="partner-name"
                      type="text"
                      className="pp-set-input"
                      required
                      autoFocus={creating}
                      value={draft.name}
                      placeholder="自由起名，如：幕僚长、代码伙伴…"
                      onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                    />
                  </div>
                  <div className="pp-set-row">
                    <label className="pp-set-label" htmlFor="partner-role">角色定位</label>
                    <input
                      id="partner-role"
                      type="text"
                      className="pp-set-input"
                      value={draft.roleTitle}
                      placeholder="可选，如 Chief of Staff"
                      onChange={(e) => setDraft((prev) => ({ ...prev, roleTitle: e.target.value }))}
                    />
                  </div>
                  <div className="pp-set-row pp-set-row-stack">
                    <div className="pp-set-row-stack-head">
                      <label className="pp-set-label" htmlFor="partner-desc">职责简介</label>
                      <span className="pp-set-hint">派发任务未指定对象时据此自动匹配</span>
                    </div>
                    <textarea
                      id="partner-desc"
                      className="pp-set-textarea"
                      rows={2}
                      value={draft.description}
                      placeholder="简单描述这位伙伴擅长处理哪类事务…"
                      onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: 引擎与模型 */}
              <div className="pp-set-section">
                <div className="pp-set-section-head">
                  <h3>引擎与模型</h3>
                  <button
                    type="button"
                    className="pp-text-link"
                    disabled={probingCli}
                    onClick={() => { void onDiscoverCli(); }}
                  >
                    {probingCli ? "检测中…" : "刷新本机 CLI"}
                  </button>
                </div>
                <div className="pp-set-card">
                  <div className="pp-set-row">
                    <div className="pp-set-copy">
                      <label className="pp-set-label" htmlFor="partner-provider">执行引擎</label>
                    </div>
                    <div className="pp-set-control">
                      <CapsuleSelect
                        id="partner-provider"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={selectedProvider
                          ? `${selectedProvider.name}${selectedProvider.available ? "" : " (未检测到)"}`
                          : "选择引擎"}
                        value={draft.providerId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          if (nextId !== draft.providerId) {
                            setDraft((prev) => ({ ...prev, providerId: nextId, cliModel: "" }));
                          }
                        }}
                      >
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}{p.available ? "" : " (未检测到)"}
                          </option>
                        ))}
                      </CapsuleSelect>
                    </div>
                  </div>
                  {selectedProvider && (
                    <div className="pp-set-row pp-set-row-model">
                      <div className="pp-set-copy">
                        <span className="pp-set-label">使用模型</span>
                      </div>
                      <div className="pp-set-control pp-set-control-model">
                        <RuntimeModelSelect
                          provider={selectedProvider}
                          value={draft.cliModel}
                          aiSettings={aiSettings}
                          onChange={(model) => setDraft((prev) => ({ ...prev, cliModel: model }))}
                        />
                      </div>
                    </div>
                  )}
                </div>
                {cliFeedback && (
                  <div className="pp-feedback-banner" data-tone={cliFeedback.tone} style={{ marginTop: 8 }}>
                    {cliFeedback.text}
                  </div>
                )}
              </div>

              {/* Section 3: 专属角色提示词 */}
              <div className="pp-set-section">
                <div className="pp-set-section-head">
                  <h3>专属提示词</h3>
                  <span className="pp-set-hint">决定伙伴的思考方式、语气与输出边界</span>
                </div>
                <div className="pp-set-card pp-set-card-editor">
                  <textarea
                    id="partner-prompt"
                    className="pp-set-prompt"
                    rows={6}
                    value={draft.systemPrompt}
                    placeholder="定义这位伙伴的身份、沟通风格与执行原则…"
                    onChange={(e) => setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))}
                  />
                </div>
              </div>

              {/* Section 4: 工作区与记忆 */}
              <div className="pp-set-section">
                <div className="pp-set-section-head">
                  <h3>工作区与记忆</h3>
                </div>
                <div className="pp-set-card">
                  <div className="pp-set-row">
                    <div className="pp-set-copy">
                      <label className="pp-set-label" htmlFor="partner-policy">工作区隔离</label>
                      <span className="pp-set-desc">控制伙伴读写本地文件时的目录权限边界</span>
                    </div>
                    <div className="pp-set-control">
                      <CapsuleSelect
                        id="partner-policy"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={WORKSPACE_POLICY_LABELS[draft.workspacePolicy]}
                        value={draft.workspacePolicy === "git_worktree" ? "isolated_dir" : draft.workspacePolicy}
                        onChange={(e) => setDraft((prev) => ({ ...prev, workspacePolicy: e.target.value as WorkspacePolicy }))}
                      >
                        <option value="isolated_dir">{WORKSPACE_POLICY_LABELS.isolated_dir}</option>
                        <option value="shared">{WORKSPACE_POLICY_LABELS.shared}</option>
                      </CapsuleSelect>
                    </div>
                  </div>
                  <div className="pp-set-row">
                    <div className="pp-set-copy">
                      <label className="pp-set-label" htmlFor="partner-memory">记忆模式</label>
                      <span className="pp-set-desc">控制是否读取全局偏好以及沉淀该伙伴的私有记忆</span>
                    </div>
                    <div className="pp-set-control">
                      <CapsuleSelect
                        id="partner-memory"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={MEMORY_MODE_LABELS[draft.memoryMode]}
                        value={draft.memoryMode}
                        onChange={(e) => setDraft((prev) => ({ ...prev, memoryMode: e.target.value as AgentMemoryMode }))}
                      >
                        <option value="read_global_write_private">{MEMORY_MODE_LABELS.read_global_write_private}</option>
                        <option value="private_only">{MEMORY_MODE_LABELS.private_only}</option>
                        <option value="shared_global">{MEMORY_MODE_LABELS.shared_global}</option>
                      </CapsuleSelect>
                    </div>
                  </div>
                  <div className="pp-set-row">
                    <div className="pp-set-copy">
                      <label className="pp-set-label" htmlFor="partner-cwd">默认工作目录</label>
                      <span className="pp-set-desc">留空则使用伙伴专属隔离目录</span>
                    </div>
                    <input
                      id="partner-cwd"
                      type="text"
                      className="pp-set-input pp-set-input-mono"
                      value={draft.defaultCwd}
                      placeholder="/path/to/workspace"
                      onChange={(e) => setDraft((prev) => ({ ...prev, defaultCwd: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              {/* Section 5: 系统右键呼出 */}
              <div className="pp-set-section">
                <div className="pp-set-section-head">
                  <h3>快捷呼出</h3>
                </div>
                <div className="pp-set-card">
                  <div className="pp-set-row">
                    <div className="pp-set-copy">
                      <label className="pp-set-label" htmlFor="partner-rule-enabled">启用右键呼出</label>
                      <span className="pp-set-desc">在系统任意位置选中文本、代码或文件时快捷唤起此伙伴</span>
                    </div>
                    <div className="pp-set-control">
                      <Switch
                        id="partner-rule-enabled"
                        checked={draft.ruleEnabled}
                        onChange={(e) => setDraft((prev) => ({ ...prev, ruleEnabled: e.target.checked }))}
                      />
                    </div>
                  </div>

                  {draft.ruleEnabled && (
                    <>
                      <div className="pp-set-row">
                        <span className="pp-set-label">适用内容</span>
                        <div className="pp-set-pills" role="group" aria-label="适用内容类型">
                          {ALL_RESOURCES.map((res) => {
                            const active = draft.ruleResources.includes(res);
                            return (
                              <button
                                key={res}
                                type="button"
                                className="pp-set-pill"
                                aria-pressed={active}
                                onClick={() => toggleResource(res)}
                              >
                                {RESOURCE_LABELS[res]}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="pp-set-row pp-set-row-link"
                        aria-expanded={advancedRulesOpen}
                        onClick={() => setAdvancedRulesOpen((open) => !open)}
                      >
                        <div className="pp-set-copy">
                          <span className="pp-set-label">自定义触发规则与模板</span>
                          <span className="pp-set-desc">按文件后缀、关键词精准匹配，或自定义快捷动作提示词</span>
                        </div>
                        <span className="pp-set-task-trail">
                          <span className="pp-set-hint">
                            {advancedRulesConfiguredCount > 0 ? `已设 ${advancedRulesConfiguredCount} 项` : "默认"}
                          </span>
                          <span className="pp-set-chev" data-open={advancedRulesOpen || undefined} aria-hidden="true">›</span>
                        </span>
                      </button>

                      {advancedRulesOpen && (
                        <>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-exts">匹配文件后缀</label>
                            <input
                              id="partner-rule-exts"
                              type="text"
                              className="pp-set-input pp-set-input-mono"
                              value={draft.ruleExtensions}
                              placeholder="可选，如 .ts, .rs, .md"
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleExtensions: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-kws">触发关键词</label>
                            <input
                              id="partner-rule-kws"
                              type="text"
                              className="pp-set-input"
                              value={draft.ruleKeywords}
                              placeholder="可选，逗号分隔，如 error, bug"
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleKeywords: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-label">快捷动作名称</label>
                            <input
                              id="partner-rule-label"
                              type="text"
                              className="pp-set-input"
                              value={draft.ruleActionLabel}
                              placeholder="例如：分析代码 / 排查报错"
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleActionLabel: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row pp-set-row-stack">
                            <div className="pp-set-row-stack-head">
                              <label className="pp-set-label" htmlFor="partner-rule-tpl">提示模板</label>
                              <span className="pp-set-hint">使用 {"{{input}}"} 代表选中内容</span>
                            </div>
                            <textarea
                              id="partner-rule-tpl"
                              className="pp-set-textarea"
                              rows={2}
                              value={draft.rulePromptTemplate}
                              placeholder={"请处理以下内容：\n\n{{input}}"}
                              onChange={(e) => setDraft((prev) => ({ ...prev, rulePromptTemplate: e.target.value }))}
                            />
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>

              {/* Section 6: 参与的任务 (Edit Mode Only) */}
              {!creating && selectedAgent && (
                <div className="pp-set-section">
                  <div className="pp-set-section-head">
                    <h3>参与的任务{selectedAgentMatters.length > 0 ? ` (${selectedAgentMatters.length})` : ""}</h3>
                  </div>
                  <div className="pp-set-card">
                    {selectedAgentMatters.length === 0 ? (
                      <div className="pp-set-row">
                        <span className="pp-set-desc">暂无负责或协作中的任务</span>
                      </div>
                    ) : (
                      selectedAgentMatters.map((m) => {
                        const pm = MATTER_PHASE_META[m.matterPhase] ?? MATTER_PHASE_META.running;
                        return (
                          <button
                            key={m.task.id}
                            type="button"
                            className="pp-set-row pp-set-row-link"
                            onClick={() => onOpenMatterXray(m.task.id, "overview")}
                          >
                            <span className="pp-set-task-lead">
                              <span className="pp-dot" data-state={pm.tone === "muted" ? "offline" : pm.tone} />
                              <span className="pp-set-task-title">{m.task.title}</span>
                            </span>
                            <span className="pp-set-task-trail">
                              <span className="pp-set-hint">{pm.label}</span>
                              {m.progressTotal > 1 && (
                                <span className="pp-mono">{m.progressDone}/{m.progressTotal}</span>
                              )}
                              <span className="pp-set-chev" aria-hidden="true">›</span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </form>
          </div>

          {/* Floating / Sticky Save Bar (Only when creating, dirty, or brief saved confirmation) */}
          {(creating || isDirty || savedToast) && (
            <div className="pp-partner-savebar" role="status">
              <div className="pp-partner-savebar-inner">
                {savedToast && !isDirty && !creating ? (
                  <span className="pp-partner-saved-msg">设定已保存</span>
                ) : (
                  <>
                    <span className="pp-partner-dirty-msg">
                      {creating ? "填写名称即可创建新伙伴" : "有未保存的更改"}
                    </span>
                    <div className="pp-partner-savebar-actions">
                      {(!creating || agents.length > 0) && (
                        <Button variant="text" disabled={saving} onClick={handleReset}>
                          {creating ? "取消" : "还原"}
                        </Button>
                      )}
                      <Button
                        variant="filled"
                        className="agent-modal-primary"
                        disabled={saving || !draft.name.trim()}
                        onClick={() => { void handleSubmit(); }}
                      >
                        {saving ? "保存中…" : creating ? "创建伙伴" : "保存设定"}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
