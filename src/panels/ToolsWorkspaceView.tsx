import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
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
import { effectiveToolScopeMode, partitionToolsByScope } from "../shared/capability-scope";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { DeskHeader } from "./DeskHeader";
import {
  arrayBufferToBase64,
  downloadKltoolArchive,
  formatBytesCompact,
  KltoolInstallReviewModal,
  ToolDeleteConfirmModal,
} from "./MicroToolModals";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";
import { ToolSettingsModal } from "./ToolSettingsModal";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import "./tools-workspace.css";

const SELECTED_TOOL_STORAGE_KEY = "keyline.tools.selectedId.v1";
const PINNED_TOOLS_STORAGE_KEY = "keyline.tools.pinnedIds.v1";

function readStoredToolId(): string {
  try {
    return window.localStorage.getItem(SELECTED_TOOL_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function writeStoredToolId(id: string) {
  try {
    if (id) window.localStorage.setItem(SELECTED_TOOL_STORAGE_KEY, id);
  } catch {
    // ignore storage quota errors
  }
}

function readPinnedToolIds(): string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_TOOLS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

function writePinnedToolIds(ids: string[]) {
  try {
    window.localStorage.setItem(PINNED_TOOLS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage quota errors
  }
}

function PinGlyph({ filled }: { filled: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.8 2.6 13.4 6.2l-1.4 1.4-.9-.2-2.2 2.2.2 1.8-1 1-2.5-2.5-2.7 2.7-.6-.6 2.7-2.7-2.5-2.5 1-1 1.8.2 2.2-2.2-.2-.9 1.4-1.4Z" />
    </svg>
  );
}

function ToolGlyph({ tool }: { tool: ToolRegistryRecord }) {
  const builtin = findBuiltinTool(tool.id);
  if (builtin?.icon === "clipboard") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (builtin?.icon === "json") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (builtin?.icon === "qr") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
        <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
      </svg>
    );
  }
  if (builtin?.icon === "diff") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  if (builtin?.icon === "color") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m10.8 2.8 2.4 2.4-6.4 6.4-3.1.8.8-3.1 6.3-6.5Z" />
        <path d="m9 4.6 2.4 2.4" />
      </svg>
    );
  }
  if (builtin?.icon === "calc") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.8" y="2" width="10.4" height="12" rx="2" />
        <path d="M5 4.8h6M5.2 8h1.5M9.3 8h1.5M5.2 10.8h1.5M9.3 10.8h1.5" />
      </svg>
    );
  }
  if (builtin?.icon === "image") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
        <circle cx="5.8" cy="6.2" r="1.1" />
        <path d="M3.2 11.4 6.4 8.5l2.3 2 1.8-1.6 2.3 2.5" />
      </svg>
    );
  }
  if (builtin?.icon === "files") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="7.2" cy="7.2" r="4.5" />
        <path d="m10.8 10.8 2.8 2.8" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}

export interface ToolsWorkspaceLaunchRequest {
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce: number;
}

