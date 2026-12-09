import { invoke } from "@tauri-apps/api/core";
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile, Artifact, MatterDocument, WorkspaceFileEntry, WorkspaceFilesListing,
} from "../../packages/agent/protocol.ts";
import { AgentArtifactPreview, FileTypeIcon, WorkspaceFilePreview } from "./AgentArtifactPreview";
import type { WorkspaceFileTarget } from "./agent-image";
import {
  detectArtifactPreviewKind, formatArtifactDetails, formatArtifactSize,
} from "./artifact-preview-model";
import { DocumentSidebar, formatRelativeDay } from "./DocumentSidebar";

export type WorkspaceSidebarTab = "files" | "artifacts" | "docs";

export interface WorkspaceSidebarProps {
  scope: "agent" | "matter";
  agentId?: string;
  taskId?: string;
  contextLabel: string;
  artifacts: Artifact[];
  documents: MatterDocument[];
  activeDocId: string | null;
  agentsById: Map<string, AgentProfile>;
  defaultChannelId?: string;
  defaultRootTaskId?: string;
  refreshToken?: string | number;
  activeTab?: WorkspaceSidebarTab;
  onTabChange?: (tab: WorkspaceSidebarTab) => void;
  embedded?: boolean;
  showDocsTab?: boolean;
  width?: number;
  onWidthChange?: (nextWidth: number) => void;
  onResetWidth?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onSelectDoc: (docId: string) => void;
  onDocumentChanged: (doc: MatterDocument) => Promise<void> | void;
  onPreviewArtifact: (artifact: Artifact) => void;
  onClose?: () => void;
  onOpenLink: (url: string) => void;
}

const SPLIT_PREVIEW_MIN_WIDTH = 660;

function shortenWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const homeShort = trimmed.replace(/^\/Users\/[^/]+/, "~");
  if (homeShort.length <= 40) return homeShort;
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
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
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
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.5A1.4 1.4 0 0 1 3.6 3.1h2.7l1.3 1.3h4.8a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.5Z" />
    </svg>
  );
}

function ExpandFullscreenGlyph({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.4 2.8v3.6H2.8M9.6 13.2V9.6h3.6M2.8 2.8l3.6 3.6M13.2 13.2l-3.6-3.6" />
    </svg>
  ) : (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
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

function ChevronDownGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m4.5 6.4 3.5 3.6 3.5-3.6" />
    </svg>
  );
}

