import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, CapsuleSelect, SegmentedCapsule, TextField, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile, MatterDocument, MatterDocumentKind, MatterDocumentRevision, MatterDocumentStatus,
} from "../../packages/agent/protocol.ts";
import { AgentMarkdown } from "./AgentMarkdown";
import { docExportFileName, docExportMimeType } from "./doc-open-model";
import { FileOpenMenuTrigger, FileOpenSplitButton } from "./FileOpenMenu";
import { getFileViewerSubState, patchFileViewerSubState } from "./file-preview-scroll-store";
import { usePersistentScrollPosition } from "./usePersistentScrollPosition";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import type { DraftQuoteLike } from "../shared/conversation-selection-quote";
import {
  StreamCard,
  StreamCardHeader,
  StreamCardIcon,
  StreamCardPill,
} from "../shared/StreamCard";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n, tr as globalTr, getIntlLocale } from "../shared/i18n";

export const DOC_STATUS_META: Record<MatterDocumentStatus, { readonly label: string; readonly tone: "ok" | "warn" | "busy" | "muted" }> = {
  draft: { get label() { return globalTr("草稿", "Draft"); }, tone: "muted" },
  proposed: { get label() { return globalTr("待批准", "Pending Approval"); }, tone: "warn" },
  approved: { get label() { return globalTr("已批准", "Approved"); }, tone: "ok" },
  changes_requested: { get label() { return globalTr("待修改", "Changes Requested"); }, tone: "busy" },
  archived: { get label() { return globalTr("已归档", "Archived"); }, tone: "muted" },
};

/** Documents only surface an explicit status chip when archived; no approval workflow statuses are shown. */
export function getVisibleDocStatusMeta(
  doc: Pick<MatterDocument, "kind" | "status">,
  _opts?: { includeDraftForPlan?: boolean },
): { label: string; tone: "ok" | "warn" | "busy" | "muted" } | null {
  if (doc.status !== "archived") return null;
  return { label: DOC_STATUS_META.archived.label, tone: DOC_STATUS_META.archived.tone };
}

const DOC_KIND_LABEL: Record<MatterDocumentKind, string> = {
  get review() { return globalTr("评审", "Review"); },
  get spec() { return globalTr("规格", "Spec"); },
  get doc() { return globalTr("文档", "Doc"); },
};

const shortClockFormatters = new Map<string, Intl.DateTimeFormat>();
const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

function formatShortClock(ts: number): string {
  const locale = getIntlLocale();
  let fmt = shortClockFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
    shortClockFormatters.set(locale, fmt);
  }
  return fmt.format(ts);
}

function formatShortDate(ts: number): string {
  const locale = getIntlLocale();
  let fmt = shortDateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: "2-digit", day: "2-digit" });
    shortDateFormatters.set(locale, fmt);
  }
  return fmt.format(ts);
}

export function formatRelativeDay(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return globalTr("刚刚", "Just now");
  if (diff < 3_600_000) return globalTr("{n} 分钟前", "{n}m ago", { n: Math.floor(diff / 60_000) });
  const today = new Date();
  const d = new Date(ts);
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  if (sameDay) {
    return globalTr("{n} 小时前", "{n}h ago", { n: Math.max(1, Math.floor(diff / 3_600_000)) });
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate()
  ) {
    return globalTr("昨天 {time}", "Yesterday {time}", { time: formatShortClock(ts) });
  }
  return formatShortDate(ts);
}

/** Paperclip-style inline pill: [ 📄 Open Plan in the sidebar ] */
export function InlinePlanSidebarButton({
  doc,
  active,
  onOpen,
}: {
  doc: MatterDocument;
  active?: boolean;
  onOpen: (doc: MatterDocument) => void;
}) {
  const { isEn } = useI18n();
  const statusMeta = getVisibleDocStatusMeta(doc);
  return (
    <button
      type="button"
      className="pp-inline-plan-pill"
      data-active={active || undefined}
      onClick={() => onOpen(doc)}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
        <path d="M9.5 2.5V6H13M5.5 8.8h5M5.5 11.2h3.6" />
      </svg>
      <span>
        {isEn ? (
          <>Open <strong className="pp-inline-plan-name">{doc.title || "Plan"}</strong> in sidebar</>
        ) : (
          <>在侧栏打开 <strong className="pp-inline-plan-name">{doc.title || "Plan"}</strong></>
        )}
      </span>
      <span className="pp-mono pp-inline-plan-rev">v{doc.currentRevision}</span>
      {statusMeta && (
        <span className="pp-doc-status-chip" data-tone={statusMeta.tone}>{statusMeta.label}</span>
      )}
    </button>
  );
}

