import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  MatterSignalOrigin,
  StagedActionBatchResult,
  StagedActionRecord,
  StagedActionType,
} from "../../packages/agent/protocol.ts";
import { tr, useI18n } from "../shared/i18n";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function getActionTypeLabel(actionType: StagedActionType): string {
  switch (actionType) {
    case "workspace_apply": return tr("应用本地改动", "Apply local changes");
    case "git_create_pr": return tr("推送分支并提 PR", "Push branch & open PR");
    case "feishu_bitable_update": return tr("更新飞书表格", "Update Feishu Bitable");
    case "feishu_bitable_create": return tr("新增飞书记录", "Add Feishu record");
    case "feishu_doc_comment": return tr("飞书文档评论", "Comment on Feishu Doc");
    case "connector_reply": return tr("发送外部消息", "Send external message");
    case "github_issue_comment": return tr("GitHub 评论", "GitHub comment");
    case "project_wiki_write": return tr("写入项目资料库", "Update Project Library");
    case "micro_tool_run": return tr("运行小工具", "Run Micro-Tool");
    default: return actionType;
  }
}

function getStatusLabel(status: StagedActionRecord["status"], actionType?: StagedActionType): string {
  const isWiki = actionType === "project_wiki_write";
  switch (status) {
    case "staged": return tr("待确认", "Pending");
    case "executing": return tr("执行中…", "Running…");
    case "executed": return isWiki ? tr("已落地", "Applied") : tr("已执行", "Done");
    case "failed": return tr("执行失败", "Failed");
    case "cancelled": return isWiki ? tr("已驳回", "Rejected") : tr("已取消", "Cancelled");
  }
}

export interface WikiStagedHighlight {
  kind: "add" | "del";
  text: string;
}

export interface WikiStagedDetails {
  projectId?: string;
  relativePath?: string;
  content?: string;
  unifiedDiff?: string;
  baseSeq?: number;
  isTrustProtected: boolean;
  conflictedHeadings: string[];
  addedLines: number;
  removedLines: number;
  highlights: WikiStagedHighlight[];
}

export interface StagedActionsPartition {
  activeActions: StagedActionRecord[];
  selectableActive: StagedActionRecord[];
  selectedActive: StagedActionRecord[];
  completedActions: StagedActionRecord[];
  cancelledActions: StagedActionRecord[];
  resolvedActions: StagedActionRecord[];
  allActiveAreWiki: boolean;
  hasNonWikiActive: boolean;
}

export function partitionStagedActions(actions: StagedActionRecord[]): StagedActionsPartition {
  const activeActions: StagedActionRecord[] = [];
  const selectableActive: StagedActionRecord[] = [];
  const selectedActive: StagedActionRecord[] = [];
  const completedActions: StagedActionRecord[] = [];
  const cancelledActions: StagedActionRecord[] = [];
  const resolvedActions: StagedActionRecord[] = [];

  for (const act of actions) {
    if (act.status === "staged" || act.status === "failed" || act.status === "executing") {
      activeActions.push(act);
      if (act.status === "staged" || act.status === "failed") {
        selectableActive.push(act);
        if (act.selected) selectedActive.push(act);
      }
    } else if (act.status === "executed") {
      completedActions.push(act);
      resolvedActions.push(act);
    } else if (act.status === "cancelled") {
      cancelledActions.push(act);
      resolvedActions.push(act);
    }
  }

  const allActiveAreWiki = activeActions.length > 0
    && activeActions.every((a) => a.actionType === "project_wiki_write");
  const hasNonWikiActive = activeActions.some((a) => a.actionType !== "project_wiki_write");

  return {
    activeActions,
    selectableActive,
    selectedActive,
    completedActions,
    cancelledActions,
    resolvedActions,
    allActiveAreWiki,
    hasNonWikiActive,
  };
}

function clipPreviewLine(raw: string, maxChars = 96): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function extractWikiStagedDetails(act: StagedActionRecord): WikiStagedDetails | null {
  if (act.actionType !== "project_wiki_write") return null;
  const params = act.params && typeof act.params === "object" ? act.params : {};
  const projectId = typeof params.projectId === "string" && params.projectId.trim()
    ? params.projectId.trim()
    : undefined;
  const relativePath = typeof params.relativePath === "string" && params.relativePath.trim()
    ? params.relativePath.trim()
    : undefined;
  const content = typeof params.content === "string" ? params.content : undefined;
  const unifiedDiff = typeof params.unifiedDiff === "string" && params.unifiedDiff.trim()
    ? params.unifiedDiff
    : undefined;
  const baseSeq = typeof params.baseSeq === "number" && Number.isFinite(params.baseSeq) && params.baseSeq > 0
    ? Math.floor(params.baseSeq)
    : undefined;
  const isTrustProtected = params.source === "wiki_trust_guard";
  const conflictedHeadings = Array.isArray(params.conflictedHeadings)
    ? params.conflictedHeadings
      .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
      .map((h) => h.trim())
    : [];

  let addedLines = 0;
  let removedLines = 0;
  const highlights: WikiStagedHighlight[] = [];
  const seenHighlight = new Set<string>();

  if (unifiedDiff) {
    for (const line of unifiedDiff.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) continue;
      if (line.startsWith("+")) {
        addedLines += 1;
        const body = line.slice(1).trim();
        if (body && body !== "---" && highlights.length < 3) {
          const text = clipPreviewLine(body);
          const key = `add:${text}`;
          if (!seenHighlight.has(key)) {
            seenHighlight.add(key);
            highlights.push({ kind: "add", text });
          }
        }
      } else if (line.startsWith("-")) {
        removedLines += 1;
        const body = line.slice(1).trim();
        if (body && body !== "---" && highlights.length < 3) {
          const text = clipPreviewLine(body);
          const key = `del:${text}`;
          if (!seenHighlight.has(key)) {
            seenHighlight.add(key);
            highlights.push({ kind: "del", text });
          }
        }
      }
    }
  } else if (content) {
    const contentLines = content.split("\n");
    addedLines = contentLines.length;
    for (const line of contentLines) {
      const body = line.trim();
      if (!body || body === "---") continue;
      const text = clipPreviewLine(body);
      const key = `add:${text}`;
      if (!seenHighlight.has(key)) {
        seenHighlight.add(key);
        highlights.push({ kind: "add", text });
      }
      if (highlights.length >= 3) break;
    }
  }

  return {
    projectId,
    relativePath,
    content,
    unifiedDiff,
    baseSeq,
    isTrustProtected,
    conflictedHeadings,
    addedLines,
    removedLines,
    highlights,
  };
}

