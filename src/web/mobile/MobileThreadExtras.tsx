import { useEffect, useMemo, useRef, useState } from "react";
import type {
  MatterDocument,
  StagedActionType,
} from "../../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { tr as globalTr, useI18n } from "../../shared/i18n.ts";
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
} from "../../shared/matter-thread-receipts.ts";
import { formatMobileTime, sanitizeExternalHref } from "./mobile-helpers.ts";
import { ChevronRightIcon, MobileBottomSheet, MobileMarkdown } from "./MobilePrimitives.tsx";

export interface MobileDocStatusMeta {
  label: string;
  pillClass: string;
}

/**
 * Mirrors desktop `getVisibleDocStatusMeta` in `DocumentSidebar.tsx` without importing
 * Tauri-bound modules into the web mobile bundle.
 * Only archived documents surface an explicit status pill; no approval workflow statuses are shown.
 */
export function getMobileDocStatusMeta(
  doc: Pick<MatterDocument, "kind" | "status">,
  _opts?: { includeDraftForPlan?: boolean },
): MobileDocStatusMeta | null {
  if (doc.status === "archived") {
    return { label: globalTr("已归档", "Archived"), pillClass: "is-muted" };
  }
  return null;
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
        {isPlan ? tr("方案", "PROP") : "DOC"}
      </span>
      <div className="m-cell-body">
        <div className="m-inline-doc-head">
          <span className="m-inline-doc-title">{doc.title}</span>
          {statusMeta && (
            <span className={`m-pill ${statusMeta.pillClass}`}>{statusMeta.label}</span>
          )}
        </div>
        <span className="m-cell-sub">
          {isPlan
            ? tr("方案文档 · v{rev}", "Proposal · v{rev}", { rev: doc.currentRevision ?? 1 })
            : tr("版本 v{rev}", "v{rev}", { rev: doc.currentRevision ?? 1 })}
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
  onClose,
  onRetryLoad,
  onOpenLink,
}: {
  doc: MatterDocument | null;
  loadFailed: boolean;
  workstationOnline?: boolean;
  onClose: () => void;
  onRetryLoad: (doc: MatterDocument) => void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const statusMeta = doc ? getMobileDocStatusMeta(doc) : null;

  return (
    <MobileBottomSheet
      open={Boolean(doc)}
      tall
      title={doc ? `${doc.title} · v${doc.currentRevision ?? 1}` : undefined}
      onClose={onClose}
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

export type MobileScopedWikiRollbackFn = (params: {
  projectId: string;
  matterId: string;
  seqs: number[];
  expectedCurrentSeqs?: Record<string, number>;
  force?: boolean;
}) => Promise<MobileWikiRollbackResult>;

function WikiReceiptGlyph() {
  return (
    <svg className="m-micro-strip-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3.2A1.2 1.2 0 0 1 4.2 2h7.6A1.2 1.2 0 0 1 13 3.2v9.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 12.8V3.2Z" />
      <path d="M5.5 5.4h5M5.5 8h5M5.5 10.6h3.2" />
    </svg>
  );
}

function ActionReceiptGlyph() {
  return (
    <svg className="m-micro-strip-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="m5.7 8.1 1.6 1.6 3.1-3.3" />
    </svg>
  );
}

export function MobileThreadReceiptRow({
  receipt,
  matterId,
  workstationOnline,
  variant = "stream",
  onOpenLink,
  onFetchWikiDiff,
  onRollbackWiki,
  onRollbackWikiRevisions,
  onChanged,
}: {
  receipt: MatterThreadReceipt;
  matterId: string;
  workstationOnline: boolean;
  variant?: "stream" | "inline";
  onOpenLink?: (url: string) => void;
  onFetchWikiDiff?: (params: {
    projectId: string;
    relativePath: string;
    fromRevision?: number;
    toRevision?: number;
  }) => Promise<{ unified?: string } | null>;
  onRollbackWiki?: (projectId: string, matterId: string, force: boolean) => Promise<MobileWikiRollbackResult>;
  onRollbackWikiRevisions?: MobileScopedWikiRollbackFn;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selectedPath, setSelectedPath] = useState(
    receipt.kind === "wiki_update" ? (receipt.files[0]?.path ?? "") : "",
  );
  const [diffByKey, setDiffByKey] = useState<Record<string, WikiReceiptDiffState>>({});
  const [undoBusy, setUndoBusy] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<PendingWikiRollbackConflict | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const receiptProjectId = receipt.kind === "wiki_update" ? receipt.projectId : "";
  const receiptSeqs = useMemo(() => (
    receipt.kind === "wiki_update"
      ? [...new Set(receipt.revisions.map((r) => r.seq).filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b)
      : []
  ), [receipt]);
  const identityKey = receipt.kind === "wiki_update"
    ? buildWikiReceiptIdentityKey({
        projectId: receiptProjectId,
        matterId,
        receiptId: receipt.id,
        seqs: receiptSeqs,
      })
    : `${matterId}:${receipt.id}`;

  const identityRef = useRef(identityKey);
  identityRef.current = identityKey;
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const fetchDiffRef = useRef(onFetchWikiDiff);
  fetchDiffRef.current = onFetchWikiDiff;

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
    if (receipt.kind === "wiki_update") {
      setSelectedPath((prev) => (
        receipt.files.some((f) => f.path === prev) ? prev : (receipt.files[0]?.path ?? "")
      ));
    }
  }, [identityKey]);

  const activeFile: MatterWikiReceiptFile | undefined = receipt.kind === "wiki_update"
    ? (receipt.files.find((f) => f.path === selectedPath) ?? receipt.files[0])
    : undefined;

  const activeRanges = activeFile
    ? buildDiffRevisionRanges(activeFile.seqs ?? [], activeFile.firstSeq, activeFile.lastSeq)
    : [];
  const activeDiffKey = receipt.kind === "wiki_update" && activeFile
    ? buildWikiDiffCacheKey(receiptProjectId, activeFile.path, activeRanges)
    : "";

  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const projectIdRef = useRef(receiptProjectId);
  projectIdRef.current = receiptProjectId;
  const loaderRef = useRef<ReturnType<typeof createWikiDiffLoader> | null>(null);
  const hasFetchDiff = Boolean(onFetchWikiDiff);

  useEffect(() => {
    if (!sheetOpen || receipt.kind !== "wiki_update" || !hasFetchDiff) return;
    const loader = createWikiDiffLoader({
      fetchRange: async (params) => {
        const fn = fetchDiffRef.current;
        if (!fn) return { unified: "" };
        const res = await fn(params);
        return { unified: res?.unified ?? "" };
      },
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
  }, [sheetOpen, receipt.kind, hasFetchDiff]);

  useEffect(() => {
    if (!sheetOpen || receipt.kind !== "wiki_update" || !activeFile || !activeDiffKey) return;
    loaderRef.current?.ensureLoaded({
      projectId: receiptProjectId,
      file: activeFile,
    });
  }, [sheetOpen, receipt.kind, receiptProjectId, activeDiffKey]);

  const streamRole = variant === "stream" ? "receipt" : undefined;

  if (receipt.kind === "wiki_rollback") {
    const label = receipt.paths.length > 0
      ? tr("已撤销资料库改动 · {files}", "Reverted Library · {files}", {
          files: receipt.paths.join("、"),
        })
      : tr("已撤销空间资料库改动", "Reverted Space Library changes");
    return (
      <div className="m-thread-receipt" data-kind="wiki_rollback" data-variant={variant} data-stream-role={streamRole} role="status">
        <span className="m-micro-strip-icon" aria-hidden="true">↺</span>
        <span className="m-thread-receipt-text">{label}</span>
        <time className="m-sys-notice-time">{formatMobileTime(receipt.at)}</time>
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
      <div className="m-thread-receipt" data-kind="staged_action" data-variant={variant} data-stream-role={streamRole} role="status">
        <span className="m-micro-strip-icon is-ready" aria-hidden="true"><ActionReceiptGlyph /></span>
        <button
          type="button"
          className="m-thread-receipt-hit"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
        >
          <span className="m-thread-receipt-kind">{getMobileActionTypeLabel(act.actionType)}</span>
          <span className="m-micro-strip-sep" aria-hidden="true">·</span>
          <span className="m-thread-receipt-text">{act.title}</span>
          <span className="m-sys-notice-chev" aria-hidden="true">›</span>
        </button>
        {resultLink && (
          onOpenLink ? (
            <button
              type="button"
              className="m-thread-receipt-link"
              onClick={() => onOpenLink(resultLink)}
            >
              {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
            </button>
          ) : (
            <a
              className="m-thread-receipt-link"
              href={resultLink}
              target="_blank"
              rel="noopener noreferrer"
            >
              {prUrl ? tr("查看 PR ↗", "View PR ↗") : tr("查看记录 ↗", "View Record ↗")}
            </a>
          )
        )}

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
  const activeDiff = activeDiffKey ? diffByKey[activeDiffKey] : undefined;
  const reasons = [...new Set(receipt.revisions.map((r) => r.reason?.trim()).filter((r): r is string => Boolean(r)))];
  const canRevert = Boolean(
    receipt.isLatestWikiGroup && (
      (onRollbackWikiRevisions && receiptSeqs.length > 0)
      || onRollbackWiki
    ),
  );
  const activeConflict = isMatchingPendingRollbackConflict(pendingConflict, {
    projectId: receipt.projectId,
    matterId,
    receiptId: receipt.id,
    seqs: receiptSeqs,
  })
    ? pendingConflict
    : null;

  const handleUndo = async (force: boolean) => {
    if (undoBusy || !workstationOnline || !canRevert) return;
    if (force && (!activeConflict || activeConflict.seqs.length === 0)) return;
    const reqSeq = ++requestSeqRef.current;
    const capturedIdentity = identityKey;
    const capturedProjectId = force && activeConflict ? activeConflict.projectId : receipt.projectId;
    const capturedMatterId = force && activeConflict ? activeConflict.matterId : matterId;
    const capturedReceiptId = force && activeConflict ? activeConflict.receiptId : receipt.id;
    const capturedSeqs = force && activeConflict ? [...activeConflict.seqs] : [...receiptSeqs];
    const expectedCurrentSeqs = force && activeConflict
      ? Object.fromEntries(activeConflict.conflicts.map((c) => [c.relativePath, c.currentSeq]))
      : undefined;
    setUndoBusy(true);
    setStatusError(null);
    try {
      const res = onRollbackWikiRevisions && capturedSeqs.length > 0
        ? await onRollbackWikiRevisions({
            projectId: capturedProjectId,
            matterId: capturedMatterId,
            seqs: capturedSeqs,
            ...(expectedCurrentSeqs ? { expectedCurrentSeqs } : {}),
            force,
          })
        : await onRollbackWiki!(capturedProjectId, capturedMatterId, force);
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
      setSheetOpen(false);
      onChanged?.();
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== reqSeq || identityRef.current !== capturedIdentity) {
        return;
      }
      if (isUnsupportedScopedRollbackError(err)) {
        setStatusError(tr(
          "当前连接的桌面端版本暂不支持按单条回执精确撤销，请先升级桌面端后再试。",
          "The connected desktop version does not support scoped receipt revert yet. Please update Keyline Desktop first.",
        ));
      } else {
        setStatusError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && requestSeqRef.current === reqSeq && identityRef.current === capturedIdentity) {
        setUndoBusy(false);
      }
    }
  };

  const canOpenSheet = Boolean(onFetchWikiDiff || canRevert);
  const displayFile = activeFile ?? primary;
  const sheetSubtitle = displayFile.firstSeq < displayFile.lastSeq
    ? tr("v{from} → v{to} · {time}", "v{from} → v{to} · {time}", {
        from: displayFile.firstSeq,
        to: displayFile.lastSeq,
        time: formatMobileTime(receipt.at),
      })
    : tr("v{seq} · {time}", "v{seq} · {time}", {
        seq: displayFile.lastSeq,
        time: formatMobileTime(receipt.at),
      });

  return (
    <div className="m-thread-receipt" data-kind="wiki_update" data-variant={variant} data-stream-role={streamRole} role="status">
      <button
        type="button"
        className="m-thread-receipt-hit is-wiki"
        aria-haspopup={canOpenSheet ? "dialog" : undefined}
        aria-expanded={canOpenSheet ? sheetOpen : undefined}
        disabled={!canOpenSheet || !workstationOnline}
        onClick={() => canOpenSheet && setSheetOpen(true)}
      >
        <span className="m-micro-strip-icon" aria-hidden="true"><WikiReceiptGlyph /></span>
        <span className="m-thread-receipt-prefix">{tr("更新资料库", "Updated Library")}</span>
        <span className="m-micro-strip-sep" aria-hidden="true">·</span>
        <span className="m-thread-receipt-text">
          {primary.path}
          {receipt.files.length > 1
            ? ` ${tr("等 {count} 个", "+{more}", { count: receipt.files.length, more: receipt.files.length - 1 })}`
            : ""}
        </span>
        {(totalAdded > 0 || totalRemoved > 0) && (
          <span className="m-diff-stat">
            {totalAdded > 0 && <span className="m-diff-stat-add">+{totalAdded}</span>}
            {totalRemoved > 0 && <span className="m-diff-stat-del">-{totalRemoved}</span>}
          </span>
        )}
        {canOpenSheet && (
          <span className="m-thread-receipt-cta">
            <span>{tr("查看变更", "Diff")}</span>
            <span className="m-sys-notice-chev" aria-hidden="true">›</span>
          </span>
        )}
      </button>

      <MobileBottomSheet
        open={sheetOpen}
        tall
        title={receipt.files.length === 1 && activeFile
          ? activeFile.path
          : tr("资料库变更 ({count})", "Library Changes ({count})", { count: receipt.files.length })}
        subtitle={sheetSubtitle}
        onClose={() => setSheetOpen(false)}
        footer={canRevert ? (
          activeConflict && activeConflict.conflicts.length > 0 ? (
            <div className="m-thread-receipt-conflict">
              <span>
                {tr(
                  "以下文档在之后有更新改动：{files}。仍要强制恢复吗？",
                  "Newer revisions modified: {files}. Force restore?",
                  { files: activeConflict.conflicts.map((c) => c.relativePath).join(", ") },
                )}
              </span>
              <div className="m-doc-review-actions">
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-sm"
                  disabled={undoBusy}
                  onClick={() => setPendingConflict(null)}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="m-btn m-btn-danger m-btn-sm"
                  disabled={undoBusy}
                  onClick={() => { void handleUndo(true); }}
                >
                  {tr("确认强制恢复", "Force Restore")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="m-btn m-btn-danger-soft m-btn-block"
              disabled={undoBusy || !workstationOnline}
              onClick={() => { void handleUndo(false); }}
            >
              {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销本次资料库改动", "Revert Library Changes")}
            </button>
          )
        ) : undefined}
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
        {statusError && <div className="m-thread-receipt-err">{statusError}</div>}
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
        ) : activeDiff?.segments && activeDiff.segments.length > 0 ? (
          activeDiff.segments.map((seg, idx) => (
            <div key={`${seg.label}-${idx}`} className="m-diff-segment">
              {activeDiff.segments && activeDiff.segments.length > 1 && seg.label && (
                <div className="m-section-head"><span>{seg.label}</span></div>
              )}
              <MobileUnifiedDiffView unified={seg.unified} />
            </div>
          ))
        ) : (
          <p className="m-ledger-row-summary">{tr("暂无可展示的文本差异。", "No text diff available.")}</p>
        )}
      </MobileBottomSheet>
    </div>
  );
}

export function MobileInlineTurnWikiReceipts({
  receipts,
  matterId,
  workstationOnline,
  onOpenLink,
  onFetchWikiDiff,
  onRollbackWiki,
  onRollbackWikiRevisions,
  onChanged,
}: {
  receipts: readonly WikiUpdateReceipt[];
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
  onRollbackWikiRevisions?: MobileScopedWikiRollbackFn;
  onChanged?: () => void;
}) {
  if (receipts.length === 0) return null;
  return (
    <div className="m-inline-wiki-receipts">
      {receipts.map((receipt) => (
        <MobileThreadReceiptRow
          key={receipt.id}
          receipt={receipt}
          matterId={matterId}
          workstationOnline={workstationOnline}
          variant="inline"
          onOpenLink={onOpenLink}
          onFetchWikiDiff={onFetchWikiDiff}
          onRollbackWiki={onRollbackWiki}
          onRollbackWikiRevisions={onRollbackWikiRevisions}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}