/** Unified resource-category inline DOC attachment card built on StreamCard */
export function InlineDocAttachmentCard({
  doc,
  active,
  onOpen,
}: {
  doc: MatterDocument;
  active?: boolean;
  onOpen: (doc: MatterDocument) => void;
}) {
  const { tr } = useI18n();
  const [actionError, setActionError] = useState("");
  const desktop = isTauri();
  const fileName = useMemo(() => docExportFileName(doc), [doc.title, doc.docKey, doc.format]);
  const mimeType = useMemo(() => docExportMimeType(doc.format), [doc.format]);
  const statusMeta = getVisibleDocStatusMeta(doc);
  const pillTone = statusMeta?.tone === "ok"
    ? "ready"
    : statusMeta?.tone === "warn"
      ? "warn"
      : statusMeta?.tone === "muted"
        ? "muted"
        : "accent";
  const subtitle = `${formatRelativeDay(doc.updatedAt)} · v${doc.currentRevision}`;
  const docPayload = { id: doc.id, rootTaskId: doc.rootTaskId ?? null };
  return (
    <StreamCard
      as={desktop ? undefined : "button"}
      category="resource"
      tone="neutral"
      size="compact"
      interactive={!desktop}
      active={active}
      className="pp-inline-doc-stream-card"
      onClick={desktop ? undefined : () => onOpen(doc)}
    >
      <StreamCardHeader
        onPrimaryClick={desktop ? () => onOpen(doc) : undefined}
        primaryAriaLabel={desktop ? tr("打开 {title}", "Open {title}", { title: doc.title }) : undefined}
        leading={(
          <StreamCardIcon tone="doc">
            <span>DOC</span>
          </StreamCardIcon>
        )}
        title={doc.title}
        titleAttr={doc.title}
        badge={statusMeta ? <StreamCardPill tone={pillTone}>{statusMeta.label}</StreamCardPill> : undefined}
        subtitle={subtitle}
        trailing={desktop ? (
          <FileOpenSplitButton
            fileName={fileName}
            mimeType={mimeType}
            onPreviewFallback={() => onOpen(doc)}
            onOpenWithApp={(app) => invoke<void>("agent_doc_open", { ...docPayload, appPath: app.id })}
            onRevealInFileManager={() => invoke<void>("agent_doc_reveal", docPayload)}
            onSaveCopy={async () => { await invoke<boolean>("agent_doc_save", docPayload); }}
            saveCopyLabel={tr("下载副本", "Download Copy")}
            onError={setActionError}
          />
        ) : (
          <span className="kl-sc-nav-hint" aria-hidden="true">{tr("打开 →", "Open →")}</span>
        )}
      />
      {actionError && <p className="agent-file-save-error keyline-error-text" role="alert">{actionError}</p>}
    </StreamCard>
  );
}

function defaultNewDocDraft(documents: MatterDocument[]): {
  key: string;
  title: string;
  kind: MatterDocumentKind;
  content: string;
  summary: string;
} {
  return {
    key: `doc-${documents.length + 1}.md`,
    title: globalTr("新文档.md", "New Document.md"),
    kind: "doc",
    content: globalTr("# 标题\n\n", "# Title\n\n"),
    summary: globalTr("初始版本", "Initial version"),
  };
}

