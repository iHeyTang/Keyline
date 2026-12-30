import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { WorkspaceFileWriteResult } from "../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../shared/code-highlight";
import { useI18n } from "../shared/i18n";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentVisual } from "./AgentVisual";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import type { DraftQuoteLike } from "../shared/conversation-selection-quote";
import { formatShortcutKey } from "../shared/platform-copy";
import {
  FileTypeIcon,
  WorkspaceFileActions,
  WorkspaceFilePreview,
} from "./AgentArtifactPreview";
import {
  base64ToBytes,
  readWorkspaceFileSliceRpc,
  type WorkspaceFileTarget,
} from "./agent-image";
import {
  detectArtifactPreviewKind,
  fileExtension,
  formatArtifactSize,
  isLikelyUtf8Text,
  parseDelimitedTable,
} from "./artifact-preview-model";
import {
  canEditFileInWorkspaceEditor,
  computeEnterAutoIndent,
  computeLineAndCol,
  detectEditorLanguage,
  findTextMatches,
  indentLinesInText,
  MAX_INLINE_EDIT_BYTES,
  type TextSearchMatch,
} from "./conversation-files-model";
import { usePersistentScrollPosition } from "./usePersistentScrollPosition";

export interface WorkspaceFileDraft {
  content: string;
  baseContent: string;
  mtimeMs: number;
}

export interface WorkspaceFileEditorProps {
  target: WorkspaceFileTarget;
  fileKey?: string;
  compact?: boolean;
  writable?: boolean;
  draft?: WorkspaceFileDraft | null;
  onDraftChange?: (draft: WorkspaceFileDraft | null, fileKey?: string) => void;
  onSaved?: (saved: { size: number; updatedAt: number; mtimeMs: number }, fileKey?: string) => void;
  leadingAction?: ReactNode;
  onOpenLink: (href: string) => void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  scrollScopeKey?: string;
  scrollVisible?: boolean;
  reloadNonce?: number;
}

type EditorViewMode = "edit" | "preview" | "split";

const MAX_HIGHLIGHT_TEXT_LEN = 80_000;
const CHUNK_READ_SIZE = 512 * 1024;
const isMacPlatform = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");

function errorText(err: unknown, fallback: string): string {
  const msg = typeof err === "string" ? err : err instanceof Error ? err.message : "";
  return msg.trim() || fallback;
}

function renderTextWithSearchHighlights(
  text: string,
  matches: readonly TextSearchMatch[],
  activeIndex: number,
): ReactNode {
  if (matches.length === 0) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!;
    if (m.start > cursor) {
      nodes.push(text.slice(cursor, m.start));
    }
    nodes.push(
      <mark
        key={i}
        className="kfe-find-mark"
        data-active={i === activeIndex ? "true" : undefined}
      >
        {text.slice(m.start, m.end)}
      </mark>,
    );
    cursor = m.end;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function SearchMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="m10.6 10.6 2.8 2.8" />
    </svg>
  );
}

function WrapMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 4h11M2.5 8h8.2a2.2 2.2 0 1 1 0 4.4H8.6" />
      <path d="m10.2 10.8-1.8 1.6 1.8 1.6M2.5 12h3.4" />
    </svg>
  );
}

function CopyMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.2" y="5.2" width="8.2" height="8.2" rx="1.6" />
      <path d="M10.8 5.2V3.8A1.6 1.6 0 0 0 9.2 2.2H3.8A1.6 1.6 0 0 0 2.2 3.8v5.4a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </svg>
  );
}

function CheckMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="m3.4 8.3 3 3 6.2-6.4" />
    </svg>
  );
}

function FormatMiniGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.2 3.2c-1 0-1.5.5-1.5 1.5v1.8c0 .8-.4 1.5-1.2 1.5.8 0 1.2.7 1.2 1.5v1.8c0 1 .5 1.5 1.5 1.5" />
      <path d="M10.8 3.2c1 0 1.5.5 1.5 1.5v1.8c0 .8.4 1.5 1.2 1.5-.8 0-1.2.7-1.2 1.5v1.8c0 1-.5 1.5-1.5 1.5" />
    </svg>
  );
}

