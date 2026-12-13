import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  ProjectWikiDocument,
  ProjectWikiNode,
  ProjectWikiTreeResult,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import { AgentMarkdown } from "./AgentMarkdown";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import "./project-wiki.css";

export interface ProjectWikiRevealRequest {
  projectId: string;
  rootKey?: string;
  relativePath: string;
  nonce: number;
}

const WIKI_LINK_SCHEME = "keyline-wiki://";

const STARTER_TEMPLATES = [
  {
    label: "架构与技术栈",
    filename: "architecture.md",
    content: (projectName: string) =>
      `# ${projectName} · 架构与技术栈\n\n## 核心模块\n- 待补充\n\n## 技术栈与依赖\n- 待补充\n\n## 关键约定\n- 待补充\n`,
  },
  {
    label: "决策记录 (ADR)",
    filename: "decisions.md",
    content: (projectName: string) =>
      `# ${projectName} · 关键决策记录\n\n## ${new Date().toISOString().slice(0, 10)} 初始记录\n- **背景**：\n- **决策**：\n- **原因与取舍**：\n`,
  },
  {
    label: "产品与需求",
    filename: "product.md",
    content: (projectName: string) =>
      `# ${projectName} · 产品与需求\n\n## 目标用户与核心场景\n- 待补充\n\n## 里程碑与优先级\n- 待补充\n`,
  },
] as const;

function stripFrontmatterForRender(raw: string): string {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return raw;
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return match ? raw.slice(match[0].length) : raw;
}

/**
 * Converts Obsidian-style `[[path|Label]]` or `[[Target]]` outside fenced/inline code
 * into clickable internal markdown links intercepted by `ProjectWikiView`.
 */
export function preprocessWikiLinks(markdown: string): string {
  const lines = markdown.split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*(`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // Split by inline code spans so we don't rewrite `[[...]]` inside backticks
      const parts = line.split(/(`[^`]*`)/g);
      return parts
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          return part.replace(/\[\[([^[\]|]+?)(?:\|([^[\]]+?))?\]\]/g, (_m, rawTarget: string, rawAlias?: string) => {
            const target = rawTarget.trim();
            if (!target) return _m;
            const label = (rawAlias ?? target.replace(/^wiki\//i, "").replace(/\.md$/i, "")).trim();
            return `[${label}](${WIKI_LINK_SCHEME}${encodeURIComponent(target)})`;
          });
        })
        .join("");
    })
    .join("\n");
}

function flattenWikiFileNodes(nodes: ProjectWikiNode[]): ProjectWikiNode[] {
  const out: ProjectWikiNode[] = [];
  const walk = (list: ProjectWikiNode[]) => {
    for (const node of list) {
      if (node.kind === "file") out.push(node);
      if (node.children?.length) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function filterTreeNodes(nodes: ProjectWikiNode[], query: string): ProjectWikiNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: ProjectWikiNode[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      const hay = `${node.title ?? ""} ${node.name} ${node.relativePath}`.toLowerCase();
      if (hay.includes(q)) out.push(node);
    } else {
      const filteredChildren = filterTreeNodes(node.children ?? [], q);
      const dirMatches = node.name.toLowerCase().includes(q);
      if (dirMatches || filteredChildren.length > 0) {
        out.push({
          ...node,
          children: dirMatches ? (node.children ?? []) : filteredChildren,
        });
      }
    }
  }
  return out;
}

function formatUpdatedLabel(ms?: number): string {
  if (!ms) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return "";
  }
}

