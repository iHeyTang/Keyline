import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  MatterAsyncWikiStatus,
  MatterThreadReceipt,
  MatterWikiReceiptFile,
  WikiUpdateReceipt,
} from "../shared/matter-thread-receipts";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { UnifiedDiffView, type WikiDiffRpcResponse } from "./ProjectWikiHistoryDrawer";
import { getActionTypeLabel, StagedActionDetailModal } from "./StagedActionsPanel";
import { browserLinkHref } from "./browser-links";
import "./project-wiki.css";

interface MatterRollbackRpcResult {
  ok: boolean;
  conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
  rolledBackPaths: string[];
  skippedAssetPaths: string[];
}

function formatReceiptTime(ts: number, tr: ReturnType<typeof useI18n>["tr"]): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return tr("刚刚", "Just now");
  if (diff < 3_600_000) return tr("{n} 分钟前", "{n}m ago", { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return tr("{n} 小时前", "{n}h ago", { n: Math.floor(diff / 3_600_000) });
  try {
    return new Intl.DateTimeFormat(getIntlLocale(), {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return "";
  }
}

function buildWikiUrl(projectId: string, relativePath: string): string {
  const encodedPath = relativePath.split("/").map(encodeURIComponent).join("/");
  return `keyline://wiki/${encodeURIComponent(projectId)}/${encodedPath}`;
}

function WikiReceiptDiffModal({
  receipt,
  onOpenLink,
  onClose,
}: {
  receipt: Extract<MatterThreadReceipt, { kind: "wiki_update" }>;
  onOpenLink: (url: string) => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const backdropDownRef = useRef(false);
  const [selectedPath, setSelectedPath] = useState<string>(receipt.files[0]?.path ?? "");
  const [diffByPath, setDiffByPath] = useState<Record<string, { loading: boolean; unified?: string; error?: string }>>({});

  const activeFile: MatterWikiReceiptFile | undefined =
    receipt.files.find((f) => f.path === selectedPath) ?? receipt.files[0];

  useEffect(() => {
    if (!activeFile) return;
    const existing = diffByPath[activeFile.path];
    if (existing && (existing.loading || existing.unified !== undefined || existing.error)) return;
    let cancelled = false;
    setDiffByPath((prev) => ({ ...prev, [activeFile.path]: { loading: true } }));
    const args: Record<string, unknown> = {
      projectId: receipt.projectId,
      relativePath: activeFile.path,
      toRevision: activeFile.lastSeq,
    };
    if (activeFile.firstSeq < activeFile.lastSeq) {
      args.fromRevision = Math.max(0, activeFile.firstSeq - 1);
    }
    void invoke<WikiDiffRpcResponse>("agent_workspace_rpc", {
      method: "project_wiki_diff",
      args,
    }).then((res) => {
      if (cancelled) return;
      setDiffByPath((prev) => ({ ...prev, [activeFile.path]: { loading: false, unified: res.unified } }));
    }).catch((err) => {
      if (cancelled) return;
      setDiffByPath((prev) => ({
        ...prev,
        [activeFile.path]: { loading: false, error: err instanceof Error ? err.message : String(err) },
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [activeFile, diffByPath, receipt.projectId]);

  const activeDiff = activeFile ? diffByPath[activeFile.path] : undefined;
  const reasons = [...new Set(receipt.revisions.map((r) => r.reason?.trim()).filter((r): r is string => Boolean(r)))];
  const isAllCurator = receipt.revisions.length > 0 && receipt.revisions.every((r) => r.actorType === "curator");
  const isAllAgent = receipt.revisions.length > 0 && receipt.revisions.every((r) => r.actorType === "agent");
  const sourceLabel = isAllCurator
    ? tr("后台自动沉淀", "Auto-curated")
    : isAllAgent
      ? tr("伙伴写入", "Partner write")
      : tr("项目资料库", "Project Library");

  return (
    <Modal
      open
      className="pp-staged-detail-modal"
      title={
        <span className="pp-staged-modal-title-row">
          <span className="pp-staged-modal-title-text">
            {receipt.files.length === 1 && activeFile
              ? tr("项目资料库变更：{path}", "Project Library Change: {path}", { path: activeFile.path })
              : tr("项目资料库变更（{count} 个文档）", "Project Library Changes ({count} files)", { count: receipt.files.length })}
          </span>
          <button
            type="button"
            className="pp-staged-modal-close-btn"
            aria-label={tr("关闭", "Close")}
            title={tr("关闭", "Close")}
            onClick={onClose}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5" />
            </svg>
          </button>
        </span>
      }
      description={
        activeFile ? (
          <div className="pp-staged-modal-meta-wrap">
            <div className="pp-staged-modal-meta">
              <span className="pp-staged-type-tag">{sourceLabel}</span>
              <span className="pp-staged-ver-pill">
                {activeFile.firstSeq < activeFile.lastSeq
                  ? `v${activeFile.firstSeq} → v${activeFile.lastSeq}`
                  : `v${activeFile.lastSeq}`}
              </span>
              {(activeFile.added > 0 || activeFile.removed > 0) && (
                <span className="pp-staged-diff-stat">
                  {activeFile.added > 0 && <span className="pp-staged-stat-add">+{activeFile.added}</span>}
                  {activeFile.removed > 0 && <span className="pp-staged-stat-del">-{activeFile.removed}</span>}
                </span>
              )}
              {receipt.revisionCount > 1 && (
                <span className="pp-staged-footer-hint">
                  {tr("含 {count} 次修订", "{count} revisions", { count: receipt.revisionCount })}
                </span>
              )}
              <span className="pp-staged-modal-links">
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={() => {
                    onClose();
                    onOpenLink(buildWikiUrl(receipt.projectId, activeFile.path));
                  }}
                >
                  {tr("打开文档 ↗", "Open Doc ↗")}
                </button>
              </span>
            </div>
            {reasons.length === 1 && (
              <div className="pp-staged-modal-summary">{reasons[0]}</div>
            )}
          </div>
        ) : undefined
      }
      onCancel={onClose}
      onPointerDown={(event: React.PointerEvent<HTMLDialogElement>) => {
        event.stopPropagation();
        backdropDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event: React.MouseEvent<HTMLDialogElement>) => {
        event.stopPropagation();
        const clickedBackdrop = backdropDownRef.current && event.target === event.currentTarget;
        backdropDownRef.current = false;
        if (clickedBackdrop) onClose();
      }}
      actions={
        <div className="pp-staged-modal-footer">
          <div className="pp-staged-modal-footer-left" />
          <div className="pp-staged-modal-footer-right">
            <Button variant="glass" size="small" onClick={onClose}>
              {tr("关闭", "Close")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="pp-staged-modal-content">
        {receipt.files.length > 1 && (
          <div className="pp-staged-modal-tabs" role="tablist">
            {receipt.files.map((f) => (
              <button
                key={f.path}
                type="button"
                role="tab"
                aria-selected={activeFile?.path === f.path}
                className="pp-staged-modal-tab"
                onClick={() => setSelectedPath(f.path)}
              >
                {f.path} (v{f.lastSeq})
              </button>
            ))}
          </div>
        )}

        {reasons.length > 1 && (
          <ul className="pp-thread-receipt-reasons">
            {reasons.slice(0, 8).map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>
        )}

        <div className="pp-staged-modal-diff-box">
          {activeDiff?.loading ? (
            <div className="pp-thread-receipt-loading">{tr("正在计算变更差异…", "Computing diff…")}</div>
          ) : activeDiff?.error ? (
            <div className="pp-staged-modal-callout" data-tone="err">{activeDiff.error}</div>
          ) : activeDiff?.unified ? (
            <UnifiedDiffView unified={activeDiff.unified} />
          ) : (
            <div className="pp-thread-receipt-loading">{tr("暂无可展示的文本差异。", "No text diff available.")}</div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function MatterThreadReceiptRow({
  receipt,
  matterId,
  onOpenLink,
  onChanged,
}: {
  receipt: MatterThreadReceipt;
  matterId: string;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [conflictPaths, setConflictPaths] = useState<string[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  if (receipt.kind === "wiki_rollback") {
    const label = receipt.paths.length > 0
      ? tr("已撤销项目资料库改动（{files}）", "Reverted Project Library changes ({files})", {
        files: receipt.paths.join(" · "),
      })
      : tr("已撤销项目资料库改动", "Reverted Project Library changes");
    return (
      <div className="pp-thread-receipt" data-kind="wiki_rollback" role="status">
        <div className="pp-thread-receipt-row">
          <div className="pp-thread-receipt-lead">
            <span className="pp-thread-receipt-icon" data-tone="muted" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 6.5h6a3.5 3.5 0 1 1 0 7H7" />
                <path d="M6 4 3.5 6.5 6 9" />
              </svg>
            </span>
            <span className="pp-thread-receipt-text">{label}</span>
            <time className="pp-thread-receipt-time">{formatReceiptTime(receipt.at, tr)}</time>
          </div>
        </div>
      </div>
    );
  }

  if (receipt.kind === "staged_action") {
    const act = receipt.action;
    const prUrl = act.result && typeof act.result.prUrl === "string" ? act.result.prUrl : undefined;
    const recordUrl = act.result && typeof act.result.recordUrl === "string" ? act.result.recordUrl : undefined;
    const resultLink = prUrl || recordUrl;
    const detailModalNode = modalOpen ? (
      <StagedActionDetailModal
        action={act}
        busy={false}
        mode="view"
        draftText={JSON.stringify(act.params ?? {}, null, 2)}
        hasUnsavedDraft={false}
        savingDraft={false}
        onModeChange={() => {}}
        onDraftChange={() => {}}
        onSaveDraft={() => {}}
        onApprove={() => {}}
        onReject={() => {}}
        onOpenLink={onOpenLink}
        onClose={() => setModalOpen(false)}
      />
    ) : null;

    return (
      <div className="pp-thread-receipt" data-kind="staged_action" role="status">
        <div className="pp-thread-receipt-row">
          <div className="pp-thread-receipt-lead">
            <span className="pp-thread-receipt-icon" data-tone="ok" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 8.5 6.5 11.5 12.5 5" />
              </svg>
            </span>
            <span className="pp-staged-type-tag">{getActionTypeLabel(act.actionType)}</span>
            <span className="pp-thread-receipt-text">{act.title}</span>
            {resultLink && (
              <button
                type="button"
                className="pp-auto-inline-link"
                data-browser-link-href={browserLinkHref(resultLink)}
                onClick={() => onOpenLink(resultLink)}
              >
                {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
              </button>
            )}
            <time className="pp-thread-receipt-time">{formatReceiptTime(receipt.at, tr)}</time>
          </div>
          <div className="pp-thread-receipt-actions">
            <button
              type="button"
              className="pp-thread-receipt-btn"
              onClick={() => setModalOpen(true)}
            >
              {tr("查看详情", "Details")}
            </button>
          </div>
        </div>
        {detailModalNode && (typeof document !== "undefined" ? createPortal(detailModalNode, document.body) : detailModalNode)}
      </div>
    );
  }

  // kind === "wiki_update"
  const primary = receipt.files[0]!;
  const totalAdded = receipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = receipt.files.reduce((sum, f) => sum + f.removed, 0);

  const handleUndo = async (force = false) => {
    if (undoBusy) return;
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_matter",
        args: { projectId: receipt.projectId, matterId, force },
      });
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

  const diffModalNode = modalOpen ? (
    <WikiReceiptDiffModal
      receipt={receipt}
      onOpenLink={onOpenLink}
      onClose={() => setModalOpen(false)}
    />
  ) : null;

  return (
    <div className="pp-thread-receipt" data-kind="wiki_update" role="status">
      <div className="pp-thread-receipt-row">
        <div className="pp-thread-receipt-lead">
          <span className="pp-thread-receipt-icon" data-tone="ok" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3.5 8.5 6.5 11.5 12.5 5" />
            </svg>
          </span>
          <span className="pp-thread-receipt-text">
            {tr("已更新项目资料库", "Updated Project Library")}
          </span>
          <button
            type="button"
            className="pp-thread-receipt-file-link"
            title={primary.path}
            onClick={() => onOpenLink(buildWikiUrl(receipt.projectId, primary.path))}
          >
            {primary.path}
          </button>
          <span className="pp-staged-ver-pill">v{primary.lastSeq}</span>
          {receipt.files.length > 1 && (
            <span className="pp-thread-receipt-extra">
              {tr("等 {count} 个文档", "+{more} more", {
                count: receipt.files.length,
                more: receipt.files.length - 1,
              })}
            </span>
          )}
          {receipt.revisionCount > 1 && (
            <span className="pp-thread-receipt-extra">
              {tr("{count} 次修订", "{count} revisions", { count: receipt.revisionCount })}
            </span>
          )}
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="pp-staged-diff-stat">
              {totalAdded > 0 && <span className="pp-staged-stat-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="pp-staged-stat-del">-{totalRemoved}</span>}
            </span>
          )}
          <time className="pp-thread-receipt-time">{formatReceiptTime(receipt.at, tr)}</time>
        </div>

        <div className="pp-thread-receipt-actions">
          <button
            type="button"
            className="pp-thread-receipt-btn"
            onClick={() => setModalOpen(true)}
          >
            {tr("查看变更", "View Diff")}
          </button>
          {receipt.isLatestWikiGroup && (
            <button
              type="button"
              className="pp-thread-receipt-btn"
              disabled={undoBusy}
              onClick={() => { void handleUndo(false); }}
            >
              {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销改动", "Revert")}
            </button>
          )}
        </div>
      </div>

      {statusError && (
        <div className="pp-thread-receipt-error">{statusError}</div>
      )}

      {conflictPaths && conflictPaths.length > 0 && (
        <div className="pp-thread-receipt-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复到本任务前的版本吗？",
              "Newer revisions modified: {files}. Force restore to pre-task state?",
              { files: conflictPaths.join(", ") },
            )}
          </span>
          <div className="pp-thread-receipt-actions">
            <button type="button" className="pp-thread-receipt-btn" onClick={() => { void handleUndo(true); }}>
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button type="button" className="pp-thread-receipt-btn" onClick={() => setConflictPaths(null)}>
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      {diffModalNode && (typeof document !== "undefined" ? createPortal(diffModalNode, document.body) : diffModalNode)}
    </div>
  );
}

function InlineTurnWikiReceiptItem({
  receipt,
  matterId,
  onOpenLink,
  onChanged,
}: {
  receipt: WikiUpdateReceipt;
  matterId: string;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [conflictPaths, setConflictPaths] = useState<string[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const primary = receipt.files[0];
  if (!primary) return null;
  const totalAdded = receipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = receipt.files.reduce((sum, f) => sum + f.removed, 0);

  const handleUndo = async (force = false) => {
    if (undoBusy) return;
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_matter",
        args: { projectId: receipt.projectId, matterId, force },
      });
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

  const diffModalNode = modalOpen ? (
    <WikiReceiptDiffModal
      receipt={receipt}
      onOpenLink={onOpenLink}
      onClose={() => setModalOpen(false)}
    />
  ) : null;

  return (
    <div className="pp-inline-wiki-strip" role="status">
      <div className="pp-inline-wiki-row">
        <div className="pp-inline-wiki-lead">
          <span className="pp-inline-wiki-icon" aria-hidden="true">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3.5 8.5 6.5 11.5 12.5 5" />
            </svg>
          </span>
          <span className="pp-inline-wiki-label">
            {tr("已更新资料库", "Updated library")}
          </span>
          <button
            type="button"
            className="pp-inline-wiki-file"
            title={primary.path}
            onClick={() => onOpenLink(buildWikiUrl(receipt.projectId, primary.path))}
          >
            {primary.path}
          </button>
          <span className="pp-inline-wiki-ver">v{primary.lastSeq}</span>
          {receipt.files.length > 1 && (
            <span className="pp-inline-wiki-extra">
              {tr("等 {count} 个文档", "+{more} more", {
                count: receipt.files.length,
                more: receipt.files.length - 1,
              })}
            </span>
          )}
          {receipt.revisionCount > 1 && (
            <span className="pp-inline-wiki-extra">
              {tr("{count} 次修订", "{count} revisions", { count: receipt.revisionCount })}
            </span>
          )}
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="pp-staged-diff-stat">
              {totalAdded > 0 && <span className="pp-staged-stat-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="pp-staged-stat-del">-{totalRemoved}</span>}
            </span>
          )}
        </div>

        <div className="pp-inline-wiki-actions">
          <button
            type="button"
            className="pp-inline-wiki-action"
            onClick={() => setModalOpen(true)}
          >
            {tr("查看变更", "View diff")}
          </button>
          {receipt.isLatestWikiGroup && (
            <button
              type="button"
              className="pp-inline-wiki-action"
              data-destructive=""
              disabled={undoBusy}
              onClick={() => { void handleUndo(false); }}
            >
              {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销", "Revert")}
            </button>
          )}
        </div>
      </div>

      {statusError && (
        <div className="pp-thread-receipt-error">{statusError}</div>
      )}

      {conflictPaths && conflictPaths.length > 0 && (
        <div className="pp-inline-wiki-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复到本任务前的版本吗？",
              "Newer revisions modified: {files}. Force restore to pre-task state?",
              { files: conflictPaths.join(", ") },
            )}
          </span>
          <div className="pp-inline-wiki-actions">
            <button
              type="button"
              className="pp-thread-receipt-btn"
              onClick={() => { void handleUndo(true); }}
            >
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button
              type="button"
              className="pp-thread-receipt-btn"
              onClick={() => setConflictPaths(null)}
            >
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      {diffModalNode && (typeof document !== "undefined" ? createPortal(diffModalNode, document.body) : diffModalNode)}
    </div>
  );
}

/**
 * Quiet, borderless turn-attached micro-strip for explicit partner `project_wiki_write`
 * mutations. Sits inside the owning turn (or inside `.pp-autowork-tl-content` to the
 * right of the vertical timeline rail) so it never snaps autonomous chains or inverts
 * chronology while a turn is streaming.
 */
export function InlineTurnWikiReceipts({
  receipts,
  matterId,
  compact,
  onOpenLink,
  onChanged,
}: {
  receipts?: readonly WikiUpdateReceipt[];
  matterId: string;
  compact?: boolean;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  if (!receipts?.length) return null;
  return (
    <div className="pp-inline-wiki-stack" data-compact={compact || undefined}>
      {receipts.map((receipt) => (
        <InlineTurnWikiReceiptItem
          key={receipt.id}
          receipt={receipt}
          matterId={matterId}
          onOpenLink={onOpenLink}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

/**
 * Lightweight composer dock for asynchronous / background Project Library activity
 * (auto-curation in progress, completed curator updates, approved proposals, rollbacks).
 * Replaces full-width mid-thread banners so async writes never interrupt live dialogue.
 */
export function MatterWikiStatusDock({
  status,
  matterId,
  dismissedSeq = 0,
  className,
  compact,
  onDismiss,
  onOpenLink,
  onOpenWikiSidebar,
  onChanged,
}: {
  status: MatterAsyncWikiStatus | null;
  matterId: string;
  dismissedSeq?: number;
  className?: string;
  compact?: boolean;
  onDismiss?: (seq: number) => void;
  onOpenLink: (url: string) => void;
  onOpenWikiSidebar?: () => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [conflictPaths, setConflictPaths] = useState<string[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  useEffect(() => {
    setConflictPaths(null);
    setStatusError(null);
  }, [matterId, status?.latestAsyncSeq]);

  if (!status) return null;
  const latestReceipt = status.latestReceipt;
  const hasVisibleReceipt = Boolean(latestReceipt && status.latestAsyncSeq > dismissedSeq);
  if (!status.curating && !hasVisibleReceipt) return null;

  if (status.curating) {
    return (
      <section
        className={`pp-wiki-async-dock${className ? ` ${className}` : ""}`}
        data-state="curating"
        data-compact={compact || undefined}
        role="status"
        aria-live="polite"
        aria-label={tr("后台资料库沉淀状态", "Background library curation status")}
      >
        <div className="pp-wiki-async-bar">
          <div className="pp-wiki-async-lead">
            <span className="pp-wiki-async-dot" aria-hidden="true" />
            <span className="pp-wiki-async-label">
              {tr("正在后台沉淀项目资料…", "Curating project library in background…")}
            </span>
          </div>
          {onOpenWikiSidebar && (
            <div className="pp-wiki-async-actions">
              <button
                type="button"
                className="pp-async-cmd-btn"
                onClick={onOpenWikiSidebar}
              >
                {tr("资料库", "Library")}
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (!latestReceipt) return null;

  if (latestReceipt.kind === "wiki_rollback") {
    const label = latestReceipt.paths.length > 0
      ? tr("已撤销项目资料库改动（{files}）", "Reverted library changes ({files})", {
          files: latestReceipt.paths.join(" · "),
        })
      : tr("已撤销项目资料库改动", "Reverted library changes");
    return (
      <section
        className={`pp-wiki-async-dock${className ? ` ${className}` : ""}`}
        data-state="wiki_rollback"
        data-compact={compact || undefined}
        role="status"
        aria-live="polite"
        aria-label={tr("资料库撤销通知", "Library revert notice")}
      >
        <div className="pp-wiki-async-bar">
          <div className="pp-wiki-async-lead">
            <span className="pp-wiki-async-icon" data-tone="muted" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 6.5h6a3.5 3.5 0 1 1 0 7H7" />
                <path d="M6 4 3.5 6.5 6 9" />
              </svg>
            </span>
            <span className="pp-wiki-async-label">{label}</span>
            <time className="pp-wiki-async-time">{formatReceiptTime(latestReceipt.at, tr)}</time>
          </div>
          <div className="pp-wiki-async-actions">
            {onOpenWikiSidebar && (
              <button type="button" className="pp-async-cmd-btn" onClick={onOpenWikiSidebar}>
                {tr("资料库", "Library")}
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                className="pp-wiki-async-dismiss"
                aria-label={tr("关闭提示", "Dismiss")}
                title={tr("关闭提示", "Dismiss")}
                onClick={() => onDismiss(status.latestAsyncSeq)}
              >
                <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  // latestReceipt.kind === "wiki_update"
  const primary = latestReceipt.files[0];
  if (!primary) return null;
  const totalAdded = latestReceipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = latestReceipt.files.reduce((sum, f) => sum + f.removed, 0);
  const isAllCurator = latestReceipt.revisions.length > 0
    && latestReceipt.revisions.every((r) => r.actorType === "curator");
  const isUserApproved = latestReceipt.revisions.some((r) => r.actorType === "user");
  const leadLabel = isAllCurator
    ? tr("后台已自动沉淀", "Auto-curated library")
    : isUserApproved
      ? tr("已写入项目资料库", "Applied to library")
      : tr("已更新项目资料库", "Updated library");

  const handleUndo = async (force = false) => {
    if (undoBusy) return;
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_matter",
        args: { projectId: latestReceipt.projectId, matterId, force },
      });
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

  const diffModalNode = modalOpen ? (
    <WikiReceiptDiffModal
      receipt={latestReceipt}
      onOpenLink={onOpenLink}
      onClose={() => setModalOpen(false)}
    />
  ) : null;

  return (
    <section
      className={`pp-wiki-async-dock${className ? ` ${className}` : ""}`}
      data-state="wiki_update"
      data-source={isAllCurator ? "curator" : "other"}
      data-compact={compact || undefined}
      role="status"
      aria-live="polite"
      aria-label={tr("项目资料库异步更新通知", "Asynchronous project library update notice")}
    >
      <div className="pp-wiki-async-bar">
        <div className="pp-wiki-async-lead">
          <span className="pp-wiki-async-icon" data-tone="ok" aria-hidden="true">
            {isAllCurator ? (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 2.2 9.4 6.1l3.9 1.4-3.9 1.4L8 12.8 6.6 8.9 2.7 7.5l3.9-1.4L8 2.2Z" />
              </svg>
            ) : (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 8.5 6.5 11.5 12.5 5" />
              </svg>
            )}
          </span>
          <span className="pp-wiki-async-label">{leadLabel}</span>
          <button
            type="button"
            className="pp-wiki-async-file"
            title={primary.path}
            onClick={() => onOpenLink(buildWikiUrl(latestReceipt.projectId, primary.path))}
          >
            {primary.path}
          </button>
          <span className="pp-staged-ver-pill">v{primary.lastSeq}</span>
          {latestReceipt.files.length > 1 && (
            <span className="pp-wiki-async-extra">
              {tr("等 {count} 个文档", "+{more} more", {
                count: latestReceipt.files.length,
                more: latestReceipt.files.length - 1,
              })}
            </span>
          )}
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="pp-staged-diff-stat">
              {totalAdded > 0 && <span className="pp-staged-stat-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="pp-staged-stat-del">-{totalRemoved}</span>}
            </span>
          )}
          <time className="pp-wiki-async-time">{formatReceiptTime(latestReceipt.at, tr)}</time>
        </div>

        <div className="pp-wiki-async-actions">
          <button
            type="button"
            className="pp-async-cmd-btn"
            onClick={() => setModalOpen(true)}
          >
            {tr("查看变更", "View Diff")}
          </button>
          {latestReceipt.isLatestWikiGroup && (
            <button
              type="button"
              className="pp-async-cmd-btn"
              data-destructive=""
              disabled={undoBusy}
              onClick={() => { void handleUndo(false); }}
            >
              {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销", "Revert")}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              className="pp-wiki-async-dismiss"
              aria-label={tr("关闭提示", "Dismiss")}
              title={tr("关闭提示", "Dismiss")}
              onClick={() => onDismiss(status.latestAsyncSeq)}
            >
              <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {statusError && (
        <div className="pp-wiki-async-error">{statusError}</div>
      )}

      {conflictPaths && conflictPaths.length > 0 && (
        <div className="pp-wiki-async-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复到本任务前的版本吗？",
              "Newer revisions modified: {files}. Force restore to pre-task state?",
              { files: conflictPaths.join(", ") },
            )}
          </span>
          <div className="pp-wiki-async-actions">
            <button type="button" className="pp-async-cmd-btn" data-destructive="" onClick={() => { void handleUndo(true); }}>
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button type="button" className="pp-async-cmd-btn" onClick={() => setConflictPaths(null)}>
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      {diffModalNode && (typeof document !== "undefined" ? createPortal(diffModalNode, document.body) : diffModalNode)}
    </section>
  );
}
