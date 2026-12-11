import { invoke } from "@tauri-apps/api/core";
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button, Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/tooltip.css";
import type {
  AgentProfile, Artifact, BrowserWorkspaceSnapshot, MatterDocument, MatterDocumentKind, MatterSummary, WorkspaceFileEntry, WorkspaceFilesListing,
} from "../../packages/agent/protocol.ts";
import { selectAgentMatters, type AgentMatterItem } from "../shared/agent-matters";
import { AgentArtifactPreview, FileTypeIcon, WorkspaceFilePreview } from "./AgentArtifactPreview";
import type { WorkspaceFileTarget } from "./agent-image";
import {
  detectArtifactPreviewKind, formatArtifactDetails, formatArtifactSize, type ArtifactPreviewKind,
} from "./artifact-preview-model";
import { DocumentSidebar, formatRelativeDay, getVisibleDocStatusMeta } from "./DocumentSidebar";
import { MATTER_PHASE_META } from "./PaperclipViews";
import { EmbeddedBrowserView } from "./EmbeddedBrowserView";
import { PartnerMemoryPanel } from "./PartnerMemoryPanel";
import { revealInFileManagerLabel } from "./runtime-provider-picker";

export type WorkspaceSidebarTab = "files" | "tasks" | "memory" | "browser";

export interface SharedArtifactItem {
  artifact: Artifact;
  origin: "user" | "agent";
  senderName?: string;
  timestamp?: number;
}

type FileFilterTab = "all" | "doc" | "media" | "other" | "local";
type SharedFileCategory = "doc" | "media" | "other";

type SharedFileEntry =
  | {
      key: string;
      kind: "doc";
      category: "doc";
      timestamp: number;
      doc: MatterDocument;
    }
  | {
      key: string;
      kind: "artifact";
      category: SharedFileCategory;
      previewKind: ArtifactPreviewKind;
      timestamp: number;
      item: SharedArtifactItem;
    };

const DOC_KIND_ZH: Record<MatterDocumentKind, string> = {
  plan: "计划",
  review: "审校",
  spec: "方案",
  doc: "文档",
};

const OFFICE_DOC_EXT_RE = /\.(?:docx?|rtf|pptx?|xlsx?|pages|numbers|key|odt|ods|odp)$/i;

function classifyArtifactCategory(art: Artifact, previewKind: ArtifactPreviewKind): SharedFileCategory {
  if (previewKind === "image" || previewKind === "video" || previewKind === "audio") {
    return "media";
  }
  if (
    previewKind === "pdf"
    || previewKind === "markdown"
    || previewKind === "text"
    || previewKind === "csv"
    || OFFICE_DOC_EXT_RE.test(art.name)
  ) {
    return "doc";
  }
  return "other";
}

export interface WorkspaceSidebarProps {
  scope: "agent" | "matter";
  agentId?: string;
  taskId?: string;
  contextLabel: string;
  artifacts: Artifact[];
  /** Optional bidirectional shared chat/task files (user uploads + partner deliverables). Falls back to `artifacts`. */
  sharedArtifacts?: SharedArtifactItem[];
  documents: MatterDocument[];
  activeDocId: string | null;
  docOpenSeq?: number;
  agentsById: Map<string, AgentProfile>;
  defaultChannelId?: string;
  defaultRootTaskId?: string;
  refreshToken?: string | number;
  activeTab?: WorkspaceSidebarTab;
  onTabChange?: (tab: WorkspaceSidebarTab) => void;
  /** Optional portal slot inside DeskHeader so tabs and Group 3 icons live in the unified window topbar. */
  headerSlot?: HTMLElement | null;
  /** Whether the sidebar drawer is currently open (kept mounted while false for smooth collapse animation). */
  open?: boolean;
  embedded?: boolean;
  showTasksTab?: boolean;
  showDocsTab?: boolean;
  showMemoryTab?: boolean;
  showBrowserTab?: boolean;
  browserSnapshot?: BrowserWorkspaceSnapshot | null;
  onBrowserSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  onExpandFullBrowser?: (tabId?: string) => void;
  preferredBrowserTabId?: string | null;
  browserOccluded?: boolean;
  matters?: MatterSummary[];
  activeTaskId?: string | null;
  taskOpenSeq?: number;
  onSelectTask?: (taskId: string | null) => void;
  onRefreshTasks?: () => void;
  onRefreshShared?: () => void;
  onCreateTask?: (assigneeId?: string) => void;
  onDeleteTask?: (matter: MatterSummary) => void;
  renderTaskDetail?: (
    taskId: string,
    opts: {
      compact: boolean;
      onBack?: () => void;
      switcherTasks?: AgentMatterItem[];
      onSelectSwitcherTask?: (nextTaskId: string) => void;
      onCreateTask?: () => void;
    },
  ) => ReactNode;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  onWidthChange?: (nextWidth: number) => void;
  onResizingChange?: (resizing: boolean) => void;
  onResetWidth?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onSelectDoc: (docId: string) => void;
  onDocumentChanged: (doc: MatterDocument) => Promise<void> | void;
  onPreviewArtifact?: (artifact: Artifact) => void;
  onOpenLink: (url: string) => void;
}

function shortenWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const homeShort = trimmed.replace(/^\/Users\/[^/]+/, "~");
  if (homeShort.length <= 38) return homeShort;
  const parts = homeShort.split("/").filter(Boolean);
  if (parts.length <= 3) return homeShort;
  return `${parts[0]}/…/${parts.slice(-2).join("/")}`;
}

function errorText(err: unknown, fallback: string): string {
  const msg = typeof err === "string" ? err : err instanceof Error ? err.message : "";
  return msg.trim() || fallback;
}

function FolderRowIcon() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 18 18" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.4 5.1A1.6 1.6 0 0 1 4 3.5h3.1l1.5 1.6H14a1.6 1.6 0 0 1 1.6 1.6v6.2a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6V5.1Z" />
    </svg>
  );
}

function RefreshGlyph({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={spinning ? "pp-ws-spin" : undefined}
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.45-3.6L13.2 5.8" />
      <path d="M13.2 2.8v3h-3" />
    </svg>
  );
}

function FinderGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function ChevronRightGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.2 3.7 10.5 8l-4.3 4.3" />
    </svg>
  );
}

function ArrowLeftGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12.5 8H3.8M7.5 4.2 3.7 8l3.8 3.8" />
    </svg>
  );
}

function ExpandFullscreenGlyph({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg aria-hidden="true" width="14.5" height="14.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.4 2.8v3.6H2.8M9.6 13.2V9.6h3.6M2.8 2.8l3.6 3.6M13.2 13.2l-3.6-3.6" />
    </svg>
  ) : (
    <svg aria-hidden="true" width="14.5" height="14.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.6 2.8h3.6v3.6M6.4 13.2H2.8V9.6M13.2 2.8l-4 4M2.8 13.2l4-4" />
    </svg>
  );
}

function SaveMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2.4v7.2m-2.8-2.8L8 9.6l2.8-2.8M2.8 10.8v1.7a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.7" />
    </svg>
  );
}