function shortenPathTail(fullPath: string): string {
  const homeShort = fullPath.replace(/^\/Users\/[^/]+/, "~");
  const segs = homeShort.split("/").filter(Boolean);
  if (segs.length <= 3) return homeShort;
  return `${segs[0]}/…/${segs.slice(-2).join("/")}`;
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

export function ProjectWikiView({
  project,
  revealRequest,
  onConsumeRevealRequest,
  onOpenLink,
  onEditProject,
  onBootstrapProject,
  onCreateTaskFromDoc,
  onProjectsChanged,
}: {
  project: TaskProject;
  revealRequest?: ProjectWikiRevealRequest | null;
  onConsumeRevealRequest?: () => void;
  onOpenLink: (url: string) => void;
  onEditProject?: (project: TaskProject) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onCreateTaskFromDoc?: (opts: { projectId: string; initialText: string }) => void;
  onProjectsChanged?: () => void;
}) {
  const [tree, setTree] = useState<ProjectWikiTreeResult | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeQuery, setTreeQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [treeOpen, setTreeOpen] = useState(true);

  const [activeSelection, setActiveSelection] = useState<{ rootKey: string; relativePath: string }>({
    rootKey: "wiki",
    relativePath: "AGENTS.md",
  });
  const [doc, setDoc] = useState<ProjectWikiDocument | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [viewMode, setViewMode] = useState<"read" | "edit" | "split">("read");
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusNote, setStatusNote] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);
  const [missingWikiTarget, setMissingWikiTarget] = useState<string | null>(null);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{ rootKey: string; relativePath: string } | null>(null);

  const [inlineAction, setInlineAction] = useState<
    | null
    | { kind: "new_file"; parentDir: string; value: string }
    | { kind: "new_folder"; parentDir: string; value: string }
    | { kind: "rename"; fromPath: string; value: string }
  >(null);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [promotingDocId, setPromotingDocId] = useState<string | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  const isDirty = Boolean(doc && !doc.readonly && draftContent !== doc.content);

  const loadTree = useCallback(async () => {
    setTreeLoading(true);
    try {
      const next = await invoke<ProjectWikiTreeResult>("agent_workspace_rpc", {
        method: "project_wiki_tree",
        args: { projectId: project.id },
      });
      setTree(next);
      return next;
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "无法加载项目资料库") });
      return null;
    } finally {
      setTreeLoading(false);
    }
  }, [project.id]);

  const loadDoc = useCallback(async (rootKey: string, relativePath: string, opts?: { enterEdit?: boolean }) => {
    setDocLoading(true);
    setMissingWikiTarget(null);
    setPendingSwitchTarget(null);
    try {
      const loaded = await invoke<ProjectWikiDocument>("agent_workspace_rpc", {
        method: "project_wiki_read",
        args: { projectId: project.id, rootKey, relativePath },
      });
      setDoc(loaded);
      setDraftContent(loaded.content);
      setActiveSelection({ rootKey: loaded.rootKey, relativePath: loaded.relativePath });
      if (loaded.readonly) {
        setViewMode("read");
      } else if (opts?.enterEdit) {
        setViewMode("edit");
      }
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "无法读取该文档") });
    } finally {
      setDocLoading(false);
    }
  }, [project.id]);

  // Reset and load tree + AGENTS.md when project changes
  useEffect(() => {
    setDoc(null);
    setDraftContent("");
    setViewMode("read");
    setStatusNote(null);
    setInlineAction(null);
    setConfirmDeletePath(null);
    setMissingWikiTarget(null);
    setPendingSwitchTarget(null);
    setTreeQuery("");
    const targetRoot = revealRequest?.projectId === project.id ? (revealRequest.rootKey ?? "wiki") : "wiki";
    const targetPath = revealRequest?.projectId === project.id ? revealRequest.relativePath : "AGENTS.md";
    void loadTree().then(() => loadDoc(targetRoot, targetPath));
    if (revealRequest?.projectId === project.id) {
      onConsumeRevealRequest?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Handle subsequent reveal requests for the same project (e.g. from ⌘K search)
  useEffect(() => {
    if (!revealRequest || revealRequest.projectId !== project.id) return;
    void loadTree().then(() =>
      loadDoc(revealRequest.rootKey ?? "wiki", revealRequest.relativePath),
    );
    onConsumeRevealRequest?.();
  }, [revealRequest?.nonce, revealRequest?.projectId, revealRequest?.relativePath, revealRequest?.rootKey, project.id, loadTree, loadDoc, onConsumeRevealRequest]);

  useEffect(() => {
    if (inlineAction) {
      requestAnimationFrame(() => inlineInputRef.current?.focus());
    }
  }, [inlineAction?.kind, inlineAction?.kind === "rename" ? inlineAction.fromPath : ""]);

  useEffect(() => {
    if (!statusNote) return;
    const timer = window.setTimeout(() => setStatusNote(null), 3200);
    return () => window.clearTimeout(timer);
  }, [statusNote]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!doc || doc.readonly || saving) return false;
    setSaving(true);
    try {
      const saved = await invoke<ProjectWikiDocument>("agent_workspace_rpc", {
        method: "project_wiki_write",
        args: {
          projectId: project.id,
          relativePath: doc.relativePath,
          content: draftContent,
        },
      });
      setDoc(saved);
      setDraftContent(saved.content);
      setStatusNote({ tone: "ok", text: `已保存 ${saved.relativePath}` });
      void loadTree();
      return true;
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "保存失败") });
      return false;
    } finally {
      setSaving(false);
    }
  }, [doc, draftContent, loadTree, project.id, saving]);

  // ⌘S / Ctrl+S shortcut to save current document
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (doc && !doc.readonly && (viewMode === "edit" || viewMode === "split")) {
          event.preventDefault();
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [doc, handleSave, viewMode]);

  const requestSelectDoc = useCallback((rootKey: string, relativePath: string) => {
    if (activeSelection.rootKey === rootKey && activeSelection.relativePath === relativePath && doc) {
      return;
    }
    if (isDirty) {
      setPendingSwitchTarget({ rootKey, relativePath });
      return;
    }
    void loadDoc(rootKey, relativePath);
  }, [activeSelection.relativePath, activeSelection.rootKey, doc, isDirty, loadDoc]);

  const allWikiFiles = useMemo(
    () => (tree ? flattenWikiFileNodes(tree.wikiNodes) : []),
    [tree],
  );

  const filteredWikiNodes = useMemo(
    () => (tree ? filterTreeNodes(tree.wikiNodes, treeQuery) : []),
    [tree, treeQuery],
  );

  const resolveWikiLinkTarget = useCallback((rawTarget: string): { rootKey: string; relativePath: string } | null => {
    const clean = rawTarget.trim().replace(/^\.\//, "");
    const lower = clean.toLowerCase();
    const lowerNoExt = lower.replace(/\.md$/i, "");
    if (lower === "agents.md" || lowerNoExt === "agents") {
      return { rootKey: "wiki", relativePath: "AGENTS.md" };
    }
    for (const file of allWikiFiles) {
      const relLower = file.relativePath.toLowerCase();
      const relNoExt = relLower.replace(/\.md$/i, "");
      const nameNoExt = file.name.toLowerCase().replace(/\.md$/i, "");
      const titleLower = (file.title ?? "").toLowerCase();
      if (
        relLower === lower
        || relNoExt === lowerNoExt
        || nameNoExt === lowerNoExt
        || (titleLower && titleLower === lowerNoExt)
      ) {
        return { rootKey: file.rootKey, relativePath: file.relativePath };
      }
    }
    return null;
  }, [allWikiFiles]);

  const handleMarkdownLink = useCallback((href: string) => {
    if (href.startsWith(WIKI_LINK_SCHEME)) {
      const target = decodeURIComponent(href.slice(WIKI_LINK_SCHEME.length));
      const matched = resolveWikiLinkTarget(target);
      if (matched) {
        requestSelectDoc(matched.rootKey, matched.relativePath);
      } else {
        setMissingWikiTarget(target);
      }
      return;
    }
    // Also intercept relative .md links inside Wiki
    if (!/^[a-z]+:\/\//i.test(href) && /\.md(?:$|\?|#)/i.test(href)) {
      const cleanHref = href.split(/[?#]/)[0] ?? href;
      const matched = resolveWikiLinkTarget(cleanHref);
      if (matched) {
        requestSelectDoc(matched.rootKey, matched.relativePath);
        return;
      }
    }
    onOpenLink(href);
  }, [onOpenLink, requestSelectDoc, resolveWikiLinkTarget]);

  const defaultCreateDir = tree?.defaultCreatePrefix ?? "wiki";

  const createNewDoc = useCallback(async (rawName: string, contentOverride?: string) => {
    let trimmed = rawName.trim().replace(/^\/+/, "");
    if (!trimmed) return;
    if (!/\.[a-z0-9]+$/i.test(trimmed)) {
      trimmed = `${trimmed}.md`;
    }
    const relPath = trimmed.includes("/") || !defaultCreateDir
      ? trimmed
      : `${defaultCreateDir}/${trimmed}`;
    const heading = relPath.split("/").pop()?.replace(/\.md$/i, "") || "新文档";
    const initialBody = contentOverride ?? `# ${heading}\n\n`;
    try {
      const created = await invoke<ProjectWikiDocument>("agent_workspace_rpc", {
        method: "project_wiki_write",
        args: { projectId: project.id, relativePath: relPath, content: initialBody },
      });
      setInlineAction(null);
      setMissingWikiTarget(null);
      await loadTree();
      setDoc(created);
      setDraftContent(created.content);
      setActiveSelection({ rootKey: "wiki", relativePath: created.relativePath });
      setViewMode("edit");
      setStatusNote({ tone: "ok", text: `已创建 ${created.relativePath}` });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "创建文档失败") });
    }
  }, [defaultCreateDir, loadTree, project.id]);

  const submitInlineAction = async () => {
    if (!inlineAction) return;
    const raw = inlineAction.value.trim();
    if (!raw) {
      setInlineAction(null);
      return;
    }
    if (inlineAction.kind === "new_file") {
      const target = inlineAction.parentDir && !raw.includes("/")
        ? `${inlineAction.parentDir}/${raw}`
        : raw;
      await createNewDoc(target);
      return;
    }
    if (inlineAction.kind === "new_folder") {
      const relPath = raw.includes("/") || !inlineAction.parentDir
        ? raw
        : `${inlineAction.parentDir}/${raw}`;
      try {
        await invoke("agent_workspace_rpc", {
          method: "project_wiki_mkdir",
          args: { projectId: project.id, relativePath: relPath },
        });
        setInlineAction(null);
        await loadTree();
        setStatusNote({ tone: "ok", text: `已创建文件夹 ${relPath}` });
      } catch (err) {
        setStatusNote({ tone: "err", text: errorText(err, "创建文件夹失败") });
      }
      return;
    }
    if (inlineAction.kind === "rename") {
      const fromPath = inlineAction.fromPath;
      let toPath = raw;
      if (!toPath.includes("/") && fromPath.includes("/")) {
        const parent = fromPath.slice(0, fromPath.lastIndexOf("/"));
        toPath = `${parent}/${toPath}`;
      }
      if (fromPath.endsWith(".md") && !/\.[a-z0-9]+$/i.test(toPath)) {
        toPath = `${toPath}.md`;
      }
      try {
        const res = await invoke<{ fromPath: string; toPath: string }>("agent_workspace_rpc", {
          method: "project_wiki_rename",
          args: { projectId: project.id, fromPath, toPath },
        });
        setInlineAction(null);
        await loadTree();
        if (activeSelection.rootKey === "wiki" && activeSelection.relativePath === fromPath) {
          await loadDoc("wiki", res.toPath);
        }
        setStatusNote({ tone: "ok", text: `已重命名为 ${res.toPath}` });
      } catch (err) {
        setStatusNote({ tone: "err", text: errorText(err, "重命名失败") });
      }
    }
  };

  const handleDeleteEntry = async (relativePath: string) => {
    try {
      await invoke("agent_workspace_rpc", {
        method: "project_wiki_delete",
        args: { projectId: project.id, relativePath },
      });
      setConfirmDeletePath(null);
      await loadTree();
      if (
        activeSelection.rootKey === "wiki"
        && (activeSelection.relativePath === relativePath || activeSelection.relativePath.startsWith(`${relativePath}/`))
      ) {
        await loadDoc("wiki", "AGENTS.md");
      }
      setStatusNote({ tone: "ok", text: `已删除 ${relativePath}` });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "删除失败") });
    }
  };

  const handlePromoteLegacyDoc = async (docId: string) => {
    if (promotingDocId) return;
    setPromotingDocId(docId);
    try {
      const res = await invoke<{ document: ProjectWikiDocument }>("agent_workspace_rpc", {
        method: "project_wiki_promote_doc",
        args: { projectId: project.id, documentId: docId },
      });
      await loadTree();
      onProjectsChanged?.();
      setDoc(res.document);
      setDraftContent(res.document.content);
      setActiveSelection({ rootKey: "wiki", relativePath: res.document.relativePath });
      setViewMode("read");
      setStatusNote({ tone: "ok", text: `已转存到 ${res.document.relativePath}` });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "转存失败") });
    } finally {
      setPromotingDocId(null);
    }
  };

  const handleRevealInFinder = async (rootKey?: string, relativePath?: string) => {
    try {
      await invoke("agent_workspace_reveal", {
        scope: "project",
        projectId: project.id,
        rootKey: rootKey ?? doc?.rootKey ?? "wiki",
        relativePath: relativePath ?? (doc ? doc.relativePath : undefined),
      });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "无法在访达中打开") });
    }
  };

  const handleOpenExternal = async () => {
    if (!doc) return;
    try {
      await invoke("agent_workspace_open_file", {
        scope: "project",
        projectId: project.id,
        rootKey: doc.rootKey,
        relativePath: doc.relativePath,
      });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "无法在外部应用打开") });
    }
  };

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Tab") {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${draftContent.slice(0, start)}  ${draftContent.slice(end)}`;
      setDraftContent(next);
      requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.selectionStart = start + 2;
          editorRef.current.selectionEnd = start + 2;
        }
      });
    }
  };

  const renderedMarkdown = useMemo(() => {
    const raw = viewMode === "split" ? draftContent : (doc?.content ?? "");
    return preprocessWikiLinks(stripFrontmatterForRender(raw));
  }, [doc?.content, draftContent, viewMode]);

  const renderTreeNodes = (nodes: ProjectWikiNode[], depth = 0) => (
    <div className="pw-tree-list" role="group">
      {nodes.map((node) => {
        const nodeKey = `${node.rootKey}:${node.relativePath}`;
        if (node.kind === "dir") {
          const isCollapsed = Boolean(collapsedDirs[nodeKey]) && !treeQuery.trim();
          return (
            <div key={nodeKey} className="pw-tree-folder-wrap">
              <div className="pw-tree-row-wrap" style={{ paddingLeft: 8 + depth * 12 }}>
                <button
                  type="button"
                  className="pw-tree-row pw-tree-dir-row"
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsedDirs((prev) => ({ ...prev, [nodeKey]: !isCollapsed }))}
                >
                  <svg
                    className="pw-tree-chevron"
                    data-expanded={!isCollapsed || undefined}
                    width="10"
                    height="10"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.4h5a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
                  </svg>
                  <span className="pw-tree-label">{node.name}</span>
                </button>
                {!node.readonly && (
                  <div className="pw-tree-row-actions">
                    <button
                      type="button"
                      className="pw-tree-icon-btn"
                      title="在此文件夹下新建文档"
                      aria-label={`在 ${node.name} 下新建文档`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCollapsedDirs((prev) => ({ ...prev, [nodeKey]: false }));
                        setInlineAction({ kind: "new_file", parentDir: node.relativePath, value: "" });
                      }}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      className="pw-tree-icon-btn"
                      title="删除文件夹"
                      aria-label={`删除文件夹 ${node.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeletePath(node.relativePath);
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
              {!isCollapsed && node.children && node.children.length > 0 && renderTreeNodes(node.children, depth + 1)}
            </div>
          );
        }

        const isSelected = activeSelection.rootKey === node.rootKey && activeSelection.relativePath === node.relativePath;
        return (
          <div
            key={nodeKey}
            className="pw-tree-row-wrap"
            data-selected={isSelected || undefined}
            style={{ paddingLeft: 8 + depth * 12 }}
          >
            <button
              type="button"
              className="pw-tree-row"
              aria-current={isSelected ? "page" : undefined}
              title={node.relativePath}
              onClick={() => requestSelectDoc(node.rootKey, node.relativePath)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 2.2h5.2l3 3v8.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
                <path d="M9 2.4v3h3" />
              </svg>
              <span className="pw-tree-label">{node.title || node.name}</span>
            </button>
            {!node.readonly && (
              <div className="pw-tree-row-actions">
                <button
                  type="button"
                  className="pw-tree-icon-btn"
                  title="重命名"
                  aria-label={`重命名 ${node.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setInlineAction({ kind: "rename", fromPath: node.relativePath, value: node.name });
                  }}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="pw-tree-icon-btn"
                  title="删除"
                  aria-label={`删除 ${node.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDeletePath(node.relativePath);
                  }}
                >
                  ×
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  const isAgentsSelected = activeSelection.rootKey === "wiki" && activeSelection.relativePath === "AGENTS.md";
  const isRepoAgentsSelected = activeSelection.rootKey === "repo" && activeSelection.relativePath === "AGENTS.md";

  return (
    <div className="pw-shell" data-tree-open={treeOpen || undefined}>
      {treeOpen && (
        <aside className="pw-tree-pane" aria-label={`${project.name} 资料库目录`}>
          <div className="pw-tree-head">
            <label className="pw-tree-search">
              <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.6" />
                <path d="m10.7 10.7 2.8 2.8" />
              </svg>
              <input
                type="text"
                value={treeQuery}
                placeholder="筛选资料…"
                aria-label="筛选项目资料"
                onChange={(e) => setTreeQuery(e.target.value)}
              />
              {treeQuery && (
                <button type="button" className="pw-tree-search-clear" aria-label="清空" onClick={() => setTreeQuery("")}>
                  ×
                </button>
              )}
            </label>
            <div className="pw-tree-head-actions">
              <Tooltip content="新建 Wiki 文档" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="新建 Wiki 文档"
                  onClick={() => setInlineAction({ kind: "new_file", parentDir: defaultCreateDir, value: "" })}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 2.2h5.2l3 3v8.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
                    <path d="M8 7v4M6 9h4" />
                  </svg>
                </button>
              )} />
              <Tooltip content="新建文件夹" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="新建文件夹"
                  onClick={() => setInlineAction({ kind: "new_folder", parentDir: defaultCreateDir, value: "" })}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.4h5a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
                    <path d="M8 7.1v3.2M6.4 8.7h3.2" />
                  </svg>
                </button>
              )} />
              <Tooltip content="刷新目录" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="刷新目录"
                  disabled={treeLoading}
                  onClick={() => { void loadTree(); }}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M13 8a5 5 0 1 1-1.4-3.5L13 6" />
                    <path d="M13 2.8V6H9.8" />
                  </svg>
                </button>
              )} />
            </div>
          </div>

          {inlineAction && (
            <form
              className="pw-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitInlineAction();
              }}
            >
              <div className="pw-inline-form-label">
                {inlineAction.kind === "new_file"
                  ? `新建文档${inlineAction.parentDir ? `（${inlineAction.parentDir}/）` : ""}`
                  : inlineAction.kind === "new_folder"
                    ? `新建文件夹${inlineAction.parentDir ? `（${inlineAction.parentDir}/）` : ""}`
                    : `重命名 ${inlineAction.fromPath}`}
              </div>
              <div className="pw-inline-form-row">
                <input
                  ref={inlineInputRef}
                  type="text"
                  className="pw-inline-input"
                  value={inlineAction.value}
                  placeholder={inlineAction.kind === "new_folder" ? "例如：decisions" : "例如：architecture.md"}
                  onChange={(e) => setInlineAction({ ...inlineAction, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setInlineAction(null);
                    }
                  }}
                />
                <button type="submit" className="pw-inline-ok">确定</button>
                <button type="button" className="pw-inline-cancel" onClick={() => setInlineAction(null)}>取消</button>
              </div>
            </form>
          )}

          {confirmDeletePath && (
            <div className="pw-inline-confirm" role="alert">
              <span className="pw-inline-confirm-text">确认删除「{confirmDeletePath}」？</span>
              <div className="pw-inline-confirm-actions">
                <button type="button" className="pw-inline-cancel" onClick={() => setConfirmDeletePath(null)}>取消</button>
                <button type="button" className="pw-inline-danger" onClick={() => { void handleDeleteEntry(confirmDeletePath); }}>删除</button>
              </div>
            </div>
          )}

          <div className="pw-tree-scroll">
            {/* Pinned Core Conventions Section */}
            <div className="pw-tree-section">
              <div className="pw-tree-section-title">核心规范</div>
              <div className="pw-tree-row-wrap" data-selected={isAgentsSelected || undefined}>
                <button
                  type="button"
                  className="pw-tree-row pw-tree-agents-row"
                  aria-current={isAgentsSelected ? "page" : undefined}
                  onClick={() => requestSelectDoc("wiki", "AGENTS.md")}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 2.2 13 4v4.2c0 3-2 5-5 5.8-3-.8-5-2.8-5-5.8V4l5-1.8Z" />
                    <path d="m6 8.1 1.4 1.4L10.3 6.5" />
                  </svg>
                  <span className="pw-tree-label">AGENTS.md</span>
                  <span className="pw-tree-pill">规范</span>
                </button>
              </div>

              {tree?.repoAgentsFile && (
                <div className="pw-tree-row-wrap" data-selected={isRepoAgentsSelected || undefined}>
                  <button
                    type="button"
                    className="pw-tree-row"
                    aria-current={isRepoAgentsSelected ? "page" : undefined}
                    title={tree.repoAgentsFile.displayPath}
                    onClick={() => requestSelectDoc("repo", tree.repoAgentsFile!.relativePath)}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="5" cy="4.2" r="1.5" />
                      <circle cx="5" cy="11.8" r="1.5" />
                      <circle cx="11.5" cy="6.2" r="1.5" />
                      <path d="M5 5.7v4.6M11.5 7.7c0 2-1.8 2.6-6.5 2.6" />
                    </svg>
                    <span className="pw-tree-label">仓库 AGENTS.md</span>
                    <span className="pw-tree-pill" data-tone="muted">只读</span>
                  </button>
                </div>
              )}
            </div>

            {/* Wiki Markdown Tree */}
            <div className="pw-tree-section">
              <div className="pw-tree-section-head">
                <span className="pw-tree-section-title">Wiki 文档</span>
                {allWikiFiles.length > 0 && (
                  <span className="pw-tree-count">{allWikiFiles.length}</span>
                )}
              </div>

              {filteredWikiNodes.length > 0 ? (
                renderTreeNodes(filteredWikiNodes, 0)
              ) : treeQuery.trim() ? (
                <div className="pw-tree-empty">未找到匹配文档</div>
              ) : (
                <div className="pw-tree-starters">
                  <div className="pw-tree-empty-hint">
                    用 Markdown 沉淀项目架构、决策与复盘，伙伴会自动索引查阅。
                  </div>
                  <div className="pw-starter-chips">
                    {STARTER_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.filename}
                        type="button"
                        className="pw-starter-chip"
                        onClick={() => { void createNewDoc(tpl.filename, tpl.content(project.name)); }}
                      >
                        + {tpl.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Read-only Reference Paths */}
            {tree && tree.referenceGroups.length > 0 && (
              <div className="pw-tree-section">
                <div className="pw-tree-section-title">挂载参考目录</div>
                {tree.referenceGroups.map((group) => (
                  <div key={group.rootKey} className="pw-ref-group">
                    <div className="pw-ref-group-head" title={group.displayPath}>
                      <span className="pw-ref-group-label">{group.label}</span>
                      {!group.exists && <span className="pw-tree-pill" data-tone="warn">路径缺失</span>}
                    </div>
                    {group.exists && group.nodes.length > 0 && renderTreeNodes(group.nodes, 0)}
                  </div>
                ))}
              </div>
            )}

            {/* Legacy Pinned MatterDocuments awaiting promotion */}
            {tree && tree.legacyPinnedDocs.length > 0 && (
              <div className="pw-tree-section">
                <div className="pw-tree-section-title">历史置顶文档</div>
                <div className="pw-legacy-list">
                  {tree.legacyPinnedDocs.map((ld) => (
                    <div key={ld.id} className="pw-legacy-row">
                      <span className="pw-legacy-title" title={ld.title}>{ld.title}</span>
                      <button
                        type="button"
                        className="pw-legacy-promote-btn"
                        disabled={promotingDocId === ld.id}
                        onClick={() => { void handlePromoteLegacyDoc(ld.id); }}
                      >
                        {promotingDocId === ld.id ? "转存中…" : "转存 Wiki"}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="pw-tree-foot">
            <button
              type="button"
              className="pw-tree-foot-btn"
              title={tree?.wikiRootPath || "在访达中打开项目资料库目录"}
              onClick={() => { void handleRevealInFinder("wiki", ""); }}
            >
              <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.4h5a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
              </svg>
              <span className="pw-tree-foot-path">
                {tree?.wikiRootPath ? shortenPathTail(tree.wikiRootPath) : revealInFileManagerLabel()}
              </span>
            </button>
          </div>
        </aside>
      )}

      {/* Main Document Reading / Editing Stage */}
      <section className="pw-stage" aria-label={doc?.title || "项目文档舞台"}>
        <div className="pw-doc-bar">
          <div className="pw-doc-bar-left">
            <Tooltip content={treeOpen ? "收起资料目录" : "展开资料目录"} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pw-head-icon-btn"
                aria-label={treeOpen ? "收起资料目录" : "展开资料目录"}
                onClick={() => setTreeOpen((v) => !v)}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" />
                  <path d="M6.2 2.6v10.8" />
                </svg>
              </button>
            )} />
            <span className="pw-doc-path" title={doc?.absolutePath}>
              {doc?.relativePath || activeSelection.relativePath}
            </span>
            {doc && (
              <span className="pw-source-tag" data-readonly={doc.readonly || undefined}>
                {doc.source === "repo_agents"
                  ? "仓库原生规范 · 只读"
                  : doc.source === "reference"
                    ? "参考挂载 · 只读"
                    : doc.relativePath === "AGENTS.md"
                      ? "项目总纲 · 自动注入"
                      : "项目 Wiki"}
              </span>
            )}
            {isDirty && <span className="pw-dirty-pill">未保存</span>}
          </div>

          <div className="pw-doc-bar-right">
            {doc && !doc.readonly && (
              <div className="pw-mode-seg" role="tablist" aria-label="视图模式">
                {(["read", "edit", "split"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === m}
                    className="pw-mode-btn"
                    onClick={() => setViewMode(m)}
                  >
                    {m === "read" ? "阅读" : m === "edit" ? "编辑" : "分栏"}
                  </button>
                ))}
              </div>
            )}

            {isDirty && (
              <>
                <Button
                  variant="text"
                  size="small"
                  disabled={saving}
                  onClick={() => {
                    if (doc) setDraftContent(doc.content);
                  }}
                >
                  放弃
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={saving}
                  onClick={() => { void handleSave(); }}
                >
                  {saving ? "保存中…" : "保存"}
                </Button>
              </>
            )}

            {doc && !doc.readonly && doc.relativePath === "AGENTS.md" && onBootstrapProject && (
              <Button
                variant="glass"
                size="small"
                onClick={() => { void onBootstrapProject(project); }}
              >
                AI 自动梳理
              </Button>
            )}

            {doc && onCreateTaskFromDoc && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  const seed = `请基于项目文档「${doc.title}」（${doc.relativePath}）推进以下事项：\n`;
                  onCreateTaskFromDoc({ projectId: project.id, initialText: seed });
                }}
              >
                基于此文档建任务
              </Button>
            )}

            {doc && (
              <Tooltip content="在外部编辑器打开" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="在外部编辑器打开"
                  onClick={() => { void handleOpenExternal(); }}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M9.5 2.5h4v4" />
                    <path d="M13.5 2.5 7.5 8.5" />
                    <path d="M12 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.3" />
                  </svg>
                </button>
              )} />
            )}

            {onEditProject && (
              <Tooltip content="项目设置" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="项目设置"
                  onClick={() => onEditProject(project)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                </button>
              )} />
            )}
          </div>
        </div>

        {statusNote && (
          <div className="pw-banner" data-tone={statusNote.tone} role="status">
            <span>{statusNote.text}</span>
          </div>
        )}

        {pendingSwitchTarget && (
          <div className="pw-banner" data-tone="info" role="alert">
            <span>当前文档有未保存修改，切换前要保存吗？</span>
            <div className="pw-banner-actions">
              <button
                type="button"
                className="pw-banner-btn"
                onClick={async () => {
                  const target = pendingSwitchTarget;
                  const ok = await handleSave();
                  if (ok) void loadDoc(target.rootKey, target.relativePath);
                }}
              >
                保存并切换
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => {
                  const target = pendingSwitchTarget;
                  setPendingSwitchTarget(null);
                  void loadDoc(target.rootKey, target.relativePath);
                }}
              >
                放弃修改
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => setPendingSwitchTarget(null)}
              >
                留在当前
              </button>
            </div>
          </div>
        )}

        {missingWikiTarget && (
          <div className="pw-banner" data-tone="info" role="status">
            <span>双链目标「{missingWikiTarget}」尚未创建</span>
            <div className="pw-banner-actions">
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => { void createNewDoc(missingWikiTarget); }}
              >
                立即创建
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => setMissingWikiTarget(null)}
              >
                忽略
              </button>
            </div>
          </div>
        )}

        <div className="pw-doc-body" data-mode={viewMode}>
          {docLoading && !doc ? (
            <div className="pw-doc-loading">正在读取文档…</div>
          ) : !doc ? (
            <div className="pw-doc-loading">从左侧选择一份文档查看或编辑</div>
          ) : viewMode === "read" ? (
            <div className="pw-read-scroll">
              <article className="pw-read-article">
                <AgentMarkdown
                  text={renderedMarkdown}
                  incomplete={false}
                  onOpenLink={handleMarkdownLink}
                />
                <footer className="pw-doc-meta-foot">
                  <span>{doc.absolutePath}</span>
                  {doc.updatedAt > 0 && <span>更新于 {formatUpdatedLabel(doc.updatedAt)}</span>}
                </footer>
              </article>
            </div>
          ) : viewMode === "edit" ? (
            <div className="pw-editor-wrap">
              <textarea
                ref={editorRef}
                className="pw-editor-textarea"
                value={draftContent}
                spellCheck={false}
                placeholder="使用 Markdown 编写项目规范或 Wiki 文档，支持 [[文档名]] 双链，⌘S 保存…"
                onChange={(e) => setDraftContent(e.target.value)}
                onKeyDown={handleEditorKeyDown}
              />
            </div>
          ) : (
            <div className="pw-split-wrap">
              <div className="pw-editor-wrap pw-split-pane">
                <textarea
                  ref={editorRef}
                  className="pw-editor-textarea"
                  value={draftContent}
                  spellCheck={false}
                  placeholder="Markdown 源码（⌘S 保存）…"
                  onChange={(e) => setDraftContent(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                />
              </div>
              <div className="pw-read-scroll pw-split-pane pw-split-preview">
                <article className="pw-read-article">
                  <AgentMarkdown
                    text={renderedMarkdown}
                    incomplete={false}
                    onOpenLink={handleMarkdownLink}
                  />
                </article>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
