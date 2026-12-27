import { useEffect, useMemo, useState } from "react";
import type {
  MatterDocument,
  MatterDocumentStatus,
  StagedActionType,
} from "../../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { tr as globalTr, useI18n } from "../../shared/i18n.ts";
import type { MatterThreadReceipt, MatterWikiReceiptFile } from "../../shared/matter-thread-receipts.ts";
import { formatMobileTime, sanitizeExternalHref } from "./mobile-helpers.ts";
import { ChevronRightIcon, MobileBottomSheet, MobileMarkdown } from "./MobilePrimitives.tsx";

export interface MobileDocStatusMeta {
  label: string;
  pillClass: string;
}

/**
 * Mirrors desktop `getVisibleDocStatusMeta` in `DocumentSidebar.tsx` without importing
 * Tauri-bound modules into the web mobile bundle.
 * Approval statuses only apply to Plan documents; reading docs never show "待批准".
 */
export function getMobileDocStatusMeta(
  doc: Pick<MatterDocument, "kind" | "status">,
  opts?: { includeDraftForPlan?: boolean },
): MobileDocStatusMeta | null {
  if (doc.status === "archived") {
    return { label: globalTr("已归档", "Archived"), pillClass: "is-muted" };
  }
  if (doc.kind !== "plan") return null;
  if (doc.status === "draft" && !opts?.includeDraftForPlan) return null;
  switch (doc.status) {
    case "proposed":
      return { label: globalTr("待批准", "Pending Approval"), pillClass: "is-warn" };
    case "approved":
      return { label: globalTr("已批准", "Approved"), pillClass: "is-ready" };
    case "changes_requested":
      return { label: globalTr("待修改", "Changes Requested"), pillClass: "is-busy" };
    case "draft":
      return { label: globalTr("草稿", "Draft"), pillClass: "is-muted" };
    default:
      return null;
  }
}

export function MobileInlineDocCard({
  doc,
  onOpen,
}: {
  doc: MatterDocument;
  onOpen: (doc: MatterDocument) => void;
}) {
  const { tr } = useI18n();
  const statusMeta = getMobileDocStatusMeta(doc);
  const isPlan = doc.kind === "plan";

  return (
    <button
      type="button"
      className={`m-inline-doc-card${isPlan ? " is-plan" : ""}`}
      data-doc-kind={doc.kind}
      data-doc-status={doc.status}
      onClick={() => onOpen(doc)}
    >
      <span className={`m-inline-doc-badge${isPlan ? " is-plan" : ""}`} aria-hidden="true">
        {isPlan ? "PLAN" : "DOC"}
      </span>
      <div className="m-cell-body">
        <div className="m-inline-doc-head">
          <span className="m-inline-doc-title">{doc.title}</span>
          {statusMeta && (
            <span className={`m-pill ${statusMeta.pillClass}`}>{statusMeta.label}</span>
          )}
        </div>
        <span className="m-cell-sub">
          {tr("版本 v{rev}", "v{rev}", { rev: doc.currentRevision ?? 1 })}
          {doc.updatedAt ? ` · ${formatMobileTime(doc.updatedAt)}` : ""}
        </span>
      </div>
      <ChevronRightIcon />
    </button>
  );
}

