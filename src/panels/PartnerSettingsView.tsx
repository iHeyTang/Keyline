import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  AgentMcpPolicy,
  AgentMemoryMode,
  AgentMofliConfig,
  AgentProfile,
  ExecutionSafetyMode,
  Organization,
  RuntimeProviderRecord,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import { formatReasoningEffortLabel } from "../../packages/agent/reasoning-effort.ts";
import { useI18n } from "../shared/i18n";
import { DeskHeader } from "./DeskHeader";
import { MofliAvatarEditor } from "./MofliAvatarEditor";
import {
  describePartnerAppearance,
  mofliConfigKey,
  randomizePartnerMofli,
  resolvePartnerMofliConfig,
} from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import { PartnerMemoryPanel, type MemoryScopeFilter } from "./PartnerMemoryPanel";
import { RevisionHistory } from "./ProactiveRevision";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import {
  isExternalRuntimeProvider,
  providerDisplayLabel,
  readAgentPickerModelValue,
  readAgentReasoningEffortOverride,
  sortRuntimeProvidersByReadiness,
} from "./runtime-provider-picker";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface PartnerDraft {
  avatarMofli: AgentMofliConfig | null | undefined;
  systemPrompt: string;
}

function sameMofliConfig(
  a: AgentMofliConfig | null | undefined,
  b: AgentMofliConfig | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a ?? null) === (b ?? null);
  return mofliConfigKey(a) === mofliConfigKey(b);
}

function draftFromAgent(agent?: AgentProfile): PartnerDraft {
  return {
    avatarMofli: agent?.avatar?.mofli ?? undefined,
    systemPrompt: agent?.systemPrompt ?? "",
  };
}

function sameDraft(a: PartnerDraft, b: PartnerDraft): boolean {
  return (
    sameMofliConfig(a.avatarMofli, b.avatarMofli)
    && a.systemPrompt === b.systemPrompt
  );
}

export type PartnerSettingSectionId =
  | "appearance"
  | "instructions"
  | "memory"
  // Legacy section aliases kept for callers that pass older deep-link targets
  | "general"
  | "prompt"
  | "workspace"
  | "skills"
  | "tools"
  | "connectors"
  | "permissions"
  | "context";

export interface PartnerSavePayload {
  existing?: AgentProfile;
  draft: {
    name: string;
    description: string;
    avatarMofli?: AgentMofliConfig | null;
    runtimeProviderId: string;
    runtimeOverride?: Record<string, unknown>;
    defaultCwd?: string;
    workspacePolicy: WorkspacePolicy;
    executionSafetyMode?: ExecutionSafetyMode;
    memoryMode: AgentMemoryMode;
    systemPrompt: string;
    skillIds: string[];
    extensionIds: string[];
    mcpPolicy: Partial<AgentMcpPolicy>;
  };
}

export interface PartnerSettingsViewProps {
  organization?: Organization | null;
  onRevisionSaved?: () => void;
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  activeRunCounts?: { total: number; byAgent: Record<string, number> };
  matterCountByAgent?: Record<string, number>;
  probingCli?: boolean;
  embedded?: boolean;
  inSettingsPage?: boolean;
  hideTopHeader?: boolean;
  hideBackButton?: boolean;
  onSectionSelected?: () => void;
  targetAgentId?: string;
  initialSection?: PartnerSettingSectionId;
  sectionRequestSeq?: number;
  focusTarget?: "memory";
  initialMemoryFilter?: MemoryScopeFilter;
  startInCreateMode?: boolean;
  initialArchitectDraft?: PartnerArchitectDraft | null;
  initialProviderId?: string;
  initialModelId?: string;
  onCreateModeEntered?: () => void;
  onClose?: () => void;
  onSavedAgent?: (saved: AgentProfile, wasCreating: boolean) => void;
  onSaveAgent: (payload: PartnerSavePayload) => Promise<AgentProfile | undefined>;
  onArchiveAgent?: (agentId: string) => Promise<void>;
  onDiscoverCli?: () => Promise<void>;
  onOpenAgentChat?: (agentId: string) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenNewTask?: (agentId: string) => void;
  onViewPartnerTasks?: (agentId: string) => void;
  onOpenRemoteApprovalSettings?: () => void;
  onOpenGlobalConnections?: () => void;
  onOpenRuntimeSettings?: () => void;
  onShareAgent?: (agent: AgentProfile) => void;
}

