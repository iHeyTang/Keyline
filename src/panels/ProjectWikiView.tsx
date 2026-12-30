import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  ProjectWikiDocument,
  ProjectWikiNode,
  ProjectWikiSavedFile,
  ProjectWikiTreeResult,
  StagedActionRecord,
  TaskProject,
  WorkingRoutine,
} from "../../packages/agent/protocol.ts";
import {
  ProjectWikiHistoryDrawer,
  UnifiedDiffView,
  type WikiDiffRpcResponse,
  type WikiHistoryRpcResponse,
} from "./ProjectWikiHistoryDrawer";
import { WorkspaceFilePreview } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import { SidebarInlineBackButton } from "./ConversationSidebar";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import type { DraftQuoteLike } from "../shared/conversation-selection-quote";
import { agentInternalLink, type WikiLinkHighlightDiff } from "./agent-links";
import { loadWikiChangePreview, splitWikiFrontmatter, type WikiChangePreview } from "./project-wiki-diff-highlight";
import { detectArtifactPreviewKind, inferPreviewMimeType } from "./artifact-preview-model";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import {
  readWikiDocWidthMode,
  toggleWikiDocWidthMode,
  writeWikiDocWidthMode,
  type WikiDocWidthMode,
} from "./project-wiki-layout";
import { useNotice } from "../shared/FloatingNotice";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { fileManagerName, formatShortcutKey } from "../shared/platform-copy";
import { captureToolViewContext, type ToolViewContext } from "../shared/tool-view-context";
import type { ProjectWikiActiveView } from "./conversation-wiki-model";
import "./project-wiki.css";

export type { ProjectWikiActiveView };

const WIKI_CHANGE_HIGHLIGHT_DURATION_MS = 10_000;

export interface ProjectWikiRevealRequest {
  projectId: string;
  rootKey?: string;
  relativePath: string;
  highlightDiff?: WikiLinkHighlightDiff;
  nonce: number;
}

export interface ProjectWikiController {
  refresh: () => void;
  revealInFinder: () => void;
  backToTree: () => void;
  handleEscape: () => boolean;
  captureContext: () => Promise<ToolViewContext>;
}