function buildWikiDocUrl(wikiDetails: WikiStagedDetails | null): string | undefined {
  if (!wikiDetails?.projectId || !wikiDetails.relativePath) return undefined;
  return `keyline://wiki/${encodeURIComponent(wikiDetails.projectId)}/${wikiDetails.relativePath.split("/").map(encodeURIComponent).join("/")}`;
}

function StagedDiffView({
  unified,
  fallbackContent,
  maxLines = 800,
}: {
  unified?: string;
  fallbackContent?: string;
  maxLines?: number;
}) {
  const allLines = unified
    ? unified.split("\n")
    : (fallbackContent ?? "").split("\n").map((line) => `+${line}`);
  const lines = allLines.slice(0, maxLines);
  const truncatedCount = Math.max(0, allLines.length - lines.length);
  return (
    <pre className="pp-staged-diff-pre">
      {lines.map((line, idx) => {
        const kind = line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")
          ? "meta"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "del"
              : "ctx";
        return (
          <div key={idx} className="pp-staged-diff-line" data-kind={kind}>
            {line || " "}
          </div>
        );
      })}
      {truncatedCount > 0 && (
        <div className="pp-staged-diff-line" data-kind="meta">
          {tr("… 还有 {count} 行未展示", "… {count} more line(s) omitted", { count: truncatedCount })}
        </div>
      )}
    </pre>
  );
}

export interface StagedActionDetailModalProps {
  action: StagedActionRecord;
  busy: boolean;
  mode: "view" | "edit";
  draftText: string;
  hasUnsavedDraft: boolean;
  savingDraft: boolean;
  liveWikiRevision?: number | null;
  modalFeedback?: { tone: "ok" | "err"; text: string } | null;
  navIndex?: number;
  navTotal?: number;
  onStepNav?: (delta: -1 | 1) => void;
  onModeChange: (mode: "view" | "edit") => void;
  onDraftChange: (value: string) => void;
  onSaveDraft: () => void;
  onApprove: () => void;
  onReject: () => void;
  onOpenLink?: (url: string) => void;
  onClose: () => void;
}