export function ToolsWorkspaceView({
  tools: externalTools,
  projects = [],
  playbooks = [],
  agents = [],
  launchRequest,
  openShortcuts,
  onConsumeOpenShortcuts,
  onCreateMicroTool,
  onGeneralizeMicroTool,
  onToolsChanged,
  onOpenLink,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onMovePlaybookProject,
  onOpenProjectTools,
}: {
  tools?: ToolRegistryRecord[];
  projects?: readonly TaskProject[];
  playbooks?: readonly QuickAction[];
  agents?: readonly AgentProfile[];
  launchRequest?: ToolsWorkspaceLaunchRequest | null;
  openShortcuts?: boolean;
  onConsumeOpenShortcuts?: () => void;
  onCreateMicroTool: () => void;
  onGeneralizeMicroTool?: (tool: ToolRegistryRecord, sourceProject?: TaskProject) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onCreatePlaybook?: () => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onOpenProjectTools?: (projectId: string, toolId?: string) => void;
}) {
  const [localTools, setLocalTools] = useState<ToolRegistryRecord[]>(() => externalTools ?? []);
  const [loading, setLoading] = useState(!externalTools || externalTools.length === 0);
  const [query, setQuery] = useState("");
  const [shortcutsActive, setShortcutsActive] = useState(() => Boolean(openShortcuts));
  const [projectToolsExpanded, setProjectToolsExpanded] = useState(false);
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<string[]>([]);
  const [previewProjectId, setPreviewProjectId] = useState<string>("");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedToolIds());
  const [selectedId, setSelectedId] = useState<string>(() => launchRequest?.toolId || readStoredToolId());
  const [handoffState, setHandoffState] = useState<{
    toolId: string;
    initialInput?: Record<string, unknown>;
    nonce: number;
  } | null>(() => (launchRequest ? { ...launchRequest } : null));
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [toolDataInfo, setToolDataInfo] = useState<ToolDataInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ToolRegistryRecord | null>(null);
  const [toolHubOpen, setToolHubOpen] = useState(false);
  const [toolHubLoading, setToolHubLoading] = useState(false);
  const [toolHubRegistryUrl, setToolHubRegistryUrl] = useState("");
  const [toolHubError, setToolHubError] = useState("");
  const [toolHubBusySlug, setToolHubBusySlug] = useState<string | null>(null);
  const [toolHubItems, setToolHubItems] = useState<{
    slug: string;
    title: string;
    description: string;
    version: string;
    author: string;
    category: string;
    source: string;
    tags: string[];
    installed: boolean;
    downloadUrl?: string;
    sha256?: string;
  }[]>([]);

  const loadToolHub = useCallback(async (registryUrl = "") => {
    setToolHubLoading(true);
    setToolHubError("");
    try {
      const res = await invoke<{ tools: typeof toolHubItems; remoteError?: string }>("agent_workspace_rpc", {
        method: "tool_hub_catalog",
        args: registryUrl.trim() ? { registryUrl: registryUrl.trim() } : {},
      });
      setToolHubItems(res.tools ?? []);
      if (res.remoteError) setToolHubError(res.remoteError);
    } catch (err) {
      setToolHubError(typeof err === "string" ? err : err instanceof Error ? err.message : "加载工具市场失败。");
    } finally {
      setToolHubLoading(false);
    }
  }, []);
  const [pendingImport, setPendingImport] = useState<
    | { kind: "archive"; archiveBase64: string; preview: KltoolImportPreview }
    | { kind: "directory"; sourceDir: string; preview: KltoolImportPreview }
    | null
  >(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState("");
  const [sessionResetNonce, setSessionResetNonce] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const lastAutoExpandedProjectToolRef = useRef<string | null>(null);

  useEffect(() => {
    if (externalTools && externalTools.length > 0) {
      setLocalTools(externalTools);
      setLoading(false);
    }
  }, [externalTools]);

  const loadTools = useCallback(async () => {
    try {
      const list = await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
        method: "tools_list",
        args: {},
      });
      if (Array.isArray(list)) setLocalTools(list);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法读取微工具列表。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  useEffect(() => {
    if (!openShortcuts) return;
    setShortcutsActive(true);
    onConsumeOpenShortcuts?.();
  }, [openShortcuts, onConsumeOpenShortcuts]);

  useEffect(() => {
    if (!launchRequest?.toolId) return;
    lastAutoExpandedProjectToolRef.current = null;
    setShortcutsActive(false);
    setSelectedId(launchRequest.toolId);
    writeStoredToolId(launchRequest.toolId);
    setHandoffState({ ...launchRequest });
  }, [launchRequest]);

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

  const tools = localTools;
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);

  const partitioned = useMemo(() => partitionToolsByScope(tools, projects), [tools, projects]);

  const matchesToolQuery = useCallback((tool: ToolRegistryRecord, q: string) => {
    const builtinKeywords = (findBuiltinTool(tool.id)?.keywords ?? []).join(" ");
    const projName = tool.projectId ? (projectsById.get(tool.projectId)?.name ?? "") : "";
    return `${tool.title} ${tool.slug} ${tool.description} ${tool.id} ${builtinKeywords} ${projName}`.toLowerCase().includes(q);
  }, [projectsById]);

  const filteredGlobalTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return partitioned.globalTools;
    return partitioned.globalTools.filter((tool) => matchesToolQuery(tool, q));
  }, [matchesToolQuery, partitioned.globalTools, query]);

  const filteredSharedProjectTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return partitioned.sharedProjectTools;
    return partitioned.sharedProjectTools.filter((tool) => matchesToolQuery(tool, q));
  }, [matchesToolQuery, partitioned.sharedProjectTools, query]);

  const filteredProjectGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return partitioned.projectGroups;
    return partitioned.projectGroups
      .map((group) => ({
        project: group.project,
        tools: group.tools.filter((tool) => matchesToolQuery(tool, q)),
      }))
      .filter((group) => group.tools.length > 0);
  }, [matchesToolQuery, partitioned.projectGroups, query]);

  const totalFilteredProjectTools = useMemo(
    () => filteredProjectGroups.reduce((sum, g) => sum + g.tools.length, 0),
    [filteredProjectGroups],
  );

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const togglePin = useCallback((toolId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(toolId)
        ? prev.filter((id) => id !== toolId)
        : [toolId, ...prev];
      writePinnedToolIds(next);
      return next;
    });
  }, []);

  const pinnedEnabledTools = useMemo(() => {
    const byId = new Map(filteredGlobalTools.filter((t) => t.enabled).map((t) => [t.id, t]));
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((tool): tool is ToolRegistryRecord => Boolean(tool));
  }, [filteredGlobalTools, pinnedIds]);

  const otherEnabledTools = useMemo(
    () => filteredGlobalTools.filter((t) => t.enabled && !pinnedSet.has(t.id)),
    [filteredGlobalTools, pinnedSet],
  );

  const disabledTools = useMemo(
    () => filteredGlobalTools.filter((t) => !t.enabled),
    [filteredGlobalTools],
  );

  const selectedTool = useMemo(() => {
    if (tools.length === 0) return null;
    const direct = tools.find((t) => t.id === selectedId || t.slug === selectedId);
    if (direct) return direct;
    const firstPinned = pinnedIds
      .map((id) => partitioned.globalTools.find((t) => t.id === id && t.enabled))
      .find((t): t is ToolRegistryRecord => Boolean(t));
    return firstPinned
      ?? partitioned.globalTools.find((t) => t.enabled)
      ?? partitioned.globalTools[0]
      ?? tools.find((t) => t.enabled)
      ?? tools[0]
      ?? null;
  }, [partitioned.globalTools, pinnedIds, selectedId, tools]);

  const selectedToolMode = selectedTool ? effectiveToolScopeMode(selectedTool) : "global";
  const selectedToolProject = useMemo(
    () => (selectedToolMode === "project" && selectedTool?.projectId ? projectsById.get(selectedTool.projectId) ?? null : null),
    [projectsById, selectedTool?.projectId, selectedToolMode],
  );
  const selectedPreviewProject = useMemo(() => {
    if (selectedToolMode !== "project_bound") return null;
    if (previewProjectId) {
      const matched = activeProjects.find((p) => p.id === previewProjectId);
      if (matched) return matched;
    }
    return activeProjects[0] ?? null;
  }, [activeProjects, previewProjectId, selectedToolMode]);
  const effectivePreviewProjectId = selectedToolMode === "project_bound" ? selectedPreviewProject?.id : undefined;

  const globalPlaybooksCount = useMemo(
    () => playbooks.filter((pb) => pb.isBuiltin || !pb.projectId || !projectsById.has(pb.projectId)).length,
    [playbooks, projectsById],
  );

  useEffect(() => {
    if (selectedTool && selectedTool.id !== selectedId) {
      setSelectedId(selectedTool.id);
      writeStoredToolId(selectedTool.id);
    }
  }, [selectedId, selectedTool]);

  useEffect(() => {
    if (!selectedToolProject || !selectedTool) return;
    if (lastAutoExpandedProjectToolRef.current === selectedTool.id) return;
    lastAutoExpandedProjectToolRef.current = selectedTool.id;
    setProjectToolsExpanded(true);
    setCollapsedProjectIds((prev) => prev.filter((id) => id !== selectedToolProject.id));
  }, [selectedTool, selectedToolProject]);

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
          ...(effectiveToolScopeMode(tool) === "project_bound" && effectivePreviewProjectId
            ? { projectId: effectivePreviewProjectId }
            : {}),
        },
      });
      setToolDataInfo(info);
    } catch {
      setToolDataInfo(null);
    }
  }, [effectivePreviewProjectId]);

  useEffect(() => {
    if (settingsModalOpen && selectedTool && selectedTool.sourceKind !== "builtin") {
      void loadToolDataInfo(selectedTool);
    }
  }, [loadToolDataInfo, settingsModalOpen, selectedTool]);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((prev) => (prev === text ? "" : prev)), 2400);
  }, []);

  const selectTool = useCallback((toolId: string, initialInput?: Record<string, unknown>) => {
    setShortcutsActive(false);
    setSelectedId(toolId);
    writeStoredToolId(toolId);
    setError("");
    if (initialInput) {
      setHandoffState({ toolId, initialInput, nonce: Date.now() });
    } else {
      setHandoffState(null);
    }
  }, []);

  const handleToggleEnabled = async (tool: ToolRegistryRecord, enabled: boolean) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_enabled",
        args: { id: tool.id, enabled },
      });
      await loadTools();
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
      await loadTools();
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
          ...(scopeMode === "project" ? { projectId: targetProjectId ?? null } : { projectId: null }),
        },
      });
      await loadTools();
      onToolsChanged?.();
      setMenuOpen(false);
      if (scopeMode === "global") {
        showNotice(`已将「${tool.title}」设为日常通用工具`);
      } else if (scopeMode === "project_bound") {
        showNotice(`已将「${tool.title}」设为所有项目复用（各项目数据独立）`);
      } else {
        const targetName = projectsById.get(targetProjectId ?? "")?.name ?? "目标项目";
        showNotice(`已将「${tool.title}」移入项目「${targetName}」`);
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
        ...(effectiveToolScopeMode(tool) === "project_bound" && effectivePreviewProjectId
          ? { projectId: effectivePreviewProjectId }
          : {}),
      });
      setMenuOpen(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法打开小工具数据目录。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleRevealToolSource = async (tool?: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_tool_source_reveal", { toolId: tool?.id ?? null });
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
      const isBound = effectiveToolScopeMode(tool) === "project_bound" && Boolean(effectivePreviewProjectId);
      const cleared = await invoke<ToolDataInfo>("agent_workspace_rpc", {
        method: "tool_data_clear",
        args: {
          toolId: tool.id,
          ...(isBound ? { projectId: effectivePreviewProjectId } : {}),
        },
      });
      setToolDataInfo(cleared);
      setMenuOpen(false);
      setSessionResetNonce((n) => n + 1);
      showNotice(
        isBound && selectedPreviewProject
          ? `已清空「${tool.title}」在「${selectedPreviewProject.name}」下的本地数据`
          : `已清空「${tool.title}」的本地数据`,
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清空本地数据失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleOpenDeleteModal = async (tool: ToolRegistryRecord) => {
    setMenuOpen(false);
    setDeleteTarget(tool);
    await loadToolDataInfo(tool);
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
      await loadTools();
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
        title: "选择微工具插件文件夹",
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
            args: { archiveBase64: pendingImport.archiveBase64 },
          })
        : await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
            method: "tool_import_package",
            args: { sourceDir: pendingImport.sourceDir },
          });
      const wasUpgrade = pendingImport.preview.isUpgrade;
      setPendingImport(null);
      await loadTools();
      onToolsChanged?.();
      selectTool(saved.id);
      setSessionResetNonce((n) => n + 1);
      showNotice(wasUpgrade ? `已升级「${saved.title}」至 v${saved.version}` : `已安装「${saved.title}」`);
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
      const pid = effectiveToolScopeMode(tool) === "project_bound" ? effectivePreviewProjectId : undefined;
      const title = pid && selectedPreviewProject
        ? `${selectedPreviewProject.name} · ${tool.title}`
        : tool.title;
      await openPinnedToolWindow({
        toolId: tool.id,
        title,
        initialInput,
        ...(pid ? { projectId: pid } : {}),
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
          ...(effectivePreviewProjectId ? { projectId: effectivePreviewProjectId } : {}),
        },
      });
      setSchemaResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      void loadTools();
      onToolsChanged?.();
    } catch (failure) {
      setSchemaError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行微工具失败。");
    } finally {
      setSchemaRunning(false);
    }
  };

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const target = tools.find((t) => t.id === nextToolId);
    if (pinned || !target) {
      void openPinnedToolWindow({ toolId: nextToolId, title: target?.title, initialInput }).catch(() => {});
      return;
    }
    selectTool(target.id, initialInput);
  }, [selectTool, tools]);

  const activeInitialInput = selectedTool && handoffState?.toolId === selectedTool.id
    ? handoffState.initialInput
    : undefined;
  const activeHostKey = selectedTool
    ? `${selectedTool.id}:${effectivePreviewProjectId ?? "global"}:${handoffState?.toolId === selectedTool.id ? handoffState.nonce : 0}:${sessionResetNonce}`
    : "none";
  const supportsA2UI = selectedTool ? toolSupportsA2UIPanel(selectedTool) : false;

  return (
    <div className="pp-view-shell">
      <input
        ref={importRef}
        type="file"
        accept=".kltool,.kltool.json,.json,.zip"
        className="tools-ws-hidden-file"
        onChange={(e) => { void handleImportKltool(e); }}
      />

      <DeskHeader
        title={shortcutsActive ? "快捷指令" : (selectedTool ? selectedTool.title : "工具")}
        actions={shortcutsActive ? (
          <div className="pp-header-action-group">
            <CapabilityBoundaryButton current="shortcut" />
            {onCreatePlaybook && (
              <Button variant="glass" size="small" onClick={onCreatePlaybook}>
                + 新建指令
              </Button>
            )}
          </div>
        ) : (
          <div className="pp-header-action-group">
            <CapabilityBoundaryButton current="micro_tool" />
            <Button
              variant="glass"
              size="small"
              onClick={() => {
                setToolHubOpen(true);
                void loadToolHub(toolHubRegistryUrl);
              }}
            >
              工具市场
            </Button>
            <Button variant="glass" size="small" onClick={onCreateMicroTool}>
              + 新建微工具
            </Button>
            <div className="pp-header-more" ref={menuWrapRef}>
              <Tooltip content="更多操作" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pp-topbar-icon-btn"
                  data-active={menuOpen || undefined}
                  aria-label="更多操作"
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
                          if (selectedTool.sourceKind !== "builtin") {
                            void loadToolDataInfo(selectedTool);
                          }
                        }}
                      >
                        <span>工具设置…</span>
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
                          <span>在独立窗口打开</span>
                        </button>
                      )}
                      {selectedTool.sourceKind !== "builtin" && (
                        <button
                          type="button"
                          role="menuitem"
                          className="tools-ws-menu-item"
                          data-destructive="true"
                          disabled={busyMeta}
                          onClick={() => { void handleOpenDeleteModal(selectedTool); }}
                        >
                          <span>删除工具…</span>
                        </button>
                      )}
                      <div className="tools-ws-menu-sep" role="separator" />
                    </>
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
                    <span>导入 .kltool…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    onClick={() => { void handleImportFolder(); }}
                  >
                    <span>导入工具文件夹…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    disabled={busyMeta}
                    onClick={() => { void handleRevealToolSource(); }}
                  >
                    <span>打开源码总目录</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      />

      <div className="tools-ws-layout">
        <aside className="tools-ws-rail" aria-label="微工具列表">
          {tools.length > 6 && (
            <div className="tools-ws-rail-search">
              <input
                type="search"
                className="tools-ws-search-input"
                value={query}
                placeholder="搜索工具…"
                aria-label="搜索微工具"
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          <nav className="tools-ws-rail-scroll">
            {loading && tools.length === 0 ? (
              <div className="tools-ws-rail-muted">正在读取…</div>
            ) : filteredGlobalTools.length === 0 && filteredSharedProjectTools.length === 0 && totalFilteredProjectTools === 0 ? (
              <div className="tools-ws-rail-muted">
                {query.trim() ? "未找到匹配工具" : "暂无工具"}
              </div>
            ) : (
              <>
                {(pinnedEnabledTools.length > 0 || otherEnabledTools.length > 0) && (
                  <div className="tools-ws-group">
                    <div className="tools-ws-group-title" title="日常通用本地小工具，离线即开即用">
                      <span>日常通用</span>
                    </div>
                    {pinnedEnabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                          data-pinned="true"
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                          <Tooltip content="取消置顶" placement="down" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="tools-ws-pin-btn"
                              aria-label="取消置顶"
                              aria-pressed="true"
                              onClick={() => togglePin(tool.id)}
                            >
                              <PinGlyph filled />
                            </button>
                          )} />
                        </div>
                      );
                    })}

                    {pinnedEnabledTools.length > 0 && otherEnabledTools.length > 0 && (
                      <div className="tools-ws-rail-sep" role="separator" />
                    )}

                    {otherEnabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                          <Tooltip content="置顶" placement="down" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="tools-ws-pin-btn"
                              aria-label="置顶"
                              aria-pressed="false"
                              onClick={() => togglePin(tool.id)}
                            >
                              <PinGlyph filled={false} />
                            </button>
                          )} />
                        </div>
                      );
                    })}
                  </div>
                )}

                {filteredSharedProjectTools.length > 0 && (
                  <div className="tools-ws-group">
                    <div className="tools-ws-group-title" title="自动出现在每个项目的工具箱里，各项目使用各自目录与独立数据">
                      <span>所有项目复用</span>
                    </div>
                    {filteredSharedProjectTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                          data-disabled={!tool.enabled || undefined}
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {disabledTools.length > 0 && (
                  <div className="tools-ws-group">
                    <div className="tools-ws-group-title">
                      <span>已停用</span>
                    </div>
                    {disabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                          data-disabled="true"
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {totalFilteredProjectTools > 0 && (() => {
                  const isSearching = Boolean(query.trim());
                  const expanded = isSearching || projectToolsExpanded;
                  const hasActiveProjectTool = !shortcutsActive && Boolean(selectedToolProject);
                  return (
                    <div className="tools-ws-group is-project-section">
                      <button
                        type="button"
                        className="tools-ws-group-toggle"
                        data-has-active={(!expanded && hasActiveProjectTool) || undefined}
                        aria-expanded={expanded}
                        onClick={() => setProjectToolsExpanded((v) => !v)}
                      >
                        <span className="tools-ws-group-toggle-label">项目专属</span>
                        <svg
                          className="pp-task-rail-chevron"
                          data-expanded={expanded || undefined}
                          width="9"
                          height="9"
                          viewBox="0 0 12 12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M4.3 2.5 7.8 6 4.3 9.5" />
                        </svg>
                        {!expanded && hasActiveProjectTool && selectedToolProject && (
                          <span
                            className="pp-project-dot-xs tools-ws-group-active-dot"
                            style={{ background: selectedToolProject.color }}
                            title={`当前正在查看「${selectedToolProject.name}」的工具`}
                            aria-hidden="true"
                          />
                        )}
                        <span className="tools-ws-group-count">{totalFilteredProjectTools}</span>
                      </button>

                      {expanded && (
                        <div className="tools-ws-proj-groups" role="group" aria-label="按项目分组的专属工具">
                          {filteredProjectGroups.map(({ project: grpProject, tools: grpTools }) => {
                            const projExpanded = isSearching || !collapsedProjectIds.includes(grpProject.id);
                            const projHasActive = !shortcutsActive && selectedToolProject?.id === grpProject.id;
                            return (
                              <div key={grpProject.id} className="tools-ws-proj-subgroup">
                                <button
                                  type="button"
                                  className="tools-ws-proj-subhead"
                                  data-has-active={(!projExpanded && projHasActive) || undefined}
                                  aria-expanded={projExpanded}
                                  onClick={() => {
                                    setCollapsedProjectIds((prev) =>
                                      prev.includes(grpProject.id)
                                        ? prev.filter((id) => id !== grpProject.id)
                                        : [...prev, grpProject.id],
                                    );
                                  }}
                                >
                                  <span className="pp-project-dot-xs" style={{ background: grpProject.color }} aria-hidden="true" />
                                  <span className="tools-ws-proj-subhead-name">{grpProject.name}</span>
                                  <svg
                                    className="pp-task-rail-chevron"
                                    data-expanded={projExpanded || undefined}
                                    width="9"
                                    height="9"
                                    viewBox="0 0 12 12"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.6"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    aria-hidden="true"
                                  >
                                    <path d="M4.3 2.5 7.8 6 4.3 9.5" />
                                  </svg>
                                  <span className="tools-ws-group-count">{grpTools.length}</span>
                                </button>
                                {projExpanded && (
                                  <div className="tools-ws-proj-items">
                                    {grpTools.map((tool) => {
                                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                                      return (
                                        <div
                                          key={tool.id}
                                          className="tools-ws-nav-row"
                                          data-selected={active || undefined}
                                          data-disabled={!tool.enabled || undefined}
                                        >
                                          <button
                                            type="button"
                                            className="tools-ws-nav-item"
                                            aria-current={active ? "page" : undefined}
                                            onClick={() => selectTool(tool.id)}
                                          >
                                            <span className="tools-ws-nav-icon">
                                              <ToolGlyph tool={tool} />
                                            </span>
                                            <span className="tools-ws-nav-text">{tool.title}</span>
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </nav>

          <div className="tools-ws-rail-footer">
            <button
              type="button"
              className="pp-task-rail-foot-btn"
              aria-current={shortcutsActive ? "page" : undefined}
              data-active={shortcutsActive || undefined}
              onClick={() => setShortcutsActive(true)}
            >
              <span className="tools-ws-shortcut-glyph" aria-hidden="true">/</span>
              <span className="pp-task-rail-foot-label">快捷指令</span>
              {globalPlaybooksCount > 0 && (
                <span className="pp-project-rail-count" data-muted="true">{globalPlaybooksCount}</span>
              )}
            </button>
          </div>
        </aside>

        <section className="tools-ws-stage" aria-label={shortcutsActive ? "快捷指令" : (selectedTool?.title || "工具舞台")}>
          {shortcutsActive ? (
            <ShortcutsPanelView
              playbooks={playbooks}
              projects={projects}
              agents={agents}
              query={query}
              onCreatePlaybook={onCreatePlaybook}
              onRunPlaybook={onRunPlaybook}
              onEditPlaybook={onEditPlaybook}
              onDeletePlaybook={onDeletePlaybook}
              onPlaybookToSchedule={onPlaybookToSchedule}
              onMovePlaybookProject={onMovePlaybookProject}
              onOpenProjectTools={onOpenProjectTools ? ((pid) => onOpenProjectTools(pid)) : undefined}
            />
          ) : selectedTool ? (
            <>
              {selectedToolProject && (
                <div className="tools-ws-scope-bar">
                  <span className="tools-ws-scope-bar-lead">
                    <span className="pp-project-dot-xs" style={{ background: selectedToolProject.color }} aria-hidden="true" />
                    <span>此工具仅属于项目「{selectedToolProject.name}」</span>
                  </span>
                  <span className="tools-ws-scope-bar-actions">
                    {onOpenProjectTools && (
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => onOpenProjectTools(selectedToolProject.id, selectedTool.id)}
                      >
                        在项目工具箱中打开 →
                      </button>
                    )}
                    {onGeneralizeMicroTool && (
                      <button
                        type="button"
                        className="pp-text-link"
                        disabled={busyMeta}
                        onClick={() => onGeneralizeMicroTool(selectedTool, selectedToolProject)}
                      >
                        让伙伴改造为通用
                      </button>
                    )}
                  </span>
                </div>
              )}
              {selectedToolMode === "project_bound" && (
                <div className="tools-ws-scope-bar">
                  <span className="tools-ws-scope-bar-lead">
                    <span>所有项目复用 · 各项目数据独立</span>
                    {activeProjects.length > 0 && selectedPreviewProject && (
                      <label className="tools-ws-scope-picker">
                        <span>当前项目：</span>
                        <select
                          aria-label="选择要预览的项目"
                          value={selectedPreviewProject.id}
                          onChange={(e) => setPreviewProjectId(e.target.value)}
                        >
                          {activeProjects.map((proj) => (
                            <option key={proj.id} value={proj.id}>{proj.name}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </span>
                  <span className="tools-ws-scope-bar-actions">
                    {selectedPreviewProject && onOpenProjectTools ? (
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => onOpenProjectTools(selectedPreviewProject.id, selectedTool.id)}
                      >
                        在「{selectedPreviewProject.name}」打开 →
                      </button>
                    ) : (
                      <span className="tools-ws-scope-bar-hint">新建项目后，会自动出现在每个项目的工具箱中</span>
                    )}
                  </span>
                </div>
              )}
              {notice && <div className="tools-ws-banner" data-tone="ok" role="status">{notice}</div>}
              {error && <div className="tools-ws-banner" data-tone="error" role="alert">{error}</div>}

              <div className="tools-ws-stage-body">
                {!selectedTool.enabled ? (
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
                      projectId={effectivePreviewProjectId}
                      onOpenTool={handleOpenToolFromA2UI}
                      onUsageChanged={() => {
                        void loadTools();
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
                )}
              </div>
            </>
          ) : (
            <div className="tools-ws-empty-stage">
              <div className="tools-ws-empty-title">暂无微工具</div>
              <Button variant="filled" size="small" onClick={onCreateMicroTool}>
                + 新建微工具
              </Button>
            </div>
          )}
        </section>
      </div>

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

      <ToolSettingsModal
        open={settingsModalOpen}
        tool={selectedTool}
        projects={projects}
        currentProject={selectedToolProject ?? selectedPreviewProject ?? undefined}
        dataInfo={toolDataInfo}
        dataScopeLabel={selectedToolMode === "project_bound" && selectedPreviewProject
          ? `「${selectedPreviewProject.name}」本地数据`
          : "本地数据与文件"}
        busy={busyMeta}
        pinned={selectedTool ? pinnedSet.has(selectedTool.id) : false}
        onClose={() => setSettingsModalOpen(false)}
        onTogglePinned={selectedTool ? () => togglePin(selectedTool.id) : undefined}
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
          if (selectedTool) return handleExportKltool(selectedTool);
        }}
        onRequestDelete={selectedTool && selectedTool.sourceKind !== "builtin"
          ? () => { void handleOpenDeleteModal(selectedTool); }
          : undefined}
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

      <Modal
        open={toolHubOpen}
        onCancel={() => { if (!toolHubBusySlug) setToolHubOpen(false); }}
        title="Keyline 工具市场 (Tool Hub)"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="url"
              placeholder="可选：输入自定义 HTTPS Tool Hub 仓库 JSON 地址…"
              value={toolHubRegistryUrl}
              onChange={(e) => setToolHubRegistryUrl(e.target.value)}
              style={{ flex: 1, padding: "6px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)" }}
            />
            <Button variant="capsule" size="small" disabled={toolHubLoading} onClick={() => void loadToolHub(toolHubRegistryUrl)}>
              {toolHubLoading ? "加载中…" : "刷新"}
            </Button>
          </div>
          {toolHubError && <p className="keyline-error-text" role="alert" style={{ margin: 0, fontSize: 12 }}>{toolHubError}</p>}
          <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 420, overflowY: "auto" }}>
            {toolHubItems.map((item) => (
              <div
                key={`${item.source}:${item.slug}`}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 12,
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border-subtle, rgba(127,127,127,0.18))",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>
                    {item.title} <span style={{ fontSize: 11, color: "var(--muted)", fontWeight: 400 }}>v{item.version} · {item.author}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>{item.description}</div>
                </div>
                <Button
                  variant={item.installed ? "capsule" : "filled"}
                  size="small"
                  disabled={Boolean(toolHubBusySlug)}
                  onClick={async () => {
                    setToolHubBusySlug(item.slug);
                    setToolHubError("");
                    try {
                      const res = await invoke<{ tool: ToolRegistryRecord }>("agent_workspace_rpc", {
                        method: "tool_hub_install",
                        args: {
                          slug: item.slug,
                          ...(item.downloadUrl ? { downloadUrl: item.downloadUrl } : {}),
                          ...(item.sha256 ? { sha256: item.sha256 } : {}),
                        },
                      });
                      await loadToolHub(toolHubRegistryUrl);
                      void loadTools();
                      onToolsChanged?.();
                      if (res?.tool?.id) {
                        selectTool(res.tool.id);
                        setToolHubOpen(false);
                      }
                    } catch (err) {
                      setToolHubError(typeof err === "string" ? err : err instanceof Error ? err.message : "安装失败。");
                    } finally {
                      setToolHubBusySlug(null);
                    }
                  }}
                >
                  {toolHubBusySlug === item.slug ? "安装中…" : item.installed ? "重新安装" : "一键安装"}
                </Button>
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </div>
  );
}