function getStarterTemplates(tr: ReturnType<typeof useI18n>["tr"]) {
  return [
    {
      label: tr("架构与技术栈", "Architecture & Stack"),
      filename: "architecture.md",
      content: (projectName: string) =>
        tr(
          "# {projectName} · 架构与技术栈\n\n## 核心模块\n- 待补充\n\n## 技术栈与依赖\n- 待补充\n\n## 关键约定\n- 待补充\n",
          "# {projectName} · Architecture & Tech Stack\n\n## Core Modules\n- TBD\n\n## Tech Stack & Dependencies\n- TBD\n\n## Key Conventions\n- TBD\n",
          { projectName },
        ),
    },
    {
      label: tr("决策记录 (ADR)", "Decision Log (ADR)"),
      filename: "decisions.md",
      content: (projectName: string) =>
        tr(
          "# {projectName} · 关键决策记录\n\n## {date} 初始记录\n- **背景**：\n- **决策**：\n- **原因与取舍**：\n",
          "# {projectName} · Key Decisions (ADR)\n\n## {date} Initial Entry\n- **Context**: \n- **Decision**: \n- **Rationale & Trade-offs**: \n",
          { projectName, date: new Date().toISOString().slice(0, 10) },
        ),
    },
    {
      label: tr("产品与需求", "Product & Requirements"),
      filename: "product.md",
      content: (projectName: string) =>
        tr(
          "# {projectName} · 产品与需求\n\n## 目标用户与核心场景\n- 待补充\n\n## 里程碑与优先级\n- 待补充\n",
          "# {projectName} · Product & Requirements\n\n## Target Users & Core Scenarios\n- TBD\n\n## Milestones & Priorities\n- TBD\n",
          { projectName },
        ),
    },
  ] as const;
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

function WikiDocWidthGlyph({ fullWidth }: { fullWidth: boolean }) {
  return fullWidth ? (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3v10" />
      <path d="M1.8 8h3.8M3.8 6.1 5.7 8 3.8 9.9" />
      <path d="M14.2 8h-3.8M12.2 6.1 10.3 8l1.9 1.9" />
    </svg>
  ) : (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 3.2v9.6M14 3.2v9.6" />
      <path d="M4.5 8h7" />
      <path d="m6.3 6.1-1.9 1.9 1.9 1.9" />
      <path d="m9.7 6.1 1.9 1.9-1.9 1.9" />
    </svg>
  );
}

function ProjectLibraryFolderGlyph({ open = false }: { open?: boolean }) {
  if (open) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.2 11.7V4.3a1.3 1.3 0 0 1 1.3-1.3h2.6l1.3 1.4h4.7a1.3 1.3 0 0 1 1.3 1.3v1.4" />
        <path d="M2.2 11.7 3.2 8a1.2 1.2 0 0 1 1.15-.9h9.25a1 1 0 0 1 .96 1.26l-.96 3.74a1.2 1.2 0 0 1-1.15.9H3.35a1.15 1.3 0 0 1-1.15-1.3Z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.4h5a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
    </svg>
  );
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
    return new Intl.DateTimeFormat(getIntlLocale(), {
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
  matterId,
  revealRequest,
  onConsumeRevealRequest,
  onOpenLink,
  onQuoteSelection,
  onBootstrapProject,
  onCreateTaskFromDoc,
  onProjectsChanged,
  sidebarMode,
  active = true,
  onActiveViewChange,
  controllerRef,
}: {
  project: TaskProject;
  matterId?: string;
  revealRequest?: ProjectWikiRevealRequest | null;
  onConsumeRevealRequest?: () => void;
  onOpenLink: (url: string) => void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onCreateTaskFromDoc?: (opts: { projectId: string; initialText: string }) => void;
  onProjectsChanged?: () => void;
  sidebarMode?: "compact" | "split";
  active?: boolean;
  onActiveViewChange?: (view: ProjectWikiActiveView) => void;
  controllerRef?: MutableRefObject<ProjectWikiController | null>;
}) {
  const { tr } = useI18n();
  const isSidebarEmbedded = sidebarMode !== undefined;
  const isCompactSidebar = sidebarMode === "compact";
  const starterTemplates = useMemo(() => getStarterTemplates(tr), [tr]);
  const [tree, setTree] = useState<ProjectWikiTreeResult | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeQuery, setTreeQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [treeOpen, setTreeOpen] = useState(true);
  const [inlineDocOpen, setInlineDocOpen] = useState<boolean>(
    () => Boolean(revealRequest && revealRequest.projectId === project.id),
  );

  const [activeSelection, setActiveSelection] = useState<{ rootKey: string; relativePath: string }>({
    rootKey: "wiki",
    relativePath: "AGENTS.md",
  });
  const [doc, setDoc] = useState<ProjectWikiDocument | null>(null);
  const [activeAsset, setActiveAsset] = useState<ProjectWikiNode | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [importingFiles, setImportingFiles] = useState(false);
  const [viewMode, setViewMode] = useState<"read" | "edit" | "split">("read");
  const [docWidthMode, setDocWidthMode] = useState<WikiDocWidthMode>(() => readWikiDocWidthMode());
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const showNotice = useNotice();
  const showLoadError = useNotice("error");
  const [missingWikiTarget, setMissingWikiTarget] = useState<string | null>(null);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{
    rootKey: string;
    relativePath: string;
    highlightDiff?: WikiLinkHighlightDiff;
  } | null>(null);
  const [changePreview, setChangePreview] = useState<WikiChangePreview | null>(null);
  const [unrenderedChanges, setUnrenderedChanges] = useState<WikiChangePreview | null>(null);
  const [highlightedChange, setHighlightedChange] = useState<WikiChangePreview | null>(null);

  const [inlineAction, setInlineAction] = useState<
    | null
    | { kind: "new_file"; parentDir: string; value: string }
    | { kind: "new_folder"; parentDir: string; value: string }
    | { kind: "rename"; fromPath: string; value: string }
  >(null);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [promotingDocId, setPromotingDocId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [protectionOpen, setProtectionOpen] = useState(false);
  const [updatingProtection, setUpdatingProtection] = useState(false);
  const [pendingProposals, setPendingProposals] = useState<StagedActionRecord[]>([]);
  const [projectRoutines, setProjectRoutines] = useState<WorkingRoutine[]>([]);
  const [routinesOpen, setRoutinesOpen] = useState(false);
  const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);
  const [expandedProposalId, setExpandedProposalId] = useState<string | null>(null);
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const readScrollRef = useRef<HTMLDivElement>(null);
  const [readScrollEl, setReadScrollEl] = useState<HTMLDivElement | null>(null);
  const bindReadScrollRef = useCallback((node: HTMLDivElement | null) => {
    readScrollRef.current = node;
    setReadScrollEl(node);
  }, []);
  const scrolledChangeRef = useRef<WikiChangePreview | null>(null);
  const entryLoadIdRef = useRef(0);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const protectionWrapRef = useRef<HTMLDivElement>(null);
  const lastSeenWikiRevisionRef = useRef<number | undefined>(project.wikiRevision);
  const lastSeenProjectIdRef = useRef<string>(project.id);
  const consumedRevealNonceRef = useRef<number | null>(null);

  const isDirty = Boolean(doc && !doc.readonly && draftContent !== doc.content);
  const effectiveViewMode: "read" | "edit" | "split" = isCompactSidebar && viewMode === "split" ? "edit" : viewMode;
  const showTreePane = isCompactSidebar ? !inlineDocOpen : treeOpen;
  const showStagePane = !isCompactSidebar || inlineDocOpen;

  const handleToggleDocWidth = useCallback(() => {
    setDocWidthMode((prev) => {
      const next = toggleWikiDocWidthMode(prev);
      writeWikiDocWidthMode(next);
      return next;
    });
  }, []);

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
      showLoadError(errorText(err, tr("无法加载项目资料库", "Failed to load project library")));
      return null;
    } finally {
      setTreeLoading(false);
    }
  }, [project.id, showLoadError, tr]);

  const loadPendingProposals = useCallback(async () => {
    try {
      const res = await invoke<WikiHistoryRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_history",
        args: { projectId: project.id, limit: 1 },
      });
      setPendingProposals(res.pendingProposals ?? []);
    } catch {
      // Non-fatal
    }
  }, [project.id]);

  useEffect(() => {
    void loadPendingProposals();
  }, [loadPendingProposals, historyRefreshKey, project.wikiRevision]);

  const loadProjectRoutines = useCallback(async () => {
    try {
      const res = await invoke<{ routines: WorkingRoutine[] }>("agent_workspace_rpc", {
        method: "working_routines_list",
        args: { projectId: project.id, includePaused: true },
      });
      setProjectRoutines((res.routines ?? []).filter((r) => r.projectId === project.id));
    } catch {
      // Non-fatal
    }
  }, [project.id]);

  useEffect(() => {
    setRoutinesOpen(false);
    void loadProjectRoutines();
  }, [loadProjectRoutines, historyRefreshKey]);

  const handleToggleRoutineStatus = useCallback(async (routine: WorkingRoutine) => {
    if (busyRoutineId) return;
    setBusyRoutineId(routine.id);
    try {
      const nextStatus = routine.status === "paused" ? "active" : "paused";
      await invoke("agent_workspace_rpc", {
        method: "working_routine_upsert",
        args: { id: routine.id, status: nextStatus },
      });
      await loadProjectRoutines();
    } catch {
      // Non-fatal
    } finally {
      setBusyRoutineId(null);
    }
  }, [busyRoutineId, loadProjectRoutines]);

  const handleDeleteRoutine = useCallback(async (routineId: string) => {
    if (busyRoutineId) return;
    setBusyRoutineId(routineId);
    try {
      await invoke("agent_workspace_rpc", {
        method: "working_routine_delete",
        args: { id: routineId },
      });
      await loadProjectRoutines();
    } catch {
      // Non-fatal
    } finally {
      setBusyRoutineId(null);
    }
  }, [busyRoutineId, loadProjectRoutines]);

  const activeDocProposals = useMemo(() => {
    const targetPath = doc?.relativePath;
    if (!targetPath) return [];
    return pendingProposals.filter((p) => p.params?.relativePath === targetPath);
  }, [doc?.relativePath, pendingProposals]);

  useEffect(() => {
    setProtectionOpen(false);
  }, [doc?.relativePath, project.id]);

  useEffect(() => {
    if (!protectionOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (protectionWrapRef.current && !protectionWrapRef.current.contains(event.target as Node)) {
        setProtectionOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProtectionOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [protectionOpen]);

  const handleSetProtection = useCallback(async (nextProtected: boolean, nextLockedHeadings?: string[]) => {
    if (!doc || doc.readonly || updatingProtection) return;
    setUpdatingProtection(true);
    try {
      const res = await invoke<{
        ok: boolean;
        trustLevel: 1 | 2 | 3;
        lockedHeadings: string[];
        protected: boolean;
      }>("agent_workspace_rpc", {
        method: "project_wiki_set_protection",
        args: {
          projectId: project.id,
          relativePath: doc.relativePath,
          protected: nextProtected,
          ...(nextLockedHeadings !== undefined ? { lockedHeadings: nextLockedHeadings } : {}),
        },
      });
      setDoc((prev) => (prev && prev.relativePath === doc.relativePath
        ? { ...prev, trustLevel: res.trustLevel, lockedHeadings: res.lockedHeadings }
        : prev));
      setHistoryRefreshKey((n) => n + 1);
      if (!res.protected) {
        setProtectionOpen(false);
        showNotice(tr("已解除文档防覆盖保护，后台可自动增量更新", "Protection disabled; background auto-curation enabled"));
      } else if (nextLockedHeadings !== undefined) {
        showNotice(tr("已更新受保护小节列表", "Updated protected sections"));
      } else {
        showNotice(tr("已开启 L3 防覆盖保护，修改/删除原文需审批", "L3 protection enabled; edits or deletions require approval"));
      }
    } catch (err) {
      showNotice(errorText(err, tr("更新保护状态失败", "Failed to update protection")), { tone: "error" });
    } finally {
      setUpdatingProtection(false);
    }
  }, [doc, project.id, showNotice, tr, updatingProtection]);

  const handleResolveProposal = useCallback(async (actionId: string, decision: "approve" | "reject") => {
    setResolvingProposalId(actionId);
    try {
      await invoke("agent_workspace_rpc", {
        method: "project_wiki_resolve_proposal",
        args: { actionId, decision },
      });
      setHistoryRefreshKey((n) => n + 1);
      await loadTree();
      if (doc && !doc.readonly) {
        const refreshed = await invoke<ProjectWikiDocument>("agent_workspace_rpc", {
          method: "project_wiki_read",
          args: { projectId: project.id, rootKey: doc.rootKey, relativePath: doc.relativePath },
        });
        setDoc(refreshed);
        setDraftContent(refreshed.content);
      }
      showNotice(
        decision === "approve"
          ? tr("已批准并合入该资料库修订提案", "Approved and merged revision proposal")
          : tr("已驳回该资料库修订提案", "Rejected revision proposal"),
      );
    } catch (err) {
      showNotice(errorText(err, tr("处理提案失败", "Failed to resolve proposal")), { tone: "error" });
    } finally {
      setResolvingProposalId(null);
    }
  }, [doc, loadTree, project.id, showNotice, tr]);

  const loadEntry = useCallback(async (
    rootKey: string,
    relativePath: string,
    opts?: {
      enterEdit?: boolean;
      treeSnapshot?: ProjectWikiTreeResult | null;
      nodeHint?: ProjectWikiNode | null;
      highlightDiff?: WikiLinkHighlightDiff;
    },
  ) => {
    const loadId = ++entryLoadIdRef.current;
    const highlightDiff = rootKey === "wiki" ? opts?.highlightDiff : undefined;
    setMissingWikiTarget(null);
    setPendingSwitchTarget(null);
    setChangePreview(null);
    setUnrenderedChanges(null);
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
    let loaded: ProjectWikiDocument | null = null;
    let readError: unknown;
    try {
      loaded = await invoke<ProjectWikiDocument>("agent_workspace_rpc", {
        method: "project_wiki_read",
        args: { projectId: project.id, rootKey, relativePath },
      });
      if (entryLoadIdRef.current !== loadId) return;
      setDoc(loaded);
      setDraftContent(loaded.content);
      setActiveSelection({ rootKey: loaded.rootKey, relativePath: loaded.relativePath });
      if (highlightDiff || loaded.readonly) {
        setViewMode("read");
      } else if (opts?.enterEdit) {
        setViewMode("edit");
      }
    } catch (err) {
      if (entryLoadIdRef.current !== loadId) return;
      readError = err;
      if (highlightDiff) {
        setDoc(null);
        setDraftContent("");
        setActiveSelection({ rootKey, relativePath });
        setViewMode("read");
      }
    }
    if (highlightDiff) {
      const preview = await loadWikiChangePreview(highlightDiff, loaded, (fromRevision, toRevision) =>
        invoke<WikiDiffRpcResponse>("agent_workspace_rpc", {
          method: "project_wiki_diff",
          args: { projectId: project.id, relativePath, fromRevision, toRevision },
        }),
      );
      if (entryLoadIdRef.current !== loadId) return;
      setChangePreview(preview);
      if (loaded || !preview.unavailable) readError = undefined;
    }
    if (readError) showLoadError(errorText(readError, tr("无法读取该文档", "Failed to read document")));
    setDocLoading(false);
  }, [project.id, showLoadError, tr, tree]);

  // Reset and load tree + AGENTS.md when project changes
  useEffect(() => {
    const currentLoadId = ++entryLoadIdRef.current;
    setDoc(null);
    setActiveAsset(null);
    setDraftContent("");
    setViewMode("read");
    showNotice("");
    showLoadError("");
    setInlineAction(null);
    setConfirmDeletePath(null);
    setMissingWikiTarget(null);
    setPendingSwitchTarget(null);
    setTreeQuery("");
    setHistoryOpen(false);
    setProtectionOpen(false);
    setChangePreview(null);
    setUnrenderedChanges(null);
    const matchesReveal = Boolean(revealRequest && revealRequest.projectId === project.id);
    setInlineDocOpen(matchesReveal);
    const targetRoot = matchesReveal ? (revealRequest!.rootKey ?? "wiki") : "wiki";
    const targetPath = matchesReveal ? revealRequest!.relativePath : "AGENTS.md";
    consumedRevealNonceRef.current = matchesReveal ? revealRequest!.nonce : null;
    void loadTree().then((loadedTree) => {
      if (entryLoadIdRef.current !== currentLoadId) return;
      return loadEntry(targetRoot, targetPath, {
        treeSnapshot: loadedTree,
        highlightDiff: matchesReveal ? revealRequest?.highlightDiff : undefined,
      });
    });
    if (matchesReveal) {
      onConsumeRevealRequest?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Handle subsequent reveal requests for the same project (e.g. from ⌘K search or keyline://wiki/ deep links)
  useEffect(() => {
    if (!revealRequest || revealRequest.projectId !== project.id) return;
    if (consumedRevealNonceRef.current === revealRequest.nonce) return;
    consumedRevealNonceRef.current = revealRequest.nonce;
    setInlineDocOpen(true);
    setHistoryOpen(false);
    setProtectionOpen(false);
    const target = {
      rootKey: revealRequest.rootKey ?? "wiki",
      relativePath: revealRequest.relativePath,
      highlightDiff: revealRequest.highlightDiff,
    };
    if (target.highlightDiff && isDirty) {
      setPendingSwitchTarget(target);
    } else {
      void loadEntry(target.rootKey, target.relativePath, target);
    }
    onConsumeRevealRequest?.();
  }, [revealRequest, project.id, isDirty, loadEntry, onConsumeRevealRequest]);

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
    const currentLoadId = entryLoadIdRef.current;
    void loadTree().then((loadedTree) => {
      if (!loadedTree || entryLoadIdRef.current !== currentLoadId) return;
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
      showNotice(tr("已保存 {path}", "Saved {path}", { path: saved.relativePath }));
      void loadTree();
      return true;
    } catch (err) {
      showNotice(errorText(err, tr("保存失败", "Failed to save")), { tone: "error" });
      return false;
    } finally {
      setSaving(false);
    }
  }, [doc, draftContent, loadTree, project.id, saving, showNotice, tr]);

  // ⌘S / Ctrl+S shortcut to save current document
  useEffect(() => {
    if (!active || !showStagePane) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (doc && !doc.readonly && (effectiveViewMode === "edit" || effectiveViewMode === "split")) {
          event.preventDefault();
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, doc, effectiveViewMode, handleSave, showStagePane]);

  const requestSelectDoc = useCallback((
    rootKey: string,
    relativePath: string,
    nodeHint?: ProjectWikiNode | null,
    highlightDiff?: WikiLinkHighlightDiff,
  ) => {
    if (!highlightDiff && !docLoading && activeSelection.rootKey === rootKey && activeSelection.relativePath === relativePath && (doc || activeAsset)) {
      setInlineDocOpen(true);
      setHistoryOpen(false);
      setChangePreview(null);
      return;
    }
    if (isDirty) {
      setPendingSwitchTarget({ rootKey, relativePath, highlightDiff });
      setInlineDocOpen(true);
      if (highlightDiff) setHistoryOpen(false);
      return;
    }
    setInlineDocOpen(true);
    setHistoryOpen(false);
    void loadEntry(rootKey, relativePath, { nodeHint, highlightDiff });
  }, [activeAsset, activeSelection.relativePath, activeSelection.rootKey, doc, docLoading, isDirty, loadEntry]);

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
      if (internal.highlightDiff) {
        requestSelectDoc("wiki", internal.relativePath, undefined, internal.highlightDiff);
        return;
      }
      const matched = resolveWikiLinkTarget(internal.relativePath);
      if (matched) {
        requestSelectDoc(matched.rootKey, matched.relativePath, matched.node);
      } else if (!/\.[a-z0-9]{1,20}$/i.test(internal.relativePath) || /\.(?:md|markdown)$/i.test(internal.relativePath)) {
        setMissingWikiTarget(internal.relativePath);
      } else {
        showNotice(
          tr(
            "项目资料库中未找到文件「{path}」",
            "File \"{path}\" not found in project library",
            { path: internal.relativePath },
          ),
          { tone: "info" },
        );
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
  }, [doc?.relativePath, onOpenLink, project.id, requestSelectDoc, resolveWikiLinkTarget, showNotice, tr]);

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
      setInlineDocOpen(true);
      await loadEntry("wiki", first.relativePath, { treeSnapshot: nextTree });
      showNotice(
        imported.length === 1
          ? tr("已导入 {path}", "Imported {path}", { path: first.relativePath })
          : tr("已导入 {count} 个文件到项目资料库", "Imported {count} files to project library", { count: imported.length }),
      );
    } catch (err) {
      showNotice(errorText(err, tr("导入文件失败", "Failed to import files")), { tone: "error" });
    } finally {
      setImportingFiles(false);
    }
  }, [importingFiles, loadEntry, loadTree, onProjectsChanged, project.id, showNotice, tr]);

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
    const heading = relPath.split("/").pop()?.replace(/\.md$/i, "") || tr("新文档", "New Document");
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
      setInlineDocOpen(true);
      setViewMode("edit");
      showNotice(tr("已创建 {path}", "Created {path}", { path: created.relativePath }));
    } catch (err) {
      showNotice(errorText(err, tr("创建文档失败", "Failed to create document")), { tone: "error" });
    }
  }, [defaultCreateDir, loadTree, project.id, showNotice, tr]);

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
        showNotice(tr("已创建文件夹 {path}", "Created folder {path}", { path: relPath }));
      } catch (err) {
        showNotice(errorText(err, tr("创建文件夹失败", "Failed to create folder")), { tone: "error" });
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
        showNotice(tr("已重命名为 {path}", "Renamed to {path}", { path: res.toPath }));
      } catch (err) {
        showNotice(errorText(err, tr("重命名失败", "Failed to rename")), { tone: "error" });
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
      showNotice(tr("已删除 {path}", "Deleted {path}", { path: relativePath }));
    } catch (err) {
      showNotice(errorText(err, tr("删除失败", "Failed to delete")), { tone: "error" });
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
      setInlineDocOpen(true);
      setViewMode("read");
      showNotice(tr("已转存到 {path}", "Saved to {path}", { path: res.document.relativePath }));
    } catch (err) {
      showNotice(errorText(err, tr("转存失败", "Failed to save to Wiki")), { tone: "error" });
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
      showNotice(errorText(err, tr("无法在{fm}中打开", "Failed to reveal in {fm}", { fm: fileManagerName() })), { tone: "error" });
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
      showNotice(errorText(err, tr("无法在外部应用打开", "Failed to open in external app")), { tone: "error" });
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
    const raw = effectiveViewMode === "split" ? draftContent : (doc?.content ?? "");
    return preprocessWikiLinks(splitWikiFrontmatter(raw).body, project.id, doc?.relativePath);
  }, [doc?.content, doc?.relativePath, draftContent, effectiveViewMode, project.id]);

  const visibleChange = changePreview?.document === doc ? changePreview : null;
  const showChangeDiff = Boolean(visibleChange?.diffs.length
    && (!visibleChange.changedLines.size || unrenderedChanges === visibleChange));

  useLayoutEffect(() => {
    if (!active || !showStagePane || effectiveViewMode !== "read" || !visibleChange) return;
    if (scrolledChangeRef.current === visibleChange) return;
    const scroll = readScrollRef.current;
    if (!scroll) return;
    const target = showChangeDiff
      ? scroll.querySelector(".pw-wiki-change-diff :is([data-kind='add'], [data-kind='del'])")
      : scroll.querySelector(".pw-read-article [data-source-change]");
    if (target) {
      scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 56;
      scrolledChangeRef.current = visibleChange;
      if (!showChangeDiff) setHighlightedChange(visibleChange);
    } else if (!showChangeDiff && visibleChange.changedLines.size) {
      setUnrenderedChanges(visibleChange);
    }
  }, [active, showStagePane, effectiveViewMode, visibleChange, showChangeDiff]);

  useEffect(() => {
    if (!highlightedChange) return;
    const timeout = window.setTimeout(() => {
      setHighlightedChange(null);
    }, WIKI_CHANGE_HIGHLIGHT_DURATION_MS);
    return () => window.clearTimeout(timeout);
  }, [highlightedChange]);

  useEffect(() => {
    onActiveViewChange?.({
      pane: showStagePane ? "doc" : "tree",
      rootKey: activeAsset?.rootKey ?? doc?.rootKey ?? activeSelection.rootKey,
      relativePath: activeAsset?.relativePath ?? doc?.relativePath ?? activeSelection.relativePath,
      title: activeAsset?.name ?? doc?.title ?? activeSelection.relativePath,
      kind: activeAsset ? "asset" : "doc",
      revision: doc?.currentRevision,
      readonly: activeAsset ? activeAsset.readonly : doc?.readonly,
      isEditing: Boolean(!activeAsset && doc && (effectiveViewMode === "edit" || effectiveViewMode === "split")),
      pendingProposalCount: pendingProposals.length,
      treeLoading,
      wikiRootPath: tree?.wikiRootPath,
    });
  }, [
    onActiveViewChange,
    showStagePane,
    activeAsset,
    doc,
    activeSelection.rootKey,
    activeSelection.relativePath,
    effectiveViewMode,
    pendingProposals.length,
    treeLoading,
    tree?.wikiRootPath,
  ]);

  if (controllerRef) {
    controllerRef.current = {
      refresh: () => {
        setHistoryRefreshKey((n) => n + 1);
        void loadPendingProposals();
        void loadTree().then((loadedTree) => {
          if (!loadedTree || isDirty) return;
          if (activeSelection.relativePath) {
            void loadEntry(activeSelection.rootKey, activeSelection.relativePath, { treeSnapshot: loadedTree });
          }
        });
      },
      revealInFinder: () => {
        if (showStagePane && (activeAsset || doc)) {
          const targetRoot = activeAsset?.rootKey ?? doc?.rootKey ?? "wiki";
          const targetPath = activeAsset?.relativePath ?? doc?.relativePath;
          void handleRevealInFinder(targetRoot, targetPath);
        } else {
          void handleRevealInFinder("wiki", "");
        }
      },
      backToTree: () => {
        setHistoryOpen(false);
        setProtectionOpen(false);
        setInlineDocOpen(false);
      },
      handleEscape: () => {
        if (historyOpen) {
          setHistoryOpen(false);
          return true;
        }
        if (protectionOpen) {
          setProtectionOpen(false);
          return true;
        }
        if (inlineAction) {
          setInlineAction(null);
          return true;
        }
        if (confirmDeletePath) {
          setConfirmDeletePath(null);
          return true;
        }
        if (pendingSwitchTarget) {
          setPendingSwitchTarget(null);
          return true;
        }
        if (isCompactSidebar && inlineDocOpen) {
          setInlineDocOpen(false);
          return true;
        }
        return false;
      },
      captureContext: async () => {
        if (!showStagePane) {
          return captureToolViewContext(shellRef.current);
        }
        if (!activeAsset && doc && (effectiveViewMode === "edit" || effectiveViewMode === "split")) {
          const el = editorRef.current;
          const selected = el && el.selectionEnd > el.selectionStart
            ? el.value.slice(el.selectionStart, el.selectionEnd).trim()
            : "";
          const visible = (draftContent || doc.content || "").trim();
          return {
            ...(selected ? { selection: selected.slice(0, 1200) } : {}),
            ...(visible ? { visibleText: visible.slice(0, 3600) } : {}),
          };
        }
        return captureToolViewContext(stageRef.current ?? shellRef.current);
      },
    };
  }

  const renderTreeNodes = (nodes: ProjectWikiNode[], depth = 0) => (
    <div className="pw-tree-list" role="group">
      {nodes.map((node) => {
        const nodeKey = `${node.rootKey}:${node.relativePath}`;
        if (node.kind === "dir") {
          const hasChildren = Boolean(node.children && node.children.length > 0);
          const isCollapsed = Boolean(collapsedDirs[nodeKey]) && !treeQuery.trim();
          const isExpanded = !isCollapsed;
          return (
            <div key={nodeKey} className="pw-tree-folder-wrap">
              <div className="pw-tree-row-wrap" style={{ paddingLeft: 8 + depth * 12 }}>
                <button
                  type="button"
                  className="pw-tree-row pw-tree-dir-row"
                  aria-expanded={isExpanded}
                  onClick={() => setCollapsedDirs((prev) => ({ ...prev, [nodeKey]: !isCollapsed }))}
                >
                  <ProjectLibraryFolderGlyph open={isExpanded && hasChildren} />
                  <span className="pw-tree-label">{node.name}</span>
                </button>
                {!node.readonly && (
                  <div className="pw-tree-row-actions">
                    <button
                      type="button"
                      className="pw-tree-icon-btn"
                      title={tr("在此文件夹下新建文档", "New document in this folder")}
                      aria-label={tr("在 {name} 下新建文档", "New document in {name}", { name: node.name })}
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
                      title={tr("删除文件夹", "Delete folder")}
                      aria-label={tr("删除文件夹 {name}", "Delete folder {name}", { name: node.name })}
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
                  title={tr("重命名", "Rename")}
                  aria-label={tr("重命名 {name}", "Rename {name}", { name: node.name })}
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
                  title={tr("删除", "Delete")}
                  aria-label={tr("删除 {name}", "Delete {name}", { name: node.name })}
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
    <div
      ref={shellRef}
      className="pw-shell"
      data-tree-open={showTreePane || undefined}
      data-sidebar-mode={sidebarMode}
      data-compact-pane={isCompactSidebar ? (inlineDocOpen ? "doc" : "tree") : undefined}
    >
      {showTreePane && (
        <aside className="pw-tree-pane" aria-label={tr("{name} 资料库目录", "{name} library tree", { name: project.name })}>
          <div className="pw-tree-head">
            <label className="pw-tree-search">
              <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.6" />
                <path d="m10.7 10.7 2.8 2.8" />
              </svg>
              <input
                type="text"
                value={treeQuery}
                placeholder={tr("筛选资料…", "Filter library…")}
                aria-label={tr("筛选项目资料", "Filter project library")}
                onChange={(e) => setTreeQuery(e.target.value)}
              />
              {treeQuery && (
                <button type="button" className="pw-tree-search-clear" aria-label={tr("清空", "Clear")} onClick={() => setTreeQuery("")}>
                  ×
                </button>
              )}
            </label>
            <div className="pw-tree-head-actions">
              <Tooltip content={tr("新建 Wiki 文档", "New Wiki Document")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label={tr("新建 Wiki 文档", "New Wiki Document")}
                  onClick={() => setInlineAction({ kind: "new_file", parentDir: defaultCreateDir, value: "" })}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 2.2h5.2l3 3v8.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
                    <path d="M8 7v4M6 9h4" />
                  </svg>
                </button>
              )} />
              <Tooltip content={tr("导入本地文件", "Import Local Files")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label={tr("导入本地文件", "Import Local Files")}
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
              <Tooltip content={tr("新建文件夹", "New Folder")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label={tr("新建文件夹", "New Folder")}
                  onClick={() => setInlineAction({ kind: "new_folder", parentDir: defaultCreateDir, value: "" })}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.7l1.3 1.4h5a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
                    <path d="M8 7.1v3.2M6.4 8.7h3.2" />
                  </svg>
                </button>
              )} />
              {!isSidebarEmbedded && (
                <Tooltip content={tr("刷新目录", "Refresh Tree")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pw-head-icon-btn"
                    aria-label={tr("刷新目录", "Refresh Tree")}
                    disabled={treeLoading}
                    onClick={() => { void loadTree(); }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M13 8a5 5 0 1 1-1.4-3.5L13 6" />
                      <path d="M13 2.8V6H9.8" />
                    </svg>
                  </button>
                )} />
              )}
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
                  ? (inlineAction.parentDir
                    ? tr("新建文档（{dir}/）", "New Document ({dir}/)", { dir: inlineAction.parentDir })
                    : tr("新建文档", "New Document"))
                  : inlineAction.kind === "new_folder"
                    ? (inlineAction.parentDir
                      ? tr("新建文件夹（{dir}/）", "New Folder ({dir}/)", { dir: inlineAction.parentDir })
                      : tr("新建文件夹", "New Folder"))
                    : tr("重命名 {path}", "Rename {path}", { path: inlineAction.fromPath })}
              </div>
              <div className="pw-inline-form-row">
                <input
                  ref={inlineInputRef}
                  type="text"
                  className="pw-inline-input"
                  value={inlineAction.value}
                  placeholder={inlineAction.kind === "new_folder" ? tr("例如：decisions", "e.g. decisions") : tr("例如：architecture.md", "e.g. architecture.md")}
                  onChange={(e) => setInlineAction({ ...inlineAction, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setInlineAction(null);
                    }
                  }}
                />
                <button type="submit" className="pw-inline-ok">{tr("确定", "OK")}</button>
                <button type="button" className="pw-inline-cancel" onClick={() => setInlineAction(null)}>{tr("取消", "Cancel")}</button>
              </div>
            </form>
          )}

          {confirmDeletePath && (
            <div className="pw-inline-confirm" role="alert">
              <span className="pw-inline-confirm-text">{tr("确认删除「{path}」？", "Delete \"{path}\"?", { path: confirmDeletePath })}</span>
              <div className="pw-inline-confirm-actions">
                <button type="button" className="pw-inline-cancel" onClick={() => setConfirmDeletePath(null)}>{tr("取消", "Cancel")}</button>
                <button type="button" className="pw-inline-danger" onClick={() => { void handleDeleteEntry(confirmDeletePath); }}>{tr("删除", "Delete")}</button>
              </div>
            </div>
          )}

          <div className="pw-tree-scroll">
            {/* Pinned Core Conventions Section */}
            <div className="pw-tree-section">
              <div className="pw-tree-section-title">{tr("核心规范", "Core Conventions")}</div>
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
                  <span className="pw-tree-pill">{tr("规范", "Spec")}</span>
                </button>
              </div>
            </div>

            {/* Project Library Tree (Wiki Docs & Durable Files) */}
            <div className="pw-tree-section">
              <div className="pw-tree-section-head">
                <span className="pw-tree-section-title">{tr("项目资料", "Project Library")}</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {project.wikiCurating && (
                    <span className="pw-tree-pill" title={tr("系统正在后台增量提炼项目资料", "Curating project library incrementally in the background")}>{tr("沉淀中…", "Curating…")}</span>
                  )}
                  {allWikiFiles.length > 0 && (
                    <span className="pw-tree-count">{allWikiFiles.length}</span>
                  )}
                </div>
              </div>

              {filteredWikiNodes.length > 0 ? (
                renderTreeNodes(filteredWikiNodes, 0)
              ) : treeQuery.trim() ? (
                <div className="pw-tree-empty">{tr("未找到匹配文档", "No matching documents")}</div>
              ) : (
                <div className="pw-tree-starters">
                  <div className="pw-tree-empty-hint">
                    {tr(
                      "任务推进中会自动提炼架构、决策与排查要点落库，也可随时手写或套用模板。",
                      "Architecture, decisions, and troubleshooting notes are distilled automatically as tasks progress, or you can write one or start from a template.",
                    )}
                  </div>
                  <div className="pw-starter-chips">
                    {starterTemplates.map((tpl) => (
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
                <div className="pw-tree-section-title">{tr("挂载参考目录", "Mounted References")}</div>
                {tree.referenceGroups.map((group) => (
                  <div key={group.rootKey} className="pw-ref-group">
                    <div className="pw-ref-group-head" title={group.displayPath}>
                      <span className="pw-ref-group-label">{group.label}</span>
                      {!group.exists && <span className="pw-tree-pill" data-tone="warn">{tr("路径缺失", "Missing")}</span>}
                    </div>
                    {group.exists && group.nodes.length > 0 && renderTreeNodes(group.nodes, 0)}
                  </div>
                ))}
              </div>
            )}

            {/* Legacy Pinned MatterDocuments awaiting promotion */}
            {tree && tree.legacyPinnedDocs.length > 0 && (
              <div className="pw-tree-section">
                <div className="pw-tree-section-title">{tr("历史置顶文档", "Legacy Pinned Docs")}</div>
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
                        {promotingDocId === ld.id ? tr("转存中…", "Saving…") : tr("转存 Wiki", "Save to Wiki")}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {projectRoutines.length > 0 && (
              <div className="pw-routines-box">
                <button
                  type="button"
                  className="pw-routines-toggle"
                  aria-expanded={routinesOpen}
                  onClick={() => setRoutinesOpen((v) => !v)}
                >
                  <span>{tr("已记住的办事习惯（{n}）", "Remembered Habits ({n})", { n: projectRoutines.length })}</span>
                  <span className="pw-routines-caret">{routinesOpen ? "▾" : "▸"}</span>
                </button>
                {routinesOpen && (
                  <div className="pw-routines-list">
                    {projectRoutines.map((routine) => {
                      const stepLine = routine.steps
                        .map((s) => {
                          const mode = s.autonomy === "auto"
                            ? tr("自动继续", "auto")
                            : s.autonomy === "async_wait"
                              ? tr("自动等结果", "wait")
                              : tr("停下确认", "ask");
                          return `${s.label}（${mode}）`;
                        })
                        .join(" → ");
                      const isBusy = busyRoutineId === routine.id;
                      return (
                        <div key={routine.id} className="pw-routine-item" data-paused={routine.status === "paused" || undefined}>
                          <div className="pw-routine-head">
                            <span className="pw-routine-title">{routine.title}</span>
                            {routine.status === "paused" && (
                              <span className="pw-routine-tag">{tr("已暂停", "Paused")}</span>
                            )}
                          </div>
                          <div className="pw-routine-steps">{stepLine}</div>
                          <div className="pw-routine-actions">
                            <button
                              type="button"
                              className="pw-routine-act"
                              disabled={isBusy}
                              onClick={() => { void handleToggleRoutineStatus(routine); }}
                            >
                              {routine.status === "paused" ? tr("恢复", "Resume") : tr("暂停", "Pause")}
                            </button>
                            <button
                              type="button"
                              className="pw-routine-act pw-routine-act--danger"
                              disabled={isBusy}
                              onClick={() => { void handleDeleteRoutine(routine.id); }}
                            >
                              {tr("忘记", "Forget")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="pw-tree-foot">
            <button
              type="button"
              className="pw-tree-foot-btn"
              title={tree?.wikiRootPath || tr("在{fm}中打开项目资料库目录", "Reveal project library folder in {fm}", { fm: fileManagerName() })}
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
      {showStagePane && (
      <section ref={stageRef} className="pw-stage" aria-label={activeAsset?.name || doc?.title || tr("项目文档舞台", "Project document stage")}>
        <div className="pw-doc-bar">
          <div className="pw-doc-bar-left">
            {isCompactSidebar ? (
              <SidebarInlineBackButton
                label={tr("返回资料目录", "Back to library tree")}
                onClick={() => {
                  setHistoryOpen(false);
                  setProtectionOpen(false);
                  setInlineDocOpen(false);
                }}
              />
            ) : (
              <Tooltip content={treeOpen ? tr("收起资料目录", "Collapse library tree") : tr("展开资料目录", "Expand library tree")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label={treeOpen ? tr("收起资料目录", "Collapse library tree") : tr("展开资料目录", "Expand library tree")}
                  onClick={() => setTreeOpen((v) => !v)}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" />
                    <path d="M6.2 2.6v10.8" />
                  </svg>
                </button>
              )} />
            )}
            <span className="pw-doc-path" title={doc?.absolutePath || activeAsset?.relativePath}>
              {activeAsset?.relativePath || doc?.relativePath || activeSelection.relativePath}
            </span>
            {!isCompactSidebar && (activeAsset ? (
              <span className="pw-source-tag" data-readonly={activeAsset.readonly || undefined}>
                {activeAsset.source === "reference" ? tr("参考文件 · 只读", "Reference · Read-only") : tr("项目资料文件", "Library File")}
              </span>
            ) : doc && (
              <span className="pw-source-tag" data-readonly={doc.readonly || undefined}>
                {doc.source === "repo_agents"
                  ? tr("仓库原生规范 · 只读", "Repo Spec · Read-only")
                  : doc.source === "reference"
                    ? tr("参考挂载 · 只读", "Reference · Read-only")
                    : doc.relativePath === "AGENTS.md"
                      ? tr("项目总纲 · 自动注入", "Project Spec · Auto-injected")
                      : tr("项目 Wiki", "Project Wiki")}
              </span>
            ))}
            {isDirty && <span className="pw-dirty-pill">{tr("未保存", "Unsaved")}</span>}
            {!isCompactSidebar && !activeAsset && doc && !doc.readonly && doc.currentRevision && (
              <button
                type="button"
                className="pw-ver-pill"
                data-active={historyOpen || undefined}
                title={tr("查看版本历史与演进溯源", "Inspect version history & provenance")}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                <span>v{doc.currentRevision}</span>
              </button>
            )}
            {!isCompactSidebar && !activeAsset && doc && !doc.readonly && doc.currentRevision && (
              <div className="pw-protect-wrap" ref={protectionWrapRef}>
                <button
                  type="button"
                  className="pw-protect-pill"
                  data-protected={doc.trustLevel === 3 ? "true" : "false"}
                  data-open={protectionOpen || undefined}
                  aria-expanded={protectionOpen}
                  title={doc.trustLevel === 3
                    ? tr("已开启 L3 防覆盖保护（点击查看受保护小节或一键解除）", "L3 overwrite protection enabled (click to inspect or unlock)")
                    : tr("允许后台自动增量维护（点击可开启 L3 防覆盖保护）", "Auto-curatable (click to enable L3 overwrite protection)")}
                  onClick={() => setProtectionOpen((v) => !v)}
                >
                  {doc.trustLevel === 3 ? (
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3.2" y="7.2" width="9.6" height="6.4" rx="1.6" />
                      <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 5.2 0v2" />
                    </svg>
                  ) : (
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3.2" y="7.2" width="9.6" height="6.4" rx="1.6" />
                      <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 4.9-1.2" />
                    </svg>
                  )}
                  <span>
                    {doc.trustLevel === 3
                      ? (doc.lockedHeadings && doc.lockedHeadings.length > 0
                          ? tr("已保护 · {count} 节", "Protected · {count}", { count: doc.lockedHeadings.length })
                          : tr("已保护", "Protected"))
                      : tr("自动维护", "Auto")}
                  </span>
                </button>
                {protectionOpen && (
                  <div className="pw-protect-popover" data-ws-popover="open" role="dialog" aria-label={tr("文档保护设置", "Document protection settings")}>
                    <div className="pw-protect-pop-head">
                      <span className="pw-protect-pop-title">
                        {doc.trustLevel === 3
                          ? tr("防覆盖保护已开启（L3）", "Overwrite Protection On (L3)")
                          : tr("允许后台自动维护（L{level}）", "Background Auto-Curation (L{level})", { level: doc.trustLevel ?? 1 })}
                      </span>
                    </div>
                    <p className="pw-protect-pop-desc">
                      {doc.trustLevel === 3
                        ? tr(
                            "后台自动整理可在末尾追加要点或新建小节；修改或删除受保护原文时，会转为待审提案交你确认。",
                            "Background auto-curation may append bullets or add new sections; editing or deleting protected text requires your approval.",
                          )
                        : tr(
                            "后台自动整理可直接增量更新本文档，所有变更均记录版本历史并支持随时回滚。",
                            "Background auto-curation can update this document directly. All changes are versioned and one-click reversible.",
                          )}
                    </p>
                    {doc.trustLevel === 3 && (
                      doc.lockedHeadings && doc.lockedHeadings.length > 0 ? (
                        <div className="pw-protect-headings">
                          <div className="pw-protect-headings-label">
                            {tr("受保护小节（点 × 单独解除）", "Protected sections (click × to unlock)")}
                          </div>
                          <div className="pw-protect-heading-list">
                            {doc.lockedHeadings.map((heading) => (
                              <span key={heading} className="pw-protect-heading-chip">
                                <span className="pw-protect-heading-name" title={heading}>{heading}</span>
                                <button
                                  type="button"
                                  className="pw-protect-heading-remove"
                                  disabled={updatingProtection}
                                  aria-label={tr("解除小节「{heading}」保护", "Unlock section \"{heading}\"", { heading })}
                                  onClick={() => {
                                    const remaining = (doc.lockedHeadings ?? []).filter((h) => h !== heading);
                                    void handleSetProtection(remaining.length > 0, remaining);
                                  }}
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="pw-protect-headings-note">
                          {tr("当前文档无 ## 小节，整篇既有正文均受防改写保护。", "No ## sections found; existing body text is protected against rewrites.")}
                        </div>
                      )
                    )}
                    <div className="pw-protect-pop-actions">
                      {doc.trustLevel === 3 ? (
                        <Button
                          variant="glass"
                          size="small"
                          disabled={updatingProtection}
                          onClick={() => { void handleSetProtection(false); }}
                        >
                          {updatingProtection ? tr("处理中…", "Working…") : tr("解除整篇保护", "Unlock Document")}
                        </Button>
                      ) : (
                        <Button
                          variant="filled"
                          size="small"
                          disabled={updatingProtection}
                          onClick={() => { void handleSetProtection(true); }}
                        >
                          {updatingProtection ? tr("处理中…", "Working…") : tr("开启防覆盖保护（L3）", "Enable Protection (L3)")}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="pw-doc-bar-right">
            {!activeAsset && doc && !doc.readonly && (
              <div className="pw-mode-seg" role="tablist" aria-label={tr("视图模式", "View mode")}>
                {(isCompactSidebar ? (["read", "edit"] as const) : (["read", "edit", "split"] as const)).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="tab"
                    aria-selected={effectiveViewMode === m}
                    className="pw-mode-btn"
                    onClick={() => {
                      if (m !== "read") setInlineDocOpen(true);
                      setViewMode(m);
                    }}
                  >
                    {m === "read" ? tr("阅读", "Read") : m === "edit" ? tr("编辑", "Edit") : tr("分栏", "Split")}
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
                  {tr("放弃", "Discard")}
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={saving}
                  onClick={() => { void handleSave(); }}
                >
                  {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
                </Button>
              </>
            )}

            {!isCompactSidebar && !activeAsset && doc && !doc.readonly && doc.relativePath === "AGENTS.md" && onBootstrapProject && (
              <Button
                variant="glass"
                size="small"
                onClick={() => { void onBootstrapProject(project); }}
              >
                {tr("AI 自动梳理", "AI Curate")}
              </Button>
            )}

            {!isCompactSidebar && activeAsset && onCreateTaskFromDoc && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  const seed = tr(
                    "请基于项目资料文件「{name}」（{path}）推进以下事项：\n",
                    "Please proceed with the following matter based on project library file \"{name}\" ({path}):\n",
                    { name: activeAsset.name, path: activeAsset.relativePath },
                  );
                  onCreateTaskFromDoc({ projectId: project.id, initialText: seed });
                }}
              >
                {tr("基于此文件建任务", "New Task from File")}
              </Button>
            )}

            {!isCompactSidebar && !activeAsset && doc && onCreateTaskFromDoc && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  const seed = tr(
                    "请基于项目文档「{title}」（{path}）推进以下事项：\n",
                    "Please proceed with the following matter based on project document \"{title}\" ({path}):\n",
                    { title: doc.title, path: doc.relativePath },
                  );
                  onCreateTaskFromDoc({ projectId: project.id, initialText: seed });
                }}
              >
                {tr("基于此文档建任务", "New Task from Doc")}
              </Button>
            )}

            {!activeAsset && doc && (
              <Tooltip
                content={docWidthMode === "full"
                  ? tr("切换为限宽显示", "Switch to standard width")
                  : tr("切换为全宽显示", "Switch to full width")}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pw-head-icon-btn"
                    data-width-toggle="true"
                    data-width-mode={docWidthMode}
                    data-active={docWidthMode === "full" || undefined}
                    aria-pressed={docWidthMode === "full"}
                    aria-label={docWidthMode === "full"
                      ? tr("切换为限宽显示", "Switch to standard width")
                      : tr("切换为全宽显示", "Switch to full width")}
                    onClick={handleToggleDocWidth}
                  >
                    <WikiDocWidthGlyph fullWidth={docWidthMode === "full"} />
                  </button>
                )}
              />
            )}

            {!activeAsset && doc && !doc.readonly && (
              <Tooltip content={tr("版本历史与健康巡检", "Version History & Health Audit")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  data-active={historyOpen || undefined}
                  aria-label={tr("版本历史与健康巡检", "Version History & Health Audit")}
                  onClick={() => setHistoryOpen((v) => !v)}
                >
                  <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4" />
                    <path d="M3.2 3.2v2.4h2.4" />
                    <path d="M8 5.2V8l2 1.2" />
                  </svg>
                </button>
              )} />
            )}

            {!activeAsset && doc && (
              <Tooltip content={tr("在外部编辑器打开", "Open in External Editor")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="pw-head-icon-btn"
                  aria-label={tr("在外部编辑器打开", "Open in External Editor")}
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

        {isCompactSidebar && (
          Boolean(
            (activeAsset && activeAsset.readonly)
            || (!activeAsset && doc && (
              doc.readonly
              || doc.currentRevision
              || (doc.relativePath === "AGENTS.md" && onBootstrapProject)
            )),
          )
        ) && (
          <div className="pw-doc-compact-meta">
            {activeAsset?.readonly ? (
              <span className="pw-source-tag" data-readonly="true">
                {tr("参考文件 · 只读", "Reference · Read-only")}
              </span>
            ) : !activeAsset && doc?.readonly ? (
              <span className="pw-source-tag" data-readonly="true">
                {doc.source === "repo_agents"
                  ? tr("仓库原生规范 · 只读", "Repo Spec · Read-only")
                  : tr("参考挂载 · 只读", "Reference · Read-only")}
              </span>
            ) : null}
            {!activeAsset && doc && !doc.readonly && doc.currentRevision && (
              <>
                <button
                  type="button"
                  className="pw-ver-pill"
                  data-active={historyOpen || undefined}
                  title={tr("查看版本历史与演进溯源", "Inspect version history & provenance")}
                  onClick={() => setHistoryOpen((v) => !v)}
                >
                  <span>v{doc.currentRevision}</span>
                </button>
                <div className="pw-protect-wrap" ref={protectionWrapRef}>
                  <button
                    type="button"
                    className="pw-protect-pill"
                    data-protected={doc.trustLevel === 3 ? "true" : "false"}
                    data-open={protectionOpen || undefined}
                    aria-expanded={protectionOpen}
                    title={doc.trustLevel === 3
                      ? tr("已开启 L3 防覆盖保护（点击查看受保护小节或一键解除）", "L3 overwrite protection enabled (click to inspect or unlock)")
                      : tr("允许后台自动增量维护（点击可开启 L3 防覆盖保护）", "Auto-curatable (click to enable L3 overwrite protection)")}
                    onClick={() => setProtectionOpen((v) => !v)}
                  >
                    {doc.trustLevel === 3 ? (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3.2" y="7.2" width="9.6" height="6.4" rx="1.6" />
                        <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 5.2 0v2" />
                      </svg>
                    ) : (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3.2" y="7.2" width="9.6" height="6.4" rx="1.6" />
                        <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 4.9-1.2" />
                      </svg>
                    )}
                    <span>
                      {doc.trustLevel === 3
                        ? (doc.lockedHeadings && doc.lockedHeadings.length > 0
                            ? tr("已保护 · {count} 节", "Protected · {count}", { count: doc.lockedHeadings.length })
                            : tr("已保护", "Protected"))
                        : tr("自动维护", "Auto")}
                    </span>
                  </button>
                  {protectionOpen && (
                    <div className="pw-protect-popover" data-ws-popover="open" role="dialog" aria-label={tr("文档保护设置", "Document protection settings")}>
                      <div className="pw-protect-pop-head">
                        <span className="pw-protect-pop-title">
                          {doc.trustLevel === 3
                            ? tr("防覆盖保护已开启（L3）", "Overwrite Protection On (L3)")
                            : tr("允许后台自动维护（L{level}）", "Background Auto-Curation (L{level})", { level: doc.trustLevel ?? 1 })}
                        </span>
                      </div>
                      <p className="pw-protect-pop-desc">
                        {doc.trustLevel === 3
                          ? tr(
                              "后台自动整理可在末尾追加要点或新建小节；修改或删除受保护原文时，会转为待审提案交你确认。",
                              "Background auto-curation may append bullets or add new sections; editing or deleting protected text requires your approval.",
                            )
                          : tr(
                              "后台自动整理可直接增量更新本文档，所有变更均记录版本历史并支持随时回滚。",
                              "Background auto-curation can update this document directly. All changes are versioned and one-click reversible.",
                            )}
                      </p>
                      {doc.trustLevel === 3 && (
                        doc.lockedHeadings && doc.lockedHeadings.length > 0 ? (
                          <div className="pw-protect-headings">
                            <div className="pw-protect-headings-label">
                              {tr("受保护小节（点 × 单独解除）", "Protected sections (click × to unlock)")}
                            </div>
                            <div className="pw-protect-heading-list">
                              {doc.lockedHeadings.map((heading) => (
                                <span key={heading} className="pw-protect-heading-chip">
                                  <span className="pw-protect-heading-name" title={heading}>{heading}</span>
                                  <button
                                    type="button"
                                    className="pw-protect-heading-remove"
                                    disabled={updatingProtection}
                                    aria-label={tr("解除小节「{heading}」保护", "Unlock section \"{heading}\"", { heading })}
                                    onClick={() => {
                                      const remaining = (doc.lockedHeadings ?? []).filter((h) => h !== heading);
                                      void handleSetProtection(remaining.length > 0, remaining);
                                    }}
                                  >
                                    ×
                                  </button>
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <div className="pw-protect-headings-note">
                            {tr("当前文档无 ## 小节，整篇既有正文均受防改写保护。", "No ## sections found; existing body text is protected against rewrites.")}
                          </div>
                        )
                      )}
                      <div className="pw-protect-pop-actions">
                        {doc.trustLevel === 3 ? (
                          <Button
                            variant="glass"
                            size="small"
                            disabled={updatingProtection}
                            onClick={() => { void handleSetProtection(false); }}
                          >
                            {updatingProtection ? tr("处理中…", "Working…") : tr("解除整篇保护", "Unlock Document")}
                          </Button>
                        ) : (
                          <Button
                            variant="filled"
                            size="small"
                            disabled={updatingProtection}
                            onClick={() => { void handleSetProtection(true); }}
                          >
                            {updatingProtection ? tr("处理中…", "Working…") : tr("开启防覆盖保护（L3）", "Enable Protection (L3)")}
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
            {!activeAsset && doc && !doc.readonly && doc.relativePath === "AGENTS.md" && onBootstrapProject && (
              <Button
                variant="glass"
                size="small"
                className="pw-compact-curate-btn"
                onClick={() => { void onBootstrapProject(project); }}
              >
                {tr("AI 自动梳理", "AI Curate")}
              </Button>
            )}
          </div>
        )}

        {pendingSwitchTarget && (
          <div className="pw-banner" data-tone="info" role="alert">
            <span>{tr("当前文档有未保存修改，切换前要保存吗？", "This document has unsaved changes. Save before switching?")}</span>
            <div className="pw-banner-actions">
              <button
                type="button"
                className="pw-banner-btn"
                onClick={async () => {
                  const target = pendingSwitchTarget;
                  const ok = await handleSave();
                  if (ok) void loadEntry(target.rootKey, target.relativePath, target);
                }}
              >
                {tr("保存并切换", "Save & Switch")}
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => {
                  const target = pendingSwitchTarget;
                  setPendingSwitchTarget(null);
                  void loadEntry(target.rootKey, target.relativePath, target);
                }}
              >
                {tr("放弃修改", "Discard")}
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => setPendingSwitchTarget(null)}
              >
                {tr("留在当前", "Stay")}
              </button>
            </div>
          </div>
        )}

        {missingWikiTarget && (
          <div className="pw-banner" data-tone="info" role="status">
            <span>{tr("双链目标「{target}」尚未创建", "Linked document \"{target}\" doesn't exist yet", { target: missingWikiTarget })}</span>
            <div className="pw-banner-actions">
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => { void createNewDoc(missingWikiTarget); }}
              >
                {tr("立即创建", "Create Now")}
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => setMissingWikiTarget(null)}
              >
                {tr("忽略", "Ignore")}
              </button>
            </div>
          </div>
        )}

        {activeDocProposals.map((prop) => {
          const isOpen = expandedProposalId === prop.id;
          const unified = typeof prop.params?.unifiedDiff === "string" ? prop.params.unifiedDiff : "";
          const busy = resolvingProposalId === prop.id;
          return (
            <div key={prop.id} className="pw-proposal-banner" role="alert">
              <div className="pw-proposal-banner-top">
                <span
                  className="pw-rev-trust"
                  title={tr("触及人工已确认内容，需确认后合入", "Touches user-confirmed content; requires your approval")}
                >
                  {tr("受保护", "Protected")}
                </span>
                <span className="pw-proposal-text">
                  {prop.summary || tr("有一条触及人工已确认内容的待审修订提案", "Pending revision proposal touching protected content")}
                </span>
                <div className="pw-banner-actions">
                  {unified && (
                    <button
                      type="button"
                      className="pw-banner-btn"
                      onClick={() => setExpandedProposalId(isOpen ? null : prop.id)}
                    >
                      {isOpen ? tr("收起差异", "Hide Diff") : tr("查看差异", "View Diff")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="pw-banner-btn"
                    disabled={busy}
                    onClick={() => { void handleResolveProposal(prop.id, "approve"); }}
                  >
                    {busy ? tr("处理中…", "Working…") : tr("批准合入", "Approve")}
                  </button>
                  <button
                    type="button"
                    className="pw-banner-btn"
                    disabled={busy}
                    onClick={() => { void handleResolveProposal(prop.id, "reject"); }}
                  >
                    {tr("驳回", "Reject")}
                  </button>
                </div>
              </div>
              {isOpen && unified && (
                <div className="pw-diff-box">
                  <UnifiedDiffView unified={unified} />
                </div>
              )}
            </div>
          );
        })}

        <div className="pw-doc-body" data-mode={activeAsset ? "asset" : viewMode} data-width={docWidthMode}>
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
                onQuoteSelection={onQuoteSelection}
                scrollVisible={active}
              />
            </div>
          ) : docLoading && !doc ? (
            <div className="pw-doc-loading">{tr("正在读取文档…", "Loading document…")}</div>
          ) : !doc && !showChangeDiff ? (
            <div className="pw-doc-loading">{tr("从左侧选择一份文档查看或编辑", "Select a document from the left to view or edit")}</div>
          ) : !doc || effectiveViewMode === "read" ? (
            <div
              className="pw-read-scroll"
              ref={bindReadScrollRef}
              data-change-highlight={visibleChange && highlightedChange === visibleChange ? "" : undefined}
            >
              {visibleChange?.unavailable && (
                <div className="pw-banner" role="status">{tr("无法载入本次改动", "Could not load selected changes")}</div>
              )}
              {showChangeDiff && visibleChange && (
                <section className="pw-read-article pw-wiki-change-diff" aria-label={tr("本次改动", "Selected changes")}>
                  {visibleChange.diffs.map((diff) => (
                    <UnifiedDiffView key={diff.toSeq} unified={diff.unified} />
                  ))}
                </section>
              )}
              {doc && (
                <article className="pw-read-article">
                  <AgentMarkdown
                    text={renderedMarkdown}
                    incomplete={false}
                    sourceLineHighlights={showChangeDiff ? undefined : visibleChange?.changedLines}
                    onOpenLink={handleMarkdownLink}
                  />
                  <footer className="pw-doc-meta-foot">
                    <span>{doc.absolutePath}</span>
                    {doc.updatedAt > 0 && <span>{tr("更新于 {time}", "Updated {time}", { time: formatUpdatedLabel(doc.updatedAt) })}</span>}
                  </footer>
                </article>
              )}
            </div>
          ) : effectiveViewMode === "edit" ? (
            <div className="pw-editor-wrap">
              <textarea
                ref={editorRef}
                className="pw-editor-textarea"
                value={draftContent}
                spellCheck={false}
                placeholder={tr(
                  "使用 Markdown 编写项目规范或 Wiki 文档，支持 [[文档名]] 双链，{shortcut} 保存…",
                  "Write project conventions or Wiki docs in Markdown. Supports [[wikilinks]]; press {shortcut} to save…",
                  { shortcut: formatShortcutKey("S") },
                )}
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
                  placeholder={tr("Markdown 源码（{shortcut} 保存）…", "Markdown source ({shortcut} to save)…", { shortcut: formatShortcutKey("S") })}
                  onChange={(e) => setDraftContent(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                />
              </div>
              <div ref={bindReadScrollRef} className="pw-read-scroll pw-split-pane pw-split-preview">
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
        <ConversationSelectionQuoteBar
          container={readScrollEl}
          disabled={!onQuoteSelection || !active || !doc || Boolean(activeAsset) || effectiveViewMode === "edit"}
          primaryAction={{
            label: tr("引用", "Quote"),
            shortcutKey: "L",
            onSelect: (quotedText) => {
              if (!onQuoteSelection || !doc) return;
              onQuoteSelection({
                text: quotedText,
                sourceLabel: doc.title || doc.relativePath,
                includeSourceInPrompt: true,
              });
            },
          }}
        />
      </section>
      )}

      {historyOpen && (
        <ProjectWikiHistoryDrawer
          project={project}
          matterId={matterId}
          activeRelativePath={!activeAsset && doc && !doc.readonly ? doc.relativePath : undefined}
          refreshKey={historyRefreshKey + (project.wikiRevision ?? 0)}
          onClose={() => setHistoryOpen(false)}
          onOpenLink={onOpenLink}
          onSelectFile={(relPath, highlightDiff) => {
            if (highlightDiff) {
              requestSelectDoc("wiki", relPath, undefined, highlightDiff);
              return;
            }
            setInlineDocOpen(true);
            if (isCompactSidebar) setHistoryOpen(false);
            void loadEntry("wiki", relPath);
          }}
          onRestored={() => {
            setHistoryRefreshKey((n) => n + 1);
            void loadTree();
            if (doc && !doc.readonly) {
              void loadEntry(doc.rootKey, doc.relativePath);
            }
          }}
        />
      )}
    </div>
  );
}