export function WorkspaceFileEditor({
  target,
  fileKey,
  compact = false,
  writable = true,
  draft,
  onDraftChange,
  onSaved,
  leadingAction,
  onOpenLink,
  onQuoteSelection,
  scrollScopeKey,
  scrollVisible = true,
  reloadNonce = 0,
}: WorkspaceFileEditorProps) {
  const { tr } = useI18n();
  const canEditCandidate = useMemo(
    () => canEditFileInWorkspaceEditor({ name: target.name, mimeType: target.mimeType, size: target.size }),
    [target.name, target.mimeType, target.size],
  );
  const effectiveWritable = Boolean(writable && isTauri() && canEditCandidate);
  const lang = useMemo(() => detectEditorLanguage(target.name), [target.name]);
  const previewKind = useMemo(
    () => detectArtifactPreviewKind({ name: target.name, mimeType: target.mimeType }),
    [target.name, target.mimeType],
  );
  const hasPreviewMode = Boolean(
    lang.isMarkdown || lang.isHtml || lang.isCsv || lang.isSvg || lang.isVisual,
  );
  const targetIdentity = `${target.scope}:${target.agentId ?? ""}:${target.taskId ?? ""}:${target.orgId ?? ""}:${target.projectId ?? ""}:${target.rootKey ?? ""}:${target.rootPath ?? ""}:${target.relativePath}`;

  const rootRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [editorWidth, setEditorWidth] = useState(0);

  const [loadState, setLoadState] = useState<"loading" | "ready" | "binary" | "error">(() => (
    !canEditCandidate ? "binary" : draft ? "ready" : "loading"
  ));
  const [loadError, setLoadError] = useState("");
  const [content, setContent] = useState<string>(() => draft?.content ?? "");
  const [baseContent, setBaseContent] = useState<string>(() => draft?.baseContent ?? "");
  const [mtimeMs, setMtimeMs] = useState<number>(() => draft?.mtimeMs ?? target.updatedAt ?? 0);
  const [fileSize, setFileSize] = useState<number>(target.size);

  const [viewMode, setViewMode] = useState<EditorViewMode>(() => {
    if (draft && draft.content !== draft.baseContent) return "edit";
    if (lang.isMarkdown || lang.isHtml || lang.isCsv || lang.isSvg || lang.isVisual) {
      return target.size === 0 ? "edit" : "preview";
    }
    return "edit";
  });
  const [wordWrap, setWordWrap] = useState<boolean>(() => Boolean(lang.isMarkdown || lang.id === "text"));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [conflictMtime, setConflictMtime] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const [cursorOffset, setCursorOffset] = useState(0);
  const [selectionLength, setSelectionLength] = useState(0);

  const [findOpen, setFindOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const isDirty = loadState === "ready" && content !== baseContent;
  const canSplitMarkdown = Boolean(lang.isMarkdown && editorWidth >= 620);
  const effectiveViewMode: EditorViewMode = !hasPreviewMode
    ? "edit"
    : viewMode === "split" && !canSplitMarkdown
      ? "edit"
      : viewMode;

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setEditorWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [targetIdentity, loadState]);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const targetIdentityRef = useRef(targetIdentity);
  targetIdentityRef.current = targetIdentity;
  const fileKeyRef = useRef(fileKey);
  fileKeyRef.current = fileKey;
  const reloadAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    reloadAbortRef.current?.abort();
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const readFullTextFromDisk = useCallback(async (signal?: AbortSignal) => {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalBytes = 0;
    let latestMtime = target.updatedAt ?? 0;

    for (;;) {
      signal?.throwIfAborted();
      const res = await readWorkspaceFileSliceRpc(target, offset, CHUNK_READ_SIZE);
      signal?.throwIfAborted();
      if (typeof res.mtimeMs === "number" && res.mtimeMs > 0) {
        latestMtime = res.mtimeMs;
      }
      if (res.size > MAX_INLINE_EDIT_BYTES) {
        return { kind: "binary" as const };
      }
      const bytes = base64ToBytes(res.base64);
      if (offset === 0 && !isLikelyUtf8Text(bytes)) {
        return { kind: "binary" as const };
      }
      chunks.push(bytes);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_INLINE_EDIT_BYTES) {
        return { kind: "binary" as const };
      }
      if (res.nextOffset == null || bytes.byteLength === 0) {
        break;
      }
      offset = res.nextOffset;
    }

    const merged = new Uint8Array(totalBytes);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    return {
      kind: "text" as const,
      text,
      size: totalBytes,
      mtimeMs: latestMtime,
    };
  }, [target]);

  const prevIdentityRef = useRef<string | null>(null);
  const prevReloadNonceRef = useRef(reloadNonce);
  const readFullTextFromDiskRef = useRef(readFullTextFromDisk);
  readFullTextFromDiskRef.current = readFullTextFromDisk;

  useEffect(() => {
    const isInitialLoad = prevIdentityRef.current === null;
    const identityChanged = !isInitialLoad && prevIdentityRef.current !== targetIdentity;
    const reloadTriggered = prevReloadNonceRef.current !== reloadNonce;
    prevIdentityRef.current = targetIdentity;
    prevReloadNonceRef.current = reloadNonce;

    // Only reload from disk on initial mount, switching to another file, or explicit reloadNonce bump.
    // Metadata updates after saving (size/updatedAt) must NEVER re-fetch and clobber post-save typing.
    if (!isInitialLoad && !identityChanged && !reloadTriggered) {
      return;
    }

    if (!canEditCandidate) {
      setLoadState("binary");
      return;
    }

    // On pure refresh nudge, do not discard unsaved user edits.
    if (!isInitialLoad && !identityChanged && reloadTriggered && isDirtyRef.current) {
      return;
    }

    reloadAbortRef.current?.abort();
    reloadAbortRef.current = null;

    if (isInitialLoad || identityChanged) {
      setSaveError("");
      setConflictMtime(null);
      setSavedAt(null);
      setCursorOffset(0);
      setSelectionLength(0);
      setFindOpen(false);
      setReplaceOpen(false);
      setWordWrap(Boolean(lang.isMarkdown || lang.id === "text"));
      const existingDraft = draftRef.current;
      if (existingDraft) {
        setContent(existingDraft.content);
        setBaseContent(existingDraft.baseContent);
        setMtimeMs(existingDraft.mtimeMs);
        setFileSize(new TextEncoder().encode(existingDraft.content).byteLength);
        setLoadState("ready");
        setViewMode(
          existingDraft.content !== existingDraft.baseContent
            ? "edit"
            : hasPreviewMode
              ? (existingDraft.content.length === 0 ? "edit" : "preview")
              : "edit",
        );
        return;
      }
      setViewMode(
        hasPreviewMode && target.size > 0 ? "preview" : "edit",
      );
    }

    const controller = new AbortController();
    reloadAbortRef.current = controller;
    if (isInitialLoad || identityChanged) setLoadState("loading");
    setLoadError("");

    void (async () => {
      try {
        const result = await readFullTextFromDiskRef.current(controller.signal);
        if (controller.signal.aborted || targetIdentityRef.current !== targetIdentity) return;
        if (result.kind === "binary") {
          setLoadState("binary");
          return;
        }
        setContent(result.text);
        setBaseContent(result.text);
        setMtimeMs(result.mtimeMs);
        setFileSize(result.size);
        setLoadState("ready");
        if ((isInitialLoad || identityChanged) && hasPreviewMode && result.text.length === 0) {
          setViewMode("edit");
        }
      } catch (err) {
        if (controller.signal.aborted || targetIdentityRef.current !== targetIdentity) return;
        setLoadError(errorText(err, tr("读取文件失败。", "Failed to read file.")));
        setLoadState("error");
      }
    })();

    return () => controller.abort();
  }, [
    targetIdentity,
    reloadNonce,
    canEditCandidate,
    hasPreviewMode,
    lang.id,
    lang.isMarkdown,
    target.size,
    tr,
  ]);

  const updateContent = useCallback((nextText: string) => {
    setContent(nextText);
    setSaveError("");
    if (nextText === baseContent) {
      onDraftChangeRef.current?.(null, fileKeyRef.current);
    } else {
      onDraftChangeRef.current?.({ content: nextText, baseContent, mtimeMs }, fileKeyRef.current);
    }
  }, [baseContent, mtimeMs]);

  const handleSave = useCallback(async (force = false) => {
    if (!effectiveWritable || loadState !== "ready" || saving) return;
    if (!force && content === baseContent) return;
    const capturedIdentity = targetIdentity;
    const capturedKey = fileKeyRef.current;
    const capturedContent = content;
    setSaving(true);
    setSaveError("");
    try {
      const res = await invoke<WorkspaceFileWriteResult>("agent_workspace_rpc", {
        method: "workspace_file_write",
        args: {
          scope: target.scope,
          ...(target.agentId ? { agentId: target.agentId } : {}),
          ...(target.taskId ? { taskId: target.taskId } : {}),
          ...(target.orgId ? { orgId: target.orgId } : {}),
          ...(target.projectId ? { projectId: target.projectId } : {}),
          ...(target.rootKey ? { rootKey: target.rootKey } : {}),
          ...(target.rootPath ? { rootPath: target.rootPath } : {}),
          relativePath: target.relativePath,
          content: capturedContent,
          ...(!force && mtimeMs > 0 ? { expectedMtimeMs: mtimeMs } : {}),
          force,
        },
      });
      if (!res.ok && res.conflict) {
        if (targetIdentityRef.current === capturedIdentity) {
          setConflictMtime(res.currentMtimeMs);
        }
        return;
      }
      if (res.ok) {
        onDraftChangeRef.current?.(null, capturedKey);
        onSavedRef.current?.({ size: res.size, updatedAt: res.updatedAt, mtimeMs: res.mtimeMs }, capturedKey);
        if (targetIdentityRef.current === capturedIdentity) {
          setConflictMtime(null);
          setBaseContent(capturedContent);
          setMtimeMs(res.mtimeMs);
          setFileSize(res.size);
          setSavedAt(Date.now());
        }
      }
    } catch (err) {
      if (targetIdentityRef.current === capturedIdentity) {
        setSaveError(errorText(err, tr("保存文件失败。", "Failed to save file.")));
      }
    } finally {
      if (targetIdentityRef.current === capturedIdentity) {
        setSaving(false);
      }
    }
  }, [effectiveWritable, loadState, saving, content, baseContent, target, targetIdentity, mtimeMs, tr]);

  const handleReloadFromDisk = useCallback(async () => {
    const capturedIdentity = targetIdentity;
    const capturedKey = fileKeyRef.current;
    reloadAbortRef.current?.abort();
    const controller = new AbortController();
    reloadAbortRef.current = controller;
    setConflictMtime(null);
    setSaveError("");
    setLoadState("loading");
    try {
      const result = await readFullTextFromDisk(controller.signal);
      if (controller.signal.aborted || targetIdentityRef.current !== capturedIdentity) return;
      if (result.kind === "binary") {
        setLoadState("binary");
        return;
      }
      setContent(result.text);
      setBaseContent(result.text);
      setMtimeMs(result.mtimeMs);
      setFileSize(result.size);
      setLoadState("ready");
      onDraftChangeRef.current?.(null, capturedKey);
    } catch (err) {
      if (controller.signal.aborted || targetIdentityRef.current !== capturedIdentity) return;
      setLoadError(errorText(err, tr("重新加载文件失败。", "Failed to reload file.")));
      setLoadState("error");
    }
  }, [readFullTextFromDisk, targetIdentity, tr]);

  const handleRevert = useCallback(() => {
    setContent(baseContent);
    setConflictMtime(null);
    setSaveError("");
    onDraftChangeRef.current?.(null, fileKeyRef.current);
  }, [baseContent]);

  const handleCopyContent = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1400);
    } catch {
      /* ignore clipboard error */
    }
  }, [content]);

  const jsonValidationError = useMemo(() => {
    if (!lang.isJson || loadState !== "ready" || !content.trim()) return null;
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "JSON 语法错误";
    }
  }, [lang.isJson, loadState, content]);

  const handleFormatJson = useCallback(() => {
    if (!lang.isJson || !effectiveWritable) return;
    try {
      const formatted = `${JSON.stringify(JSON.parse(content), null, 2)}\n`;
      if (formatted !== content) {
        updateContent(formatted);
      }
      setSaveError("");
    } catch (err) {
      setSaveError(errorText(err, tr("JSON 格式有误，无法自动格式化。", "Invalid JSON cannot be formatted.")));
    }
  }, [lang.isJson, effectiveWritable, content, updateContent, tr]);

  const matches = useMemo(
    () => (findOpen && findQuery ? findTextMatches(content, findQuery, findCaseSensitive) : []),
    [findOpen, findQuery, content, findCaseSensitive],
  );

  useEffect(() => {
    if (matches.length === 0) {
      setActiveMatchIdx(0);
    } else if (activeMatchIdx >= matches.length) {
      setActiveMatchIdx(0);
    }
  }, [matches.length, activeMatchIdx]);

  // Scroll the newly highlighted search match into view AFTER React commits data-active="true",
  // without stealing focus from the Find input so pressing Enter repeatedly cycles matches cleanly.
  useEffect(() => {
    if (!findOpen || matches.length === 0) return;
    const activeMark = rootRef.current?.querySelector<HTMLElement>(".kfe-find-mark[data-active='true']");
    activeMark?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [findOpen, activeMatchIdx, matches]);

  const stepMatch = useCallback((delta: 1 | -1) => {
    if (matches.length === 0) return;
    const next = (activeMatchIdx + delta + matches.length) % matches.length;
    setActiveMatchIdx(next);
    const hit = matches[next];
    if (hit) {
      setCursorOffset(hit.start);
      setSelectionLength(hit.end - hit.start);
    }
  }, [matches, activeMatchIdx]);

  const handleReplaceCurrent = useCallback(() => {
    if (!effectiveWritable || matches.length === 0) return;
    const current = matches[activeMatchIdx] ?? matches[0];
    if (!current) return;
    const nextText = `${content.slice(0, current.start)}${replaceText}${content.slice(current.end)}`;
    updateContent(nextText);
    const nextCaret = current.start + replaceText.length;
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }, [effectiveWritable, matches, activeMatchIdx, content, replaceText, updateContent]);

  const handleReplaceAll = useCallback(() => {
    if (!effectiveWritable || !findQuery || matches.length === 0) return;
    let out = "";
    let last = 0;
    for (const m of matches) {
      out += content.slice(last, m.start) + replaceText;
      last = m.end;
    }
    out += content.slice(last);
    updateContent(out);
  }, [effectiveWritable, findQuery, matches, content, replaceText, updateContent]);

  const openFindBar = useCallback((withReplace = false) => {
    if (effectiveViewMode === "preview") {
      setViewMode("edit");
    }
    const ta = textareaRef.current;
    if (ta && ta.selectionEnd > ta.selectionStart) {
      const selected = content.slice(ta.selectionStart, ta.selectionEnd);
      if (selected && !selected.includes("\n") && selected.length <= 120) {
        setFindQuery(selected);
      }
    }
    setFindOpen(true);
    if (withReplace) setReplaceOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, [effectiveViewMode, content]);

  const handleEditorContainerKeyDown = useCallback((e: ReactKeyboardEvent) => {
    const mod = isMacPlatform ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      e.stopPropagation();
      void handleSave(false);
      return;
    }
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      openFindBar(false);
      return;
    }
    if (mod && e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      openFindBar(true);
      return;
    }
    if (e.key === "Escape" && findOpen) {
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(false);
      textareaRef.current?.focus();
    }
  }, [handleSave, openFindBar, findOpen]);

  const handleQuoteCodeSelection = useCallback(() => {
    if (!onQuoteSelection) return;
    const ta = textareaRef.current;
    if (!ta || ta.selectionEnd <= ta.selectionStart) return;
    const selected = content.slice(ta.selectionStart, ta.selectionEnd);
    if (!selected.trim()) return;
    onQuoteSelection({
      text: selected,
      sourceLabel: target.relativePath || target.name,
      includeSourceInPrompt: true,
    });
  }, [content, onQuoteSelection, target.name, target.relativePath]);

  const handleTextareaKeyDown = useCallback((e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const ta = e.currentTarget;
    const mod = isMacPlatform ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l" && onQuoteSelection && ta.selectionEnd > ta.selectionStart) {
      e.preventDefault();
      e.stopPropagation();
      handleQuoteCodeSelection();
      return;
    }
    if (!effectiveWritable) return;

    if (e.key === "Tab") {
      e.preventDefault();
      const result = indentLinesInText(content, ta.selectionStart, ta.selectionEnd, e.shiftKey, 2);
      updateContent(result.text);
      requestAnimationFrame(() => {
        ta.setSelectionRange(result.selectionStart, result.selectionEnd);
        setCursorOffset(result.selectionStart);
        setSelectionLength(result.selectionEnd - result.selectionStart);
      });
      return;
    }

    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const result = computeEnterAutoIndent(content, ta.selectionStart, ta.selectionEnd, 2);
      updateContent(result.text);
      requestAnimationFrame(() => {
        ta.setSelectionRange(result.selectionStart, result.selectionEnd);
        setCursorOffset(result.selectionStart);
        setSelectionLength(0);
      });
    }
  }, [effectiveWritable, content, updateContent, onQuoteSelection, handleQuoteCodeSelection]);

  const syncCaret = useCallback((ta: HTMLTextAreaElement) => {
    setCursorOffset(ta.selectionStart);
    setSelectionLength(Math.max(0, ta.selectionEnd - ta.selectionStart));
  }, []);

  const lineCount = useMemo(() => {
    if (!content) return 1;
    let count = 1;
    for (let i = 0; i < content.length; i += 1) {
      if (content.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [content]);

  const lineNumbers = useMemo(() => {
    const arr = new Array<number>(lineCount);
    for (let i = 0; i < lineCount; i += 1) arr[i] = i + 1;
    return arr;
  }, [lineCount]);

  const cursorPos = useMemo(() => computeLineAndCol(content, cursorOffset), [content, cursorOffset]);
  const lineEnding = useMemo(() => (content.includes("\r\n") ? "CRLF" : "LF"), [content]);

  const highlightedBackdrop = useMemo(() => {
    if (findOpen && findQuery && matches.length > 0) {
      return renderTextWithSearchHighlights(content, matches, activeMatchIdx);
    }
    if (content.length > MAX_HIGHLIGHT_TEXT_LEN || lang.id === "text" || lang.id === "markdown") {
      return content;
    }
    return renderHighlightedCode(content, lang.id);
  }, [content, lang.id, findOpen, findQuery, matches, activeMatchIdx]);

  const parsedCsv = useMemo(() => {
    if (!lang.isCsv || loadState !== "ready" || effectiveViewMode !== "preview") return null;
    const delimiter = fileExtension(target.name) === "tsv" ? "\t" : ",";
    return parseDelimitedTable(content, delimiter, 400);
  }, [lang.isCsv, loadState, effectiveViewMode, target.name, content]);

  const [svgBlobUrl, setSvgBlobUrl] = useState("");
  useEffect(() => {
    if (!lang.isSvg || loadState !== "ready" || effectiveViewMode !== "preview") {
      setSvgBlobUrl("");
      return;
    }
    const url = URL.createObjectURL(new Blob([content], { type: "image/svg+xml" }));
    setSvgBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [lang.isSvg, loadState, effectiveViewMode, content]);

  const editorScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: scrollScopeKey && loadState === "ready"
      ? `${scrollScopeKey}::editor:${targetIdentity}:${effectiveViewMode}`
      : null,
    ready: loadState === "ready",
    visible: scrollVisible,
  });

  const [previewPaneEl, setPreviewPaneEl] = useState<HTMLDivElement | null>(null);
  const bindPreviewPaneRef = useCallback((node: HTMLDivElement | null) => {
    if (effectiveViewMode === "preview") {
      editorScrollRef(node);
    }
    setPreviewPaneEl(node);
  }, [editorScrollRef, effectiveViewMode]);

  if (loadState === "binary") {
    return (
      <WorkspaceFilePreview
        target={target}
        compact={compact}
        leadingAction={leadingAction}
        onOpenLink={onOpenLink}
        onQuoteSelection={onQuoteSelection}
        scrollScopeKey={scrollScopeKey}
        scrollVisible={scrollVisible}
      />
    );
  }

  const modKeyLabel = isMacPlatform ? "⌘" : "Ctrl+";
  const showCodePane = effectiveViewMode === "edit" || effectiveViewMode === "split";
  const showPreviewPane = hasPreviewMode && (effectiveViewMode === "preview" || effectiveViewMode === "split");

  const renderPreviewCanvas = () => {
    if (lang.isMarkdown) {
      return (
        <article className="kfe-preview-markdown agent-file-document">
          <AgentMarkdown text={content || tr("*（空文件）*", "*(Empty file)*")} incomplete={false} onOpenLink={onOpenLink} />
        </article>
      );
    }
    if (lang.isHtml) {
      return (
        <iframe
          className="kfe-preview-iframe"
          sandbox="allow-scripts"
          srcDoc={content}
          title={target.name}
        />
      );
    }
    if (lang.isSvg && svgBlobUrl) {
      return (
        <div className="kfe-preview-svg-stage">
          <img src={svgBlobUrl} alt={target.name} />
        </div>
      );
    }
    if (lang.isCsv && parsedCsv && parsedCsv.headers.length > 0) {
      return (
        <div className="agent-csv-wrap kfe-preview-csv">
          <table className="agent-csv-table">
            <thead>
              <tr>
                {parsedCsv.headers.map((header, idx) => <th key={idx}>{header}</th>)}
              </tr>
            </thead>
            <tbody>
              {parsedCsv.rows.map((cells, rIdx) => (
                <tr key={rIdx}>
                  {parsedCsv.headers.map((_, cIdx) => <td key={cIdx}>{cells[cIdx] ?? ""}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    if (lang.isVisual) {
      return (
        <div className="kfe-preview-visual">
          <AgentVisual visual={{ kind: lang.isVisual, source: content }} />
        </div>
      );
    }
    return null;
  };

  return (
    <section
      ref={rootRef}
      className="kfe-editor"
      data-compact={compact || undefined}
      data-dirty={isDirty || undefined}
      aria-label={tr("编辑器 {name}", "Editor {name}", { name: target.name })}
      onKeyDown={handleEditorContainerKeyDown}
    >
      <header className="kfe-header">
        <div className="kfe-header-left">
          {leadingAction}
          <span className="kfe-header-icon" data-kind={previewKind} aria-hidden="true">
            <FileTypeIcon kind={previewKind} />
          </span>
          <div className="kfe-header-meta">
            <div className="kfe-header-title-row">
              <strong className="kfe-header-name" title={target.relativePath}>{target.name}</strong>
              {isDirty && (
                <span
                  className="kfe-dirty-dot"
                  title={tr("有未保存的修改", "Unsaved changes")}
                  aria-label={tr("未保存", "Unsaved")}
                />
              )}
              {!effectiveWritable && (
                <span className="kfe-readonly-badge">{tr("只读", "Read-only")}</span>
              )}
            </div>
            {!compact && target.relativePath !== target.name && (
              <span className="kfe-header-path pp-mono" title={target.relativePath}>
                {target.relativePath}
              </span>
            )}
          </div>
        </div>

        <div className="kfe-header-actions">
          {hasPreviewMode && loadState === "ready" && (
            <div className="agent-file-mode-tabs" role="tablist" aria-label={tr("切换视图模式", "Switch view mode")}>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === "preview"}
                className="agent-file-mode-tab"
                onClick={() => setViewMode("preview")}
              >
                {lang.isCsv ? tr("表格", "Table") : tr("预览", "Preview")}
              </button>
              {canSplitMarkdown && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveViewMode === "split"}
                  className="agent-file-mode-tab"
                  onClick={() => setViewMode("split")}
                >
                  {tr("分屏", "Split")}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === "edit"}
                className="agent-file-mode-tab"
                onClick={() => setViewMode("edit")}
              >
                {effectiveWritable ? tr("编辑", "Edit") : tr("源码", "Source")}
              </button>
            </div>
          )}

          {lang.isJson && effectiveWritable && loadState === "ready" && showCodePane && (
            <Tooltip content={jsonValidationError ? tr("JSON 语法错误", "Invalid JSON") : tr("格式化 JSON", "Format JSON")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kfe-icon-btn"
                data-error={jsonValidationError ? "true" : undefined}
                aria-label={tr("格式化 JSON", "Format JSON")}
                onClick={handleFormatJson}
              >
                <FormatMiniGlyph />
              </button>
            )} />
          )}

          {loadState === "ready" && showCodePane && (
            <>
              <Tooltip content={tr("查找与替换 ({mod}F)", "Find & Replace ({mod}F)", { mod: modKeyLabel })} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="kfe-icon-btn"
                  data-active={findOpen || undefined}
                  aria-label={tr("查找", "Find")}
                  onClick={() => (findOpen ? setFindOpen(false) : openFindBar(false))}
                >
                  <SearchMiniGlyph />
                </button>
              )} />
              <Tooltip content={wordWrap ? tr("关闭自动换行", "Disable word wrap") : tr("开启自动换行", "Enable word wrap")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="kfe-icon-btn"
                  data-active={wordWrap || undefined}
                  aria-label={tr("切换自动换行", "Toggle word wrap")}
                  onClick={() => setWordWrap((v) => !v)}
                >
                  <WrapMiniGlyph />
                </button>
              )} />
            </>
          )}

          {loadState === "ready" && (
            <Tooltip content={copied ? tr("已复制", "Copied") : tr("复制全文", "Copy text")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kfe-icon-btn"
                aria-label={tr("复制全文", "Copy text")}
                onClick={() => { void handleCopyContent(); }}
              >
                {copied ? <CheckMiniGlyph /> : <CopyMiniGlyph />}
              </button>
            )} />
          )}

          {isDirty && effectiveWritable && (
            <div className="kfe-save-group">
              <button
                type="button"
                className="kfe-revert-btn"
                onClick={handleRevert}
                disabled={saving}
              >
                {tr("还原", "Revert")}
              </button>
              <Button
                variant="filled"
                size="small"
                disabled={saving}
                onClick={() => { void handleSave(false); }}
              >
                {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
              </Button>
            </div>
          )}

          <WorkspaceFileActions target={target} compact />
        </div>
      </header>

      {conflictMtime !== null && (
        <div className="kfe-conflict-bar" role="alert">
          <span>{tr("磁盘上的文件已被其他进程（或伙伴）修改。", "This file was modified externally on disk.")}</span>
          <div className="kfe-conflict-actions">
            <Button variant="filled" size="small" disabled={saving} onClick={() => { void handleSave(true); }}>
              {tr("覆盖保存", "Overwrite")}
            </Button>
            <Button variant="glass" size="small" onClick={() => { void handleReloadFromDisk(); }}>
              {tr("重新加载", "Reload")}
            </Button>
            <button type="button" className="kfe-text-btn" onClick={() => setConflictMtime(null)}>
              {tr("忽略", "Dismiss")}
            </button>
          </div>
        </div>
      )}

      {saveError && (
        <div className="kfe-error-banner" role="alert">
          <span>{saveError}</span>
          <button type="button" onClick={() => setSaveError("")} aria-label={tr("关闭提示", "Dismiss")}>×</button>
        </div>
      )}

      {findOpen && loadState === "ready" && showCodePane && (
        <div className="kfe-find-bar" role="search" aria-label={tr("文内查找", "Find in file")}>
          <div className="kfe-find-row">
            {effectiveWritable && (
              <button
                type="button"
                className="kfe-find-toggle"
                aria-expanded={replaceOpen}
                aria-label={tr("切换替换栏", "Toggle replace")}
                onClick={() => setReplaceOpen((v) => !v)}
              >
                {replaceOpen ? "▾" : "▸"}
              </button>
            )}
            <input
              ref={findInputRef}
              type="text"
              className="kfe-find-input"
              placeholder={tr("查找…", "Find…")}
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setActiveMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setFindOpen(false);
                  textareaRef.current?.focus();
                }
              }}
            />
            <span className="kfe-find-count">
              {findQuery
                ? (matches.length > 0 ? `${activeMatchIdx + 1}/${matches.length}` : tr("无结果", "0/0"))
                : ""}
            </span>
            <button
              type="button"
              className="kfe-find-opt"
              data-active={findCaseSensitive || undefined}
              title={tr("区分大小写", "Match case")}
              onClick={() => setFindCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <button type="button" className="kfe-find-opt" disabled={matches.length === 0} onClick={() => stepMatch(-1)} aria-label={tr("上一个匹配", "Previous match")}>↑</button>
            <button type="button" className="kfe-find-opt" disabled={matches.length === 0} onClick={() => stepMatch(1)} aria-label={tr("下一个匹配", "Next match")}>↓</button>
            <button type="button" className="kfe-find-opt" onClick={() => { setFindOpen(false); textareaRef.current?.focus(); }} aria-label={tr("关闭查找", "Close find")}>×</button>
          </div>
          {replaceOpen && effectiveWritable && (
            <div className="kfe-find-row kfe-replace-row">
              <span className="kfe-find-spacer" />
              <input
                type="text"
                className="kfe-find-input"
                placeholder={tr("替换为…", "Replace with…")}
                value={replaceText}
                onChange={(e) => setReplaceText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleReplaceCurrent();
                  }
                }}
              />
              <button type="button" className="kfe-find-action" disabled={matches.length === 0} onClick={handleReplaceCurrent}>
                {tr("替换", "Replace")}
              </button>
              <button type="button" className="kfe-find-action" disabled={matches.length === 0} onClick={handleReplaceAll}>
                {tr("全部", "All")}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="kfe-body" data-mode={effectiveViewMode}>
        {loadState === "loading" ? (
          <div className="kfe-center-state">
            <p className="pp-ws-empty-desc">{tr("正在读取文件…", "Loading file…")}</p>
          </div>
        ) : loadState === "error" ? (
          <div className="kfe-center-state">
            <p className="kfe-error-inline" role="alert">{loadError}</p>
            <Button variant="glass" size="small" onClick={() => { void handleReloadFromDisk(); }}>
              {tr("重试", "Retry")}
            </Button>
          </div>
        ) : (
          <>
            {showCodePane && (
              <div
                ref={effectiveViewMode === "edit" ? editorScrollRef : undefined}
                className="kfe-code-scroll"
                data-wrap={wordWrap ? "true" : "false"}
                onMouseDown={(e) => {
                  if (e.target === e.currentTarget) {
                    textareaRef.current?.focus();
                  }
                }}
              >
                <div className="kfe-code-grid" data-wrap={wordWrap ? "true" : "false"}>
                  {!wordWrap && (
                    <div className="kfe-gutter" aria-hidden="true">
                      {lineNumbers.map((num) => (
                        <span
                          key={num}
                          className="kfe-gutter-line"
                          data-active={num === cursorPos.line ? "true" : undefined}
                        >
                          {num}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="kfe-code-stage" data-wrap={wordWrap ? "true" : "false"}>
                    <pre className="kfe-code-backdrop" aria-hidden="true">
                      {highlightedBackdrop}
                      {"\n"}
                    </pre>
                    <textarea
                      ref={textareaRef}
                      className="kfe-code-textarea"
                      aria-label={tr("编辑 {name}", "Edit {name}", { name: target.name })}
                      value={content}
                      readOnly={!effectiveWritable}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoComplete="off"
                      autoCorrect="off"
                      wrap={wordWrap ? "soft" : "off"}
                      onChange={(e) => {
                        updateContent(e.target.value);
                        syncCaret(e.currentTarget);
                      }}
                      onKeyDown={handleTextareaKeyDown}
                      onKeyUp={(e) => syncCaret(e.currentTarget)}
                      onClick={(e) => syncCaret(e.currentTarget)}
                      onSelect={(e) => syncCaret(e.currentTarget)}
                    />
                  </div>
                </div>
              </div>
            )}

            {showPreviewPane && (
              <div
                ref={bindPreviewPaneRef}
                className="kfe-preview-pane"
                data-full-bleed={(lang.isHtml || lang.isCsv || lang.isSvg) || undefined}
              >
                {renderPreviewCanvas()}
              </div>
            )}
          </>
        )}
      </div>

      <ConversationSelectionQuoteBar
        container={previewPaneEl}
        disabled={!onQuoteSelection || !scrollVisible || !showPreviewPane || loadState !== "ready"}
        primaryAction={{
          label: tr("引用", "Quote"),
          shortcutKey: "L",
          onSelect: (quotedText) => {
            if (!onQuoteSelection) return;
            onQuoteSelection({
              text: quotedText,
              sourceLabel: target.relativePath || target.name,
              includeSourceInPrompt: true,
            });
          },
        }}
      />

      {loadState === "ready" && (
        <footer className="kfe-statusbar">
          <div className="kfe-status-left">
            {showCodePane && (
              <span className="kfe-status-item pp-mono">
                {tr("行 {line}, 列 {col}", "Ln {line}, Col {col}", { line: cursorPos.line, col: cursorPos.col })}
                {selectionLength > 0 ? tr(" (已选 {n})", " ({n} selected)", { n: selectionLength }) : ""}
              </span>
            )}
            {showCodePane && selectionLength > 0 && onQuoteSelection && (
              <button
                type="button"
                className="kfe-quote-btn"
                title={tr("将选中内容引用到主对话 ({shortcut})", "Quote selection into main chat ({shortcut})", { shortcut: formatShortcutKey("L") })}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleQuoteCodeSelection}
              >
                <span>{tr("引用", "Quote")}</span>
                <kbd>{formatShortcutKey("L")}</kbd>
              </button>
            )}
            {jsonValidationError && (
              <span className="kfe-status-item kfe-status-warn" title={jsonValidationError}>
                {tr("JSON 语法有误", "Invalid JSON")}
              </span>
            )}
            {isDirty && effectiveWritable ? (
              <span className="kfe-status-item kfe-status-dirty">
                {tr("未保存 · {mod}S 保存", "Unsaved · {mod}S to save", { mod: modKeyLabel })}
              </span>
            ) : savedAt ? (
              <span className="kfe-status-item kfe-status-saved">
                {tr("已保存", "Saved")}
              </span>
            ) : null}
          </div>
          <div className="kfe-status-right">
            <span className="kfe-status-item">{lang.label}</span>
            <span className="kfe-status-item">UTF-8</span>
            <span className="kfe-status-item">{lineEnding}</span>
            <span className="kfe-status-item">{formatArtifactSize(fileSize)}</span>
          </div>
        </footer>
      )}
    </section>
  );
}
