import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile, Artifact, MatterDocument, WorkspaceFileEntry, WorkspaceFilesListing,
} from "../../packages/agent/protocol.ts";
import { FileTypeIcon, WorkspaceFilePreview } from "./AgentArtifactPreview";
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
  onSelectDoc: (docId: string) => void;
  onDocumentChanged: (doc: MatterDocument) => Promise<void> | void;
  onPreviewArtifact: (artifact: Artifact) => void;
  onClose?: () => void;
  onOpenLink: (url: string) => void;
}

function shortenWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const homeShort = trimmed.replace(/^\/Users\/[^/]+/, "~");
  if (homeShort.length <= 42) return homeShort;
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
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 18 18" fill="none"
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
      width="14"
      height="14"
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
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.5A1.4 1.4 0 0 1 3.6 3.1h2.7l1.3 1.3h4.8a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.5Z" />
    </svg>
  );
}

function SaveMiniGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2.4v7.2m-2.8-2.8L8 9.6l2.8-2.8M2.8 10.8v1.7a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.7" />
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
  const [subpath, setSubpath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<WorkspaceFilesListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [previewTarget, setPreviewTarget] = useState<WorkspaceFileTarget | null>(null);
  const [savingArtifactId, setSavingArtifactId] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const targetIdentity = `${scope}:${agentId ?? ""}:${taskId ?? ""}`;
  const prevTargetRef = useRef(targetIdentity);
  useEffect(() => {
    if (prevTargetRef.current !== targetIdentity) {
      prevTargetRef.current = targetIdentity;
      setRootKey(undefined);
      setSubpath("");
      setShowHidden(false);
      setError("");
      setListing(null);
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
      // If a navigated subfolder was removed on disk, recover cleanly to root.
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
    setPreviewTarget({
      scope,
      ...(agentId ? { agentId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(effectiveRootKey ? { rootKey: effectiveRootKey } : {}),
      relativePath: entry.relativePath,
      name: entry.name,
      mimeType: entry.mimeType,
      size: entry.size,
      updatedAt: entry.updatedAt,
    });
  }, [scope, agentId, taskId, effectiveRootKey]);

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

  return (
    <aside
      className={`pp-ws-sidebar ${embedded ? "pp-ws-sidebar-embedded" : ""}`}
      aria-label={`${contextLabel} 工作区侧栏`}
    >
        <header className="pp-ws-sidebar-head">
          <div className="pp-ws-sidebar-top">
            <div className="pp-ws-sidebar-title-group">
              <strong className="pp-ws-sidebar-title">工作区</strong>
              <span className="pp-ws-sidebar-sub" title={contextLabel}>{contextLabel}</span>
            </div>
            <div className="pp-ws-sidebar-actions">
              <button
                type="button"
                className="pp-ws-icon-btn"
                aria-label="刷新工作区"
                title="刷新工作区"
                onClick={() => { void loadFiles(); }}
              >
                <RefreshGlyph spinning={loading} />
              </button>
              <button
                type="button"
                className="pp-ws-icon-btn"
                aria-label="在访达中打开工作区"
                title="在访达中打开工作区"
                disabled={!listing?.exists}
                onClick={() => { void revealInFinder(subpath || undefined); }}
              >
                <FinderGlyph />
              </button>
              {onClose && (
                <button
                  type="button"
                  className="pp-ws-icon-btn"
                  aria-label="收起工作区侧栏"
                  title="收起工作区侧栏"
                  onClick={onClose}
                >
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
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
                <span className="pp-ws-tab-count">{activeRootEntryCount}</span>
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
                <span className="pp-ws-tab-count">{artifacts.length}</span>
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
                  <span className="pp-ws-tab-count">{documents.length}</span>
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
          <div className="pp-ws-body">
            {listing && listing.roots.length > 1 && (
              <div className="pp-ws-roots-strip" role="radiogroup" aria-label="切换工作目录">
                {listing.roots.map((root) => {
                  const active = root.rootKey === listing.rootKey;
                  return (
                    <button
                      key={root.rootKey}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className="pp-ws-root-chip"
                      data-active={active || undefined}
                      title={root.path}
                      onClick={() => {
                        setRootKey(root.rootKey);
                        setSubpath("");
                      }}
                    >
                      <span>{root.label}</span>
                      {root.entryCount > 0 && (
                        <span className="pp-ws-root-chip-count">{root.entryCount}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="pp-ws-pathbar">
              {subpath ? (
                <div className="pp-ws-breadcrumbs" aria-label="当前路径">
                  <button
                    type="button"
                    className="pp-ws-crumb-up"
                    aria-label="返回上级目录"
                    title="返回上级目录"
                    onClick={() => setSubpath(parentSubpath)}
                  >
                    ←
                  </button>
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
              ) : (
                <span className="pp-ws-path-label pp-mono" title={listing?.rootPath ?? ""}>
                  {listing?.rootPath ? shortenWorkspacePath(listing.rootPath) : "正在读取工作区…"}
                </span>
              )}

              {listing && listing.hiddenCount > 0 && (
                <button
                  type="button"
                  className="pp-ws-hidden-toggle"
                  data-active={showHidden || undefined}
                  onClick={() => setShowHidden((v) => !v)}
                  title={showHidden ? "隐藏系统与点文件" : `显示 ${listing.hiddenCount} 个隐藏项`}
                >
                  {showHidden ? "隐藏系统项" : `+${listing.hiddenCount} 隐藏项`}
                </button>
              )}
            </div>

            <div className="pp-ws-list-scroll">
              {!listing && loading ? (
                <div className="pp-ws-empty">
                  <p className="pp-ws-empty-desc">正在读取工作区目录…</p>
                </div>
              ) : !listing || !listing.exists ? (
                <div className="pp-ws-empty">
                  <div className="pp-ws-empty-title">工作区目录尚未创建</div>
                  <p className="pp-ws-empty-desc">开始对话或推进任务后，伙伴会自动在此工作区读写文件。</p>
                </div>
              ) : listing.entries.length === 0 ? (
                <div className="pp-ws-empty">
                  <div className="pp-ws-empty-icon" aria-hidden="true">
                    <FolderRowIcon />
                  </div>
                  <div className="pp-ws-empty-title">
                    {subpath ? "此文件夹为空" : "工作区暂无文件"}
                  </div>
                  <p className="pp-ws-empty-desc">
                    {subpath
                      ? "该子目录下目前没有可见文件。"
                      : "伙伴在工作区中生成、编辑或渲染的代码、文档与素材都会实时出现在这里。"}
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
                    return (
                      <li key={entry.relativePath} className="pp-ws-file-row">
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
          </div>
        )}

        {tab === "artifacts" && (
          <div className="pp-ws-body">
            <div className="pp-ws-list-scroll">
              {artifacts.length === 0 ? (
                <div className="pp-ws-empty">
                  <div className="pp-ws-empty-title">暂无交付产物</div>
                  <p className="pp-ws-empty-desc">
                    伙伴通过对话或任务正式交付的视频、图片、压缩包、报告等文件会自动汇总在这里。
                  </p>
                </div>
              ) : (
                <ul className="pp-ws-file-list" role="list" aria-label="交付产物列表">
                  {artifacts.map((art) => {
                    const kind = detectArtifactPreviewKind(art);
                    return (
                      <li key={art.id} className="pp-ws-file-row">
                        <button
                          type="button"
                          className="pp-ws-file-main"
                          onClick={() => onPreviewArtifact(art)}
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
          </div>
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

        {previewTarget && (
          <Modal
            open
            className="agent-form-modal agent-preview-modal"
            title={previewTarget.name}
            onCancel={() => setPreviewTarget(null)}
            actions={<Button variant="filled" onClick={() => setPreviewTarget(null)}>关闭</Button>}
          >
            <WorkspaceFilePreview target={previewTarget} onOpenLink={onOpenLink} />
          </Modal>
        )}
      </aside>
  );
}