export function PartnerSettingsView({
  organization,
  onRevisionSaved,
  agents,
  providers,
  embedded = false,
  inSettingsPage = false,
  hideTopHeader = false,
  hideBackButton = false,
  targetAgentId,
  initialSection,
  sectionRequestSeq,
  focusTarget,
  initialMemoryFilter,
  onClose,
  onSavedAgent,
  onSaveAgent,
  onOpenRuntimeSettings,
  onShareAgent,
}: PartnerSettingsViewProps) {
  const { tr, locale, isEn } = useI18n();
  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const defaultProviderId = useMemo(
    () => externalProviders.find((p) => p.available)?.id ?? externalProviders[0]?.id ?? "",
    [externalProviders],
  );

  const selectedAgent = useMemo(
    () => (targetAgentId ? agents.find((a) => a.id === targetAgentId) : undefined) ?? agents[0],
    [agents, targetAgentId],
  );

  const [draft, setDraft] = useState<PartnerDraft>(() => draftFromAgent(selectedAgent));
  const [appearanceEditorOpen, setAppearanceEditorOpen] = useState(() => initialSection === "appearance");
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [revisionBusy, setRevisionBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  // Inline Quick Test (isolated read-only test without polluting chats or memory)
  const [sandboxPrompt, setSandboxPrompt] = useState("");
  const [sandboxRunning, setSandboxRunning] = useState(false);
  const [sandboxResult, setSandboxResult] = useState<{
    output: string;
    durationMs: number;
    providerLabel: string;
    model: string;
  } | null>(null);
  const [sandboxError, setSandboxError] = useState<string | null>(null);

  const appearanceSectionRef = useRef<HTMLDivElement | null>(null);
  const instructionsSectionRef = useRef<HTMLDivElement | null>(null);
  const memorySectionRef = useRef<HTMLDivElement | null>(null);

  const selectedAgentKey = selectedAgent ? `${selectedAgent.id}:${selectedAgent.updatedAt}` : "";
  useEffect(() => {
    setDraft(draftFromAgent(selectedAgent));
  }, [selectedAgentKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Deep-link focus / scroll handling for appearance, instructions, and memory
  useEffect(() => {
    const resolvedTarget = focusTarget === "memory"
      ? "memory"
      : initialSection === "appearance"
        ? "appearance"
        : initialSection === "instructions" || initialSection === "prompt"
          ? "instructions"
          : initialSection === "memory" || initialSection === "workspace"
            ? "memory"
            : null;
    if (!resolvedTarget) return;
    if (resolvedTarget === "appearance") {
      setAppearanceEditorOpen(true);
    }
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (resolvedTarget === "memory") {
          memorySectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        } else if (resolvedTarget === "instructions") {
          instructionsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        } else if (resolvedTarget === "appearance") {
          appearanceSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [focusTarget, initialSection, sectionRequestSeq, selectedAgent?.id]);

  const baselineDraft = useMemo(() => draftFromAgent(selectedAgent), [selectedAgent]);
  const isDirty = Boolean(selectedAgent) && !sameDraft(draft, baselineDraft);

  const effectiveProviderId = selectedAgent?.runtimeProviderId || defaultProviderId;
  const boundProvider = useMemo(
    () => externalProviders.find((p) => p.id === effectiveProviderId),
    [effectiveProviderId, externalProviders],
  );
  const effectiveModel = selectedAgent ? readAgentPickerModelValue(selectedAgent) : "";
  const effectiveEffort = selectedAgent ? readAgentReasoningEffortOverride(selectedAgent) : "";

  const previewPartnerIdentity = useMemo(() => ({
    id: selectedAgent?.id,
    name: selectedAgent?.name || tr("伙伴", "Partner"),
    description: selectedAgent?.description,
    avatar: selectedAgent?.avatar,
  }), [selectedAgent, tr]);

  const resolvedDraftMofli = useMemo(() => {
    if (draft.avatarMofli) {
      return resolvePartnerMofliConfig(previewPartnerIdentity, draft.avatarMofli);
    }
    const effectiveIdentity = draft.avatarMofli === null
      ? { ...previewPartnerIdentity, avatar: undefined }
      : previewPartnerIdentity;
    return resolvePartnerMofliConfig(effectiveIdentity);
  }, [draft.avatarMofli, previewPartnerIdentity]);

  const draftAppearanceSummary = useMemo(
    () => describePartnerAppearance(resolvedDraftMofli),
    [resolvedDraftMofli, locale],
  );

  const handleReset = useCallback(() => {
    setDraft(draftFromAgent(selectedAgent));
  }, [selectedAgent]);

  const handleSubmit = useCallback(async (event?: FormEvent) => {
    event?.preventDefault();
    if (!selectedAgent || saving || !isDirty) return;
    setSaving(true);
    try {
      const saved = await onSaveAgent({
        existing: selectedAgent,
        draft: {
          name: selectedAgent.name || "Keyline",
          description: selectedAgent.description ?? "",
          ...(draft.avatarMofli !== undefined ? { avatarMofli: draft.avatarMofli } : {}),
          runtimeProviderId: selectedAgent.runtimeProviderId || defaultProviderId,
          ...(selectedAgent.runtimeOverride ? { runtimeOverride: selectedAgent.runtimeOverride } : {}),
          ...(selectedAgent.defaultCwd ? { defaultCwd: selectedAgent.defaultCwd } : {}),
          workspacePolicy: selectedAgent.workspacePolicy ?? "isolated_dir",
          executionSafetyMode: selectedAgent.executionSafetyMode ?? "auto_approve",
          memoryMode: "shared_global",
          systemPrompt: draft.systemPrompt.trim(),
          skillIds: [...(selectedAgent.skillIds ?? [])],
          extensionIds: [...(selectedAgent.extensionIds ?? ["*"])],
          mcpPolicy: {
            ...selectedAgent.mcpPolicy,
            extensions: true,
            team: true,
            partnerAdmin: true,
          },
        },
      });
      if (saved) {
        setDraft(draftFromAgent(saved));
        setSavedToast(true);
        window.setTimeout(() => setSavedToast(false), 1800);
        onSavedAgent?.(saved, false);
      }
    } finally {
      setSaving(false);
    }
  }, [defaultProviderId, draft.avatarMofli, draft.systemPrompt, isDirty, onSaveAgent, onSavedAgent, saving, selectedAgent]);

  // Support Cmd+S / Ctrl+S inside partner settings
  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "s") return;
      if (!selectedAgent || !isDirty) return;
      event.preventDefault();
      void handleSubmit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSubmit, isDirty, selectedAgent]);

  const handleRunSandboxTest = async () => {
    const clean = sandboxPrompt.trim();
    if (!clean || sandboxRunning || !boundProvider?.available) return;
    setSandboxRunning(true);
    setSandboxError(null);
    setSandboxResult(null);
    try {
      const res = await workspaceRpc<{
        output: string;
        durationMs: number;
        providerLabel: string;
        model: string;
      }>("partner_sandbox_test", {
        ...(selectedAgent?.id ? { agentId: selectedAgent.id } : {}),
        name: selectedAgent?.name || tr("我的伙伴", "My Partner"),
        roleTitle: "",
        systemPrompt: draft.systemPrompt,
        runtimeProviderId: effectiveProviderId,
        runtimeModel: effectiveModel.trim(),
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
        prompt: clean,
      });
      setSandboxResult(res);
    } catch (err) {
      setSandboxError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("试答失败。", "Preview run failed."));
    } finally {
      setSandboxRunning(false);
    }
  };

  const effortLabel = effectiveEffort
    ? formatReasoningEffortLabel(effectiveEffort, isEn ? "en" : "zh")
    : "";
  const runtimeSummaryParts = [
    boundProvider ? providerDisplayLabel(boundProvider) : (effectiveProviderId || tr("未配置", "Not configured")),
    effectiveModel || tr("引擎默认模型", "Engine default model"),
    effortLabel,
  ].filter(Boolean);

  const stageNode = (
    <section
      className="pp-partner-stage"
      aria-label={tr("我的伙伴", "My Partner")}
    >
      <div className="pp-partner-scroll">
        <form className="pp-partner-sheet" onSubmit={(e) => { void handleSubmit(e); }}>
          <div className="pp-partner-section-banner pp-partner-hero">
            <div className="pp-partner-section-banner-copy">
              <h2 className="pp-partner-hero-name">{tr("我的伙伴", "My Partner")}</h2>
              <p className="pp-partner-hero-sub">
                {tr(
                  "定制伙伴形象、自定义指令与长期记忆；技能、MCP 服务、外部连接与执行边界可在对应全局设置中管理。",
                  "Customize appearance, custom instructions, and long-term memory. Skills, MCP servers, connections, and execution safety are managed in their global settings.",
                )}
              </p>
            </div>
            {selectedAgent && onShareAgent && (
              <Button
                type="button"
                size="small"
                variant="glass"
                onClick={() => onShareAgent(selectedAgent)}
              >
                {tr("分享配置", "Share Config")}
              </Button>
            )}
          </div>

          {!selectedAgent ? (
            <div className="pp-set-section">
              <div className="pp-set-card">
                <div className="pp-set-row">
                  <span className="pp-set-desc">
                    {tr("尚未初始化工作区伙伴，请先完成首次引导。", "No workspace partner initialized yet. Please complete onboarding first.")}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Section 1: 伙伴形象 & 主力引擎摘要 */}
              <div
                ref={appearanceSectionRef}
                data-settings-target="appearance"
                className="pp-set-section"
              >
                <div className="pp-set-section-head">
                  <h3>{tr("伙伴形象", "Appearance")}</h3>
                </div>
                <div className="pp-set-card pp-mofli-quick-row">
                  <div className="pp-mofli-quick-lead">
                    <PartnerAvatar
                      agent={previewPartnerIdentity}
                      mofliConfig={resolvedDraftMofli}
                      size="lg"
                      interactive
                    />
                    <div className="pp-mofli-quick-copy">
                      <strong>{tr("我的伙伴", "My Partner")}</strong>
                      <span>
                        {draftAppearanceSummary
                          ? tr(
                              "{summary} · 佩戴 {count} 件饰品{designed}",
                              "{summary} · {count} {accessories}{designed}",
                              {
                                summary: draftAppearanceSummary.summary,
                                count: resolvedDraftMofli.attachments.length,
                                accessories: resolvedDraftMofli.attachments.length === 1 ? "accessory" : "accessories",
                                designed: draft.avatarMofli ? tr("（已定制）", " (Customized)") : "",
                              },
                            )
                          : tr("用 Mofli 定制外观，对话与运行时自动联动动作", "Customize your Mofli companion with live reactions during chats and tasks")}
                      </span>
                    </div>
                  </div>
                  <div className="pp-mofli-quick-actions">
                    <Button
                      type="button"
                      variant="text"
                      size="small"
                      onClick={() => setDraft((prev) => ({
                        ...prev,
                        avatarMofli: randomizePartnerMofli(resolvedDraftMofli) as AgentMofliConfig,
                      }))}
                    >
                      {tr("随机换一个", "Randomize")}
                    </Button>
                    <Button
                      type="button"
                      variant="glass"
                      size="small"
                      aria-expanded={appearanceEditorOpen}
                      onClick={() => setAppearanceEditorOpen((open) => !open)}
                    >
                      {appearanceEditorOpen ? tr("收起定制", "Done") : tr("自定义形象", "Customize")}
                    </Button>
                  </div>
                </div>

                {appearanceEditorOpen && (
                  <div style={{ marginTop: 12 }}>
                    <MofliAvatarEditor
                      value={resolvedDraftMofli}
                      partnerName={selectedAgent.name}
                      hasCustomOverride={Boolean(draft.avatarMofli)}
                      onChange={(nextConfig) => {
                        setDraft((prev) => ({
                          ...prev,
                          avatarMofli: nextConfig as AgentMofliConfig,
                        }));
                      }}
                      onResetDefault={() => {
                        setDraft((prev) => ({
                          ...prev,
                          avatarMofli: null,
                        }));
                      }}
                    />
                  </div>
                )}

                {onOpenRuntimeSettings && (
                  <div className="pp-set-card" style={{ marginTop: 10 }}>
                    <div style={{ padding: "11px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        {boundProvider && <RuntimeEngineIcon provider={boundProvider} size={18} />}
                        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink)" }}>
                            {runtimeSummaryParts.join(" · ")}
                          </span>
                          <span className="pp-set-hint">
                            {tr(
                              "当前全局主力引擎；空间与单次任务均可按需独立切换。",
                              "Current global primary runtime; individual Spaces and tasks can override anytime.",
                            )}
                          </span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="glass"
                        size="small"
                        onClick={onOpenRuntimeSettings}
                      >
                        {tr("前往执行引擎设置修改 →", "Change in Runtime Settings →")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Section 2: 自定义指令 */}
              <div
                ref={instructionsSectionRef}
                data-settings-target="instructions"
                className="pp-set-section"
              >
                <div className="pp-set-section-head">
                  <h3>{tr("自定义指令", "Custom Instructions")}</h3>
                  <span className="pp-set-hint">
                    {tr(
                      "定义你希望的称呼、沟通风格、思考习惯与通用工作原则，对所有空间与对话生效",
                      "Define preferred name, communication style, and general working principles across all Spaces and chats",
                    )}
                  </span>
                </div>

                {organization?.id && selectedAgent.orgId === organization.id && (
                  <RevisionHistory
                    key={selectedAgent.id}
                    id={selectedAgent.id}
                    orgId={organization.id}
                    kind="partner"
                    onBusy={setRevisionBusy}
                    disabled={saving || isDirty}
                    original={selectedAgent.systemPrompt ?? ""}
                    onRestored={(detail) => {
                      setDraft((prev) => ({ ...prev, systemPrompt: detail.body }));
                      onRevisionSaved?.();
                    }}
                  />
                )}

                <div className="pp-set-card pp-set-card-editor">
                  <textarea
                    id="partner-prompt"
                    disabled={revisionBusy}
                    className="pp-set-prompt"
                    rows={9}
                    value={draft.systemPrompt}
                    placeholder={tr(
                      "例如：默认使用简洁中文、先给结论再展开细节；平时叫我 Alex；代码改动前先核对现有规范并在完成后运行测试…",
                      "e.g., Be concise and lead with conclusions; call me Alex; check existing conventions before editing code and run tests after changes…",
                    )}
                    onChange={(e) => setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))}
                  />
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", marginTop: 6 }}>
                  <button
                    type="button"
                    className="pp-text-link"
                    aria-expanded={sandboxOpen}
                    onClick={() => setSandboxOpen((open) => !open)}
                  >
                    {sandboxOpen ? tr("收起试答预览", "Hide preview test") : tr("试答预览（隔离环境）", "Preview in sandbox")}
                  </button>
                </div>

                {sandboxOpen && (
                  <div className="pp-set-card" style={{ marginTop: 8 }}>
                    <div className="pp-set-row pp-set-row-stack">
                      <textarea
                        className="pp-schema-textarea"
                        rows={2}
                        value={sandboxPrompt}
                        placeholder={tr("输入测试问题，用当前指令在只读隔离环境中试答（不写入会话与记忆）…", "Enter a test prompt to preview current instructions in a read-only sandbox (won't affect chats or memory)…")}
                        onChange={(e) => setSandboxPrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            void handleRunSandboxTest();
                          }
                        }}
                      />
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                        <span className="pp-set-hint">
                          {tr("测试引擎：{name}", "Test runtime: {name}", { name: boundProvider?.name ?? tr("未选择", "None selected") })}
                          {effectiveModel.trim() ? ` · ${effectiveModel.trim()}` : ""}
                        </span>
                        <Button
                          type="button"
                          variant="glass"
                          size="small"
                          disabled={sandboxRunning || !sandboxPrompt.trim() || !boundProvider?.available}
                          onClick={() => { void handleRunSandboxTest(); }}
                        >
                          {sandboxRunning ? tr("试答中…", "Running…") : tr("开始试答", "Run Preview")}
                        </Button>
                      </div>
                      {sandboxError && (
                        <div className="pp-cwd-error" role="alert">{sandboxError}</div>
                      )}
                      {sandboxResult && (
                        <div
                          style={{
                            padding: "10px 12px",
                            borderRadius: 10,
                            background: "var(--pp-surface-subtle, rgba(128,128,128,0.08))",
                            border: "1px solid var(--keyline-border, rgba(128,128,128,0.16))",
                            fontSize: 13,
                            lineHeight: 1.6,
                            whiteSpace: "pre-wrap",
                            maxHeight: 240,
                            overflow: "auto",
                          }}
                        >
                          <div className="pp-set-hint" style={{ marginBottom: 6 }}>
                            ✓ {sandboxResult.providerLabel}{sandboxResult.model ? ` · ${sandboxResult.model}` : ""} · {(sandboxResult.durationMs / 1000).toFixed(1)}s{tr("（隔离环境）", " (Sandboxed)")}
                          </div>
                          {sandboxResult.output}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Section 3: 长期记忆 */}
              <div
                ref={memorySectionRef}
                data-settings-target="memory"
                className="pp-set-section"
              >
                <div className="pp-set-section-head">
                  <h3>{tr("长期记忆", "Long-Term Memory")}</h3>
                  <span className="pp-set-hint">
                    {tr(
                      "在协作中自动沉淀的个人偏好、背景与约定，跨引擎与跨空间生效；外部非本人群聊会自动隔离",
                      "Personal preferences, background, and conventions learned across tasks and Spaces; automatically isolated from non-owner external chats",
                    )}
                  </span>
                </div>
                <div className="pp-set-card">
                  <PartnerMemoryPanel
                    agent={selectedAgent}
                    compact
                    initialFilter={initialMemoryFilter}
                  />
                </div>
              </div>
            </>
          )}
        </form>
      </div>

      {/* Floating Save Bar (Only when appearance or custom instructions have unsaved edits) */}
      {(isDirty || savedToast) && (
        <div className="pp-partner-savebar" role="status">
          <div
            className="pp-partner-savebar-inner"
            data-saved={(savedToast && !isDirty) || undefined}
          >
            {savedToast && !isDirty ? (
              <span className="pp-partner-saved-msg">{tr("✓ 设定已保存", "✓ Settings saved")}</span>
            ) : (
              <>
                <span className="pp-partner-dirty-msg">
                  <span className="pp-partner-dirty-dot" aria-hidden="true" />
                  <span>{tr("有未保存的更改", "Unsaved changes")}</span>
                </span>
                <div className="pp-partner-savebar-actions">
                  <Button type="button" variant="text" disabled={saving} onClick={handleReset}>
                    {tr("还原", "Revert")}
                  </Button>
                  <Button
                    type="button"
                    variant="filled"
                    className="agent-modal-primary pp-partner-save-btn"
                    disabled={saving}
                    onClick={() => { void handleSubmit(); }}
                  >
                    {saving ? tr("保存中…", "Saving…") : tr("保存设定", "Save Settings")}
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );

  if (inSettingsPage) {
    return (
      <div className="pp-partner-in-settings">
        {stageNode}
      </div>
    );
  }

  if (embedded) {
    return stageNode;
  }

  return (
    <div className="pp-view-shell">
      {!hideTopHeader && (
        <DeskHeader
          title={tr("我的伙伴", "My Partner")}
          leading={onClose && !hideBackButton ? (
            <Button variant="text" size="small" onClick={onClose}>
              ← {tr("返回", "Back")}
            </Button>
          ) : undefined}
        />
      )}
      <div className="pp-partner-in-settings">
        {stageNode}
      </div>
    </div>
  );
}