export function DocumentSidebar({
  documents,
  activeDocId,
  agentsById,
  defaultChannelId,
  defaultRootTaskId,
  embedded = false,
  leadingAction,
  initialMode = "read",
  hideDocSelect = false,
  hideNewButton = false,
  onSelectDoc,
  onCancelCreate,
  onClose,
  onDocumentChanged,
  onOpenLink,
  projectId,
  pinnedDocIds = [],
  scrollScopeKey,
  scrollVisible = true,
  onQuoteSelection,
}: {
  documents: MatterDocument[];
  activeDocId: string | null;
  agentsById: Map<string, AgentProfile>;
  defaultChannelId?: string;
  defaultRootTaskId?: string;
  embedded?: boolean;
  leadingAction?: ReactNode;
  initialMode?: "read" | "create";
  hideDocSelect?: boolean;
  hideNewButton?: boolean;
  onSelectDoc: (docId: string) => void;
  onCancelCreate?: () => void;
  onClose?: () => void;
  onDocumentChanged: (doc: MatterDocument) => Promise<void> | void;
  onOpenLink: (url: string) => void;
  projectId?: string;
  pinnedDocIds?: readonly string[];
  scrollScopeKey?: string;
  scrollVisible?: boolean;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
}) {
  const { tr } = useI18n();
  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === activeDocId) ?? documents[0] ?? null,
    [documents, activeDocId],
  );
  const [loadedDoc, setLoadedDoc] = useState<{ key: string; document: MatterDocument | null }>();
  const [docRequest, retryDocRequest] = useState(0);
  const deferredDocId = selectedDoc?.contentDeferred ? selectedDoc.id : undefined;
  const deferredRootId = selectedDoc?.rootTaskId ?? defaultRootTaskId;
  const docKey = deferredDocId ? `${deferredDocId}:${selectedDoc?.currentRevision}` : undefined;
  const hydratedDoc = docKey && loadedDoc?.key === docKey ? loadedDoc.document : undefined;
  // Metadata updates do not create a new content revision.
  const activeDoc = hydratedDoc && selectedDoc && selectedDoc.updatedAt > hydratedDoc.updatedAt
    ? { ...selectedDoc, content: hydratedDoc.content, contentDeferred: false }
    : hydratedDoc || selectedDoc;
  const bodyUnavailable = Boolean(docKey && !hydratedDoc);

  useEffect(() => {
    if (!deferredDocId || !docKey) return;
    let mounted = true;
    void invoke<MatterDocument | null>("agent_workspace_rpc", {
      method: "doc_get",
      args: { id: deferredDocId, ...(deferredRootId ? { rootTaskId: deferredRootId } : {}) },
    }).then(
      (document) => { if (mounted) setLoadedDoc({ key: docKey, document: document?.id === deferredDocId ? document : null }); },
      () => { if (mounted) setLoadedDoc({ key: docKey, document: null }); },
    );
    return () => { mounted = false; };
  }, [deferredDocId, deferredRootId, docKey, docRequest]);

  const initialDraft = useMemo(
    () => (initialMode === "create" ? defaultNewDocDraft(documents) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const initialDocViewKey = scrollScopeKey && initialMode !== "create" && selectedDoc
    ? `${scrollScopeKey}::doc:${selectedDoc.id}`
    : null;
  const [mode, setMode] = useState<"read" | "edit" | "history" | "create">(() => {
    if (initialMode === "create") return "create";
    const saved = initialDocViewKey ? getFileViewerSubState(initialDocViewKey)?.docMode : undefined;
    return saved === "history" ? "history" : initialMode;
  });
  const docViewStateKey = scrollScopeKey && activeDoc ? `${scrollScopeKey}::doc:${activeDoc.id}` : null;
  const prevDocViewKeyRef = useRef<string | null>(docViewStateKey);
  const [editTitle, setEditTitle] = useState(initialDraft?.title ?? "");
  const [editKind, setEditKind] = useState<MatterDocumentKind>(initialDraft?.kind ?? "doc");
  const [editKey, setEditKey] = useState(initialDraft?.key ?? "doc-1.md");
  const [editContent, setEditContent] = useState(initialDraft?.content ?? "");
  const [editSummary, setEditSummary] = useState(initialDraft?.summary ?? "");
  const [revisions, setRevisions] = useState<MatterDocumentRevision[]>([]);
  const [loadingRevs, setLoadingRevs] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinnedOverride, setPinnedOverride] = useState<Record<string, boolean>>({});
  const showNotice = useNotice();
  const isActiveDocPinned = activeDoc
    ? (pinnedOverride[activeDoc.id] ?? pinnedDocIds.includes(activeDoc.id))
    : false;

  const handlePromoteToProjectWiki = async () => {
    if (!projectId || !activeDoc || pinBusy) return;
    setPinBusy(true);
    try {
      const res = await invoke<{ document: { relativePath: string }; updatedExisting?: boolean }>("agent_workspace_rpc", {
        method: "project_wiki_promote_doc",
        args: {
          projectId,
          documentId: activeDoc.id,
        },
      });
      setPinnedOverride((prev) => ({ ...prev, [activeDoc.id]: true }));
      const pathHint = res?.document?.relativePath
        ? tr("（{path}）", " ({path})", { path: res.document.relativePath })
        : "";
      showNotice(
        res?.updatedExisting
          ? tr("已同步更新项目 Wiki{pathHint}", "Synced update to Project Wiki{pathHint}", { pathHint })
          : tr("已归档到项目 Wiki{pathHint}，后续任务将自动索引", "Archived to Project Wiki{pathHint}; future tasks will index it automatically", { pathHint }),
      );
    } catch {
      showNotice(tr("归档到项目 Wiki 失败，请重试", "Failed to archive to Project Wiki. Please try again."), { tone: "error" });
    } finally {
      setPinBusy(false);
    }
  };

  useEffect(() => {
    if (!activeDoc) {
      setMode((curr) => (curr === "create" ? curr : "read"));
      return;
    }
    if (mode !== "create") {
      setEditTitle(activeDoc.title);
      setEditKind(activeDoc.kind);
      setEditKey(activeDoc.docKey);
      setEditContent(activeDoc.content);
      setEditSummary("");
    }
  }, [activeDoc?.id, activeDoc?.currentRevision, bodyUnavailable]);

  useEffect(() => {
    if (prevDocViewKeyRef.current === docViewStateKey) return;
    prevDocViewKeyRef.current = docViewStateKey;
    if (mode === "create") return;
    const savedMode = docViewStateKey ? getFileViewerSubState(docViewStateKey)?.docMode : undefined;
    setMode(savedMode === "history" ? "history" : "read");
  }, [docViewStateKey, mode]);

  const selectDocViewMode = (nextMode: "read" | "edit" | "history") => {
    setMode(nextMode);
    if (docViewStateKey && (nextMode === "read" || nextMode === "history")) {
      patchFileViewerSubState(docViewStateKey, {
        docMode: nextMode === "history" ? "history" : undefined,
      });
    }
  };

  const bodyScrollStorageKey = scrollScopeKey && activeDoc && (mode === "read" || mode === "history")
    ? `${scrollScopeKey}::doc:${activeDoc.id}:${mode}`
    : null;
  const bodyScrollReady = mode === "read" ? !bodyUnavailable : (mode === "history" && !loadingRevs);
  const [bodyScrollEl, setBodyScrollEl] = useState<HTMLDivElement | null>(null);
  const bodyScrollRef = usePersistentScrollPosition<HTMLDivElement>({
    storageKey: bodyScrollStorageKey,
    ready: bodyScrollReady,
    visible: scrollVisible,
  });
  const bindBodyScrollRef = useCallback((node: HTMLDivElement | null) => {
    bodyScrollRef(node);
    setBodyScrollEl(node);
  }, [bodyScrollRef]);

  useEffect(() => {
    if (mode !== "history" || !activeDoc) return;
    let mounted = true;
    setLoadingRevs(true);
    void invoke<MatterDocumentRevision[]>("agent_workspace_rpc", {
      method: "doc_revisions",
      args: { documentId: activeDoc.id, limit: 30 },
    })
      .then((list) => {
        if (mounted) setRevisions(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (mounted) setRevisions([]);
      })
      .finally(() => {
        if (mounted) setLoadingRevs(false);
      });
    return () => { mounted = false; };
  }, [mode, activeDoc?.id, activeDoc?.currentRevision]);

  const startNewDoc = () => {
    const draft = defaultNewDocDraft(documents);
    setEditKey(draft.key);
    setEditTitle(draft.title);
    setEditKind(draft.kind);
    setEditContent(draft.content);
    setEditSummary(draft.summary);
    showNotice("");
    setMode("create");
  };

  const handleSave = async () => {
    if (saving || !editTitle.trim()) return;
    setSaving(true);
    showNotice("");
    try {
      const isCreate = mode === "create" || !activeDoc;
      const saved = await invoke<MatterDocument>("agent_workspace_rpc", {
        method: "doc_upsert",
        args: {
          ...(isCreate ? {} : { id: activeDoc.id, baseRevision: activeDoc.currentRevision }),
          ...(defaultChannelId ? { channelId: defaultChannelId } : {}),
          ...(defaultRootTaskId ? { rootTaskId: defaultRootTaskId } : {}),
          docKey: editKey.trim() || editTitle.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || "doc",
          title: editTitle.trim(),
          kind: editKind,
          content: editContent,
          summary: editSummary.trim() || (isCreate ? tr("老板新建文档", "Created by user") : tr("老板修订内容", "Revised by user")),
          authorType: "user",
        },
      });
      await onDocumentChanged(saved);
      onSelectDoc(saved.id);
      setMode("read");
      showNotice(tr("已保存 v{rev}", "Saved v{rev}", { rev: saved.currentRevision }));
    } catch (err) {
      showNotice(typeof err === "string" ? err : err instanceof Error ? err.message : tr("保存失败。", "Failed to save."), { tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreRevision = async (rev: MatterDocumentRevision) => {
    if (!activeDoc || saving) return;
    setSaving(true);
    showNotice("");
    try {
      const saved = await invoke<MatterDocument>("agent_workspace_rpc", {
        method: "doc_upsert",
        args: {
          id: activeDoc.id,
          docKey: activeDoc.docKey,
          title: activeDoc.title,
          kind: activeDoc.kind,
          content: rev.content,
          summary: tr("从历史版本 v{rev} 恢复", "Restored from revision v{rev}", { rev: rev.revision }),
          authorType: "user",
        },
      });
      await onDocumentChanged(saved);
      setMode("read");
      showNotice(tr("已恢复自 v{from}，生成 v{to}", "Restored from v{from} as v{to}", { from: rev.revision, to: saved.currentRevision }));
    } catch (err) {
      showNotice(typeof err === "string" ? err : tr("恢复版本失败。", "Failed to restore revision."), { tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    if (!activeDoc) return;
    try {
      await copyTextToClipboard(activeDoc.content);
      showNotice(tr("已复制到剪贴板", "Copied to clipboard"));
    } catch {
      showNotice(tr("复制失败，请重试。", "Copy failed. Please try again."), { tone: "error" });
    }
  };

  const authorAgent = activeDoc?.authorAgentId ? agentsById.get(activeDoc.authorAgentId) : undefined;
  const statusMeta = activeDoc ? getVisibleDocStatusMeta(activeDoc) : null;

  return (
    <aside className={`pp-doc-sidebar ${embedded ? "pp-doc-sidebar-embedded" : ""}`} aria-label={tr("文档侧栏", "Documents sidebar")}>
      <header className="pp-doc-sidebar-head">
        <div className="pp-doc-sidebar-top">
          <div className="pp-doc-sidebar-top-lead">
            {leadingAction}
            {!hideDocSelect && documents.length > 0 && mode !== "create" && activeDoc ? (
              <CapsuleSelect
                variant="compact"
                aria-label={tr("切换文档", "Switch document")}
                selectedLabel={`${DOC_KIND_LABEL[activeDoc.kind]} · ${activeDoc.title}`}
                value={activeDoc.id}
                onChange={(e) => {
                  showNotice("");
                  onSelectDoc(e.target.value);
                  setMode("read");
                }}
              >
                {documents.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {DOC_KIND_LABEL[doc.kind]} · {doc.title} (v{doc.currentRevision})
                  </option>
                ))}
              </CapsuleSelect>
            ) : (
              <strong
                className="pp-doc-sidebar-heading"
                title={mode === "create" ? tr("新建文档", "New Document") : (activeDoc?.title || tr("文档", "Docs"))}
              >
                {mode === "create" ? tr("新建文档", "New Document") : (activeDoc?.title || tr("文档", "Docs"))}
              </strong>
            )}
          </div>
          {((!hideNewButton && mode !== "create") || onClose) && (
            <div className="pp-doc-sidebar-head-btns">
              {!hideNewButton && mode !== "create" && (
                <Button variant="glass" size="small" onClick={startNewDoc}>{tr("+ 新建", "+ New")}</Button>
              )}
              {onClose && (
                <Tooltip content={tr("关闭文档侧栏", "Close document sidebar")} placement="down" renderAnchor={(props) => (
                  <Button {...props} variant="text" size="small" aria-label={tr("关闭文档侧栏", "Close document sidebar")} onClick={onClose}>×</Button>
                )} />
              )}
            </div>
          )}
        </div>

        {activeDoc && mode !== "create" && (
          <div className="pp-doc-sidebar-subbar">
            <div className="pp-doc-meta-chips">
              {statusMeta && (
                <span className="pp-doc-status-chip" data-tone={statusMeta.tone}>{statusMeta.label}</span>
              )}
              <span className="pp-mono pp-doc-rev-tag">v{activeDoc.currentRevision}</span>
              <span className="pp-doc-author-tag">
                {activeDoc.authorType === "user" ? tr("你", "You") : (authorAgent?.name ?? tr("伙伴", "Partner"))} · {formatRelativeDay(activeDoc.updatedAt)}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <SegmentedCapsule aria-label={tr("文档视图模式", "Document view mode")}>
                <Button variant="capsule" aria-pressed={mode === "read"} onClick={() => selectDocViewMode("read")}>{tr("阅读", "Read")}</Button>
                <Button variant="capsule" disabled={bodyUnavailable} aria-pressed={mode === "edit"} onClick={() => selectDocViewMode("edit")}>{tr("编辑", "Edit")}</Button>
                <Button variant="capsule" aria-pressed={mode === "history"} onClick={() => selectDocViewMode("history")}>{tr("历史", "History")}</Button>
              </SegmentedCapsule>
              {projectId && (
                <Button
                  variant="text"
                  size="small"
                  disabled={pinBusy}
                  onClick={() => { void handlePromoteToProjectWiki(); }}
                >
                  {isActiveDocPinned ? tr("更新到 Wiki", "Update Wiki") : tr("归档到 Wiki", "Archive to Wiki")}
                </Button>
              )}
              <Button variant="text" size="small" disabled={bodyUnavailable} onClick={() => { void handleCopy(); }}>
                {tr("复制", "Copy")}
              </Button>
              {isTauri() && (
                <FileOpenMenuTrigger
                  fileName={docExportFileName(activeDoc)}
                  mimeType={docExportMimeType(activeDoc.format)}
                  tooltipPlacement="down"
                  preferUp={false}
                  saveCopyLabel={tr("下载副本", "Download Copy")}
                  onOpenWithApp={(app) => invoke<void>("agent_doc_open", {
                    id: activeDoc.id,
                    rootTaskId: activeDoc.rootTaskId ?? defaultRootTaskId ?? null,
                    appPath: app.id,
                  })}
                  onRevealInFileManager={() => invoke<void>("agent_doc_reveal", {
                    id: activeDoc.id,
                    rootTaskId: activeDoc.rootTaskId ?? defaultRootTaskId ?? null,
                  })}
                  onSaveCopy={async () => {
                    await invoke<boolean>("agent_doc_save", {
                      id: activeDoc.id,
                      rootTaskId: activeDoc.rootTaskId ?? defaultRootTaskId ?? null,
                    });
                  }}
                  onError={(msg) => {
                    if (msg) showNotice(msg, { tone: "error" });
                  }}
                />
              )}
            </div>
          </div>
        )}
      </header>

      <div ref={bindBodyScrollRef} className="pp-doc-sidebar-body">
        {bodyUnavailable && (mode === "read" || mode === "edit") ? (
          <div className="pp-ws-empty">
            {hydratedDoc === null ? (
              <Button variant="glass" size="small" onClick={() => {
                setLoadedDoc(undefined);
                retryDocRequest((attempt) => attempt + 1);
              }}>
                {tr("读取文档失败，点击重试", "Could not load the document. Click to retry.")}
              </Button>
            ) : <div role="status">{tr("正在读取文档…", "Loading document…")}</div>}
          </div>
        ) : mode === "create" || mode === "edit" ? (
          <div className="pp-doc-editor-form">
            <div className="pp-doc-editor-grid">
              <TextField
                aria-label={tr("文档标题", "Document title")}
                value={editTitle}
                placeholder={tr("输入文档标题", "Enter a document title")}
                onChange={(e) => setEditTitle(e.target.value)}
              />
              <CapsuleSelect
                variant="compact"
                aria-label={tr("文档类型", "Document type")}
                selectedLabel={DOC_KIND_LABEL[editKind]}
                value={editKind}
                onChange={(e) => setEditKind(e.target.value as MatterDocumentKind)}
              >
                <option value="doc">{tr("Doc（通用文档）", "Doc (General Document)")}</option>
                <option value="spec">{tr("Spec（规格说明）", "Spec (Specification)")}</option>
                <option value="review">{tr("Review（审校报告）", "Review (Review Report)")}</option>
              </CapsuleSelect>
            </div>
            <textarea
              className="pp-doc-editor-textarea"
              value={editContent}
              placeholder={tr("输入 Markdown 文档内容…", "Write Markdown content…")}
              onChange={(e) => setEditContent(e.target.value)}
            />
            <div className="pp-doc-editor-foot">
              <TextField
                aria-label={tr("修订说明", "Revision note")}
                value={editSummary}
                placeholder={tr("本次修订说明（可选）…", "Revision summary (optional)…")}
                onChange={(e) => setEditSummary(e.target.value)}
              />
              <div style={{ display: "flex", gap: 8 }}>
                <Button
                  variant="text"
                  onClick={() => {
                    if (mode === "create" && onCancelCreate) {
                      onCancelCreate();
                    } else {
                      setMode("read");
                    }
                  }}
                >
                  {tr("取消", "Cancel")}
                </Button>
                <button
                  type="button"
                  className="pp-btn-primary"
                  disabled={saving || !editTitle.trim()}
                  onClick={() => { void handleSave(); }}
                >
                  {saving
                    ? tr("保存中…", "Saving…")
                    : (mode === "create"
                        ? tr("创建文档", "Create Document")
                        : tr("保存 v{rev}", "Save v{rev}", { rev: (activeDoc?.currentRevision ?? 0) + 1 }))}
                </button>
              </div>
            </div>
          </div>
        ) : mode === "history" && activeDoc ? (
          <div className="pp-doc-revisions">
            {loadingRevs ? (
              <div className="pp-empty-note">{tr("正在读取修订历史…", "Loading revision history…")}</div>
            ) : revisions.length === 0 ? (
              <div className="pp-empty-note">{tr("暂无修订记录。", "No revisions yet.")}</div>
            ) : (
              revisions.map((rev) => {
                const revAuthor = rev.authorAgentId ? agentsById.get(rev.authorAgentId) : undefined;
                const isCurrent = rev.revision === activeDoc.currentRevision;
                return (
                  <div key={rev.id} className="pp-doc-rev-card">
                    <div className="pp-doc-rev-head">
                      <span className="pp-mono" style={{ fontWeight: 600 }}>v{rev.revision}</span>
                      <span className="pp-doc-author-tag">
                        {rev.authorType === "user" ? tr("你", "You") : (revAuthor?.name ?? tr("伙伴", "Partner"))} · {formatRelativeDay(rev.createdAt)}
                      </span>
                      {isCurrent ? (
                        <span className="pp-doc-status-chip" data-tone="ok">{tr("当前版本", "Current")}</span>
                      ) : (
                        <Button variant="glass" size="small" disabled={saving} onClick={() => { void handleRestoreRevision(rev); }}>
                          {tr("恢复", "Restore")}
                        </Button>
                      )}
                    </div>
                    {rev.summary && <div className="pp-doc-rev-summary">{rev.summary}</div>}
                    <pre className="pp-doc-rev-snippet">{rev.content.slice(0, 260)}{rev.content.length > 260 ? "…" : ""}</pre>
                  </div>
                );
              })
            )}
          </div>
        ) : activeDoc ? (
          <div className="pp-doc-reader">
            <AgentMarkdown text={activeDoc.content || tr("_（文档内容为空，点击上方「编辑」开始撰写）_", "_(This document is empty. Click \"Edit\" above to start writing.)_")} incomplete={false} onOpenLink={onOpenLink} />
          </div>
        ) : (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">{tr("暂无文档", "No documents yet")}</div>
            <p className="pp-ws-empty-desc">{tr("可在这里查看和编辑版本化文档。", "Read and edit versioned documents here.")}</p>
            <Button variant="glass" size="small" onClick={startNewDoc}>{tr("+ 手动新建文档", "+ New Document")}</Button>
          </div>
        )}
      </div>
      <ConversationSelectionQuoteBar
        container={bodyScrollEl}
        disabled={!onQuoteSelection || !scrollVisible || !activeDoc || bodyUnavailable || mode !== "read"}
        primaryAction={{
          label: tr("引用", "Quote"),
          shortcutKey: "L",
          onSelect: (quotedText) => {
            if (!onQuoteSelection || !activeDoc) return;
            onQuoteSelection({
              text: quotedText,
              sourceLabel: activeDoc.title || tr("文档", "Document"),
              includeSourceInPrompt: true,
            });
          },
        }}
      />
    </aside>
  );
}
