import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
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
import { Button, Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { effectiveToolScopeMode, partitionToolsByScope } from "../shared/capability-scope";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { findToolForTrigger } from "../shared/tool-triggers";
import { DeskHeader } from "./DeskHeader";
import {
  DeskListSidebar,
  DeskListSidebarToggle,
  DeskRailItem,
  DeskRailSectionHeader,
  useDeskListSidebar,
} from "./DeskListSidebar";
import { isMobileWebViewport } from "../shared/mobile-web";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import {
  arrayBufferToBase64,
  downloadKtoolArchive,
  formatBytesCompact,
  KtoolInstallReviewModal,
  ToolDeleteConfirmModal,
} from "./MicroToolModals";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";
import { ToolSettingsModal } from "./ToolSettingsModal";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import { tr as i18nTr, useI18n } from "../shared/i18n";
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
  const triggers = tool.triggers ?? [];
  const slugKey = tool.slug.toLowerCase();
  const iconKind = builtin?.icon
    ?? (triggers.includes("clipboard") || slugKey.includes("clipboard") ? "clipboard"
      : triggers.includes("json") || slugKey.includes("json") ? "json"
      : triggers.includes("qr_generate") || triggers.includes("qr_decode") || slugKey.includes("qr") ? "qr"
      : triggers.includes("diff") || slugKey.includes("diff") ? "diff"
      : triggers.includes("color") || slugKey.includes("color") ? "color"
      : triggers.includes("calc") || slugKey.includes("calc") ? "calc"
      : triggers.includes("image") || slugKey.includes("image") ? "image"
      : triggers.includes("files") || slugKey.includes("files") ? "files"
      : undefined);
  if (iconKind === "clipboard") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (iconKind === "json") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (iconKind === "qr") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
        <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
      </svg>
    );
  }
  if (iconKind === "diff") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  if (iconKind === "color") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m10.8 2.8 2.4 2.4-6.4 6.4-3.1.8.8-3.1 6.3-6.5Z" />
        <path d="m9 4.6 2.4 2.4" />
      </svg>
    );
  }
  if (iconKind === "calc") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.8" y="2" width="10.4" height="12" rx="2" />
        <path d="M5 4.8h6M5.2 8h1.5M9.3 8h1.5M5.2 10.8h1.5M9.3 10.8h1.5" />
      </svg>
    );
  }
  if (iconKind === "image") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
        <circle cx="5.8" cy="6.2" r="1.1" />
        <path d="M3.2 11.4 6.4 8.5l2.3 2 1.8-1.6 2.3 2.5" />
      </svg>
    );
  }
  if (iconKind === "files") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="7.2" cy="7.2" r="4.5" />
        <path d="m10.8 10.8 2.8 2.8" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
  revealListSeq = 0,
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
  onShareTool,
  onSharePlaybook,
}: {
  tools?: ToolRegistryRecord[];
  projects?: readonly TaskProject[];
  playbooks?: readonly QuickAction[];
  agents?: readonly AgentProfile[];
  revealListSeq?: number;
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
  onShareTool?: (tool: ToolRegistryRecord) => void;
  onSharePlaybook?: (playbook: QuickAction) => void;
}) {
  const { tr } = useI18n();
  const rail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.toolsRailOpen",
    defaultWidth: 256,
  });
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq !== prevRevealSeqRef.current) {
      prevRevealSeqRef.current = revealListSeq;
      if (!isMobileWebViewport()) {
        rail.setOpen(true);
      }
    }
  }, [revealListSeq, rail]);

  const [layoutRef, layoutWidth] = useContainerWidth<HTMLDivElement>();
  const paneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: layoutWidth,
      centerMin: 400,
      left: {
        open: rail.open,
        desired: rail.width,
        min: 210,
        max: 380,
      },
    }),
    [layoutWidth, rail.open, rail.width],
  );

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
  const [pendingImport, setPendingImport] = useState<
    | { kind: "archive"; archiveBase64: string; preview: KtoolImportPreview }
    | { kind: "directory"; sourceDir: string; preview: KtoolImportPreview }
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
      setError(typeof failure === "string" ? failure : i18nTr("无法读取小工具列表。", "Failed to load Micro-Tools list."));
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
    const keywords = [...(tool.keywords ?? []), ...(findBuiltinTool(tool.id)?.keywords ?? [])].join(" ");
    const projName = tool.projectId ? (projectsById.get(tool.projectId)?.name ?? "") : "";
    return `${tool.title} ${tool.slug} ${tool.description} ${tool.id} ${keywords} ${projName}`.toLowerCase().includes(q);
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
    return activeProjects.length === 1 ? activeProjects[0] : null;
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
      await loadTools();
      onToolsChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("更新闪派展示失败。", "Failed to update Quick Dispatch visibility."));
    } finally {
      setBusyMeta(false);
    }
  };

  const handleSetToolScope = async (
    tool: ToolRegistryRecord,
    scopeMode: Exclude<ToolScopeMode, "project">,
  ) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_scope",
        args: {
          id: tool.id,
          scopeMode,
          projectId: null,
        },
      });
      await loadTools();
      onToolsChanged?.();
      setMenuOpen(false);
      if (scopeMode === "global") {
        showNotice(tr("已将「{title}」设为日常通用工具", 'Set "{title}" as a general-purpose tool', { title: tool.title }));
      } else {
        showNotice(tr("已将「{title}」设为按项目使用", 'Set "{title}" to use project context', { title: tool.title }));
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
      showNotice(tr("已导出 {filename}（{size}）", "Exported {filename} ({size})", {
        filename: res.filename,
        size: formatBytesCompact(res.sizeBytes),
      }));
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
        ...(effectiveToolScopeMode(tool) === "project_bound" && effectivePreviewProjectId
          ? { projectId: effectivePreviewProjectId }
          : {}),
      });
      setMenuOpen(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("无法打开小工具数据目录。", "Unable to open Micro-Tool data folder."));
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
      setError(typeof failure === "string" ? failure : tr("无法打开小工具源码目录。", "Unable to open Micro-Tool source folder."));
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
          ? tr("已清空「{title}」在「{project}」下的本地数据", 'Cleared local data for "{title}" in "{project}"', {
            title: tool.title,
            project: selectedPreviewProject.name,
          })
          : tr("已清空「{title}」的本地数据", 'Cleared local data for "{title}"', { title: tool.title }),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清空本地数据失败。", "Failed to clear local data."));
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
      setError(typeof failure === "string" ? failure : tr("解析 .ktool 插件包失败。", "Failed to parse .ktool package."));
    }
  };

  const handleImportFolder = async () => {
    setMenuOpen(false);
    setError("");
    setImportError("");
    try {
      const sourceDir = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择小工具插件文件夹", "Select Micro-Tool Folder"),
      });
      if (!sourceDir) return;
      const preview = await invoke<KtoolImportPreview>("agent_workspace_rpc", {
        method: "tool_inspect_import",
        args: { sourceDir },
      });
      setPendingImport({ kind: "directory", sourceDir, preview });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("解析小工具文件夹失败。", "Failed to parse Micro-Tool folder."));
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
      showNotice(
        wasUpgrade
          ? tr("已升级「{title}」至 v{version}", 'Upgraded "{title}" to v{version}', { title: saved.title, version: saved.version })
          : tr("已安装「{title}」", 'Installed "{title}"', { title: saved.title }),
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
      const usesProject = effectiveToolScopeMode(tool) === "project_bound";
      const pid = usesProject ? effectivePreviewProjectId : undefined;
      if (usesProject && !pid) {
        setError(tr("请先选择本次使用的项目。", "Choose a project before opening this tool."));
        return;
      }
      const title = pid && selectedPreviewProject
        ? `${selectedPreviewProject.name} · ${tool.title}`
        : tool.title;
      await openPinnedToolWindow({
        toolId: tool.id,
        title,
        initialInput,
        ...(tool.defaultWindowSize ? { width: tool.defaultWindowSize.width, height: tool.defaultWindowSize.height } : {}),
        ...(pid ? { projectId: pid } : {}),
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
      setSchemaError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : tr("运行小工具失败。", "Failed to run Micro-Tool."));
    } finally {
      setSchemaRunning(false);
    }
  };

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const clean = nextToolId.trim();
    const target = tools.find((t) => t.id === clean || t.slug === clean)
      ?? (clean === "json-viewer" || clean === "keyline.json-viewer" ? findToolForTrigger(tools, "json") : undefined)
      ?? (clean === "qr-code" || clean === "keyline.qr-code" ? findToolForTrigger(tools, "qr_generate") : undefined)
      ?? (clean === "text-diff" || clean === "keyline.diff" ? findToolForTrigger(tools, "diff") : undefined);
    const resolvedId = target?.id ?? clean;
    if (pinned || !target) {
      void openPinnedToolWindow({ toolId: resolvedId, title: target?.title, initialInput }).catch(() => {});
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
        accept=".ktool,.ktool.json,.json,.zip"
        className="tools-ws-hidden-file"
        onChange={(e) => { void handleImportKtool(e); }}
      />

      <DeskHeader
        leading={(
          <DeskListSidebarToggle
            open={rail.open}
            onToggle={rail.toggle}
            label={tr("工具列表", "Tools List")}
          />
        )}
        title={shortcutsActive ? tr("快捷指令", "Quick Actions") : (selectedTool ? selectedTool.title : tr("工具", "Tools"))}
        actions={shortcutsActive ? (
          <div className="pp-header-action-group">
            <CapabilityBoundaryButton current="shortcut" />
            {onCreatePlaybook && (
              <Button variant="glass" size="small" onClick={onCreatePlaybook}>
                {tr("+ 新建指令", "+ New Quick Action")}
              </Button>
            )}
          </div>
        ) : (
          <div className="pp-header-action-group">
            <CapabilityBoundaryButton current="micro_tool" />
            <Button variant="glass" size="small" onClick={onCreateMicroTool}>
              {tr("+ 新建小工具", "+ New Micro-Tool")}
            </Button>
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
                          if (selectedTool.sourceKind !== "builtin") {
                            void loadToolDataInfo(selectedTool);
                          }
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
                          onClick={() => { void handleOpenDeleteModal(selectedTool); }}
                        >
                          <span>{tr("删除工具…", "Delete Tool…")}</span>
                        </button>
                      )}
                      <div className="tools-ws-menu-sep" role="separator" />
                    </>
                  )}
                  {selectedTool && selectedTool.sourceKind !== "builtin" && onShareTool && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tools-ws-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        onShareTool(selectedTool);
                      }}
                    >
                      <span>{tr("一键分享到广场 / 打包…", "Share to Marketplace / Export…")}</span>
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
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    disabled={busyMeta}
                    onClick={() => { void handleRevealToolSource(); }}
                  >
                    <span>{tr("打开源码总目录", "Open Source Directory")}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      />

      <div ref={layoutRef} className="pp-tasks-split-layout">
        <DeskListSidebar
          open={rail.open}
          width={paneLayout.leftWidth}
          minWidth={210}
          maxWidth={paneLayout.maxLeft}
          resizing={rail.resizing}
          onResizeWidth={rail.setWidth}
          onResetWidth={rail.resetWidth}
          onResizingChange={rail.setResizing}
          onRequestClose={() => rail.setOpen(false)}
          ariaLabel={tr("小工具列表", "Micro-Tools list")}
          header={(
            <div className="pp-task-rail-header">
              <div className="pp-task-rail-search-row">
                <label className="pp-chat-search">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                    <circle cx="7.2" cy="7.2" r="4.6" />
                    <path d="m10.7 10.7 2.8 2.8" />
                  </svg>
                  <input
                    type="text"
                    value={query}
                    aria-label={tr("搜索小工具", "Search Micro-Tools")}
                    placeholder={tr("搜索工具…", "Search tools…")}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {query && (
                    <Tooltip content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-chat-search-clear"
                        aria-label={tr("清空搜索", "Clear search")}
                        onClick={() => setQuery("")}
                      >
                        ×
                      </button>
                    )} />
                  )}
                </label>

                <Tooltip content={tr("新建小工具", "New Micro-Tool")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
                    aria-label={tr("新建小工具", "New Micro-Tool")}
                    onClick={onCreateMicroTool}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                      <path d="M8 3.2v9.6M3.2 8h9.6" />
                    </svg>
                  </button>
                )} />
              </div>
            </div>
          )}
          footer={(
            <DeskRailItem
              icon={<span className="tools-ws-shortcut-glyph">/</span>}
              label={tr("快捷指令", "Quick Actions")}
              trailing={globalPlaybooksCount > 0 ? (
                <span className="pp-rail-section-count">{globalPlaybooksCount}</span>
              ) : undefined}
              active={shortcutsActive}
              ariaCurrent={shortcutsActive ? "page" : undefined}
              onClick={() => setShortcutsActive(true)}
            />
          )}
        >
          {loading && tools.length === 0 ? (
            <div className="pp-task-rail-empty">
              <span>{tr("正在读取…", "Loading…")}</span>
            </div>
          ) : filteredGlobalTools.length === 0 && filteredSharedProjectTools.length === 0 && totalFilteredProjectTools === 0 ? (
            <div className="pp-task-rail-empty">
              <span>{query.trim() ? tr("未找到匹配工具", "No matching tools found") : tr("暂无工具", "No tools yet")}</span>
              {query.trim() && (
                <button type="button" className="pp-text-link" onClick={() => setQuery("")}>
                  {tr("清空搜索", "Clear search")}
                </button>
              )}
            </div>
          ) : (
            <>
              {(pinnedEnabledTools.length > 0 || otherEnabledTools.length > 0) && (
                <div className="pp-rail-group">
                  <DeskRailSectionHeader
                    title={tr("日常通用", "General")}
                    count={pinnedEnabledTools.length + otherEnabledTools.length}
                    titleAttr={tr("日常通用本地小工具，离线即开即用", "General local Micro-Tools, ready offline")}
                  />
                  <div className="pp-rail-list">
                    {pinnedEnabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <DeskRailItem
                          key={tool.id}
                          icon={<ToolGlyph tool={tool} />}
                          label={tool.title}
                          active={active}
                          ariaCurrent={active ? "page" : undefined}
                          keepActionsVisible
                          onClick={() => selectTool(tool.id)}
                          hoverActions={(
                            <Tooltip content={tr("取消置顶", "Unpin")} placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-rail-action-btn"
                                aria-label={tr("取消置顶", "Unpin")}
                                aria-pressed="true"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePin(tool.id);
                                }}
                              >
                                <PinGlyph filled />
                              </button>
                            )} />
                          )}
                        />
                      );
                    })}

                    {pinnedEnabledTools.length > 0 && otherEnabledTools.length > 0 && (
                      <div className="pp-rail-sep" role="separator" />
                    )}

                    {otherEnabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <DeskRailItem
                          key={tool.id}
                          icon={<ToolGlyph tool={tool} />}
                          label={tool.title}
                          active={active}
                          ariaCurrent={active ? "page" : undefined}
                          onClick={() => selectTool(tool.id)}
                          hoverActions={(
                            <Tooltip content={tr("置顶", "Pin")} placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-rail-action-btn"
                                aria-label={tr("置顶", "Pin")}
                                aria-pressed="false"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePin(tool.id);
                                }}
                              >
                                <PinGlyph filled={false} />
                              </button>
                            )} />
                          )}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {filteredSharedProjectTools.length > 0 && (
                <div className="pp-rail-group" data-separated="true">
                  <DeskRailSectionHeader
                    title={tr("所有项目复用", "Shared Across Projects")}
                    count={filteredSharedProjectTools.length}
                    titleAttr={tr("自动出现在每个项目的工具箱里，各项目使用各自目录与独立数据", "Automatically available in every project's toolbox with per-project directory and isolated data")}
                  />
                  <div className="pp-rail-list">
                    {filteredSharedProjectTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <DeskRailItem
                          key={tool.id}
                          icon={<ToolGlyph tool={tool} />}
                          label={tool.title}
                          active={active}
                          muted={!tool.enabled}
                          ariaCurrent={active ? "page" : undefined}
                          onClick={() => selectTool(tool.id)}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {disabledTools.length > 0 && (
                <div className="pp-rail-group" data-separated="true">
                  <DeskRailSectionHeader title={tr("已停用", "Disabled")} count={disabledTools.length} />
                  <div className="pp-rail-list">
                    {disabledTools.map((tool) => {
                      const active = !shortcutsActive && selectedTool?.id === tool.id;
                      return (
                        <DeskRailItem
                          key={tool.id}
                          icon={<ToolGlyph tool={tool} />}
                          label={tool.title}
                          active={active}
                          muted
                          ariaCurrent={active ? "page" : undefined}
                          onClick={() => selectTool(tool.id)}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {totalFilteredProjectTools > 0 && (() => {
                const isSearching = Boolean(query.trim());
                const expanded = isSearching || projectToolsExpanded;
                const hasActiveProjectTool = !shortcutsActive && Boolean(selectedToolProject);
                return (
                  <div className="pp-rail-group" data-separated="true">
                    <DeskRailSectionHeader
                      title={tr("原有项目设置", "Existing Project Setup")}
                      count={totalFilteredProjectTools}
                      collapsible
                      expanded={expanded}
                      hasActiveChild={hasActiveProjectTool}
                      leading={!expanded && hasActiveProjectTool && selectedToolProject ? (
                        <span
                          className="pp-project-dot-xs"
                          style={{ background: selectedToolProject.color }}
                          title={tr("当前正在查看「{name}」的工具", 'Currently viewing a tool from "{name}"', { name: selectedToolProject.name })}
                          aria-hidden="true"
                        />
                      ) : undefined}
                      onToggle={() => setProjectToolsExpanded((v) => !v)}
                    />

                    {expanded && (
                      <div className="pp-rail-subgroups" role="group" aria-label={tr("原有项目使用设置", "Existing project tool settings")}>
                        {filteredProjectGroups.map(({ project: grpProject, tools: grpTools }) => {
                          const projExpanded = isSearching || !collapsedProjectIds.includes(grpProject.id);
                          const projHasActive = !shortcutsActive && selectedToolProject?.id === grpProject.id;
                          return (
                            <div key={grpProject.id} className="pp-rail-group">
                              <DeskRailSectionHeader
                                title={grpProject.name}
                                count={grpTools.length}
                                collapsible
                                expanded={projExpanded}
                                hasActiveChild={projHasActive}
                                leading={(
                                  <span
                                    className="pp-project-dot-xs"
                                    style={{ background: grpProject.color }}
                                    aria-hidden="true"
                                  />
                                )}
                                onToggle={() => {
                                  setCollapsedProjectIds((prev) =>
                                    prev.includes(grpProject.id)
                                      ? prev.filter((id) => id !== grpProject.id)
                                      : [...prev, grpProject.id],
                                  );
                                }}
                              />
                              {projExpanded && (
                                <div className="pp-rail-list">
                                  {grpTools.map((tool) => {
                                    const active = !shortcutsActive && selectedTool?.id === tool.id;
                                    return (
                                      <DeskRailItem
                                        key={tool.id}
                                        icon={<ToolGlyph tool={tool} />}
                                        label={tool.title}
                                        active={active}
                                        muted={!tool.enabled}
                                        ariaCurrent={active ? "page" : undefined}
                                        onClick={() => selectTool(tool.id)}
                                      />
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
        </DeskListSidebar>

        <section className="tools-ws-stage" aria-label={shortcutsActive ? tr("快捷指令", "Quick Actions") : (selectedTool?.title || tr("工具舞台", "Tool Stage"))}>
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
              onSharePlaybook={onSharePlaybook}
            />
          ) : selectedTool ? (
            <>
              {selectedToolProject && (
                <div className="tools-ws-scope-bar">
                  <span className="tools-ws-scope-bar-lead">
                    <span className="pp-project-dot-xs" style={{ background: selectedToolProject.color }} aria-hidden="true" />
                    <span>{tr("原有使用设置 · {name}", 'Existing setup · {name}', { name: selectedToolProject.name })}</span>
                  </span>
                  <span className="tools-ws-scope-bar-actions">
                    {onOpenProjectTools && (
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => onOpenProjectTools(selectedToolProject.id, selectedTool.id)}
                      >
                        {tr("在项目工具箱中打开 →", "Open in Project Toolbox →")}
                      </button>
                    )}
                    {onGeneralizeMicroTool && (
                      <button
                        type="button"
                        className="pp-text-link"
                        disabled={busyMeta}
                        onClick={() => onGeneralizeMicroTool(selectedTool, selectedToolProject)}
                      >
                        {tr("让伙伴改造为通用", "Ask Partner to Make General")}
                      </button>
                    )}
                  </span>
                </div>
              )}
              {selectedToolMode === "project_bound" && (
                <div className="tools-ws-scope-bar">
                  <span className="tools-ws-scope-bar-lead">
                    <span>{tr("按项目使用 · 数据独立", "Project context · Separate data")}</span>
                    {activeProjects.length > 0 && (
                      <label className="tools-ws-scope-picker">
                        <span>{tr("当前项目：", "Current project: ")}</span>
                        <select
                          aria-label={tr("选择本次使用的项目", "Choose a project for this run")}
                          value={selectedPreviewProject?.id ?? ""}
                          onChange={(e) => setPreviewProjectId(e.target.value)}
                        >
                          <option value="" disabled>{tr("选择项目", "Choose a project")}</option>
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
                        {tr("在「{name}」打开 →", 'Open in "{name}" →', { name: selectedPreviewProject.name })}
                      </button>
                    ) : (
                      <span className="tools-ws-scope-bar-hint">{tr("新建项目后，会自动出现在每个项目的工具箱中", "Once you create a project, this tool will appear automatically in its toolbox")}</span>
                    )}
                  </span>
                </div>
              )}
              {notice && <div className="tools-ws-banner" data-tone="ok" role="status">{notice}</div>}
              {error && <div className="tools-ws-banner" data-tone="error" role="alert">{error}</div>}

              <div className="tools-ws-stage-body">
                {!selectedTool.enabled ? (
                  <div className="tools-ws-empty-stage">
                    <div className="tools-ws-empty-title">{tr("「{title}」已停用", '"{title}" is disabled', { title: selectedTool.title })}</div>
                    <Button
                      variant="filled"
                      size="small"
                      disabled={busyMeta}
                      onClick={() => { void handleToggleEnabled(selectedTool, true); }}
                    >
                      {tr("重新启用", "Re-enable")}
                    </Button>
                  </div>
                ) : selectedToolMode === "project_bound" && !effectivePreviewProjectId ? (
                  <div className="tools-ws-empty-stage">
                    <div className="tools-ws-empty-title">
                      {activeProjects.length > 0
                        ? tr("选择本次使用的项目", "Choose a project for this run")
                        : tr("创建项目后即可使用此工具", "Create a project to use this tool")}
                    </div>
                  </div>
                ) : supportsA2UI ? (
                  <div className="tools-ws-a2ui-frame">
                    <ToolPanelHost
                      key={activeHostKey}
                      toolId={selectedTool.id}
                      title={selectedTool.title}
                      uiKind={selectedTool.uiKind}
                      pluginSlug={selectedTool.pluginSlug}
                      pluginToolSlug={selectedTool.pluginToolSlug}
                      initialInput={activeInitialInput}
                      projectId={effectivePreviewProjectId}
                      onOpenTool={handleOpenToolFromA2UI}
                      onOpenLink={onOpenLink}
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
                )}
              </div>
            </>
          ) : (
            <div className="tools-ws-empty-stage">
              <div className="tools-ws-empty-title">{tr("暂无小工具", "No Micro-Tools yet")}</div>
              <Button variant="filled" size="small" onClick={onCreateMicroTool}>
                {tr("+ 新建小工具", "+ New Micro-Tool")}
              </Button>
            </div>
          )}
        </section>
      </div>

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
        currentProject={selectedToolProject ?? selectedPreviewProject ?? undefined}
        dataInfo={toolDataInfo}
        dataScopeLabel={selectedToolMode === "project_bound" && selectedPreviewProject
          ? tr("「{name}」本地数据", 'Local data for "{name}"', { name: selectedPreviewProject.name })
          : tr("本地数据与文件", "Local data & files")}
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
        onSetScope={(scopeMode) => {
          if (selectedTool && scopeMode !== selectedToolMode) return handleSetToolScope(selectedTool, scopeMode);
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
        onRequestDelete={selectedTool && selectedTool.sourceKind !== "builtin" && selectedTool.sourceKind !== "plugin"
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
    </div>
  );
}
