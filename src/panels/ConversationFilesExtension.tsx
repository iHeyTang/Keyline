import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  Artifact,
  MatterDocument,
  MatterDocumentKind,
  WorkspaceFileEntry,
  WorkspaceFileSearchResult,
  WorkspaceFilesListing,
  WorkspaceFileSortBy,
  WorkspaceFsCreateResult,
  WorkspaceFsRenameResult,
  WorkspacePlacesResult,
  WorkspaceQuickPlace,
  WorkspaceRootInfo,
} from "../../packages/agent/protocol.ts";
import { AgentArtifactPreview, FileTypeIcon, type AgentArtifactFile } from "./AgentArtifactPreview";
import { FileOpenMenuTrigger, useFileOpenApps } from "./FileOpenMenu";
import { WorkspaceFileEditor, type WorkspaceFileDraft } from "./WorkspaceFileEditor";
import type { WorkspaceFileTarget } from "./agent-image";
import {
  canOpenArtifactExternally,
  detectArtifactPreviewKind,
  formatArtifactDetails,
  formatArtifactSize,
  type ArtifactPreviewKind,
} from "./artifact-preview-model";
import {
  SidebarChevronRightGlyph,
  SidebarFinderGlyph,
  SidebarInlineBackButton,
  SidebarRefreshGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import type { SidebarTabFilesState } from "./conversation-sidebar-tabs";
import { DocumentSidebar, formatRelativeDay, getVisibleDocStatusMeta } from "./DocumentSidebar";
import { buildFilesTabScrollScopeKey } from "./file-preview-scroll-store";
import { usePersistentScrollPosition } from "./usePersistentScrollPosition";
import { fileManagerName } from "../shared/platform-copy";
import {
  buildPathBreadcrumbs,
  clampExplorerTreeWidth,
  FILES_EXPLORER_DEFAULT_WIDTH,
  filterSharedEntriesByOrigin,
  isSameOrDescendantPath,
  isSamePath,
  joinLocalPath,
  resolveDocumentOrigin,
  resolveFilterForDocCreate,
  resolveFilterForRevealedOrigin,
  shouldUseFilesSplitView,
  updateRecentFolders,
  type FileFilterTab,
  type SharedFileOrigin,
} from "./conversation-files-model";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import { useI18n, tr as globalTr } from "../shared/i18n";
import type { WorkbenchSource } from "./workbench-context";
import "./styles/files-explorer-editor.css";

const RECENT_FOLDERS_STORAGE_KEY = "keyline:files-recent-folders";
const EXPLORER_WIDTH_STORAGE_KEY = "keyline:files-explorer-width";

interface FilesTabHandle {
  label: string | null;
  fileIconKind: ArtifactPreviewKind | null;
  workbenchSource: WorkbenchSource | null;
  loading: boolean;
  canReveal: boolean;
  refresh: () => void;
  reveal: () => void;
  reselect: () => void;
  escape: () => boolean;
}

interface FilesTabMeta {
  label: string | null;
  fileIconKind: ArtifactPreviewKind | null;
  workbenchSource: WorkbenchSource | null;
  loading: boolean;
  canReveal: boolean;
}

export interface SharedArtifactItem {
  artifact: Artifact;
  origin: "user" | "agent";
  senderName?: string;
  timestamp?: number;
}

type SharedFileEntry =
  | {
      key: string;
      kind: "doc";
      origin: SharedFileOrigin;
      timestamp: number;
      doc: MatterDocument;
    }
  | {
      key: string;
      kind: "artifact";
      origin: SharedFileOrigin;
      previewKind: ArtifactPreviewKind;
      timestamp: number;
      item: SharedArtifactItem;
    };

interface FlattenedTreeNode {
  entry: WorkspaceFileEntry;
  depth: number;
}

interface InlineCreateState {
  parentRelPath: string;
  kind: "file" | "dir";
  value: string;
}

interface InlineRenameState {
  relativePath: string;
  kind: "file" | "dir";
  value: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: WorkspaceFileEntry | null;
}

function readStoredRecentFolders(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function writeStoredRecentFolders(paths: readonly string[]) {
  try {
    localStorage.setItem(RECENT_FOLDERS_STORAGE_KEY, JSON.stringify(paths.slice(0, 8)));
  } catch {
    /* ignore storage error */
  }
}

function readStoredExplorerWidth(): number {
  try {
    const val = Number(localStorage.getItem(EXPLORER_WIDTH_STORAGE_KEY));
    if (Number.isFinite(val) && val >= 184 && val <= 440) return Math.round(val);
  } catch {
    /* ignore */
  }
  return FILES_EXPLORER_DEFAULT_WIDTH;
}

function getDocKindLabel(kind: MatterDocumentKind): string {
  switch (kind) {
    case "plan":
      return globalTr("方案", "Proposal");
    case "review":
      return globalTr("评审", "Review");
    case "spec":
      return globalTr("规格", "Spec");
    case "doc":
      return globalTr("文档", "Doc");
  }
}

function shortenWorkspacePath(raw: string, homeDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let homeShort = trimmed;
  if (homeDir) {
    const cleanHome = homeDir.replace(/[\\/]+$/, "");
    const isWin = /^[a-zA-Z]:/.test(trimmed) || /^[a-zA-Z]:/.test(cleanHome);
    const lhs = isWin ? trimmed.toLowerCase() : trimmed;
    const rhs = isWin ? cleanHome.toLowerCase() : cleanHome;
    if (lhs === rhs) {
      homeShort = "~";
    } else if (lhs.startsWith(`${rhs}/`) || lhs.startsWith(`${rhs}\\`)) {
      homeShort = `~${trimmed.slice(cleanHome.length)}`;
    }
  } else {
    homeShort = trimmed.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
  }
  if (homeShort.length <= 38) return homeShort;
  const parts = homeShort.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return homeShort;
  return `${parts[0]}/…/${parts.slice(-2).join("/")}`;
}

function folderBaseName(dirPath: string): string {
  const trimmed = dirPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function errorText(err: unknown, fallback: string): string {
  const msg = typeof err === "string" ? err : err instanceof Error ? err.message : "";
  return msg.trim() || fallback;
}

function parentRelOf(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx >= 0 ? relativePath.slice(0, idx) : "";
}

function FolderRowIcon({ open = false }: { open?: boolean }) {
  if (open) {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.4 5.2A1.5 1.5 0 0 1 3.9 3.7h3.1l1.4 1.5h5.7a1.5 1.5 0 0 1 1.5 1.5v1H4.4a1.4 1.4 0 0 0-1.35 1.02L2.4 11V5.2Z" />
        <path d="M2.5 13.7a1.1 1.1 0 0 0 1.07.8h10.7a1.3 1.3 0 0 0 1.26-.98l1-4.05a1.1 1.1 0 0 0-1.07-1.37H4.7a1.2 1.2 0 0 0-1.17.92l-1.03 4.68Z" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.4 5.1A1.6 1.6 0 0 1 4 3.5h3.1l1.5 1.6H14a1.6 1.6 0 0 1 1.6 1.6v6.2a1.6 1.6 0 0 1-1.6 1.6H4a1.6 1.6 0 0 1-1.6-1.6V5.1Z" />
    </svg>
  );
}

function SaveMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2.4v7.2m-2.8-2.8L8 9.6l2.8-2.8M2.8 10.8v1.7a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.7" />
    </svg>
  );
}

function ChevronUpDownGlyph() {
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 6.4 3-3 3 3M5 9.6l3 3 3-3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function LocalFolderMiniGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.6l1.3 1.3h5.1a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function NewFileGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.2h4.8l3.2 3.2v8.4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M8.6 2.4v3.2h3.2M8 7.5v4M6 9.5h4" />
    </svg>
  );
}

function NewFolderGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.6A1.3 1.3 0 0 1 3.5 3.3h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.4a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.6Z" />
      <path d="M8 6.8v3.6M6.2 8.6h3.6" />
    </svg>
  );
}

function SearchMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="7.2" cy="7.2" r="4.4" />
      <path d="m10.6 10.6 2.8 2.8" />
    </svg>
  );
}

function CollapseAllGlyph() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 8h5" />
    </svg>
  );
}

function SortGlyph() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.2 3.2v9.6m0 0-2-2m2 2 2-2M10.8 12.8V3.2m0 0-2 2m2-2 2 2" />
    </svg>
  );
}

function EditPathGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L6 12.2l-3.1.9.9-3.1 7.5-7.5Z" />
    </svg>
  );
}

function ToggleExplorerGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" />
      <path d="M6.2 2.6v10.8" />
    </svg>
  );
}

function ArrowUpGlyph() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 12.6V3.8M4.3 7.4 8 3.7l3.7 3.7" />
    </svg>
  );
}

function TreeChevronGlyph() {
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 4l4.2 4L6 12" />
    </svg>
  );
}

function MoreDotsGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

function DocRowIcon({ kind }: { kind: MatterDocumentKind }) {
  if (kind === "plan") {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="1.7" />
        <path d="M5.2 5.7h5.6M5.2 8.2h5.6M5.2 10.7h3.4" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9.2 2.2v3.6h3.6M5.3 8.5h5.4M5.3 11h3.6" />
    </svg>
  );
}

function PlaceKindIcon({ kind }: { kind: WorkspaceQuickPlace["kind"] }) {
  if (kind === "home") {
    return (
      <svg aria-hidden="true" width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.4 7.6 8 2.8l5.6 4.8" />
        <path d="M4 6.5v6.2a.8.8 0 0 0 .8.8h6.4a.8.8 0 0 0 .8-.8V6.5" />
      </svg>
    );
  }
  if (kind === "root" || kind === "drive") {
    return (
      <svg aria-hidden="true" width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="3.4" width="11.6" height="9.2" rx="2" />
        <path d="M2.2 9.4h11.6M11 11h.5" />
      </svg>
    );
  }
  return <LocalFolderMiniGlyph />;
}

export interface UseConversationFilesExtensionOptions {
  scope: "agent" | "matter";
  agentId?: string;
  taskId?: string;
  artifacts: Artifact[];
  sharedArtifacts?: SharedArtifactItem[];
  documents: MatterDocument[];
  activeDocId: string | null;
  docOpenSeq?: number;
  activeArtifact?: AgentArtifactFile | null;
  artifactOpenSeq?: number;
  agentsById: Map<string, AgentProfile>;
  defaultChannelId?: string;
  defaultRootTaskId?: string;
  refreshToken?: string | number;
  open: boolean;
  active: boolean;
  fullscreen: boolean;
  showDocs?: boolean;
  onSelectDoc: (docId: string) => void;
  onSelectArtifact?: (artifact: AgentArtifactFile | null) => void;
  onDocumentChanged: (doc: MatterDocument) => Promise<void> | void;
  onRefreshShared?: () => void;
  onOpenLink: (url: string) => void;
  onBindTabFilesState?: (tabId: string, state: SidebarTabFilesState, title: string | null) => void;
}

