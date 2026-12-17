import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../packages/ui/index.js";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffSummary,
} from "../../packages/agent/workspace-diff.ts";
import type { ResolvedContextActionContribution } from "../../packages/agent/plugins/types.ts";
import type {
  WorkspaceCiChecksResult,
  WorkspaceCreatePrResult,
  WorkspaceDeliveryProfile,
} from "../../packages/agent/workspace-delivery.ts";
import type { WorkspaceUndoSnapshot } from "../../packages/agent/workspace-undo.ts";
import {
  dispatchComposerTextInsert,
  parseUnifiedDiffWithLines,
  reviewQueueStore,
  type ParsedDiffDisplayLine,
} from "../shared/review-queue";
import "./review-queue.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

const STATUS_META: Record<WorkspaceDiffFile["status"], { label: string; tone: string }> = {
  added: { label: "新增", tone: "add" },
  modified: { label: "修改", tone: "mod" },
  deleted: { label: "删除", tone: "del" },
  renamed: { label: "重命名", tone: "mod" },
};

function shortDirLabel(dir?: string): string {
  if (!dir) return "";
  return dir
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~");
}

function formatUndoAge(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.round(min / 60)} 小时前`;
}

export function WorkspaceDiffPanel({
  taskId,
  refreshSeq = 0,
  compact = false,
  collapsible = false,
  defaultCollapsed = false,
  className,
  onApplied,
  pluginActions,
  onTriggerPluginAction,
}: {
  taskId: string;
  refreshSeq?: number;
  compact?: boolean;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  className?: string;
  onApplied?: () => void;
  pluginActions?: readonly ResolvedContextActionContribution[];
  onTriggerPluginAction?: (action: ResolvedContextActionContribution, info: { workspacePath?: string; hasConflicts: boolean }) => void;
}) {
  const [summary, setSummary] = useState<WorkspaceDiffSummary | null>(null);
  const [deliveryProfile, setDeliveryProfile] = useState<WorkspaceDeliveryProfile | null>(null);
  const [undoSnapshots, setUndoSnapshots] = useState<WorkspaceUndoSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [confirmMode, setConfirmMode] = useState<"apply" | "branch" | "discard" | "pr" | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [branchName, setBranchName] = useState(() => `feat/keyline-${taskId.slice(0, 8)}`);
  const [committedBranch, setCommittedBranch] = useState<string | null>(null);
  const [prTitle, setPrTitle] = useState("");
  const [prResult, setPrResult] = useState<WorkspaceCreatePrResult | null>(null);
  const [ciResult, setCiResult] = useState<WorkspaceCiChecksResult | null>(null);
  const [ciBusy, setCiBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Inline diff line annotation state ("指哪改哪")
  const [annotatingTarget, setAnnotatingTarget] = useState<{
    filePath: string;
    line: ParsedDiffDisplayLine;
  } | null>(null);
  const [annotatingComment, setAnnotatingComment] = useState("");

  const queuedReviews = useSyncExternalStore(
    reviewQueueStore.subscribe,
    reviewQueueStore.getSnapshot,
    reviewQueueStore.getSnapshot,
  );

  const loadDiff = useCallback(async () => {
    if (!taskId) return;
    setLoading(true);
    setError(null);
    try {
      const [res, profile, undoRes] = await Promise.all([
        workspaceRpc<WorkspaceDiffSummary>("matter_workspace_diff", { taskId }),
        workspaceRpc<WorkspaceDeliveryProfile>("matter_workspace_delivery_profile", { taskId }).catch(() => null),
        workspaceRpc<{ snapshots?: WorkspaceUndoSnapshot[] }>("matter_workspace_undo_list", { taskId }).catch(() => null),
      ]);
      setSummary(res);
      setDeliveryProfile(profile);
      setUndoSnapshots(Array.isArray(undoRes?.snapshots) ? undoRes.snapshots : []);
      const nextSelected = new Set(res.files.map((f) => f.path));
      setSelectedPaths(nextSelected);
    } catch {
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setCollapsed(defaultCollapsed);
    setExpandedPaths(new Set());
    setAnnotatingTarget(null);
    setAnnotatingComment("");
    setPrResult(null);
    setCiResult(null);
    setCommittedBranch(null);
  }, [taskId, defaultCollapsed]);

  useEffect(() => {
    setConfirmMode(null);
    setNotice(null);
    void loadDiff();
  }, [loadDiff, refreshSeq]);

  const isReviewable = Boolean(summary && summary.isGitWorktree && summary.canApply && summary.files.length > 0);
  const latestUndo = undoSnapshots[0] ?? null;
  const activePrBranch = committedBranch ?? deliveryProfile?.git?.currentBranch ?? null;
  const hasDeliveryFollowup = Boolean(prResult || ciResult || committedBranch);

  if (loading && !summary) return null;
  if (!summary && !latestUndo && !notice && !hasDeliveryFollowup) return null;
  if (!isReviewable && !notice && !latestUndo && !hasDeliveryFollowup) return null;

  const isCodeRepo = deliveryProfile?.profileKind === "code_repo" || Boolean(summary?.isGitWorktree);
  const panelTitle = deliveryProfile?.panelTitle || (isCodeRepo ? "草稿改动与交付" : "草稿变动与交付");
  const applyButtonLabel = deliveryProfile?.applyButtonLabel || (isCodeRepo ? "应用到原目录" : "应用到原文件夹");
  const canOpenTerminal = Boolean(deliveryProfile?.capabilities.canOpenTerminal);
  const canCreatePr = Boolean(deliveryProfile?.capabilities.canCreatePr);
  const canCheckCi = Boolean(deliveryProfile?.capabilities.canCheckCi);

  const isCollapsedBar = collapsible && collapsed && isReviewable && !notice && !error && !confirmMode && !hasDeliveryFollowup;

  const openPanel = (nextConfirmMode?: "apply" | "branch" | "discard" | "pr") => {
    setCollapsed(false);
    if (nextConfirmMode) {
      setConflicts([]);
      setConfirmMode(nextConfirmMode);
    } else if (summary && summary.files.length === 1 && expandedPaths.size === 0) {
      setExpandedPaths(new Set([summary.files[0]!.path]));
    }
  };

  const toggleSelect = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleExpand = (path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleApply = async (opts?: { force?: boolean; branchName?: string }) => {
    if (!summary?.canApply || selectedPaths.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    setConflicts([]);
    try {
      const allSelected = selectedPaths.size === summary.files.length;
      const res = await workspaceRpc<{
        appliedFiles: string[];
        targetDir: string;
        conflicts?: string[];
        branchName?: string;
        commitHash?: string;
        undoSnapshotId?: string;
      }>(
        "matter_workspace_apply",
        {
          taskId,
          ...(allSelected ? {} : { paths: [...selectedPaths] }),
          cleanupWorktree: allSelected && !opts?.branchName,
          ...(opts?.force ? { force: true } : {}),
          ...(opts?.branchName ? { branchName: opts.branchName } : {}),
        },
      );
      if (res.conflicts && res.conflicts.length > 0) {
        setConflicts(res.conflicts);
        setConfirmMode("apply");
        setError(`检测到目标目录中 ${res.conflicts.length} 个文件已有本地未提交修改或较新提交，已阻止直接覆盖。可改用「提交到新分支」或确认强制覆盖。`);
        return;
      }
      setConfirmMode(null);
      if (res.branchName) {
        setCommittedBranch(res.branchName);
        setPrTitle((prev) => prev || `feat: ${res.branchName}`);
        setNotice(`已提交 ${res.appliedFiles.length} 个文件到新分支 ${res.branchName}${res.commitHash ? ` (${res.commitHash})` : ""}，原工作区零污染`);
      } else {
        setNotice(`已将 ${res.appliedFiles.length} 个文件改动应用到 ${shortDirLabel(res.targetDir)}（已自动留存撤销快照）`);
      }
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "应用改动失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleUndoLatest = async (snapshot: WorkspaceUndoSnapshot) => {
    if (undoBusy || busy) return;
    setUndoBusy(true);
    setError(null);
    try {
      const res = await workspaceRpc<{
        restoredFiles: string[];
        removedFiles: string[];
        targetDir: string;
      }>("matter_workspace_undo_restore", {
        taskId,
        snapshotId: snapshot.id,
      });
      const parts: string[] = [];
      if (res.restoredFiles.length > 0) parts.push(`恢复 ${res.restoredFiles.length} 个原文件`);
      if (res.removedFiles.length > 0) parts.push(`移除 ${res.removedFiles.length} 个新增文件`);
      setNotice(`已撤销上次文件改动：${parts.join("，") || "目标目录已还原"}。`);
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "撤销文件改动失败。");
    } finally {
      setUndoBusy(false);
    }
  };

  const handleCreatePr = async () => {
    const branch = activePrBranch?.trim();
    if (!branch || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await workspaceRpc<WorkspaceCreatePrResult>("matter_workspace_create_pr", {
        taskId,
        branchName: branch,
        title: prTitle.trim() || `feat: ${branch}`,
      });
      setPrResult(res);
      setConfirmMode(null);
      setNotice(res.alreadyExisted ? `该分支已有关联 PR：${res.prUrl}` : `已推送分支并创建 PR：${res.prUrl}`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "创建 PR 失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleInspectCi = async () => {
    const ref = prResult?.prUrl || deliveryProfile?.git?.prUrl || activePrBranch;
    if (!ref || ciBusy) return;
    setCiBusy(true);
    setError(null);
    try {
      const res = await workspaceRpc<WorkspaceCiChecksResult>("matter_workspace_ci_checks", {
        taskId,
        branchOrPr: ref,
      });
      setCiResult(res);
      if (!res.ok && res.message) {
        setError(res.message);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "检查 CI 状态失败。");
    } finally {
      setCiBusy(false);
    }
  };

  const handleSendCiFailureToPartner = () => {
    if (!ciResult || ciResult.failedCount === 0) return;
    const failedNames = ciResult.checks.filter((c) => c.state === "fail").map((c) => c.name);
    const lines = [
      `CI 检查出现 ${ciResult.failedCount} 项失败（${failedNames.join("、")}）${ciResult.prUrl ? `，PR：${ciResult.prUrl}` : ""}，请定位原因并修复：`,
    ];
    if (ciResult.failureLogExcerpt) {
      lines.push("", "```text", ciResult.failureLogExcerpt, "```");
    }
    dispatchComposerTextInsert(lines.join("\n"));
    setNotice("已将 CI 失败日志填入对话框，发送即可让伙伴排查修复。");
  };

  const handleDiscard = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await workspaceRpc("matter_workspace_discard", { taskId });
      setConfirmMode(null);
      setNotice("已放弃隔离工作区中的所有未应用改动。");
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "放弃改动失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenFolder = () => {
    const dir = summary?.workspacePath || deliveryProfile?.workspacePath || deliveryProfile?.targetDir;
    if (!dir) return;
    void invoke("agent_open_org_dir", { path: dir }).catch(() => {
      void invoke("quick_open_local_path", { path: dir, reveal: false }).catch(() => {});
    });
  };

  const handleOpenTerminal = () => {
    const dir = summary?.workspacePath || deliveryProfile?.workspacePath || deliveryProfile?.targetDir;
    if (!dir) return;
    void invoke("agent_open_terminal_dir", { path: dir }).catch((failure) => {
      setError(typeof failure === "string" ? failure : "无法打开系统终端。");
    });
  };

  const commitInlineDiffComment = () => {
    if (!annotatingTarget || !annotatingComment.trim()) return;
    const { filePath, line } = annotatingTarget;
    const side = line.kind === "del" ? "old" : line.kind === "add" ? "new" : "context";
    const lineNo = line.newLine ?? line.oldLine;
    reviewQueueStore.add({
      locator: {
        kind: "code_diff",
        filePath,
        startLine: lineNo,
        side,
        codeSnippet: line.text.trim() || line.raw.trim(),
      },
      comment: annotatingComment.trim(),
    });
    setAnnotatingTarget(null);
    setAnnotatingComment("");
  };

  const renderInteractiveDiff = (file: WorkspaceDiffFile) => {
    const parsedLines = parseUnifiedDiffWithLines(file.diff || "（无文本差异预览）");
    return (
      <div className="pp-diff-code">
        {parsedLines.map((line) => {
          const lineNo = line.newLine ?? line.oldLine;
          const isAnnotating = Boolean(
            annotatingTarget
            && annotatingTarget.filePath === file.path
            && annotatingTarget.line.index === line.index,
          );
          const matchingNotes = queuedReviews.filter(
            (item) =>
              item.locator.kind === "code_diff"
              && item.locator.filePath === file.path
              && item.locator.startLine === lineNo
              && line.annotatable,
          );
          return (
            <div key={line.index}>
              <div
                className="pp-diff-line pp-diff-line-row"
                data-kind={line.kind}
                data-annotatable={line.annotatable || undefined}
                data-annotating={isAnnotating || undefined}
                data-has-note={matchingNotes.length > 0 || undefined}
              >
                <span className="pp-diff-ln">{line.oldLine ?? ""}</span>
                <span className="pp-diff-ln">{line.newLine ?? ""}</span>
                {line.annotatable ? (
                  <button
                    type="button"
                    className="pp-diff-add-note-btn"
                    title="在此行添加修订批注（指哪改哪）"
                    aria-label={`在 ${file.path}${lineNo ? ` 第 ${lineNo} 行` : ""} 添加批注`}
                    onClick={() => {
                      setAnnotatingTarget({ filePath: file.path, line });
                      setAnnotatingComment("");
                    }}
                  >
                    +
                  </button>
                ) : (
                  <span />
                )}
                <span>{line.raw || " "}</span>
              </div>

              {matchingNotes.map((note) => (
                <div key={note.id} className="pp-diff-inline-note">
                  <span className="kl-review-kind-pill" data-kind="code_diff">待修订</span>
                  <span className="pp-diff-inline-note-text">{note.comment}</span>
                  <button
                    type="button"
                    className="kl-review-item-remove"
                    aria-label="移除该行批注"
                    onClick={() => reviewQueueStore.remove(note.id)}
                  >
                    ×
                  </button>
                </div>
              ))}

              {isAnnotating && (
                <div className="pp-diff-inline-composer">
                  <input
                    type="text"
                    className="kl-review-inline-input"
                    autoFocus
                    placeholder={`对 ${file.path}${lineNo ? `:${lineNo}` : ""} 写修订意见（回车加入修订篮）…`}
                    value={annotatingComment}
                    onChange={(e) => setAnnotatingComment(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        commitInlineDiffComment();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setAnnotatingTarget(null);
                        setAnnotatingComment("");
                      }
                    }}
                  />
                  <Button
                    variant="text"
                    size="small"
                    onClick={() => {
                      setAnnotatingTarget(null);
                      setAnnotatingComment("");
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    variant="filled"
                    size="small"
                    disabled={!annotatingComment.trim()}
                    onClick={commitInlineDiffComment}
                  >
                    加入修订篮
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <section
      className={className ? `pp-diff-panel ${className}` : "pp-diff-panel"}
      data-compact={compact || undefined}
      data-collapsed={isCollapsedBar || undefined}
      aria-label="草稿变动与交付审阅"
    >
      {isCollapsedBar && summary ? (
        <div className="pp-diff-collapsed-bar">
          <button
            type="button"
            className="pp-diff-collapsed-lead"
            aria-expanded={false}
            onClick={() => openPanel()}
          >
            <span className="pp-diff-chev" aria-hidden="true">›</span>
            <span className="pp-diff-title">{panelTitle}</span>
            <span className="pp-diff-stats">
              <span>{summary.files.length} 个文件</span>
              {summary.totalAdditions > 0 && <span className="pp-diff-stat-add">+{summary.totalAdditions}</span>}
              {summary.totalDeletions > 0 && <span className="pp-diff-stat-del">-{summary.totalDeletions}</span>}
            </span>
          </button>
          <div className="pp-diff-collapsed-actions">
            <button
              type="button"
              className="pp-text-link"
              onClick={() => openPanel()}
            >
              查看与批注 ▾
            </button>
            {summary.canApply && (
              <Button
                variant="glass"
                size="small"
                disabled={busy}
                onClick={() => openPanel("apply")}
              >
                {applyButtonLabel}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="pp-diff-header">
            <div className="pp-diff-header-lead">
              <span className="pp-diff-title">{panelTitle}</span>
              {summary && summary.files.length > 0 && (
                <span className="pp-diff-stats">
                  <span>{summary.files.length} 个文件</span>
                  {summary.totalAdditions > 0 && <span className="pp-diff-stat-add">+{summary.totalAdditions}</span>}
                  {summary.totalDeletions > 0 && <span className="pp-diff-stat-del">-{summary.totalDeletions}</span>}
                </span>
              )}
            </div>
            <div className="pp-diff-header-actions">
              {(summary?.workspacePath || deliveryProfile?.workspacePath) && (
                <button type="button" className="pp-text-link" onClick={handleOpenFolder}>
                  {revealInFileManagerLabel()}
                </button>
              )}
              {pluginActions && pluginActions.length > 0 && onTriggerPluginAction && pluginActions.map((act) => (
                <button
                  key={`${act.pluginSlug}:${act.actionId}`}
                  type="button"
                  className="kl-plugin-ctx-btn"
                  data-tone={act.tone}
                  onClick={() => onTriggerPluginAction(act, {
                    workspacePath: summary?.workspacePath || deliveryProfile?.workspacePath,
                    hasConflicts: conflicts.length > 0,
                  })}
                >
                  {act.label}
                </button>
              ))}
              {canOpenTerminal && (
                <button
                  type="button"
                  className="pp-text-link"
                  title="在系统终端中接管此工作目录"
                  onClick={handleOpenTerminal}
                >
                  终端接管
                </button>
              )}
              {isReviewable && (
                <button type="button" className="pp-text-link" disabled={loading} onClick={() => { void loadDiff(); }}>
                  {loading ? "刷新中…" : "刷新"}
                </button>
              )}
              {collapsible && isReviewable && (
                <button
                  type="button"
                  className="pp-text-link"
                  aria-expanded={true}
                  onClick={() => {
                    setConfirmMode(null);
                    setCollapsed(true);
                  }}
                >
                  收起 ▴
                </button>
              )}
              {!isReviewable && notice && (
                <button type="button" className="pp-text-link" onClick={() => setNotice(null)}>
                  关闭
                </button>
              )}
            </div>
          </div>

          {notice && <div className="pp-diff-notice">{notice}</div>}
          {error && <div className="pp-diff-error" role="alert">{error}</div>}

          {latestUndo && (
            <div className="pp-diff-undo-bar">
              <span>
                最近应用：{latestUndo.label}（{formatUndoAge(latestUndo.createdAt)}）
              </span>
              <Button
                variant="capsule"
                size="small"
                disabled={undoBusy || busy}
                onClick={() => { void handleUndoLatest(latestUndo); }}
              >
                {undoBusy ? "撤销中…" : "撤销本次文件改动"}
              </Button>
            </div>
          )}

          {isCodeRepo && (activePrBranch || prResult || deliveryProfile?.git?.prUrl) && (canCreatePr || canCheckCi) && (
            <div className="pp-diff-ci-strip">
              <div className="pp-diff-ci-head">
                <span>
                  {prResult?.prUrl || deliveryProfile?.git?.prUrl ? (
                    <>
                      已关联 PR：
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          const url = prResult?.prUrl || deliveryProfile?.git?.prUrl;
                          if (url) void invoke("agent_runtime_open_url", { url }).catch(() => {});
                        }}
                      >
                        {prResult?.prNumber ? `#${prResult.prNumber}` : (deliveryProfile?.git?.prNumber ? `#${deliveryProfile.git.prNumber}` : "在 GitHub 打开")}
                      </button>
                    </>
                  ) : (
                    <>当前分支：<code>{activePrBranch}</code></>
                  )}
                </span>
                <div className="pp-diff-confirm-btns">
                  {canCreatePr && !prResult?.prUrl && !deliveryProfile?.git?.prUrl && committedBranch && (
                    <Button
                      variant="glass"
                      size="small"
                      disabled={busy}
                      onClick={() => setConfirmMode("pr")}
                    >
                      一键创建 PR
                    </Button>
                  )}
                  {canCheckCi && (prResult?.prUrl || deliveryProfile?.git?.prUrl || committedBranch) && (
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={ciBusy}
                      onClick={() => { void handleInspectCi(); }}
                    >
                      {ciBusy ? "检查 CI…" : "查看 CI 检查"}
                    </Button>
                  )}
                  {ciResult && ciResult.failedCount > 0 && (
                    <Button
                      variant="filled"
                      size="small"
                      onClick={handleSendCiFailureToPartner}
                    >
                      把 CI 失败日志发给伙伴修复
                    </Button>
                  )}
                </div>
              </div>

              {confirmMode === "pr" && (
                <div className="pp-diff-confirm-bar">
                  <span className="pp-diff-confirm-copy" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span>PR 标题：</span>
                    <input
                      type="text"
                      className="pp-set-input"
                      style={{ width: 240, padding: "3px 8px", fontSize: 12 }}
                      value={prTitle}
                      onChange={(e) => setPrTitle(e.target.value)}
                      placeholder={`feat: ${activePrBranch ?? "changes"}`}
                    />
                  </span>
                  <div className="pp-diff-confirm-btns">
                    <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmMode(null)}>
                      取消
                    </Button>
                    <Button variant="filled" size="small" disabled={busy} onClick={() => { void handleCreatePr(); }}>
                      {busy ? "推送并创建中…" : "推送分支并创建 PR"}
                    </Button>
                  </div>
                </div>
              )}

              {ciResult && ciResult.checks.length > 0 && (
                <div className="pp-diff-ci-list">
                  {ciResult.checks.map((c, idx) => (
                    <span key={`${c.name}-${idx}`} className="pp-diff-ci-chip" data-state={c.state}>
                      <span>{c.state === "pass" ? "✓" : c.state === "fail" ? "✕" : "…"}</span>
                      <span>{c.name}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {isReviewable && summary && (
            <>
              <div className="pp-diff-file-list">
                {summary.files.map((file) => {
                  const isExpanded = expandedPaths.has(file.path);
                  const isChecked = selectedPaths.has(file.path);
                  const meta = STATUS_META[file.status];
                  const fileNoteCount = queuedReviews.filter(
                    (item) => item.locator.kind === "code_diff" && item.locator.filePath === file.path,
                  ).length;
                  return (
                    <div key={file.path} className="pp-diff-file-item" data-expanded={isExpanded || undefined}>
                      <div className="pp-diff-file-row">
                        {summary.canApply && (
                          <input
                            type="checkbox"
                            className="pp-diff-checkbox"
                            checked={isChecked}
                            aria-label={`选择 ${file.path}`}
                            onChange={() => toggleSelect(file.path)}
                          />
                        )}
                        <button
                          type="button"
                          className="pp-diff-file-trigger"
                          aria-expanded={isExpanded}
                          onClick={() => toggleExpand(file.path)}
                        >
                          <span className="pp-diff-chev" data-open={isExpanded || undefined} aria-hidden="true">›</span>
                          <span className="pp-diff-status-tag" data-tone={meta.tone}>{meta.label}</span>
                          <span className="pp-diff-file-path" title={file.path}>{file.path}</span>
                          {fileNoteCount > 0 && (
                            <span className="kl-review-dock-count" title={`此文件有 ${fileNoteCount} 条待修订批注`}>
                              {fileNoteCount}
                            </span>
                          )}
                          <span className="pp-diff-file-nums">
                            {file.binary ? (
                              <span className="pp-diff-bin">二进制</span>
                            ) : (
                              <>
                                {file.additions > 0 && <span className="pp-diff-stat-add">+{file.additions}</span>}
                                {file.deletions > 0 && <span className="pp-diff-stat-del">-{file.deletions}</span>}
                              </>
                            )}
                          </span>
                        </button>
                      </div>
                      {isExpanded && (
                        <div className="pp-diff-code-wrap">
                          {renderInteractiveDiff(file)}
                          {file.truncated && (
                            <div className="pp-diff-truncated">内容较长已截断预览，可点击右上角「{revealInFileManagerLabel()}」查看完整文件。</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="pp-diff-footer">
                {confirmMode === "apply" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy">
                      {conflicts.length > 0 ? (
                        <>冲突文件：<code>{conflicts.slice(0, 4).join("、")}{conflicts.length > 4 ? ` 等 ${conflicts.length} 个` : ""}</code></>
                      ) : (
                        <>确认将 <strong>{selectedPaths.size}</strong> 个文件应用到 <code>{shortDirLabel(summary.targetDir)}</code>？（应用前会自动留存撤销快照）</>
                      )}
                    </span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => { setConflicts([]); setConfirmMode(null); }}>
                        取消
                      </Button>
                      {isCodeRepo && conflicts.length > 0 && (
                        <Button variant="glass" size="small" disabled={busy} onClick={() => setConfirmMode("branch")}>
                          改为提交到新分支
                        </Button>
                      )}
                      <Button
                        variant="filled"
                        size="small"
                        data-destructive={conflicts.length > 0 ? "" : undefined}
                        disabled={busy}
                        onClick={() => { void handleApply({ force: conflicts.length > 0 }); }}
                      >
                        {busy ? "应用中…" : conflicts.length > 0 ? "强制覆盖" : "确认应用"}
                      </Button>
                    </div>
                  </div>
                ) : confirmMode === "branch" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <span>新分支名：</span>
                      <input
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        style={{ width: 210, padding: "3px 8px", fontSize: 12 }}
                        value={branchName}
                        onChange={(e) => setBranchName(e.target.value)}
                        placeholder="feat/keyline-changes"
                      />
                    </span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmMode(null)}>
                        取消
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={busy || !branchName.trim()}
                        onClick={() => { void handleApply({ branchName: branchName.trim() }); }}
                      >
                        {busy ? "提交中…" : "创建分支并提交"}
                      </Button>
                    </div>
                  </div>
                ) : confirmMode === "discard" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy">确认放弃该草稿区中的所有未应用变动？此操作不可撤销。</span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmMode(null)}>
                        取消
                      </Button>
                      <Button variant="glass" size="small" data-destructive="" disabled={busy} onClick={() => { void handleDiscard(); }}>
                        {busy ? "清理中…" : "确认放弃"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="pp-diff-actions-row">
                    {summary.targetDir && (
                      <span className="pp-diff-target-hint" title={summary.targetDir}>
                        目标：{shortDirLabel(summary.targetDir)} · 点击任意代码行右侧 + 可添加定点批注
                      </span>
                    )}
                    <div className="pp-diff-action-btns">
                      {summary.canDiscard && (
                        <Button variant="text" size="small" data-destructive="" onClick={() => setConfirmMode("discard")}>
                          放弃改动
                        </Button>
                      )}
                      {summary.canApply && isCodeRepo && (
                        <Button
                          variant="glass"
                          size="small"
                          disabled={selectedPaths.size === 0}
                          onClick={() => {
                            setConflicts([]);
                            setConfirmMode("branch");
                          }}
                        >
                          提交到新分支
                        </Button>
                      )}
                      {summary.canApply && (
                        <Button
                          variant="filled"
                          size="small"
                          disabled={selectedPaths.size === 0}
                          onClick={() => {
                            setConflicts([]);
                            setConfirmMode("apply");
                          }}
                        >
                          {applyButtonLabel}{selectedPaths.size < summary.files.length ? ` (${selectedPaths.size})` : ""}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
