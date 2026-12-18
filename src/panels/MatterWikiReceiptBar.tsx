import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import type { WikiRevisionRecord } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { UnifiedDiffView, type WikiDiffRpcResponse, type WikiHistoryRpcResponse } from "./ProjectWikiHistoryDrawer";
import "./project-wiki.css";

interface MatterRollbackRpcResult {
  ok: boolean;
  conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
  rolledBackPaths: string[];
  skippedAssetPaths: string[];
}

export function MatterWikiReceiptBar({
  projectId,
  matterId,
  refreshSeq,
  onOpenLink,
  onChanged,
}: {
  projectId?: string;
  matterId: string;
  refreshSeq: number;
  onOpenLink: (url: string) => void;
  onChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [revisions, setRevisions] = useState<WikiRevisionRecord[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [diffByKey, setDiffByKey] = useState<Record<string, string>>({});
  const [activeDiffKey, setActiveDiffKey] = useState<string | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [conflictPaths, setConflictPaths] = useState<string[] | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!projectId) {
      setRevisions([]);
      return;
    }
    try {
      const res = await invoke<WikiHistoryRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_history",
        args: { projectId, matterId, limit: 15 },
      });
      setRevisions((res.revisions ?? []).filter((r) => r.actorType !== "rollback"));
    } catch {
      // Non-fatal
    }
  }, [matterId, projectId]);

  useEffect(() => {
    void load();
  }, [load, refreshSeq]);

  // Pending revision proposals are rendered inline inside StagedActionsPanel so they are
  // never duplicated above the confirmation card. This compact receipt bar only appears
  // when this task has already committed revisions to the Project Library (or just reverted).
  if (!projectId || (revisions.length === 0 && !statusText)) {
    return null;
  }

  const touchedFiles = new Map<string, { path: string; seq: number; added: number; removed: number }>();
  for (const rev of revisions) {
    for (const ch of rev.changes) {
      const prev = touchedFiles.get(ch.relativePath);
      if (!prev) {
        touchedFiles.set(ch.relativePath, {
          path: ch.relativePath,
          seq: rev.seq,
          added: ch.linesAdded,
          removed: ch.linesRemoved,
        });
      } else {
        prev.added += ch.linesAdded;
        prev.removed += ch.linesRemoved;
        prev.seq = Math.max(prev.seq, rev.seq);
      }
    }
  }
  const fileList = [...touchedFiles.values()];

  const handleToggleDiff = async (relativePath: string, seq: number) => {
    const key = `${seq}:${relativePath}`;
    if (activeDiffKey === key) {
      setActiveDiffKey(null);
      return;
    }
    setActiveDiffKey(key);
    if (diffByKey[key]) return;
    try {
      const res = await invoke<WikiDiffRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_diff",
        args: { projectId, relativePath, toRevision: seq },
      });
      setDiffByKey((prev) => ({ ...prev, [key]: res.unified }));
    } catch {
      // Ignore
    }
  };

  const handleUndoMatter = async (force = false) => {
    setUndoBusy(true);
    setStatusText(null);
    try {
      const res = await invoke<MatterRollbackRpcResult>("agent_workspace_rpc", {
        method: "project_wiki_rollback_matter",
        args: { projectId, matterId, force },
      });
      if (!res.ok && res.conflicts.length > 0) {
        setConflictPaths(res.conflicts.map((c) => c.relativePath));
        setExpanded(true);
        return;
      }
      setConflictPaths(null);
      setStatusText(
        res.rolledBackPaths.length > 0
          ? tr("已撤销本任务对资料库的 {count} 处改动。", "Reverted {count} library change(s) from this task.", { count: res.rolledBackPaths.length })
          : tr("无可撤销的文本改动。", "No text changes to revert."),
      );
      onChanged?.();
      void load();
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <div className="pw-matter-receipt" role="region" aria-label={tr("项目资料库变更回执", "Project library change receipt")}>
      <div className="pw-matter-receipt-row">
        <span className="pw-matter-receipt-label">
          {fileList.length > 0
            ? tr(
                "本任务已更新项目资料库 {count} 处（{first} v{seq}）",
                "Updated {count} Project Library file(s) ({first} v{seq})",
                { count: fileList.length, first: fileList[0]!.path, seq: fileList[0]!.seq },
              )
            : (statusText || tr("项目资料库状态已更新", "Project Library updated"))}
        </span>
        <div className="pw-matter-receipt-actions">
          {fileList.length > 0 && (
            <>
              <button
                type="button"
                className="pw-banner-btn"
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? tr("收起", "Hide") : tr("查看变更", "Inspect")}
              </button>
              <button
                type="button"
                className="pw-banner-btn"
                disabled={undoBusy}
                onClick={() => { void handleUndoMatter(false); }}
              >
                {undoBusy ? tr("撤销中…", "Reverting…") : tr("撤销改动", "Revert")}
              </button>
            </>
          )}
        </div>
      </div>

      {statusText && fileList.length > 0 && <div className="pw-matter-receipt-note">{statusText}</div>}

      {conflictPaths && conflictPaths.length > 0 && (
        <div className="pw-matter-receipt-conflict">
          <span>
            {tr(
              "以下文件在之后有更新改动：{files}。仍要强制恢复到本任务前的版本吗？",
              "Newer revisions modified: {files}. Force restore to pre-task state?",
              { files: conflictPaths.join(", ") },
            )}
          </span>
          <div className="pw-matter-receipt-actions">
            <button type="button" className="pw-banner-btn" onClick={() => { void handleUndoMatter(true); }}>
              {tr("确认强制恢复", "Force Restore")}
            </button>
            <button type="button" className="pw-banner-btn" onClick={() => setConflictPaths(null)}>
              {tr("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}

      {expanded && fileList.length > 0 && (
        <div className="pw-matter-receipt-detail">
          {fileList.map((f) => {
            const key = `${f.seq}:${f.path}`;
            const encodedPath = f.path.split("/").map(encodeURIComponent).join("/");
            return (
              <div key={f.path} className="pw-matter-receipt-item">
                <div className="pw-matter-receipt-item-head">
                  <button
                    type="button"
                    className="pw-rev-file-link"
                    onClick={() => onOpenLink(`keyline://wiki/${encodeURIComponent(projectId)}/${encodedPath}`)}
                  >
                    {f.path}
                  </button>
                  <span className="pw-rev-seq">v{f.seq}</span>
                  <span className="pw-rev-stat">
                    {f.added > 0 && <span className="pw-stat-add">+{f.added}</span>}
                    {f.removed > 0 && <span className="pw-stat-del">-{f.removed}</span>}
                  </span>
                  <button
                    type="button"
                    className="pw-banner-btn"
                    onClick={() => { void handleToggleDiff(f.path, f.seq); }}
                  >
                    {activeDiffKey === key ? tr("收起差异", "Hide Diff") : tr("差异", "Diff")}
                  </button>
                </div>
                {activeDiffKey === key && diffByKey[key] && (
                  <div className="pw-diff-box">
                    <UnifiedDiffView unified={diffByKey[key]!} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
