import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../packages/ui/index.js";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffSummary,
} from "../../packages/agent/workspace-diff.ts";
import type {
  SnapshotRollbackResult,
  TurnFileSnapshot,
} from "../../packages/agent/workspace-snapshots.ts";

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

function renderDiffLines(diff: string) {
  const lines = diff.split("\n");
  return lines.map((line, idx) => {
    let kind: "add" | "del" | "hunk" | "meta" | "ctx" = "ctx";
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
      kind = "meta";
    } else if (line.startsWith("@@")) {
      kind = "hunk";
    } else if (line.startsWith("+")) {
      kind = "add";
    } else if (line.startsWith("-")) {
      kind = "del";
    }
    return (
      <div key={idx} className="pp-diff-line" data-kind={kind}>
        {line || " "}
      </div>
    );
  });
}

export function WorkspaceDiffPanel({
  taskId,
  refreshSeq = 0,
  compact = false,
  collapsible = false,
  defaultCollapsed = false,
  className,
  onApplied,
}: {
  taskId: string;
  refreshSeq?: number;
  compact?: boolean;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  className?: string;
  onApplied?: () => void;
}) {
  const [summary, setSummary] = useState<WorkspaceDiffSummary | null>(null);
  const [snapshots, setSnapshots] = useState<TurnFileSnapshot[]>([]);
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [expandedSnapIds, setExpandedSnapIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [confirmMode, setConfirmMode] = useState<"apply" | "branch" | "discard" | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [branchName, setBranchName] = useState(() => `feat/keyline-${taskId.slice(0, 8)}`);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDiff = useCallback(async () => {
    if (!taskId) return;
    setLoading(true);
    setError(null);
    try {
      const [diffRes, snapRes] = await Promise.all([
        workspaceRpc<WorkspaceDiffSummary>("matter_workspace_diff", { taskId }).catch(() => null),
        workspaceRpc<TurnFileSnapshot[]>("matter_list_snapshots", { taskId }).catch(() => []),
      ]);
      setSummary(diffRes);
      if (diffRes) {
        const nextSelected = new Set(diffRes.files.map((f) => f.path));
        setSelectedPaths(nextSelected);
      }
      setSnapshots(Array.isArray(snapRes) ? snapRes : []);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setCollapsed(defaultCollapsed);
    setExpandedPaths(new Set());
    setSnapshotsExpanded(false);
    setConfirmRollbackId(null);
    setExpandedSnapIds(new Set());
  }, [taskId, defaultCollapsed]);

  useEffect(() => {
    setConfirmMode(null);
    setConfirmRollbackId(null);
    setNotice(null);
    void loadDiff();
  }, [loadDiff, refreshSeq]);

  const isReviewable = Boolean(summary && (summary.canApply || summary.isGitWorktree) && summary.files.length > 0);
  const hasSnapshots = snapshots.length > 0;
  if (loading && !summary && !hasSnapshots) return null;
  if (!isReviewable && !hasSnapshots && !notice) return null;

  const isCollapsedBar = collapsible && collapsed && isReviewable && !notice && !error && !confirmMode;

  const handleRollbackSnapshot = async (snapshotId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await workspaceRpc<SnapshotRollbackResult>("matter_rollback_snapshot", {
        taskId,
        snapshotId,
      });
      setConfirmRollbackId(null);
      const totalTouched = res.restoredFiles.length + res.removedFiles.length;
      setNotice(
        `已回滚 ${totalTouched} 个文件（恢复 ${res.restoredFiles.length}，移除新增 ${res.removedFiles.length}）`
        + (res.safetySnapshotId ? "，已自动保存回滚前快照，可随时撤销。" : "。"),
      );
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "文件回滚失败。");
    } finally {
      setBusy(false);
    }
  };

  const toggleExpandSnap = (snapId: string) => {
    setExpandedSnapIds((prev) => {
      const next = new Set(prev);
      if (next.has(snapId)) next.delete(snapId);
      else next.add(snapId);
      return next;
    });
  };

  const openPanel = (nextConfirmMode?: "apply" | "branch" | "discard") => {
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
    if (!summary || !summary.canApply || selectedPaths.size === 0 || busy) return;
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
        setError(`检测到目标目录中 ${res.conflicts.length} 个文件已有本地未提交修改或较新提交，已阻止直接覆盖。可改用「应用到新分支」或确认强制覆盖。`);
        return;
      }
      setConfirmMode(null);
      if (res.branchName) {
        setNotice(`已提交 ${res.appliedFiles.length} 个文件到新分支 ${res.branchName}${res.commitHash ? ` (${res.commitHash})` : ""}，原工作区零污染`);
      } else {
        setNotice(`已将 ${res.appliedFiles.length} 个文件改动应用到 ${shortDirLabel(res.targetDir)}`);
      }
      await loadDiff();
      onApplied?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "应用改动失败。");
    } finally {
      setBusy(false);
    }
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
    const dir = summary?.workspacePath ?? snapshots[0]?.workspacePath;
    if (!dir) return;
    void invoke("agent_open_org_dir", { path: dir }).catch(() => { /* ignore */ });
  };

  const renderSnapshotsBlock = () => {
    if (!hasSnapshots) return null;
    const latest = snapshots[0]!;
    const latestChangedCount = latest.created.length + latest.modified.length + latest.deleted.length;
    return (
      <div className="pp-diff-snapshots" style={{ marginTop: isReviewable ? 10 : 0 }}>
        <div className="pp-diff-collapsed-bar">
          <button
            type="button"
            className="pp-diff-collapsed-lead"
            aria-expanded={snapshotsExpanded}
            onClick={() => setSnapshotsExpanded((v) => !v)}
          >
            <span className="pp-diff-chev" aria-hidden="true">{snapshotsExpanded ? "▾" : "›"}</span>
            <span className="pp-diff-title">文件快照 · 时光机</span>
            <span className="pp-diff-stats">
              <span>{snapshots.length} 个还原点</span>
              <span>最近 {latestChangedCount} 个文件变动</span>
            </span>
          </button>
          <div className="pp-diff-collapsed-actions">
            <button
              type="button"
              className="pp-text-link"
              onClick={() => setSnapshotsExpanded((v) => !v)}
            >
              {snapshotsExpanded ? "收起 ▴" : "查看快照 ▾"}
            </button>
            <Button
              variant="glass"
              size="small"
              disabled={busy}
              onClick={() => {
                setSnapshotsExpanded(true);
                setConfirmRollbackId(latest.id);
              }}
            >
              撤销最近一轮
            </Button>
          </div>
        </div>
        {snapshotsExpanded && (
          <div className="pp-diff-file-list" style={{ marginTop: 8 }}>
            {snapshots.map((snap) => {
              const isSnapExpanded = expandedSnapIds.has(snap.id);
              const isConfirming = confirmRollbackId === snap.id;
              const timeStr = new Date(snap.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
              return (
                <div key={snap.id} className="pp-diff-file-item">
                  <div className="pp-diff-file-row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="pp-diff-file-toggle"
                      onClick={() => toggleExpandSnap(snap.id)}
                      style={{ flex: 1, textAlign: "left" }}
                    >
                      <span className="pp-diff-chev" aria-hidden="true">{isSnapExpanded ? "▾" : "›"}</span>
                      <span className="pp-diff-file-path" title={snap.label}>
                        {snap.kind === "pre_rollback" ? "🛡 " : ""}
                        {snap.label}
                      </span>
                      <span className="pp-diff-stats" style={{ marginLeft: 8 }}>
                        <span>{timeStr}</span>
                        {snap.created.length > 0 && <span className="pp-diff-stat-add">+{snap.created.length} 新增</span>}
                        {snap.modified.length > 0 && <span>~{snap.modified.length} 修改</span>}
                        {snap.deleted.length > 0 && <span className="pp-diff-stat-del">-{snap.deleted.length} 删除</span>}
                      </span>
                    </button>
                    {isConfirming ? (
                      <div className="pp-diff-action-btns">
                        <Button
                          variant="filled"
                          size="small"
                          disabled={busy}
                          onClick={() => void handleRollbackSnapshot(snap.id)}
                        >
                          {busy ? "回滚中..." : "确认回滚"}
                        </Button>
                        <Button
                          variant="text"
                          size="small"
                          disabled={busy}
                          onClick={() => setConfirmRollbackId(null)}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="glass"
                        size="small"
                        disabled={busy}
                        onClick={() => setConfirmRollbackId(snap.id)}
                      >
                        回滚到此轮之前
                      </Button>
                    )}
                  </div>
                  {isSnapExpanded && (
                    <div className="pp-diff-code" style={{ padding: "6px 12px" }}>
                      {snap.created.map((p) => (
                        <div key={`c:${p}`} className="pp-diff-line" data-kind="add">+ 新增：{p}</div>
                      ))}
                      {snap.modified.map((p) => (
                        <div key={`m:${p}`} className="pp-diff-line" data-kind="hunk">~ 修改：{p}</div>
                      ))}
                      {snap.deleted.map((p) => (
                        <div key={`d:${p}`} className="pp-diff-line" data-kind="del">- 删除：{p}</div>
                      ))}
                      <div className="pp-diff-line" data-kind="meta">
                        工作目录：{shortDirLabel(snap.workspacePath)}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  if (!summary || !isReviewable) {
    return (
      <section
        className={className ? `pp-diff-panel ${className}` : "pp-diff-panel"}
        data-compact={compact || undefined}
        aria-label="非 Git 工作区文件快照回滚"
      >
        {notice && <div className="pp-diff-notice" role="status">{notice}</div>}
        {error && <div className="pp-diff-error" role="alert">{error}</div>}
        {renderSnapshotsBlock()}
      </section>
    );
  }

  return (
    <section
      className={className ? `pp-diff-panel ${className}` : "pp-diff-panel"}
      data-compact={compact || undefined}
      data-collapsed={isCollapsedBar || undefined}
      aria-label="隔离工作区改动审阅"
    >
      {isCollapsedBar ? (
        <div className="pp-diff-collapsed-bar">
          <button
            type="button"
            className="pp-diff-collapsed-lead"
            aria-expanded={false}
            onClick={() => openPanel()}
          >
            <span className="pp-diff-chev" aria-hidden="true">›</span>
            <span className="pp-diff-title">
              {summary.isGitWorktree ? "隔离工作区改动" : "待应用改动"}
            </span>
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
              查看变更 ▾
            </button>
            {summary.canApply && (
              <Button
                variant="glass"
                size="small"
                disabled={busy}
                onClick={() => openPanel("apply")}
              >
                应用到原目录
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="pp-diff-header">
            <div className="pp-diff-header-lead">
              <span className="pp-diff-title">
                {summary.isGitWorktree ? "隔离工作区改动" : "待应用改动"}
              </span>
              {summary.files.length > 0 && (
                <span className="pp-diff-stats">
                  <span>{summary.files.length} 个文件</span>
                  {summary.totalAdditions > 0 && <span className="pp-diff-stat-add">+{summary.totalAdditions}</span>}
                  {summary.totalDeletions > 0 && <span className="pp-diff-stat-del">-{summary.totalDeletions}</span>}
                </span>
              )}
            </div>
            <div className="pp-diff-header-actions">
              {summary.workspacePath && (
                <button type="button" className="pp-text-link" onClick={handleOpenFolder}>
                  {revealInFileManagerLabel()}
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

          {isReviewable && (
            <>
              <div className="pp-diff-file-list">
                {summary.files.map((file) => {
                  const isExpanded = expandedPaths.has(file.path);
                  const isChecked = selectedPaths.has(file.path);
                  const meta = STATUS_META[file.status];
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
                          <pre className="pp-diff-code">{renderDiffLines(file.diff || "（无文本差异预览）")}</pre>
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
                        <>确认将 <strong>{selectedPaths.size}</strong> 个文件应用到 <code>{shortDirLabel(summary.targetDir)}</code>？</>
                      )}
                    </span>
                    <div className="pp-diff-confirm-btns">
                      <Button variant="text" size="small" disabled={busy} onClick={() => { setConflicts([]); setConfirmMode(null); }}>
                        取消
                      </Button>
                      {summary.isGitWorktree && conflicts.length > 0 && (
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
                      <span>新 Git 分支名：</span>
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
                        {busy ? "提交中…" : "创建分支并 Commit"}
                      </Button>
                    </div>
                  </div>
                ) : confirmMode === "discard" ? (
                  <div className="pp-diff-confirm-bar">
                    <span className="pp-diff-confirm-copy">确认放弃该隔离工作区中的所有改动？此操作不可撤销。</span>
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
                        目标：{shortDirLabel(summary.targetDir)}
                      </span>
                    )}
                    <div className="pp-diff-action-btns">
                      {summary.canDiscard && (
                        <Button variant="text" size="small" data-destructive="" onClick={() => setConfirmMode("discard")}>
                          放弃改动
                        </Button>
                      )}
                      {summary.canApply && summary.isGitWorktree && (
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
                          应用到原目录{selectedPaths.size < summary.files.length ? ` (${selectedPaths.size})` : ""}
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
      {renderSnapshotsBlock()}
    </section>
  );
}
