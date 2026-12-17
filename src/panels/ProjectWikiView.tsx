import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  ProjectWikiDocument,
  ProjectWikiNode,
  ProjectWikiSavedFile,
  ProjectWikiTreeResult,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import { WorkspaceFilePreview } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import { SelectionAnnotationRegion } from "./SelectionAnnotationRegion";
import { agentInternalLink } from "./agent-links";
import { detectArtifactPreviewKind, inferPreviewMimeType } from "./artifact-preview-model";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import "./project-wiki.css";

export interface ProjectWikiRevealRequest {
  projectId: string;
  rootKey?: string;
  relativePath: string;
  nonce: number;
}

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

function encodeWikiInternalHref(projectId: string, targetPath: string): string {
  const segs = targetPath
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");
  const encoded = segs
    .map((seg) => {
      try {
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join("/");
  return `keyline://wiki/${encodeURIComponent(projectId)}/${encoded}`;
}

function resolveRelativeLibraryPath(rawHref: string, currentRelativePath?: string): string | null {
  const cleanHref = rawHref.trim().split(/[?#]/)[0]?.replace(/\\/g, "/") ?? "";
  if (!cleanHref || cleanHref.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(cleanHref)) {
    return null;
  }
  const baseSegs = currentRelativePath
    ? currentRelativePath.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1)
    : [];
  const stack = [...baseSegs];
  for (const rawSeg of cleanHref.split("/")) {
    let seg = rawSeg;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      // Keep raw segment if malformed percent encoding
    }
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Converts Obsidian-style `[[path|Label]]` / `[[Target]]` and relative local file links
 * outside fenced/inline code into clickable `keyline://wiki/<projectId>/<path>` links
 * accepted by `AgentMarkdown` and intercepted by `ProjectWikiView`.
 */
export function preprocessWikiLinks(
  markdown: string,
  projectId = "current",
  currentRelativePath?: string,
): string {
  const lines = markdown.split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*(`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // Split by inline code spans so we don't rewrite links inside backticks
      const parts = line.split(/(`[^`]*`)/g);
      return parts
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          const withWiki = part.replace(/\[\[([^[\]|]+?)(?:\|([^[\]]+?))?\]\]/g, (_m, rawTarget: string, rawAlias?: string) => {
            const target = rawTarget.trim();
            if (!target) return _m;
            const resolved = target.startsWith("./") || target.startsWith("../")
              ? (resolveRelativeLibraryPath(target, currentRelativePath) ?? target)
              : target.replace(/^\/+/, "");
            const label = (rawAlias ?? target.replace(/^(?:wiki|files)\//i, "").replace(/\.md$/i, "")).trim();
            return `[${label}](${encodeWikiInternalHref(projectId, resolved)})`;
          });
          // Rewrite relative non-protocol Markdown links `[label](./file.cer)` / `[label](../files/doc.pdf)`
          return withWiki.replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label: string, rawHref: string) => {
            if (/^(?:https?:|mailto:|keyline:|#)/i.test(rawHref)) return full;
            const resolved = resolveRelativeLibraryPath(rawHref, currentRelativePath);
            if (!resolved) return full;
            return `[${label}](${encodeWikiInternalHref(projectId, resolved)})`;
          });
        })
        .join("");
    })
    .join("\n");
}

function formatAssetExtTag(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".certsigningrequest")) return "CSR";
  const match = lower.match(/\.([a-z0-9]{1,8})$/i);
  if (!match?.[1]) return "FILE";
  const ext = match[1].toUpperCase();
  return ext.length <= 5 ? ext : ext.slice(0, 5);
}

function findNodeInTree(
  treeData: ProjectWikiTreeResult | null,
  rootKey: string,
  relativePath: string,
): ProjectWikiNode | null {
  if (!treeData) return null;
  const search = (list: ProjectWikiNode[]): ProjectWikiNode | null => {
    for (const node of list) {
      if (node.kind === "file" && node.rootKey === rootKey && node.relativePath === relativePath) {
        return node;
      }
      if (node.children?.length) {
        const hit = search(node.children);
        if (hit) return hit;
      }
    }
    return null;
  };
  if (rootKey === "wiki") {
    return search(treeData.wikiNodes);
  }
  const refGroup = treeData.referenceGroups.find((g) => g.rootKey === rootKey);
  return refGroup ? search(refGroup.nodes) : null;
}

function ProjectLibraryFileGlyph({ node }: { node: ProjectWikiNode }) {
  if (node.fileKind !== "asset") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 2.2h5.2l3 3v8.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
        <path d="M9 2.4v3h3" />
      </svg>
    );
  }
  const previewKind = detectArtifactPreviewKind({
    name: node.name,
    mimeType: node.mimeType ?? "",
    size: node.size,
  });
  if (previewKind === "image") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" />
        <circle cx="5.8" cy="6.2" r="1" />
        <path d="m2.8 11.4 3.2-3.1 2.4 2.3 1.9-1.8 3 2.6" />
      </svg>
    );
  }
  if (previewKind === "video" || previewKind === "audio") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="2" />
        <path d="m6.8 6 3.5 2-3.5 2V6Z" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (previewKind === "zip" || previewKind === "archive") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="2.8" width="11" height="10.4" rx="1.8" />
        <path d="M8 2.8v10.4M6.8 5.2h1.2M8 7.4h1.2M6.8 9.6h1.2" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m11.8 6.4-4.7 4.7a2.2 2.2 0 1 1-3.1-3.1l5.4-5.4a1.5 1.5 0 0 1 2.1 2.1L6.2 10a.8.8 0 0 1-1.1-1.1l4.4-4.4" />
    </svg>
  );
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
  onBootstrapProject,
  onCreateTaskFromDoc,
  onProjectsChanged,
}: {
  project: TaskProject;
  revealRequest?: ProjectWikiRevealRequest | null;
  onConsumeRevealRequest?: () => void;
  onOpenLink: (url: string) => void;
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
  const [activeAsset, setActiveAsset] = useState<ProjectWikiNode | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [importingFiles, setImportingFiles] = useState(false);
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
  const lastSeenWikiRevisionRef = useRef<number | undefined>(project.wikiRevision);
  const lastSeenProjectIdRef = useRef<string>(project.id);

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

  const loadEntry = useCallback(async (
    rootKey: string,
    relativePath: string,
    opts?: { enterEdit?: boolean; treeSnapshot?: ProjectWikiTreeResult | null; nodeHint?: ProjectWikiNode | null },
  ) => {
    setMissingWikiTarget(null);
    setPendingSwitchTarget(null);
    const matchedNode = opts?.nodeHint ?? findNodeInTree(opts?.treeSnapshot ?? tree, rootKey, relativePath);
    if (matchedNode && matchedNode.kind === "file" && matchedNode.fileKind === "asset") {
      setDoc(null);
      setDraftContent("");
      setActiveAsset(matchedNode);
      setActiveSelection({ rootKey: matchedNode.rootKey, relativePath: matchedNode.relativePath });
      setViewMode("read");
      setDocLoading(false);
      return;
    }

    setDocLoading(true);
    setActiveAsset(null);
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
  }, [project.id, tree]);

  // Reset and load tree + AGENTS.md when project changes
  useEffect(() => {
    setDoc(null);
    setActiveAsset(null);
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
    void loadTree().then((loadedTree) => loadEntry(targetRoot, targetPath, { treeSnapshot: loadedTree }));
    if (revealRequest?.projectId === project.id) {
      onConsumeRevealRequest?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Handle subsequent reveal requests for the same project (e.g. from ⌘K search or keyline://wiki/ deep links)
  useEffect(() => {
    if (!revealRequest || revealRequest.projectId !== project.id) return;
    void loadTree().then((loadedTree) =>
      loadEntry(revealRequest.rootKey ?? "wiki", revealRequest.relativePath, { treeSnapshot: loadedTree }),
    );
    onConsumeRevealRequest?.();
  }, [revealRequest?.nonce, revealRequest?.projectId, revealRequest?.relativePath, revealRequest?.rootKey, project.id, loadTree, loadEntry, onConsumeRevealRequest]);

  // Live auto-refresh when background Project Wiki Curator or an agent updates this project's Library
  useEffect(() => {
    if (lastSeenProjectIdRef.current !== project.id) {
      lastSeenProjectIdRef.current = project.id;
      lastSeenWikiRevisionRef.current = project.wikiRevision;
      return;
    }
    if (project.wikiRevision === undefined || project.wikiRevision === lastSeenWikiRevisionRef.current) {
      return;
    }
    lastSeenWikiRevisionRef.current = project.wikiRevision;
    void loadTree().then((loadedTree) => {
      if (!loadedTree) return;
      if (activeAsset) {
        const refreshed = findNodeInTree(loadedTree, activeAsset.rootKey, activeAsset.relativePath);
        if (refreshed && refreshed.fileKind === "asset") {
          setActiveAsset(refreshed);
        } else {
          void loadEntry("wiki", "AGENTS.md", { treeSnapshot: loadedTree });
        }
        return;
      }
      if (!isDirty && viewMode === "read" && activeSelection.rootKey === "wiki" && activeSelection.relativePath) {
        void loadEntry(activeSelection.rootKey, activeSelection.relativePath, { treeSnapshot: loadedTree });
      }
    });
  }, [project.id, project.wikiRevision, activeAsset, isDirty, viewMode, activeSelection.rootKey, activeSelection.relativePath, loadTree, loadEntry]);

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

  const requestSelectDoc = useCallback((rootKey: string, relativePath: string, nodeHint?: ProjectWikiNode | null) => {
    if (activeSelection.rootKey === rootKey && activeSelection.relativePath === relativePath && (doc || activeAsset)) {
      return;
    }
    if (isDirty) {
      setPendingSwitchTarget({ rootKey, relativePath });
      return;
    }
    void loadEntry(rootKey, relativePath, { nodeHint });
  }, [activeAsset, activeSelection.relativePath, activeSelection.rootKey, doc, isDirty, loadEntry]);

  const allWikiFiles = useMemo(
    () => (tree ? flattenWikiFileNodes(tree.wikiNodes) : []),
    [tree],
  );

  const filteredWikiNodes = useMemo(
    () => (tree ? filterTreeNodes(tree.wikiNodes, treeQuery) : []),
    [tree, treeQuery],
  );

  const resolveWikiLinkTarget = useCallback((rawTarget: string): { rootKey: string; relativePath: string; node?: ProjectWikiNode } | null => {
    const clean = rawTarget.trim().replace(/^\.\//, "").replace(/^\/+/, "");
    const lower = clean.toLowerCase();
    const lowerNoExt = lower.replace(/\.md$/i, "");
    if (lower === "agents.md" || lowerNoExt === "agents") {
      return { rootKey: "wiki", relativePath: "AGENTS.md" };
    }
    for (const file of allWikiFiles) {
      const relLower = file.relativePath.toLowerCase();
      const relNoExt = relLower.replace(/\.md$/i, "");
      const nameLower = file.name.toLowerCase();
      const nameNoExt = nameLower.replace(/\.md$/i, "");
      const titleLower = (file.title ?? "").toLowerCase();
      if (
        relLower === lower
        || nameLower === lower
        || (file.fileKind !== "asset" && (relNoExt === lowerNoExt || nameNoExt === lowerNoExt || (titleLower && titleLower === lowerNoExt)))
      ) {
        return { rootKey: file.rootKey, relativePath: file.relativePath, node: file };
      }
    }
    return null;
  }, [allWikiFiles]);

  const handleMarkdownLink = useCallback((href: string) => {
    const internal = agentInternalLink(href);
    if (internal?.kind === "wiki" && internal.projectId === project.id) {
      const matched = resolveWikiLinkTarget(internal.relativePath);
      if (matched) {
        requestSelectDoc(matched.rootKey, matched.relativePath, matched.node);
      } else if (!/\.[a-z0-9]{1,20}$/i.test(internal.relativePath) || /\.(?:md|markdown)$/i.test(internal.relativePath)) {
        setMissingWikiTarget(internal.relativePath);
      } else {
        setStatusNote({ tone: "info", text: `项目资料库中未找到文件「${internal.relativePath}」` });
      }
      return;
    }
    // Fallback for any raw relative link inside Wiki
    if (!/^[a-z]+:\/\//i.test(href)) {
      const resolved = resolveRelativeLibraryPath(href, doc?.relativePath) ?? href.split(/[?#]/)[0] ?? href;
      const matched = resolveWikiLinkTarget(resolved);
      if (matched) {
        requestSelectDoc(matched.rootKey, matched.relativePath, matched.node);
        return;
      }
    }
    onOpenLink(href);
  }, [doc?.relativePath, onOpenLink, project.id, requestSelectDoc, resolveWikiLinkTarget]);

  const handleImportLocalFiles = useCallback(async () => {
    if (importingFiles) return;
    setImportingFiles(true);
    try {
      const imported = await invoke<ProjectWikiSavedFile[]>("agent_project_wiki_import_files", {
        projectId: project.id,
        targetDir: "files",
      });
      if (!imported || imported.length === 0) return;
      const nextTree = await loadTree();
      onProjectsChanged?.();
      const first = imported[0]!;
      await loadEntry("wiki", first.relativePath, { treeSnapshot: nextTree });
      setStatusNote({
        tone: "ok",
        text: imported.length === 1
          ? `已导入 ${first.relativePath}`
          : `已导入 ${imported.length} 个文件到项目资料库`,
      });
    } catch (err) {
      setStatusNote({ tone: "err", text: errorText(err, "导入文件失败") });
    } finally {
      setImportingFiles(false);
    }
  }, [importingFiles, loadEntry, loadTree, onProjectsChanged, project.id]);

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
      setActiveAsset(null);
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
        const nextTree = await loadTree();
        if (activeSelection.rootKey === "wiki" && activeSelection.relativePath === fromPath) {
          await loadEntry("wiki", res.toPath, { treeSnapshot: nextTree });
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
      const nextTree = await loadTree();
      if (
        activeSelection.rootKey === "wiki"
        && (activeSelection.relativePath === relativePath || activeSelection.relativePath.startsWith(`${relativePath}/`))
      ) {
        await loadEntry("wiki", "AGENTS.md", { treeSnapshot: nextTree });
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
      setActiveAsset(null);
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
    return preprocessWikiLinks(stripFrontmatterForRender(raw), project.id, doc?.relativePath);
  }, [doc?.content, doc?.relativePath, draftContent, project.id, viewMode]);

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
              onClick={() => requestSelectDoc(node.rootKey, node.relativePath, node)}
            >
              <ProjectLibraryFileGlyph node={node} />
              <span className="pw-tree-label">{node.title || node.name}</span>
              {node.fileKind === "asset" && (
                <span className="pw-tree-ext-tag">{formatAssetExtTag(node.name)}</span>
              )}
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
              <Tooltip content="导入本地文件" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label="导入本地文件"
                  disabled={importingFiles}
                  onClick={() => { void handleImportLocalFiles(); }}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 10.5V2.8" />
                    <path d="m5.2 5.6 2.8-2.8 2.8 2.8" />
                    <path d="M2.8 10.8v1.6a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.6" />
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
            </div>

            {/* Project Library Tree (Wiki Docs & Durable Files) */}
            <div className="pw-tree-section">
              <div className="pw-tree-section-head">
                <span className="pw-tree-section-title">项目资料</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {project.wikiCurating && (
                    <span className="pw-tree-pill" title="系统正在后台增量提炼项目资料">沉淀中…</span>
                  )}
                  {allWikiFiles.length > 0 && (
                    <span className="pw-tree-count">{allWikiFiles.length}</span>
                  )}
                </div>
              </div>

              {filteredWikiNodes.length > 0 ? (
                renderTreeNodes(filteredWikiNodes, 0)
              ) : treeQuery.trim() ? (
                <div className="pw-tree-empty">未找到匹配文档</div>
              ) : (
                <div className="pw-tree-starters">
                  <div className="pw-tree-empty-hint">
                    任务推进中会自动提炼架构、决策与排查要点落库，也可随时手写或套用模板。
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

      {/* Main Document / Asset Reading & Editing Stage */}
      <section className="pw-stage" aria-label={activeAsset?.name || doc?.title || "项目文档舞台"}>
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
            <span className="pw-doc-path" title={doc?.absolutePath || activeAsset?.relativePath}>
              {activeAsset?.relativePath || doc?.relativePath || activeSelection.relativePath}
            </span>
            {activeAsset ? (
              <span className="pw-source-tag" data-readonly={activeAsset.readonly || undefined}>
                {activeAsset.source === "reference" ? "参考文件 · 只读" : "项目资料文件"}
              </span>
            ) : doc && (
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
            {!activeAsset && doc && !doc.readonly && (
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

            {!activeAsset && isDirty && (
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

            {!activeAsset && doc && !doc.readonly && doc.relativePath === "AGENTS.md" && onBootstrapProject && (
              <Button
                variant="glass"
                size="small"
                onClick={() => { void onBootstrapProject(project); }}
              >
                AI 自动梳理
              </Button>
            )}

            {activeAsset && onCreateTaskFromDoc && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  const seed = `请基于项目资料文件「${activeAsset.name}」（${activeAsset.relativePath}）推进以下事项：\n`;
                  onCreateTaskFromDoc({ projectId: project.id, initialText: seed });
                }}
              >
                基于此文件建任务
              </Button>
            )}

            {!activeAsset && doc && onCreateTaskFromDoc && (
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

            {!activeAsset && doc && (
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
                  if (ok) void loadEntry(target.rootKey, target.relativePath);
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
                  void loadEntry(target.rootKey, target.relativePath);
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

        <div className="pw-doc-body" data-mode={activeAsset ? "asset" : viewMode}>
          {activeAsset ? (
            <div className="pw-asset-stage">
              <WorkspaceFilePreview
                target={{
                  scope: "project",
                  projectId: project.id,
                  rootKey: activeAsset.rootKey,
                  relativePath: activeAsset.relativePath,
                  name: activeAsset.name,
                  mimeType: inferPreviewMimeType({
                    name: activeAsset.name,
                    mimeType: activeAsset.mimeType ?? "",
                  }),
                  size: activeAsset.size ?? 0,
                  updatedAt: activeAsset.updatedAt,
                }}
                onOpenLink={handleMarkdownLink}
              />
            </div>
          ) : docLoading && !doc ? (
            <div className="pw-doc-loading">正在读取文档…</div>
          ) : !doc ? (
            <div className="pw-doc-loading">从左侧选择一份文档查看或编辑</div>
          ) : viewMode === "read" ? (
            <div className="pw-read-scroll">
              <SelectionAnnotationRegion
                buildLocator={(selectedText) => ({
                  kind: "wiki",
                  wikiPath: doc.relativePath,
                  wikiTitle: doc.title || doc.relativePath,
                  selectedText,
                })}
              >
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
              </SelectionAnnotationRegion>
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
