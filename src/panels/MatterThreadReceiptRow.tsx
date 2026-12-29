import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "../../packages/ui/index.js";
import {
  buildDiffRevisionRanges,
  buildWikiDiffCacheKey,
  buildWikiReceiptIdentityKey,
  createWikiDiffLoader,
  isMatchingPendingRollbackConflict,
  isUnsupportedScopedRollbackError,
  type MatterThreadReceipt,
  type MatterWikiReceiptFile,
  type PendingWikiRollbackConflict,
  type WikiReceiptDiffState,
  type WikiUpdateReceipt,
} from "../shared/matter-thread-receipts";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { UnifiedDiffView, type WikiDiffRpcResponse } from "./ProjectWikiHistoryDrawer";
import { getActionTypeLabel, StagedActionDetailModal } from "./StagedActionsPanel";
import { buildWikiInternalUrl, type WikiLinkHighlightDiff } from "./agent-links";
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

function buildWikiFileHighlightDiff(
  file?: Pick<MatterWikiReceiptFile, "firstSeq" | "lastSeq" | "seqs"> | null,
): WikiLinkHighlightDiff | undefined {
  if (!file) return undefined;
  const seqs = file.seqs
    ? [...new Set(file.seqs.filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b)
    : [];
  if (seqs.length > 0) return { seqs };
  if (Number.isInteger(file.lastSeq) && file.lastSeq > 0) {
    const first = Number.isInteger(file.firstSeq) && file.firstSeq > 0
      ? Math.min(file.firstSeq, file.lastSeq)
      : file.lastSeq;
    if (first === file.lastSeq) return { seqs: [file.lastSeq] };
    return { fromRevision: Math.max(0, first - 1), toRevision: file.lastSeq };
  }
  return undefined;
}

function buildWikiUrl(
  projectId: string,
  relativePath: string,
  file?: Pick<MatterWikiReceiptFile, "firstSeq" | "lastSeq" | "seqs"> | null,
): string {
  return buildWikiInternalUrl(projectId, relativePath, buildWikiFileHighlightDiff(file));
}

function formatScopedRollbackError(
  err: unknown,
  tr: ReturnType<typeof useI18n>["tr"],
): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (isUnsupportedScopedRollbackError(err)) {
    return tr(
      "当前连接的桌面端版本暂不支持按单条回执精确撤销，请先升级桌面端后再试。",
      "The connected desktop version does not support scoped receipt revert yet. Please update Keyline Desktop first.",
    );
  }
  return raw;
}

