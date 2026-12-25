import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  Artifact,
  MatterDocument,
  MatterDocumentKind,
  WorkspaceFileEntry,
  WorkspaceFilesListing,
} from "../../packages/agent/protocol.ts";
import { AgentArtifactPreview, FileTypeIcon, WorkspaceFilePreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import type { WorkspaceFileTarget } from "./agent-image";
import {
  detectArtifactPreviewKind,
  formatArtifactDetails,
  formatArtifactSize,
  type ArtifactPreviewKind,
} from "./artifact-preview-model";
import {
  SidebarArrowLeftGlyph,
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
  filterSharedEntriesByOrigin,
  resolveDocumentOrigin,
  resolveFilterForDocCreate,
  resolveFilterForRevealedOrigin,
  type FileFilterTab,
  type SharedFileOrigin,
} from "./conversation-files-model";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import { useI18n, tr as globalTr } from "../shared/i18n";
import type { WorkbenchSource } from "./workbench-context";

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

function getDocKindLabel(kind: MatterDocumentKind): string {
  switch (kind) {
    case "plan":
      return globalTr("计划", "Plan");
    case "review":
      return globalTr("审校", "Review");
    case "spec":
      return globalTr("方案", "Spec");
    case "doc":
      return globalTr("文档", "Doc");
  }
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
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8 2.4v7.2m-2.8-2.8L8 9.6l2.8-2.8M2.8 10.8v1.7a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.7" />
    </svg>
  );
}

function ChevronUpDownGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m5 6.4 3-3 3 3M5 9.6l3 3 3-3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
    >
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function LocalFolderMiniGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.6l1.3 1.3h5.1a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function DocRowIcon({ kind }: { kind: MatterDocumentKind }) {
  if (kind === "plan") {
    return (
      <svg
        aria-hidden="true"
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="1.7" />
        <path d="M5.2 5.7h5.6M5.2 8.2h5.6M5.2 10.7h3.4" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9.2 2.2v3.6h3.6M5.3 8.5h5.4M5.3 11h3.6" />
    </svg>
  );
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
  const [rootKey, setRootKey] = useState<string | undefined>(() => restored?.rootKey);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [subpath, setSubpath] = useState<string>(() => restored?.subpath ?? "");
  const [showHidden, setShowHidden] = useState<boolean>(() => Boolean(restored?.showHidden));
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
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
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);

  const isSplitView = Boolean(fullscreen);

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
        setError(errorText(failure, globalTr("读取工作区文件失败。", "Failed to load workspace files.")));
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
  const tabScrollScopeKey = buildFilesTabScrollScopeKey(targetIdentity, tabId);
  const paneVisible = open && active;
  const localListScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: fileFilter === "local" && (isSplitView || !inlineFileOpen)
      ? `${tabScrollScopeKey}::list:local:${effectiveRootKey ?? ""}:${subpath}`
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
    if (!isSplitView || !active || fileFilter !== "local" || !listing) return;
    const files = listing.entries.filter((e) => e.kind === "file");
    if (files.length === 0) return;
    const stillVisible = selectedFileTarget
      && selectedFileTarget.rootKey === listing.rootKey
      && files.some((f) => f.relativePath === selectedFileTarget.relativePath);
    if (!stillVisible) {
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
      await invoke("agent_workspace_reveal", {
        scope,
        agentId: agentId ?? null,
        taskId: taskId ?? null,
        orgId: null,
        rootKey: effectiveRootKey ?? null,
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
  }, [scope, agentId, taskId, effectiveRootKey, isMac]);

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
    </div>
  );

  const renderLocalFilesListContent = () => (
    <>
      {renderFileFilterBar()}
      <div className="pp-ws-crumb-bar" aria-label={tr("当前路径", "Current path")}>
        {subpath ? (
          <Tooltip content={tr("返回上级目录", "Go to parent folder")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ws-crumb-up"
              aria-label={tr("返回上级目录", "Go to parent folder")}
              onClick={() => setSubpath(parentSubpath)}
            >
              <SidebarArrowLeftGlyph />
            </button>
          )} />
        ) : (
          <Tooltip content={tr("已在根目录", "Already at root folder")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-ws-crumb-up"
              aria-label={tr("已在根目录", "Already at root folder")}
              disabled
            >
              <SidebarArrowLeftGlyph />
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
              {tr("根目录", "Root")}
            </button>
          ) : (
            <span className="pp-ws-crumb-current">{tr("根目录", "Root")}</span>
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

      <div ref={localListScrollRef} className="pp-ws-list-scroll">
        {!listing && loading ? (
          <div className="pp-ws-empty">
            <p className="pp-ws-empty-desc">{tr("正在读取目录…", "Loading folder…")}</p>
          </div>
        ) : !listing || !listing.exists ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">{tr("目录尚未创建", "Folder not created yet")}</div>
            <p className="pp-ws-empty-desc">{tr("开始对话或推进任务后，产生的文件会同步到这里。", "Files generated once you start chatting or working on tasks will sync here.")}</p>
          </div>
        ) : listing.entries.length === 0 ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-icon" aria-hidden="true">
              <FolderRowIcon />
            </div>
            <div className="pp-ws-empty-title">
              {subpath ? tr("此文件夹为空", "This folder is empty") : tr("暂无文件", "No files yet")}
            </div>
            <p className="pp-ws-empty-desc">
              {subpath
                ? tr("该子目录下没有可见文件。", "There are no visible files in this subfolder.")
                : tr("生成、编辑或渲染的代码、素材和成品会实时出现在这里。", "Generated, edited, or rendered code, assets, and outputs will appear here in real time.")}
            </p>
            <div className="pp-ws-empty-actions">
              <Button variant="glass" size="small" onClick={() => { void revealInFinder(subpath || undefined); }}>
                {revealInFileManagerLabel()}
              </Button>
              {!subpath && sharedEntries.length > 0 && (
                <Button variant="text" size="small" onClick={() => selectFileFilter("all")}>
                  {tr(
                    "查看 {count} 个往来文件 →",
                    sharedEntries.length === 1 ? "View {count} shared file →" : "View {count} shared files →",
                    { count: sharedEntries.length },
                  )}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ul className="pp-ws-file-list" role="list" aria-label={tr("文件列表", "File list")}>
            {listing.entries.map((entry) => {
              const isDir = entry.kind === "dir";
              const previewKind = isDir
                ? undefined
                : detectArtifactPreviewKind({ name: entry.name, mimeType: entry.mimeType });
              const isSelected = isSplitView && !isDir
                && selectedFileTarget?.rootKey === listing.rootKey
                && selectedFileTarget?.relativePath === entry.relativePath;
              const childCount = entry.childCount ?? 0;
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
                          ? tr("{count} 项", childCount === 1 ? "{count} item" : "{count} items", { count: childCount })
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
                        <SidebarFinderGlyph />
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
                        <SidebarChevronRightGlyph />
                      </button>
                    )}
                  </div>
                </li>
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
                  title={tr("{path}\n点击切换目录", "{path}\nClick to switch folder", { path: listing.rootPath })}
                  onClick={() => setRootMenuOpen((v) => !v)}
                >
                  <span className="pp-ws-footer-path-text">{shortenWorkspacePath(listing.rootPath)}</span>
                  <ChevronUpDownGlyph />
                </button>
                {rootMenuOpen && (
                  <div className="pp-ws-root-menu pp-ws-root-menu-up" role="menu" aria-label={tr("切换目录", "Switch folder")}>
                    {listing.roots.map((root) => {
                      const activeRoot = root.rootKey === listing.rootKey;
                      return (
                        <button
                          key={root.rootKey}
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeRoot}
                          className="pp-ws-root-menu-item"
                          data-active={activeRoot || undefined}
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
                            {activeRoot && <span className="pp-ws-root-menu-check" aria-hidden="true">✓</span>}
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
                title={tr(
                  "{path}\n点击在{fm}中打开",
                  isMac ? "{path}\nClick to reveal in {fm}" : "{path}\nClick to open in {fm}",
                  { path: listing.rootPath, fm: fileManagerName() },
                )}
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
              title={showHidden
                ? tr("隐藏系统与点文件", "Hide system and dot files")
                : tr(
                    "显示 {count} 个隐藏项",
                    listing.hiddenCount === 1 ? "Show {count} hidden item" : "Show {count} hidden items",
                    { count: listing.hiddenCount },
                  )}
            >
              {showHidden
                ? tr("隐藏系统项", "Hide hidden")
                : tr("隐藏项 ({count})", "Hidden ({count})", { count: listing.hiddenCount })}
            </button>
          )}
        </footer>
      )}
    </>
  );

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
        {renderFileFilterBar()}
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
                {fileFilter === "all" && hasLocalDirectory && activeRootEntryCount > 0 && (
                  <Button variant="text" size="small" onClick={() => selectFileFilter("local")}>
                    {tr("查看本地目录 ({count}) →", "View Local Folder ({count}) →", { count: activeRootEntryCount })}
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

  const renderSharedPreviewPane = (opts: { compact: boolean; onBack?: () => void }) => {
    const backBtn = opts.onBack
      ? <SidebarInlineBackButton label={tr("返回文件列表", "Back to file list")} onClick={opts.onBack} />
      : undefined;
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
          leadingAction={backBtn}
          scrollScopeKey={tabScrollScopeKey}
          scrollVisible={paneVisible}
          onOpenLink={onOpenLink}
        />
      );
    }
    return (
      <div className="pp-ws-preview-placeholder">
        <div className="pp-ws-empty-title">{tr("选择一个文件预览", "Select a file to preview")}</div>
        <p className="pp-ws-empty-desc">{tr("点击左侧任意文档、图片、视频或交付产物，即可在此直接预览与编辑。", "Click any document, image, video, or artifact on the left to preview and edit it here.")}</p>
      </div>
    );
  };

  // The preview wins over the directory in split mode. A closed preview
  // must not retain its file ID when the user returns to the list.
  const local = fileFilter === "local" && (isSplitView || inlineFileOpen) ? selectedFileTarget : null;
  const shared = fileFilter !== "local" && (isSplitView || inlineSharedOpen) && !inlineDocCreate ? activeSharedEntry : null;
  const file = local ? {
    label: local.name, locator: JSON.stringify({ root: local.rootKey, relativePath: local.relativePath }),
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
          key: JSON.stringify([fileFilter, effectiveRootKey, listing?.subpath]),
          label: tr("文件", "Files"),
        };

  const onBindTabFilesStateRef = useRef(onBindTabFilesState);
  onBindTabFilesStateRef.current = onBindTabFilesState;
  const persistedFilesState = useMemo<SidebarTabFilesState>(() => ({
    fileFilter,
    userPickedFilter: userPickedFileFilter,
    ...(rootKey !== undefined ? { rootKey } : {}),
    subpath,
    showHidden,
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
    subpath,
    showHidden,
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
      void loadFiles();
      onRefreshShared?.();
    },
    reveal: () => {
      void revealInFinder(subpath || undefined);
    },
    reselect: () => {
      setInlineFileOpen(false);
      setInlineSharedOpen(false);
      setInlineDocCreate(false);
      setFallbackArtifact(null);
      onSelectArtifact?.(null);
    },
    escape: () => {
      if (rootMenuOpen) {
        setRootMenuOpen(false);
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
      canReveal: Boolean(listing?.exists),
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
  ]);

  useEffect(() => () => {
    onHandleChange(scopedTabKey, null);
  }, [scopedTabKey, onHandleChange]);

  return (
    <>
      {error && (
        <div className="pp-ws-error-bar" role="alert">
          <span>{error}</span>
          <Tooltip content={tr("关闭提示", "Dismiss alert")} placement="up" renderAnchor={(props) => (
            <button {...props} type="button" onClick={() => setError("")} aria-label={tr("关闭提示", "Dismiss alert")}>×</button>
          )} />
        </div>
      )}
      {fileFilter === "local" ? (
        isSplitView ? (
          <div className="pp-ws-split">
            <div className="pp-ws-split-list">
              {renderLocalFilesListContent()}
            </div>
            <div className="pp-ws-split-preview">
              {selectedFileTarget ? (
                <WorkspaceFilePreview
                  target={selectedFileTarget}
                  scrollScopeKey={tabScrollScopeKey}
                  scrollVisible={paneVisible}
                  onOpenLink={onOpenLink}
                />
              ) : (
                <div className="pp-ws-preview-placeholder">
                  <div className="pp-ws-empty-title">{tr("选择一个文件预览", "Select a file to preview")}</div>
                  <p className="pp-ws-empty-desc">{tr("点击左侧任意文件，即可在此直接预览视频、图片、代码、文档或压缩包。", "Click any file on the left to preview videos, images, code, documents, or archives here.")}</p>
                </div>
              )}
            </div>
          </div>
        ) : inlineFileOpen && selectedFileTarget ? (
          <div className="pp-ws-inline-preview">
            <WorkspaceFilePreview
              compact
              target={selectedFileTarget}
              scrollScopeKey={tabScrollScopeKey}
              scrollVisible={paneVisible}
              leadingAction={(
                <SidebarInlineBackButton
                  label={tr("返回本地目录", "Back to local folder")}
                  onClick={() => setInlineFileOpen(false)}
                />
              )}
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
    </>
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
