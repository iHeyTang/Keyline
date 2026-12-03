import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, CapsuleSelect, SegmentedCapsule, Switch } from "../../packages/ui/index.js";
import type {
  AgentProfile, ExtensionCommandDescriptor, ToolRegistryRecord, ToolRunResult, ToolSourceKind,
} from "../../packages/agent/protocol.ts";
import { loadRegisteredExtensions, openExtensionWithInput, type RegisteredExtension } from "../extensions/registry";
import type { CapabilityItem } from "./PaperclipViews";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

const RISKY_EXTENSION_IDS = new Set(["keyline.hosts", "keyline.mole", "keyline.homebrew"]);

const SOURCE_LABELS: Record<ToolSourceKind, { label: string; short: string; tone: "builtin" | "agent" | "community" | "mcp" }> = {
  builtin: { label: "内置工具", short: "内置", tone: "builtin" },
  agent_authored: { label: "专家自产", short: "专家自产", tone: "agent" },
  community_package: { label: "社区微工具", short: "社区", tone: "community" },
  community_mcp: { label: "MCP 服务", short: "MCP", tone: "mcp" },
};

type SourceFilter = "all" | ToolSourceKind;

interface UnifiedToolItem {
  id: string;
  slug: string;
  title: string;
  description: string;
  sourceKind: ToolSourceKind;
  version: string;
  enabled: boolean;
  showInLauncher: boolean;
  hasCustomView: boolean;
  humanRunCount: number;
  agentRunCount: number;
  permissions: string[];
  inputSchema: Record<string, unknown>;
  packageDir?: string;
  authorAgentId?: string;
  lastError?: string;
  iconDataUrl?: string;
  requiresApproval?: boolean;
  registeredExt?: RegisteredExtension;
}

function ToolBadgeIcon({ iconDataUrl, sourceKind, title }: {
  iconDataUrl?: string;
  sourceKind: ToolSourceKind;
  title: string;
}) {
  if (iconDataUrl) {
    return <img src={iconDataUrl} alt="" width={20} height={20} draggable={false} />;
  }
  const letters = title.trim().slice(0, 2).toUpperCase() || "TL";
  if (sourceKind === "agent_authored") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
      </svg>
    );
  }
  if (sourceKind === "community_package") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2.2 13 5v6l-5 2.8L3 11V5l5-2.8Z" />
        <path d="M3 5l5 2.8L13 5M8 7.8v6" />
      </svg>
    );
  }
  if (sourceKind === "community_mcp") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="4.2" cy="8" r="2" />
        <circle cx="11.8" cy="4.4" r="2" />
        <circle cx="11.8" cy="11.6" r="2" />
        <path d="M6.1 7.1 9.9 5.3M6.1 8.9l3.8 1.8" />
      </svg>
    );
  }
  return <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: "-0.02em" }}>{letters}</span>;
}

