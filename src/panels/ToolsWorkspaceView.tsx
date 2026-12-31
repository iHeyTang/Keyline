import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { A2UISurfaceState } from "../../packages/agent/a2ui.ts";
import { ToolGlyph } from "./ToolGlyph";
import type { ShareViewModalTarget } from "./ShareViewModal";
import type {
  AgentProfile,
  BrowserWorkspaceSnapshot,
  KtoolImportPreview,
  MatterSummary,
  QuickAction,
  TaskProject,
  ToolDataInfo,
  ToolExportResult,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { WorkbenchToolPanel } from "../a2ui/WorkbenchToolPanel";
import { ConversationSidebar, ConversationSidebarDrawer, ConversationSidebarToggle } from "./ConversationSidebar";
import {
  TOOL_SIDEBAR_MIN, useToolWorkbench, type ToolWorkbenchActions, type ToolWorkbenchPartner,
  type ToolWorkbenchSession, type ToolWorkbenchTask,
} from "./ToolWorkbenchSidebar";
import { filterTools } from "./tool-search";
import { useWindowsWorkspaceLayout } from "./windows-workspace";
import { setInstalledToolsCache } from "../shared/installed-tools-store";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { findToolForTrigger } from "../shared/tool-triggers";
import type { ToolContextCapture } from "../shared/tool-view-context";
import { DeskHeader, useDeskContentWidth } from "./DeskHeader";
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
import type { SchemaRunStatus } from "./WorkbenchSchemaTool";
import { ToolSettingsModal } from "./ToolSettingsModal";
import { ShortcutsPanelView } from "./ShortcutsPanelView";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import { useNotice } from "../shared/FloatingNotice";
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

export interface ToolsWorkspaceLaunchRequest {
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce: number;
  intent?: "manage";
  focusTask?: boolean;
}

export function ToolsWorkspaceView({
  tools: externalTools,
  projects = [],
  playbooks = [],
  agents = [],
  revealListSeq = 0,
  activeOrgId,
  launchRequest,
  onConsumeManageRequest,
  onDiscover,
  openShortcuts,
  onConsumeOpenShortcuts,
  onCreateMicroTool,
  onToolsChanged,
  onOpenLink,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onToolToSchedule,
  onMovePlaybookProject,
  onOpenProjectShortcuts,
  onShareTool,
  onShareToolSurface,
  onSharePlaybook,
  onCreateToolTask,
  onSelectToolPartner,
  matters = [],
  recentMatterId,
  onSelectToolMatter,
  onToolViewChange,
  toolCaptureRef,
  workbenchSession,
  toolTask,
  toolPartner,
  browserSnapshot,
  onBrowserSnapshotChange,
  browserOccluded,
  onOpenBrowserSettings,
  onOpenFullBrowser,
}: ToolWorkbenchActions & {
  tools?: ToolRegistryRecord[];
  projects?: readonly TaskProject[];
  playbooks?: readonly QuickAction[];
  agents?: readonly AgentProfile[];
  revealListSeq?: number;
  activeOrgId?: string;
  launchRequest?: ToolsWorkspaceLaunchRequest | null;
  onConsumeManageRequest?: () => void;
  onDiscover?: (kind: "tool" | "playbook") => void;
  openShortcuts?: boolean;
  onConsumeOpenShortcuts?: () => void;
  onCreateMicroTool: (brief?: string) => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
  onCreatePlaybook?: () => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onToolToSchedule?: (tool: ToolRegistryRecord, input?: Record<string, unknown>) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onOpenProjectShortcuts?: (projectId: string) => void;
  onShareTool?: (tool: ToolRegistryRecord) => void;
  onShareToolSurface?: (target: Extract<ShareViewModalTarget, { kind: "tool_surface" }>) => void;
  onSharePlaybook?: (playbook: QuickAction) => void;
  matters?: readonly MatterSummary[];
  recentMatterId?: string | null;
  onToolViewChange?: (tool: ToolRegistryRecord | null, viewKey: string, initialInput?: Record<string, unknown>) => void;
  toolCaptureRef?: React.RefObject<ToolContextCapture | null>;
  workbenchSession?: ToolWorkbenchSession;
  toolTask?: ToolWorkbenchTask;
  toolPartner?: ToolWorkbenchPartner;
  browserSnapshot?: BrowserWorkspaceSnapshot | null;
  onBrowserSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  browserOccluded?: boolean;
  onOpenBrowserSettings?: () => void;
  onOpenFullBrowser?: (tabId?: string | null) => void;
}) {
  const { tr } = useI18n();
  const rail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.toolsRailOpen",
    defaultWidth: 256,
  });
  const deskContentWidth = useDeskContentWidth();
  const [layoutRef, layoutWidth] = useContainerWidth<HTMLDivElement>();
  const splitWidth = deskContentWidth > 0 ? deskContentWidth : layoutWidth;
  const [localTools, setLocalTools] = useState<ToolRegistryRecord[]>(() => externalTools ?? []);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [shortcutsActive, setShortcutsActive] = useState(() => Boolean(openShortcuts));
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedToolIds());
  const [selectedId, setSelectedId] = useState<string>(() => launchRequest?.toolId || readStoredToolId());
  const [handoffState, setHandoffState] = useState<ToolsWorkspaceLaunchRequest | null>(launchRequest ?? null);
  const manageRequest = handoffState?.intent === "manage" ? handoffState : null;
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(Boolean(manageRequest));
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
  const setError = useNotice("error");
  const showNotice = useNotice();
  const [schemaStatus, setSchemaStatus] = useState<SchemaRunStatus | null>(null);
  const liveSurfaceRef = useRef<A2UISurfaceState | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    liveSurfaceRef.current = null;
  }, [selectedId, sessionResetNonce]);

  useEffect(() => {
    if (externalTools && externalTools.length > 0) {
      setLocalTools(externalTools);
    }
  }, [externalTools]);

  const loadTools = useCallback(async () => {
    try {
      const list = await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
        method: "tools_list",
        args: {},
      });
      if (Array.isArray(list)) {
        setLocalTools(list);
        setInstalledToolsCache(list);
      }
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

  const lastLaunch = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!launchRequest?.toolId || lastLaunch.current === launchRequest.nonce) return;
    lastLaunch.current = launchRequest.nonce;
    setShortcutsActive(false);
    setSelectedId(launchRequest.toolId);
    setHandoffState(launchRequest);
    if (launchRequest.intent !== "manage") writeStoredToolId(launchRequest.toolId);
  }, [launchRequest]);

  useEffect(() => {
    if (launchRequest?.intent === "manage") onConsumeManageRequest?.();
  }, [launchRequest, onConsumeManageRequest]);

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

  const filteredTools = useMemo(() => filterTools(tools, query), [query, tools]);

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
    const byId = new Map(filteredTools.filter((t) => t.enabled).map((t) => [t.id, t]));
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((tool): tool is ToolRegistryRecord => Boolean(tool));
  }, [filteredTools, pinnedIds]);

  const otherEnabledTools = useMemo(
    () => filteredTools.filter((t) => t.enabled && !pinnedSet.has(t.id)),
    [filteredTools, pinnedSet],
  );

  const disabledTools = useMemo(
    () => filteredTools.filter((t) => !t.enabled),
    [filteredTools],
  );

  const selectedTool = useMemo(() => {
    // A stale workspace snapshot may not contain the just-installed tool yet.
    // Never open a different tool's settings or initialize its panel as a fallback.
    if (manageRequest) return tools.find((t) => t.id === manageRequest.toolId) ?? null;
    if (tools.length === 0) return null;
    const direct = tools.find((t) => t.id === selectedId) ?? tools.find((t) => t.slug === selectedId);
    if (direct) return direct;
    const firstPinned = pinnedIds
      .map((id) => tools.find((t) => t.id === id && t.enabled))
      .find((t): t is ToolRegistryRecord => Boolean(t));
    return firstPinned
      ?? tools.find((t) => t.enabled)
      ?? tools[0]
      ?? null;
  }, [manageRequest, pinnedIds, selectedId, tools]);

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
    setMenuOpen(false);
    setSettingsModalOpen(Boolean(manageRequest && selectedTool));
    setToolDataInfo(null);
  }, [selectedTool?.id, manageRequest]);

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
        },
      });
      setToolDataInfo(info);
    } catch {
      setToolDataInfo(null);
    }
  }, []);

  useEffect(() => {
    if (settingsModalOpen && selectedTool && selectedTool.sourceKind !== "builtin") {
      void loadToolDataInfo(selectedTool);
    }
  }, [loadToolDataInfo, settingsModalOpen, selectedTool]);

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
      const cleared = await invoke<ToolDataInfo>("agent_workspace_rpc", {
        method: "tool_data_clear",
        args: {
          toolId: tool.id,
        },
      });
      setToolDataInfo(cleared);
      setMenuOpen(false);
      setSessionResetNonce((n) => n + 1);
      showNotice(tr("已清空「{title}」的本地数据", 'Cleared local data for "{title}"', { title: tool.title }));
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
      await openPinnedToolWindow({
        toolId: tool.id,
        title: tool.title,
        initialInput,
        ...(tool.defaultWindowSize ? { width: tool.defaultWindowSize.width, height: tool.defaultWindowSize.height } : {}),
      });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("打开独立工具窗口失败。", "Failed to open standalone tool window."));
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
    ? `${selectedTool.id}:${handoffState?.toolId === selectedTool.id ? handoffState.nonce : 0}:${sessionResetNonce}`
    : "none";
  const supportsA2UI = selectedTool ? toolSupportsA2UIPanel(selectedTool) : false;
  const viewKey = `${activeHostKey}:${activeOrgId ?? ""}`;
  const activeTool = selectedTool?.enabled && !shortcutsActive && !manageRequest ? selectedTool : null;
  const hasSidebar = Boolean(activeTool && onCreateToolTask);
  const localCaptureRef = useRef<ToolContextCapture>(null);
  const captureContext = toolCaptureRef ?? localCaptureRef;
  const single = useWindowsWorkspaceLayout() === "single" || isMobileWebViewport()
    || (splitWidth > 0 && splitWidth < 330 + TOOL_SIDEBAR_MIN);
  const {
    sidebar,
    extensions,
    tabGroup,
    onSelectTab,
    onNewTab,
    onCloseTab,
    onOpenExtensionInTab,
    onOpenUrlInTab,
    launcherRecommendations,
    launcherFocusNonce,
    quoteLabel,
    quoteDisabled,
    quoteView,
    returnScope,
  } = useToolWorkbench({
    tool: hasSidebar ? activeTool : null,
    viewKey,
    orgId: activeOrgId,
    agents,
    matters,
    recentMatterId,
    task: toolTask,
    partner: toolPartner,
    captureContext,
    defaultOpen: !single,
    onSelectToolMatter,
    onSelectToolPartner,
    onCreateToolTask,
    session: workbenchSession,
    browserSnapshot,
    onBrowserSnapshotChange,
    browserOccluded,
    onOpenBrowserSettings,
    onOpenFullBrowser,
    onOpenLink,
  });

  // A workspace refresh may replace both the callback and the tool record.
  // Only a change of the mounted tool view should update the parent selection.
  const viewChange = useRef(onToolViewChange);
  viewChange.current = onToolViewChange;
  useLayoutEffect(() => {
    viewChange.current?.(activeTool, viewKey, activeTool ? activeInitialInput : undefined);
  }, [activeTool?.id, activeTool?.title, viewKey, activeInitialInput]);

  const focusNonce = handoffState?.focusTask && handoffState.toolId === activeTool?.id
    ? handoffState.nonce : undefined;
  const focusedLaunch = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (focusNonce === undefined || focusedLaunch.current === focusNonce) return;
    focusedLaunch.current = focusNonce;
    sidebar.openExtension("tasks");
  }, [focusNonce, sidebar.openExtension]);

  // In a narrow window the two sidebars share the same space. Preserve the
  // saved tool list preference when temporarily making room for the task or partner sidebar.
  const alternate = splitWidth > 0 && splitWidth < 210 + 330 + TOOL_SIDEBAR_MIN;
  const listOpen = rail.open && !(sidebar.open && alternate);
  const fullscreen = sidebar.open && (single || sidebar.fullscreen);
  const paneLayout = solveSplitPaneWidths({
    containerWidth: splitWidth,
    centerMin: hasSidebar ? 330 : 400,
    left: { open: listOpen, desired: rail.width, min: 210, max: 380 },
    right: { open: sidebar.open, desired: sidebar.width, min: TOOL_SIDEBAR_MIN, max: 760 },
  });
  const showList = () => {
    if (alternate) sidebar.setOpen(false);
    rail.setOpen(true);
  };
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq === prevRevealSeqRef.current) return;
    prevRevealSeqRef.current = revealListSeq;
    if (!isMobileWebViewport()) showList();
  }, [revealListSeq]);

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
            open={listOpen}
            onToggle={listOpen ? rail.toggle : showList}
            label={tr("工具列表", "Tools List")}
          />
        )}
        compact={hasSidebar && splitWidth > 0 && splitWidth - (sidebar.open ? paneLayout.rightWidth : 0) < 490}
        sideOpen={hasSidebar && sidebar.open}
        sideFullscreen={hasSidebar && fullscreen}
        pinnedActions={hasSidebar && (
          <ConversationSidebarToggle open={sidebar.open} onToggle={() => sidebar.setOpen(!sidebar.open)}
            ariaLabelOpen={tr("展开右侧栏", "Expand right sidebar")}
            ariaLabelClose={tr("收起右侧栏", "Collapse right sidebar")} />
        )}
        title={shortcutsActive ? tr("快捷指令", "Quick Actions") : (selectedTool ? selectedTool.title : tr("工具", "Tools"))}
        actions={shortcutsActive ? (
          <div className="pp-header-action-group">
            <CapabilityBoundaryButton current="shortcut" />
            {onDiscover && (
              <Button variant="text" size="small" onClick={() => onDiscover("playbook")}>
                {tr("去广场发现", "Browse Marketplace")}
              </Button>
            )}
            {onCreatePlaybook && (
              <Button variant="glass" size="small" onClick={onCreatePlaybook}>
                {tr("+ 新建指令", "+ New Quick Action")}
              </Button>
            )}
          </div>
        ) : (
          <div className="pp-header-action-group tools-ws-actions">
            <CapabilityBoundaryButton current="micro_tool" />
            {selectedTool && selectedTool.enabled && !manageRequest && onShareToolSurface && (
              selectedTool.uiKind === "webview" ? (
                <Tooltip
                  content={tr("插件 WebView 界面快照将在后续版本支持", "Plugin WebView surface snapshots will be supported in a future release")}
                  placement="down"
                  renderAnchor={(props) => (
                    <Button {...props} variant="glass" size="small" disabled>
                      {tr("分享界面", "Share View")}
                    </Button>
                  )}
                />
              ) : (
                <Tooltip
                  content={tr("将当前工具界面与实时结果生成公开或团队只读快照", "Create a public or team read-only snapshot of this tool view")}
                  placement="down"
                  renderAnchor={(props) => (
                    <Button
                      {...props}
                      variant="glass"
                      size="small"
                      disabled={!supportsA2UI && !schemaStatus?.result}
                      onClick={() => {
                        onShareToolSurface({
                          kind: "tool_surface",
                          toolId: selectedTool.id,
                          toolSlug: selectedTool.slug,
                          toolTitle: selectedTool.title,
                          sourceKind: selectedTool.sourceKind,
                          ...(supportsA2UI
                            ? { surface: liveSurfaceRef.current ?? undefined }
                            : {
                                schemaResult: {
                                  input: schemaStatus?.input,
                                  output: schemaStatus?.result?.output,
                                  durationMs: schemaStatus?.result?.durationMs,
                                },
                              }),
                        });
                      }}
                    >
                      {tr("分享界面", "Share View")}
                    </Button>
                  )}
                />
              )
            )}
            {hasSidebar ? (
              quoteLabel && (
                <Button variant="glass" size="small" disabled={quoteDisabled}
                  onMouseDown={event => event.preventDefault()} onClick={() => { void quoteView(); }}>
                  {quoteLabel}
                </Button>
              )
            ) : (
              <>
                {onDiscover && (
                  <Button variant="text" size="small" onClick={() => onDiscover("tool")}>
                    {tr("去广场发现", "Browse Marketplace")}
                  </Button>
                )}
                <Button variant="glass" size="small" onClick={() => onCreateMicroTool()}>
                  {tr("+ 新建小工具", "+ New Micro-Tool")}
                </Button>
              </>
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
                  {hasSidebar && (
                    <>
                      <button type="button" role="menuitem" className="tools-ws-menu-item"
                        onClick={() => { setMenuOpen(false); onCreateMicroTool(); }}>
                        {tr("新建小工具", "New Micro-Tool")}
                      </button>
                      {onDiscover && (
                        <button type="button" role="menuitem" className="tools-ws-menu-item"
                          onClick={() => { setMenuOpen(false); onDiscover("tool"); }}>
                          {tr("去广场发现", "Browse Marketplace")}
                        </button>
                      )}
                      <div className="tools-ws-menu-sep" role="separator" />
                    </>
                  )}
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
                  {selectedTool?.enabled && selectedTool.sourceKind !== "builtin" && onToolToSchedule && (
                    <button type="button" role="menuitem" className="tools-ws-menu-item" disabled={schemaStatus?.running}
                      onClick={() => {
                        setMenuOpen(false);
                        onToolToSchedule(selectedTool, schemaStatus?.input);
                      }}>
                      <span>{tr("设为定时运行…", "Schedule…")}</span>
                    </button>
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
          open={listOpen}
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
                    onClick={() => onCreateMicroTool()}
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
          ) : filteredTools.length === 0 ? (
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
                    title={tr("已启用", "Enabled")}
                    count={pinnedEnabledTools.length + otherEnabledTools.length}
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
                          onClick={() => { if (!active || manageRequest) selectTool(tool.id); }}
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
                          onClick={() => { if (!active || manageRequest) selectTool(tool.id); }}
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
                          onClick={() => { if (!active || manageRequest) selectTool(tool.id); }}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

            </>
          )}
        </DeskListSidebar>

        <div className="tools-ws-content">
        <section key="tool-stage" className="tools-ws-stage" inert={fullscreen} aria-label={shortcutsActive ? tr("快捷指令", "Quick Actions") : (selectedTool?.title || tr("工具舞台", "Tool Stage"))}>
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
              onOpenProjectShortcuts={onOpenProjectShortcuts}
              onSharePlaybook={onSharePlaybook}
            />
          ) : selectedTool ? (
            <>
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
                ) : manageRequest ? (
                  <div className="tools-ws-empty-stage">
                    <div className="tools-ws-empty-title">{selectedTool.title}</div>
                    <Button variant="filled" size="small" onClick={() => selectTool(selectedTool.id)}>
                      {tr("打开小工具", "Open Micro-Tool")}
                    </Button>
                  </div>
                ) : (
                  <div className={supportsA2UI ? "tools-ws-a2ui-frame" : "tools-ws-schema-scroll"}>
                    <WorkbenchToolPanel
                      form={supportsA2UI ? undefined : {
                        schema: selectedTool.inputSchema,
                        onStatus: setSchemaStatus,
                        onSchedule: onToolToSchedule && selectedTool.sourceKind !== "builtin"
                          ? input => onToolToSchedule(selectedTool, input) : undefined,
                      }}
                      placement="tool"
                      version={selectedTool.version}
                      transferId={handoffState?.toolId === selectedTool.id ? handoffState.nonce : undefined}
                      key={activeHostKey + ":" + (activeOrgId ?? "")}
                      returnScope={returnScope}
                      returnOrgId={activeOrgId}
                      toolId={selectedTool.id}
                      title={selectedTool.title}
                      uiKind={selectedTool.uiKind}
                      pluginSlug={selectedTool.pluginSlug}
                      pluginToolSlug={selectedTool.pluginToolSlug}
                      initialInput={activeInitialInput}
                      captureContextRef={captureContext}
                      onSurfaceChange={(nextSurface) => {
                        liveSurfaceRef.current = nextSurface;
                      }}
                      onOpenTool={handleOpenToolFromA2UI}
                      onOpenLink={onOpenLink}
                      onUsageChanged={() => {
                        void loadTools();
                        onToolsChanged?.();
                      }}
                    />
                  </div>
                )}
              </div>
            </>
          ) : manageRequest ? (
            <div className="tools-ws-empty-stage" role="status">
              {loading ? tr("正在读取…", "Loading…") : tr("本机未找到该小工具，可能已移除。", "This Micro-Tool is no longer installed.")}
            </div>
          ) : (
            <div className="tools-ws-empty-stage">
              <div className="tools-ws-empty-preview" aria-hidden="true">
                <div className="tools-ws-empty-preview-head">
                  <span className="tools-ws-empty-preview-dot" />
                  <span className="tools-ws-empty-preview-bar" />
                  <span className="tools-ws-empty-preview-badge">0-Token</span>
                </div>
                <div className="tools-ws-empty-preview-row" data-checked="true">
                  <span className="tools-ws-empty-preview-box" />
                  <span className="tools-ws-empty-preview-line" style={{ width: "68%" }} />
                </div>
                <div className="tools-ws-empty-preview-row">
                  <span className="tools-ws-empty-preview-box" />
                  <span className="tools-ws-empty-preview-line" style={{ width: "52%" }} />
                </div>
              </div>
              <div className="tools-ws-empty-title">
                {tr("把高频结果沉淀为 0-Token 本地小工具", "Save recurring work as 0-Token local tools")}
              </div>
              <p className="tools-ws-empty-desc">
                {tr(
                  "清单、表单、对比表或小看板都能让伙伴做成纯本地交互界面——常驻这里或钉成独立小窗，下次打开直接接着用，不重聊也不耗额度。",
                  "Turn checklists, forms, comparison tables, or mini-boards into local interactive panels you can reopen or pin anytime without spending tokens.",
                )}
              </p>
              <div className="tools-ws-empty-actions">
                <Button variant="filled" size="small" onClick={() => onCreateMicroTool()}>
                  {tr("+ 让伙伴做一个小工具", "+ Ask a Partner to Build One")}
                </Button>
                {onDiscover && (
                  <Button variant="glass" size="small" onClick={() => onDiscover("tool")}>
                    {tr("从广场安装现成的", "Browse Marketplace")}
                  </Button>
                )}
                <Button variant="text" size="small" onClick={() => setShortcutsActive(true)}>
                  {tr("查看快捷指令 (/)", "Quick Actions (/)")}
                </Button>
              </div>
              <div className="tools-ws-empty-examples">
                <span className="tools-ws-empty-examples-label">{tr("试试做：", "Try building:")}</span>
                <button
                  type="button"
                  className="tools-ws-empty-chip"
                  onClick={() => onCreateMicroTool(tr(
                    "帮我做一个「周会行动项清单」小工具：支持勾选完成状态、按负责人筛选、快速新增事项并本地保存进度。",
                    "Build a \"Weekly Action Checklist\" tool with checkable items, owner filter, quick add, and local persistence.",
                  ))}
                >
                  {tr("周会行动项清单", "Weekly Action Checklist")}
                </button>
                <button
                  type="button"
                  className="tools-ws-empty-chip"
                  onClick={() => onCreateMicroTool(tr(
                    "帮我做一个「方案/报价对比表」小工具：支持自由增删方案列和评分维度、自动计算加权总分并一键复制结论。",
                    "Build an \"Option & Quote Comparison\" tool with editable options, weighted criteria scores, and one-click summary copy.",
                  ))}
                >
                  {tr("方案对比打分表", "Option Comparison Matrix")}
                </button>
              </div>
            </div>
          )}
        </section>
        {hasSidebar && activeTool && (
          <ConversationSidebarDrawer
            open={sidebar.open}
            fullscreen={fullscreen}
            resizing={sidebar.resizing}
            width={paneLayout.rightWidth}
          >
            <ConversationSidebar
              open={sidebar.open}
              contextLabel={activeTool.title}
              extensions={extensions}
              activeExtensionId={sidebar.activeExtensionId}
              onActiveExtensionChange={sidebar.setActiveExtensionId}
              tabGroup={tabGroup}
              onSelectTab={onSelectTab}
              onNewTab={onNewTab}
              onCloseTab={onCloseTab}
              onOpenExtensionInTab={onOpenExtensionInTab}
              onOpenUrlInTab={onOpenUrlInTab}
              launcherRecommendations={launcherRecommendations}
              launcherFocusNonce={launcherFocusNonce}
              width={paneLayout.rightWidth}
              minWidth={TOOL_SIDEBAR_MIN}
              maxWidth={paneLayout.maxRight}
              onWidthChange={width => sidebar.persistWidth(width, paneLayout.maxRight)}
              onResetWidth={() => sidebar.resetWidth(paneLayout.maxRight)}
              onResizingChange={sidebar.setResizing}
              onCollapse={() => sidebar.setOpen(false)}
              fullscreen={fullscreen}
              onToggleFullscreen={single ? undefined : sidebar.toggleFullscreen}
            />
          </ConversationSidebarDrawer>
        )}
        </div>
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
        dataInfo={toolDataInfo}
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
