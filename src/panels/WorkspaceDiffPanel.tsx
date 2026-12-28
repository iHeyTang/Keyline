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
import { useI18n, tr as globalTr } from "../shared/i18n";
import "./review-queue.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function getStatusMeta(status: WorkspaceDiffFile["status"]): { label: string; tone: string } {
  switch (status) {
    case "added":
      return { label: globalTr("新增", "Added"), tone: "add" };
    case "modified":
      return { label: globalTr("修改", "Modified"), tone: "mod" };
    case "deleted":
      return { label: globalTr("删除", "Deleted"), tone: "del" };
    case "renamed":
      return { label: globalTr("重命名", "Renamed"), tone: "mod" };
  }
}

function shortDirLabel(dir?: string): string {
  if (!dir) return "";
  return dir
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
}

function formatUndoAge(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return globalTr("刚刚", "Just now");
  const min = Math.round(sec / 60);
  if (min < 60) return globalTr("{min} 分钟前", "{min}m ago", { min });
  return globalTr("{hours} 小时前", "{hours}h ago", { hours: Math.round(min / 60) });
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
  const { tr, isEn } = useI18n();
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
  const panelTitle = deliveryProfile?.panelTitle || (isCodeRepo ? tr("草稿改动与交付", "Draft Changes & Delivery") : tr("草稿变动与交付", "Draft Changes & Delivery"));
  const applyButtonLabel = deliveryProfile?.applyButtonLabel || (isCodeRepo ? tr("应用到原目录", "Apply to Source Directory") : tr("应用到原文件夹", "Apply to Source Folder"));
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
        setError(tr(
          "检测到目标目录中 {count} 个文件已有本地未提交修改或较新提交，已阻止直接覆盖。可改用「提交到新分支」或确认强制覆盖。",
          "Detected local uncommitted changes or newer commits in {count} file(s) in the target directory. Direct overwrite was blocked. Commit to a new branch instead or confirm force overwrite.",
          { count: res.conflicts.length },
        ));
        return;
      }
      setConfirmMode(null);
      if (res.branchName) {
        setCommittedBranch(res.branchName);
        setPrTitle((prev) => prev || `feat: ${res.branchName}`);
        setNotice(tr(
          "已提交 {count} 个文件到新分支 {branch}{hash}，原工作区零污染",
          "Committed {count} file(s) to new branch {branch}{hash}, keeping the original workspace clean",
          {
            count: res.appliedFiles.length,
            branch: res.branchName,
            hash: res.commitHash ? ` (${res.commitHash})` : "",
          },
        ));
      } else {
        setNotice(tr(
          "已将 {count} 个文件改动应用到 {dir}（已自动留存撤销快照）",
          "Applied changes from {count} file(s) to {dir} (undo snapshot saved automatically)",
          {
            count: res.appliedFiles.length,
            dir: shortDirLabel(res.targetDir),
          },
        ));
      }
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("应用改动失败。", "Failed to apply changes."));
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
      if (res.restoredFiles.length > 0) {
        parts.push(tr("恢复 {count} 个原文件", "restored {count} original file(s)", { count: res.restoredFiles.length }));
      }
      if (res.removedFiles.length > 0) {
        parts.push(tr("移除 {count} 个新增文件", "removed {count} added file(s)", { count: res.removedFiles.length }));
      }
      setNotice(tr(
        "已撤销上次文件改动：{summary}。",
        "Undid last file changes: {summary}.",
        { summary: parts.join(tr("，", ", ")) || tr("目标目录已还原", "target directory restored") },
      ));
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("撤销文件改动失败。", "Failed to undo file changes."));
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
      setNotice(res.alreadyExisted
        ? tr("该分支已有关联 PR：{url}", "This branch already has an associated PR: {url}", { url: res.prUrl })
        : tr("已推送分支并创建 PR：{url}", "Pushed branch and created PR: {url}", { url: res.prUrl }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("创建 PR 失败。", "Failed to create PR."));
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
      setError(typeof failure === "string" ? failure : tr("检查 CI 状态失败。", "Failed to check CI status."));
    } finally {
      setCiBusy(false);
    }
  };

  const handleSendCiFailureToPartner = () => {
    if (!ciResult || ciResult.failedCount === 0) return;
    const failedNames = ciResult.checks.filter((c) => c.state === "fail").map((c) => c.name);
    const lines = [
      tr(
        "CI 检查出现 {count} 项失败（{names}）{pr}，请定位原因并修复：",
        "{count} CI check(s) failed ({names}){pr}. Please investigate and fix:",
        {
          count: ciResult.failedCount,
          names: failedNames.join(tr("、", ", ")),
          pr: ciResult.prUrl ? tr("，PR：{url}", ", PR: {url}", { url: ciResult.prUrl }) : "",
        },
      ),
    ];
    if (ciResult.failureLogExcerpt) {
      lines.push("", "```text", ciResult.failureLogExcerpt, "```");
    }
    dispatchComposerTextInsert(lines.join("\n"));
    setNotice(tr(
      "已将 CI 失败日志填入对话框，发送即可让伙伴排查修复。",
      "Inserted the CI failure log into the composer. Send it so your Partner can investigate and fix it.",
    ));
  };

  const handleDiscard = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await workspaceRpc("matter_workspace_discard", { taskId });
      setConfirmMode(null);
      setNotice(tr("已放弃隔离工作区中的所有未应用改动。", "Discarded all unapplied changes in the isolated workspace."));
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("放弃改动失败。", "Failed to discard changes."));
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
      setError(typeof failure === "string" ? failure : tr("无法打开系统终端。", "Unable to open system terminal."));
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
    const parsedLines = parseUnifiedDiffWithLines(file.diff || tr("（无文本差异预览）", "(No text diff preview)"));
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
                    title={tr("在此行添加修订批注（指哪改哪）", "Add revision note on this line")}
                    aria-label={lineNo
                      ? tr("在 {path} 第 {line} 行 添加批注", "Add note on {path} line {line}", { path: file.path, line: lineNo })
                      : tr("在 {path} 添加批注", "Add note on {path}", { path: file.path })}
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
                  <span className="kl-review-kind-pill" data-kind="code_diff">{tr("待修订", "Revision")}</span>
                  <span className="pp-diff-inline-note-text">{note.comment}</span>
                  <button
                    type="button"
                    className="kl-review-item-remove"
                    aria-label={tr("移除该行批注", "Remove line note")}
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
                    placeholder={tr(
                      "对 {target} 写修订意见（回车加入修订篮）…",
                      "Write a revision note for {target} (Enter to add to review queue)…",
                      { target: `${file.path}${lineNo ? `:${lineNo}` : ""}` },
                    )}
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
                    {tr("取消", "Cancel")}
                  </Button>
                  <Button
                    variant="filled"
                    size="small"
                    disabled={!annotatingComment.trim()}
                    onClick={commitInlineDiffComment}
                  >
                    {tr("加入修订篮", "Add to Queue")}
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
      aria-label={tr("草稿变动与交付审阅", "Draft Changes & Delivery Review")}
    >
      {isCollapsedBar && summary ? (
        <div className="pp-diff-collapsed-bar">
          <button
            type="button"
            className="pp-diff-collapsed-lead"
            aria-expanded={false}
            onClick={() => openPanel()}
          >
            <span className="keyline-disclosure-chevron pp-diff-chev" aria-hidden="true" />
            <span className="pp-diff-title">{panelTitle}</span>
            <span className="pp-diff-stats">
              <span>{tr("{count} 个文件", summary.files.length === 1 ? "{count} file" : "{count} files", { count: summary.files.length })}</span>
              {summary.totalAdditions > 0 && <span className="pp-diff-stat-add">+{summary.totalAdditions}</span>}
              {summary.totalDeletions > 0 && <span className="pp-diff-stat-del">-{summary.totalDeletions}</span>}
            </span>
          </button>
          <div className="pp-diff-collapsed-actions">
            <button
              type="button"
              className="pp-text-link"
              aria-expanded={false}
              onClick={() => openPanel()}
            >
              {tr("查看与批注", "Review & Annotate")}
              <span className="keyline-disclosure-chevron" data-direction="down" aria-hidden="true" />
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
              {summary?.groupSummary && (
                <span className="pp-diff-status-tag" data-tone="mod">
                  {summary.groupSummary}
                </span>
              )}
              {summary && summary.files.length > 0 && (
                <span className="pp-diff-stats">
                  <span>{tr("{count} 个文件", summary.files.length === 1 ? "{count} file" : "{count} files", { count: summary.files.length })}</span>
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
                  title={tr("在系统终端中接管此工作目录", "Open this working directory in system terminal")}
                  onClick={handleOpenTerminal}
                >
                  {tr("终端接管", "Open Terminal")}
                </button>
              )}
              {isReviewable && (
                <button type="button" className="pp-text-link" disabled={loading} onClick={() => { void loadDiff(); }}>
                  {loading ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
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
                  {tr("收起", "Collapse")}
                  <span className="keyline-disclosure-chevron" data-direction="down" aria-hidden="true" />
                </button>
              )}
              {!isReviewable && notice && (
                <button type="button" className="pp-text-link" onClick={() => setNotice(null)}>
                  {tr("关闭", "Close")}
                </button>
              )}
            </div>
          </div>

          {notice && <div className="pp-diff-notice">{notice}</div>}
          {error && <div className="pp-diff-error" role="alert">{error}</div>}

          {latestUndo && (
            <div className="pp-diff-undo-bar">
              <span>
                {tr("最近应用：{label}（{age}）", "Last applied: {label} ({age})", {
                  label: latestUndo.label,
                  age: formatUndoAge(latestUndo.createdAt),
                })}
              </span>
              <Button
                variant="capsule"
                size="small"
                disabled={undoBusy || busy}
                onClick={() => { void handleUndoLatest(latestUndo); }}
              >
                {undoBusy ? tr("撤销中…", "Undoing…") : tr("撤销本次文件改动", "Undo File Changes")}
              </Button>
            </div>
          )}

          {isCodeRepo && (activePrBranch || prResult || deliveryProfile?.git?.prUrl) && (canCreatePr || canCheckCi) && (
            <div className="pp-diff-ci-strip">
              <div className="pp-diff-ci-head">
                <span>
                  {prResult?.prUrl || deliveryProfile?.git?.prUrl ? (
                    <>
                      {tr("已关联 PR：", "Linked PR: ")}
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          const url = prResult?.prUrl || deliveryProfile?.git?.prUrl;
                          if (url) void invoke("agent_runtime_open_url", { url }).catch(() => {});
                        }}
                      >
                        {prResult?.prNumber ? `#${prResult.prNumber}` : (deliveryProfile?.git?.prNumber ? `#${deliveryProfile.git.prNumber}` : tr("在 GitHub 打开", "Open on GitHub"))}
                      </button>
                    </>
                  ) : (
                    <>{tr("当前分支：", "Current branch: ")}<code>{activePrBranch}</code></>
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
                      {tr("一键创建 PR", "Create PR")}
                    </Button>
                  )}
                  {canCheckCi && (prResult?.prUrl || deliveryProfile?.git?.prUrl || committedBranch) && (
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={ciBusy}
                      onClick={() => { void handleInspectCi(); }}
                    >
                      {ciBusy ? tr("检查 CI…", "Checking CI…") : tr("查看 CI 检查", "View CI Checks")}
                    </Button>
                  )}
                  {ciResult && ciResult.failedCount > 0 && (
                    <Button
                      variant="filled"
                      size="small"
                      onClick={handleSendCiFailureToPartner}
                    >
                      {tr("把 CI 失败日志发给伙伴修复", "Send CI Failure Log to Partner")}
                    </Button>
                  )}
                </div>
              </div>

              {confirmMode === "pr" && (
                <div className="pp-diff-confirm-bar">
                  <span className="pp-diff-confirm-copy" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span>{tr("PR 标题：", "PR title:")}</span>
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
                      {tr("取消", "Cancel")}
                    </Button>
                    <Button variant="filled" size="small" disabled={busy} onClick={() => { void handleCreatePr(); }}>
                      {busy ? tr("推送并创建中…", "Pushing & creating…") : tr("推送分支并创建 PR", "Push Branch & Create PR")}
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
                  const meta = getStatusMeta(file.status);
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
                            aria-label={tr("选择 {path}", "Select {path}", { path: file.path })}
                            onChange={() => toggleSelect(file.path)}
                          />
                        )}
                        <button
                          type="button"
                          className="pp-diff-file-trigger"
                          aria-expanded={isExpanded}
                          onClick={() => toggleExpand(file.path)}
                        >
                          <span className="keyline-disclosure-chevron pp-diff-chev" aria-hidden="true" />
                          {file.groupLabel && (
                            <span className="pp-diff-status-tag" data-tone="mod" title={file.groupLabel}>{file.groupLabel}</span>
                          )}
                          <span className="pp-diff-status-tag" data-tone={meta.tone}>{meta.label}</span>
                          <span className="pp-diff-file-path" title={file.path}>
                            {file.groupLabel && file.path.startsWith(`${file.groupLabel}/`)
                              ? file.path.slice(file.groupLabel.length + 1)
                              : file.path}
                          </span>
                          {fileNoteCount > 0 && (
                            <span
                              className="kl-review-dock-count"
                              title={tr(
                                "此文件有 {count} 条待修订批注",
                                fileNoteCount === 1 ? "{count} revision note on this file" : "{count} revision notes on this file",
                                { count: fileNoteCount },
                              )}
                            >
                              {fileNoteCount}
                            </span>
                          )}
                          <span className="pp-diff-file-nums">
                            {file.binary ? (
                              <span className="pp-diff-bin">{tr("二进制", "Binary")}</span>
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
                            <div className="pp-diff-truncated">
                              {tr(
                                "内容较长已截断预览，可点击右上角「{action}」查看完整文件。",
                                "Preview truncated for length. Click \"{action}\" in the top-right to view the full file.",
                                { action: revealInFileManagerLabel() },
                              )}
                            </div>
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
                        <>
                          {tr("冲突文件：", "Conflicting files: ")}
                          <code>
                            {conflicts.slice(0, 4).join(tr("、", ", "))}
                            {conflicts.length > 4 ? tr(" 等 {count} 个", " and {count} total", { count: conflicts.length }) : ""}
                          </code>
                        </>
                      ) : isEn ? (
                        <>Apply <strong>{selectedPaths.size}</strong> {selectedPaths.size === 1 ? "file" : "files"} to <code>{shortDirLabel(summary.targetDir)}</code>? (An undo snapshot will be saved automatically)</>
                      ) : (
                        <>确认将 <strong>{selectedPaths.size}</strong> 个文件应用到 <code>{shortDirLabel(summary.targetDir)}</code>？（应用前会自动留存撤销快照）</>
                      )}
                    </span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => { setConflicts([]); setConfirmMode(null); }}>
                        {tr("取消", "Cancel")}
                      </Button>
                      {isCodeRepo && conflicts.length > 0 && (
                        <Button variant="glass" size="small" disabled={busy} onClick={() => setConfirmMode("branch")}>
                          {tr("改为提交到新分支", "Commit to New Branch Instead")}
                        </Button>
                      )}
                      <Button
                        variant="filled"
                        size="small"
                        data-destructive={conflicts.length > 0 ? "" : undefined}
                        disabled={busy}
                        onClick={() => { void handleApply({ force: conflicts.length > 0 }); }}
                      >
                        {busy ? tr("应用中…", "Applying…") : conflicts.length > 0 ? tr("强制覆盖", "Force Overwrite") : tr("确认应用", "Confirm Apply")}
                      </Button>
                    </div>
                  </div>
                ) : confirmMode === "branch" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <span>{tr("新分支名：", "New branch:")}</span>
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
                        {tr("取消", "Cancel")}
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={busy || !branchName.trim()}
                        onClick={() => { void handleApply({ branchName: branchName.trim() }); }}
                      >
                        {busy ? tr("提交中…", "Committing…") : tr("创建分支并提交", "Create Branch & Commit")}
                      </Button>
                    </div>
                  </div>
                ) : confirmMode === "discard" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy">
                      {tr("确认放弃该草稿区中的所有未应用变动？此操作不可撤销。", "Discard all unapplied changes in this draft workspace? This action cannot be undone.")}
                    </span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmMode(null)}>
                        {tr("取消", "Cancel")}
                      </Button>
                      <Button variant="glass" size="small" data-destructive="" disabled={busy} onClick={() => { void handleDiscard(); }}>
                        {busy ? tr("清理中…", "Discarding…") : tr("确认放弃", "Confirm Discard")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="pp-diff-actions-row">
                    {summary.targetDir && (
                      <span className="pp-diff-target-hint" title={summary.targetDir}>
                        {tr(
                          "目标：{dir} · 点击任意代码行右侧 + 可添加定点批注",
                          "Target: {dir} · Click + next to any code line to add an inline note",
                          { dir: shortDirLabel(summary.targetDir) },
                        )}
                      </span>
                    )}
                    <div className="pp-diff-action-btns">
                      {summary.canDiscard && (
                        <Button variant="text" size="small" data-destructive="" onClick={() => setConfirmMode("discard")}>
                          {tr("放弃改动", "Discard Changes")}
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
                          {tr("提交到新分支", "Commit to New Branch")}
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