export function ToolsCenterView({
  tools,
  capabilities,
  agents,
  initialToolId,
  onRefreshTools,
  onToggleBuiltinEnabled,
  onToggleRegistryEnabled,
  onToggleShowInLauncher,
  onToggleAgentAccess,
  onDeleteTool,
  onImportExtension,
  onImportMicroTool,
  onOpenLink,
}: {
  tools: ToolRegistryRecord[];
  capabilities: CapabilityItem[];
  agents: AgentProfile[];
  initialToolId?: string | null;
  onRefreshTools: () => Promise<void> | void;
  onToggleBuiltinEnabled: (id: string, enabled: boolean) => Promise<void> | void;
  onToggleRegistryEnabled: (id: string, enabled: boolean) => Promise<void> | void;
  onToggleShowInLauncher: (id: string, showInLauncher: boolean) => Promise<void> | void;
  onToggleAgentAccess: (agent: AgentProfile, toolId: string, grant: boolean) => Promise<void> | void;
  onDeleteTool: (id: string) => Promise<void> | void;
  onImportExtension: () => Promise<void> | void;
  onImportMicroTool: () => Promise<void> | void;
  onOpenLink: (url: string) => void;
}) {
  const [registeredExts, setRegisteredExts] = useState<RegisteredExtension[]>([]);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>(initialToolId ?? "");
  const [rightTab, setRightTab] = useState<"run" | "config">("run");
  const [builtinRunMode, setBuiltinRunMode] = useState<"ui" | "command">("ui");
  const [declaredCommands, setDeclaredCommands] = useState<ExtensionCommandDescriptor[]>([]);
  const [selectedCommandId, setSelectedCommandId] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);
  const syncedSigRef = useRef<string>("");
  const humanOpenRecordedRef = useRef<Set<string>>(new Set());

  // Load installed Keyline custom-view extensions for live embedding + pinning
  useEffect(() => {
    let active = true;
    void loadRegisteredExtensions()
      .then((list) => {
        if (active) setRegisteredExts(list);
      })
      .catch(() => {
        if (active) setRegisteredExts([]);
      });
    return () => { active = false; };
  }, [capabilities]);

  // Sync installed builtin extensions into SQLite tool_registry (preserving run telemetry)
  useEffect(() => {
    if (capabilities.length === 0) return;
    const regById = new Map(registeredExts.map((r) => [r.manifest.id, r]));
    const payload = capabilities.map((cap) => {
      const reg = regById.get(cap.id);
      return {
        id: cap.id,
        title: cap.title,
        description: reg?.manifest.keywords?.length
          ? `关键词：${reg.manifest.keywords.slice(0, 6).join(" · ")}`
          : "",
        hasCustomView: Boolean(reg),
        permissions: reg?.manifest.capabilities ?? [],
        enabled: cap.enabled,
      };
    });
    const sig = JSON.stringify(payload);
    if (sig === syncedSigRef.current) return;
    syncedSigRef.current = sig;
    void invoke("agent_workspace_rpc", {
      method: "tools_sync_builtins",
      args: { items: payload },
    })
      .then(() => onRefreshTools())
      .catch(() => { /* non-fatal */ });
  }, [capabilities, registeredExts, onRefreshTools]);

  // React to deep-link selection from Option+Space Quick Dispatch Bar
  useEffect(() => {
    if (initialToolId) {
      setSelectedId(initialToolId);
      setRightTab("run");
      setSourceFilter("all");
      setSearchQuery("");
    }
  }, [initialToolId]);

  const registeredById = useMemo(
    () => new Map(registeredExts.map((ext) => [ext.manifest.id, ext])),
    [registeredExts],
  );
  const capabilitiesById = useMemo(
    () => new Map(capabilities.map((cap) => [cap.id, cap])),
    [capabilities],
  );
  const agentsById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );

  // Merge tool_registry records with live builtin extension inventory
  const unifiedTools = useMemo<UnifiedToolItem[]>(() => {
    const map = new Map<string, UnifiedToolItem>();

    for (const rec of tools) {
      const cap = capabilitiesById.get(rec.id);
      const reg = registeredById.get(rec.id);
      map.set(rec.id, {
        id: rec.id,
        slug: rec.slug,
        title: cap?.title ?? rec.title,
        description: rec.description,
        sourceKind: rec.sourceKind,
        version: rec.version,
        enabled: rec.sourceKind === "builtin" && cap ? cap.enabled : rec.enabled,
        showInLauncher: rec.showInLauncher,
        hasCustomView: Boolean(reg) || rec.hasCustomView,
        humanRunCount: rec.humanRunCount,
        agentRunCount: rec.agentRunCount,
        permissions: reg?.manifest.capabilities ?? rec.permissions,
        inputSchema: rec.inputSchema,
        packageDir: rec.packageDir,
        authorAgentId: rec.authorAgentId,
        lastError: rec.lastError,
        iconDataUrl: cap?.iconDataUrl,
        requiresApproval: cap?.requiresApproval || RISKY_EXTENSION_IDS.has(rec.id),
        registeredExt: reg,
      });
    }

    for (const cap of capabilities) {
      if (map.has(cap.id)) continue;
      const reg = registeredById.get(cap.id);
      map.set(cap.id, {
        id: cap.id,
        slug: cap.id.toLowerCase(),
        title: cap.title,
        description: reg?.manifest.keywords?.length ? `关键词：${reg.manifest.keywords.slice(0, 6).join(" · ")}` : "",
        sourceKind: "builtin",
        version: "1.0.0",
        enabled: cap.enabled,
        showInLauncher: true,
        hasCustomView: Boolean(reg),
        humanRunCount: 0,
        agentRunCount: 0,
        permissions: reg?.manifest.capabilities ?? [],
        inputSchema: {},
        iconDataUrl: cap.iconDataUrl,
        requiresApproval: cap.requiresApproval || RISKY_EXTENSION_IDS.has(cap.id),
        registeredExt: reg,
      });
    }

    return [...map.values()].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      const aRuns = a.humanRunCount + a.agentRunCount;
      const bRuns = b.humanRunCount + b.agentRunCount;
      if (aRuns !== bRuns) return bRuns - aRuns;
      if (a.sourceKind !== b.sourceKind) {
        const order: Record<ToolSourceKind, number> = {
          agent_authored: 0,
          community_package: 1,
          builtin: 2,
          community_mcp: 3,
        };
        return order[a.sourceKind] - order[b.sourceKind];
      }
      return a.title.localeCompare(b.title, "zh-CN");
    });
  }, [tools, capabilities, capabilitiesById, registeredById]);

  const filteredTools = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return unifiedTools.filter((item) => {
      if (sourceFilter !== "all" && item.sourceKind !== sourceFilter) return false;
      if (!q) return true;
      return `${item.title} ${item.slug} ${item.id} ${item.description}`.toLowerCase().includes(q);
    });
  }, [unifiedTools, sourceFilter, searchQuery]);

  const selectedTool = useMemo(
    () => unifiedTools.find((t) => t.id === selectedId) ?? filteredTools[0] ?? unifiedTools[0] ?? null,
    [unifiedTools, filteredTools, selectedId],
  );

  // Reset per-tool runner state and inspect declared commands on builtin extensions
  useEffect(() => {
    setRunResult(null);
    setRunError(null);
    setBuiltinRunMode("ui");
    setDeclaredCommands([]);
    setSelectedCommandId("");
    if (!selectedTool || selectedTool.sourceKind !== "builtin" || !selectedTool.enabled || !selectedTool.registeredExt) {
      return;
    }
    let active = true;
    void invoke<ExtensionCommandDescriptor[]>("extension_list_commands", { extensionId: selectedTool.id })
      .then((cmds) => {
        if (!active) return;
        const list = Array.isArray(cmds) ? cmds : [];
        setDeclaredCommands(list);
        if (list[0]) setSelectedCommandId(list[0].id);
      })
      .catch(() => {
        if (active) setDeclaredCommands([]);
      });
    return () => { active = false; };
  }, [selectedTool?.id, selectedTool?.enabled, selectedTool?.sourceKind, selectedTool?.registeredExt]);

  const recordHumanRun = useCallback((toolId: string, error?: string | null) => {
    void invoke("agent_workspace_rpc", {
      method: "tool_record_human_run",
      args: { toolId, ...(error ? { error } : {}) },
    })
      .then(() => onRefreshTools())
      .catch(() => { /* non-fatal */ });
  }, [onRefreshTools]);

  // Render embedded live CustomExtensionView for builtin extensions
  const embeddedExtensionElement = useMemo(() => {
    if (!selectedTool?.registeredExt || !selectedTool.enabled) return null;
    const cmd = openExtensionWithInput(selectedTool.registeredExt, { query: "" });
    return cmd.render({
      surface: "workspace",
      onBack: () => setRightTab("config"),
      onUse: () => {
        if (!humanOpenRecordedRef.current.has(selectedTool.id)) {
          humanOpenRecordedRef.current.add(selectedTool.id);
          window.setTimeout(() => humanOpenRecordedRef.current.delete(selectedTool.id), 15_000);
          recordHumanRun(selectedTool.id);
        }
      },
    });
  }, [selectedTool?.id, selectedTool?.registeredExt, selectedTool?.enabled, recordHumanRun]);

  const handlePopOutPinned = async () => {
    if (!selectedTool?.registeredExt || !selectedTool.enabled || pinning) return;
    setPinning(true);
    try {
      const cmd = openExtensionWithInput(selectedTool.registeredExt, { query: "" });
      const launch = await cmd.pinnedLaunch();
      await invoke("open_pinned_extension", { launch });
      recordHumanRun(selectedTool.id);
    } catch (failure) {
      setRunError(typeof failure === "string" ? failure : "无法弹出独立置顶窗。");
    } finally {
      setPinning(false);
    }
  };

  const handleRunMicroTool = async (args: Record<string, unknown>) => {
    if (!selectedTool) return;
    setRunning(true);
    setRunError(null);
    setRunResult(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: { toolId: selectedTool.id, input: args, actor: "human" },
      });
      setRunResult({
        output: res.output,
        artifacts: res.artifacts,
        durationMs: res.durationMs,
      });
      await onRefreshTools();
    } catch (failure) {
      setRunError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行失败。");
    } finally {
      setRunning(false);
    }
  };

  const handleRunBuiltinCommand = async (args: Record<string, unknown>) => {
    if (!selectedTool || !selectedCommandId) return;
    setRunning(true);
    setRunError(null);
    setRunResult(null);
    const startedAt = Date.now();
    try {
      const res = await invoke<{ output?: unknown; artifacts?: { name: string; mimeType: string; text?: string; base64?: string }[] }>(
        "extension_run_command",
        {
          extensionId: selectedTool.id,
          commandId: selectedCommandId,
          arguments: args,
        },
      );
      setRunResult({
        output: res?.output ?? res ?? null,
        durationMs: Math.max(1, Date.now() - startedAt),
      });
      recordHumanRun(selectedTool.id);
    } catch (failure) {
      const msg = typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "命令执行失败。";
      setRunError(msg);
      recordHumanRun(selectedTool.id, msg);
    } finally {
      setRunning(false);
    }
  };

  const handleToggleEnabled = (item: UnifiedToolItem, enabled: boolean) => {
    if (item.sourceKind === "builtin") {
      void onToggleBuiltinEnabled(item.id, enabled);
    } else {
      void onToggleRegistryEnabled(item.id, enabled);
    }
  };

  const totalEnabled = unifiedTools.filter((t) => t.enabled).length;
  const totalHumanRuns = unifiedTools.reduce((sum, t) => sum + t.humanRunCount, 0);
  const totalAgentRuns = unifiedTools.reduce((sum, t) => sum + t.agentRunCount, 0);
  const selectedCommand = declaredCommands.find((c) => c.id === selectedCommandId) ?? declaredCommands[0];
  const countsBySource = useMemo(() => {
    const counts: Record<SourceFilter, number> = {
      all: unifiedTools.length,
      builtin: 0,
      agent_authored: 0,
      community_package: 0,
      community_mcp: 0,
    };
    for (const t of unifiedTools) counts[t.sourceKind] += 1;
    return counts;
  }, [unifiedTools]);

  return (
    <div className="pp-view-shell">
      <div className="pp-tools-split">
        {/* Left Catalog Pane */}
        <section className="pp-stage pp-tools-catalog" aria-label="小工具列表">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-copy">
              <h1 className="pp-pane-head-title">小工具中心</h1>
              <p className="pp-pane-head-sub">
                人机共用 · {totalEnabled}/{unifiedTools.length} 项启用 · 人类 {totalHumanRuns} 次 · 专家 {totalAgentRuns} 次
              </p>
            </div>
            <div className="pp-pane-head-actions">
              <Button variant="glass" onClick={() => { void onImportMicroTool(); }}>
                导入微工具包…
              </Button>
              <Button variant="glass" onClick={() => { void onImportExtension(); }}>
                导入扩展…
              </Button>
            </div>
          </header>

          <div className="pp-tools-toolbar">
            <SegmentedCapsule aria-label="按工具来源筛选">
              {([
                ["all", "全部"],
                ["builtin", "内置"],
                ["agent_authored", "专家自产"],
                ["community_package", "社区包"],
                ["community_mcp", "MCP"],
              ] as const).map(([key, label]) => (
                <Button
                  key={key}
                  variant="capsule"
                  aria-pressed={sourceFilter === key}
                  onClick={() => setSourceFilter(key)}
                >
                  {label}
                  {countsBySource[key] > 0 && key !== "all" ? ` ${countsBySource[key]}` : ""}
                </Button>
              ))}
            </SegmentedCapsule>

            <label className="pp-chat-search pp-tools-search">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.6" />
                <path d="m10.7 10.7 2.8 2.8" />
              </svg>
              <input
                type="text"
                value={searchQuery}
                aria-label="搜索小工具"
                placeholder="搜索工具名称或短名…"
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button type="button" className="pp-chat-search-clear" aria-label="清空搜索"
                  onClick={() => setSearchQuery("")}>
                  ×
                </button>
              )}
            </label>
          </div>

          <div className="pp-scroll">
            {filteredTools.length === 0 ? (
              <div className="pp-section-card">
                <div className="pp-empty-note">
                  {sourceFilter === "all" && !searchQuery
                    ? "暂无小工具，点击右上角导入本地微工具包或 Keyline 扩展包。"
                    : "当前筛选条件下没有匹配的小工具。"}
                </div>
              </div>
            ) : (
              <div className="pp-section-card">
                {filteredTools.map((tool) => {
                  const isSelected = selectedTool?.id === tool.id;
                  const meta = SOURCE_LABELS[tool.sourceKind];
                  const grantedAgents = agents.filter(
                    (a) => a.extensionIds.includes("*") || a.extensionIds.includes(tool.id) || a.extensionIds.includes(tool.slug),
                  );
                  return (
                    <div
                      key={tool.id}
                      className="pp-list-row pp-tool-row"
                      data-selected={isSelected || undefined}
                      style={{ opacity: tool.enabled ? 1 : 0.56 }}
                      onClick={() => setSelectedId(tool.id)}
                    >
                      <div className="pp-row-lead">
                        <span className="pp-cap-icon" data-source={meta.tone} aria-hidden="true">
                          <ToolBadgeIcon iconDataUrl={tool.iconDataUrl} sourceKind={tool.sourceKind} title={tool.title} />
                        </span>
                        <div className="pp-row-copy">
                          <div className="pp-tool-title-line">
                            <span className="pp-row-title">{tool.title}</span>
                            <span className="pp-tool-source-pill" data-tone={meta.tone}>{meta.short}</span>
                            {tool.hasCustomView && tool.registeredExt ? (
                              <span className="pp-tool-mode-tag">交互界面</span>
                            ) : (
                              <span className="pp-tool-mode-tag">自动表单</span>
                            )}
                          </div>
                          <span className="pp-row-sub">
                            <span>人 {tool.humanRunCount} · 专家 {tool.agentRunCount}</span>
                            <span> · 授权 {grantedAgents.length} 位专家</span>
                            {tool.requiresApproval && <span className="pp-warn-mono"> · 写操作需审批</span>}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail" onClick={(e) => e.stopPropagation()}>
                        <Switch
                          checked={tool.enabled}
                          aria-label={`启停 ${tool.title}`}
                          onChange={(e) => handleToggleEnabled(tool, e.target.checked)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Right Interactive Runner & Governance Workspace */}
        <section className="pp-tools-workspace" aria-label="小工具交互运行区">
          {!selectedTool ? (
            <div className="pp-tools-empty-stage">
              <div className="pp-empty-note">点击左侧任意小工具，即可直接运行使用或配置专家团调用权限。</div>
            </div>
          ) : (
            <>
              <header className="pp-tools-ws-head">
                <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
                <div className="pp-tools-ws-lead">
                  <span className="pp-cap-icon" data-source={SOURCE_LABELS[selectedTool.sourceKind].tone} aria-hidden="true">
                    <ToolBadgeIcon
                      iconDataUrl={selectedTool.iconDataUrl}
                      sourceKind={selectedTool.sourceKind}
                      title={selectedTool.title}
                    />
                  </span>
                  <div className="pp-tools-ws-copy">
                    <div className="pp-tool-title-line">
                      <h2 className="pp-tools-ws-title">{selectedTool.title}</h2>
                      <span className="pp-tool-source-pill" data-tone={SOURCE_LABELS[selectedTool.sourceKind].tone}>
                        {SOURCE_LABELS[selectedTool.sourceKind].label}
                      </span>
                      <span className="pp-mono pp-tool-ver">v{selectedTool.version}</span>
                    </div>
                    <div className="pp-tools-ws-sub">
                      {selectedTool.description || selectedTool.id}
                    </div>
                  </div>
                </div>
                <div className="pp-tools-ws-actions">
                  {selectedTool.registeredExt && selectedTool.enabled && (
                    <Button variant="glass" disabled={pinning} onClick={() => { void handlePopOutPinned(); }}>
                      {pinning ? "弹出中…" : "弹出置顶窗"}
                    </Button>
                  )}
                  <SegmentedCapsule aria-label="工具运行或配置视图">
                    <Button variant="capsule" aria-pressed={rightTab === "run"} onClick={() => setRightTab("run")}>
                      直接运行
                    </Button>
                    <Button variant="capsule" aria-pressed={rightTab === "config"} onClick={() => setRightTab("config")}>
                      专家授权
                    </Button>
                  </SegmentedCapsule>
                </div>
              </header>

              {rightTab === "run" ? (
                <div className="pp-tools-run-body">
                  {!selectedTool.enabled ? (
                    <div className="pp-tools-disabled-box">
                      <div className="pp-empty-note">小工具「{selectedTool.title}」当前已停用。启用后即可直接运行并供专家调用。</div>
                      <button
                        type="button"
                        className="pp-btn-primary"
                        onClick={() => handleToggleEnabled(selectedTool, true)}
                      >
                        立即启用
                      </button>
                    </div>
                  ) : selectedTool.registeredExt ? (
                    <div className="pp-tools-builtin-stage">
                      {declaredCommands.length > 0 && (
                        <div className="pp-tools-subbar">
                          <SegmentedCapsule aria-label="切换交互界面或指令表单">
                            <Button
                              variant="capsule"
                              aria-pressed={builtinRunMode === "ui"}
                              onClick={() => setBuiltinRunMode("ui")}
                            >
                              交互界面
                            </Button>
                            <Button
                              variant="capsule"
                              aria-pressed={builtinRunMode === "command"}
                              onClick={() => setBuiltinRunMode("command")}
                            >
                              指令表单 ({declaredCommands.length})
                            </Button>
                          </SegmentedCapsule>
                          {builtinRunMode === "command" && declaredCommands.length > 1 && selectedCommand && (
                            <CapsuleSelect
                              variant="compact"
                              aria-label="选择要运行的指令"
                              selectedLabel={selectedCommand.label}
                              value={selectedCommand.id}
                              onChange={(e) => {
                                setSelectedCommandId(e.target.value);
                                setRunResult(null);
                                setRunError(null);
                              }}
                            >
                              {declaredCommands.map((cmd) => (
                                <option key={cmd.id} value={cmd.id}>{cmd.label}</option>
                              ))}
                            </CapsuleSelect>
                          )}
                        </div>
                      )}

                      {builtinRunMode === "ui" ? (
                        <div className="pp-tool-embed-stage" key={selectedTool.id}>
                          {embeddedExtensionElement}
                        </div>
                      ) : selectedCommand ? (
                        <div className="pp-tools-form-scroll">
                          <div className="pp-tool-cmd-intro">
                            <div className="pp-tool-title-line">
                              <strong>{selectedCommand.label}</strong>
                              <span className="pp-mono pp-tool-ver">{selectedCommand.id}</span>
                              {selectedCommand.sideEffect === "write" && (
                                <span className="pp-warn-mono">写操作</span>
                              )}
                            </div>
                            <p>{selectedCommand.description}</p>
                          </div>
                          <ToolSchemaForm
                            schema={selectedCommand.parameters}
                            submitLabel={`运行「${selectedCommand.label}」`}
                            running={running}
                            result={runResult}
                            error={runError}
                            onRun={handleRunBuiltinCommand}
                            onOpenLink={onOpenLink}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : selectedTool.sourceKind === "community_package" || selectedTool.sourceKind === "agent_authored" ? (
                    <div className="pp-tools-form-scroll">
                      <ToolSchemaForm
                        schema={selectedTool.inputSchema}
                        submitLabel={`运行「${selectedTool.title}」`}
                        running={running}
                        result={runResult}
                        error={runError}
                        onRun={handleRunMicroTool}
                        onOpenLink={onOpenLink}
                      />
                    </div>
                  ) : (
                    <div className="pp-tools-disabled-box">
                      <div className="pp-empty-note">
                        {selectedTool.sourceKind === "community_mcp"
                          ? "该外部 MCP 工具的运行时客户端将在下一阶段（Phase 4）完整接入。"
                          : "该扩展暂未提供可嵌入的桌面界面或声明式指令，可在右侧「专家授权」管理其调用权限。"}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="pp-tools-config-scroll">
                  <div className="pp-tool-metrics-grid">
                    <div className="pp-tool-metric">
                      <span className="pp-tool-metric-label">人类运行</span>
                      <strong className="pp-tool-metric-val">{selectedTool.humanRunCount}</strong>
                    </div>
                    <div className="pp-tool-metric">
                      <span className="pp-tool-metric-label">专家调用</span>
                      <strong className="pp-tool-metric-val">{selectedTool.agentRunCount}</strong>
                    </div>
                    <div className="pp-tool-metric">
                      <span className="pp-tool-metric-label">安全策略</span>
                      <strong className="pp-tool-metric-text">
                        {selectedTool.requiresApproval ? "写操作需审批" : "沙盒自动运行"}
                      </strong>
                    </div>
                  </div>

                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">运行与入口开关</div>
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">全局启用</span>
                      <Switch
                        checked={selectedTool.enabled}
                        aria-label={`全局启停 ${selectedTool.title}`}
                        onChange={(e) => handleToggleEnabled(selectedTool, e.target.checked)}
                      />
                    </div>
                    <div className="pp-kv-row">
                      <div>
                        <div className="pp-kv-key">在 Option+Space 闪派中显示</div>
                        <div className="pp-schema-desc">允许通过全局快捷键输入工具名一键唤起</div>
                      </div>
                      <Switch
                        checked={selectedTool.showInLauncher}
                        aria-label={`在闪派中显示 ${selectedTool.title}`}
                        onChange={(e) => { void onToggleShowInLauncher(selectedTool.id, e.target.checked); }}
                      />
                    </div>
                  </div>

                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">元信息与权限声明</div>
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">工具标识</span>
                      <span className="pp-kv-val pp-mono">{selectedTool.id}</span>
                    </div>
                    {selectedTool.authorAgentId && (
                      <div className="pp-kv-row">
                        <span className="pp-kv-key">制作专家</span>
                        <span className="pp-kv-val">
                          {agentsById.get(selectedTool.authorAgentId)?.name ?? selectedTool.authorAgentId}
                        </span>
                      </div>
                    )}
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">声明权限</span>
                      <span className="pp-kv-val pp-mono">
                        {selectedTool.permissions.length > 0 ? selectedTool.permissions.join(", ") : "无（纯沙盒）"}
                      </span>
                    </div>
                    {selectedTool.lastError && (
                      <div className="pp-tool-last-err" role="status">
                        最近一次错误：{selectedTool.lastError}
                      </div>
                    )}
                  </div>

                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">专家团调用授权</div>
                    {agents.map((agent) => {
                      const wildcard = agent.extensionIds.includes("*");
                      const granted = wildcard
                        || agent.extensionIds.includes(selectedTool.id)
                        || agent.extensionIds.includes(selectedTool.slug);
                      return (
                        <div key={agent.id} className="pp-kv-row">
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 500, color: "var(--keyline-text-primary)" }}>{agent.name}</div>
                            <div className="pp-mono">@{agent.slug}{wildcard ? " · 全权限" : ""}</div>
                          </div>
                          <Switch
                            checked={granted}
                            disabled={!selectedTool.enabled}
                            aria-label={`授权 ${agent.name} 调用 ${selectedTool.title}`}
                            onChange={(e) => { void onToggleAgentAccess(agent, selectedTool.id, e.target.checked); }}
                          />
                        </div>
                      );
                    })}
                  </div>

                  {selectedTool.sourceKind !== "builtin" && (
                    <div className="pp-insp-foot" style={{ justifyContent: "flex-end" }}>
                      <Button
                        variant="text"
                        onClick={() => { void onDeleteTool(selectedTool.id); }}
                      >
                        移除此小工具
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