function ConversationFilesTabPane({
  tabId,
  targetIdentity,
  scopedTabKey,
  initialFilesState,
  initialTabTitle,
  consumedDocSeqRef,
  consumedArtifactSeqRef,
  onHandleChange,
  onBindTabFilesState,
  scope,
  agentId,
  taskId,
  artifacts,
  sharedArtifacts,
  documents,
  activeDocId,
  docOpenSeq,
  activeArtifact,
  artifactOpenSeq,
  agentsById,
  defaultChannelId,
  defaultRootTaskId,
  refreshToken,
  open,
  active,
  fullscreen,
  showDocs = true,
  onSelectDoc,
  onSelectArtifact,
  onDocumentChanged,
  onRefreshShared,
  onOpenLink,
}: UseConversationFilesExtensionOptions & {
  tabId: string | null;
  targetIdentity: string;
  scopedTabKey: string;
  initialFilesState: SidebarTabFilesState | null;
  initialTabTitle: string | null;
  consumedDocSeqRef: MutableRefObject<number>;
  consumedArtifactSeqRef: MutableRefObject<number>;
  onHandleChange: (scopedTabKey: string, handle: FilesTabHandle | null) => void;
}) {
  const { tr } = useI18n();
  const isDesktopLocal = isTauri();
  const isMac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
  const restored = initialFilesState;
  const restoredMetaRef = useRef({
    key: restored?.selectedSharedKey ?? null,
    title: initialTabTitle ?? null,
    iconKind: restored?.iconKind ?? null,
  });
  const initialHasPendingDoc = Boolean(
    active && docOpenSeq && activeDocId && docOpenSeq > consumedDocSeqRef.current,
  );
  const initialHasPendingArtifact = Boolean(
    active && artifactOpenSeq && activeArtifact && artifactOpenSeq > consumedArtifactSeqRef.current,
  );
  const initialHasPendingReveal = initialHasPendingDoc || initialHasPendingArtifact;

  const paneContainerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [explorerWidth, setExplorerWidth] = useState<number>(readStoredExplorerWidth);
  const [explorerCollapsed, setExplorerCollapsed] = useState<boolean>(() => Boolean(restored?.explorerCollapsed));
  const [draggingSplit, setDraggingSplit] = useState(false);

  const [fileFilter, setFileFilter] = useState<FileFilterTab>(() => {
    if (initialHasPendingDoc && activeDocId) {
      const matchedDoc = documents.find((d) => d.id === activeDocId);
      const docOrigin: SharedFileOrigin = matchedDoc ? resolveDocumentOrigin(matchedDoc) : "agent";
      return resolveFilterForRevealedOrigin(restored?.fileFilter ?? "all", docOrigin);
    }
    if (initialHasPendingArtifact && activeArtifact) {
      const matchedItem = (sharedArtifacts ?? []).find((item) => item.artifact.id === activeArtifact.id);
      const artOrigin: SharedFileOrigin = matchedItem?.origin ?? "agent";
      return resolveFilterForRevealedOrigin(restored?.fileFilter ?? "all", artOrigin);
    }
    return restored?.fileFilter ?? "all";
  });
  const [userPickedFileFilter, setUserPickedFileFilter] = useState<boolean>(() => Boolean(
    initialHasPendingReveal
    || restored?.userPickedFilter
    || restored?.inlineSharedOpen
    || restored?.inlineFileOpen
    || (restored?.fileFilter && restored.fileFilter !== "all"),
  ));

  // Scoped fallback state (used on remote Web Console) + Quick-jump workspace roots
  const [rootKey, setRootKey] = useState<string | undefined>(() => restored?.rootKey);
  const [subpath, setSubpath] = useState<string>(() => restored?.subpath ?? "");
  const [localDirPath, setLocalDirPath] = useState<string>(() => restored?.localDirPath ?? "");
  const [workspaceRoots, setWorkspaceRoots] = useState<WorkspaceRootInfo[]>([]);
  const [quickPlaces, setQuickPlaces] = useState<WorkspaceQuickPlace[]>([]);
  const [homeDir, setHomeDir] = useState<string>("");
  const [recentFolders, setRecentFolders] = useState<string[]>(readStoredRecentFolders);

  const [showHidden, setShowHidden] = useState<boolean>(() => Boolean(restored?.showHidden));
  const [sortBy, setSortBy] = useState<WorkspaceFileSortBy>(() => restored?.sortBy ?? "name");
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  // VS Code tree expansion & lazy child cache
  const [expandedPaths, setExpandedPaths] = useState<string[]>(() => restored?.expandedPaths ?? []);
  const [childrenByRelPath, setChildrenByRelPath] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [focusedRelPath, setFocusedRelPath] = useState<string | null>(null);

  // Switcher, editable path bar, quick search, inline create/rename, trash confirm, context menu
  const [rootMenuPos, setRootMenuPos] = useState<{ left: number; top: number; upward?: boolean } | null>(null);
  const rootTriggerRef = useRef<HTMLButtonElement>(null);
  const footerTriggerRef = useRef<HTMLButtonElement>(null);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<WorkspaceFileEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [inlineCreate, setInlineCreate] = useState<InlineCreateState | null>(null);
  const [inlineRename, setInlineRename] = useState<InlineRenameState | null>(null);
  const [pendingTrash, setPendingTrash] = useState<WorkspaceFileEntry | null>(null);
  const [trashing, setTrashing] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  // Open file & shared doc/artifact selection + unsaved editor drafts
  const [inlineFileOpen, setInlineFileOpen] = useState<boolean>(() => (
    initialHasPendingReveal ? false : Boolean(restored?.inlineFileOpen && restored?.selectedFileTarget)
  ));
  const [inlineSharedOpen, setInlineSharedOpen] = useState<boolean>(() => (
    initialHasPendingReveal ? true : Boolean(restored?.inlineSharedOpen && restored?.selectedSharedKey)
  ));
  const [inlineDocCreate, setInlineDocCreate] = useState(false);
  const [selectedFileTarget, setSelectedFileTarget] = useState<WorkspaceFileTarget | null>(() => (
    restored?.selectedFileTarget ?? null
  ));
  const [selectedSharedKey, setSelectedSharedKey] = useState<string | null>(() => (
    initialHasPendingArtifact && activeArtifact
      ? `art:${activeArtifact.id}`
      : initialHasPendingDoc && activeDocId
        ? `doc:${activeDocId}`
        : (restored?.selectedSharedKey ?? null)
  ));
  const [fallbackArtifact, setFallbackArtifact] = useState<AgentArtifactFile | null>(() => (
    initialHasPendingArtifact && activeArtifact
      ? activeArtifact
      : initialHasPendingDoc
        ? null
        : (restored?.fallbackArtifact ?? null)
  ));
  const [savingArtifactId, setSavingArtifactId] = useState<string | null>(null);
  const [draftsByKey, setDraftsByKey] = useState<Record<string, WorkspaceFileDraft>>({});
  const [editorReloadNonce, setEditorReloadNonce] = useState(0);

  const rootMenuRef = useRef<HTMLDivElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const inlineCreateInputRef = useRef<HTMLInputElement>(null);
  const inlineRenameInputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const placesLoadedRef = useRef(false);
  const expandedPathsRef = useRef(expandedPaths);
  expandedPathsRef.current = expandedPaths;
  const activeLocalDirRef = useRef("");
  const skipNextAutoLoadDirRef = useRef<string | null>(null);
  const inlineSubmittingRef = useRef(false);

  // Measure actual pane width so wide sidebars automatically switch to left-right split view!
  useLayoutEffect(() => {
    const el = paneContainerRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, active]);

  const isSplitView = shouldUseFilesSplitView(fullscreen, containerWidth);
  const clampedExplorerWidth = clampExplorerTreeWidth(explorerWidth, containerWidth);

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
    if (showDocs) {
      for (const doc of documents) {
        entries.push({
          key: `doc:${doc.id}`,
          kind: "doc",
          origin: resolveDocumentOrigin(doc),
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
        origin: item.origin,
        previewKind,
        timestamp: item.timestamp ?? item.artifact.createdAt ?? 0,
        item,
      });
    }
    entries.sort((a, b) => (b.timestamp - a.timestamp) || a.key.localeCompare(b.key));
    return entries;
  }, [showDocs, documents, resolvedSharedArtifacts]);

  const filteredSharedEntries = useMemo(
    () => filterSharedEntriesByOrigin(sharedEntries, fileFilter),
    [sharedEntries, fileFilter],
  );

  useEffect(() => {
    if (scope !== "matter" || userPickedFileFilter) return;
    if (fileFilter === "all" && sharedEntries.length === 0 && listing?.exists && listing.entries.length > 0) {
      setFileFilter("local");
    }
  }, [scope, userPickedFileFilter, fileFilter, sharedEntries.length, listing]);

  const rootMenuOpen = rootMenuPos !== null;
  const closeRootMenu = useCallback(() => setRootMenuPos(null), []);
  const toggleRootMenuFrom = useCallback((anchorEl: HTMLElement | null, preferUpward = false) => {
    setRootMenuPos((prev) => {
      if (prev) return null;
      if (!anchorEl) return { left: 12, top: 80, upward: false };
      const rect = anchorEl.getBoundingClientRect();
      const menuW = 308;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8));
      if (preferUpward) {
        return { left, top: Math.max(12, rect.top - 6), upward: true };
      }
      return { left, top: Math.min(rect.bottom + 4, window.innerHeight - 160), upward: false };
    });
  }, []);

  // Dismiss menus on outside pointerdown or Escape
  useEffect(() => {
    if (!rootMenuOpen && !contextMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        rootMenuOpen
        && !targetEl?.closest(".kfe-switcher-menu")
        && !(rootMenuRef.current && rootMenuRef.current.contains(targetEl))
        && !(footerTriggerRef.current && footerTriggerRef.current.contains(targetEl))
      ) {
        closeRootMenu();
      }
      if (contextMenu && !targetEl?.closest(".kfe-context-menu")) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeRootMenu();
        setContextMenu(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [rootMenuOpen, contextMenu, closeRootMenu]);

  useEffect(() => {
    const seq = docOpenSeq ?? 0;
    if (!active || seq <= consumedDocSeqRef.current) return;
    consumedDocSeqRef.current = seq;
    if (activeDocId) {
      setUserPickedFileFilter(true);
      setInlineDocCreate(false);
      setInlineFileOpen(false);
      setFallbackArtifact(null);
      const matchedDoc = documents.find((d) => d.id === activeDocId);
      const docOrigin: SharedFileOrigin = matchedDoc ? resolveDocumentOrigin(matchedDoc) : "agent";
      setFileFilter((curr) => resolveFilterForRevealedOrigin(curr, docOrigin));
      setSelectedSharedKey(`doc:${activeDocId}`);
      setInlineSharedOpen(true);
    }
  }, [active, docOpenSeq, activeDocId, documents, consumedDocSeqRef]);

  useEffect(() => {
    const seq = artifactOpenSeq ?? 0;
    if (!active || seq <= consumedArtifactSeqRef.current) return;
    consumedArtifactSeqRef.current = seq;
    if (activeArtifact) {
      setUserPickedFileFilter(true);
      setInlineDocCreate(false);
      setInlineFileOpen(false);
      const matchedItem = resolvedSharedArtifacts.find((item) => item.artifact.id === activeArtifact.id);
      const artOrigin: SharedFileOrigin = matchedItem?.origin ?? "agent";
      setFileFilter((curr) => resolveFilterForRevealedOrigin(curr, artOrigin));
      setFallbackArtifact(activeArtifact);
      setSelectedSharedKey(`art:${activeArtifact.id}`);
      setInlineSharedOpen(true);
    }
  }, [active, artifactOpenSeq, activeArtifact, resolvedSharedArtifacts, consumedArtifactSeqRef]);

  // Load associated workspace shortcuts + OS quick places (local desktop)
  const loadPlaces = useCallback(async () => {
    if (!isDesktopLocal) return null;
    try {
      const res = await invoke<WorkspacePlacesResult>("agent_workspace_rpc", {
        method: "workspace_fs_places",
        args: {
          scope,
          ...(agentId ? { agentId } : {}),
          ...(taskId ? { taskId } : {}),
        },
      });
      setWorkspaceRoots(res.roots);
      setQuickPlaces(res.places);
      setHomeDir(res.homeDir);
      placesLoadedRef.current = true;
      return res;
    } catch {
      return null;
    }
  }, [isDesktopLocal, scope, agentId, taskId]);

  const effectiveLocalDir = isDesktopLocal ? (localDirPath || listing?.rootPath || "") : "";
  activeLocalDirRef.current = effectiveLocalDir;

  const loadSubdirChildren = useCallback(async (
    dirPath: string,
    relPath: string,
    opts?: { overrideShowHidden?: boolean; overrideSortBy?: WorkspaceFileSortBy },
  ) => {
    if (!isDesktopLocal || !dirPath || !relPath) return;
    setLoadingDirs((prev) => ({ ...prev, [relPath]: true }));
    try {
      const res = await invoke<WorkspaceFilesListing>("agent_workspace_rpc", {
        method: "workspace_files_list",
        args: {
          scope: "local",
          rootPath: dirPath,
          subpath: relPath,
          showHidden: opts?.overrideShowHidden ?? showHidden,
          sortBy: opts?.overrideSortBy ?? sortBy,
          skipChildCount: true,
        },
      });
      if (!isSamePath(activeLocalDirRef.current, dirPath)) return;
      setChildrenByRelPath((prev) => ({ ...prev, [relPath]: res.entries }));
    } catch {
      if (!isSamePath(activeLocalDirRef.current, dirPath)) return;
      setChildrenByRelPath((prev) => {
        if (!(relPath in prev)) return prev;
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      setExpandedPaths((prev) => prev.filter((p) => p !== relPath));
    } finally {
      if (isSamePath(activeLocalDirRef.current, dirPath)) {
        setLoadingDirs((prev) => {
          if (!prev[relPath]) return prev;
          const next = { ...prev };
          delete next[relPath];
          return next;
        });
      }
    }
  }, [isDesktopLocal, showHidden, sortBy]);

  const loadFiles = useCallback(async (opts?: {
    overrideLocalDir?: string;
    overrideRootKey?: string;
    overrideSubpath?: string;
    overrideShowHidden?: boolean;
    overrideSortBy?: WorkspaceFileSortBy;
    silent?: boolean;
    refreshExpanded?: boolean;
  }) => {
    const seq = ++requestSeq.current;
    const effectiveShowHidden = opts && "overrideShowHidden" in opts ? Boolean(opts.overrideShowHidden) : showHidden;
    const effectiveSortBy = opts && "overrideSortBy" in opts && opts.overrideSortBy ? opts.overrideSortBy : sortBy;

    setLoading(true);
    try {
      if (isDesktopLocal) {
        let targetDir = opts && "overrideLocalDir" in opts ? (opts.overrideLocalDir ?? "") : localDirPath;
        if (!placesLoadedRef.current || !targetDir) {
          const places = await loadPlaces();
          if (seq !== requestSeq.current) return;
          if (!targetDir && places) {
            const matchedRoot = (restored?.rootKey
              ? places.roots.find((r) => r.rootKey === restored.rootKey && r.exists)
              : undefined)
              ?? places.roots.find((r) => r.rootKey === places.defaultRootKey && r.exists)
              ?? places.roots.find((r) => r.exists)
              ?? places.roots[0];
            if (matchedRoot?.path) {
              targetDir = restored?.subpath && !restored?.localDirPath
                ? joinLocalPath(matchedRoot.path, restored.subpath)
                : matchedRoot.path;
            } else if (places.homeDir) {
              targetDir = places.homeDir;
            }
            if (targetDir) setLocalDirPath(targetDir);
          }
        }
        if (!targetDir) {
          if (seq === requestSeq.current) setLoading(false);
          return;
        }
        const res = await invoke<WorkspaceFilesListing>("agent_workspace_rpc", {
          method: "workspace_files_list",
          args: {
            scope: "local",
            rootPath: targetDir,
            showHidden: effectiveShowHidden,
            sortBy: effectiveSortBy,
            skipChildCount: true,
          },
        });
        if (seq !== requestSeq.current) return;
        setListing(res);
        if (res.rootPath && !isSamePath(res.rootPath, localDirPath)) {
          setLocalDirPath(res.rootPath);
        }
        if (res.homeDir) setHomeDir(res.homeDir);
        setError("");

        if (opts?.refreshExpanded !== false && expandedPathsRef.current.length > 0 && res.rootPath) {
          const dirsToRefresh = expandedPathsRef.current.slice(0, 24);
          void Promise.all(
            dirsToRefresh.map((rel) => loadSubdirChildren(res.rootPath, rel, {
              overrideShowHidden: effectiveShowHidden,
              overrideSortBy: effectiveSortBy,
            })),
          );
        }
        return;
      }

      // Scoped fallback (remote web console)
      if (scope === "agent" && !agentId) return;
      if (scope === "matter" && !taskId) return;
      const effectiveRootKey = opts && "overrideRootKey" in opts ? opts.overrideRootKey : rootKey;
      const effectiveSubpath = opts && "overrideSubpath" in opts ? (opts.overrideSubpath ?? "") : subpath;
      const res = await invoke<WorkspaceFilesListing>("agent_workspace_rpc", {
        method: "workspace_files_list",
        args: {
          scope,
          ...(agentId ? { agentId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(effectiveRootKey ? { rootKey: effectiveRootKey } : {}),
          ...(effectiveSubpath ? { subpath: effectiveSubpath } : {}),
          showHidden: effectiveShowHidden,
          sortBy: effectiveSortBy,
        },
      });
      if (seq !== requestSeq.current) return;
      setListing(res);
      setWorkspaceRoots(res.roots);
      setError("");
    } catch (failure) {
      if (seq !== requestSeq.current) return;
      if (!isDesktopLocal && subpath) {
        setSubpath("");
        setError("");
        void loadFiles({
          overrideRootKey: rootKey,
          overrideSubpath: "",
          overrideShowHidden: effectiveShowHidden,
          silent: opts?.silent,
        });
        return;
      }
      if (!opts?.silent) {
        setError(errorText(failure, globalTr("读取目录失败。", "Failed to load folder.")));
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [
    isDesktopLocal,
    localDirPath,
    loadPlaces,
    loadSubdirChildren,
    restored?.localDirPath,
    restored?.rootKey,
    restored?.subpath,
    scope,
    agentId,
    taskId,
    rootKey,
    subpath,
    showHidden,
    sortBy,
  ]);

  const fileFilterRef = useRef(fileFilter);
  fileFilterRef.current = fileFilter;
  const lastLoadFilesRef = useRef(loadFiles);
  const lastRefreshTokenRef = useRef(refreshToken);

  useEffect(() => {
    if (!open) {
      closeRootMenu();
      setContextMenu(null);
      return;
    }
    const tokenOnlyChange = lastLoadFilesRef.current === loadFiles && lastRefreshTokenRef.current !== refreshToken;
    lastLoadFilesRef.current = loadFiles;
    lastRefreshTokenRef.current = refreshToken;
    if (!tokenOnlyChange && skipNextAutoLoadDirRef.current && isSamePath(skipNextAutoLoadDirRef.current, localDirPath)) {
      skipNextAutoLoadDirRef.current = null;
      return;
    }
    const silent = fileFilterRef.current !== "local";
    if (!tokenOnlyChange) {
      void loadFiles({ silent });
      return;
    }
    const timer = window.setTimeout(() => {
      void loadFiles({ silent: fileFilterRef.current !== "local" });
      if (isDesktopLocal) {
        void loadPlaces();
        setEditorReloadNonce((n) => n + 1);
      }
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open, loadFiles, loadPlaces, refreshToken, isDesktopLocal]);

  // Debounced recursive search inside the current directory
  useEffect(() => {
    if (!searchOpen) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await invoke<WorkspaceFileSearchResult>("agent_workspace_rpc", {
            method: "workspace_files_search",
            args: isDesktopLocal && effectiveLocalDir
              ? { scope: "local", rootPath: effectiveLocalDir, query: q, limit: 40 }
              : {
                  scope,
                  ...(agentId ? { agentId } : {}),
                  ...(taskId ? { taskId } : {}),
                  ...(listing?.rootKey ?? rootKey ? { rootKey: listing?.rootKey ?? rootKey } : {}),
                  query: q,
                  limit: 40,
                },
          });
          if (!cancelled) {
            setSearchResults(res.entries);
            setSearching(false);
          }
        } catch {
          if (!cancelled) {
            setSearchResults([]);
            setSearching(false);
          }
        }
      })();
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchOpen, searchQuery, isDesktopLocal, effectiveLocalDir, scope, agentId, taskId, listing?.rootKey, rootKey]);

  const recordRecentFolder = useCallback((nextPath: string) => {
    setRecentFolders((prev) => {
      const updated = updateRecentFolders(prev, nextPath, 8);
      writeStoredRecentFolders(updated);
      return updated;
    });
  }, []);

  const navigateLocalDir = useCallback(async (rawNextPath: string, opts?: { rememberRecent?: boolean }) => {
    const trimmed = rawNextPath.trim();
    if (!trimmed) return;
    closeRootMenu();
    setContextMenu(null);
    setEditingPath(false);
    setInlineCreate(null);
    setInlineRename(null);
    setPendingTrash(null);
    setError("");
    if (isDesktopLocal) {
      const seq = ++requestSeq.current;
      try {
        const res = await invoke<WorkspaceFilesListing>("agent_workspace_rpc", {
          method: "workspace_files_list",
          args: {
            scope: "local",
            rootPath: trimmed,
            showHidden,
            sortBy,
            skipChildCount: true,
          },
        });
        if (seq !== requestSeq.current) return;
        skipNextAutoLoadDirRef.current = res.rootPath;
        activeLocalDirRef.current = res.rootPath;
        setLocalDirPath(res.rootPath);
        setListing(res);
        setExpandedPaths([]);
        setChildrenByRelPath({});
        setLoadingDirs({});
        setFocusedRelPath(null);
        setSearchQuery("");
        setSearchResults(null);
        if (res.homeDir) setHomeDir(res.homeDir);
        if (opts?.rememberRecent !== false && res.rootPath) {
          recordRecentFolder(res.rootPath);
        }
      } catch (failure) {
        if (seq !== requestSeq.current) return;
        setError(errorText(failure, globalTr("无法打开该目录。", "Unable to open folder.")));
      }
    }
  }, [isDesktopLocal, showHidden, sortBy, recordRecentFolder]);

  const handlePickAnyFolder = useCallback(async () => {
    closeRootMenu();
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择要浏览的本地目录", "Choose a Local Folder to Open"),
      });
      if (picked && picked.trim()) {
        await navigateLocalDir(picked, { rememberRecent: true });
      }
    } catch (failure) {
      setError(errorText(failure, globalTr("无法打开目录选择对话框。", "Unable to open folder picker.")));
    }
  }, [tr, navigateLocalDir]);

  const effectiveRootKey = listing?.rootKey ?? rootKey;
  const tabScrollScopeKey = buildFilesTabScrollScopeKey(targetIdentity, tabId);
  const paneVisible = open && active;

  const localListScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: fileFilter === "local" && (isSplitView || !inlineFileOpen)
      ? `${tabScrollScopeKey}::list:local:${isDesktopLocal ? effectiveLocalDir : `${effectiveRootKey ?? ""}:${subpath}`}`
      : null,
    ready: Boolean(listing?.exists && listing.entries.length > 0),
    visible: paneVisible,
  });
  const sharedListScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: fileFilter !== "local" && (isSplitView || !inlineSharedOpen)
      ? `${tabScrollScopeKey}::list:shared:${fileFilter}`
      : null,
    ready: filteredSharedEntries.length > 0,
    visible: paneVisible,
  });

  const entryToTarget = useCallback((entry: WorkspaceFileEntry): WorkspaceFileTarget => {
    if (isDesktopLocal && effectiveLocalDir) {
      return {
        scope: "local",
        rootKey: "local",
        rootPath: effectiveLocalDir,
        relativePath: entry.relativePath,
        name: entry.name,
        mimeType: entry.mimeType,
        size: entry.size,
        updatedAt: entry.updatedAt,
      };
    }
    return {
      scope,
      ...(agentId ? { agentId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(effectiveRootKey ? { rootKey: effectiveRootKey } : {}),
      relativePath: entry.relativePath,
      name: entry.name,
      mimeType: entry.mimeType,
      size: entry.size,
      updatedAt: entry.updatedAt,
    };
  }, [isDesktopLocal, effectiveLocalDir, scope, agentId, taskId, effectiveRootKey]);

  const fileDraftKey = useCallback((target: WorkspaceFileTarget): string => (
    target.scope === "local" && target.rootPath
      ? joinLocalPath(target.rootPath, target.relativePath)
      : `${target.scope}:${target.rootKey ?? ""}:${target.relativePath}`
  ), []);

  // Auto-select first file when entering split view with nothing selected
  useEffect(() => {
    if (!isSplitView || !active || fileFilter !== "local" || !listing) return;
    if (selectedFileTarget) return;
    const files = listing.entries.filter((e) => e.kind === "file");
    if (files.length > 0) {
      setSelectedFileTarget(entryToTarget(files[0]!));
    }
  }, [isSplitView, active, fileFilter, listing, selectedFileTarget, entryToTarget]);

  useEffect(() => {
    if (!isSplitView || !active || fileFilter === "local" || inlineDocCreate) return;
    if (fallbackArtifact && selectedSharedKey === `art:${fallbackArtifact.id}`) {
      return;
    }
    if (filteredSharedEntries.length === 0) {
      setSelectedSharedKey(null);
      return;
    }
    if (!selectedSharedKey || !filteredSharedEntries.some((e) => e.key === selectedSharedKey)) {
      setSelectedSharedKey(filteredSharedEntries[0]!.key);
    }
  }, [isSplitView, active, fileFilter, inlineDocCreate, filteredSharedEntries, selectedSharedKey, fallbackArtifact]);

  const activeSharedEntry = useMemo<SharedFileEntry | null>(() => {
    if (selectedSharedKey) {
      const exact = sharedEntries.find((e) => e.key === selectedSharedKey);
      if (exact) return exact;
      if (fallbackArtifact && selectedSharedKey === `art:${fallbackArtifact.id}`) {
        const previewKind = detectArtifactPreviewKind(fallbackArtifact);
        return {
          key: selectedSharedKey,
          kind: "artifact",
          origin: "agent",
          previewKind,
          timestamp: 0,
          item: {
            artifact: { ...fallbackArtifact, createdAt: 0 },
            origin: "agent",
          },
        };
      }
    }
    return isSplitView ? (filteredSharedEntries[0] ?? null) : null;
  }, [sharedEntries, filteredSharedEntries, selectedSharedKey, fallbackArtifact, isSplitView]);

  const revealInFinder = useCallback(async (relativePath?: string) => {
    try {
      if (isDesktopLocal && effectiveLocalDir) {
        await invoke("agent_workspace_reveal", {
          scope: "local",
          agentId: null,
          taskId: null,
          orgId: null,
          projectId: null,
          rootKey: "local",
          rootPath: effectiveLocalDir,
          relativePath: relativePath ?? null,
        });
        return;
      }
      await invoke("agent_workspace_reveal", {
        scope,
        agentId: agentId ?? null,
        taskId: taskId ?? null,
        orgId: null,
        projectId: null,
        rootKey: effectiveRootKey ?? null,
        rootPath: null,
        relativePath: relativePath ?? null,
      });
    } catch (failure) {
      setError(errorText(
        failure,
        globalTr(
          "无法在{fm}中打开该路径。",
          isMac ? "Unable to reveal this path in {fm}." : "Unable to open this path in {fm}.",
          { fm: fileManagerName() },
        ),
      ));
    }
  }, [isDesktopLocal, effectiveLocalDir, scope, agentId, taskId, effectiveRootKey, isMac]);

  const openInSystemApp = useCallback(async (relativePath: string, appPath?: string) => {
    try {
      await invoke("agent_workspace_open_file", {
        scope: isDesktopLocal && effectiveLocalDir ? "local" : scope,
        agentId: isDesktopLocal ? null : (agentId ?? null),
        taskId: isDesktopLocal ? null : (taskId ?? null),
        orgId: null,
        projectId: null,
        rootKey: isDesktopLocal ? "local" : (effectiveRootKey ?? null),
        rootPath: isDesktopLocal ? (effectiveLocalDir || null) : null,
        relativePath,
        ...(appPath ? { appPath } : {}),
      });
    } catch (failure) {
      setError(errorText(failure, globalTr("无法使用系统应用打开该文件。", "Unable to open with system app.")));
    }
  }, [isDesktopLocal, effectiveLocalDir, scope, agentId, taskId, effectiveRootKey]);

  const contextMenuFileEntry = contextMenu?.entry && contextMenu.entry.kind !== "dir"
    ? contextMenu.entry
    : null;
  const contextMenuCanOpenExternally = Boolean(
    contextMenuFileEntry && canOpenArtifactExternally(contextMenuFileEntry.name),
  );
  const contextMenuWorkspaceHint = useMemo(() => (
    contextMenuFileEntry
      ? {
          scope: isDesktopLocal && effectiveLocalDir ? "local" : scope,
          agentId: isDesktopLocal ? null : (agentId ?? null),
          taskId: isDesktopLocal ? null : (taskId ?? null),
          orgId: null,
          projectId: null,
          rootKey: isDesktopLocal ? "local" : (effectiveRootKey ?? null),
          rootPath: isDesktopLocal ? (effectiveLocalDir || null) : null,
          relativePath: contextMenuFileEntry.relativePath,
        }
      : null
  ), [contextMenuFileEntry, isDesktopLocal, effectiveLocalDir, scope, agentId, taskId, effectiveRootKey]);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const contextOpenApps = useFileOpenApps({
    fileName: contextMenuFileEntry?.name ?? "",
    mimeType: contextMenuFileEntry?.mimeType ?? null,
    workspaceHint: contextMenuWorkspaceHint,
    enabled: Boolean(isTauri() && contextMenuCanOpenExternally),
  });

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const clampedX = Math.max(8, Math.min(contextMenu.x, maxLeft));
    const clampedY = Math.max(8, Math.min(contextMenu.y, maxTop));
    if (clampedX !== contextMenu.x || clampedY !== contextMenu.y) {
      setContextMenu((curr) => (curr ? { ...curr, x: clampedX, y: clampedY } : null));
    }
  }, [contextMenu, contextOpenApps.apps.length]);

  const saveArtifactQuick = useCallback(async (art: Artifact) => {
    setSavingArtifactId(art.id);
    try {
      await invoke("agent_artifact_save", { id: art.id });
    } catch (failure) {
      setError(errorText(failure, globalTr("保存产物失败。", "Failed to save artifact.")));
    } finally {
      setSavingArtifactId((curr) => (curr === art.id ? null : curr));
    }
  }, []);

  const toggleExpandDir = useCallback((relPath: string) => {
    setFocusedRelPath(relPath);
    if (!isDesktopLocal) {
      setSubpath(relPath);
      setInlineFileOpen(false);
      return;
    }
    const alreadyExpanded = expandedPathsRef.current.includes(relPath);
    if (alreadyExpanded) {
      setExpandedPaths((prev) => prev.filter((p) => p !== relPath));
      return;
    }
    setExpandedPaths((prev) => (prev.includes(relPath) ? prev : [...prev, relPath]));
    if (effectiveLocalDir) {
      void loadSubdirChildren(effectiveLocalDir, relPath);
    }
  }, [isDesktopLocal, effectiveLocalDir, loadSubdirChildren]);

  const openWorkspaceEntry = useCallback((entry: WorkspaceFileEntry) => {
    setFocusedRelPath(entry.relativePath);
    if (entry.kind === "dir") {
      toggleExpandDir(entry.relativePath);
      return;
    }
    const target = entryToTarget(entry);
    setSelectedFileTarget(target);
    if (!isSplitView) {
      setInlineFileOpen(true);
    }
  }, [toggleExpandDir, entryToTarget, isSplitView]);

  const handleDirDoubleClick = useCallback((entry: WorkspaceFileEntry) => {
    if (entry.kind !== "dir") return;
    if (isDesktopLocal && effectiveLocalDir) {
      void navigateLocalDir(joinLocalPath(effectiveLocalDir, entry.relativePath), { rememberRecent: false });
    } else {
      setSubpath(entry.relativePath);
    }
  }, [isDesktopLocal, effectiveLocalDir, navigateLocalDir]);

  // Inline create (New File / New Folder)
  const beginInlineCreate = useCallback((kind: "file" | "dir", explicitParent?: string) => {
    if (!isDesktopLocal || !effectiveLocalDir) return;
    setContextMenu(null);
    let targetParent = explicitParent ?? "";
    if (explicitParent === undefined && focusedRelPath) {
      const rootHit = listing?.entries.find((e) => e.relativePath === focusedRelPath);
      const cachedHit = !rootHit
        ? Object.values(childrenByRelPath).flat().find((e) => e.relativePath === focusedRelPath)
        : rootHit;
      if (cachedHit) {
        targetParent = cachedHit.kind === "dir" ? cachedHit.relativePath : parentRelOf(cachedHit.relativePath);
      }
    }
    if (targetParent && !expandedPathsRef.current.includes(targetParent)) {
      setExpandedPaths((prev) => [...prev, targetParent]);
      void loadSubdirChildren(effectiveLocalDir, targetParent);
    }
    setInlineRename(null);
    setInlineCreate({ parentRelPath: targetParent, kind, value: "" });
    requestAnimationFrame(() => {
      inlineCreateInputRef.current?.focus();
    });
  }, [isDesktopLocal, effectiveLocalDir, focusedRelPath, listing?.entries, childrenByRelPath, loadSubdirChildren]);

  const submitInlineCreate = useCallback(async () => {
    if (!inlineCreate || !effectiveLocalDir || inlineSubmittingRef.current) return;
    const rawName = inlineCreate.value.trim();
    if (!rawName) {
      setInlineCreate(null);
      return;
    }
    inlineSubmittingRef.current = true;
    const createParent = inlineCreate.parentRelPath;
    const createKind = inlineCreate.kind;
    setInlineCreate(null);
    try {
      const res = await invoke<WorkspaceFsCreateResult>("agent_workspace_rpc", {
        method: "workspace_fs_create",
        args: {
          scope: "local",
          rootPath: effectiveLocalDir,
          parentSubpath: createParent,
          name: rawName,
          kind: createKind,
        },
      });
      setError("");
      // Refresh both direct parent and any already-expanded intermediate folders for nested creations like src/utils/a.ts
      const createdParent = parentRelOf(res.entry.relativePath);
      const dirsToRefresh = new Set<string>();
      if (createParent) dirsToRefresh.add(createParent);
      if (createdParent && expandedPathsRef.current.includes(createdParent)) {
        dirsToRefresh.add(createdParent);
      }
      if (!createParent) {
        await loadFiles({ silent: false, refreshExpanded: false });
      }
      if (dirsToRefresh.size > 0) {
        await Promise.all(Array.from(dirsToRefresh).map((rel) => loadSubdirChildren(effectiveLocalDir, rel)));
      }
      if (res.entry.kind === "file") {
        const target = entryToTarget(res.entry);
        setSelectedFileTarget(target);
        setFocusedRelPath(res.entry.relativePath);
        if (!isSplitView) setInlineFileOpen(true);
      } else {
        setFocusedRelPath(res.entry.relativePath);
      }
    } catch (failure) {
      setError(errorText(failure, globalTr("创建失败。", "Failed to create item.")));
    } finally {
      inlineSubmittingRef.current = false;
    }
  }, [inlineCreate, effectiveLocalDir, loadSubdirChildren, loadFiles, entryToTarget, isSplitView]);

  // Inline rename
  const beginInlineRename = useCallback((entry: WorkspaceFileEntry) => {
    if (!isDesktopLocal || !effectiveLocalDir) return;
    setContextMenu(null);
    setInlineCreate(null);
    setInlineRename({ relativePath: entry.relativePath, kind: entry.kind, value: entry.name });
    requestAnimationFrame(() => {
      const input = inlineRenameInputRef.current;
      if (!input) return;
      input.focus();
      if (entry.kind === "file") {
        const dotIdx = entry.name.lastIndexOf(".");
        if (dotIdx > 0) {
          input.setSelectionRange(0, dotIdx);
          return;
        }
      }
      input.select();
    });
  }, [isDesktopLocal, effectiveLocalDir]);

  const submitInlineRename = useCallback(async () => {
    if (!inlineRename || !effectiveLocalDir || inlineSubmittingRef.current) return;
    const nextName = inlineRename.value.trim();
    if (!nextName) {
      setInlineRename(null);
      return;
    }
    inlineSubmittingRef.current = true;
    const targetRel = inlineRename.relativePath;
    setInlineRename(null);
    try {
      const res = await invoke<WorkspaceFsRenameResult>("agent_workspace_rpc", {
        method: "workspace_fs_rename",
        args: {
          scope: "local",
          rootPath: effectiveLocalDir,
          relativePath: targetRel,
          newName: nextName,
        },
      });
      setError("");

      // Unconditionally remap all exact and descendant keys in draftsByKey (selected or unselected!)
      const oldRel = res.oldRelativePath;
      const newRel = res.newRelativePath;
      const oldAbs = joinLocalPath(effectiveLocalDir, oldRel);
      const newAbs = joinLocalPath(effectiveLocalDir, newRel);
      setDraftsByKey((prev) => {
        let changed = false;
        const next: Record<string, WorkspaceFileDraft> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (isSamePath(k, oldAbs)) {
            next[newAbs] = v;
            changed = true;
          } else if (isSameOrDescendantPath(k, oldAbs)) {
            const suffix = k.slice(oldAbs.length);
            next[`${newAbs}${suffix}`] = v;
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });

      // Update selected file target if it or an ancestor directory was renamed
      if (selectedFileTarget?.scope === "local" && isSamePath(selectedFileTarget.rootPath, effectiveLocalDir)) {
        if (selectedFileTarget.relativePath === oldRel) {
          setSelectedFileTarget({
            ...selectedFileTarget,
            relativePath: newRel,
            name: res.entry.name,
            mimeType: res.entry.mimeType,
            updatedAt: res.entry.updatedAt,
          });
        } else if (selectedFileTarget.relativePath.startsWith(`${oldRel}/`)) {
          const suffix = selectedFileTarget.relativePath.slice(oldRel.length);
          setSelectedFileTarget({
            ...selectedFileTarget,
            relativePath: `${newRel}${suffix}`,
          });
        }
      }

      // Remap expandedPaths AND childrenByRelPath cache keys + descendant entry.relativePath
      const remapRel = (p: string) => (
        p === oldRel ? newRel : p.startsWith(`${oldRel}/`) ? `${newRel}${p.slice(oldRel.length)}` : p
      );
      const remappedExpanded = expandedPathsRef.current.map(remapRel);
      if (expandedPathsRef.current.some((p) => p === oldRel || p.startsWith(`${oldRel}/`))) {
        setExpandedPaths(remappedExpanded);
        setChildrenByRelPath((prev) => {
          const next: Record<string, WorkspaceFileEntry[]> = {};
          for (const [dirKey, entries] of Object.entries(prev)) {
            const nextKey = remapRel(dirKey);
            next[nextKey] = entries.map((e) => ({
              ...e,
              relativePath: remapRel(e.relativePath),
            }));
          }
          return next;
        });
      }

      const parent = parentRelOf(oldRel);
      if (parent) {
        await loadSubdirChildren(effectiveLocalDir, parent);
      } else {
        await loadFiles({ silent: false, refreshExpanded: false });
      }
      // Also reload the renamed folder itself if expanded
      if (res.entry.kind === "dir" && remappedExpanded.includes(newRel)) {
        await loadSubdirChildren(effectiveLocalDir, newRel);
      }
    } catch (failure) {
      setError(errorText(failure, globalTr("重命名失败。", "Failed to rename item.")));
    } finally {
      inlineSubmittingRef.current = false;
    }
  }, [inlineRename, effectiveLocalDir, selectedFileTarget, loadSubdirChildren, loadFiles]);

  // Move to Trash / Recycle Bin
  const confirmTrashEntry = useCallback(async () => {
    if (!pendingTrash || !effectiveLocalDir || trashing) return;
    setTrashing(true);
    setError("");
    try {
      await invoke("agent_workspace_trash", {
        scope: "local",
        agentId: null,
        taskId: null,
        orgId: null,
        projectId: null,
        rootKey: "local",
        rootPath: effectiveLocalDir,
        relativePath: pendingTrash.relativePath,
      });
      const deletedRel = pendingTrash.relativePath;
      setPendingTrash(null);
      if (
        selectedFileTarget?.scope === "local"
        && isSamePath(selectedFileTarget.rootPath, effectiveLocalDir)
        && (selectedFileTarget.relativePath === deletedRel || selectedFileTarget.relativePath.startsWith(`${deletedRel}/`))
      ) {
        setSelectedFileTarget(null);
        setInlineFileOpen(false);
      }
      const deletedAbs = joinLocalPath(effectiveLocalDir, deletedRel);
      setDraftsByKey((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          if (isSameOrDescendantPath(key, deletedAbs)) delete next[key];
        }
        return next;
      });
      setExpandedPaths((prev) => prev.filter((p) => p !== deletedRel && !p.startsWith(`${deletedRel}/`)));
      const parent = parentRelOf(deletedRel);
      if (parent) {
        await loadSubdirChildren(effectiveLocalDir, parent);
      } else {
        await loadFiles({ silent: false });
      }
    } catch (failure) {
      setError(errorText(failure, globalTr("移到废纸篓失败。", "Failed to move item to Trash.")));
    } finally {
      setTrashing(false);
    }
  }, [pendingTrash, effectiveLocalDir, trashing, selectedFileTarget, loadSubdirChildren, loadFiles]);

  const copyEntryFullPath = useCallback(async (relativePath?: string) => {
    setContextMenu(null);
    const full = effectiveLocalDir
      ? (relativePath ? joinLocalPath(effectiveLocalDir, relativePath) : effectiveLocalDir)
      : (listing?.rootPath ? (relativePath ? joinLocalPath(listing.rootPath, relativePath) : listing.rootPath) : "");
    if (!full) return;
    try {
      await navigator.clipboard.writeText(full);
    } catch {
      /* ignore */
    }
  }, [effectiveLocalDir, listing?.rootPath]);

  // Drag resize inner split divider between Explorer tree and Editor pane
  const splitDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    currentWidth: number;
  } | null>(null);

  const handleSplitPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || splitDragRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    splitDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: clampedExplorerWidth,
      currentWidth: clampedExplorerWidth,
    };
    setDraggingSplit(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [clampedExplorerWidth]);

  const handleSplitPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const next = clampExplorerTreeWidth(drag.startWidth + (e.clientX - drag.startX), containerWidth);
    if (next !== drag.currentWidth) {
      drag.currentWidth = next;
      setExplorerWidth(next);
    }
  }, [containerWidth]);

  const finishSplitDrag = useCallback((e?: ReactPointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || (e && drag.pointerId !== e.pointerId)) return;
    splitDragRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    setDraggingSplit(false);
    try {
      localStorage.setItem(EXPLORER_WIDTH_STORAGE_KEY, String(drag.currentWidth));
    } catch {
      /* ignore */
    }
    if (e?.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  useEffect(() => () => {
    if (splitDragRef.current) {
      splitDragRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, []);

  const selectFileFilter = useCallback((next: FileFilterTab) => {
    setUserPickedFileFilter(true);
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
    setUserPickedFileFilter(true);
    setFileFilter((curr) => resolveFilterForDocCreate(curr));
    setInlineDocCreate(true);
    if (!isSplitView) {
      setInlineSharedOpen(true);
    }
  }, [isSplitView]);

  const handleSharedEntryClick = useCallback((entry: SharedFileEntry) => {
    setUserPickedFileFilter(true);
    setInlineDocCreate(false);
    setFallbackArtifact(null);
    setSelectedSharedKey(entry.key);
    if (entry.kind === "doc") {
      onSelectDoc(entry.doc.id);
      onSelectArtifact?.(null);
    } else {
      onSelectArtifact?.(entry.item.artifact);
    }
    if (!isSplitView) {
      setInlineSharedOpen(true);
    }
  }, [isSplitView, onSelectDoc, onSelectArtifact]);

  // Build flattened tree nodes from root entries + expanded child folders
  const expandedSet = useMemo(() => new Set(expandedPaths), [expandedPaths]);

  const flattenedTree = useMemo<FlattenedTreeNode[]>(() => {
    if (!listing?.entries) return [];
    const out: FlattenedTreeNode[] = [];
    const walk = (entries: readonly WorkspaceFileEntry[], depth: number) => {
      for (const entry of entries) {
        out.push({ entry, depth });
        if (isDesktopLocal && entry.kind === "dir" && expandedSet.has(entry.relativePath)) {
          const kids = childrenByRelPath[entry.relativePath];
          if (kids && kids.length > 0) {
            walk(kids, depth + 1);
          }
        }
      }
    };
    walk(listing.entries, 0);
    return out;
  }, [listing?.entries, isDesktopLocal, expandedSet, childrenByRelPath]);

  const pathBreadcrumbs = useMemo(() => {
    if (isDesktopLocal && effectiveLocalDir) {
      return buildPathBreadcrumbs(effectiveLocalDir, homeDir);
    }
    if (!subpath) return [];
    const parts = subpath.split("/").filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: parts.slice(0, idx + 1).join("/"),
    }));
  }, [isDesktopLocal, effectiveLocalDir, homeDir, subpath]);

  const matchedWorkspaceShortcut = useMemo(() => {
    if (!effectiveLocalDir) return null;
    return workspaceRoots.find((r) => isSamePath(r.path, effectiveLocalDir)) ?? null;
  }, [workspaceRoots, effectiveLocalDir]);

  const dedupedRecentFolders = useMemo(() => (
    recentFolders.filter((p) => (
      !workspaceRoots.some((r) => isSamePath(r.path, p))
      && !quickPlaces.some((pl) => isSamePath(pl.path, p))
    ))
  ), [recentFolders, workspaceRoots, quickPlaces]);

  const activeRootEntryCount = useMemo(() => {
    if (!listing) return 0;
    const matched = workspaceRoots.find((r) => r.rootKey === listing.rootKey || isSamePath(r.path, listing.rootPath));
    return matched?.entryCount ?? listing.entries.length;
  }, [listing, workspaceRoots]);

  const parentSubpath = useMemo(() => {
    if (!subpath) return "";
    const parts = subpath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }, [subpath]);

  const canGoUp = isDesktopLocal
    ? Boolean(listing?.parentPath)
    : Boolean(subpath);

  const hasLocalDirectory = Boolean(isDesktopLocal || listing?.exists || listing?.rootPath || scope === "matter");

  const openContextMenu = useCallback((e: ReactMouseEvent, entry: WorkspaceFileEntry | null) => {
    if (!isDesktopLocal || !effectiveLocalDir) return;
    e.preventDefault();
    e.stopPropagation();
    const menuW = 200;
    const menuH = entry?.kind === "dir" ? 260 : 210;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8));
    setContextMenu({ x, y, entry });
  }, [isDesktopLocal, effectiveLocalDir]);

  const cycleSortMode = useCallback(() => {
    const order: WorkspaceFileSortBy[] = ["name", "updated", "size"];
    const next = order[(order.indexOf(sortBy) + 1) % order.length]!;
    setSortBy(next);
  }, [sortBy]);

  const sortLabel = sortBy === "name"
    ? tr("按名称", "Name")
    : sortBy === "size"
      ? tr("按大小", "Size")
      : tr("按时间", "Modified");

  const renderFileFilterBar = () => (
    <div className="pp-ws-file-bar">
      <div className="pp-ws-file-filters" role="group" aria-label={tr("按来源筛选文件", "Filter files by source")}>
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "all" || undefined}
          onClick={() => selectFileFilter("all")}
        >
          {tr("全部", "All")}
        </button>
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "agent" || undefined}
          onClick={() => selectFileFilter("agent")}
        >
          {tr("伙伴交付", "Delivered")}
        </button>
        <button
          type="button"
          className="pp-ws-file-pill"
          data-active={fileFilter === "user" || undefined}
          onClick={() => selectFileFilter("user")}
        >
          {tr("我发送", "Sent by Me")}
        </button>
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
              <span>{tr("本地目录", "Local Folder")}</span>
            </button>
          </>
        )}
      </div>
      {showDocs && fileFilter !== "local" && (
        <Tooltip content={tr("新建文档", "New Document")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className="pp-ws-file-new-btn"
            aria-label={tr("新建文档", "New Document")}
            onClick={startInlineDocCreate}
          >
            <PlusGlyph />
          </button>
        )} />
      )}
      {isSplitView && (
        <Tooltip content={explorerCollapsed ? tr("展开目录栏", "Show explorer") : tr("收起目录栏", "Hide explorer")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className="kfe-tool-btn"
            data-active={!explorerCollapsed || undefined}
            aria-label={explorerCollapsed ? tr("展开目录栏", "Show explorer") : tr("收起目录栏", "Hide explorer")}
            onClick={() => setExplorerCollapsed((v) => !v)}
          >
            <ToggleExplorerGlyph />
          </button>
        )} />
      )}
    </div>
  );

  const renderInlineCreateRow = (depth: number) => {
    if (!inlineCreate) return null;
    const padLeft = 8 + depth * 14;
    return (
      <li className="kfe-tree-inline-form" style={{ paddingLeft: `${padLeft}px` }}>
        <span className="kfe-tree-icon" data-kind={inlineCreate.kind === "dir" ? "dir" : "code"} aria-hidden="true">
          {inlineCreate.kind === "dir" ? <FolderRowIcon /> : <FileTypeIcon kind="code" />}
        </span>
        <input
          ref={inlineCreateInputRef}
          type="text"
          className="kfe-tree-inline-input"
          placeholder={inlineCreate.kind === "dir" ? tr("新文件夹名称…", "New folder name…") : tr("新文件名，支持 子目录/文件…", "New file name…")}
          value={inlineCreate.value}
          onChange={(e) => setInlineCreate((curr) => (curr ? { ...curr, value: e.target.value } : null))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void submitInlineCreate();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setInlineCreate(null);
            }
          }}
          onBlur={() => {
            if (!inlineCreate.value.trim()) setInlineCreate(null);
            else void submitInlineCreate();
          }}
        />
      </li>
    );
  };

  const renderQuickSwitcherPopover = () => {
    if (!rootMenuPos || typeof document === "undefined") return null;
    const posStyle: CSSProperties = rootMenuPos.upward
      ? { left: `${rootMenuPos.left}px`, bottom: `${Math.max(12, window.innerHeight - rootMenuPos.top)}px` }
      : { left: `${rootMenuPos.left}px`, top: `${rootMenuPos.top}px` };
    return createPortal(
      <div
        className="kfe-switcher-menu"
        role="menu"
        style={posStyle}
        aria-label={tr("切换目录或工作区", "Switch folder or workspace")}
      >
        {isDesktopLocal && (
          <button
            type="button"
            role="menuitem"
            className="kfe-switcher-open-btn"
            onClick={() => { void handlePickAnyFolder(); }}
          >
            <FolderRowIcon open />
            <span>{tr("打开任意目录…", "Open Any Folder…")}</span>
          </button>
        )}

        {workspaceRoots.length > 0 && (
          <>
            <div className="kfe-switcher-section-label">
              {tr("关联工作区（快捷进入）", "Workspace Shortcuts")}
            </div>
            {workspaceRoots.map((root) => {
              const activeRoot = isDesktopLocal
                ? isSamePath(root.path, effectiveLocalDir)
                : root.rootKey === listing?.rootKey;
              const insideRoot = isDesktopLocal && !activeRoot && isSameOrDescendantPath(effectiveLocalDir, root.path);
              return (
                <button
                  key={root.rootKey}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeRoot}
                  className="pp-ws-root-menu-item"
                  data-active={activeRoot || undefined}
                  onClick={() => {
                    if (isDesktopLocal) {
                      void navigateLocalDir(root.path, { rememberRecent: false });
                    } else {
                      setRootKey(root.rootKey);
                      setSubpath("");
                      setSelectedFileTarget(null);
                      closeRootMenu();
                    }
                  }}
                >
                  <span className="pp-ws-root-menu-copy">
                    <span className="pp-ws-root-menu-name">{root.label}</span>
                    <span className="pp-ws-root-menu-path pp-mono">{shortenWorkspacePath(root.path, homeDir)}</span>
                  </span>
                  <span className="pp-ws-root-menu-trail">
                    {root.entryCount > 0 && <span className="pp-ws-root-menu-num">{root.entryCount}</span>}
                    {activeRoot && <span className="pp-ws-root-menu-check" aria-hidden="true">✓</span>}
                    {insideRoot && <span className="pp-ws-root-menu-num" aria-hidden="true">•</span>}
                  </span>
                </button>
              );
            })}
          </>
        )}

        {isDesktopLocal && quickPlaces.length > 0 && (
          <>
            <div className="kfe-switcher-divider" />
            <div className="kfe-switcher-section-label">{tr("常用位置", "Quick Places")}</div>
            <div className="kfe-switcher-places-grid">
              {quickPlaces.map((place) => {
                const activePlace = isSamePath(place.path, effectiveLocalDir);
                return (
                  <button
                    key={place.id}
                    type="button"
                    role="menuitem"
                    className="kfe-switcher-place-btn"
                    data-active={activePlace || undefined}
                    title={place.path}
                    onClick={() => { void navigateLocalDir(place.path, { rememberRecent: false }); }}
                  >
                    <PlaceKindIcon kind={place.kind} />
                    <span>{place.label}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}

        {isDesktopLocal && dedupedRecentFolders.length > 0 && (
          <>
            <div className="kfe-switcher-divider" />
            <div className="kfe-switcher-section-label">{tr("最近打开", "Recent Folders")}</div>
            {dedupedRecentFolders.slice(0, 6).map((dirPath) => {
              const activeRecent = isSamePath(dirPath, effectiveLocalDir);
              return (
                <button
                  key={dirPath}
                  type="button"
                  role="menuitem"
                  className="pp-ws-root-menu-item"
                  data-active={activeRecent || undefined}
                  onClick={() => { void navigateLocalDir(dirPath, { rememberRecent: true }); }}
                >
                  <span className="pp-ws-root-menu-copy">
                    <span className="pp-ws-root-menu-name">{folderBaseName(dirPath)}</span>
                    <span className="pp-ws-root-menu-path pp-mono">{shortenWorkspacePath(dirPath, homeDir)}</span>
                  </span>
                  {activeRecent && (
                    <span className="pp-ws-root-menu-trail">
                      <span className="pp-ws-root-menu-check" aria-hidden="true">✓</span>
                    </span>
                  )}
                </button>
              );
            })}
          </>
        )}
      </div>,
      document.body,
    );
  };

  const renderLocalFilesListContent = () => {
    const activeFolderLabel = isDesktopLocal
      ? (effectiveLocalDir ? folderBaseName(effectiveLocalDir) : tr("本地目录", "Local Folder"))
      : (listing?.rootLabel || tr("本地目录", "Local Folder"));
    const showingSearch = Boolean(searchOpen && searchQuery.trim());
    const compactExplorerCol = isSplitView && clampedExplorerWidth < 310;
    const visibleBreadcrumbs = pathBreadcrumbs.length > (compactExplorerCol ? 3 : 4)
      ? [
          pathBreadcrumbs[0]!,
          { name: "…", path: "__ellipsis__" },
          ...pathBreadcrumbs.slice(compactExplorerCol ? -1 : -2),
        ]
      : pathBreadcrumbs;

    return (
      <>
        {!isSplitView && renderFileFilterBar()}

        {/* VS Code Explorer Header: Quick-Jump Workspace Switcher + Action Icons */}
        <div className="kfe-explorer-head">
          <div className="kfe-workspace-trigger-wrap" ref={rootMenuRef}>
            <button
              ref={rootTriggerRef}
              type="button"
              className="kfe-workspace-trigger"
              aria-haspopup="menu"
              aria-expanded={rootMenuOpen}
              title={effectiveLocalDir || listing?.rootPath || tr("切换目录", "Switch folder")}
              onClick={() => toggleRootMenuFrom(rootTriggerRef.current, false)}
            >
              <span className="kfe-workspace-trigger-label">{activeFolderLabel}</span>
              {matchedWorkspaceShortcut && !compactExplorerCol && (
                <span className="kfe-workspace-trigger-badge">{tr("工作区", "Workspace")}</span>
              )}
              <ChevronUpDownGlyph />
            </button>
          </div>

          <div className="kfe-explorer-tools">
            {isDesktopLocal && effectiveLocalDir && (
              <>
                <Tooltip content={tr("新建文件", "New File")} placement="down" renderAnchor={(props) => (
                  <button {...props} type="button" className="kfe-tool-btn" aria-label={tr("新建文件", "New File")} onClick={() => beginInlineCreate("file")}>
                    <NewFileGlyph />
                  </button>
                )} />
                <Tooltip content={tr("新建文件夹", "New Folder")} placement="down" renderAnchor={(props) => (
                  <button {...props} type="button" className="kfe-tool-btn" aria-label={tr("新建文件夹", "New Folder")} onClick={() => beginInlineCreate("dir")}>
                    <NewFolderGlyph />
                  </button>
                )} />
              </>
            )}
            <Tooltip content={tr("搜索当前目录文件", "Search files in folder")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kfe-tool-btn"
                data-active={searchOpen || undefined}
                aria-label={tr("搜索文件", "Search files")}
                onClick={() => {
                  setSearchOpen((prev) => {
                    const next = !prev;
                    if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                    else setSearchQuery("");
                    return next;
                  });
                }}
              >
                <SearchMiniGlyph />
              </button>
            )} />
            {isDesktopLocal && expandedPaths.length > 0 && (
              <Tooltip content={tr("折叠全部目录", "Collapse all folders")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="kfe-tool-btn"
                  aria-label={tr("折叠全部目录", "Collapse all folders")}
                  onClick={() => setExpandedPaths([])}
                >
                  <CollapseAllGlyph />
                </button>
              )} />
            )}
            <Tooltip content={tr("排序：{label}（点击切换）", "Sort: {label} (click to cycle)", { label: sortLabel })} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kfe-tool-btn"
                aria-label={tr("切换排序方式", "Change sort order")}
                onClick={cycleSortMode}
              >
                <SortGlyph />
              </button>
            )} />
          </div>
        </div>

        {/* Free-Navigation Path Bar (Go Up + Clickable Ancestor Breadcrumbs + Editable Address Input) */}
        <div className="kfe-path-bar" aria-label={tr("当前路径", "Current path")}>
          <Tooltip content={canGoUp ? tr("进入上级目录", "Go to parent folder") : tr("已在最顶层目录", "Already at top directory")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ws-crumb-up"
              aria-label={tr("进入上级目录", "Go to parent folder")}
              disabled={!canGoUp}
              onClick={() => {
                if (isDesktopLocal && listing?.parentPath) {
                  void navigateLocalDir(listing.parentPath, { rememberRecent: false });
                } else if (!isDesktopLocal && subpath) {
                  setSubpath(parentSubpath);
                }
              }}
            >
              <ArrowUpGlyph />
            </button>
          )} />

          {editingPath && isDesktopLocal ? (
            <form
              className="kfe-path-form"
              onSubmit={(e) => {
                e.preventDefault();
                void navigateLocalDir(pathDraft, { rememberRecent: true });
              }}
            >
              <input
                ref={pathInputRef}
                type="text"
                className="kfe-path-input"
                aria-label={tr("输入目标目录路径", "Enter folder path")}
                placeholder={tr("输入任意目录路径，如 ~/Documents…", "Enter any path, e.g. ~/Documents…")}
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setEditingPath(false);
                  }
                }}
                onBlur={() => setEditingPath(false)}
              />
            </form>
          ) : (
            <>
              <div
                className="pp-ws-breadcrumbs"
                onDoubleClick={() => {
                  if (!isDesktopLocal) return;
                  setPathDraft(effectiveLocalDir);
                  setEditingPath(true);
                  requestAnimationFrame(() => {
                    pathInputRef.current?.focus();
                    pathInputRef.current?.select();
                  });
                }}
              >
                {!isDesktopLocal && (
                  subpath ? (
                    <button type="button" className="pp-ws-crumb" onClick={() => setSubpath("")}>
                      {tr("根目录", "Root")}
                    </button>
                  ) : (
                    <span className="pp-ws-crumb-current">{tr("根目录", "Root")}</span>
                  )
                )}
                {visibleBreadcrumbs.map((seg, idx) => {
                  const isLast = idx === visibleBreadcrumbs.length - 1;
                  const showSep = (!isDesktopLocal && true) || (isDesktopLocal && idx > 0);
                  if (seg.path === "__ellipsis__") {
                    return (
                      <span key="ellipsis" className="pp-ws-crumb-seg">
                        {showSep && <span className="pp-ws-crumb-sep" aria-hidden="true">/</span>}
                        <span className="pp-ws-crumb-sep">…</span>
                      </span>
                    );
                  }
                  return (
                    <span key={seg.path} className="pp-ws-crumb-seg">
                      {showSep && <span className="pp-ws-crumb-sep" aria-hidden="true">/</span>}
                      {isLast ? (
                        <span className="pp-ws-crumb-current" title={seg.path}>{seg.name}</span>
                      ) : (
                        <button
                          type="button"
                          className="pp-ws-crumb"
                          title={seg.path}
                          onClick={() => {
                            if (isDesktopLocal) void navigateLocalDir(seg.path, { rememberRecent: false });
                            else setSubpath(seg.path);
                          }}
                        >
                          {seg.name}
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
              {isDesktopLocal && (
                <Tooltip content={tr("输入路径跳转", "Jump to path")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="kfe-path-edit-btn"
                    aria-label={tr("输入路径跳转", "Jump to path")}
                    onClick={() => {
                      setPathDraft(effectiveLocalDir);
                      setEditingPath(true);
                      requestAnimationFrame(() => {
                        pathInputRef.current?.focus();
                        pathInputRef.current?.select();
                      });
                    }}
                  >
                    <EditPathGlyph />
                  </button>
                )} />
              )}
            </>
          )}
        </div>

        {/* Optional Quick Search Box */}
        {searchOpen && (
          <div className="kfe-search-bar">
            <input
              ref={searchInputRef}
              type="text"
              className="kfe-search-input"
              placeholder={tr("在当前目录递归查找文件…", "Search files recursively…")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSearchOpen(false);
                  setSearchQuery("");
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="kfe-search-clear"
                aria-label={tr("清空搜索", "Clear search")}
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
        )}

        {/* Inline Safe Trash Confirmation */}
        {pendingTrash && (
          <div className="kfe-confirm-bar" role="alertdialog" aria-label={tr("确认移到废纸篓", "Confirm move to Trash")}>
            <span className="kfe-confirm-text" title={pendingTrash.relativePath}>
              {tr("将「{name}」移到{bin}？", 'Move "{name}" to {bin}?', {
                name: pendingTrash.name,
                bin: isMac ? tr("废纸篓", "Trash") : tr("回收站", "Recycle Bin"),
              })}
            </span>
            <div className="kfe-confirm-actions">
              <button type="button" className="kfe-danger-btn" disabled={trashing} onClick={() => { void confirmTrashEntry(); }}>
                {trashing ? tr("处理中…", "Moving…") : tr("移入", "Move")}
              </button>
              <button type="button" className="kfe-text-btn" disabled={trashing} onClick={() => setPendingTrash(null)}>
                {tr("取消", "Cancel")}
              </button>
            </div>
          </div>
        )}

        {/* Directory Tree / Search Results */}
        <div
          ref={localListScrollRef}
          className="kfe-tree-scroll"
          onContextMenu={(e) => openContextMenu(e, null)}
          onKeyDown={(e) => {
            if (e.key === "F2" && isDesktopLocal && focusedRelPath) {
              const target = flattenedTree.find((n) => n.entry.relativePath === focusedRelPath)?.entry;
              if (target) {
                e.preventDefault();
                beginInlineRename(target);
              }
            }
          }}
        >
          {showingSearch ? (
            searching ? (
              <div className="pp-ws-empty">
                <p className="pp-ws-empty-desc">{tr("正在搜索文件…", "Searching files…")}</p>
              </div>
            ) : !searchResults || searchResults.length === 0 ? (
              <div className="pp-ws-empty">
                <div className="pp-ws-empty-title">{tr("未找到匹配文件", "No matching files")}</div>
                <p className="pp-ws-empty-desc">{tr("换个关键词试试，或切换到其他目录查找。", "Try another keyword or switch to another folder.")}</p>
              </div>
            ) : (
              <ul className="kfe-tree-list" role="list" aria-label={tr("搜索结果", "Search results")}>
                {searchResults.map((entry) => {
                  const isDir = entry.kind === "dir";
                  const previewKind = isDir
                    ? undefined
                    : detectArtifactPreviewKind({ name: entry.name, mimeType: entry.mimeType });
                  const isSelected = !isDir
                    && selectedFileTarget?.relativePath === entry.relativePath
                    && (isDesktopLocal ? isSamePath(selectedFileTarget?.rootPath, effectiveLocalDir) : selectedFileTarget?.rootKey === listing?.rootKey);
                  const dirHint = parentRelOf(entry.relativePath);
                  return (
                    <li key={entry.relativePath} className="kfe-tree-row" data-selected={isSelected || undefined} onContextMenu={(e) => openContextMenu(e, entry)}>
                      <button
                        type="button"
                        className="kfe-tree-main"
                        style={{ paddingLeft: "8px" }}
                        title={entry.relativePath}
                        onClick={() => {
                          if (isDir) {
                            if (isDesktopLocal && effectiveLocalDir) {
                              void navigateLocalDir(joinLocalPath(effectiveLocalDir, entry.relativePath), { rememberRecent: false });
                            } else {
                              setSubpath(entry.relativePath);
                            }
                            setSearchOpen(false);
                            setSearchQuery("");
                          } else {
                            openWorkspaceEntry(entry);
                          }
                        }}
                      >
                        <span className="kfe-tree-icon" data-kind={isDir ? "dir" : previewKind} aria-hidden="true">
                          {isDir ? <FolderRowIcon /> : <FileTypeIcon kind={previewKind!} />}
                        </span>
                        <span className="kfe-tree-name">{entry.name}</span>
                        {dirHint && <span className="kfe-tree-subpath pp-mono">{dirHint}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )
          ) : !listing && loading ? (
            <div className="pp-ws-empty">
              <p className="pp-ws-empty-desc">{tr("正在读取目录…", "Loading folder…")}</p>
            </div>
          ) : !listing || !listing.exists ? (
            <div className="pp-ws-empty">
              <div className="pp-ws-empty-title">{tr("目录尚未创建", "Folder not created yet")}</div>
              <p className="pp-ws-empty-desc">{tr("你可以切换任意已有目录，或等伙伴生成文件后再查看。", "Open any existing folder on your computer, or wait for files to be created here.")}</p>
              {isDesktopLocal && (
                <div className="pp-ws-empty-actions">
                  <Button variant="glass" size="small" onClick={() => { void handlePickAnyFolder(); }}>
                    {tr("打开任意目录…", "Open Folder…")}
                  </Button>
                </div>
              )}
            </div>
          ) : listing.entries.length === 0 && !inlineCreate ? (
            <div className="pp-ws-empty">
              <div className="pp-ws-empty-icon" aria-hidden="true">
                <FolderRowIcon />
              </div>
              <div className="pp-ws-empty-title">{tr("此文件夹为空", "This folder is empty")}</div>
              <p className="pp-ws-empty-desc">{tr("可以直接新建文件或文件夹，或切换其他本地目录。", "Create a new file or folder here, or switch to any directory.")}</p>
              <div className="pp-ws-empty-actions">
                {isDesktopLocal && (
                  <Button variant="glass" size="small" onClick={() => beginInlineCreate("file", "")}>
                    {tr("+ 新建文件", "+ New File")}
                  </Button>
                )}
                <Button variant="text" size="small" onClick={() => { void revealInFinder(); }}>
                  {revealInFileManagerLabel()}
                </Button>
              </div>
            </div>
          ) : (
            <ul className="kfe-tree-list" role="tree" aria-label={tr("文件目录树", "File explorer tree")}>
              {inlineCreate && inlineCreate.parentRelPath === "" && renderInlineCreateRow(0)}
              {flattenedTree.map(({ entry, depth }) => {
                const isDir = entry.kind === "dir";
                const isExpanded = isDir && expandedSet.has(entry.relativePath);
                const isLoadingChild = isDir && Boolean(loadingDirs[entry.relativePath]);
                const previewKind = isDir
                  ? undefined
                  : detectArtifactPreviewKind({ name: entry.name, mimeType: entry.mimeType });
                const isSelected = !isDir
                  && selectedFileTarget?.relativePath === entry.relativePath
                  && (isDesktopLocal ? isSamePath(selectedFileTarget?.rootPath, effectiveLocalDir) : selectedFileTarget?.rootKey === listing.rootKey);
                const isFocused = focusedRelPath === entry.relativePath;
                const entryAbsKey = isDesktopLocal && effectiveLocalDir
                  ? joinLocalPath(effectiveLocalDir, entry.relativePath)
                  : `${scope}:${effectiveRootKey ?? ""}:${entry.relativePath}`;
                const isEntryDirty = !isDir && Boolean(draftsByKey[entryAbsKey]);
                const isRenaming = inlineRename?.relativePath === entry.relativePath;
                const padLeft = 6 + depth * 14;
                const cachedChildren = isDir ? childrenByRelPath[entry.relativePath] : undefined;

                return (
                  <Fragment key={entry.relativePath}>
                    <li
                      role="treeitem"
                      aria-expanded={isDir ? isExpanded : undefined}
                      aria-selected={isSelected}
                      className="kfe-tree-row"
                      data-selected={isSelected || undefined}
                      data-focused={isFocused || undefined}
                      onContextMenu={(e) => openContextMenu(e, entry)}
                    >
                      {depth > 0 && (
                        <span className="kfe-tree-indent-guides" aria-hidden="true">
                          {Array.from({ length: depth }, (_, i) => (
                            <span key={i} className="kfe-tree-guide" style={{ left: `${12 + i * 14}px` }} />
                          ))}
                        </span>
                      )}

                      {isRenaming ? (
                        <div className="kfe-tree-inline-form" style={{ paddingLeft: `${padLeft}px`, flex: 1 }}>
                          <span className="kfe-tree-icon" data-kind={isDir ? "dir" : previewKind} aria-hidden="true">
                            {isDir ? <FolderRowIcon open={isExpanded} /> : <FileTypeIcon kind={previewKind!} />}
                          </span>
                          <input
                            ref={inlineRenameInputRef}
                            type="text"
                            className="kfe-tree-inline-input"
                            value={inlineRename.value}
                            onChange={(e) => setInlineRename((curr) => (curr ? { ...curr, value: e.target.value } : null))}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void submitInlineRename();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setInlineRename(null);
                              }
                            }}
                            onBlur={() => { void submitInlineRename(); }}
                          />
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="kfe-tree-main"
                            style={{ paddingLeft: `${padLeft}px` }}
                            title={entry.relativePath}
                            onClick={() => openWorkspaceEntry(entry)}
                            onDoubleClick={() => handleDirDoubleClick(entry)}
                          >
                            {isDir ? (
                              <span className="kfe-tree-chevron" data-expanded={isExpanded ? "true" : undefined} aria-hidden="true">
                                <TreeChevronGlyph />
                              </span>
                            ) : (
                              <span className="kfe-tree-chevron-spacer" aria-hidden="true" />
                            )}
                            <span className="kfe-tree-icon" data-kind={isDir ? "dir" : previewKind} aria-hidden="true">
                              {isDir ? <FolderRowIcon open={isExpanded} /> : <FileTypeIcon kind={previewKind!} />}
                            </span>
                            <span className="kfe-tree-name">{entry.name}</span>
                            {isEntryDirty && (
                              <span className="kfe-tree-dirty-dot" title={tr("未保存", "Unsaved")} aria-label={tr("未保存", "Unsaved")} />
                            )}
                          </button>

                          <div className="kfe-tree-actions">
                            {isDesktopLocal && isDir && (
                              <Tooltip content={tr("在此新建文件", "New file here")} placement="down" renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="kfe-tree-row-btn"
                                  aria-label={tr("在 {name} 中新建文件", "New file in {name}", { name: entry.name })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    beginInlineCreate("file", entry.relativePath);
                                  }}
                                >
                                  <NewFileGlyph />
                                </button>
                              )} />
                            )}
                            {isDesktopLocal && (
                              <Tooltip content={tr("更多操作", "More actions")} placement="down" renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="kfe-tree-row-btn"
                                  aria-label={tr("{name} 更多操作", "More actions for {name}", { name: entry.name })}
                                  onClick={(e) => openContextMenu(e, entry)}
                                >
                                  <MoreDotsGlyph />
                                </button>
                              )} />
                            )}
                            {!isDesktopLocal && (
                              <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="kfe-tree-row-btn"
                                  aria-label={`${revealInFileManagerLabel()} ${entry.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void revealInFinder(entry.relativePath);
                                  }}
                                >
                                  <SidebarFinderGlyph />
                                </button>
                              )} />
                            )}
                          </div>
                        </>
                      )}
                    </li>

                    {inlineCreate && inlineCreate.parentRelPath === entry.relativePath && renderInlineCreateRow(depth + 1)}

                    {isExpanded && isLoadingChild && !cachedChildren && (
                      <li role="presentation" className="kfe-tree-empty-branch" style={{ paddingLeft: `${26 + depth * 14}px` }}>
                        {tr("加载中…", "Loading…")}
                      </li>
                    )}
                    {isExpanded && !isLoadingChild && cachedChildren && cachedChildren.length === 0 && (!inlineCreate || inlineCreate.parentRelPath !== entry.relativePath) && (
                      <li role="presentation" className="kfe-tree-empty-branch" style={{ paddingLeft: `${26 + depth * 14}px` }}>
                        {tr("空文件夹", "Empty folder")}
                      </li>
                    )}
                  </Fragment>
                );
              })}
              {listing.truncated && (
                <li className="pp-ws-truncated-note">
                  {tr(
                    "已显示前 {count} 项，更多文件请在{fm}中查看。",
                    "Showing the first {count} items. View more files in {fm}.",
                    { count: listing.entries.length, fm: fileManagerName() },
                  )}
                </li>
              )}
            </ul>
          )}
        </div>

        {/* Bottom Status Footer: Path + Hidden Toggle */}
        {(listing?.rootPath || effectiveLocalDir) && (
          <footer className="pp-ws-footer">
            <div className="pp-ws-footer-root">
              <button
                ref={footerTriggerRef}
                type="button"
                className="pp-ws-footer-path pp-ws-footer-picker pp-mono"
                title={tr("{path}\n点击切换工作区或任意目录", "{path}\nClick to switch workspace or folder", { path: effectiveLocalDir || listing?.rootPath || "" })}
                onClick={() => toggleRootMenuFrom(footerTriggerRef.current, true)}
              >
                <span className="pp-ws-footer-path-text">
                  {shortenWorkspacePath(effectiveLocalDir || listing?.rootPath || "", homeDir)}
                </span>
                <ChevronUpDownGlyph />
              </button>
            </div>

            <div className="kfe-footer-right">
              {listing && listing.hiddenCount > 0 && (
                <button
                  type="button"
                  className="pp-ws-hidden-toggle"
                  data-active={showHidden || undefined}
                  onClick={() => setShowHidden((v) => !v)}
                  title={showHidden
                    ? tr("隐藏系统与点文件", "Hide system and dot files")
                    : tr(
                        "显示 {count} 个隐藏项",
                        listing.hiddenCount === 1 ? "Show {count} hidden item" : "Show {count} hidden items",
                        { count: listing.hiddenCount },
                      )}
                >
                  {showHidden
                    ? tr("隐藏点文件", "Hide hidden")
                    : tr("隐藏项 ({count})", "Hidden ({count})", { count: listing.hiddenCount })}
                </button>
              )}
            </div>
          </footer>
        )}
      </>
    );
  };

  const renderSharedFilesListContent = () => {
    const emptyTitle = fileFilter === "agent"
      ? tr("暂无伙伴交付", "No partner deliverables yet")
      : fileFilter === "user"
        ? tr("暂无我发送的文件", "No files from you yet")
        : tr("暂无文件", "No files yet");
    const emptyDesc = fileFilter === "agent"
      ? tr("伙伴生成的方案文档、图片与交付产物会汇总在这里。", "Documents, images, and artifacts delivered by your Partner will be collected here.")
      : fileFilter === "user"
        ? tr("你在对话中发送的附件、截图以及手动创建的文档会汇总在这里。", "Attachments and screenshots you send in conversation, along with docs you create, will be collected here.")
        : tr("对话中发送的文件、交付产物与协作文档会自动汇总在这里。", "Files shared in conversation, delivered artifacts, and collaborative docs are collected here automatically.");

    return (
      <>
        {!isSplitView && renderFileFilterBar()}
        <div ref={sharedListScrollRef} className="pp-ws-list-scroll">
          {filteredSharedEntries.length === 0 ? (
            <div className="pp-ws-empty">
              <div className="pp-ws-empty-title">{emptyTitle}</div>
              <p className="pp-ws-empty-desc">{emptyDesc}</p>
              <div className="pp-ws-empty-actions">
                {showDocs && (fileFilter === "all" || fileFilter === "user") && (
                  <Button variant="glass" size="small" onClick={startInlineDocCreate}>
                    {tr("+ 新建文档", "+ New Document")}
                  </Button>
                )}
                {fileFilter === "all" && hasLocalDirectory && (
                  <Button variant="text" size="small" onClick={() => selectFileFilter("local")}>
                    {activeRootEntryCount > 0
                      ? tr("查看本地目录 ({count}) →", "View Local Folder ({count}) →", { count: activeRootEntryCount })
                      : tr("浏览本地目录 →", "Browse Local Folder →")}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <ul className="pp-ws-file-list" role="list" aria-label={tr("往来文件列表", "Shared files list")}>
              {filteredSharedEntries.map((entry) => {
                const isSelected = isSplitView && !inlineDocCreate && activeSharedEntry?.key === entry.key;
                if (entry.kind === "doc") {
                  const { doc } = entry;
                  const authorAgent = doc.authorAgentId ? agentsById.get(doc.authorAgentId) : undefined;
                  const authorLabel = doc.authorType === "user" ? tr("我创建", "Created by me") : (authorAgent?.name ?? tr("伙伴", "Partner"));
                  const statusMeta = getVisibleDocStatusMeta(doc);
                  const metaText = `${getDocKindLabel(doc.kind)} v${doc.currentRevision} · ${authorLabel} · ${formatRelativeDay(doc.updatedAt || doc.createdAt)}`;
                  return (
                    <li key={entry.key} className="pp-ws-file-row" data-selected={isSelected || undefined}>
                      <button
                        type="button"
                        className="pp-ws-file-main"
                        onClick={() => handleSharedEntryClick(entry)}
                        title={doc.title}
                      >
                        <span className="pp-ws-file-icon" data-kind={doc.kind === "plan" ? "plan" : "doc"} aria-hidden="true">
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
                          <SidebarChevronRightGlyph />
                        </button>
                      </div>
                    </li>
                  );
                }

                const { item, previewKind, timestamp } = entry;
                const { artifact: art, origin, senderName } = item;
                const originLabel = origin === "user"
                  ? tr("我发送", "Sent by me")
                  : (senderName ? tr("{name} 交付", "Delivered by {name}", { name: senderName }) : tr("交付", "Delivered"));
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
                      title={tr("预览 {name}", "Preview {name}", { name: art.name })}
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
                      {isTauri() && (
                        <FileOpenMenuTrigger
                          fileName={art.name}
                          mimeType={art.mimeType}
                          tooltipPlacement="down"
                          preferUp={false}
                          onOpenWithApp={(app) => invoke<void>("agent_artifact_open", { id: art.id, appPath: app.id })}
                          onRevealInFileManager={() => invoke<void>("agent_artifact_reveal", { id: art.id })}
                          onSaveCopy={() => saveArtifactQuick(art)}
                          onError={setError}
                        />
                      )}
                      <Tooltip content={tr("保存文件", "Save file")} placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-ws-row-action"
                          aria-label={tr("保存 {name}", "Save {name}", { name: art.name })}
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

  const expandExplorerButton = isSplitView && explorerCollapsed ? (
    <Tooltip content={tr("展开目录栏", "Show explorer")} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="kfe-icon-btn"
        aria-label={tr("展开目录栏", "Show explorer")}
        onClick={() => setExplorerCollapsed(false)}
      >
        <ToggleExplorerGlyph />
      </button>
    )} />
  ) : undefined;

  const renderSharedPreviewPane = (opts: { compact: boolean; onBack?: () => void }) => {
    const leading = opts.onBack
      ? <SidebarInlineBackButton label={tr("返回文件列表", "Back to file list")} onClick={opts.onBack} />
      : expandExplorerButton;
    if (inlineDocCreate) {
      return (
        <DocumentSidebar
          key="create-doc"
          embedded
          initialMode="create"
          hideDocSelect
          hideNewButton
          leadingAction={leading}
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
          leadingAction={leading}
          documents={documents}
          activeDocId={activeSharedEntry.doc.id}
          agentsById={agentsById}
          defaultChannelId={defaultChannelId}
          defaultRootTaskId={defaultRootTaskId}
          scrollScopeKey={tabScrollScopeKey}
          scrollVisible={paneVisible}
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
          leadingAction={leading}
          scrollScopeKey={tabScrollScopeKey}
          scrollVisible={paneVisible}
          onOpenLink={onOpenLink}
        />
      );
    }
    return (
      <div className="pp-ws-preview-placeholder">
        {expandExplorerButton}
        <div className="pp-ws-empty-title">{tr("选择一个文件预览", "Select a file to preview")}</div>
        <p className="pp-ws-empty-desc">{tr("点击左侧任意文档、图片、视频或交付产物，即可在此直接预览与编辑。", "Click any document, image, video, or artifact on the left to preview and edit it here.")}</p>
      </div>
    );
  };

  const renderLocalEditorOrPreview = (opts: { compact: boolean; onBack?: () => void }) => {
    if (!selectedFileTarget) {
      return (
        <div className="pp-ws-preview-placeholder">
          {expandExplorerButton}
          <div className="pp-ws-empty-title">{tr("选择一个文件开始查看或编辑", "Select a file to view or edit")}</div>
          <p className="pp-ws-empty-desc">
            {tr(
              "点击左侧目录树中的任意文件即可在此编辑代码、预览 Markdown、查看图片视频或文档。",
              "Click any file in the explorer to edit code, preview Markdown, or view images, videos, and documents.",
            )}
          </p>
          {isDesktopLocal && effectiveLocalDir && (
            <div className="pp-ws-empty-actions">
              <Button variant="glass" size="small" onClick={() => beginInlineCreate("file", "")}>
                {tr("+ 新建文件", "+ New File")}
              </Button>
              <Button variant="text" size="small" onClick={() => { void handlePickAnyFolder(); }}>
                {tr("打开其他目录…", "Open Another Folder…")}
              </Button>
            </div>
          )}
        </div>
      );
    }

    const key = fileDraftKey(selectedFileTarget);
    const leading = opts.onBack
      ? <SidebarInlineBackButton label={tr("返回本地目录", "Back to local folder")} onClick={opts.onBack} />
      : expandExplorerButton;

    return (
      <WorkspaceFileEditor
        target={selectedFileTarget}
        fileKey={key}
        compact={opts.compact}
        writable={isDesktopLocal}
        draft={draftsByKey[key] ?? null}
        onDraftChange={(nextDraft, explicitKey) => {
          const k = explicitKey ?? key;
          setDraftsByKey((prev) => {
            if (!nextDraft) {
              if (!(k in prev)) return prev;
              const copy = { ...prev };
              delete copy[k];
              return copy;
            }
            return { ...prev, [k]: nextDraft };
          });
        }}
        onSaved={(saved, explicitKey) => {
          const k = explicitKey ?? key;
          setSelectedFileTarget((curr) => (
            curr && fileDraftKey(curr) === k
              ? { ...curr, size: saved.size, updatedAt: saved.updatedAt }
              : curr
          ));
        }}
        leadingAction={leading}
        scrollScopeKey={tabScrollScopeKey}
        scrollVisible={paneVisible}
        reloadNonce={editorReloadNonce}
        onOpenLink={onOpenLink}
      />
    );
  };

  const local = fileFilter === "local" && (isSplitView || inlineFileOpen) ? selectedFileTarget : null;
  const localIsDirty = Boolean(local && draftsByKey[fileDraftKey(local)]);
  const shared = fileFilter !== "local" && (isSplitView || inlineSharedOpen) && !inlineDocCreate ? activeSharedEntry : null;
  const file = local ? {
    label: localIsDirty ? `● ${local.name}` : local.name,
    locator: JSON.stringify(
      local.scope === "local"
        ? { rootPath: local.rootPath, relativePath: local.relativePath }
        : { root: local.rootKey, relativePath: local.relativePath },
    ),
  } : shared?.kind === "doc" ? {
    label: shared.doc.title, locator: "docId: " + shared.doc.id,
  } : shared?.kind === "artifact" ? {
    label: shared.item.artifact.name, locator: "artifactId: " + shared.item.artifact.id,
  } : null;

  const waitingRestoredSharedHydration = Boolean(
    fileFilter !== "local"
    && inlineSharedOpen
    && !inlineDocCreate
    && !activeSharedEntry
    && selectedSharedKey
    && selectedSharedKey === restoredMetaRef.current.key,
  );
  const tabLabel = inlineDocCreate
    ? tr("新建文档", "New Document")
    : file?.label || (waitingRestoredSharedHydration ? restoredMetaRef.current.title : null);
  const fileIconKind: ArtifactPreviewKind | null = inlineDocCreate
    ? "markdown"
    : local
      ? detectArtifactPreviewKind({ name: local.name, mimeType: local.mimeType })
      : shared?.kind === "doc"
        ? "markdown"
        : shared?.kind === "artifact"
          ? shared.previewKind
          : (waitingRestoredSharedHydration ? restoredMetaRef.current.iconKind : null);
  const workbenchSource: WorkbenchSource | null = inlineDocCreate
    ? null
    : file
      ? { kind: "files", key: file.locator, ...file }
      : {
          kind: "files",
          key: JSON.stringify([fileFilter, isDesktopLocal ? effectiveLocalDir : effectiveRootKey, listing?.subpath]),
          label: tr("文件", "Files"),
        };

  const onBindTabFilesStateRef = useRef(onBindTabFilesState);
  onBindTabFilesStateRef.current = onBindTabFilesState;
  const persistedFilesState = useMemo<SidebarTabFilesState>(() => ({
    fileFilter,
    userPickedFilter: userPickedFileFilter,
    ...(rootKey !== undefined ? { rootKey } : {}),
    ...(localDirPath ? { localDirPath } : {}),
    subpath,
    showHidden,
    sortBy,
    expandedPaths,
    explorerCollapsed,
    inlineFileOpen,
    selectedFileTarget,
    inlineSharedOpen,
    selectedSharedKey,
    fallbackArtifact,
    iconKind: inlineDocCreate ? null : fileIconKind,
  }), [
    fileFilter,
    userPickedFileFilter,
    rootKey,
    localDirPath,
    subpath,
    showHidden,
    sortBy,
    expandedPaths,
    explorerCollapsed,
    inlineFileOpen,
    selectedFileTarget,
    inlineSharedOpen,
    selectedSharedKey,
    fallbackArtifact,
    inlineDocCreate,
    fileIconKind,
  ]);
  const persistedTabTitle = inlineDocCreate ? null : tabLabel;

  useEffect(() => {
    if (!tabId) return;
    onBindTabFilesStateRef.current?.(tabId, persistedFilesState, persistedTabTitle);
  }, [tabId, persistedFilesState, persistedTabTitle]);

  const handleActionsRef = useRef<{
    refresh: () => void;
    reveal: () => void;
    reselect: () => void;
    escape: () => boolean;
  }>({
    refresh: () => {},
    reveal: () => {},
    reselect: () => {},
    escape: () => false,
  });
  handleActionsRef.current = {
    refresh: () => {
      void loadFiles({ silent: false });
      if (isDesktopLocal) {
        void loadPlaces();
        setEditorReloadNonce((n) => n + 1);
      }
      onRefreshShared?.();
    },
    reveal: () => {
      void revealInFinder(isDesktopLocal ? undefined : (subpath || undefined));
    },
    reselect: () => {
      setInlineFileOpen(false);
      setInlineSharedOpen(false);
      setInlineDocCreate(false);
      setFallbackArtifact(null);
      onSelectArtifact?.(null);
    },
    escape: () => {
      if (contextMenu) {
        setContextMenu(null);
        return true;
      }
      if (rootMenuOpen) {
        closeRootMenu();
        return true;
      }
      if (editingPath) {
        setEditingPath(false);
        return true;
      }
      if (inlineCreate) {
        setInlineCreate(null);
        return true;
      }
      if (inlineRename) {
        setInlineRename(null);
        return true;
      }
      if (pendingTrash) {
        setPendingTrash(null);
        return true;
      }
      if (searchOpen) {
        setSearchOpen(false);
        setSearchQuery("");
        return true;
      }
      if (!isSplitView && fileFilter === "local" && inlineFileOpen) {
        setInlineFileOpen(false);
        return true;
      }
      if (!isSplitView && fileFilter !== "local" && (inlineSharedOpen || inlineDocCreate)) {
        setInlineSharedOpen(false);
        setInlineDocCreate(false);
        setFallbackArtifact(null);
        onSelectArtifact?.(null);
        return true;
      }
      return false;
    },
  };

  useEffect(() => {
    onHandleChange(scopedTabKey, {
      label: tabLabel,
      fileIconKind,
      workbenchSource,
      loading,
      canReveal: Boolean(listing?.exists || effectiveLocalDir),
      refresh: () => handleActionsRef.current.refresh(),
      reveal: () => handleActionsRef.current.reveal(),
      reselect: () => handleActionsRef.current.reselect(),
      escape: () => handleActionsRef.current.escape(),
    });
  }, [
    scopedTabKey,
    onHandleChange,
    tabLabel,
    fileIconKind,
    workbenchSource?.key,
    workbenchSource?.label,
    workbenchSource?.locator,
    loading,
    listing?.exists,
    effectiveLocalDir,
  ]);

  useEffect(() => () => {
    onHandleChange(scopedTabKey, null);
  }, [scopedTabKey, onHandleChange]);

  const splitStyle = useMemo(
    () => ({ "--kfe-explorer-width": `${clampedExplorerWidth}px` } as CSSProperties),
    [clampedExplorerWidth],
  );

  return (
    <div ref={paneContainerRef} className="pp-ws-files-root" data-split={isSplitView || undefined}>
      {error && (
        <div className="pp-ws-error-bar" role="alert">
          <span>{error}</span>
          <Tooltip content={tr("关闭提示", "Dismiss alert")} placement="up" renderAnchor={(props) => (
            <button {...props} type="button" onClick={() => setError("")} aria-label={tr("关闭提示", "Dismiss alert")}>×</button>
          )} />
        </div>
      )}

      {isSplitView && renderFileFilterBar()}

      {fileFilter === "local" ? (
        isSplitView ? (
          <div
            className="pp-ws-split"
            style={splitStyle}
            data-explorer-collapsed={explorerCollapsed || undefined}
          >
            <div className="pp-ws-split-list">
              {renderLocalFilesListContent()}
            </div>
            {!explorerCollapsed && (
              <div
                className="kfe-split-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-label={tr("拖拽调节目录栏宽度", "Drag to resize explorer width")}
                title={tr("拖拽调节宽度，双击恢复默认", "Drag to resize, double-click to reset")}
                data-dragging={draggingSplit || undefined}
                onPointerDown={handleSplitPointerDown}
                onPointerMove={handleSplitPointerMove}
                onPointerUp={finishSplitDrag}
                onPointerCancel={finishSplitDrag}
                onLostPointerCapture={finishSplitDrag}
                onDoubleClick={() => {
                  setExplorerWidth(FILES_EXPLORER_DEFAULT_WIDTH);
                  try { localStorage.setItem(EXPLORER_WIDTH_STORAGE_KEY, String(FILES_EXPLORER_DEFAULT_WIDTH)); } catch { /* ignore */ }
                }}
              />
            )}
            <div className="pp-ws-split-preview">
              {renderLocalEditorOrPreview({ compact: false })}
            </div>
          </div>
        ) : inlineFileOpen && selectedFileTarget ? (
          <div className="pp-ws-inline-preview">
            {renderLocalEditorOrPreview({
              compact: true,
              onBack: () => setInlineFileOpen(false),
            })}
          </div>
        ) : (
          <div className="pp-ws-body">
            {renderLocalFilesListContent()}
          </div>
        )
      ) : isSplitView ? (
        <div
          className="pp-ws-split"
          style={splitStyle}
          data-explorer-collapsed={explorerCollapsed || undefined}
        >
          <div className="pp-ws-split-list">
            {renderSharedFilesListContent()}
          </div>
          {!explorerCollapsed && (
            <div
              className="kfe-split-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={tr("拖拽调节列表栏宽度", "Drag to resize file list width")}
              data-dragging={draggingSplit || undefined}
              onPointerDown={handleSplitPointerDown}
              onPointerMove={handleSplitPointerMove}
              onPointerUp={finishSplitDrag}
              onPointerCancel={finishSplitDrag}
              onLostPointerCapture={finishSplitDrag}
              onDoubleClick={() => {
                setExplorerWidth(FILES_EXPLORER_DEFAULT_WIDTH);
                try { localStorage.setItem(EXPLORER_WIDTH_STORAGE_KEY, String(FILES_EXPLORER_DEFAULT_WIDTH)); } catch { /* ignore */ }
              }}
            />
          )}
          <div
            className={`pp-ws-split-preview ${inlineDocCreate || activeSharedEntry?.kind === "doc" ? "pp-ws-split-preview-flush" : ""}`}
            data-padded={!inlineDocCreate && activeSharedEntry?.kind === "artifact" ? "true" : undefined}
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
              setFallbackArtifact(null);
              onSelectArtifact?.(null);
            },
          })}
        </div>
      ) : (
        <div className="pp-ws-body">
          {renderSharedFilesListContent()}
        </div>
      )}

      {renderQuickSwitcherPopover()}

      {contextMenu && typeof document !== "undefined" && createPortal(
        <div
          ref={contextMenuRef}
          className="kfe-context-menu"
          role="menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          {contextMenu.entry === null ? (
            <>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineCreate("file", "")}>
                <span>{tr("新建文件", "New File")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineCreate("dir", "")}>
                <span>{tr("新建文件夹", "New Folder")}</span>
              </button>
              <div className="kfe-context-sep" />
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { setContextMenu(null); void handlePickAnyFolder(); }}>
                <span>{tr("打开任意目录…", "Open Any Folder…")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { void copyEntryFullPath(); }}>
                <span>{tr("复制目录路径", "Copy Folder Path")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { setContextMenu(null); void revealInFinder(); }}>
                <span>{revealInFileManagerLabel()}</span>
              </button>
            </>
          ) : contextMenu.entry.kind === "dir" ? (
            <>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineCreate("file", contextMenu.entry!.relativePath)}>
                <span>{tr("在此新建文件", "New File Here")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineCreate("dir", contextMenu.entry!.relativePath)}>
                <span>{tr("在此新建文件夹", "New Folder Here")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="kfe-context-item"
                onClick={() => {
                  const targetDir = joinLocalPath(effectiveLocalDir, contextMenu.entry!.relativePath);
                  setContextMenu(null);
                  void navigateLocalDir(targetDir, { rememberRecent: false });
                }}
              >
                <span>{tr("以此目录为根打开", "Open Folder as Root")}</span>
              </button>
              <div className="kfe-context-sep" />
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineRename(contextMenu.entry!)}>
                <span>{tr("重命名", "Rename")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { void copyEntryFullPath(contextMenu.entry!.relativePath); }}>
                <span>{tr("复制路径", "Copy Path")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { const rel = contextMenu.entry!.relativePath; setContextMenu(null); void revealInFinder(rel); }}>
                <span>{revealInFileManagerLabel()}</span>
              </button>
              <div className="kfe-context-sep" />
              <button
                type="button"
                role="menuitem"
                className="kfe-context-item"
                data-danger="true"
                onClick={() => {
                  const entry = contextMenu.entry!;
                  setContextMenu(null);
                  setPendingTrash(entry);
                }}
              >
                <span>{isMac ? tr("移到废纸篓", "Move to Trash") : tr("移到回收站", "Move to Recycle Bin")}</span>
              </button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => beginInlineRename(contextMenu.entry!)}>
                <span>{tr("重命名", "Rename")}</span>
              </button>
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { void copyEntryFullPath(contextMenu.entry!.relativePath); }}>
                <span>{tr("复制路径", "Copy Path")}</span>
              </button>
              {canOpenArtifactExternally(contextMenu.entry.name) && (
                <>
                  {contextOpenApps.apps.length > 0 ? (
                    <>
                      <div className="kfe-context-sep" />
                      <div className="kfe-context-label">{tr("打开方式", "Open With")}</div>
                      {contextOpenApps.apps.slice(0, 6).map((app) => (
                        <button
                          key={app.id}
                          type="button"
                          role="menuitem"
                          className="kfe-context-item kfe-context-app-item"
                          onClick={() => {
                            const rel = contextMenu.entry!.relativePath;
                            setContextMenu(null);
                            void openInSystemApp(rel, app.id);
                          }}
                        >
                          <span className="kfe-context-app-main">
                            {app.icon ? (
                              <img className="kfe-context-app-icon" src={app.icon} alt="" draggable={false} />
                            ) : (
                              <span className="kfe-context-app-icon-fallback" aria-hidden="true" />
                            )}
                            <span className="kfe-context-app-name">{app.name}</span>
                          </span>
                          {app.isDefault && (
                            <span className="kfe-context-app-tag">{tr("默认", "Default")}</span>
                          )}
                        </button>
                      ))}
                      <div className="kfe-context-sep" />
                    </>
                  ) : (
                    <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { const rel = contextMenu.entry!.relativePath; setContextMenu(null); void openInSystemApp(rel); }}>
                      <span>{tr("用系统应用打开", "Open with System App")}</span>
                    </button>
                  )}
                </>
              )}
              <button type="button" role="menuitem" className="kfe-context-item" onClick={() => { const rel = contextMenu.entry!.relativePath; setContextMenu(null); void revealInFinder(rel); }}>
                <span>{revealInFileManagerLabel()}</span>
              </button>
              <div className="kfe-context-sep" />
              <button
                type="button"
                role="menuitem"
                className="kfe-context-item"
                data-danger="true"
                onClick={() => {
                  const entry = contextMenu.entry!;
                  setContextMenu(null);
                  setPendingTrash(entry);
                }}
              >
                <span>{isMac ? tr("移到废纸篓", "Move to Trash") : tr("移到回收站", "Move to Recycle Bin")}</span>
              </button>
            </>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

export function useConversationFilesExtension(
  options: UseConversationFilesExtensionOptions,
): ConversationSidebarExtension {
  const { tr } = useI18n();
  const consumedDocSeqRef = useRef(0);
  const consumedArtifactSeqRef = useRef(0);
  const handlesRef = useRef<Map<string, FilesTabHandle>>(new Map());
  const [tabMetaById, setTabMetaById] = useState<Record<string, FilesTabMeta>>({});

  const targetIdentity = options.scope === "agent"
    ? `${options.scope}:${options.agentId ?? ""}:${options.defaultChannelId ?? ""}`
    : `${options.scope}:${options.taskId ?? ""}`;
  const prevTargetRef = useRef(targetIdentity);
  if (prevTargetRef.current !== targetIdentity) {
    prevTargetRef.current = targetIdentity;
    consumedDocSeqRef.current = 0;
    consumedArtifactSeqRef.current = 0;
  }

  useEffect(() => {
    if ((options.docOpenSeq ?? 0) === 0) consumedDocSeqRef.current = 0;
  }, [options.docOpenSeq]);

  useEffect(() => {
    if ((options.artifactOpenSeq ?? 0) === 0) consumedArtifactSeqRef.current = 0;
  }, [options.artifactOpenSeq]);

  const handleTabStateChange = useCallback((scopedKey: string, handle: FilesTabHandle | null) => {
    if (!handle) {
      handlesRef.current.delete(scopedKey);
      setTabMetaById((all) => {
        if (!(scopedKey in all)) return all;
        const next = { ...all };
        delete next[scopedKey];
        return next;
      });
      return;
    }
    handlesRef.current.set(scopedKey, handle);
    setTabMetaById((all) => {
      const prev = all[scopedKey];
      if (
        prev
        && prev.label === handle.label
        && prev.fileIconKind === handle.fileIconKind
        && prev.loading === handle.loading
        && prev.canReveal === handle.canReveal
        && prev.workbenchSource?.key === handle.workbenchSource?.key
        && prev.workbenchSource?.label === handle.workbenchSource?.label
      ) {
        return all;
      }
      return {
        ...all,
        [scopedKey]: {
          label: handle.label,
          fileIconKind: handle.fileIconKind,
          workbenchSource: handle.workbenchSource,
          loading: handle.loading,
          canReveal: handle.canReveal,
        },
      };
    });
  }, []);

  const showDocs = options.showDocs ?? true;
  const sharedCount = (showDocs ? options.documents.length : 0)
    + (options.sharedArtifacts ? options.sharedArtifacts.length : options.artifacts.length);
  const fallbackSource: WorkbenchSource = useMemo(
    () => ({ kind: "files", key: JSON.stringify(["all", undefined, undefined]), label: tr("文件", "Files") }),
    [tr],
  );
  const defaultScopedKey = `${targetIdentity}:default`;
  const defaultMeta = tabMetaById[defaultScopedKey];

  return {
    id: "files",
    icon: "files",
    keepAlive: true,
    label: tr("文件", "Files"),
    badge: sharedCount,
    workbenchSource: defaultMeta ? defaultMeta.workbenchSource : fallbackSource,
    resolveTabLabel: (tab) => {
      const scopedKey = `${targetIdentity}:${tab.id}`;
      if (scopedKey in tabMetaById) return tabMetaById[scopedKey]?.label || tr("文件", "Files");
      return tab.title || tr("文件", "Files");
    },
    renderTabIcon: (tab) => {
      const scopedKey = `${targetIdentity}:${tab.id}`;
      const kind = scopedKey in tabMetaById
        ? tabMetaById[scopedKey]?.fileIconKind
        : (tab.filesState?.iconKind ?? null);
      if (!kind) return null;
      return (
        <span className="pp-ws-tab-file-icon" data-kind={kind}>
          <FileTypeIcon kind={kind} />
        </span>
      );
    },
    resolveTabWorkbenchSource: (tab) => {
      const scopedKey = `${targetIdentity}:${tab.id}`;
      return scopedKey in tabMetaById ? tabMetaById[scopedKey]!.workbenchSource : fallbackSource;
    },
    onReselect: () => {
      handlesRef.current.get(defaultScopedKey)?.reselect();
    },
    onTabReselect: (tab) => {
      handlesRef.current.get(`${targetIdentity}:${tab.id}`)?.reselect();
    },
    onEscape: () => handlesRef.current.get(defaultScopedKey)?.escape() ?? false,
    onTabEscape: (tab) => handlesRef.current.get(`${targetIdentity}:${tab.id}`)?.escape() ?? false,
    renderHeaderActions: ({ usesExternalHeader, tab }) => {
      const scopedKey = `${targetIdentity}:${tab?.id ?? "default"}`;
      const meta = tabMetaById[scopedKey];
      return (
        <>
          <Tooltip content={tr("刷新", "Refresh")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={tr("刷新文件", "Refresh files")}
              onClick={() => {
                handlesRef.current.get(scopedKey)?.refresh();
              }}
            >
              <SidebarRefreshGlyph spinning={meta?.loading} />
            </button>
          )} />
          <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={revealInFileManagerLabel()}
              disabled={!meta?.canReveal}
              onClick={() => {
                handlesRef.current.get(scopedKey)?.reveal();
              }}
            >
              <SidebarFinderGlyph />
            </button>
          )} />
        </>
      );
    },
    renderContent: ({ open, active, fullscreen, tab }) => {
      const tabKey = tab?.id ?? "default";
      const scopedTabKey = `${targetIdentity}:${tabKey}`;
      return (
        <ConversationFilesTabPane
          key={scopedTabKey}
          {...options}
          open={open}
          active={active}
          fullscreen={fullscreen}
          tabId={tab?.id ?? null}
          targetIdentity={targetIdentity}
          scopedTabKey={scopedTabKey}
          initialFilesState={tab?.filesState ?? null}
          initialTabTitle={tab?.title ?? null}
          consumedDocSeqRef={consumedDocSeqRef}
          consumedArtifactSeqRef={consumedArtifactSeqRef}
          onHandleChange={handleTabStateChange}
        />
      );
    },
  };
}
