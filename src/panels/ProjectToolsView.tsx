import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type {
  AgentProfile,
  KltoolImportPreview,
  QuickAction,
  TaskProject,
  ToolDataInfo,
  ToolExportResult,
  ToolRegistryRecord,
  ToolRunResult,
  ToolScopeMode,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import {
  effectiveToolScopeMode,
  filterPlaybooksForProject,
  partitionPlaybooksByScope,
  partitionToolsByScope,
  selectToolsForProjectToolbox,
} from "../shared/capability-scope";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { DeskHeader } from "./DeskHeader";
import {
  arrayBufferToBase64,
  downloadKltoolArchive,
  formatBytesCompact,
  KltoolInstallReviewModal,
  ToolDeleteConfirmModal,
} from "./MicroToolModals";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

function SparkToolGlyph() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}

export interface ProjectToolsLaunchRequest {
  toolId?: string;
  tab?: "shortcuts";
  initialInput?: Record<string, unknown>;
  nonce: number;
}

export function ProjectToolsView({
  project,
  projects = [],
  tools = [],
  playbooks = [],
  agents = [],
  sidebarToggle,
  launchRequest,
  onEditProject,
  onCreateMicroTool,
  onGeneralizeMicroTool,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onMovePlaybookProject,
  onToolsChanged,
  onOpenLink,
  onActiveTabChange,
}: {
  project: TaskProject;
  projects?: readonly TaskProject[];
  tools?: readonly ToolRegistryRecord[];
  playbooks?: readonly QuickAction[];
  agents?: readonly AgentProfile[];
  sidebarToggle?: ReactNode;
  launchRequest?: ProjectToolsLaunchRequest | null;
  onEditProject?: (project: TaskProject) => void;
  onCreateMicroTool: (projectId: string) => void;
  onGeneralizeMicroTool?: (tool: ToolRegistryRecord, sourceProject: TaskProject) => void;
  onCreatePlaybook?: (projectId: string) => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onActiveTabChange?: (tab: string) => void;
}) {
  const { allTools: projectTools } = useMemo(
    () => selectToolsForProjectToolbox(tools, project.id),
    [tools, project.id],
  );
  const enabledTools = useMemo(
    () => projectTools.filter((t) => t.enabled),
    [projectTools],
  );
  const disabledTools = useMemo(
    () => projectTools.filter((t) => !t.enabled),
    [projectTools],
  );
  const orderedTools = useMemo(
    () => [...enabledTools, ...disabledTools],
    [enabledTools, disabledTools],
  );
  const projectPlaybooks = useMemo(
    () => filterPlaybooksForProject(playbooks, project.id),
    [playbooks, project.id],
  );

  const otherActiveProjects = useMemo(
    () => projects.filter((p) => !p.archived && p.id !== project.id),
    [projects, project.id],
  );

  const globalCustomTools = useMemo(
    () => partitionToolsByScope(tools, projects).globalTools.filter((t) => t.sourceKind !== "builtin"),
    [tools, projects],
  );
  const globalCustomPlaybooks = useMemo(
    () => partitionPlaybooksByScope(playbooks, projects).globalPlaybooks.filter((pb) => !pb.isBuiltin && pb.kind === "agent_prompt"),
    [playbooks, projects],
  );
  const hasMovableGlobalItems = globalCustomTools.length > 0 || globalCustomPlaybooks.length > 0;

  const [activeTab, setActiveTab] = useState<"shortcuts" | string>(() => {
    if (launchRequest?.tab === "shortcuts") return "shortcuts";
    if (launchRequest?.toolId) return launchRequest.toolId;
    return orderedTools[0]?.id ?? "shortcuts";
  });
  const [handoffState, setHandoffState] = useState<ProjectToolsLaunchRequest | null>(() => (launchRequest ? { ...launchRequest } : null));
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveModalOpen, setMoveModalOpen] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [confirmClearData, setConfirmClearData] = useState(false);
  const [toolDataInfo, setToolDataInfo] = useState<ToolDataInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ToolRegistryRecord | null>(null);
  const [pendingImport, setPendingImport] = useState<
    | { kind: "archive"; archiveBase64: string; preview: KltoolImportPreview }
    | { kind: "directory"; sourceDir: string; preview: KltoolImportPreview }
    | null
  >(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState("");
  const [sessionResetNonce, setSessionResetNonce] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);

  const importRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMenuOpen(false);
    setConfirmClearData(false);
    setError("");
    setNotice("");
    setActiveTab((prev) => {
      if (prev === "shortcuts") {
        return orderedTools.length > 0 && projectPlaybooks.length === 0 ? orderedTools[0]!.id : "shortcuts";
      }
      if (orderedTools.some((t) => t.id === prev)) return prev;
      return orderedTools[0]?.id ?? "shortcuts";
    });
  }, [project.id, orderedTools, projectPlaybooks.length]);

  useEffect(() => {
    if (!launchRequest) return;
    if (launchRequest.tab === "shortcuts") {
      setActiveTab("shortcuts");
      setHandoffState(null);
      return;
    }
    if (!launchRequest.toolId) return;
    if (orderedTools.some((t) => t.id === launchRequest.toolId || t.slug === launchRequest.toolId)) {
      const matched = orderedTools.find((t) => t.id === launchRequest.toolId || t.slug === launchRequest.toolId);
      if (matched) {
        setActiveTab(matched.id);
        setHandoffState({ ...launchRequest, toolId: matched.id });
      }
    }
  }, [launchRequest, orderedTools]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
        setConfirmClearData(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setConfirmClearData(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const selectedTool = useMemo(
    () => (activeTab === "shortcuts" ? null : orderedTools.find((t) => t.id === activeTab) ?? null),
    [activeTab, orderedTools],
  );

  const onActiveTabChangeRef = useRef(onActiveTabChange);
  onActiveTabChangeRef.current = onActiveTabChange;
  useEffect(() => {
    onActiveTabChangeRef.current?.(activeTab);
  }, [activeTab]);

  useEffect(() => {
    setMenuOpen(false);
    setConfirmClearData(false);
    setToolDataInfo(null);
    setSchemaRunning(false);
    setSchemaResult(null);
    setSchemaError(null);
  }, [selectedTool?.id]);

  const loadToolDataInfo = useCallback(async (tool: ToolRegistryRecord | null) => {
    if (!tool || tool.sourceKind === "builtin") {
      setToolDataInfo(null);
      return;
    }
    try {
      const info = await invoke<ToolDataInfo>("agent_workspace_rpc", {
        method: "tool_data_info",
        args: {
          toolId: tool.id,
          ...(effectiveToolScopeMode(tool) === "project_bound" ? { projectId: project.id } : {}),
        },
      });
      setToolDataInfo(info);
    } catch {
      setToolDataInfo(null);
    }
  }, [project.id]);

  useEffect(() => {
    if (menuOpen && selectedTool) {
      void loadToolDataInfo(selectedTool);
    }
  }, [loadToolDataInfo, menuOpen, selectedTool]);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((prev) => (prev === text ? "" : prev)), 2600);
  }, []);

  const handleToggleEnabled = async (tool: ToolRegistryRecord, enabled: boolean) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_enabled",
        args: { id: tool.id, enabled },
      });
      onToolsChanged?.();
      setMenuOpen(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新启停状态失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleToggleLauncher = async (tool: ToolRegistryRecord, showInLauncher: boolean) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_launcher",
        args: { id: tool.id, showInLauncher },
      });
      onToolsChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新闪派展示失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleSetToolScope = async (
    tool: ToolRegistryRecord,
    scopeMode: ToolScopeMode,
    targetProjectId?: string | null,
  ) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_scope",
        args: {
          id: tool.id,
          scopeMode,
          ...(scopeMode === "project" ? { projectId: targetProjectId ?? project.id } : { projectId: null }),
        },
      });
      setMenuOpen(false);
      onToolsChanged?.();
      if (scopeMode === "global") {
        showNotice(`已将「${tool.title}」设为日常通用工具`);
      } else if (scopeMode === "project_bound") {
        showNotice(`已将「${tool.title}」设为所有项目复用（各项目数据独立）`);
      } else {
        const targetId = targetProjectId ?? project.id;
        const targetName = projects.find((p) => p.id === targetId)?.name ?? "目标项目";
        showNotice(`已将「${tool.title}」移至项目「${targetName}」`);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "切换工具归属失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKltool = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      const res = await invoke<ToolExportResult>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      downloadKltoolArchive(res);
      setMenuOpen(false);
      showNotice(`已导出 ${res.filename}（${formatBytesCompact(res.sizeBytes)}）`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出 .kltool 插件包失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleRevealToolData = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_tool_data_reveal", {
        toolId: tool.id,
        ...(effectiveToolScopeMode(tool) === "project_bound" ? { projectId: project.id } : {}),
      });
      setMenuOpen(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法打开小工具数据目录。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleRevealToolSource = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_tool_source_reveal", { toolId: tool.id });
      setMenuOpen(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法打开小工具源码目录。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleClearToolData = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      const isProjectBound = effectiveToolScopeMode(tool) === "project_bound";
      const cleared = await invoke<ToolDataInfo>("agent_workspace_rpc", {
        method: "tool_data_clear",
        args: {
          toolId: tool.id,
          ...(isProjectBound ? { projectId: project.id } : {}),
        },
      });
      setToolDataInfo(cleared);
      setConfirmClearData(false);
      setMenuOpen(false);
      setSessionResetNonce((n) => n + 1);
      showNotice(
        isProjectBound
          ? `已清空「${tool.title}」在「${project.name}」下的本地数据`
          : `已清空「${tool.title}」的本地数据`,
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清空本地数据失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleConfirmDelete = async (purgeData: boolean) => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_delete",
        args: { id: target.id, purgeData },
      });
      setDeleteTarget(null);
      setToolDataInfo(null);
      onToolsChanged?.();
      showNotice(purgeData ? `已删除「${target.title}」并清空本地数据` : `已删除「${target.title}」`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "删除微工具失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleImportKltool = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    setImportError("");
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      const preview = await invoke<KltoolImportPreview>("agent_workspace_rpc", {
        method: "tool_inspect_import",
        args: { archiveBase64 },
      });
      setPendingImport({ kind: "archive", archiveBase64, preview });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "解析 .kltool 插件包失败。");
    }
  };

  const handleImportFolder = async () => {
    setMenuOpen(false);
    setError("");
    setImportError("");
    try {
      const sourceDir = await invoke<string | null>("agent_pick_directory", {
        title: `选择导入到「${project.name}」的微工具文件夹`,
      });
      if (!sourceDir) return;
      const preview = await invoke<KltoolImportPreview>("agent_workspace_rpc", {
        method: "tool_inspect_import",
        args: { sourceDir },
      });
      setPendingImport({ kind: "directory", sourceDir, preview });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "解析微工具文件夹失败。");
    }
  };

  const handleConfirmImport = async () => {
    if (!pendingImport || importBusy) return;
    setImportBusy(true);
    setImportError("");
    try {
      const saved = pendingImport.kind === "archive"
        ? await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
            method: "tool_import_kltool",
            args: { archiveBase64: pendingImport.archiveBase64, projectId: project.id },
          })
        : await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
            method: "tool_import_package",
            args: { sourceDir: pendingImport.sourceDir, projectId: project.id },
          });
      const wasUpgrade = pendingImport.preview.isUpgrade;
      setPendingImport(null);
      onToolsChanged?.();
      setActiveTab(saved.id);
      setSessionResetNonce((n) => n + 1);
      showNotice(wasUpgrade ? `已升级「${saved.title}」至 v${saved.version}` : `已将「${saved.title}」安装到「${project.name}」`);
    } catch (failure) {
      setImportError(typeof failure === "string" ? failure : "安装插件包失败。");
    } finally {
      setImportBusy(false);
    }
  };

  const handlePopOut = async (tool: ToolRegistryRecord) => {
    setError("");
    try {
      const initialInput = handoffState?.toolId === tool.id ? handoffState.initialInput : undefined;
      await openPinnedToolWindow({
        toolId: tool.id,
        title: `${project.name} · ${tool.title}`,
        initialInput,
        projectId: project.id,
      });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "打开独立工具窗口失败。");
    }
  };

  const handleSchemaRun = async (args: Record<string, unknown>) => {
    if (!selectedTool || schemaRunning) return;
    setSchemaRunning(true);
    setSchemaError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: selectedTool.id,
          input: args,
          actor: "human",
          projectId: project.id,
        },
      });
      setSchemaResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      onToolsChanged?.();
    } catch (failure) {
      setSchemaError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行微工具失败。");
    } finally {
      setSchemaRunning(false);
    }
  };

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const inProject = orderedTools.find((t) => t.id === nextToolId);
    if (!pinned && inProject) {
      setActiveTab(inProject.id);
      setHandoffState(initialInput ? { toolId: inProject.id, initialInput, nonce: Date.now() } : null);
      return;
    }
    const target = tools.find((t) => t.id === nextToolId);
    void openPinnedToolWindow({
      toolId: nextToolId,
      title: target?.title,
      initialInput,
      projectId: project.id,
    }).catch(() => {});
  }, [orderedTools, project.id, tools]);

  const isEmpty = orderedTools.length === 0 && projectPlaybooks.length === 0;
  const supportsA2UI = selectedTool ? toolSupportsA2UIPanel(selectedTool) : false;
  const activeInitialInput = selectedTool && handoffState?.toolId === selectedTool.id
    ? handoffState.initialInput
    : undefined;
  const activeHostKey = selectedTool
    ? `${selectedTool.id}:${project.id}:${handoffState?.toolId === selectedTool.id ? handoffState.nonce : 0}:${sessionResetNonce}`
    : "none";

  return (
    <div className="proj-tools-shell">
      <input
        ref={importRef}
        type="file"
        accept=".kltool,.kltool.json,.json,.zip"
        className="tools-ws-hidden-file"
        onChange={(e) => { void handleImportKltool(e); }}
      />

      <DeskHeader
        leading={sidebarToggle}
        title={`${project.name} · 工具箱`}
        badge={(
          <span className="pp-phase-pill">
            <span className="pp-project-dot-xs" style={{ background: project.color }} aria-hidden="true" />
            <span>项目工具箱</span>
          </span>
        )}
        actions={(
          <div className="pp-header-action-group">
            {selectedTool && supportsA2UI && selectedTool.enabled && (
              <Tooltip content="弹出置顶独立小窗（不打断任务）" placement="down" delay="slow" renderAnchor={(props) => (
                <Button
                  {...props}
                  variant="text"
                  size="small"
                  onClick={() => { void handlePopOut(selectedTool); }}
                >
                  独立窗 ↗
                </Button>
              )} />
            )}
            {activeTab === "shortcuts" && onCreatePlaybook ? (
              <Button variant="glass" size="small" onClick={() => onCreatePlaybook(project.id)}>
                + 新建项目指令
              </Button>
            ) : (
              <Button variant="glass" size="small" onClick={() => onCreateMicroTool(project.id)}>
                + 新建微工具
              </Button>
            )}
            <div className="pp-header-more" ref={menuWrapRef}>
              <Tooltip content="项目工具箱操作" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-topbar-icon-btn"
                  data-active={menuOpen || undefined}
                  aria-label="项目工具箱操作"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setMenuOpen((open) => !open);
                    setConfirmClearData(false);
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="3.5" cy="8" r="1.2" />
                    <circle cx="8" cy="8" r="1.2" />
                    <circle cx="12.5" cy="8" r="1.2" />
                  </svg>
                </button>
              )} />

              {menuOpen && (
                <div className="tools-ws-menu" role="menu">
                  {selectedTool && (
                    <>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={selectedTool.showInLauncher}
                        className="tools-ws-menu-item"
                        disabled={busyMeta || !selectedTool.enabled}
                        onClick={() => { void handleToggleLauncher(selectedTool, !selectedTool.showInLauncher); }}
                      >
                        <span>在闪派中可见</span>
                        <span className="tools-ws-menu-check">{selectedTool.showInLauncher ? "✓" : ""}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleToggleEnabled(selectedTool, !selectedTool.enabled); }}
                      >
                        <span>{selectedTool.enabled ? "停用工具" : "启用工具"}</span>
                      </button>
                      <div className="tools-ws-menu-sep" role="separator" />
                      <div className="tools-ws-menu-meta">
                        <span>适用范围</span>
                      </div>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={effectiveToolScopeMode(selectedTool) === "project"}
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleSetToolScope(selectedTool, "project", project.id); }}
                      >
                        <span className="tools-ws-menu-proj-label">
                          <span className="pp-project-dot-xs" style={{ background: project.color }} aria-hidden="true" />
                          <span>仅「{project.name}」使用</span>
                        </span>
                        <span className="tools-ws-menu-check">{effectiveToolScopeMode(selectedTool) === "project" ? "✓" : ""}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={effectiveToolScopeMode(selectedTool) === "project_bound"}
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleSetToolScope(selectedTool, "project_bound"); }}
                      >
                        <span>所有项目复用（各项目数据独立）</span>
                        <span className="tools-ws-menu-check">{effectiveToolScopeMode(selectedTool) === "project_bound" ? "✓" : ""}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={effectiveToolScopeMode(selectedTool) === "global"}
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleSetToolScope(selectedTool, "global"); }}
                      >
                        <span>日常通用（不绑定项目）</span>
                        <span className="tools-ws-menu-check">{effectiveToolScopeMode(selectedTool) === "global" ? "✓" : ""}</span>
                      </button>
                      {otherActiveProjects.map((other) => (
                        <button
                          key={other.id}
                          type="button"
                          role="menuitem"
                          className="tools-ws-menu-item"
                          disabled={busyMeta}
                          onClick={() => { void handleSetToolScope(selectedTool, "project", other.id); }}
                        >
                          <span className="tools-ws-menu-proj-label">
                            <span className="pp-project-dot-xs" style={{ background: other.color }} aria-hidden="true" />
                            <span>移至「{other.name}」</span>
                          </span>
                        </button>
                      ))}
                      {effectiveToolScopeMode(selectedTool) === "project" && onGeneralizeMicroTool && (
                        <>
                          <div className="tools-ws-menu-sep" role="separator" />
                          <button
                            type="button"
                            role="menuitem"
                            className="tools-ws-menu-item"
                            disabled={busyMeta}
                            onClick={() => {
                              setMenuOpen(false);
                              onGeneralizeMicroTool(selectedTool, project);
                            }}
                          >
                            <span>让伙伴改造为通用工具…</span>
                          </button>
                        </>
                      )}
                      <div className="tools-ws-menu-sep" role="separator" />
                      <div className="tools-ws-menu-meta">
                        <span>{effectiveToolScopeMode(selectedTool) === "project_bound" ? `「${project.name}」数据` : "本地数据"}</span>
                        <span>
                          {toolDataInfo && toolDataInfo.fileCount > 0
                            ? `${toolDataInfo.fileCount} 文件 · ${formatBytesCompact(toolDataInfo.bytes)}`
                            : "暂无数据"}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleRevealToolSource(selectedTool); }}
                      >
                        <span>打开源码目录</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleRevealToolData(selectedTool); }}
                      >
                        <span>打开数据目录</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        data-destructive={confirmClearData || undefined}
                        disabled={busyMeta || !toolDataInfo || toolDataInfo.fileCount === 0}
                        onClick={() => {
                          if (confirmClearData) {
                            void handleClearToolData(selectedTool);
                          } else {
                            setConfirmClearData(true);
                          }
                        }}
                      >
                        <span>{confirmClearData ? "再次点击确认清空" : "清空本地数据"}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleExportKltool(selectedTool); }}
                      >
                        <span>导出 .kltool</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        data-destructive="true"
                        disabled={busyMeta}
                        onClick={() => {
                          setMenuOpen(false);
                          setDeleteTarget(selectedTool);
                          void loadToolDataInfo(selectedTool);
                        }}
                      >
                        <span>删除工具…</span>
                      </button>
                      <div className="tools-ws-menu-sep" role="separator" />
                    </>
                  )}
                  {onCreatePlaybook && activeTab !== "shortcuts" && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tools-ws-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        onCreatePlaybook(project.id);
                      }}
                    >
                      <span>+ 新建项目快捷指令</span>
                    </button>
                  )}
                  {activeTab === "shortcuts" && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tools-ws-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        onCreateMicroTool(project.id);
                      }}
                    >
                      <span>+ 新建项目微工具</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      importRef.current?.click();
                    }}
                  >
                    <span>导入 .kltool 到本项目…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    onClick={() => { void handleImportFolder(); }}
                  >
                    <span>导入工具文件夹到本项目…</span>
                  </button>
                  {hasMovableGlobalItems && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tools-ws-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        setMoveModalOpen(true);
                      }}
                    >
                      <span>从日常工具移入…</span>
                    </button>
                  )}
                  {onEditProject && (
                    <>
                      <div className="tools-ws-menu-sep" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        onClick={() => {
                          setMenuOpen(false);
                          onEditProject(project);
                        }}
                      >
                        <span>项目设置</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      />

      {notice && <div className="tools-ws-banner" data-tone="ok" role="status">{notice}</div>}
      {error && <div className="tools-ws-banner" data-tone="error" role="alert">{error}</div>}

      {isEmpty ? (
        <div className="proj-tools-empty">
          <div className="proj-tools-empty-card">
            <div className="proj-tools-empty-head">
              <span className="pp-project-dot-xs" style={{ background: project.color }} aria-hidden="true" />
              <span className="proj-tools-empty-title">「{project.name}」专属工具箱</span>
            </div>
            <p className="proj-tools-empty-copy">
              把只在这个项目里常用的小工具和 AI 指令收在这里。
              {project.defaultCwd
                ? "小工具会自动接入本项目目录，项目归档后自动收起，不会把日常工具栏弄乱。"
                : "项目内输入 / 时优先置顶，项目归档后自动收起，不会把日常工具栏弄乱。"}
            </p>
            <div className="proj-tools-empty-actions">
              <Button variant="filled" size="small" onClick={() => onCreateMicroTool(project.id)}>
                + 让伙伴制作项目微工具
              </Button>
              {onCreatePlaybook && (
                <Button variant="glass" size="small" onClick={() => onCreatePlaybook(project.id)}>
                  + 新建项目快捷指令
                </Button>
              )}
            </div>
            {hasMovableGlobalItems && (
              <div className="proj-tools-empty-foot">
                <span>已有放在日常工具里的小工具或指令？</span>
                <button
                  type="button"
                  className="pp-text-link"
                  onClick={() => setMoveModalOpen(true)}
                >
                  移入本项目 →
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="proj-tools-tabbar" role="tablist" aria-label={`${project.name} 工具与指令`}>
            {orderedTools.map((tool) => {
              const active = activeTab === tool.id;
              const isShared = effectiveToolScopeMode(tool) === "project_bound";
              return (
                <button
                  key={tool.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={isShared ? "所有项目复用：当前自动绑定本项目目录与独立数据" : undefined}
                  className="proj-tools-tab"
                  data-active={active || undefined}
                  data-disabled={!tool.enabled || undefined}
                  onClick={() => {
                    setActiveTab(tool.id);
                    setError("");
                  }}
                >
                  <SparkToolGlyph />
                  <span className="proj-tools-tab-label">{tool.title}</span>
                  {isShared && tool.enabled && <span className="proj-tools-tab-tag">多项目</span>}
                  {!tool.enabled && <span className="proj-tools-tab-tag">停用</span>}
                </button>
              );
            })}
            {orderedTools.length > 0 && <span className="proj-tools-tab-sep" aria-hidden="true" />}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "shortcuts"}
              className="proj-tools-tab"
              data-active={activeTab === "shortcuts" || undefined}
              onClick={() => {
                setActiveTab("shortcuts");
                setError("");
              }}
            >
              <span className="proj-tools-tab-slash" aria-hidden="true">/</span>
              <span className="proj-tools-tab-label">快捷指令</span>
              {projectPlaybooks.length > 0 && (
                <span className="proj-tools-tab-count">{projectPlaybooks.length}</span>
              )}
            </button>
          </div>

          <div className="proj-tools-stage-body">
            {activeTab === "shortcuts" ? (
              <ShortcutsPanelView
                playbooks={projectPlaybooks}
                projects={projects}
                agents={agents}
                scopeProject={project}
                onCreatePlaybook={onCreatePlaybook ? () => onCreatePlaybook(project.id) : undefined}
                onRunPlaybook={onRunPlaybook}
                onEditPlaybook={onEditPlaybook}
                onDeletePlaybook={onDeletePlaybook}
                onPlaybookToSchedule={onPlaybookToSchedule}
                onMovePlaybookProject={onMovePlaybookProject}
              />
            ) : selectedTool ? (
              !selectedTool.enabled ? (
                <div className="tools-ws-empty-stage">
                  <div className="tools-ws-empty-title">「{selectedTool.title}」已停用</div>
                  <Button
                    variant="filled"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => { void handleToggleEnabled(selectedTool, true); }}
                  >
                    重新启用
                  </Button>
                </div>
              ) : supportsA2UI ? (
                <div className="tools-ws-a2ui-frame">
                  <ToolPanelHost
                    key={activeHostKey}
                    toolId={selectedTool.id}
                    title={selectedTool.title}
                    initialInput={activeInitialInput}
                    projectId={project.id}
                    onOpenTool={handleOpenToolFromA2UI}
                    onUsageChanged={() => {
                      onToolsChanged?.();
                    }}
                  />
                </div>
              ) : (
                <div className="tools-ws-schema-scroll">
                  <div className="tools-ws-schema-inner">
                    <ToolSchemaForm
                      schema={selectedTool.inputSchema}
                      submitLabel="运行"
                      running={schemaRunning}
                      disabled={!selectedTool.enabled}
                      result={schemaResult}
                      error={schemaError}
                      onRun={handleSchemaRun}
                      onOpenLink={onOpenLink}
                    />
                  </div>
                </div>
              )
            ) : null}
          </div>
        </>
      )}

      <Modal
        open={moveModalOpen}
        title={`移入「${project.name}」`}
        description="把平时放在日常工具里的自定义工具或快捷指令移进本项目，移入后不再占用日常列表。"
        onCancel={() => { if (!busyMeta) setMoveModalOpen(false); }}
        className="pp-org-modal"
        actions={(
          <div className="pp-org-modal-footer">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={busyMeta}
              onClick={() => setMoveModalOpen(false)}
            >
              完成
            </button>
          </div>
        )}
      >
        <div className="proj-tools-move-list">
          {globalCustomTools.length > 0 && (
            <div className="proj-tools-move-group">
              <div className="proj-tools-move-group-title">全局自定义微工具</div>
              {globalCustomTools.map((tool) => (
                <div key={tool.id} className="proj-tools-move-row">
                  <div className="proj-tools-move-copy">
                    <span className="proj-tools-move-name">{tool.title}</span>
                    {tool.description && <span className="proj-tools-move-sub">{tool.description}</span>}
                  </div>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => {
                      void handleSetToolScope(tool, "project", project.id).then(() => {
                        setActiveTab(tool.id);
                      });
                    }}
                  >
                    移入
                  </Button>
                </div>
              ))}
            </div>
          )}

          {globalCustomPlaybooks.length > 0 && onMovePlaybookProject && (
            <div className="proj-tools-move-group">
              <div className="proj-tools-move-group-title">全局自定义快捷指令</div>
              {globalCustomPlaybooks.map((pb) => (
                <div key={pb.id} className="proj-tools-move-row">
                  <div className="proj-tools-move-copy">
                    <span className="proj-tools-move-name">{pb.title}</span>
                    {pb.description && <span className="proj-tools-move-sub">{pb.description}</span>}
                  </div>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => {
                      setBusyMeta(true);
                      void Promise.resolve(onMovePlaybookProject(pb.id, project.id))
                        .then(() => {
                          showNotice(`已将指令「${pb.title}」移入「${project.name}」`);
                        })
                        .finally(() => setBusyMeta(false));
                    }}
                  >
                    移入
                  </Button>
                </div>
              ))}
            </div>
          )}

          {!hasMovableGlobalItems && (
            <div className="proj-tools-move-empty">当前没有可从全局移入的自定义微工具或快捷指令。</div>
          )}
        </div>
      </Modal>

      <KltoolInstallReviewModal
        preview={pendingImport?.preview ?? null}
        busy={importBusy}
        error={importError}
        onCancel={() => {
          if (importBusy) return;
          setPendingImport(null);
          setImportError("");
        }}
        onConfirm={() => { void handleConfirmImport(); }}
      />

      <ToolDeleteConfirmModal
        tool={deleteTarget}
        dataInfo={toolDataInfo}
        busy={busyMeta}
        onCancel={() => {
          if (busyMeta) return;
          setDeleteTarget(null);
        }}
        onConfirm={(purgeData) => { void handleConfirmDelete(purgeData); }}
      />
    </div>
  );
}