export function MobileDocumentSheet({
  doc,
  loadFailed,
  workstationOnline,
  onClose,
  onRetryLoad,
  onSetStatus,
  onOpenLink,
}: {
  doc: MatterDocument | null;
  loadFailed: boolean;
  workstationOnline: boolean;
  onClose: () => void;
  onRetryLoad: (doc: MatterDocument) => void;
  onSetStatus?: (doc: MatterDocument, status: MatterDocumentStatus, note?: string) => Promise<void>;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [reviewNote, setReviewNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setReviewNote("");
    setSaving(false);
  }, [doc?.id, doc?.currentRevision, doc?.status]);

  const statusMeta = doc ? getMobileDocStatusMeta(doc, { includeDraftForPlan: true }) : null;
  const canReviewPlan = Boolean(
    doc
    && doc.kind === "plan"
    && doc.status !== "archived"
    && !doc.contentDeferred
    && onSetStatus,
  );

  const handleReview = async (status: "approved" | "changes_requested") => {
    if (!doc || !onSetStatus || saving || !workstationOnline) return;
    setSaving(true);
    try {
      await onSetStatus(doc, status, reviewNote.trim() || undefined);
      setReviewNote("");
    } finally {
      setSaving(false);
    }
  };

  return (
    <MobileBottomSheet
      open={Boolean(doc)}
      tall
      title={doc ? `${doc.title} · v${doc.currentRevision ?? 1}` : undefined}
      onClose={onClose}
      footer={canReviewPlan && doc ? (
        <div className="m-doc-review-bar">
          <input
            type="text"
            className="m-approval-note-input"
            value={reviewNote}
            disabled={saving || !workstationOnline}
            placeholder={tr("补充审批说明或修改意见（可选）", "Optional approval note or feedback")}
            onChange={(e) => setReviewNote(e.target.value)}
          />
          <div className="m-doc-review-actions">
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              disabled={saving || !workstationOnline}
              onClick={() => { void handleReview("changes_requested"); }}
            >
              {tr("退回修改", "Request Changes")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-primary m-btn-sm"
              disabled={saving || !workstationOnline}
              onClick={() => { void handleReview("approved"); }}
            >
              {saving ? tr("提交中…", "Submitting…") : doc.status === "approved" ? tr("再次批准", "Approve Again") : tr("批准计划", "Approve Plan")}
            </button>
          </div>
        </div>
      ) : undefined}
    >
      {doc && (
        <>
          {statusMeta && (
            <div className="m-doc-sheet-meta">
              <span className={`m-pill ${statusMeta.pillClass}`}>{statusMeta.label}</span>
              {doc.updatedAt && (
                <span className="m-cell-time">
                  {tr("更新于 {time}", "Updated {time}", { time: formatMobileTime(doc.updatedAt) })}
                </span>
              )}
            </div>
          )}
          {doc.contentDeferred ? (
            loadFailed ? (
              <div className="m-preview-fallback">
                <p>{tr("加载文档内容失败", "Failed to load document content")}</p>
                <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => onRetryLoad(doc)}>
                  {tr("点击重试", "Tap to retry")}
                </button>
              </div>
            ) : (
              <div className="m-preview-status" role="status">
                <span className="m-spinner is-sm" />
                <span>{tr("正在加载文档…", "Loading document…")}</span>
              </div>
            )
          ) : (
            <MobileMarkdown text={doc.content} superseded onOpenLink={onOpenLink} />
          )}
        </>
      )}
    </MobileBottomSheet>
  );
}

function getMobileActionTypeLabel(actionType: StagedActionType): string {
  switch (actionType) {
    case "workspace_apply": return globalTr("工作区修改", "Workspace Edit");
    case "git_create_pr": return globalTr("创建 PR", "Create PR");
    case "feishu_bitable_update": return globalTr("更新多维表", "Update Bitable");
    case "feishu_bitable_create": return globalTr("新增多维表", "Create Bitable");
    case "feishu_doc_comment": return globalTr("飞书文档批注", "Feishu Doc Comment");
    case "github_issue_comment": return globalTr("GitHub 评论", "GitHub Comment");
    case "connector_reply": return globalTr("外联回复", "Connector Reply");
    case "project_wiki_write": return globalTr("项目资料库", "Project Library");
    case "micro_tool_run": return globalTr("小工具执行", "Micro-Tool Run");
    default: return actionType;
  }
}