export function StagedActionDetailModal({
  action,
  busy,
  mode,
  draftText,
  hasUnsavedDraft,
  savingDraft,
  liveWikiRevision,
  modalFeedback,
  navIndex,
  navTotal,
  onStepNav,
  onModeChange,
  onDraftChange,
  onSaveDraft,
  onApprove,
  onReject,
  onOpenLink,
  onClose,
}: StagedActionDetailModalProps) {
  const { tr } = useI18n();
  const backdropDownRef = useRef(false);
  const wikiDetails = extractWikiStagedDetails(action);
  const isWiki = action.actionType === "project_wiki_write";
  const isEditable = action.status === "staged" || action.status === "failed";
  const isWikiContentEdit = Boolean(wikiDetails && typeof wikiDetails.content === "string");
  const wikiDocUrl = buildWikiDocUrl(wikiDetails);
  const hasStaleBase = Boolean(
    isEditable
    && wikiDetails?.baseSeq
    && typeof liveWikiRevision === "number"
    && liveWikiRevision > wikiDetails.baseSeq,
  );
  const canStep = Boolean(onStepNav && typeof navTotal === "number" && navTotal > 1);
  const formattedParams = JSON.stringify(action.params ?? {}, null, 2);

  return (
    <Modal
      open
      className="pp-staged-detail-modal"
      title={
        <span className="pp-staged-modal-title-row">
          <span className="pp-staged-modal-title-text">{action.title}</span>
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
        <div className="pp-staged-modal-meta-wrap">
          <div className="pp-staged-modal-meta">
            <span className="pp-staged-type-tag">
              {getActionTypeLabel(action.actionType)}
            </span>
            {wikiDetails?.isTrustProtected && (
              <span className="pp-staged-trust-pill">
                {tr("触及人工确认内容", "Protected Content")}
              </span>
            )}
            {wikiDetails?.baseSeq && (
              <span className="pp-staged-ver-pill">v{wikiDetails.baseSeq}</span>
            )}
            {wikiDetails && (wikiDetails.addedLines > 0 || wikiDetails.removedLines > 0) && (
              <span className="pp-staged-diff-stat">
                {wikiDetails.addedLines > 0 && (
                  <span className="pp-staged-stat-add">+{wikiDetails.addedLines}</span>
                )}
                {wikiDetails.removedLines > 0 && (
                  <span className="pp-staged-stat-del">-{wikiDetails.removedLines}</span>
                )}
              </span>
            )}
            <span className="pp-staged-status-pill" data-status={action.status}>
              {getStatusLabel(action.status, action.actionType)}
            </span>
            <span className="pp-staged-modal-links">
              {wikiDocUrl && onOpenLink && (
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={() => {
                    onClose();
                    onOpenLink(wikiDocUrl);
                  }}
                >
                  {tr("打开文档 ↗", "Open Doc ↗")}
                </button>
              )}
              {action.originUrl && (
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={() => {
                    if (onOpenLink) {
                      onClose();
                      onOpenLink(action.originUrl!);
                    } else if (typeof window !== "undefined") {
                      window.open(action.originUrl, "_blank");
                    }
                  }}
                >
                  {tr("查看原记录 ↗", "View original ↗")}
                </button>
              )}
            </span>
          </div>
          {action.summary && (
            <div className="pp-staged-modal-summary">{action.summary}</div>
          )}
        </div>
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
      onKeyDown={(event: React.KeyboardEvent<HTMLDialogElement>) => {
        event.stopPropagation();
        if (!canStep || !onStepNav) return;
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          onStepNav(-1);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          onStepNav(1);
        }
      }}
      actions={
        <div className="pp-staged-modal-footer">
          <div className="pp-staged-modal-footer-left">
            {canStep && onStepNav && typeof navIndex === "number" && typeof navTotal === "number" && (
              <div className="pp-staged-modal-pager" role="group" aria-label={tr("切换查看其他项", "Switch between items")}>
                <button
                  type="button"
                  className="pp-staged-pager-btn"
                  disabled={busy}
                  onClick={() => onStepNav(-1)}
                >
                  {tr("上一项", "Prev")}
                </button>
                <span className="pp-staged-modal-pager-count">
                  {navIndex + 1} / {navTotal}
                </span>
                <button
                  type="button"
                  className="pp-staged-pager-btn"
                  disabled={busy}
                  onClick={() => onStepNav(1)}
                >
                  {tr("下一项", "Next")}
                </button>
              </div>
            )}
          </div>
          <div className="pp-staged-modal-footer-right">
            {isEditable ? (
              <>
                <Button
                  variant="glass"
                  size="small"
                  disabled={busy || savingDraft}
                  onClick={onReject}
                >
                  {isWiki ? tr("驳回", "Reject") : tr("取消动作", "Cancel Action")}
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={busy || savingDraft}
                  onClick={onApprove}
                >
                  {busy
                    ? tr("处理中…", "Processing…")
                    : action.status === "failed"
                      ? (isWiki ? tr("重试落地", "Retry Apply") : tr("重试", "Retry"))
                      : hasUnsavedDraft
                        ? (isWiki ? tr("保存并同意落地", "Save & Approve") : tr("保存并批准执行", "Save & Run"))
                        : (isWiki ? tr("同意落地", "Approve & Apply") : tr("批准执行", "Approve & Run"))}
                </Button>
              </>
            ) : (
              <Button variant="glass" size="small" onClick={onClose}>
                {tr("关闭", "Close")}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="pp-staged-modal-content">
        {wikiDetails && wikiDetails.conflictedHeadings.length > 0 && (
          <div className="pp-staged-modal-callout" data-tone="warn">
            {tr("涉及受保护章节：{headings}", "Protected section(s): {headings}", {
              headings: wikiDetails.conflictedHeadings.join(" · "),
            })}
          </div>
        )}

        {hasStaleBase && wikiDetails?.baseSeq && (
          <div className="pp-staged-modal-callout" data-tone="warn">
            {tr(
              "文档版本已变化：该提案基于 v{base} 生成，当前文档已更新至 v{curr}。直接落地可能覆盖其间改动，建议先点「编辑正文」或「打开文档」核对。",
              "Document changed: this proposal was generated from v{base}, while the current doc is v{curr}. Applying directly may overwrite newer edits — check Edit Content or Open Doc first.",
              { base: wikiDetails.baseSeq, curr: liveWikiRevision },
            )}
          </div>
        )}

        {action.error && (
          <div className="pp-staged-modal-callout" data-tone="err">
            {tr("错误：{error}", "Error: {error}", { error: action.error })}
          </div>
        )}

        {modalFeedback && (
          <div className="pp-staged-feedback" data-tone={modalFeedback.tone}>
            {modalFeedback.text}
          </div>
        )}

        {isEditable && (
          <div className="pp-staged-modal-toolbar">
            <div className="pp-staged-modal-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "view"}
                className="pp-staged-modal-tab"
                onClick={() => onModeChange("view")}
              >
                {isWiki ? tr("变更对比", "Diff") : tr("参数详情", "Parameters")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "edit"}
                className="pp-staged-modal-tab"
                onClick={() => onModeChange("edit")}
              >
                {isWikiContentEdit ? tr("编辑正文", "Edit Content") : tr("编辑参数", "Edit Params")}
              </button>
            </div>
            {mode === "edit" && (
              <div className="pp-staged-modal-edit-actions">
                <Button
                  variant="glass"
                  size="small"
                  disabled={savingDraft || !hasUnsavedDraft}
                  onClick={onSaveDraft}
                >
                  {savingDraft
                    ? tr("保存中…", "Saving…")
                    : isWikiContentEdit
                      ? tr("保存正文", "Save Content")
                      : tr("保存参数", "Save Params")}
                </Button>
              </div>
            )}
          </div>
        )}

        {mode === "edit" && isEditable ? (
          <textarea
            className="pp-staged-editor-textarea pp-staged-modal-textarea"
            value={draftText}
            onChange={(e) => onDraftChange(e.target.value)}
            rows={isWikiContentEdit ? 15 : 11}
          />
        ) : wikiDetails && (wikiDetails.unifiedDiff || wikiDetails.content) ? (
          <div className="pp-staged-modal-diff-box">
            <StagedDiffView
              unified={wikiDetails.unifiedDiff}
              fallbackContent={wikiDetails.content}
            />
          </div>
        ) : (
          <div className="pp-staged-modal-diff-box">
            <pre className="pp-staged-params-pre">{formattedParams}</pre>
          </div>
        )}
      </div>
    </Modal>
  );
}

export interface StagedActionsPanelProps {
  matterId?: string;
  standaloneAction?: StagedActionRecord;
  signalOrigin?: MatterSignalOrigin;
  compact?: boolean;
  className?: string;
  refreshSeq?: number;
  onOpenLink?: (url: string) => void;
  onChanged?: () => void;
}

export function shouldRenderStagedActionsCard(input: {
  actionsCount: number;
  hasSignalOrigin: boolean;
  hasFeedback: boolean;
}): boolean {
  return input.actionsCount > 0 || input.hasSignalOrigin || input.hasFeedback;
}

function buildResolvedSummary(
  completedCount: number,
  cancelledCount: number,
  allWiki: boolean,
  trFn: ReturnType<typeof useI18n>["tr"],
): string {
  const parts: string[] = [];
  if (completedCount > 0) {
    parts.push(
      allWiki
        ? trFn("{count} 已落地", "{count} applied", { count: completedCount })
        : trFn("{count} 已执行", "{count} executed", { count: completedCount }),
    );
  }
  if (cancelledCount > 0) {
    parts.push(
      allWiki
        ? trFn("{count} 已驳回", "{count} rejected", { count: cancelledCount })
        : trFn("{count} 已取消", "{count} cancelled", { count: cancelledCount }),
    );
  }
  return parts.join(" · ");
}

export function StagedActionsPanel({
  matterId,
  standaloneAction,
  signalOrigin,
  compact = false,
  className,
  refreshSeq = 0,
  onOpenLink,
  onChanged,
}: StagedActionsPanelProps) {
  const { tr } = useI18n();
  const targetKey = standaloneAction
    ? `standalone:${standaloneAction.id}`
    : matterId
      ? `matter:${matterId}`
      : "";
  const [actionsState, setActionsState] = useState<{ targetKey: string; items: StagedActionRecord[] }>(() => ({
    targetKey,
    items: standaloneAction ? [standaloneAction] : [],
  }));
  const [batchRunning, setBatchRunning] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [closeAfterOverride, setCloseAfterOverride] = useState<boolean | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [detailModal, setDetailModal] = useState<{
    actionId: string;
    mode: "view" | "edit";
    scope: "active" | "resolved" | "all";
  } | null>(null);
  const [editDrafts, setEditDrafts] = useState<Record<string, string>>({});
  const [savingDraftId, setSavingDraftId] = useState<string | null>(null);
  const [liveWikiRevByKey, setLiveWikiRevByKey] = useState<Record<string, number>>({});
  const [modalFeedback, setModalFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [feedbackState, setFeedbackState] = useState<{
    targetKey: string;
    value: { tone: "ok" | "err"; text: string };
  } | null>(null);
  const [ignoredOriginTargetKey, setIgnoredOriginTargetKey] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  const actions = standaloneAction
    ? (actionsState.targetKey === targetKey && actionsState.items.length > 0 ? actionsState.items : [standaloneAction])
    : (actionsState.targetKey === targetKey ? actionsState.items : []);
  const feedback = feedbackState && feedbackState.targetKey === targetKey ? feedbackState.value : null;
  const ignoredOrigin = ignoredOriginTargetKey === targetKey;
  const isBusy = batchRunning || busyActionId !== null;

  const setActions = useCallback(
    (updater: StagedActionRecord[] | ((prev: StagedActionRecord[]) => StagedActionRecord[])) => {
      if (targetKeyRef.current !== targetKey) return;
      setActionsState((prev) => {
        const base = prev.targetKey === targetKey ? prev.items : (standaloneAction ? [standaloneAction] : []);
        const nextItems = typeof updater === "function" ? updater(base) : updater;
        return { targetKey, items: nextItems };
      });
    },
    [standaloneAction, targetKey],
  );

  const setFeedback = useCallback(
    (value: { tone: "ok" | "err"; text: string } | null) => {
      if (targetKeyRef.current !== targetKey) return;
      setFeedbackState(value ? { targetKey, value } : null);
    },
    [targetKey],
  );

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (standaloneAction) {
      setActionsState({ targetKey, items: [standaloneAction] });
      return;
    }
    if (!matterId) {
      setActionsState({ targetKey, items: [] });
      return;
    }
    try {
      const list = await workspaceRpc<StagedActionRecord[]>("staged_actions_list", {
        matterId,
        limit: 50,
      });
      if (loadSeqRef.current !== seq || targetKeyRef.current !== targetKey) return;
      setActionsState({ targetKey, items: Array.isArray(list) ? list : [] });
    } catch {
      // Non-fatal
    }
  }, [matterId, standaloneAction, targetKey]);

  useEffect(() => {
    setCloseAfterOverride(null);
    setCollapsed(false);
    setShowResolved(false);
    setDetailModal(null);
    setEditDrafts({});
    setModalFeedback(null);
    setFeedbackState(null);
    setIgnoredOriginTargetKey(null);
  }, [targetKey, matterId]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load, refreshSeq]);

  const {
    activeActions,
    selectableActive,
    selectedActive,
    completedActions,
    cancelledActions,
    resolvedActions,
    allActiveAreWiki,
    hasNonWikiActive,
  } = partitionStagedActions(actions);

  const allResolvedAreWiki = resolvedActions.length > 0
    && resolvedActions.every((a) => a.actionType === "project_wiki_write");
  const closeAfter = closeAfterOverride ?? (Boolean(matterId) && hasNonWikiActive);

  const detailAction = detailModal
    ? actions.find((a) => a.id === detailModal.actionId) ?? null
    : null;
  const detailWiki = detailAction ? extractWikiStagedDetails(detailAction) : null;
  const detailWikiCacheKey = detailWiki?.projectId && detailWiki.relativePath
    ? `${detailWiki.projectId}:${detailWiki.relativePath}`
    : null;

  useEffect(() => {
    if (!detailAction || !detailWiki?.projectId || !detailWiki.relativePath || !detailWiki.baseSeq) {
      return;
    }
    if (detailAction.status !== "staged" && detailAction.status !== "failed") return;
    let cancelled = false;
    const cacheKey = `${detailWiki.projectId}:${detailWiki.relativePath}`;
    void workspaceRpc<{ currentRevision?: number }>("project_wiki_read", {
      projectId: detailWiki.projectId,
      relativePath: detailWiki.relativePath,
    }).then((res) => {
      if (cancelled) return;
      if (typeof res?.currentRevision === "number" && Number.isFinite(res.currentRevision)) {
        setLiveWikiRevByKey((prev) => ({ ...prev, [cacheKey]: res.currentRevision! }));
      }
    }).catch(() => {
      // Non-fatal
    });
    return () => {
      cancelled = true;
    };
  }, [detailAction?.id, detailAction?.status, detailWiki?.baseSeq, detailWiki?.projectId, detailWiki?.relativePath]);

  const visibleActionsCount = standaloneAction
    ? actions.length
    : activeActions.length + completedActions.length;

  if (!shouldRenderStagedActionsCard({
    actionsCount: visibleActionsCount,
    hasSignalOrigin: Boolean(signalOrigin),
    hasFeedback: Boolean(feedback),
  })) {
    return null;
  }

  const getOriginalDraftText = (act: StagedActionRecord): string => {
    const wiki = extractWikiStagedDetails(act);
    if (wiki && typeof wiki.content === "string") return wiki.content;
    return JSON.stringify(act.params ?? {}, null, 2);
  };

  const openDetailModal = (act: StagedActionRecord, mode: "view" | "edit" = "view", scope: "active" | "resolved" | "all" = "active") => {
    setModalFeedback(null);
    setEditDrafts((prev) => ({
      ...prev,
      [act.id]: prev[act.id] ?? getOriginalDraftText(act),
    }));
    setDetailModal({ actionId: act.id, mode, scope });
  };

  const closeDetailModal = () => {
    setDetailModal(null);
    setModalFeedback(null);
  };

  const handleToggleSelected = async (act: StagedActionRecord) => {
    if (isBusy) return;
    const next = !act.selected;
    setActions((prev) => prev.map((item) => (item.id === act.id ? { ...item, selected: next } : item)));
    try {
      await workspaceRpc("staged_action_update", { actionId: act.id, selected: next });
    } catch {
      void load();
    }
  };

  const handleToggleSelectAll = async () => {
    if (isBusy || selectableActive.length === 0) return;
    const nextSelected = selectedActive.length < selectableActive.length;
    const ids = new Set(selectableActive.map((a) => a.id));
    setActions((prev) => prev.map((item) => (ids.has(item.id) ? { ...item, selected: nextSelected } : item)));
    try {
      await Promise.all(
        selectableActive
          .filter((item) => item.selected !== nextSelected)
          .map((item) => workspaceRpc("staged_action_update", { actionId: item.id, selected: nextSelected })),
      );
    } catch {
      void load();
    }
  };

  const saveParamsDraft = async (act: StagedActionRecord): Promise<StagedActionRecord | null> => {
    const raw = editDrafts[act.id];
    if (raw === undefined) return act;
    const isWikiContentEdit = act.actionType === "project_wiki_write" && typeof act.params?.content === "string";
    setSavingDraftId(act.id);
    setModalFeedback(null);
    try {
      let nextParams: Record<string, unknown>;
      if (isWikiContentEdit) {
        const rest = { ...act.params };
        delete rest.unifiedDiff;
        nextParams = { ...rest, content: raw };
      } else {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const msg = tr("参数必须是合法 JSON 对象。", "Parameters must be a valid JSON object.");
          setModalFeedback({ tone: "err", text: msg });
          setFeedback({ tone: "err", text: msg });
          return null;
        }
        nextParams = parsed as Record<string, unknown>;
      }
      const updated = await workspaceRpc<StagedActionRecord>("staged_action_update", {
        actionId: act.id,
        params: nextParams,
      });
      setActions((prev) => prev.map((item) => (item.id === act.id ? updated : item)));
      setEditDrafts((prev) => ({ ...prev, [act.id]: getOriginalDraftText(updated) }));
      const okMsg = isWikiContentEdit
        ? tr("已更新「{title}」正文内容。", "Updated content for \"{title}\".", { title: act.title })
        : tr("已更新「{title}」执行参数。", "Updated parameters for \"{title}\".", { title: act.title });
      setModalFeedback({ tone: "ok", text: okMsg });
      setFeedback({ tone: "ok", text: okMsg });
      return updated;
    } catch (err) {
      const errMsg = isWikiContentEdit
        ? (err instanceof Error ? err.message : String(err))
        : tr("参数 JSON 解析失败：{error}", "Failed to parse parameter JSON: {error}", {
          error: err instanceof Error ? err.message : String(err),
        });
      setModalFeedback({ tone: "err", text: errMsg });
      setFeedback({ tone: "err", text: errMsg });
      return null;
    } finally {
      setSavingDraftId(null);
    }
  };

  const handleApproveSingle = async (act: StagedActionRecord, fromModal = false) => {
    if (isBusy) return;
    let targetAct = act;
    if (fromModal && editDrafts[act.id] !== undefined && editDrafts[act.id] !== getOriginalDraftText(act)) {
      const saved = await saveParamsDraft(act);
      if (!saved) return;
      targetAct = saved;
    }
    setBusyActionId(targetAct.id);
    setFeedback(null);
    setModalFeedback(null);
    const isWiki = targetAct.actionType === "project_wiki_write";
    try {
      const shouldAutoCloseSingle = Boolean(
        matterId
        && !standaloneAction
        && hasNonWikiActive
        && closeAfter
        && activeActions.length === 1
        && activeActions[0]?.id === targetAct.id,
      );
      if (shouldAutoCloseSingle) {
        const res = await workspaceRpc<StagedActionBatchResult>("staged_actions_execute_batch", {
          matterId,
          actionIds: [targetAct.id],
          closeMatterOnSuccess: true,
          closeNote: tr("确认执行收尾动作并完结任务", "Confirmed wrap-up action and closed task"),
        });
        setLiveWikiRevByKey({});
        await load();
        if (res.failedCount > 0) {
          const errMsg = res.results[0]?.error || tr("执行失败。", "Execution failed.");
          setFeedback({ tone: "err", text: errMsg });
          if (fromModal) setModalFeedback({ tone: "err", text: errMsg });
        } else {
          setFeedback({
            tone: "ok",
            text: res.matterClosed
              ? tr("已执行「{title}」并自动完结任务。", "Executed \"{title}\" and closed the task.", { title: targetAct.title })
              : tr("已成功执行「{title}」。", "Executed \"{title}\".", { title: targetAct.title }),
          });
          if (fromModal) closeDetailModal();
        }
      } else {
        const res = await workspaceRpc<{ ok: boolean; action: StagedActionRecord; error?: string }>(
          "staged_action_execute",
          { actionId: targetAct.id },
        );
        if (standaloneAction) {
          setActions([res.action]);
        } else {
          setActions((prev) => prev.map((item) => (item.id === targetAct.id ? res.action : item)));
        }
        if (res.ok) {
          setLiveWikiRevByKey({});
          setFeedback({
            tone: "ok",
            text: isWiki
              ? tr("已同意并落地「{title}」。", "Approved and applied \"{title}\".", { title: res.action.title })
              : tr("已成功执行「{title}」。", "Executed \"{title}\".", { title: res.action.title }),
          });
          if (fromModal) closeDetailModal();
        } else {
          const errMsg = res.error || tr("执行失败。", "Execution failed.");
          setFeedback({ tone: "err", text: errMsg });
          if (fromModal) setModalFeedback({ tone: "err", text: errMsg });
        }
      }
      onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: "err", text: msg });
      if (fromModal) setModalFeedback({ tone: "err", text: msg });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRejectSingle = async (act: StagedActionRecord, fromModal = false) => {
    if (isBusy) return;
    setBusyActionId(act.id);
    setFeedback(null);
    setModalFeedback(null);
    const isWiki = act.actionType === "project_wiki_write";
    try {
      const res = await workspaceRpc<{ cancelled?: boolean; action?: StagedActionRecord | null }>(
        "staged_action_cancel",
        { actionId: act.id },
      );
      if (res?.action) {
        if (standaloneAction) {
          setActions([res.action]);
        } else {
          setActions((prev) => prev.map((item) => (item.id === act.id ? res.action! : item)));
        }
      } else {
        await load();
      }
      setFeedback({
        tone: "ok",
        text: isWiki
          ? tr("已驳回「{title}」，不会合入资料库。", "Rejected \"{title}\"; not applied to library.", { title: act.title })
          : tr("已取消「{title}」。", "Cancelled \"{title}\".", { title: act.title }),
      });
      if (fromModal) closeDetailModal();
      onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: "err", text: msg });
      if (fromModal) setModalFeedback({ tone: "err", text: msg });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleExecuteSelected = async () => {
    if (isBusy || selectedActive.length === 0) return;
    setBatchRunning(true);
    setFeedback(null);
    try {
      const targetIds = selectedActive.map((a) => a.id);
      const willResolveAll = selectedActive.length === activeActions.length;
      const res = await workspaceRpc<StagedActionBatchResult>("staged_actions_execute_batch", {
        matterId,
        actionIds: targetIds,
        closeMatterOnSuccess: Boolean(closeAfter && hasNonWikiActive && willResolveAll),
        closeNote: tr("确认执行收尾动作清单并完结任务", "Confirmed wrap-up actions and closed task"),
      });
      setLiveWikiRevByKey({});
      await load();
      if (res.failedCount > 0) {
        setFeedback({
          tone: "err",
          text: tr(
            "已执行 {executed} 项，{failed} 项失败，可点失败项的「查看变更」修改后单独重试。",
            "Executed {executed}, {failed} failed. Inspect failed items to edit and retry individually.",
            { executed: res.executedCount, failed: res.failedCount },
          ),
        });
      } else {
        setFeedback({
          tone: "ok",
          text: res.matterClosed
            ? tr(
              "已成功执行 {count} 项收尾动作并自动完结任务。",
              res.executedCount === 1
                ? "Executed 1 wrap-up action and closed the task."
                : "Executed {count} wrap-up actions and closed the task.",
              { count: res.executedCount },
            )
            : allActiveAreWiki
              ? tr(
                "已同意并落地 {count} 项资料库提案。",
                res.executedCount === 1
                  ? "Approved and applied 1 library proposal."
                  : "Approved and applied {count} library proposals.",
                { count: res.executedCount },
              )
              : tr(
                "已成功执行 {count} 项动作。",
                res.executedCount === 1
                  ? "Executed 1 action."
                  : "Executed {count} actions.",
                { count: res.executedCount },
              ),
        });
      }
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBatchRunning(false);
    }
  };

  const handleCancelSelected = async () => {
    if (isBusy || selectedActive.length === 0) return;
    setBatchRunning(true);
    setFeedback(null);
    try {
      const targetIds = selectedActive.map((a) => a.id);
      await workspaceRpc("staged_action_cancel", { actionIds: targetIds });
      await load();
      setFeedback({
        tone: "ok",
        text: allActiveAreWiki
          ? tr("已驳回所选 {count} 项提案。", "Rejected {count} selected proposal(s).", { count: targetIds.length })
          : tr("已取消所选 {count} 项动作。", "Cancelled {count} selected action(s).", { count: targetIds.length }),
      });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBatchRunning(false);
    }
  };

  const handleIgnoreSignalOrigin = async () => {
    if (!signalOrigin || isBusy) return;
    try {
      await workspaceRpc("signal_flow_entity_set_status", {
        sourceId: signalOrigin.sourceId,
        entityKey: signalOrigin.entityKey,
        status: "ignored",
      });
      if (targetKeyRef.current === targetKey) {
        setIgnoredOriginTargetKey(targetKey);
      }
      setFeedback({
        tone: "ok",
        text: tr(
          "已将该外部来源标记为忽略，后续轮询不再重复触发。",
          "Marked this external source as ignored. Future polls will skip it.",
        ),
      });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const renderActionItem = (act: StagedActionRecord, options: {
    showCheckbox: boolean;
    modalScope: "active" | "resolved" | "all";
    resolvedRow?: boolean;
  }) => {
    const isEditable = act.status === "staged" || act.status === "failed";
    const isWiki = act.actionType === "project_wiki_write";
    const wikiDetails = extractWikiStagedDetails(act);
    const hasWikiPreview = Boolean(wikiDetails && (wikiDetails.unifiedDiff || wikiDetails.content));
    const itemBusy = busyActionId === act.id || batchRunning;

    return (
      <div
        key={act.id}
        className="pp-staged-item"
        data-resolved={options.resolvedRow || undefined}
        data-status={act.status}
      >
        <div className="pp-staged-item-row">
          {options.showCheckbox && isEditable && (
            <input
              type="checkbox"
              className="pp-staged-checkbox"
              checked={act.selected}
              disabled={isBusy}
              onChange={() => { void handleToggleSelected(act); }}
            />
          )}
          <div className="pp-staged-item-body">
            <div className="pp-staged-item-head">
              <span className="pp-staged-type-tag">
                {getActionTypeLabel(act.actionType)}
              </span>
              <span className="pp-staged-item-title">{act.title}</span>
              {wikiDetails?.isTrustProtected && !options.resolvedRow && (
                <span
                  className="pp-staged-trust-pill"
                  title={tr("触及人工已确认内容，需你确认后才会合入", "Touches user-confirmed content; requires your confirmation")}
                >
                  {tr("触及人工确认内容", "Protected Content")}
                </span>
              )}
              {wikiDetails?.baseSeq && (
                <span className="pp-staged-ver-pill">v{wikiDetails.baseSeq}</span>
              )}
              {wikiDetails && (wikiDetails.addedLines > 0 || wikiDetails.removedLines > 0) && (
                <span className="pp-staged-diff-stat">
                  {wikiDetails.addedLines > 0 && (
                    <span className="pp-staged-stat-add">+{wikiDetails.addedLines}</span>
                  )}
                  {wikiDetails.removedLines > 0 && (
                    <span className="pp-staged-stat-del">-{wikiDetails.removedLines}</span>
                  )}
                </span>
              )}
              <span className="pp-staged-status-pill" data-status={act.status}>
                {getStatusLabel(act.status, act.actionType)}
              </span>
            </div>
            {act.summary && !options.resolvedRow && (
              <div className="pp-staged-item-summary">{act.summary}</div>
            )}
            {wikiDetails && wikiDetails.conflictedHeadings.length > 0 && !options.resolvedRow && (
              <div className="pp-staged-trust-note">
                {tr("涉及受保护章节：{headings}", "Protected section(s): {headings}", {
                  headings: wikiDetails.conflictedHeadings.join(" · "),
                })}
              </div>
            )}
            {act.error && (
              <div className="pp-staged-item-error">{tr("错误：{error}", "Error: {error}", { error: act.error })}</div>
            )}
            {act.status === "executed" && act.result && typeof act.result.prUrl === "string" && (
              <div style={{ marginTop: 3 }}>
                <button
                  type="button"
                  className="pp-auto-inline-link"
                  onClick={() => onOpenLink ? onOpenLink(String(act.result!.prUrl)) : window.open(String(act.result!.prUrl), "_blank")}
                >
                  {tr("已创建 PR：{url} ↗", "PR created: {url} ↗", { url: String(act.result.prUrl) })}
                </button>
              </div>
            )}
          </div>
          <div className="pp-staged-item-actions">
            <button
              type="button"
              className="pp-staged-action-btn"
              onClick={() => openDetailModal(act, "view", options.modalScope)}
            >
              {hasWikiPreview ? tr("查看变更", "View Diff") : tr("查看详情", "Details")}
            </button>
            {isEditable && (
              <>
                <button
                  type="button"
                  className="pp-staged-reject-btn"
                  disabled={itemBusy}
                  onClick={() => { void handleRejectSingle(act); }}
                >
                  {isWiki ? tr("驳回", "Reject") : tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-staged-approve-btn"
                  disabled={itemBusy}
                  onClick={() => { void handleApproveSingle(act); }}
                >
                  {busyActionId === act.id
                    ? tr("处理中…", "Running…")
                    : act.status === "failed"
                      ? (isWiki ? tr("重试落地", "Retry") : tr("重试", "Retry"))
                      : isWiki
                        ? tr("同意落地", "Approve")
                        : tr("批准执行", "Approve")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  const navList = detailModal
    ? (detailModal.scope === "active"
      ? activeActions
      : detailModal.scope === "resolved"
        ? resolvedActions
        : actions)
    : [];
  const navIndex = detailAction ? navList.findIndex((a) => a.id === detailAction.id) : -1;

  const modalNode = detailAction && detailModal ? (
    <StagedActionDetailModal
      action={detailAction}
      busy={busyActionId === detailAction.id || batchRunning}
      mode={detailModal.mode}
      draftText={editDrafts[detailAction.id] ?? getOriginalDraftText(detailAction)}
      hasUnsavedDraft={
        editDrafts[detailAction.id] !== undefined
        && editDrafts[detailAction.id] !== getOriginalDraftText(detailAction)
      }
      savingDraft={savingDraftId === detailAction.id}
      liveWikiRevision={detailWikiCacheKey ? liveWikiRevByKey[detailWikiCacheKey] : null}
      modalFeedback={modalFeedback}
      navIndex={navIndex >= 0 ? navIndex : undefined}
      navTotal={navList.length > 1 ? navList.length : undefined}
      onStepNav={navList.length > 1 && navIndex >= 0 ? (delta) => {
        const nextIdx = (navIndex + delta + navList.length) % navList.length;
        const nextItem = navList[nextIdx];
        if (nextItem) {
          openDetailModal(nextItem, "view", detailModal.scope);
        }
      } : undefined}
      onModeChange={(nextMode) => {
        setModalFeedback(null);
        setDetailModal((prev) => (prev ? { ...prev, mode: nextMode } : null));
      }}
      onDraftChange={(value) => {
        setEditDrafts((prev) => ({ ...prev, [detailAction.id]: value }));
      }}
      onSaveDraft={() => { void saveParamsDraft(detailAction); }}
      onApprove={() => { void handleApproveSingle(detailAction, true); }}
      onReject={() => { void handleRejectSingle(detailAction, true); }}
      onOpenLink={onOpenLink}
      onClose={closeDetailModal}
    />
  ) : null;

  const resolvedSummaryText = buildResolvedSummary(
    completedActions.length,
    cancelledActions.length,
    allResolvedAreWiki,
    tr,
  );
  const showBatchFooter = !standaloneAction && (
    activeActions.length > 1
    || (activeActions.length === 1 && hasNonWikiActive)
  );
  const listToRender = standaloneAction ? actions : activeActions;

  return (
    <div
      className={className ? `pp-staged-card ${className}` : "pp-staged-card"}
      data-compact={compact || undefined}
    >
      {signalOrigin && (
        <div className="pp-staged-origin" data-has-actions={visibleActionsCount > 0 || undefined}>
          <div className="pp-staged-origin-lead">
            <span className="pp-staged-origin-badge">{tr("触发来源", "Trigger Source")}</span>
            <span className="pp-staged-origin-title">
              {signalOrigin.flowTitle ? `${signalOrigin.flowTitle} · ` : ""}
              {signalOrigin.title || signalOrigin.entityKey}
            </span>
            {signalOrigin.sourceUrl && (
              <button
                type="button"
                className="pp-auto-inline-link"
                onClick={() => onOpenLink ? onOpenLink(signalOrigin.sourceUrl!) : window.open(signalOrigin.sourceUrl, "_blank")}
              >
                {tr("查看原记录 ↗", "View original ↗")}
              </button>
            )}
          </div>
          {!ignoredOrigin ? (
            <button
              type="button"
              className="pp-staged-muted-btn"
              onClick={() => { void handleIgnoreSignalOrigin(); }}
            >
              {tr("忽略该来源（不再触发）", "Ignore source (don't trigger again)")}
            </button>
          ) : (
            <span className="pp-staged-footer-hint">{tr("已标记忽略", "Ignored")}</span>
          )}
        </div>
      )}

      {visibleActionsCount > 0 && (
        <>
          <div className="pp-staged-head">
            <div className="pp-staged-head-title">
              {tr("待确认收尾动作清单", "Pending Wrap-up Actions")}
              {activeActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone="pending">
                  {tr("{count} 项待拍板", "{count} Needs Decision", { count: activeActions.length })}
                </span>
              )}
              {activeActions.length === 0 && resolvedActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone={completedActions.length > 0 ? "done" : "muted"}>
                  {tr("已全部处理（{summary}）", "All handled ({summary})", { summary: resolvedSummaryText })}
                </span>
              )}
            </div>
            <div className="pp-staged-head-tools">
              {!standaloneAction && resolvedActions.length > 0 && (
                <button
                  type="button"
                  className="pp-staged-muted-btn"
                  onClick={() => setShowResolved((v) => !v)}
                >
                  {activeActions.length > 0
                    ? (showResolved
                      ? tr("收起已处理 ({count})", "Hide handled ({count})", { count: resolvedActions.length })
                      : tr("已处理 {count} 项（{summary}）", "Handled {count} ({summary})", {
                        count: resolvedActions.length,
                        summary: resolvedSummaryText,
                      }))
                    : (showResolved ? tr("收起记录", "Hide history") : tr("查看记录", "View history"))}
                </button>
              )}
              {!standaloneAction && activeActions.length > 0 && (
                <button
                  type="button"
                  className="pp-staged-muted-btn"
                  onClick={() => setCollapsed((v) => !v)}
                >
                  {collapsed ? tr("展开", "Expand") : tr("收起", "Collapse")}
                </button>
              )}
            </div>
          </div>

          {!collapsed && listToRender.length > 0 && (
            <div className="pp-staged-list">
              {listToRender.map((act) =>
                renderActionItem(act, {
                  showCheckbox: !standaloneAction && selectableActive.length > 1,
                  modalScope: standaloneAction ? "all" : "active",
                }),
              )}
            </div>
          )}

          {!standaloneAction && showResolved && resolvedActions.length > 0 && (
            <div className="pp-staged-resolved-list">
              {resolvedActions.map((act) =>
                renderActionItem(act, {
                  showCheckbox: false,
                  modalScope: "resolved",
                  resolvedRow: true,
                }),
              )}
            </div>
          )}

          {!collapsed && showBatchFooter && (
            <div className="pp-staged-footer">
              {hasNonWikiActive ? (
                <label className="pp-staged-close-check">
                  <input
                    type="checkbox"
                    className="pp-staged-checkbox"
                    style={{ marginTop: 0 }}
                    checked={closeAfter}
                    onChange={(e) => setCloseAfterOverride(e.target.checked)}
                  />
                  {tr("全部执行成功后自动完结此任务", "Auto-close this task once all actions succeed")}
                </label>
              ) : (
                <div className="pp-staged-footer-select">
                  <button
                    type="button"
                    className="pp-staged-muted-btn"
                    disabled={isBusy}
                    onClick={() => { void handleToggleSelectAll(); }}
                  >
                    {selectedActive.length < selectableActive.length
                      ? tr("全选 ({count})", "Select all ({count})", { count: selectableActive.length })
                      : tr("取消全选", "Clear selection")}
                  </button>
                  <span className="pp-staged-footer-hint">
                    {tr("可逐项决定，或勾选后批量处理", "Decide one by one, or batch selected items")}
                  </span>
                </div>
              )}

              {activeActions.length > 1 && (
                <div className="pp-staged-footer-actions">
                  <Button
                    variant="glass"
                    size="small"
                    disabled={isBusy || selectedActive.length === 0}
                    onClick={() => { void handleCancelSelected(); }}
                  >
                    {allActiveAreWiki
                      ? tr("驳回已选 ({count})", "Reject Selected ({count})", { count: selectedActive.length })
                      : tr("取消已选 ({count})", "Cancel Selected ({count})", { count: selectedActive.length })}
                  </Button>
                  <Button
                    variant="filled"
                    size="small"
                    disabled={isBusy || selectedActive.length === 0}
                    onClick={() => { void handleExecuteSelected(); }}
                  >
                    {batchRunning
                      ? tr("执行中…", "Running…")
                      : allActiveAreWiki
                        ? tr("同意已选落地 ({count})", "Approve Selected ({count})", { count: selectedActive.length })
                        : tr("批准并执行已选 ({count})", "Approve & Run Selected ({count})", { count: selectedActive.length })}
                  </Button>
                </div>
              )}
            </div>
          )}

          {standaloneAction && activeActions.length > 0 && (
            <div className="pp-staged-footer">
              <span className="pp-staged-footer-hint">
                {tr("由本地确定性执行，不消耗模型额度", "Runs deterministically locally — uses no model quota")}
              </span>
            </div>
          )}
        </>
      )}

      {feedback && (
        <div className="pp-staged-feedback" data-tone={feedback.tone}>
          {feedback.text}
        </div>
      )}

      {modalNode && (typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode)}
    </div>
  );
}