function ChevronUpDownGlyph() {
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 6.4 3-3 3 3M5 9.6l3 3 3-3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function LocalFolderMiniGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.6l1.3 1.3h5.1a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function DocRowIcon({ kind }: { kind: MatterDocumentKind }) {
  if (kind === "plan") {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
        stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="1.7" />
        <path d="M5.2 5.7h5.6M5.2 8.2h5.6M5.2 10.7h3.4" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9.2 2.2v3.6h3.6M5.3 8.5h5.4M5.3 11h3.6" />
    </svg>
  );
}

export function WorkspaceSidebar({
  scope,
  agentId,
  taskId,
  contextLabel,
  artifacts,
  sharedArtifacts,
  documents,
  activeDocId,
  docOpenSeq,
  agentsById,
  defaultChannelId,
  defaultRootTaskId,
  refreshToken,
  activeTab: controlledTab,
  onTabChange,
  headerSlot,
  open = true,
  embedded = false,
  showTasksTab = false,
  showDocsTab = true,
  showMemoryTab,
  showBrowserTab = false,
  browserSnapshot,
  onBrowserSnapshotChange,
  onExpandFullBrowser,
  preferredBrowserTabId,
  browserOccluded = false,
  matters = [],
  activeTaskId,
  taskOpenSeq,
  onSelectTask,
  onRefreshTasks,
  onRefreshShared,
  onCreateTask,
  onDeleteTask,
  renderTaskDetail,
  width,
  minWidth = 280,
  maxWidth,
  onWidthChange,
  onResizingChange,
  onResetWidth,
  fullscreen = false,
  onToggleFullscreen,
  onSelectDoc,
  onDocumentChanged,
  onOpenLink,
}: WorkspaceSidebarProps) {
  const [uncontrolledTab, setUncontrolledTab] = useState<WorkspaceSidebarTab>("files");
  const tab = controlledTab ?? uncontrolledTab;
  const setTab = useCallback((next: WorkspaceSidebarTab) => {
    if (onTabChange) onTabChange(next);
    else setUncontrolledTab(next);
  }, [onTabChange]);

  const [fileFilter, setFileFilter] = useState<FileFilterTab>("all");
  const [rootKey, setRootKey] = useState<string | undefined>(undefined);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [subpath, setSubpath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [inlineFileOpen, setInlineFileOpen] = useState(false);
  const [inlineSharedOpen, setInlineSharedOpen] = useState(() => Boolean(docOpenSeq && activeDocId && (controlledTab ?? "files") === "files"));
  const [inlineDocCreate, setInlineDocCreate] = useState(false);
  const [inlineTaskOpen, setInlineTaskOpen] = useState(() => Boolean(activeTaskId && (controlledTab ?? "files") === "tasks"));
  const [selectedFileTarget, setSelectedFileTarget] = useState<WorkspaceFileTarget | null>(null);
  const [selectedSharedKey, setSelectedSharedKey] = useState<string | null>(() => (docOpenSeq && activeDocId ? `doc:${activeDocId}` : null));
  const [uncontrolledTaskId, setUncontrolledTaskId] = useState<string | null>(null);
  const [taskRoleFilter, setTaskRoleFilter] = useState<"all" | "owner" | "participant">("all");
  const [savingArtifactId, setSavingArtifactId] = useState<string | null>(null);
  const [draggingResize, setDraggingResize] = useState(false);
  const [memoryRefreshSeq, setMemoryRefreshSeq] = useState(0);
  const currentAgent = agentId ? agentsById.get(agentId) : undefined;
  const hasMemoryTab = (showMemoryTab ?? (scope === "agent")) && Boolean(currentAgent);
  const userPickedFileFilterRef = useRef(false);

  const resolvedSharedArtifacts = useMemo<SharedArtifactItem[]>(() => {
    if (sharedArtifacts) return sharedArtifacts;
    return artifacts.map((artifact) => ({
      artifact,
      origin: "agent" as const,
      timestamp: artifact.createdAt,
    }));
  }, [sharedArtifacts, artifacts]);

  const sharedEntries = useMemo<SharedFileEntry[]>(() => {
    const entries: SharedFileEntry[] = [];
    if (showDocsTab) {
      for (const doc of documents) {
        entries.push({
          key: `doc:${doc.id}`,
          kind: "doc",
          category: "doc",
          timestamp: doc.updatedAt || doc.createdAt || 0,
          doc,
        });
      }
    }
    for (const item of resolvedSharedArtifacts) {
      const previewKind = detectArtifactPreviewKind(item.artifact);
      entries.push({
        key: `art:${item.artifact.id}`,
        kind: "artifact",
        category: classifyArtifactCategory(item.artifact, previewKind),
        previewKind,
        timestamp: item.timestamp ?? item.artifact.createdAt ?? 0,
        item,
      });
    }
    entries.sort((a, b) => (b.timestamp - a.timestamp) || a.key.localeCompare(b.key));
    return entries;
  }, [showDocsTab, documents, resolvedSharedArtifacts]);

  const otherCount = useMemo(
    () => sharedEntries.filter((e) => e.category === "other").length,
    [sharedEntries],
  );

  const filteredSharedEntries = useMemo(() => {
    if (fileFilter === "all" || fileFilter === "local") return sharedEntries;
    return sharedEntries.filter((e) => e.category === fileFilter);
  }, [sharedEntries, fileFilter]);

  useEffect(() => {
    if (fileFilter === "other" && otherCount === 0) {
      setFileFilter("all");
    }
  }, [fileFilter, otherCount]);

  useEffect(() => {
    if (scope !== "matter" || userPickedFileFilterRef.current) return;
    if (fileFilter === "all" && sharedEntries.length === 0 && listing?.exists && listing.entries.length > 0) {
      setFileFilter("local");
    }
  }, [scope, fileFilter, sharedEntries.length, listing]);

  const selectedTaskId = activeTaskId !== undefined ? activeTaskId : uncontrolledTaskId;
  const setSelectedTaskId = useCallback((nextId: string | null) => {
    if (onSelectTask) onSelectTask(nextId);
    else setUncontrolledTaskId(nextId);
  }, [onSelectTask]);

  const agentMatters = useMemo(
    () => (showTasksTab ? selectAgentMatters(matters, agentId) : []),
    [showTasksTab, matters, agentId],
  );
  const ownerMatterCount = useMemo(
    () => agentMatters.filter((item) => item.role === "owner").length,
    [agentMatters],
  );
  const participantMatterCount = agentMatters.length - ownerMatterCount;
  const filteredAgentMatters = useMemo(() => {
    if (taskRoleFilter === "all") return agentMatters;
    return agentMatters.filter((item) => item.role === taskRoleFilter);
  }, [agentMatters, taskRoleFilter]);

  useEffect(() => {
    if (taskRoleFilter === "owner" && ownerMatterCount === 0) {
      setTaskRoleFilter("all");
    } else if (taskRoleFilter === "participant" && participantMatterCount === 0) {
      setTaskRoleFilter("all");
    }
  }, [taskRoleFilter, ownerMatterCount, participantMatterCount]);

  const asideRef = useRef<HTMLElement>(null);
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const requestSeq = useRef(0);

  const isSplitView = Boolean(fullscreen);

  useEffect(() => {
    if (!rootMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootMenuRef.current && !rootMenuRef.current.contains(e.target as Node)) {
        setRootMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRootMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [rootMenuOpen]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || rootMenuOpen) return;
      if (asideRef.current?.querySelector('[data-ws-popover="open"]')) return;
      if (document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (fullscreen && onToggleFullscreen) {
        e.preventDefault();
        e.stopPropagation();
        onToggleFullscreen();
        return;
      }
      if (!isSplitView && tab === "files" && fileFilter === "local" && inlineFileOpen) {
        e.preventDefault();
        e.stopPropagation();
        setInlineFileOpen(false);
        return;
      }
      if (!isSplitView && tab === "files" && fileFilter !== "local" && (inlineSharedOpen || inlineDocCreate)) {
        e.preventDefault();
        e.stopPropagation();
        setInlineSharedOpen(false);
        setInlineDocCreate(false);
        return;
      }
      if (!isSplitView && tab === "tasks" && inlineTaskOpen) {
        e.preventDefault();
        e.stopPropagation();
        setInlineTaskOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, fullscreen, onToggleFullscreen, rootMenuOpen, isSplitView, tab, fileFilter, inlineFileOpen, inlineSharedOpen, inlineDocCreate, inlineTaskOpen]);

  const targetIdentity = `${scope}:${agentId ?? ""}:${taskId ?? ""}`;
  const prevTargetRef = useRef(targetIdentity);
  useEffect(() => {
    if (prevTargetRef.current !== targetIdentity) {
      prevTargetRef.current = targetIdentity;
      userPickedFileFilterRef.current = false;
      setFileFilter("all");
      setRootKey(undefined);
      setRootMenuOpen(false);
      setSubpath("");
      setShowHidden(false);
      setError("");
      setListing(null);
      setSelectedFileTarget(null);
      setSelectedSharedKey(null);
      setUncontrolledTaskId(null);
      setTaskRoleFilter("all");
      setInlineFileOpen(false);
      setInlineSharedOpen(false);
      setInlineDocCreate(false);
      setInlineTaskOpen(false);
    }
  }, [targetIdentity]);

  const prevTaskOpenSeqRef = useRef(taskOpenSeq ?? 0);
  useEffect(() => {
    const seq = taskOpenSeq ?? 0;
    if (seq !== prevTaskOpenSeqRef.current) {
      prevTaskOpenSeqRef.current = seq;
      if (activeTaskId) {
        setInlineTaskOpen(true);
      }
    }
  }, [taskOpenSeq, activeTaskId]);

  const prevDocOpenSeqRef = useRef(docOpenSeq ?? 0);
  useEffect(() => {
    const seq = docOpenSeq ?? 0;
    if (seq !== prevDocOpenSeqRef.current) {
      prevDocOpenSeqRef.current = seq;
      if (activeDocId) {
        userPickedFileFilterRef.current = true;
        setInlineDocCreate(false);
        setInlineFileOpen(false);
        setFileFilter((curr) => (curr === "all" || curr === "doc" ? curr : "all"));
        setSelectedSharedKey(`doc:${activeDocId}`);
        setInlineSharedOpen(true);
      }
    }
  }, [docOpenSeq, activeDocId]);

  const loadFiles = useCallback(async (opts?: {
    overrideRootKey?: string;
    overrideSubpath?: string;
    overrideShowHidden?: boolean;
    silent?: boolean;
  }) => {
    if (scope === "agent" && !agentId) return;
    if (scope === "matter" && !taskId) return;
    const seq = ++requestSeq.current;
    const effectiveRootKey = opts && "overrideRootKey" in opts ? opts.overrideRootKey : rootKey;
    const effectiveSubpath = opts && "overrideSubpath" in opts ? (opts.overrideSubpath ?? "") : subpath;
    const effectiveShowHidden = opts && "overrideShowHidden" in opts ? Boolean(opts.overrideShowHidden) : showHidden;

    setLoading(true);
    try {
      const res = await invoke<WorkspaceFilesListing>("agent_workspace_rpc", {
        method: "workspace_files_list",
        args: {
          scope,
          ...(agentId ? { agentId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(effectiveRootKey ? { rootKey: effectiveRootKey } : {}),
          ...(effectiveSubpath ? { subpath: effectiveSubpath } : {}),
          showHidden: effectiveShowHidden,
        },
      });
      if (seq !== requestSeq.current) return;
      setListing(res);
      setError("");
    } catch (failure) {
      if (seq !== requestSeq.current) return;
      if (effectiveSubpath) {
        setSubpath("");
        setError("");
        void loadFiles({
          overrideRootKey: effectiveRootKey,
          overrideSubpath: "",
          overrideShowHidden: effectiveShowHidden,
          silent: opts?.silent,
        });
        return;
      }
      if (!opts?.silent) {
        setError(errorText(failure, "读取工作区文件失败。"));
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [scope, agentId, taskId, rootKey, subpath, showHidden]);

  const fileFilterRef = useRef(fileFilter);
  fileFilterRef.current = fileFilter;
  const lastLoadFilesRef = useRef(loadFiles);
  const lastRefreshTokenRef = useRef(refreshToken);

  useEffect(() => {
    if (!open) {
      setRootMenuOpen(false);
      return;
    }
    const tokenOnlyChange = lastLoadFilesRef.current === loadFiles && lastRefreshTokenRef.current !== refreshToken;
    lastLoadFilesRef.current = loadFiles;
    lastRefreshTokenRef.current = refreshToken;
    const silent = fileFilterRef.current !== "local";
    if (!tokenOnlyChange) {
      void loadFiles({ silent });
      return;
    }
    const timer = window.setTimeout(() => {
      void loadFiles({ silent: fileFilterRef.current !== "local" });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open, loadFiles, refreshToken]);

  const effectiveRootKey = listing?.rootKey ?? rootKey;

  const entryToTarget = useCallback((entry: WorkspaceFileEntry): WorkspaceFileTarget => ({
    scope,
    ...(agentId ? { agentId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(effectiveRootKey ? { rootKey: effectiveRootKey } : {}),
    relativePath: entry.relativePath,
    name: entry.name,
    mimeType: entry.mimeType,
    size: entry.size,
    updatedAt: entry.updatedAt,
  }), [scope, agentId, taskId, effectiveRootKey]);

  useEffect(() => {
    if (!isSplitView || tab !== "files" || fileFilter !== "local" || !listing) return;
    const files = listing.entries.filter((e) => e.kind === "file");
    if (files.length === 0) return;
    const stillVisible = selectedFileTarget
      && selectedFileTarget.rootKey === listing.rootKey
      && files.some((f) => f.relativePath === selectedFileTarget.relativePath);
    if (!stillVisible) {
      setSelectedFileTarget(entryToTarget(files[0]!));
    }
  }, [isSplitView, tab, fileFilter, listing, selectedFileTarget, entryToTarget]);

  useEffect(() => {
    if (!isSplitView || tab !== "files" || fileFilter === "local" || inlineDocCreate) return;
    if (filteredSharedEntries.length === 0) {
      setSelectedSharedKey(null);
      return;
    }
    if (!selectedSharedKey || !filteredSharedEntries.some((e) => e.key === selectedSharedKey)) {
      setSelectedSharedKey(filteredSharedEntries[0]!.key);
    }
  }, [isSplitView, tab, fileFilter, inlineDocCreate, filteredSharedEntries, selectedSharedKey]);

  const activeSharedEntry = useMemo<SharedFileEntry | null>(() => {
    if (selectedSharedKey) {
      const exact = sharedEntries.find((e) => e.key === selectedSharedKey);
      if (exact) return exact;
    }
    return isSplitView ? (filteredSharedEntries[0] ?? null) : null;
  }, [sharedEntries, filteredSharedEntries, selectedSharedKey, isSplitView]);

  const effectiveTaskId = selectedTaskId
    ?? filteredAgentMatters[0]?.matter.task.id
    ?? agentMatters[0]?.matter.task.id
    ?? null;

  useEffect(() => {
    if (!showTasksTab || !isSplitView || tab !== "tasks") return;
    if (selectedTaskId) return;
    const firstId = filteredAgentMatters[0]?.matter.task.id ?? agentMatters[0]?.matter.task.id ?? null;
    if (firstId) {
      setSelectedTaskId(firstId);
    }
  }, [showTasksTab, isSplitView, tab, selectedTaskId, filteredAgentMatters, agentMatters, setSelectedTaskId]);

  const handleTaskClick = useCallback((nextTaskId: string) => {
    setSelectedTaskId(nextTaskId);
    setInlineTaskOpen(true);
  }, [setSelectedTaskId]);

  const revealInFinder = useCallback(async (relativePath?: string) => {
    try {
      await invoke("agent_workspace_reveal", {
        scope,
        agentId: agentId ?? null,
        taskId: taskId ?? null,
        orgId: null,
        rootKey: effectiveRootKey ?? null,
        relativePath: relativePath ?? null,
      });
    } catch (failure) {
      setError(errorText(failure, "无法在访达中打开该路径。"));
    }
  }, [scope, agentId, taskId, effectiveRootKey]);

  const saveArtifactQuick = useCallback(async (art: Artifact) => {
    setSavingArtifactId(art.id);
    try {
      await invoke("agent_artifact_save", { id: art.id });
    } catch (failure) {
      setError(errorText(failure, "保存产物失败。"));
    } finally {
      setSavingArtifactId((curr) => (curr === art.id ? null : curr));
    }
  }, []);

  const openWorkspaceEntry = useCallback((entry: WorkspaceFileEntry) => {
    if (entry.kind === "dir") {
      setSubpath(entry.relativePath);
      setInlineFileOpen(false);
      return;
    }
    const target = entryToTarget(entry);
    setSelectedFileTarget(target);
    if (!isSplitView) {
      setInlineFileOpen(true);
    }
  }, [entryToTarget, isSplitView]);

  const selectFileFilter = useCallback((next: FileFilterTab) => {
    userPickedFileFilterRef.current = true;
    setFileFilter(next);
    setInlineDocCreate(false);
    setError("");
    if (next === "local") {
      setInlineSharedOpen(false);
      void loadFiles({ silent: false });
    } else {
      setInlineFileOpen(false);
    }
  }, [loadFiles]);

  const startInlineDocCreate = useCallback(() => {
    userPickedFileFilterRef.current = true;
    if (fileFilter === "local" || fileFilter === "media" || fileFilter === "other") {
      setFileFilter("doc");
    }
    setInlineDocCreate(true);
    if (!isSplitView) {
      setInlineSharedOpen(true);
    }
  }, [fileFilter, isSplitView]);

  const handleSharedEntryClick = useCallback((entry: SharedFileEntry) => {
    setInlineDocCreate(false);
    setSelectedSharedKey(entry.key);
    if (entry.kind === "doc") {
      onSelectDoc(entry.doc.id);
    }
    if (!isSplitView) {
      setInlineSharedOpen(true);
    }
  }, [isSplitView, onSelectDoc]);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!onWidthChange || fullscreen) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const currentWidth = asideRef.current?.getBoundingClientRect().width ?? width ?? 340;
    dragStateRef.current = { startX: e.clientX, startWidth: currentWidth };
    setDraggingResize(true);
    onResizingChange?.(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onWidthChange, onResizingChange, fullscreen, width]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || !onWidthChange) return;
    const delta = drag.startX - e.clientX;
    const fallbackMax = Math.max(minWidth, Math.min(960, Math.round(window.innerWidth * 0.6)));
    const ceiling = typeof maxWidth === "number" && Number.isFinite(maxWidth)
      ? Math.max(minWidth, Math.min(960, Math.round(maxWidth)))
      : fallbackMax;
    const next = Math.round(Math.max(minWidth, Math.min(ceiling, drag.startWidth + delta)));
    onWidthChange(next);
  }, [maxWidth, minWidth, onWidthChange]);

  const finishResizeDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current) return;
    dragStateRef.current = null;
    setDraggingResize(false);
    onResizingChange?.(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [onResizingChange]);

  useEffect(() => () => {
    if (dragStateRef.current) {
      onResizingChange?.(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, [onResizingChange]);

  const breadcrumbSegments = useMemo(() => {
    if (!subpath) return [];
    const parts = subpath.split("/").filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: parts.slice(0, idx + 1).join("/"),
    }));
  }, [subpath]);

  const activeRootEntryCount = useMemo(() => {
    if (!listing) return 0;
    const matched = listing.roots.find((r) => r.rootKey === listing.rootKey);
    return matched?.entryCount ?? listing.entries.length;
  }, [listing]);

  const parentSubpath = useMemo(() => {
    if (!subpath) return "";
    const parts = subpath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }, [subpath]);

  const hasMultipleRoots = Boolean(listing && listing.roots.length > 1);
  const hasLocalDirectory = Boolean(listing?.exists || listing?.rootPath || scope === "matter");
  const canResize = Boolean(onWidthChange && !fullscreen && !embedded);
  const usesExternalHeader = headerSlot !== undefined;

  const scopedBrowserTabs = useMemo(() => {
    const tabs = browserSnapshot?.tabs ?? [];
    return tabs.filter((t) => {
      if (t.owner.kind === "user") return false;
      if (taskId && (t.owner.rootTaskId === taskId || t.owner.taskId === taskId || t.owner.scopeKey === taskId)) {
        return true;
      }
      if (defaultChannelId && t.owner.channelId === defaultChannelId) return true;
      if (agentId && t.owner.agentId === agentId) return true;
      return false;
    });
  }, [browserSnapshot?.tabs, taskId, defaultChannelId, agentId]);
  const scopedBrowserAwaiting = useMemo(
    () => scopedBrowserTabs.some((t) => t.controlState === "awaiting_human"),
    [scopedBrowserTabs],
  );

  // Tabs + Group 3 (expanded-only) action icons.
  const barControls = (
    <>
      <div className="pp-ws-tabs" role="tablist" aria-label="侧栏分类">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "files"}
          className="pp-ws-tab"
          onClick={() => {
            if (tab === "files") {
              setInlineFileOpen(false);
              setInlineSharedOpen(false);
              setInlineDocCreate(false);
            }
            setTab("files");
          }}
        >
          <span>文件</span>
          {sharedEntries.length > 0 && (
            <span className="pp-ws-tab-num">{sharedEntries.length}</span>
          )}
        </button>
        {showTasksTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tasks"}
            className="pp-ws-tab"
            onClick={() => {
              if (tab === "tasks") setInlineTaskOpen(false);
              setTab("tasks");
            }}
          >
            <span>任务</span>
            {agentMatters.length > 0 && (
              <span className="pp-ws-tab-num">{agentMatters.length}</span>
            )}
          </button>
        )}
        {hasMemoryTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memory"}
            className="pp-ws-tab"
            onClick={() => setTab("memory")}
          >
            <span>记忆</span>
          </button>
        )}
        {showBrowserTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "browser"}
            className="pp-ws-tab"
            onClick={() => setTab("browser")}
          >
            <span>浏览器</span>
            {scopedBrowserTabs.length > 0 && (
              <span className="pp-ws-tab-num">{scopedBrowserTabs.length}</span>
            )}
            {scopedBrowserAwaiting && (
              <span className="pp-dot" data-state="warn" aria-label="有网页等待接管" />
            )}
          </button>
        )}
      </div>

      {usesExternalHeader && (
        <div className="pp-shell-drag-spacer" data-tauri-drag-region aria-hidden="true" />
      )}

      <div className="pp-ws-bar-actions">
        {tab !== "browser" && (
          <>
            <Tooltip content="刷新" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label={tab === "tasks" ? "刷新任务列表" : tab === "memory" ? "刷新伙伴记忆" : "刷新文件"}
                onClick={() => {
                  if (tab === "tasks" && onRefreshTasks) {
                    onRefreshTasks();
                  } else if (tab === "memory") {
                    setMemoryRefreshSeq((n) => n + 1);
                  } else {
                    void loadFiles();
                    onRefreshShared?.();
                  }
                }}
              >
                <RefreshGlyph spinning={tab !== "tasks" && tab !== "memory" && loading} />
              </button>
            )} />
            <Tooltip content="在访达中打开" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label="在访达中打开"
                disabled={!listing?.exists}
                onClick={() => { void revealInFinder(subpath || undefined); }}
              >
                <FinderGlyph />
              </button>
            )} />
          </>
        )}
        {onToggleFullscreen && (
          <Tooltip content={fullscreen ? "退出全屏 (Esc)" : "全屏展开"} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              data-active={fullscreen || undefined}
              aria-pressed={fullscreen}
              aria-label={fullscreen ? "退出全屏" : "全屏展开"}
              onClick={onToggleFullscreen}
            >
              <ExpandFullscreenGlyph expanded={fullscreen} />
            </button>
          )} />
        )}
      </div>
    </>
  );

  const renderFileFilterBar = () => (
    <div className="pp-ws-file-bar">
      <div className="pp-ws-file-filters" role="group" aria-label="按类型筛选文件">
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "all" || undefined}
          onClick={() => selectFileFilter("all")}
        >
          全部
        </button>
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "doc" || undefined}
          onClick={() => selectFileFilter("doc")}
        >
          文档
        </button>
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "media" || undefined}
          onClick={() => selectFileFilter("media")}
        >
          媒体
        </button>
        {otherCount > 0 && (
          <button
            type="button"
            className="pp-ws-file-pill"
            data-active={fileFilter === "other" || undefined}
            onClick={() => selectFileFilter("other")}
          >
            其他
          </button>
        )}
        {hasLocalDirectory && (
          <>
            <span className="pp-ws-file-divider" aria-hidden="true" />
            <button
              type="button"
              className="pp-ws-file-pill pp-ws-file-pill-local"
              data-active={fileFilter === "local" || undefined}
              onClick={() => selectFileFilter("local")}
            >
              <LocalFolderMiniGlyph />
              <span>本地目录</span>
            </button>
          </>
        )}
      </div>
      {showDocsTab && fileFilter !== "local" && (
        <Tooltip content="新建文档" placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className="pp-ws-file-new-btn"
            aria-label="新建文档"
            onClick={startInlineDocCreate}
          >
            <PlusGlyph />
          </button>
        )} />
      )}
    </div>
  );

  const renderLocalFilesListContent = () => (
    <>
      {renderFileFilterBar()}
      <div className="pp-ws-crumb-bar" aria-label="当前路径">
        {subpath ? (
          <Tooltip content="返回上级目录" placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ws-crumb-up"
              aria-label="返回上级目录"
              onClick={() => setSubpath(parentSubpath)}
            >
              <ArrowLeftGlyph />
            </button>
          )} />
        ) : (
          <Tooltip content="已在根目录" placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ws-crumb-up"
              aria-label="已在根目录"
              disabled
            >
              <ArrowLeftGlyph />
            </button>
          )} />
        )}
        <div className="pp-ws-breadcrumbs">
          {subpath ? (
            <button
              type="button"
              className="pp-ws-crumb"
              onClick={() => setSubpath("")}
            >
              根目录
            </button>
          ) : (
            <span className="pp-ws-crumb-current">根目录</span>
          )}
          {breadcrumbSegments.map((seg, idx) => (
            <span key={seg.path} className="pp-ws-crumb-seg">
              <span className="pp-ws-crumb-sep" aria-hidden="true">/</span>
              {idx === breadcrumbSegments.length - 1 ? (
                <span className="pp-ws-crumb-current" title={seg.path}>{seg.name}</span>
              ) : (
                <button
                  type="button"
                  className="pp-ws-crumb"
                  onClick={() => setSubpath(seg.path)}
                >
                  {seg.name}
                </button>
              )}
            </span>
          ))}
        </div>
      </div>

      <div className="pp-ws-list-scroll">
        {!listing && loading ? (
          <div className="pp-ws-empty">
            <p className="pp-ws-empty-desc">正在读取目录…</p>
          </div>
        ) : !listing || !listing.exists ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">目录尚未创建</div>
            <p className="pp-ws-empty-desc">开始对话或推进任务后，产生的文件会同步到这里。</p>
          </div>
        ) : listing.entries.length === 0 ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-icon" aria-hidden="true">
              <FolderRowIcon />
            </div>
            <div className="pp-ws-empty-title">
              {subpath ? "此文件夹为空" : "暂无文件"}
            </div>
            <p className="pp-ws-empty-desc">
              {subpath
                ? "该子目录下没有可见文件。"
                : "生成、编辑或渲染的代码、素材和成品会实时出现在这里。"}
            </p>
            <div className="pp-ws-empty-actions">
              <Button variant="glass" size="small" onClick={() => { void revealInFinder(subpath || undefined); }}>
                {revealInFileManagerLabel()}
              </Button>
              {!subpath && sharedEntries.length > 0 && (
                <Button variant="text" size="small" onClick={() => selectFileFilter("all")}>
                  查看 {sharedEntries.length} 个往来文件 →
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ul className="pp-ws-file-list" role="list" aria-label="文件列表">
            {listing.entries.map((entry) => {
              const isDir = entry.kind === "dir";
              const previewKind = isDir ? undefined : detectArtifactPreviewKind({ name: entry.name, mimeType: entry.mimeType });
              const isSelected = isSplitView && !isDir
                && selectedFileTarget?.rootKey === listing.rootKey
                && selectedFileTarget?.relativePath === entry.relativePath;
              return (
                <li key={entry.relativePath} className="pp-ws-file-row" data-selected={isSelected || undefined}>
                  <button
                    type="button"
                    className="pp-ws-file-main"
                    onClick={() => openWorkspaceEntry(entry)}
                    title={entry.relativePath}
                  >
                    <span
                      className="pp-ws-file-icon"
                      data-kind={isDir ? "dir" : previewKind}
                      aria-hidden="true"
                    >
                      {isDir ? <FolderRowIcon /> : <FileTypeIcon kind={previewKind!} />}
                    </span>
                    <span className="pp-ws-file-copy">
                      <span className="pp-ws-file-name">{entry.name}</span>
                      <span className="pp-ws-file-meta">
                        {isDir
                          ? `${entry.childCount ?? 0} 项`
                          : `${formatArtifactSize(entry.size)} · ${formatRelativeDay(entry.updatedAt)}`}
                      </span>
                    </span>
                  </button>
                  <div className="pp-ws-row-trail">
                    <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-ws-row-action"
                        aria-label={`${revealInFileManagerLabel()} ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void revealInFinder(entry.relativePath);
                        }}
                      >
                        <FinderGlyph />
                      </button>
                    )} />
                    {isDir && (
                      <button
                        type="button"
                        className="pp-ws-file-chevron-btn"
                        tabIndex={-1}
                        aria-hidden="true"
                        onClick={() => openWorkspaceEntry(entry)}
                      >
                        <ChevronRightGlyph />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
            {listing.truncated && (
              <li className="pp-ws-truncated-note">
                已显示前 {listing.entries.length} 项，更多文件请在访达中查看。
              </li>
            )}
          </ul>
        )}
      </div>

      {listing?.rootPath && (
        <footer className="pp-ws-footer">
          <div className="pp-ws-footer-root" ref={rootMenuRef}>
            {hasMultipleRoots ? (
              <>
                <button
                  type="button"
                  className="pp-ws-footer-path pp-ws-footer-picker pp-mono"
                  aria-haspopup="menu"
                  aria-expanded={rootMenuOpen}
                  title={`${listing.rootPath}\n点击切换目录`}
                  onClick={() => setRootMenuOpen((v) => !v)}
                >
                  <span className="pp-ws-footer-path-text">{shortenWorkspacePath(listing.rootPath)}</span>
                  <ChevronUpDownGlyph />
                </button>
                {rootMenuOpen && (
                  <div className="pp-ws-root-menu pp-ws-root-menu-up" role="menu" aria-label="切换目录">
                    {listing.roots.map((root) => {
                      const active = root.rootKey === listing.rootKey;
                      return (
                        <button
                          key={root.rootKey}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className="pp-ws-root-menu-item"
                          data-active={active || undefined}
                          onClick={() => {
                            setRootKey(root.rootKey);
                            setSubpath("");
                            setSelectedFileTarget(null);
                            setRootMenuOpen(false);
                          }}
                        >
                          <span className="pp-ws-root-menu-copy">
                            <span className="pp-ws-root-menu-name">{root.label}</span>
                            <span className="pp-ws-root-menu-path pp-mono">{shortenWorkspacePath(root.path)}</span>
                          </span>
                          <span className="pp-ws-root-menu-trail">
                            {root.entryCount > 0 && <span className="pp-ws-root-menu-num">{root.entryCount}</span>}
                            {active && <span className="pp-ws-root-menu-check" aria-hidden="true">✓</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                className="pp-ws-footer-path pp-mono"
                title={`${listing.rootPath}\n点击在访达中打开`}
                onClick={() => { void revealInFinder(subpath || undefined); }}
              >
                <span className="pp-ws-footer-path-text">{shortenWorkspacePath(listing.rootPath)}</span>
              </button>
            )}
          </div>

          {listing.hiddenCount > 0 && (
            <button
              type="button"
              className="pp-ws-hidden-toggle"
              data-active={showHidden || undefined}
              onClick={() => setShowHidden((v) => !v)}
              title={showHidden ? "隐藏系统与点文件" : `显示 ${listing.hiddenCount} 个隐藏项`}
            >
              {showHidden ? "隐藏系统项" : `隐藏项 (${listing.hiddenCount})`}
            </button>
          )}
        </footer>
      )}
    </>
  );

  const renderSharedFilesListContent = () => {
    const emptyTitle = fileFilter === "doc"
      ? "暂无文档"
      : fileFilter === "media"
        ? "暂无媒体文件"
        : fileFilter === "other"
          ? "暂无其他文件"
          : "暂无文件";
    const emptyDesc = fileFilter === "doc"
      ? "对话中的文档附件与协作文档会汇总在这里。"
      : fileFilter === "media"
        ? "发送或交付的图片、视频和音频会汇总在这里。"
        : fileFilter === "other"
          ? "代码、压缩包等其他文件会汇总在这里。"
          : "对话中发送的文件、交付产物与协作文档会自动汇总在这里。";

    return (
      <>
        {renderFileFilterBar()}
        <div className="pp-ws-list-scroll">
          {filteredSharedEntries.length === 0 ? (
            <div className="pp-ws-empty">
              <div className="pp-ws-empty-title">{emptyTitle}</div>
              <p className="pp-ws-empty-desc">{emptyDesc}</p>
              <div className="pp-ws-empty-actions">
                {showDocsTab && (fileFilter === "all" || fileFilter === "doc") && (
                  <Button variant="glass" size="small" onClick={startInlineDocCreate}>
                    + 新建文档
                  </Button>
                )}
                {fileFilter === "all" && hasLocalDirectory && activeRootEntryCount > 0 && (
                  <Button variant="text" size="small" onClick={() => selectFileFilter("local")}>
                    查看本地目录 ({activeRootEntryCount}) →
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <ul className="pp-ws-file-list" role="list" aria-label="往来文件列表">
              {filteredSharedEntries.map((entry) => {
                const isSelected = isSplitView && !inlineDocCreate && activeSharedEntry?.key === entry.key;
                if (entry.kind === "doc") {
                  const { doc } = entry;
                  const authorAgent = doc.authorAgentId ? agentsById.get(doc.authorAgentId) : undefined;
                  const authorLabel = doc.authorType === "user" ? "我创建" : (authorAgent?.name ?? "伙伴");
                  const statusMeta = getVisibleDocStatusMeta(doc);
                  const metaText = `${DOC_KIND_ZH[doc.kind]} v${doc.currentRevision} · ${authorLabel} · ${formatRelativeDay(doc.updatedAt || doc.createdAt)}`;
                  return (
                    <li key={entry.key} className="pp-ws-file-row" data-selected={isSelected || undefined}>
                      <button
                        type="button"
                        className="pp-ws-file-main"
                        onClick={() => handleSharedEntryClick(entry)}
                        title={doc.title}
                      >
                        <span
                          className="pp-ws-file-icon"
                          data-kind={doc.kind === "plan" ? "plan" : "doc"}
                          aria-hidden="true"
                        >
                          <DocRowIcon kind={doc.kind} />
                        </span>
                        <span className="pp-ws-file-copy">
                          <span className="pp-ws-file-name-row">
                            <span className="pp-ws-file-name">{doc.title}</span>
                            {statusMeta && (
                              <span className="pp-doc-status-chip pp-ws-doc-mini-chip" data-tone={statusMeta.tone}>
                                {statusMeta.label}
                              </span>
                            )}
                          </span>
                          <span className="pp-ws-file-meta">{metaText}</span>
                        </span>
                      </button>
                      <div className="pp-ws-row-trail">
                        <button
                          type="button"
                          className="pp-ws-file-chevron-btn"
                          tabIndex={-1}
                          aria-hidden="true"
                          onClick={() => handleSharedEntryClick(entry)}
                        >
                          <ChevronRightGlyph />
                        </button>
                      </div>
                    </li>
                  );
                }

                const { item, previewKind, timestamp } = entry;
                const { artifact: art, origin, senderName } = item;
                const originLabel = origin === "user"
                  ? "我发送"
                  : (senderName ? `${senderName} 交付` : "交付");
                const details = formatArtifactDetails(art);
                const metaParts = [originLabel];
                if (details) metaParts.push(details);
                if (timestamp) metaParts.push(formatRelativeDay(timestamp));

                return (
                  <li key={entry.key} className="pp-ws-file-row" data-selected={isSelected || undefined}>
                    <button
                      type="button"
                      className="pp-ws-file-main"
                      onClick={() => handleSharedEntryClick(entry)}
                      title={`预览 ${art.name}`}
                    >
                      <span className="pp-ws-file-icon" data-kind={previewKind} aria-hidden="true">
                        <FileTypeIcon kind={previewKind} />
                      </span>
                      <span className="pp-ws-file-copy">
                        <span className="pp-ws-file-name">{art.name}</span>
                        <span className="pp-ws-file-meta">{metaParts.join(" · ")}</span>
                      </span>
                    </button>
                    <div className="pp-ws-row-trail">
                      <Tooltip content="保存文件" placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-ws-row-action"
                          aria-label={`保存 ${art.name}`}
                          disabled={savingArtifactId === art.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            void saveArtifactQuick(art);
                          }}
                        >
                          <SaveMiniGlyph />
                        </button>
                      )} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </>
    );
  };

  const renderInlineBackButton = (label: string, onClick: () => void) => (
    <Tooltip content={label} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-ws-preview-back"
        aria-label={label}
        onClick={onClick}
      >
        <ArrowLeftGlyph />
      </button>
    )} />
  );

  const renderSharedPreviewPane = (opts: { compact: boolean; onBack?: () => void }) => {
    const backBtn = opts.onBack ? renderInlineBackButton("返回文件列表", opts.onBack) : undefined;
    if (inlineDocCreate) {
      return (
        <DocumentSidebar
          key="create-doc"
          embedded
          initialMode="create"
          hideDocSelect
          hideNewButton
          leadingAction={backBtn}
          documents={documents}
          activeDocId={null}
          agentsById={agentsById}
          defaultChannelId={defaultChannelId}
          defaultRootTaskId={defaultRootTaskId}
          onSelectDoc={(docId) => {
            onSelectDoc(docId);
            setSelectedSharedKey(`doc:${docId}`);
          }}
          onCancelCreate={() => {
            setInlineDocCreate(false);
            if (opts.onBack) opts.onBack();
          }}
          onDocumentChanged={async (saved) => {
            await onDocumentChanged(saved);
            setInlineDocCreate(false);
            setSelectedSharedKey(`doc:${saved.id}`);
          }}
          onOpenLink={onOpenLink}
        />
      );
    }
    if (activeSharedEntry?.kind === "doc") {
      return (
        <DocumentSidebar
          key="read-doc"
          embedded
          hideDocSelect
          hideNewButton
          leadingAction={backBtn}
          documents={documents}
          activeDocId={activeSharedEntry.doc.id}
          agentsById={agentsById}
          defaultChannelId={defaultChannelId}
          defaultRootTaskId={defaultRootTaskId}
          onSelectDoc={(docId) => {
            onSelectDoc(docId);
            setSelectedSharedKey(`doc:${docId}`);
          }}
          onDocumentChanged={onDocumentChanged}
          onOpenLink={onOpenLink}
        />
      );
    }
    if (activeSharedEntry?.kind === "artifact") {
      return (
        <AgentArtifactPreview
          compact={opts.compact}
          artifact={activeSharedEntry.item.artifact}
          leadingAction={backBtn}
          onOpenLink={onOpenLink}
        />
      );
    }
    return (
      <div className="pp-ws-preview-placeholder">
        <div className="pp-ws-empty-title">选择一个文件预览</div>
        <p className="pp-ws-empty-desc">点击左侧任意文档、图片、视频或交付产物，即可在此直接预览与编辑。</p>
      </div>
    );
  };

  const renderTasksListContent = () => (
    <>
      {ownerMatterCount > 0 && participantMatterCount > 0 && (
        <div className="pp-ws-task-filters" role="group" aria-label="按参与角色筛选任务">
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "all" || undefined}
            onClick={() => setTaskRoleFilter("all")}
          >
            全部 {agentMatters.length}
          </button>
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "owner" || undefined}
            onClick={() => setTaskRoleFilter("owner")}
          >
            负责 {ownerMatterCount}
          </button>
          <button
            type="button"
            className="pp-ws-task-filter-btn"
            data-active={taskRoleFilter === "participant" || undefined}
            onClick={() => setTaskRoleFilter("participant")}
          >
            参与 {participantMatterCount}
          </button>
        </div>
      )}
      <div className="pp-ws-list-scroll">
        {filteredAgentMatters.length === 0 ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">暂无参与的任务</div>
            <p className="pp-ws-empty-desc">
              由该伙伴负责或参与协助的后台任务会自动汇总在这里。
            </p>
            {onCreateTask && (
              <div className="pp-ws-empty-actions">
                <Button variant="glass" size="small" onClick={() => onCreateTask(agentId)}>
                  + 新建任务
                </Button>
              </div>
            )}
          </div>
        ) : (
          <ul className="pp-ws-file-list pp-ws-task-list" role="list" aria-label="参与的任务列表">
            {filteredAgentMatters.map(({ matter, role }) => {
              const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
              const owner = agentsById.get(matter.ownerAgentId);
              const isSelected = isSplitView && effectiveTaskId === matter.task.id;
              const metaParts: string[] = [phaseMeta.label];
              if (matter.progressTotal > 1) {
                metaParts.push(`${matter.progressDone}/${matter.progressTotal}`);
              }
              if (role === "participant" && owner) {
                metaParts.push(`由 ${owner.name} 负责`);
              }
              metaParts.push(formatRelativeDay(matter.task.updatedAt));
              return (
                <li
                  key={matter.task.id}
                  className="pp-ws-file-row pp-ws-task-row"
                  data-selected={isSelected || undefined}
                >
                  <button
                    type="button"
                    className="pp-ws-file-main pp-ws-task-main"
                    onClick={() => handleTaskClick(matter.task.id)}
                    title={matter.task.title}
                  >
                    <span
                      className="pp-dot pp-ws-task-dot"
                      data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone}
                      aria-hidden="true"
                    />
                    <span className="pp-ws-file-copy pp-ws-task-copy">
                      <span className="pp-ws-task-top">
                        <span className="pp-ws-task-title">{matter.task.title}</span>
                        <span className="pp-ws-role-badge" data-role={role}>
                          {role === "owner" ? "负责人" : "参与"}
                        </span>
                      </span>
                      <span className="pp-ws-file-meta pp-ws-task-meta">
                        {metaParts.join(" · ")}
                      </span>
                    </span>
                  </button>
                  <div className="pp-ws-row-trail">
                    {onDeleteTask && (
                      <Tooltip content="删除任务" placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-ws-row-action pp-ws-row-action-destructive"
                          aria-label={`删除任务 ${matter.task.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteTask(matter);
                          }}
                        >
                          <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
                            stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 4.2h10M6.2 4.2V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.3 4.2l.6 8.3a1.1 1.1 0 0 0 1.1 1h4a1.1 1.1 0 0 0 1.1-1l.6-8.3" />
                          </svg>
                        </button>
                      )} />
                    )}
                    <button
                      type="button"
                      className="pp-ws-file-chevron-btn"
                      tabIndex={-1}
                      aria-hidden="true"
                      onClick={() => handleTaskClick(matter.task.id)}
                    >
                      <ChevronRightGlyph />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );

  return (
    <aside
      ref={asideRef}
      className={`pp-ws-sidebar ${embedded && !fullscreen ? "pp-ws-sidebar-embedded" : ""}`}
      data-fullscreen={fullscreen || undefined}
      data-split={isSplitView || undefined}
      aria-label={`${contextLabel} 侧栏`}
    >
      {usesExternalHeader && headerSlot && createPortal(barControls, headerSlot)}

      {canResize && (
        <div
          className="pp-ws-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调节侧栏宽度"
          title="拖拽调节宽度，双击恢复默认"
          data-dragging={draggingResize || undefined}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResizeDrag}
          onPointerCancel={finishResizeDrag}
          onDoubleClick={() => onResetWidth?.()}
        />
      )}

      {!usesExternalHeader && (
        <div className="pp-ws-inline-bar">
          {barControls}
        </div>
      )}

      {error && (
        <div className="pp-ws-error-bar" role="alert">
          <span>{error}</span>
          <Tooltip content="关闭提示" placement="up" renderAnchor={(props) => (
            <button {...props} type="button" onClick={() => setError("")} aria-label="关闭提示">×</button>
          )} />
        </div>
      )}

      {tab === "files" && (
        fileFilter === "local" ? (
          isSplitView ? (
            <div className="pp-ws-split">
              <div className="pp-ws-split-list">
                {renderLocalFilesListContent()}
              </div>
              <div className="pp-ws-split-preview">
                {selectedFileTarget ? (
                  <WorkspaceFilePreview target={selectedFileTarget} onOpenLink={onOpenLink} />
                ) : (
                  <div className="pp-ws-preview-placeholder">
                    <div className="pp-ws-empty-title">选择一个文件预览</div>
                    <p className="pp-ws-empty-desc">点击左侧任意文件，即可在此直接预览视频、图片、代码、文档或压缩包。</p>
                  </div>
                )}
              </div>
            </div>
          ) : inlineFileOpen && selectedFileTarget ? (
            <div className="pp-ws-inline-preview">
              <WorkspaceFilePreview
                compact
                target={selectedFileTarget}
                leadingAction={renderInlineBackButton("返回本地目录", () => setInlineFileOpen(false))}
                onOpenLink={onOpenLink}
              />
            </div>
          ) : (
            <div className="pp-ws-body">
              {renderLocalFilesListContent()}
            </div>
          )
        ) : isSplitView ? (
          <div className="pp-ws-split">
            <div className="pp-ws-split-list">
              {renderSharedFilesListContent()}
            </div>
            <div
              className={`pp-ws-split-preview ${inlineDocCreate || activeSharedEntry?.kind === "doc" ? "pp-ws-split-preview-flush" : ""}`}
            >
              {renderSharedPreviewPane({ compact: false })}
            </div>
          </div>
        ) : (inlineSharedOpen && (inlineDocCreate || activeSharedEntry)) ? (
          <div className="pp-ws-inline-preview">
            {renderSharedPreviewPane({
              compact: true,
              onBack: () => {
                setInlineSharedOpen(false);
                setInlineDocCreate(false);
              },
            })}
          </div>
        ) : (
          <div className="pp-ws-body">
            {renderSharedFilesListContent()}
          </div>
        )
      )}

      {showTasksTab && tab === "tasks" && (
        isSplitView ? (
          <div className="pp-ws-split">
            <div className="pp-ws-split-list">
              {renderTasksListContent()}
            </div>
            <div className="pp-ws-split-preview pp-ws-split-preview-flush">
              {effectiveTaskId && renderTaskDetail ? (
                renderTaskDetail(effectiveTaskId, { compact: false })
              ) : (
                <div className="pp-ws-preview-placeholder">
                  <div className="pp-ws-empty-title">选择一个任务查看详情</div>
                  <p className="pp-ws-empty-desc">点击左侧任意任务，即可在此直接查看进展、子任务与继续追问。</p>
                </div>
              )}
            </div>
          </div>
        ) : inlineTaskOpen && selectedTaskId && renderTaskDetail ? (
          <div className="pp-ws-inline-preview">
            {renderTaskDetail(selectedTaskId, {
              compact: true,
              onBack: () => setInlineTaskOpen(false),
              switcherTasks: agentMatters,
              onSelectSwitcherTask: (nextId) => setSelectedTaskId(nextId),
              onCreateTask: onCreateTask ? () => onCreateTask(agentId) : undefined,
            })}
          </div>
        ) : (
          <div className="pp-ws-body">
            {renderTasksListContent()}
          </div>
        )
      )}

      {hasMemoryTab && currentAgent && tab === "memory" && (
        <div className="pp-ws-memory-wrap">
          <PartnerMemoryPanel
            agent={currentAgent}
            compact
            sidebar
            refreshKey={memoryRefreshSeq}
          />
        </div>
      )}

      {showBrowserTab && open && tab === "browser" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <EmbeddedBrowserView
            mode="split"
            snapshot={browserSnapshot ?? null}
            onSnapshotChange={onBrowserSnapshotChange}
            scopeFilter={{
              ...(taskId ? { taskId } : {}),
              ...(agentId ? { agentId } : {}),
              ...(defaultChannelId ? { channelId: defaultChannelId } : {}),
            }}
            occluded={browserOccluded}
            onExpandFull={onExpandFullBrowser}
            preferredTabId={preferredBrowserTabId}
          />
        </div>
      )}
    </aside>
  );
}
