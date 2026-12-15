import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { DocumentSidebar, formatRelativeDay, getVisibleDocStatusMeta } from "./DocumentSidebar";
import { revealInFileManagerLabel } from "./runtime-provider-picker";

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

const OFFICE_DOC_EXT_RE = /\.(?:docx?|dotx|docm|rtf|pptx?|ppsx|potx|xlsx?|xlsm|xltx|pages|numbers|key|odt|ods|odp|epub|eml)$/i;

function classifyArtifactCategory(art: Pick<Artifact, "name">, previewKind: ArtifactPreviewKind): SharedFileCategory {
  if (previewKind === "image" || previewKind === "video" || previewKind === "audio") {
    return "media";
  }
  if (
    previewKind === "pdf"
    || previewKind === "docx"
    || previewKind === "rtf"
    || previewKind === "legacy-doc"
    || previewKind === "spreadsheet"
    || previewKind === "presentation"
    || previewKind === "iwork"
    || previewKind === "epub"
    || previewKind === "email"
    || previewKind === "markdown"
    || previewKind === "text"
    || previewKind === "csv"
    || OFFICE_DOC_EXT_RE.test(art.name)
  ) {
    return "doc";
  }
  return "other";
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
}

export function useConversationFilesExtension({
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
}: UseConversationFilesExtensionOptions): ConversationSidebarExtension {
  const [fileFilter, setFileFilter] = useState<FileFilterTab>("all");
  const [rootKey, setRootKey] = useState<string | undefined>(undefined);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [subpath, setSubpath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [inlineFileOpen, setInlineFileOpen] = useState(false);
  const [inlineSharedOpen, setInlineSharedOpen] = useState(() => Boolean(
    active && ((docOpenSeq && activeDocId) || (artifactOpenSeq && activeArtifact)),
  ));
  const [inlineDocCreate, setInlineDocCreate] = useState(false);
  const [selectedFileTarget, setSelectedFileTarget] = useState<WorkspaceFileTarget | null>(null);
  const [selectedSharedKey, setSelectedSharedKey] = useState<string | null>(() => (
    artifactOpenSeq && activeArtifact
      ? `art:${activeArtifact.id}`
      : docOpenSeq && activeDocId
        ? `doc:${activeDocId}`
        : null
  ));
  const [fallbackArtifact, setFallbackArtifact] = useState<AgentArtifactFile | null>(() => (
    artifactOpenSeq && activeArtifact ? activeArtifact : null
  ));
  const [savingArtifactId, setSavingArtifactId] = useState<string | null>(null);
  const userPickedFileFilterRef = useRef(false);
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
  }, [showDocs, documents, resolvedSharedArtifacts]);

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
      setFallbackArtifact(null);
      setInlineFileOpen(false);
      setInlineSharedOpen(false);
      setInlineDocCreate(false);
    }
  }, [targetIdentity]);

  const prevDocOpenSeqRef = useRef(docOpenSeq ?? 0);
  useEffect(() => {
    const seq = docOpenSeq ?? 0;
    if (seq !== prevDocOpenSeqRef.current) {
      prevDocOpenSeqRef.current = seq;
      if (activeDocId) {
        userPickedFileFilterRef.current = true;
        setInlineDocCreate(false);
        setInlineFileOpen(false);
        setFallbackArtifact(null);
        setFileFilter((curr) => (curr === "all" || curr === "doc" ? curr : "all"));
        setSelectedSharedKey(`doc:${activeDocId}`);
        setInlineSharedOpen(true);
      }
    }
  }, [docOpenSeq, activeDocId]);

  const prevArtifactOpenSeqRef = useRef(artifactOpenSeq ?? 0);
  useEffect(() => {
    const seq = artifactOpenSeq ?? 0;
    if (seq !== prevArtifactOpenSeqRef.current) {
      prevArtifactOpenSeqRef.current = seq;
      if (activeArtifact) {
        userPickedFileFilterRef.current = true;
        setInlineDocCreate(false);
        setInlineFileOpen(false);
        const previewKind = detectArtifactPreviewKind(activeArtifact);
        const category = classifyArtifactCategory(activeArtifact, previewKind);
        setFileFilter((curr) => (curr === "all" || curr === category ? curr : "all"));
        setFallbackArtifact(activeArtifact);
        setSelectedSharedKey(`art:${activeArtifact.id}`);
        setInlineSharedOpen(true);
      }
    }
  }, [artifactOpenSeq, activeArtifact]);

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
          category: classifyArtifactCategory(fallbackArtifact, previewKind),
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
      {showDocs && fileFilter !== "local" && (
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
              <SidebarArrowLeftGlyph />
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
              const previewKind = isDir
                ? undefined
                : detectArtifactPreviewKind({ name: entry.name, mimeType: entry.mimeType });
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
                {showDocs && (fileFilter === "all" || fileFilter === "doc") && (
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
                          <SidebarChevronRightGlyph />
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

  const renderSharedPreviewPane = (opts: { compact: boolean; onBack?: () => void }) => {
    const backBtn = opts.onBack
      ? <SidebarInlineBackButton label="返回文件列表" onClick={opts.onBack} />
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

  return {
    id: "files",
    label: "文件",
    badge: sharedEntries.length,
    onReselect: () => {
      setInlineFileOpen(false);
      setInlineSharedOpen(false);
      setInlineDocCreate(false);
      setFallbackArtifact(null);
      onSelectArtifact?.(null);
    },
    onEscape: () => {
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
    renderHeaderActions: ({ usesExternalHeader }) => (
      <>
        <Tooltip content="刷新" placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
            aria-label="刷新文件"
            onClick={() => {
              void loadFiles();
              onRefreshShared?.();
            }}
          >
            <SidebarRefreshGlyph spinning={loading} />
          </button>
        )} />
        <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
            aria-label={revealInFileManagerLabel()}
            disabled={!listing?.exists}
            onClick={() => { void revealInFinder(subpath || undefined); }}
          >
            <SidebarFinderGlyph />
          </button>
        )} />
      </>
    ),
    renderContent: () => (
      <>
        {error && (
          <div className="pp-ws-error-bar" role="alert">
            <span>{error}</span>
            <Tooltip content="关闭提示" placement="up" renderAnchor={(props) => (
              <button {...props} type="button" onClick={() => setError("")} aria-label="关闭提示">×</button>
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
                leadingAction={(
                  <SidebarInlineBackButton
                    label="返回本地目录"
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
    ),
  };
}
