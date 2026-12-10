import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../packages/ui/index.js";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffSummary,
} from "../../packages/agent/workspace-diff.ts";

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
  onApplied,
}: {
  taskId: string;
  refreshSeq?: number;
  compact?: boolean;
  onApplied?: () => void;
}) {
  const [summary, setSummary] = useState<WorkspaceDiffSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [confirmMode, setConfirmMode] = useState<"apply" | "discard" | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDiff = useCallback(async () => {
    if (!taskId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await workspaceRpc<WorkspaceDiffSummary>("matter_workspace_diff", { taskId });
      setSummary(res);
      const nextSelected = new Set(res.files.map((f) => f.path));
      setSelectedPaths(nextSelected);
      if (res.files.length > 0 && res.files.length <= 2) {
        setExpandedPaths(new Set([res.files[0]!.path]));
      }
    } catch {
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setConfirmMode(null);
    setNotice(null);
    void loadDiff();
  }, [loadDiff, refreshSeq]);

  if (loading && !summary) return null;
  if (!summary || (summary.files.length === 0 && !notice)) return null;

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

  const handleApply = async () => {
    if (!summary.canApply || selectedPaths.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const allSelected = selectedPaths.size === summary.files.length;
      const res = await workspaceRpc<{ appliedFiles: string[]; targetDir: string }>(
        "matter_workspace_apply",
        {
          taskId,
          ...(allSelected ? {} : { paths: [...selectedPaths] }),
          cleanupWorktree: allSelected,
        },
      );
      setConfirmMode(null);
      setNotice(`已将 ${res.appliedFiles.length} 个文件改动应用到 ${shortDirLabel(res.targetDir)}`);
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
    if (!summary.workspacePath) return;
    void invoke("agent_open_org_dir", { path: summary.workspacePath }).catch(() => { /* ignore */ });
  };

  return (
    <section className="pp-diff-panel" data-compact={compact || undefined} aria-label="隔离工作区改动审阅">
      <div className="pp-diff-header">
        <div className="pp-diff-header-lead">
          <span className="pp-diff-title">
            {summary.isGitWorktree ? "隔离工作区改动" : "工作区文件变更"}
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
          <button type="button" className="pp-text-link" disabled={loading} onClick={() => { void loadDiff(); }}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {notice && <div className="pp-diff-notice">{notice}</div>}
      {error && <div className="pp-diff-error" role="alert">{error}</div>}

      {summary.files.length > 0 && (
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
                  确认将 <strong>{selectedPaths.size}</strong> 个文件覆盖写入 <code>{shortDirLabel(summary.targetDir)}</code>？
                </span>
                <div className="pp-diff-confirm-btns">
                  <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmMode(null)}>
                    取消
                  </Button>
                  <Button variant="filled" size="small" disabled={busy} onClick={() => { void handleApply(); }}>
                    {busy ? "应用中…" : "确认应用"}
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
                  {summary.canApply && (
                    <Button
                      variant="filled"
                      size="small"
                      disabled={selectedPaths.size === 0}
                      onClick={() => setConfirmMode("apply")}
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
    </section>
  );
}
