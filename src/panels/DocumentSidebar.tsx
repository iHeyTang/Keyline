import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, CapsuleSelect, SegmentedCapsule, TextField, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile, MatterDocument, MatterDocumentKind, MatterDocumentRevision, MatterDocumentStatus,
} from "../../packages/agent/protocol.ts";
import { AgentMarkdown } from "./AgentMarkdown";
import { SelectionAnnotationRegion } from "./SelectionAnnotationRegion";
import {
  StreamCard,
  StreamCardHeader,
  StreamCardIcon,
  StreamCardPill,
} from "../shared/StreamCard";

export const DOC_STATUS_META: Record<MatterDocumentStatus, { label: string; tone: "ok" | "warn" | "busy" | "muted" }> = {
  draft: { label: "草稿", tone: "muted" },
  proposed: { label: "待批准", tone: "warn" },
  approved: { label: "已批准", tone: "ok" },
  changes_requested: { label: "待修改", tone: "busy" },
  archived: { label: "已归档", tone: "muted" },
};

/** Approval status badges only apply to Plan documents; reading docs (review/spec/doc) never show "待批准". */
export function getVisibleDocStatusMeta(
  doc: Pick<MatterDocument, "kind" | "status">,
  opts?: { includeDraftForPlan?: boolean },
): { label: string; tone: "ok" | "warn" | "busy" | "muted" } | null {
  if (doc.status === "archived") return DOC_STATUS_META.archived;
  if (doc.kind !== "plan") return null;
  if (doc.status === "draft" && !opts?.includeDraftForPlan) return null;
  return DOC_STATUS_META[doc.status] ?? null;
}

const DOC_KIND_LABEL: Record<MatterDocumentKind, string> = {
  plan: "Plan",
  review: "Review",
  spec: "Spec",
  doc: "Doc",
};

const shortClockFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const shortDateFormatter = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });

export function formatRelativeDay(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const today = new Date();
  const d = new Date(ts);
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  if (sameDay) {
    return `${Math.max(1, Math.floor(diff / 3_600_000))} 小时前`;
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${shortClockFormatter.format(ts)}`;
  }
  return shortDateFormatter.format(ts);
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
        在侧栏打开 <strong className="pp-inline-plan-name">{doc.title || "Plan"}</strong>
      </span>
      <span className="pp-mono pp-inline-plan-rev">v{doc.currentRevision}</span>
      {statusMeta && (
        <span className="pp-doc-status-chip" data-tone={statusMeta.tone}>{statusMeta.label}</span>
      )}
    </button>
  );
}

/** Unified resource-category inline DOC / PLAN attachment card built on StreamCard */
export function InlineDocAttachmentCard({
  doc,
  active,
  onOpen,
}: {
  doc: MatterDocument;
  active?: boolean;
  onOpen: (doc: MatterDocument) => void;
}) {
  const statusMeta = getVisibleDocStatusMeta(doc);
  const badge = doc.kind === "plan" ? "PLAN" : "DOC";
  const pillTone = statusMeta?.tone === "ok"
    ? "ready"
    : statusMeta?.tone === "warn"
      ? "warn"
      : statusMeta?.tone === "muted"
        ? "muted"
        : "accent";
  return (
    <StreamCard
      as="button"
      category="resource"
      tone={doc.kind === "plan" ? "info" : "neutral"}
      size="compact"
      interactive
      active={active}
      className="pp-inline-doc-stream-card"
      onClick={() => onOpen(doc)}
    >
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone={doc.kind === "plan" ? "plan" : "doc"}>
            <span>{badge}</span>
          </StreamCardIcon>
        )}
        title={doc.title}
        titleAttr={doc.title}
        badge={statusMeta ? <StreamCardPill tone={pillTone}>{statusMeta.label}</StreamCardPill> : undefined}
        subtitle={`${formatRelativeDay(doc.updatedAt)} · v${doc.currentRevision}`}
        trailing={<span className="kl-sc-nav-hint" aria-hidden="true">打开 →</span>}
      />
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
  const hasPlan = documents.some((d) => d.docKey === "plan");
  return {
    key: hasPlan ? `doc-${documents.length + 1}.md` : "plan",
    title: hasPlan ? "新文档.md" : "执行计划 (Plan)",
    kind: hasPlan ? "doc" : "plan",
    content: "# 目标与步骤\n\n1. \n",
    summary: "初始版本",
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
}) {
  const activeDoc = useMemo(
    () => documents.find((d) => d.id === activeDocId) ?? documents[0] ?? null,
    [documents, activeDocId],
  );

  const initialDraft = useMemo(
    () => (initialMode === "create" ? defaultNewDocDraft(documents) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [mode, setMode] = useState<"read" | "edit" | "history" | "create">(initialMode);
  const [editTitle, setEditTitle] = useState(initialDraft?.title ?? "");
  const [editKind, setEditKind] = useState<MatterDocumentKind>(initialDraft?.kind ?? "plan");
  const [editKey, setEditKey] = useState(initialDraft?.key ?? "plan");
  const [editContent, setEditContent] = useState(initialDraft?.content ?? "");
  const [editSummary, setEditSummary] = useState(initialDraft?.summary ?? "");
  const [reviewNote, setReviewNote] = useState("");
  const [revisions, setRevisions] = useState<MatterDocumentRevision[]>([]);
  const [loadingRevs, setLoadingRevs] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinnedOverride, setPinnedOverride] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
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
      const pathHint = res?.document?.relativePath ? `（${res.document.relativePath}）` : "";
      setFeedback(
        res?.updatedExisting
          ? `已同步更新项目 Wiki${pathHint}`
          : `已归档到项目 Wiki${pathHint}，后续任务将自动索引`,
      );
    } catch {
      setFeedback("归档到项目 Wiki 失败，请重试");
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
      setFeedback(null);
    }
  }, [activeDoc?.id, activeDoc?.currentRevision]);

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
    setFeedback(null);
    setMode("create");
  };

  const handleSave = async () => {
    if (saving || !editTitle.trim()) return;
    setSaving(true);
    setFeedback(null);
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
          summary: editSummary.trim() || (isCreate ? "老板新建文档" : "老板修订内容"),
          authorType: "user",
        },
      });
      await onDocumentChanged(saved);
      onSelectDoc(saved.id);
      setMode("read");
      setFeedback(`已保存 v${saved.currentRevision}`);
    } catch (err) {
      setFeedback(typeof err === "string" ? err : err instanceof Error ? err.message : "保存失败。");
    } finally {
      setSaving(false);
    }
  };

  const handleSetStatus = async (status: MatterDocumentStatus) => {
    if (!activeDoc || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await invoke<MatterDocument>("agent_workspace_rpc", {
        method: "doc_set_status",
        args: {
          documentId: activeDoc.id,
          status,
          ...(reviewNote.trim() ? { note: reviewNote.trim() } : {}),
        },
      });
      setReviewNote("");
      await onDocumentChanged(updated);
      setFeedback(status === "approved" ? "已批准计划并通知负责人推进" : "已退回修改并附带你的意见");
    } catch (err) {
      setFeedback(typeof err === "string" ? err : err instanceof Error ? err.message : "更新状态失败。");
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreRevision = async (rev: MatterDocumentRevision) => {
    if (!activeDoc || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await invoke<MatterDocument>("agent_workspace_rpc", {
        method: "doc_upsert",
        args: {
          id: activeDoc.id,
          docKey: activeDoc.docKey,
          title: activeDoc.title,
          kind: activeDoc.kind,
          content: rev.content,
          summary: `从历史版本 v${rev.revision} 恢复`,
          authorType: "user",
        },
      });
      await onDocumentChanged(saved);
      setMode("read");
      setFeedback(`已恢复自 v${rev.revision}，生成 v${saved.currentRevision}`);
    } catch (err) {
      setFeedback(typeof err === "string" ? err : "恢复版本失败。");
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    if (!activeDoc) return;
    try {
      await invoke("copy_text", { text: activeDoc.content });
    } catch {
      try { await navigator.clipboard.writeText(activeDoc.content); } catch { /* ignore */ }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const authorAgent = activeDoc?.authorAgentId ? agentsById.get(activeDoc.authorAgentId) : undefined;
  const statusMeta = activeDoc ? getVisibleDocStatusMeta(activeDoc, { includeDraftForPlan: true }) : null;

  return (
    <aside className={`pp-doc-sidebar ${embedded ? "pp-doc-sidebar-embedded" : ""}`} aria-label="计划与文档侧栏">
      <header className="pp-doc-sidebar-head">
        <div className="pp-doc-sidebar-top">
          <div className="pp-doc-sidebar-top-lead">
            {leadingAction}
            {!hideDocSelect && documents.length > 0 && mode !== "create" && activeDoc ? (
              <CapsuleSelect
                variant="compact"
                aria-label="切换文档"
                selectedLabel={`${DOC_KIND_LABEL[activeDoc.kind]} · ${activeDoc.title}`}
                value={activeDoc.id}
                onChange={(e) => {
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
                title={mode === "create" ? "新建文档" : (activeDoc?.title || "计划与文档")}
              >
                {mode === "create" ? "新建文档" : (activeDoc?.title || "计划与文档")}
              </strong>
            )}
          </div>
          {((!hideNewButton && mode !== "create") || onClose) && (
            <div className="pp-doc-sidebar-head-btns">
              {!hideNewButton && mode !== "create" && (
                <Button variant="glass" size="small" onClick={startNewDoc}>+ 新建</Button>
              )}
              {onClose && (
                <Tooltip content="关闭文档侧栏" placement="down" renderAnchor={(props) => (
                  <Button {...props} variant="text" size="small" aria-label="关闭文档侧栏" onClick={onClose}>×</Button>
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
                {activeDoc.authorType === "user" ? "你" : (authorAgent?.name ?? "伙伴")} · {formatRelativeDay(activeDoc.updatedAt)}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <SegmentedCapsule aria-label="文档视图模式">
                <Button variant="capsule" aria-pressed={mode === "read"} onClick={() => setMode("read")}>阅读</Button>
                <Button variant="capsule" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>编辑</Button>
                <Button variant="capsule" aria-pressed={mode === "history"} onClick={() => setMode("history")}>历史</Button>
              </SegmentedCapsule>
              {projectId && (
                <Button
                  variant="text"
                  size="small"
                  disabled={pinBusy}
                  onClick={() => { void handlePromoteToProjectWiki(); }}
                >
                  {isActiveDocPinned ? "更新到 Wiki" : "归档到 Wiki"}
                </Button>
              )}
              <Button variant="text" size="small" onClick={() => { void handleCopy(); }}>
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
          </div>
        )}
      </header>

      {feedback && (
        <div className="pp-doc-feedback" role="status">{feedback}</div>
      )}

      <div className="pp-doc-sidebar-body">
        {mode === "create" || mode === "edit" ? (
          <div className="pp-doc-editor-form">
            <div className="pp-doc-editor-grid">
              <TextField
                aria-label="文档标题"
                value={editTitle}
                placeholder="例如：Plan 或 review.md"
                onChange={(e) => setEditTitle(e.target.value)}
              />
              <CapsuleSelect
                variant="compact"
                aria-label="文档类型"
                selectedLabel={DOC_KIND_LABEL[editKind]}
                value={editKind}
                onChange={(e) => setEditKind(e.target.value as MatterDocumentKind)}
              >
                <option value="plan">Plan（执行计划）</option>
                <option value="review">Review（审校报告）</option>
                <option value="spec">Spec（技术方案）</option>
                <option value="doc">Doc（通用文档）</option>
              </CapsuleSelect>
            </div>
            <textarea
              className="pp-doc-editor-textarea"
              value={editContent}
              placeholder="输入 Markdown 文档内容…"
              onChange={(e) => setEditContent(e.target.value)}
            />
            <div className="pp-doc-editor-foot">
              <TextField
                aria-label="修订说明"
                value={editSummary}
                placeholder="本次修订说明（可选）…"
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
                  取消
                </Button>
                <button
                  type="button"
                  className="pp-btn-primary"
                  disabled={saving || !editTitle.trim()}
                  onClick={() => { void handleSave(); }}
                >
                  {saving ? "保存中…" : (mode === "create" ? "创建文档" : `保存 v${(activeDoc?.currentRevision ?? 0) + 1}`)}
                </button>
              </div>
            </div>
          </div>
        ) : mode === "history" && activeDoc ? (
          <div className="pp-doc-revisions">
            {loadingRevs ? (
              <div className="pp-empty-note">正在读取修订历史…</div>
            ) : revisions.length === 0 ? (
              <div className="pp-empty-note">暂无修订记录。</div>
            ) : (
              revisions.map((rev) => {
                const revAuthor = rev.authorAgentId ? agentsById.get(rev.authorAgentId) : undefined;
                const isCurrent = rev.revision === activeDoc.currentRevision;
                return (
                  <div key={rev.id} className="pp-doc-rev-card">
                    <div className="pp-doc-rev-head">
                      <span className="pp-mono" style={{ fontWeight: 600 }}>v{rev.revision}</span>
                      <span className="pp-doc-author-tag">
                        {rev.authorType === "user" ? "你" : (revAuthor?.name ?? "伙伴")} · {formatRelativeDay(rev.createdAt)}
                      </span>
                      {isCurrent ? (
                        <span className="pp-doc-status-chip" data-tone="ok">当前版本</span>
                      ) : (
                        <Button variant="glass" size="small" disabled={saving} onClick={() => { void handleRestoreRevision(rev); }}>
                          恢复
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
          <SelectionAnnotationRegion
            className="pp-doc-reader"
            buildLocator={(selectedText) => ({
              kind: "document",
              docId: activeDoc.id,
              docTitle: activeDoc.title || "计划与文档",
              revision: activeDoc.currentRevision,
              selectedText,
            })}
          >
            <AgentMarkdown text={activeDoc.content || "_（文档内容为空，点击上方「编辑」开始撰写）_"} incomplete={false} onOpenLink={onOpenLink} />
          </SelectionAnnotationRegion>
        ) : (
          <div className="pp-ws-empty">
            <div className="pp-ws-empty-title">暂无计划或文档</div>
            <p className="pp-ws-empty-desc">伙伴在制定执行方案或产出审校文档时，会自动同步到这里供阅读与审批。</p>
            <Button variant="glass" size="small" onClick={startNewDoc}>+ 手动新建文档</Button>
          </div>
        )}
      </div>

      {/* Plan Approval Bar (Paperclip Plan Confirmation Gate) */}
      {activeDoc && mode === "read" && activeDoc.kind === "plan" && (activeDoc.status === "proposed" || activeDoc.status === "draft") && (
        <footer className="pp-doc-approval-bar">
          <input
            type="text"
            className="pp-decision-note-input"
            value={reviewNote}
            placeholder="补充审批意见或修改要求（可选）…"
            onChange={(e) => setReviewNote(e.target.value)}
          />
          <div className="pp-doc-approval-actions">
            <button
              type="button"
              className="pp-btn-primary"
              disabled={saving}
              onClick={() => { void handleSetStatus("approved"); }}
            >
              批准此计划并推进
            </button>
            <Button
              variant="glass"
              disabled={saving}
              onClick={() => { void handleSetStatus("changes_requested"); }}
            >
              提出修改意见
            </Button>
          </div>
        </footer>
      )}
    </aside>
  );
}
