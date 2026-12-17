import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type {
  AgentProfile,
  KtoolImportPreview,
  QuickAction,
  TaskProject,
  ToolDataInfo,
  ToolExportResult,
  ToolRegistryRecord,
  ToolRunResult,
  ToolScopeMode,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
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
  downloadKtoolArchive,
  formatBytesCompact,
  KtoolInstallReviewModal,
  ToolDeleteConfirmModal,
} from "./MicroToolModals";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";
import { ToolSettingsModal } from "./ToolSettingsModal";

export interface ProjectToolsLaunchRequest {
  toolId?: string;
  tab?: "shortcuts";
  openMoveModal?: boolean;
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
  headerExtraActions,
  launchRequest,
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
  headerExtraActions?: ReactNode;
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
  const { tr } = useI18n();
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
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [disabledModalOpen, setDisabledModalOpen] = useState(false);
  const [moveModalOpen, setMoveModalOpen] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [toolDataInfo, setToolDataInfo] = useState<ToolDataInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ToolRegistryRecord | null>(null);
  const [pendingImport, setPendingImport] = useState<
    | { kind: "archive"; archiveBase64: string; preview: KtoolImportPreview }
    | { kind: "directory"; sourceDir: string; preview: KtoolImportPreview }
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
    setSettingsModalOpen(false);
    setDisabledModalOpen(false);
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
    if (launchRequest.openMoveModal) {
      setMoveModalOpen(true);
    }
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
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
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
    setSettingsModalOpen(false);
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
    if (settingsModalOpen && selectedTool) {
      void loadToolDataInfo(selectedTool);
    }
  }, [loadToolDataInfo, settingsModalOpen, selectedTool]);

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
      setError(typeof failure === "string" ? failure : tr("更新启停状态失败。", "Failed to update tool status."));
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
      setError(typeof failure === "string" ? failure : tr("更新闪派展示失败。", "Failed to update Quick Dispatch visibility."));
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
      if (scopeMode === "global" || (scopeMode === "project" && (targetProjectId ?? project.id) !== project.id)) {
        setSettingsModalOpen(false);
      }
      onToolsChanged?.();
      if (scopeMode === "global") {
        showNotice(tr("已将「{title}」设为日常通用工具", 'Set "{title}" as a global daily tool', { title: tool.title }));
      } else if (scopeMode === "project_bound") {
        showNotice(
          tr(
            "已将「{title}」设为所有项目复用（各项目数据独立）",
            'Set "{title}" as shared across all projects (isolated data per project)',
            { title: tool.title },
          ),
        );
      } else {
        const targetId = targetProjectId ?? project.id;
        const targetName = projects.find((p) => p.id === targetId)?.name ?? tr("目标项目", "Target Project");
        showNotice(
          tr("已将「{title}」移至项目「{project}」", 'Moved "{title}" to project "{project}"', {
            title: tool.title,
            project: targetName,
          }),
        );
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("切换工具归属失败。", "Failed to update tool scope."));
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKtool = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      const res = await invoke<ToolExportResult>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      downloadKtoolArchive(res);
      setMenuOpen(false);
      showNotice(
        tr("已导出 {filename}（{size}）", "Exported {filename} ({size})", {
          filename: res.filename,
          size: formatBytesCompact(res.sizeBytes),
        }),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("导出 .ktool 插件包失败。", "Failed to export .ktool package."));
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
      setError(typeof failure === "string" ? failure : tr("无法打开小工具数据目录。", "Unable to open Micro-Tool data folder."));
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
      setError(typeof failure === "string" ? failure : tr("无法打开小工具源码目录。", "Unable to open Micro-Tool source folder."));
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
      setMenuOpen(false);
      setSessionResetNonce((n) => n + 1);
      showNotice(
        isProjectBound
          ? tr("已清空「{title}」在「{project}」下的本地数据", 'Cleared local data for "{title}" in "{project}"', {
              title: tool.title,
              project: project.name,
            })
          : tr("已清空「{title}」的本地数据", 'Cleared local data for "{title}"', { title: tool.title }),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清空本地数据失败。", "Failed to clear local data."));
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
      showNotice(
        purgeData
          ? tr("已删除「{title}」并清空本地数据", 'Deleted "{title}" and cleared local data', { title: target.title })
          : tr("已删除「{title}」", 'Deleted "{title}"', { title: target.title }),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("删除小工具失败。", "Failed to delete Micro-Tool."));
    } finally {
      setBusyMeta(false);
    }
  };

  const handleImportKtool = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    setImportError("");
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      const preview = await invoke<KtoolImportPreview>("agent_workspace_rpc", {
        method: "tool_inspect_import",
        args: { archiveBase64 },
      });
      setPendingImport({ kind: "archive", archiveBase64, preview });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("解析 .ktool 插件包失败。", "Failed to inspect .ktool package."));
    }
  };

  const handleImportFolder = async () => {
    setMenuOpen(false);
    setError("");
    setImportError("");
    try {
      const sourceDir = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择导入到「{project}」的小工具文件夹", 'Select Micro-Tool folder to import into "{project}"', {
          project: project.name,
        }),
      });
      if (!sourceDir) return;
      const preview = await invoke<KtoolImportPreview>("agent_workspace_rpc", {
        method: "tool_inspect_import",
        args: { sourceDir },
      });
      setPendingImport({ kind: "directory", sourceDir, preview });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("解析小工具文件夹失败。", "Failed to inspect Micro-Tool folder."));
    }
  };

  const handleConfirmImport = async () => {
    if (!pendingImport || importBusy) return;
    setImportBusy(true);
    setImportError("");
    try {
      const saved = pendingImport.kind === "archive"
        ? await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
            method: "tool_import_ktool",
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
      showNotice(
        wasUpgrade
          ? tr("已升级「{title}」至 v{version}", 'Upgraded "{title}" to v{version}', {
              title: saved.title,
              version: saved.version,
            })
          : tr("已将「{title}」安装到「{project}」", 'Installed "{title}" into "{project}"', {
              title: saved.title,
              project: project.name,
            }),
      );
    } catch (failure) {
      setImportError(typeof failure === "string" ? failure : tr("安装插件包失败。", "Failed to install package."));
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
      setError(typeof failure === "string" ? failure : tr("打开独立工具窗口失败。", "Failed to open standalone tool window."));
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
      setSchemaError(
        typeof failure === "string"
          ? failure
          : failure instanceof Error
            ? failure.message
            : tr("运行小工具失败。", "Failed to run Micro-Tool."),
      );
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
        accept=".ktool,.ktool.json,.json,.zip"
        className="tools-ws-hidden-file"
        onChange={(e) => { void handleImportKtool(e); }}
      />

      <DeskHeader
        leading={sidebarToggle}
        title={isEmpty
          ? tr("工具箱", "Toolbox")
          : activeTab === "shortcuts"
            ? tr("快捷指令", "Quick Actions")
            : (selectedTool?.title ?? tr("工具箱", "Toolbox"))}
        badge={(
          <span className="pp-phase-pill">
            <span className="pp-project-dot-xs" style={{ background: project.color }} aria-hidden="true" />
            <span>
              {selectedTool && effectiveToolScopeMode(selectedTool) === "project_bound"
                ? tr("{project} · 多项目复用", "{project} · Shared Across Projects", { project: project.name })
                : project.name}
            </span>
          </span>
        )}
        actions={(
          <div className="pp-header-action-group">
            {activeTab === "shortcuts" && onCreatePlaybook ? (
              <Button variant="glass" size="small" onClick={() => onCreatePlaybook(project.id)}>
                {tr("+ 新建项目指令", "+ New Project Action")}
              </Button>
            ) : (
              <Button variant="glass" size="small" onClick={() => onCreateMicroTool(project.id)}>
                {tr("+ 新建小工具", "+ New Micro-Tool")}
              </Button>
            )}
            <div className="pp-header-more" ref={menuWrapRef}>
              <Tooltip content={tr("更多操作", "More actions")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-topbar-icon-btn"
                  data-active={menuOpen || undefined}
                  aria-label={tr("更多操作", "More actions")}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setMenuOpen((open) => !open);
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
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => {
                          setMenuOpen(false);
                          setSettingsModalOpen(true);
                          void loadToolDataInfo(selectedTool);
                        }}
                      >
                        <span>{tr("工具设置…", "Tool Settings…")}</span>
                      </button>
                      {supportsA2UI && selectedTool.enabled && (
                        <button
                          type="button"
                          role="menuitem"
                          className="tools-ws-menu-item"
                          onClick={() => {
                            setMenuOpen(false);
                            void handlePopOut(selectedTool);
                          }}
                        >
                          <span>{tr("在独立窗口打开", "Open in Standalone Window")}</span>
                        </button>
                      )}
                      {selectedTool.sourceKind !== "builtin" && (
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
                          <span>{tr("删除工具…", "Delete Tool…")}</span>
                        </button>
                      )}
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
                      <span>{tr("新建项目快捷指令", "New Project Quick Action")}</span>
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
                      <span>{tr("新建项目小工具", "New Project Micro-Tool")}</span>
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
                    <span>{tr("导入 .ktool…", "Import .ktool…")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    onClick={() => { void handleImportFolder(); }}
                  >
                    <span>{tr("导入工具文件夹…", "Import Tool Folder…")}</span>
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
                      <span>{tr("从日常工具移入…", "Move from Daily Tools…")}</span>
                    </button>
                  )}
                  {disabledTools.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tools-ws-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        setDisabledModalOpen(true);
                      }}
                    >
                      <span>{tr("已停用工具（{count}）…", "Disabled Tools ({count})…", { count: disabledTools.length })}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            {headerExtraActions}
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
              <span className="proj-tools-empty-title">
                {tr("「{project}」专属工具箱", '"{project}" Toolbox', { project: project.name })}
              </span>
            </div>
            <p className="proj-tools-empty-copy">
              {project.defaultCwd
                ? tr(
                    "把只在这个项目里常用的小工具和 AI 指令收在这里。小工具会自动接入本项目目录，项目归档后自动收起，不会把日常工具栏弄乱。",
                    "Keep Micro-Tools and AI Quick Actions specific to this project here. Micro-Tools automatically connect to this project directory and tuck away when the project is archived, keeping your daily toolbar clean.",
                  )
                : tr(
                    "把只在这个项目里常用的小工具和 AI 指令收在这里。项目内输入 / 时优先置顶，项目归档后自动收起，不会把日常工具栏弄乱。",
                    "Keep Micro-Tools and AI Quick Actions specific to this project here. They appear first when typing / inside this project and tuck away when archived, keeping your daily toolbar clean.",
                  )}
            </p>
            <div className="proj-tools-empty-actions">
              <Button variant="filled" size="small" onClick={() => onCreateMicroTool(project.id)}>
                {tr("+ 让伙伴制作项目小工具", "+ Ask Partner to Build Micro-Tool")}
              </Button>
              {onCreatePlaybook && (
                <Button variant="glass" size="small" onClick={() => onCreatePlaybook(project.id)}>
                  {tr("+ 新建项目快捷指令", "+ New Project Quick Action")}
                </Button>
              )}
            </div>
            {hasMovableGlobalItems && (
              <div className="proj-tools-empty-foot">
                <span>{tr("已有放在日常工具里的小工具或指令？", "Already have Micro-Tools or Quick Actions in Daily Tools?")}</span>
                <button
                  type="button"
                  className="pp-text-link"
                  onClick={() => setMoveModalOpen(true)}
                >
                  {tr("移入本项目 →", "Move into Project →")}
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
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
                  <div className="tools-ws-empty-title">
                    {tr("「{title}」已停用", '"{title}" is disabled', { title: selectedTool.title })}
                  </div>
                  <Button
                    variant="filled"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => { void handleToggleEnabled(selectedTool, true); }}
                  >
                    {tr("重新启用", "Re-enable")}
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
                    onOpenLink={onOpenLink}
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
                      submitLabel={tr("运行", "Run")}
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
      )}

      <Modal
        open={moveModalOpen}
        title={tr("移入「{project}」", 'Move to "{project}"', { project: project.name })}
        description={tr(
          "把平时放在日常工具里的自定义工具或快捷指令移进本项目，移入后不再占用日常列表。",
          "Move custom Micro-Tools or Quick Actions from Daily Tools into this project so they no longer clutter your daily list.",
        )}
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
              {tr("完成", "Done")}
            </button>
          </div>
        )}
      >
        <div className="proj-tools-move-list">
          {globalCustomTools.length > 0 && (
            <div className="proj-tools-move-group">
              <div className="proj-tools-move-group-title">{tr("全局自定义小工具", "Global Custom Micro-Tools")}</div>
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
                    {tr("移入", "Move In")}
                  </Button>
                </div>
              ))}
            </div>
          )}

          {globalCustomPlaybooks.length > 0 && onMovePlaybookProject && (
            <div className="proj-tools-move-group">
              <div className="proj-tools-move-group-title">{tr("全局自定义快捷指令", "Global Custom Quick Actions")}</div>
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
                          showNotice(
                            tr("已将指令「{title}」移入「{project}」", 'Moved Quick Action "{title}" to "{project}"', {
                              title: pb.title,
                              project: project.name,
                            }),
                          );
                        })
                        .finally(() => setBusyMeta(false));
                    }}
                  >
                    {tr("移入", "Move In")}
                  </Button>
                </div>
              ))}
            </div>
          )}

          {!hasMovableGlobalItems && (
            <div className="proj-tools-move-empty">
              {tr("当前没有可从全局移入的自定义小工具或快捷指令。", "No global custom Micro-Tools or Quick Actions available to move.")}
            </div>
          )}
        </div>
      </Modal>

      <KtoolInstallReviewModal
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

      <ToolSettingsModal
        open={settingsModalOpen}
        tool={selectedTool}
        projects={projects}
        currentProject={project}
        dataInfo={toolDataInfo}
        dataScopeLabel={
          selectedTool && effectiveToolScopeMode(selectedTool) === "project_bound"
            ? tr("「{project}」本地数据", '"{project}" local data', { project: project.name })
            : tr("本地数据与文件", "Local data & files")
        }
        busy={busyMeta}
        onClose={() => setSettingsModalOpen(false)}
        onToggleEnabled={(enabled) => {
          if (selectedTool) return handleToggleEnabled(selectedTool, enabled);
        }}
        onToggleLauncher={(visible) => {
          if (selectedTool) return handleToggleLauncher(selectedTool, visible);
        }}
        onSetScope={(scopeMode, targetProjectId) => {
          if (selectedTool) return handleSetToolScope(selectedTool, scopeMode, targetProjectId);
        }}
        onGeneralize={onGeneralizeMicroTool && selectedTool
          ? (sourceProject) => onGeneralizeMicroTool(selectedTool, sourceProject)
          : undefined}
        onRevealSource={() => {
          if (selectedTool) return handleRevealToolSource(selectedTool);
        }}
        onRevealData={() => {
          if (selectedTool) return handleRevealToolData(selectedTool);
        }}
        onClearData={() => {
          if (selectedTool) return handleClearToolData(selectedTool);
        }}
        onExport={() => {
          if (selectedTool) return handleExportKtool(selectedTool);
        }}
        onRequestDelete={selectedTool
          ? () => {
              setDeleteTarget(selectedTool);
              void loadToolDataInfo(selectedTool);
            }
          : undefined}
      />

      <Modal
        open={disabledModalOpen}
        title={tr("已停用工具（{count}）", "Disabled Tools ({count})", { count: disabledTools.length })}
        description={tr(
          "重新启用后会恢复到项目工具栏与会话伴随侧栏中。",
          "Re-enabled tools will return to the project toolbar and conversation companion sidebar.",
        )}
        onCancel={() => { if (!busyMeta) setDisabledModalOpen(false); }}
        className="pp-org-modal"
        actions={(
          <div className="pp-org-modal-footer">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={busyMeta}
              onClick={() => setDisabledModalOpen(false)}
            >
              {tr("完成", "Done")}
            </button>
          </div>
        )}
      >
        <div className="proj-tools-move-list">
          {disabledTools.length > 0 ? (
            disabledTools.map((disabledTool) => (
              <div key={disabledTool.id} className="proj-tools-move-row">
                <div className="proj-tools-move-copy">
                  <span className="proj-tools-move-name">{disabledTool.title}</span>
                  {disabledTool.description && (
                    <span className="proj-tools-move-sub">{disabledTool.description}</span>
                  )}
                </div>
                <div className="tool-settings-inline-actions">
                  <Button
                    variant="text"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => {
                      setDisabledModalOpen(false);
                      setActiveTab(disabledTool.id);
                      setError("");
                    }}
                  >
                    {tr("查看", "View")}
                  </Button>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busyMeta}
                    onClick={() => {
                      void handleToggleEnabled(disabledTool, true).then(() => {
                        setActiveTab(disabledTool.id);
                        if (disabledTools.length <= 1) setDisabledModalOpen(false);
                      });
                    }}
                  >
                    {tr("重新启用", "Re-enable")}
                  </Button>
                </div>
              </div>
            ))
          ) : (
            <div className="proj-tools-move-empty">{tr("当前没有已停用的工具。", "No disabled tools.")}</div>
          )}
        </div>
      </Modal>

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