export function WorkspaceSidebar({
  scope,
  agentId,
  taskId,
  contextLabel,
  artifacts,
  documents,
  activeDocId,
  agentsById,
  defaultChannelId,
  defaultRootTaskId,
  refreshToken,
  activeTab: controlledTab,
  onTabChange,
  embedded = false,
  showDocsTab = true,
  width,
  onWidthChange,
  onResetWidth,
  fullscreen = false,
  onToggleFullscreen,
  onSelectDoc,
  onDocumentChanged,
  onPreviewArtifact,
  onClose,
  onOpenLink,
}: WorkspaceSidebarProps) {
  const [uncontrolledTab, setUncontrolledTab] = useState<WorkspaceSidebarTab>("files");
  const tab = controlledTab ?? uncontrolledTab;
  const setTab = useCallback((next: WorkspaceSidebarTab) => {
    if (onTabChange) onTabChange(next);
    else setUncontrolledTab(next);
  }, [onTabChange]);

  const [rootKey, setRootKey] = useState<string | undefined>(undefined);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [subpath, setSubpath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [modalFileTarget, setModalFileTarget] = useState<WorkspaceFileTarget | null>(null);
  const [selectedFileTarget, setSelectedFileTarget] = useState<WorkspaceFileTarget | null>(null);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [savingArtifactId, setSavingArtifactId] = useState<string | null>(null);
  const [draggingResize, setDraggingResize] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number>(width ?? 340);

  const asideRef = useRef<HTMLElement>(null);
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    const el = asideRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) setPanelWidth(Math.round(rect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isSplitView = Boolean(fullscreen || panelWidth >= SPLIT_PREVIEW_MIN_WIDTH);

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
    if (!fullscreen || !onToggleFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || rootMenuOpen || modalFileTarget) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      e.stopPropagation();
      onToggleFullscreen();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [fullscreen, onToggleFullscreen, rootMenuOpen, modalFileTarget]);

  const targetIdentity = `${scope}:${agentId ?? ""}:${taskId ?? ""}`;
  const prevTargetRef = useRef(targetIdentity);
  useEffect(() => {
    if (prevTargetRef.current !== targetIdentity) {
      prevTargetRef.current = targetIdentity;
      setRootKey(undefined);
      setRootMenuOpen(false);
      setSubpath("");
      setShowHidden(false);
      setError("");
      setListing(null);
      setSelectedFileTarget(null);
      setSelectedArtifactId(null);
      setModalFileTarget(null);
    }
  }, [targetIdentity]);

  const loadFiles = useCallback(async (opts?: {
    overrideRootKey?: string;
    overrideSubpath?: string;
    overrideShowHidden?: boolean;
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
        void loadFiles({ overrideRootKey: effectiveRootKey, overrideSubpath: "", overrideShowHidden: effectiveShowHidden });
        return;
      }
      setError(errorText(failure, "读取工作区文件失败。"));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [scope, agentId, taskId, rootKey, subpath, showHidden]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles, refreshToken]);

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

  // Auto-select first file when in split preview mode so the right preview pane feels alive immediately
  useEffect(() => {
    if (!isSplitView || tab !== "files" || !listing) return;
    const files = listing.entries.filter((e) => e.kind === "file");
    if (files.length === 0) return;
    const stillVisible = selectedFileTarget
      && selectedFileTarget.rootKey === listing.rootKey
      && files.some((f) => f.relativePath === selectedFileTarget.relativePath);
    if (!stillVisible) {
      setSelectedFileTarget(entryToTarget(files[0]!));
    }
  }, [isSplitView, tab, listing, selectedFileTarget, entryToTarget]);

  useEffect(() => {
    if (!isSplitView || tab !== "artifacts") return;
    if (artifacts.length === 0) {
      setSelectedArtifactId(null);
      return;
    }
    if (!selectedArtifactId || !artifacts.some((a) => a.id === selectedArtifactId)) {
      setSelectedArtifactId(artifacts[0]!.id);
    }
  }, [isSplitView, tab, artifacts, selectedArtifactId]);

  // When transitioning into split view while a modal was open, promote it seamlessly to inline preview
  useEffect(() => {
    if (isSplitView && modalFileTarget) {
      setSelectedFileTarget(modalFileTarget);
      setModalFileTarget(null);
    }
  }, [isSplitView, modalFileTarget]);

  const selectedArtifact = useMemo(
    () => artifacts.find((a) => a.id === selectedArtifactId) ?? artifacts[0] ?? null,
    [artifacts, selectedArtifactId],
  );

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
      return;
    }
    const target = entryToTarget(entry);
    if (isSplitView) {
      setSelectedFileTarget(target);
    } else {
      setSelectedFileTarget(target);
      setModalFileTarget(target);
    }
  }, [entryToTarget, isSplitView]);

  const handleArtifactClick = useCallback((art: Artifact) => {
    setSelectedArtifactId(art.id);
    if (!isSplitView) {
      onPreviewArtifact(art);
    }
  }, [isSplitView, onPreviewArtifact]);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!onWidthChange || fullscreen) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const currentWidth = asideRef.current?.getBoundingClientRect().width ?? width ?? 340;
    dragStateRef.current = { startX: e.clientX, startWidth: currentWidth };
    setDraggingResize(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onWidthChange, fullscreen, width]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || !onWidthChange) return;
    const delta = drag.startX - e.clientX;
    const maxW = Math.max(420, Math.min(960, Math.round(window.innerWidth * 0.72)));
    const next = Math.round(Math.max(260, Math.min(maxW, drag.startWidth + delta)));
    onWidthChange(next);
  }, [onWidthChange]);

  const finishResizeDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current) return;
    dragStateRef.current = null;
    setDraggingResize(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  useEffect(() => () => {
    if (dragStateRef.current) {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, []);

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

  const activeRootLabel = listing?.rootLabel || (scope === "matter" ? "任务工作区" : `${contextLabel} 工作区`);
  const hasMultipleRoots = Boolean(listing && listing.roots.length > 1);
  const canResize = Boolean(onWidthChange && !fullscreen && !embedded);

  const renderFilesListContent = () => (
    <>
      {subpath && (
        <div className="pp-ws-crumb-bar" aria-label="当前路径">
          <button
            type="button"
            className="pp-ws-crumb-up"
            aria-label="返回上级目录"
            title="返回上级目录"
            onClick={() => setSubpath(parentSubpath)}
          >
            ←
          </button>
          <div className="pp-ws-breadcrumbs">
            <button
              type="button"
              className="pp-ws-crumb"
              onClick={() => setSubpath("")}
            >
              根目录
            </button>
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
      )}

      <div className="pp-ws-list-scroll">
        {!listing && loading ? (
          <div className="pp-ws-empty">
            <p className="pp-ws-empty-desc">正在读取工作区目录…</p>
          </div>
        ) : !listing || !listing.exists ? (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">工作区尚未创建</div>
            <p className="pp-ws-empty-desc">开始对话或推进任务后，伙伴产生的文件会实时同步到这里。</p>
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
                : "伙伴在此工作区生成、修改或渲染的文件会显示在这里。"}
            </p>
            <div className="pp-ws-empty-actions">
              <Button variant="glass" size="small" onClick={() => { void revealInFinder(subpath || undefined); }}>
                在访达中打开
              </Button>
              {!subpath && artifacts.length > 0 && (
                <Button variant="text" size="small" onClick={() => setTab("artifacts")}>
                  查看 {artifacts.length} 个交付产物 →
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ul className="pp-ws-file-list" role="list" aria-label="工作区文件列表">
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
                    {isDir && <span className="pp-ws-file-chevron" aria-hidden="true">›</span>}
                  </button>
                  <button
                    type="button"
                    className="pp-ws-row-action"
                    aria-label={`在访达中显示 ${entry.name}`}
                    title="在访达中显示"
                    onClick={(e) => {
                      e.stopPropagation();
                      void revealInFinder(entry.relativePath);
                    }}
                  >
                    <FinderGlyph />
                  </button>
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
          <button
            type="button"
            className="pp-ws-footer-path pp-mono"
            title={`${listing.rootPath}\n点击在访达中打开`}
            onClick={() => { void revealInFinder(subpath || undefined); }}
          >
            {shortenWorkspacePath(listing.rootPath)}
          </button>
          {listing.hiddenCount > 0 && (
            <button
              type="button"
              className="pp-ws-hidden-toggle"
              data-active={showHidden || undefined}
              onClick={() => setShowHidden((v) => !v)}
              title={showHidden ? "隐藏系统与点文件" : `显示 ${listing.hiddenCount} 个隐藏项`}
            >
              {showHidden ? "隐藏系统项" : `显示隐藏项 (${listing.hiddenCount})`}
            </button>
          )}
        </footer>
      )}
    </>
  );

  const renderArtifactsListContent = () => (
    <div className="pp-ws-list-scroll">
      {artifacts.length === 0 ? (
        <div className="pp-ws-empty">
          <div className="pp-ws-empty-title">暂无交付产物</div>
          <p className="pp-ws-empty-desc">
            伙伴正式交付的视频、图片、压缩包与报告会自动汇总在这里。
          </p>
        </div>
      ) : (
        <ul className="pp-ws-file-list" role="list" aria-label="交付产物列表">
          {artifacts.map((art) => {
            const kind = detectArtifactPreviewKind(art);
            const isSelected = isSplitView && selectedArtifact?.id === art.id;
            return (
              <li key={art.id} className="pp-ws-file-row" data-selected={isSelected || undefined}>
                <button
                  type="button"
                  className="pp-ws-file-main"
                  onClick={() => handleArtifactClick(art)}
                  title={`预览 ${art.name}`}
                >
                  <span className="pp-ws-file-icon" data-kind={kind} aria-hidden="true">
                    <FileTypeIcon kind={kind} />
                  </span>
                  <span className="pp-ws-file-copy">
                    <span className="pp-ws-file-name">{art.name}</span>
                    <span className="pp-ws-file-meta">
                      {formatArtifactDetails(art)}
                      {art.createdAt ? ` · ${formatRelativeDay(art.createdAt)}` : ""}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="pp-ws-row-action"
                  aria-label={`保存 ${art.name}`}
                  title="保存文件"
                  disabled={savingArtifactId === art.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    void saveArtifactQuick(art);
                  }}
                >
                  <SaveMiniGlyph />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  return (
    <aside
      ref={asideRef}
      className={`pp-ws-sidebar ${embedded && !fullscreen ? "pp-ws-sidebar-embedded" : ""}`}
      data-fullscreen={fullscreen || undefined}
      data-split={isSplitView || undefined}
      aria-label={`${contextLabel} 工作区侧栏`}
    >
      {canResize && (
        <div
          className="pp-ws-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调节工作区宽度"
          title="拖拽调节宽度，双击恢复默认"
          data-dragging={draggingResize || undefined}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResizeDrag}
          onPointerCancel={finishResizeDrag}
          onDoubleClick={() => onResetWidth?.()}
        />
      )}

      <header className="pp-ws-sidebar-head">
        <div className="pp-ws-sidebar-top">
          <div className="pp-ws-root-picker" ref={rootMenuRef}>
            {hasMultipleRoots && tab === "files" ? (
              <>
                <button
                  type="button"
                  className="pp-ws-root-trigger"
                  aria-haspopup="menu"
                  aria-expanded={rootMenuOpen}
                  title={listing?.rootPath ?? activeRootLabel}
                  onClick={() => setRootMenuOpen((v) => !v)}
                >
                  <span className="pp-ws-root-trigger-label">{activeRootLabel}</span>
                  <ChevronDownGlyph />
                </button>
                {rootMenuOpen && listing && (
                  <div className="pp-ws-root-menu" role="menu" aria-label="切换工作区目录">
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
              <strong className="pp-ws-sidebar-title" title={listing?.rootPath ?? activeRootLabel}>
                {tab === "files" ? activeRootLabel : "工作区"}
              </strong>
            )}
          </div>

          <div className="pp-ws-sidebar-actions">
            <button
              type="button"
              className="pp-ws-icon-btn"
              aria-label="刷新工作区"
              title="刷新"
              onClick={() => { void loadFiles(); }}
            >
              <RefreshGlyph spinning={loading} />
            </button>
            <button
              type="button"
              className="pp-ws-icon-btn"
              aria-label="在访达中打开工作区"
              title="在访达中打开"
              disabled={!listing?.exists}
              onClick={() => { void revealInFinder(subpath || undefined); }}
            >
              <FinderGlyph />
            </button>
            {onToggleFullscreen && (
              <button
                type="button"
                className="pp-ws-icon-btn"
                data-active={fullscreen || undefined}
                aria-pressed={fullscreen}
                aria-label={fullscreen ? "退出全屏" : "全屏展开工作区"}
                title={fullscreen ? "退出全屏 (Esc)" : "全屏展开"}
                onClick={onToggleFullscreen}
              >
                <ExpandFullscreenGlyph expanded={fullscreen} />
              </button>
            )}
            {onClose && !fullscreen && (
              <button
                type="button"
                className="pp-ws-icon-btn"
                aria-label="收起工作区侧栏"
                title="收起"
                onClick={onClose}
              >
                <svg aria-hidden="true" width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
                </svg>
              </button>
            )}
          </div>
        </div>

        <div className="pp-ws-tabs" role="tablist" aria-label="工作区内容分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className="pp-ws-tab"
            onClick={() => setTab("files")}
          >
            <span>文件</span>
            {activeRootEntryCount > 0 && (
              <span className="pp-ws-tab-num">{activeRootEntryCount}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "artifacts"}
            className="pp-ws-tab"
            onClick={() => setTab("artifacts")}
          >
            <span>产物</span>
            {artifacts.length > 0 && (
              <span className="pp-ws-tab-num">{artifacts.length}</span>
            )}
          </button>
          {showDocsTab && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "docs"}
              className="pp-ws-tab"
              onClick={() => setTab("docs")}
            >
              <span>文档</span>
              {documents.length > 0 && (
                <span className="pp-ws-tab-num">{documents.length}</span>
              )}
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="pp-ws-error-bar" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} aria-label="关闭提示">×</button>
        </div>
      )}

      {tab === "files" && (
        isSplitView ? (
          <div className="pp-ws-split">
            <div className="pp-ws-split-list">
              {renderFilesListContent()}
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
        ) : (
          <div className="pp-ws-body">
            {renderFilesListContent()}
          </div>
        )
      )}

      {tab === "artifacts" && (
        isSplitView ? (
          <div className="pp-ws-split">
            <div className="pp-ws-split-list">
              {renderArtifactsListContent()}
            </div>
            <div className="pp-ws-split-preview">
              {selectedArtifact ? (
                <AgentArtifactPreview artifact={selectedArtifact} onOpenLink={onOpenLink} />
              ) : (
                <div className="pp-ws-preview-placeholder">
                  <div className="pp-ws-empty-title">暂无可预览的产物</div>
                  <p className="pp-ws-empty-desc">伙伴交付的产物会显示在左侧列表，点击可在此直接预览。</p>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="pp-ws-body">
            {renderArtifactsListContent()}
          </div>
        )
      )}

      {showDocsTab && tab === "docs" && (
        <div className="pp-ws-doc-wrap">
          <DocumentSidebar
            embedded
            documents={documents}
            activeDocId={activeDocId}
            agentsById={agentsById}
            defaultChannelId={defaultChannelId}
            defaultRootTaskId={defaultRootTaskId}
            onSelectDoc={onSelectDoc}
            onDocumentChanged={onDocumentChanged}
            onOpenLink={onOpenLink}
          />
        </div>
      )}

      {modalFileTarget && !isSplitView && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={modalFileTarget.name}
          onCancel={() => setModalFileTarget(null)}
          actions={<Button variant="filled" onClick={() => setModalFileTarget(null)}>关闭</Button>}
        >
          <WorkspaceFilePreview target={modalFileTarget} onOpenLink={onOpenLink} />
        </Modal>
      )}
    </aside>
  );
}