function MobileUnifiedDiffView({ unified }: { unified: string }) {
  const lines = useMemo(() => unified.split(/\r?\n/), [unified]);
  return (
    <pre className="m-diff-pre">
      <code>
        {lines.map((line, idx) => {
          const cls = line.startsWith("+++") || line.startsWith("---")
            ? "m-diff-line is-meta"
            : line.startsWith("@@")
              ? "m-diff-line is-hunk"
              : line.startsWith("+")
                ? "m-diff-line is-add"
                : line.startsWith("-")
                  ? "m-diff-line is-del"
                  : "m-diff-line";
          return (
            <span key={idx} className={cls}>
              {line || " "}
              {"\n"}
            </span>
          );
        })}
      </code>
    </pre>
  );
}

export interface MobileWikiRollbackResult {
  ok: boolean;
  conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
  rolledBackPaths: string[];
  skippedAssetPaths: string[];
}

export function MobileThreadReceiptRow({
  receipt,
  matterId,
  workstationOnline,
  onOpenLink,
  onFetchWikiDiff,
  onRollbackWiki,
  onChanged,
}: {
  receipt: MatterThreadReceipt;
  matterId: string;
  workstationOnline: boolean;
  onOpenLink?: (url: string) => void;
  onFetchWikiDiff?: (params: {
    projectId: string;
    relativePath: string;
    fromRevision?: number;
    toRevision?: number;
  }) => Promise<{ unified?: string } | null>;
  onRollbackWiki?: (projectId: string, matterId: string, force: boolean) => Promise<MobileWikiRollbackResult>;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selectedPath, setSelectedPath] = useState(
    receipt.kind === "wiki_update" ? (receipt.files[0]?.path ?? "") : "",
  );
  const [diffByPath, setDiffByPath] = useState<Record<string, { loading: boolean; unified?: string; error?: string }>>({});
  const [undoBusy, setUndoBusy] = useState(false);
  const [conflictPaths, setConflictPaths] = useState<string[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const activeFile: MatterWikiReceiptFile | undefined = receipt.kind === "wiki_update"
    ? (receipt.files.find((f) => f.path === selectedPath) ?? receipt.files[0])
    : undefined;

  useEffect(() => {
    if (!sheetOpen || receipt.kind !== "wiki_update" || !activeFile || !onFetchWikiDiff) return;
    const existing = diffByPath[activeFile.path];
    if (existing && (existing.loading || existing.unified !== undefined || existing.error)) return;
    let cancelled = false;
    setDiffByPath((prev) => ({ ...prev, [activeFile.path]: { loading: true } }));
    void onFetchWikiDiff({
      projectId: receipt.projectId,
      relativePath: activeFile.path,
      toRevision: activeFile.lastSeq,
      ...(activeFile.firstSeq < activeFile.lastSeq ? { fromRevision: Math.max(0, activeFile.firstSeq - 1) } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        setDiffByPath((prev) => ({ ...prev, [activeFile.path]: { loading: false, unified: res?.unified ?? "" } }));
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffByPath((prev) => ({
          ...prev,
          [activeFile.path]: { loading: false, error: err instanceof Error ? err.message : String(err) },
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [sheetOpen, receipt, activeFile, onFetchWikiDiff, diffByPath]);

  if (receipt.kind === "wiki_rollback") {
    const label = receipt.paths.length > 0
      ? tr("已撤销空间资料库改动（{files}）", "Reverted Space Library changes ({files})", {
          files: receipt.paths.join(" · "),
        })
      : tr("已撤销空间资料库改动", "Reverted Space Library changes");
    return (
      <div className="m-thread-receipt" data-kind="wiki_rollback" role="status">
        <div className="m-thread-receipt-main">
          <span className="m-pill is-muted">{tr("已撤销", "Reverted")}</span>
          <span className="m-thread-receipt-text">{label}</span>
          <time className="m-sys-notice-time">{formatMobileTime(receipt.at)}</time>
        </div>
      </div>
    );
  }

  if (receipt.kind === "staged_action") {
    const act = receipt.action;
    const prUrl = act.result && typeof act.result.prUrl === "string" ? act.result.prUrl : undefined;
    const recordUrl = act.result && typeof act.result.recordUrl === "string" ? act.result.recordUrl : undefined;
    const resultLink = sanitizeExternalHref(prUrl || recordUrl || "");
    const paramsJson = JSON.stringify(act.params ?? {}, null, 2);
    const resultJson = act.result ? JSON.stringify(act.result, null, 2) : "";

    return (
      <div className="m-thread-receipt" data-kind="staged_action" role="status">
        <div className="m-thread-receipt-main">
          <span className="m-pill is-ready">{getMobileActionTypeLabel(act.actionType)}</span>
          <span className="m-thread-receipt-text">{act.title}</span>
          <time className="m-sys-notice-time">{formatMobileTime(receipt.at)}</time>
        </div>
        <div className="m-thread-receipt-actions">
          {resultLink && (
            onOpenLink ? (
              <button
                type="button"
                className="m-dock-link-btn"
                onClick={() => onOpenLink(resultLink)}
              >
                {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
              </button>
            ) : (
              <a
                className="m-dock-link-btn"
                href={resultLink}
                target="_blank"
                rel="noopener noreferrer"
              >
                {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
              </a>
            )
          )}
          <button
            type="button"
            className="m-dock-chip-btn"
            onClick={() => setSheetOpen(true)}
          >
            {tr("查看详情", "Details")}
          </button>
        </div>

        <MobileBottomSheet
          open={sheetOpen}
          tall
          title={act.title}
          onClose={() => setSheetOpen(false)}
        >
          <div className="m-doc-sheet-meta">
            <span className="m-pill is-ready">{getMobileActionTypeLabel(act.actionType)}</span>
            <span className="m-cell-time">{formatMobileTime(receipt.at)}</span>
          </div>
          {act.summary && <p className="m-ledger-goal-text">{act.summary}</p>}
          {resultLink && (
            onOpenLink ? (
              <button
                type="button"
                className="m-btn m-btn-secondary m-btn-sm"
                onClick={() => onOpenLink(resultLink)}
              >
                {prUrl ? tr("打开 PR 链接 ↗", "Open PR ↗") : tr("打开关联记录 ↗", "Open Record ↗")}
              </button>
            ) : (
              <a
                className="m-btn m-btn-secondary m-btn-sm"
                href={resultLink}
                target="_blank"
                rel="noopener noreferrer"
              >
                {prUrl ? tr("打开 PR 链接 ↗", "Open PR ↗") : tr("打开关联记录 ↗", "Open Record ↗")}
              </a>
            )
          )}
          <div className="m-section-head"><span>{tr("执行参数", "Parameters")}</span></div>
          <div className="m-md-code-card">
            <pre><code>{renderHighlightedCode(paramsJson, "json")}</code></pre>
          </div>
          {resultJson && (
            <>
              <div className="m-section-head"><span>{tr("执行结果", "Result")}</span></div>
              <div className="m-md-code-card">
                <pre><code>{renderHighlightedCode(resultJson, "json")}</code></pre>
              </div>
            </>
          )}
        </MobileBottomSheet>
      </div>
    );
  }

  // kind === "wiki_update"
  const primary = receipt.files[0];
  if (!primary) return null;
  const totalAdded = receipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = receipt.files.reduce((sum, f) => sum + f.removed, 0);
  const activeDiff = activeFile ? diffByPath[activeFile.path] : undefined;
  const reasons = [...new Set(receipt.revisions.map((r) => r.reason?.trim()).filter((r): r is string => Boolean(r)))];

  const handleUndo = async (force: boolean) => {
    if (!onRollbackWiki || undoBusy || !workstationOnline) return;
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await onRollbackWiki(receipt.projectId, matterId, force);
      if (!res.ok && res.conflicts.length > 0) {
        setConflictPaths(res.conflicts.map((c) => c.relativePath));
        return;
      }
      setConflictPaths(null);
      onChanged?.();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <div className="m-thread-receipt" data-kind="wiki_update" role="status">
      <div className="m-thread-receipt-main">
        <span className="m-pill is-ready">{tr("空间资料库", "Space Library")}</span>
        <span className="m-thread-receipt-text">
          {primary.path}
          {receipt.files.length > 1
            ? ` ${tr("等 {count} 个文档", "+{more} more", { count: receipt.files.length, more: receipt.files.length - 1 })}`
            : ""}
        </span>
        <span className="m-pill is-muted">v{primary.lastSeq}</span>
        {(totalAdded > 0 || totalRemoved > 0) && (
          <span className="m-diff-stat">
            {totalAdded > 0 && <span className="m-diff-stat-add">+{totalAdded}</span>}
            {totalRemoved > 0 && <span className="m-diff-stat-del">-{totalRemoved}</span>}
          </span>
        )}
        <time className="m-sys-notice-time">{formatMobileTime(receipt.at)}</time>
      </div>

      <div className="m-thread-receipt-actions">
        {onFetchWikiDiff && (
          <button
            type="button"
            className="m-dock-chip-btn"
            disabled={!workstationOnline}
            onClick={() => setSheetOpen(true)}
          >
            {tr("查看变更", "View Diff")}
          </button>
        )}
        {receipt.isLatestWikiGroup && onRollbackWiki && (
          <button
            type="button"
            className="m-dock-chip-btn"
            disabled={undoBusy || !workstationOnline}
            onClick={() => { void handleUndo(false); }}
          >
            {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销改动", "Revert")}
          </button>
        )}
      </div>

      {statusError && <div className="m-thread-receipt-err">{statusError}</div>}

      {conflictPaths && conflictPaths.length > 0 && (
        <div className="m-thread-receipt-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复吗？",
              "Newer revisions modified: {files}. Force restore?",
              { files: conflictPaths.join(", ") },
            )}
          </span>
          <div className="m-thread-receipt-actions">
            <button
              type="button"
              className="m-dock-chip-btn is-danger"
              disabled={undoBusy}
              onClick={() => { void handleUndo(true); }}
            >
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button
              type="button"
              className="m-dock-chip-btn"
              onClick={() => setConflictPaths(null)}
            >
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      <MobileBottomSheet
        open={sheetOpen}
        tall
        title={receipt.files.length === 1 && activeFile
          ? activeFile.path
          : tr("资料库变更 ({count})", "Library Changes ({count})", { count: receipt.files.length })}
        onClose={() => setSheetOpen(false)}
      >
        {receipt.files.length > 1 && (
          <div className="m-chip-rail" role="tablist">
            {receipt.files.map((f) => (
              <button
                key={f.path}
                type="button"
                role="tab"
                aria-selected={activeFile?.path === f.path}
                className={`m-chip${activeFile?.path === f.path ? " is-active" : ""}`}
                onClick={() => setSelectedPath(f.path)}
              >
                {f.path} (v{f.lastSeq})
              </button>
            ))}
          </div>
        )}
        {reasons.length > 0 && (
          <div className="m-card m-card-pad">
            {reasons.map((r, idx) => (
              <p key={idx} className="m-ledger-row-summary">{r}</p>
            ))}
          </div>
        )}
        {activeDiff?.loading ? (
          <div className="m-preview-status" role="status">
            <span className="m-spinner is-sm" />
            <span>{tr("正在计算变更差异…", "Computing diff…")}</span>
          </div>
        ) : activeDiff?.error ? (
          <div className="m-thread-receipt-err">{activeDiff.error}</div>
        ) : activeDiff?.unified ? (
          <MobileUnifiedDiffView unified={activeDiff.unified} />
        ) : (
          <p className="m-ledger-row-summary">{tr("暂无可展示的文本差异。", "No text diff available.")}</p>
        )}
      </MobileBottomSheet>
    </div>
  );
}