function useScopedWikiRollback(params: {
  projectId: string;
  matterId: string;
  receiptId: string;
  seqs: readonly number[];
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const { projectId, matterId, receiptId, seqs, onChanged } = params;
  const sortedSeqs = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b);
  const identityKey = buildWikiReceiptIdentityKey({ projectId, matterId, receiptId, seqs: sortedSeqs });
  const identityRef = useRef(identityKey);
  identityRef.current = identityKey;
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [undoBusy, setUndoBusy] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<PendingWikiRollbackConflict | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setUndoBusy(false);
    setPendingConflict(null);
    setStatusError(null);
  }, [identityKey]);

  const activeConflict = isMatchingPendingRollbackConflict(pendingConflict, {
    projectId,
    matterId,
    receiptId,
    seqs: sortedSeqs,
  })
    ? pendingConflict
    : null;

  const runPreflightUndo = async () => {
    if (undoBusy || !projectId || !matterId || sortedSeqs.length === 0) return;
    const reqSeq = ++requestSeqRef.current;
    const capturedIdentity = identityKey;
    const capturedProjectId = projectId;
    const capturedMatterId = matterId;
    const capturedReceiptId = receiptId;
    const capturedSeqs = [...sortedSeqs];
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_revisions",
        args: {
          projectId: capturedProjectId,
          matterId: capturedMatterId,
          seqs: capturedSeqs,
          force: false,
        },
      });
      if (!mountedRef.current || requestSeqRef.current !== reqSeq || identityRef.current !== capturedIdentity) {
        return;
      }
      if (!res.ok && res.conflicts.length > 0) {
        setPendingConflict({
          projectId: capturedProjectId,
          matterId: capturedMatterId,
          receiptId: capturedReceiptId,
          seqs: capturedSeqs,
          conflicts: res.conflicts,
        });
        return;
      }
      setPendingConflict(null);
      onChanged?.();
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== reqSeq || identityRef.current !== capturedIdentity) {
        return;
      }
      setStatusError(formatScopedRollbackError(err, tr));
    } finally {
      if (mountedRef.current && requestSeqRef.current === reqSeq && identityRef.current === capturedIdentity) {
        setUndoBusy(false);
      }
    }
  };

  const runForceRestore = async () => {
    if (undoBusy || !activeConflict || activeConflict.seqs.length === 0) return;
    const reqSeq = ++requestSeqRef.current;
    const capturedIdentity = identityKey;
    const bound = activeConflict;
    const expectedCurrentSeqs: Record<string, number> = {};
    for (const c of bound.conflicts) {
      expectedCurrentSeqs[c.relativePath] = c.currentSeq;
    }
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_revisions",
        args: {
          projectId: bound.projectId,
          matterId: bound.matterId,
          seqs: bound.seqs,
          expectedCurrentSeqs,
          force: true,
        },
      });
      if (!mountedRef.current || requestSeqRef.current !== reqSeq || identityRef.current !== capturedIdentity) {
        return;
      }
      if (!res.ok && res.conflicts.length > 0) {
        setPendingConflict({
          projectId: bound.projectId,
          matterId: bound.matterId,
          receiptId: bound.receiptId,
          seqs: bound.seqs,
          conflicts: res.conflicts,
        });
        return;
      }
      setPendingConflict(null);
      onChanged?.();
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== reqSeq || identityRef.current !== capturedIdentity) {
        return;
      }
      setStatusError(formatScopedRollbackError(err, tr));
    } finally {
      if (mountedRef.current && requestSeqRef.current === reqSeq && identityRef.current === capturedIdentity) {
        setUndoBusy(false);
      }
    }
  };

  return {
    undoBusy,
    conflictPaths: activeConflict ? activeConflict.conflicts.map((c) => c.relativePath) : null,
    statusError,
    runPreflightUndo,
    runForceRestore,
    clearConflict: () => setPendingConflict(null),
  };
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
  const [diffByKey, setDiffByKey] = useState<Record<string, WikiReceiptDiffState>>({});

  const activeFile: MatterWikiReceiptFile | undefined =
    receipt.files.find((f) => f.path === selectedPath) ?? receipt.files[0];

  const activeRanges = activeFile
    ? buildDiffRevisionRanges(activeFile.seqs ?? [], activeFile.firstSeq, activeFile.lastSeq)
    : [];
  const activeDiffKey = activeFile
    ? buildWikiDiffCacheKey(receipt.projectId, activeFile.path, activeRanges)
    : "";

  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const projectIdRef = useRef(receipt.projectId);
  projectIdRef.current = receipt.projectId;
  const loaderRef = useRef<ReturnType<typeof createWikiDiffLoader> | null>(null);

  useEffect(() => {
    const loader = createWikiDiffLoader({
      fetchRange: (params) =>
        invoke<WikiDiffRpcResponse>("agent_workspace_rpc", {
          method: "project_wiki_diff",
          args: params,
        }),
      onStateChange: (key, next) => {
        setDiffByKey((prev) => ({ ...prev, [key]: next }));
      },
    });
    loaderRef.current = loader;
    if (activeFileRef.current) {
      loader.ensureLoaded({
        projectId: projectIdRef.current,
        file: activeFileRef.current,
      });
    }
    return () => {
      loader.dispose();
      if (loaderRef.current === loader) loaderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!activeFile || !activeDiffKey) return;
    loaderRef.current?.ensureLoaded({
      projectId: receipt.projectId,
      file: activeFile,
    });
  }, [activeDiffKey]);

  const activeDiff = activeDiffKey ? diffByKey[activeDiffKey] : undefined;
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
                    onOpenLink(buildWikiUrl(receipt.projectId, activeFile.path, activeFile));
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
          ) : activeDiff?.segments && activeDiff.segments.some((s) => s.unified) ? (
            activeDiff.segments.length === 1 ? (
              <UnifiedDiffView unified={activeDiff.segments[0]!.unified} />
            ) : (
              <div className="pp-wiki-diff-segments">
                {activeDiff.segments.map((seg) => (
                  <div key={seg.label} className="pp-wiki-diff-segment">
                    <div className="pp-wiki-diff-segment-head">{seg.label}</div>
                    {seg.unified ? (
                      <UnifiedDiffView unified={seg.unified} />
                    ) : (
                      <div className="pp-thread-receipt-loading">{tr("该修订无文本差异。", "No text diff for this revision.")}</div>
                    )}
                  </div>
                ))}
              </div>
            )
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
  compact,
  disabledActions,
  onOpenLink,
  onChanged,
}: {
  receipt: MatterThreadReceipt;
  matterId: string;
  compact?: boolean;
  disabledActions?: boolean;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [openWikiModalReceipt, setOpenWikiModalReceipt] = useState<WikiUpdateReceipt | null>(null);
  const rollback = useScopedWikiRollback({
    projectId: receipt.kind === "wiki_update" ? receipt.projectId : "",
    matterId,
    receiptId: receipt.id,
    seqs: receipt.kind === "wiki_update" ? receipt.revisions.map((r) => r.seq) : [],
    onChanged,
  });

  useEffect(() => {
    setOpenWikiModalReceipt(null);
  }, [matterId]);

  if (receipt.kind === "wiki_rollback") {
    const label = receipt.paths.length > 0
      ? tr("已撤销资料库改动（{files}）", "Reverted library changes ({files})", {
        files: receipt.paths.join(" · "),
      })
      : tr("已撤销资料库改动", "Reverted library changes");
    return (
      <div
        className="pp-inline-wiki-strip pp-stream-wiki-strip"
        data-kind="wiki_rollback"
        data-compact={compact || undefined}
        role="status"
      >
        <div className="pp-inline-wiki-row">
          <div className="pp-inline-wiki-lead">
            <span className="pp-inline-wiki-icon" data-tone="muted" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 6.5h6a3.5 3.5 0 1 1 0 7H7" />
                <path d="M6 4 3.5 6.5 6 9" />
              </svg>
            </span>
            <span className="pp-inline-wiki-label">{label}</span>
            <time className="pp-inline-wiki-time">{formatReceiptTime(receipt.at, tr)}</time>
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
                disabled={disabledActions}
                data-browser-link-href={browserLinkHref(resultLink)}
                onClick={() => onOpenLink(resultLink)}
              >
                {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
              </button>
            )}
            <time className="pp-thread-receipt-time">{formatReceiptTime(receipt.at, tr)}</time>
          </div>
          {!disabledActions && (
            <div className="pp-thread-receipt-actions">
              <button
                type="button"
                className="pp-thread-receipt-btn"
                onClick={() => setModalOpen(true)}
              >
                {tr("查看详情", "Details")}
              </button>
            </div>
          )}
        </div>
        {detailModalNode && (typeof document !== "undefined" ? createPortal(detailModalNode, document.body) : detailModalNode)}
      </div>
    );
  }

  // kind === "wiki_update" — quiet borderless micro-strip flowing naturally in the thread
  const primary = receipt.files[0];
  if (!primary) return null;
  const totalAdded = receipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = receipt.files.reduce((sum, f) => sum + f.removed, 0);
  const isAllCurator = receipt.revisions.length > 0
    && receipt.revisions.every((r) => r.actorType === "curator");
  const isUserApproved = receipt.revisions.some((r) => r.actorType === "user");
  const leadLabel = isAllCurator
    ? tr("后台已自动沉淀", "Auto-curated library")
    : isUserApproved
      ? tr("已写入资料库", "Applied to library")
      : tr("已更新资料库", "Updated library");

  const diffModalNode = openWikiModalReceipt ? (
    <WikiReceiptDiffModal
      receipt={openWikiModalReceipt}
      onOpenLink={onOpenLink}
      onClose={() => setOpenWikiModalReceipt(null)}
    />
  ) : null;

  return (
    <div
      className="pp-inline-wiki-strip pp-stream-wiki-strip"
      data-kind="wiki_update"
      data-source={isAllCurator ? "curator" : "other"}
      data-compact={compact || undefined}
      role="status"
    >
      <div className="pp-inline-wiki-row">
        <div className="pp-inline-wiki-lead">
          <span className="pp-inline-wiki-icon" aria-hidden="true">
            {isAllCurator ? (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 2.2 9.4 6.1l3.9 1.4-3.9 1.4L8 12.8 6.6 8.9 2.7 7.5l3.9-1.4L8 2.2Z" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 8.5 6.5 11.5 12.5 5" />
              </svg>
            )}
          </span>
          <span className="pp-inline-wiki-label">{leadLabel}</span>
          <button
            type="button"
            className="pp-inline-wiki-file"
            title={primary.path}
            disabled={disabledActions}
            onClick={() => onOpenLink(buildWikiUrl(receipt.projectId, primary.path, primary))}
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
            <button
              type="button"
              className="pp-staged-diff-stat pp-inline-wiki-stat-btn"
              title={receipt.files.length === 1
                ? tr("打开文档并定位高亮改动", "Open doc and highlight changes")
                : tr("查看变更", "View diff")}
              disabled={disabledActions}
              onClick={() => {
                if (receipt.files.length === 1) onOpenLink(buildWikiUrl(receipt.projectId, primary.path, primary));
                else setOpenWikiModalReceipt(receipt);
              }}
            >
              {totalAdded > 0 && <span className="pp-staged-stat-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="pp-staged-stat-del">-{totalRemoved}</span>}
            </button>
          )}
          <time className="pp-inline-wiki-time">{formatReceiptTime(receipt.at, tr)}</time>
        </div>

        {!disabledActions && (
          <div className="pp-inline-wiki-actions">
            <button
              type="button"
              className="pp-inline-wiki-action"
              onClick={() => setOpenWikiModalReceipt(receipt)}
            >
              {tr("查看变更", "View diff")}
            </button>
            {receipt.isLatestWikiGroup && (
              <button
                type="button"
                className="pp-inline-wiki-action"
                data-destructive=""
                disabled={rollback.undoBusy}
                onClick={() => { void rollback.runPreflightUndo(); }}
              >
                {rollback.undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销", "Revert")}
              </button>
            )}
          </div>
        )}
      </div>

      {rollback.statusError && !disabledActions && (
        <div className="pp-thread-receipt-error">{rollback.statusError}</div>
      )}

      {rollback.conflictPaths && rollback.conflictPaths.length > 0 && !disabledActions && (
        <div className="pp-inline-wiki-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复到此次改动前的版本吗？",
              "Newer revisions modified: {files}. Force restore to the state before this change?",
              { files: rollback.conflictPaths.join(", ") },
            )}
          </span>
          <div className="pp-inline-wiki-actions">
            <button
              type="button"
              className="pp-thread-receipt-btn"
              disabled={rollback.undoBusy}
              onClick={() => { void rollback.runForceRestore(); }}
            >
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button
              type="button"
              className="pp-thread-receipt-btn"
              onClick={rollback.clearConflict}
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

function InlineTurnWikiReceiptItem({
  receipt,
  matterId,
  disabledActions,
  onOpenLink,
  onChanged,
}: {
  receipt: WikiUpdateReceipt;
  matterId: string;
  disabledActions?: boolean;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [openModalReceipt, setOpenModalReceipt] = useState<WikiUpdateReceipt | null>(null);
  const rollback = useScopedWikiRollback({
    projectId: receipt.projectId,
    matterId,
    receiptId: receipt.id,
    seqs: receipt.revisions.map((r) => r.seq),
    onChanged,
  });

  useEffect(() => {
    setOpenModalReceipt(null);
  }, [matterId]);

  const primary = receipt.files[0];
  if (!primary) return null;
  const totalAdded = receipt.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = receipt.files.reduce((sum, f) => sum + f.removed, 0);

  const diffModalNode = openModalReceipt ? (
    <WikiReceiptDiffModal
      receipt={openModalReceipt}
      onOpenLink={onOpenLink}
      onClose={() => setOpenModalReceipt(null)}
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
            disabled={disabledActions}
            onClick={() => onOpenLink(buildWikiUrl(receipt.projectId, primary.path, primary))}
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
            <button
              type="button"
              className="pp-staged-diff-stat pp-inline-wiki-stat-btn"
              title={receipt.files.length === 1
                ? tr("打开文档并定位高亮改动", "Open doc and highlight changes")
                : tr("查看变更", "View diff")}
              disabled={disabledActions}
              onClick={() => {
                if (receipt.files.length === 1) onOpenLink(buildWikiUrl(receipt.projectId, primary.path, primary));
                else setOpenModalReceipt(receipt);
              }}
            >
              {totalAdded > 0 && <span className="pp-staged-stat-add">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="pp-staged-stat-del">-{totalRemoved}</span>}
            </button>
          )}
        </div>

        {!disabledActions && (
          <div className="pp-inline-wiki-actions">
            <button
              type="button"
              className="pp-inline-wiki-action"
              onClick={() => setOpenModalReceipt(receipt)}
            >
              {tr("查看变更", "View diff")}
            </button>
            {receipt.isLatestWikiGroup && (
              <button
                type="button"
                className="pp-inline-wiki-action"
                data-destructive=""
                disabled={rollback.undoBusy}
                onClick={() => { void rollback.runPreflightUndo(); }}
              >
                {rollback.undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销", "Revert")}
              </button>
            )}
          </div>
        )}
      </div>

      {rollback.statusError && !disabledActions && (
        <div className="pp-thread-receipt-error">{rollback.statusError}</div>
      )}

      {rollback.conflictPaths && rollback.conflictPaths.length > 0 && !disabledActions && (
        <div className="pp-inline-wiki-conflict">
          <span>
            {tr(
              "以下文档在之后有更新改动：{files}。仍要强制恢复到此次改动前的版本吗？",
              "Newer revisions modified: {files}. Force restore to the state before this change?",
              { files: rollback.conflictPaths.join(", ") },
            )}
          </span>
          <div className="pp-inline-wiki-actions">
            <button
              type="button"
              className="pp-thread-receipt-btn"
              disabled={rollback.undoBusy}
              onClick={() => { void rollback.runForceRestore(); }}
            >
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button
              type="button"
              className="pp-thread-receipt-btn"
              onClick={rollback.clearConflict}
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
  disabledActions,
  onOpenLink,
  onChanged,
}: {
  receipts?: readonly WikiUpdateReceipt[];
  matterId: string;
  compact?: boolean;
  disabledActions?: boolean;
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
          disabledActions={disabledActions}
          onOpenLink={onOpenLink}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}
