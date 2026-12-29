import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  StagedActionRecord,
  TaskProject,
  WikiActorType,
  WikiHealthAuditReport,
  WikiRevisionRecord,
} from "../../packages/agent/protocol.ts";
import type { DiffSideRow } from "../../packages/agent/text-diff.ts";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { isUnsupportedScopedRollbackError } from "../shared/matter-thread-receipts";
import type { WikiLinkHighlightDiff } from "./agent-links";

export interface WikiHistoryRpcResponse {
  projectId: string;
  latestSeq: number;
  revisions: WikiRevisionRecord[];
  pendingProposals: StagedActionRecord[];
}

export interface WikiDiffRpcResponse {
  projectId: string;
  relativePath: string;
  fromSeq: number;
  toSeq: number;
  isMetaOnly: boolean;
  unified: string;
  stats: { added: number; removed: number; modified: number; unchanged: number; identical: boolean };
  rows?: DiffSideRow[];
  fromRevision?: WikiRevisionRecord;
  toRevision?: WikiRevisionRecord;
}

interface WikiGardenRpcResponse {
  ok: boolean;
  changed: boolean;
  skipped: boolean;
  reason: string;
  writtenPaths: string[];
  stagedPaths: string[];
  mergedSections: number;
  condensedSections: number;
  removedSections: number;
  bytesBefore: number;
  bytesAfter: number;
  audit?: WikiHealthAuditReport;
}

export function formatWikiActorLabel(
  actorType: WikiActorType,
  tr: ReturnType<typeof useI18n>["tr"],
): string {
  switch (actorType) {
    case "user": return tr("你", "You");
    case "agent": return tr("智能体", "Agent");
    case "curator": return tr("自动维护", "Auto-Curator");
    case "signal_flow": return tr("连线流", "Signal Flow");
    case "external": return tr("外部编辑", "External Edit");
    case "sync": return tr("设备同步", "Device Sync");
    case "rollback": return tr("版本回滚", "Rollback");
    case "gardening": return tr("资料整理", "Gardening");
  }
}

function formatRevTime(ms: number): string {
  try {
    return new Intl.DateTimeFormat(getIntlLocale(), {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return "";
  }
}

export function UnifiedDiffView({ unified }: { unified: string }) {
  const lines = unified.split("\n").slice(0, 260);
  return (
    <pre className="pw-diff-pre">
      {lines.map((line, idx) => {
        const kind = line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")
          ? "meta"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "del"
              : "ctx";
        return (
          <div key={idx} className="pw-diff-line" data-kind={kind}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function ProjectWikiHistoryDrawer({
  project,
  matterId,
  activeRelativePath,
  refreshKey,
  onClose,
  onOpenLink,
  onSelectFile,
  onRestored,
}: {
  project: TaskProject;
  matterId?: string;
  activeRelativePath?: string;
  refreshKey: number;
  onClose: () => void;
  onOpenLink: (url: string) => void;
  onSelectFile?: (relativePath: string, highlightDiff?: WikiLinkHighlightDiff) => void;
  onRestored: () => void;
}) {
  const { tr } = useI18n();
  const [scope, setScope] = useState<"file" | "matter" | "project">(
    activeRelativePath ? "file" : matterId ? "matter" : "project",
  );
  const [tab, setTab] = useState<"history" | "audit">("history");
  const [loading, setLoading] = useState(false);
  const [historyData, setHistoryData] = useState<{
    contextKey: string;
    revisions: WikiRevisionRecord[];
    latestSeq: number;
  }>({ contextKey: "", revisions: [], latestSeq: 0 });
  const [selectedDiffKey, setSelectedDiffKey] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffData, setDiffData] = useState<WikiDiffRpcResponse | null>(null);
  const [rollingBackSeq, setRollingBackSeq] = useState<number | null>(null);
  const [pendingMatterRevert, setPendingMatterRevert] = useState<{
    projectId: string;
    matterId: string;
    scope: "file" | "matter" | "project";
    seq: number;
    conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
  } | null>(null);
  const [auditReport, setAuditReport] = useState<WikiHealthAuditReport | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [gardening, setGardening] = useState(false);
  const [gardenNotice, setGardenNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const drawerContextKey = `${project.id}\u0000${matterId ?? ""}\u0000${scope}\u0000${scope === "file" ? (activeRelativePath ?? "") : ""}`;
  const drawerContextRef = useRef(drawerContextKey);
  drawerContextRef.current = drawerContextKey;
  const historyMatchesContext = historyData.contextKey === drawerContextKey;
  const visibleRevisions = historyMatchesContext ? historyData.revisions : [];
  const visibleLatestSeq = historyMatchesContext ? historyData.latestSeq : 0;
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const mountedRef = useRef(true);
  const historyReqSeqRef = useRef(0);
  const auditReqSeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);
  const rollbackReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      historyReqSeqRef.current += 1;
      auditReqSeqRef.current += 1;
      diffReqSeqRef.current += 1;
      rollbackReqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    historyReqSeqRef.current += 1;
    diffReqSeqRef.current += 1;
    rollbackReqSeqRef.current += 1;
    setPendingMatterRevert(null);
    setSelectedDiffKey(null);
    setDiffData(null);
    setDiffLoading(false);
    setRollingBackSeq(null);
    setGardenNotice(null);
    setErrorMsg(null);
  }, [drawerContextKey]);

  const loadHistory = useCallback(async () => {
    const reqSeq = ++historyReqSeqRef.current;
    const capturedContext = drawerContextKey;
    const capturedProjectId = project.id;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await invoke<WikiHistoryRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_history",
        args: {
          projectId: capturedProjectId,
          ...(scope === "file" && activeRelativePath ? { relativePath: activeRelativePath } : {}),
          ...(scope === "matter" && matterId ? { matterId } : {}),
          limit: 40,
        },
      });
      if (!mountedRef.current || historyReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setHistoryData({
        contextKey: capturedContext,
        revisions: res.revisions ?? [],
        latestSeq: res.latestSeq ?? 0,
      });
    } catch (err) {
      if (!mountedRef.current || historyReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && historyReqSeqRef.current === reqSeq && drawerContextRef.current === capturedContext) {
        setLoading(false);
      }
    }
  }, [activeRelativePath, drawerContextKey, matterId, project.id, scope]);

  const loadAudit = useCallback(async () => {
    const reqSeq = ++auditReqSeqRef.current;
    const capturedProjectId = project.id;
    setAuditLoading(true);
    setErrorMsg(null);
    try {
      const report = await invoke<WikiHealthAuditReport>("agent_workspace_rpc", {
        method: "project_wiki_audit",
        args: { projectId: capturedProjectId },
      });
      if (!mountedRef.current || auditReqSeqRef.current !== reqSeq || projectIdRef.current !== capturedProjectId) {
        return;
      }
      setAuditReport(report);
    } catch (err) {
      if (!mountedRef.current || auditReqSeqRef.current !== reqSeq || projectIdRef.current !== capturedProjectId) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && auditReqSeqRef.current === reqSeq && projectIdRef.current === capturedProjectId) {
        setAuditLoading(false);
      }
    }
  }, [project.id]);

  const handleGardenLibrary = useCallback(async () => {
    const capturedProjectId = project.id;
    setGardening(true);
    setGardenNotice(null);
    setErrorMsg(null);
    try {
      const res = await invoke<WikiGardenRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_garden",
        args: { projectId: capturedProjectId, force: true },
      });
      if (!mountedRef.current || projectIdRef.current !== capturedProjectId) return;
      if (res.audit) {
        setAuditReport(res.audit);
      } else {
        void loadAudit();
      }
      if (res.changed) {
        const savedKb = Math.max(0, (res.bytesBefore - res.bytesAfter) / 1024);
        if (res.writtenPaths.length > 0) {
          setGardenNotice(
            savedKb >= 0.5
              ? tr(
                  "已整理 {docs} 篇文档（合并 {merged} 节、精简 {condensed} 节、清理 {removed} 节，净减 {kb} KB），可在「修订历史」随时回滚。",
                  "Gardened {docs} doc(s) ({merged} merged, {condensed} condensed, {removed} removed, -{kb} KB). Revert anytime in History.",
                  {
                    docs: res.writtenPaths.length,
                    merged: res.mergedSections,
                    condensed: res.condensedSections,
                    removed: res.removedSections,
                    kb: savedKb.toFixed(1),
                  },
                )
              : tr(
                  "已整理 {docs} 篇文档（合并 {merged} 节、精简 {condensed} 节、清理 {removed} 节），可在「修订历史」随时回滚。",
                  "Gardened {docs} doc(s) ({merged} merged, {condensed} condensed, {removed} removed). Revert anytime in History.",
                  {
                    docs: res.writtenPaths.length,
                    merged: res.mergedSections,
                    condensed: res.condensedSections,
                    removed: res.removedSections,
                  },
                ),
          );
        } else if (res.stagedPaths.length > 0) {
          setGardenNotice(
            tr(
              "已为 {docs} 篇受保护文档生成整理提案，请前往待审提案确认。",
              "Staged gardening proposals for {docs} protected doc(s) for review.",
              { docs: res.stagedPaths.length },
            ),
          );
        }
        onRestored();
      } else {
        setGardenNotice(
          tr(
            "当前资料库结构已较清晰，本次无需改动。",
            "Library is already clean; no changes needed.",
          ),
        );
      }
    } catch (err) {
      if (!mountedRef.current || projectIdRef.current !== capturedProjectId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(
        /Unknown method:\s*project_wiki_garden/i.test(msg)
          ? tr("当前桌面端版本暂不支持资料整理，请先更新桌面端。", "This desktop version does not support Wiki Gardening yet.")
          : msg,
      );
    } finally {
      if (mountedRef.current && projectIdRef.current === capturedProjectId) {
        setGardening(false);
      }
    }
  }, [loadAudit, onRestored, project.id, tr]);

  useEffect(() => {
    if (tab === "history") {
      void loadHistory();
    } else {
      void loadAudit();
    }
  }, [loadAudit, loadHistory, refreshKey, tab]);

  const handleToggleDiff = async (rev: WikiRevisionRecord, targetPath: string) => {
    if (!historyMatchesContext) return;
    const key = `${rev.seq}:${targetPath}`;
    if (selectedDiffKey === key) {
      diffReqSeqRef.current += 1;
      setSelectedDiffKey(null);
      setDiffData(null);
      setDiffLoading(false);
      return;
    }
    const reqSeq = ++diffReqSeqRef.current;
    const capturedContext = drawerContextKey;
    const capturedProjectId = project.id;
    setSelectedDiffKey(key);
    setDiffLoading(true);
    setErrorMsg(null);
    try {
      const res = await invoke<WikiDiffRpcResponse>("agent_workspace_rpc", {
        method: "project_wiki_diff",
        args: {
          projectId: capturedProjectId,
          relativePath: targetPath,
          toRevision: rev.seq,
        },
      });
      if (!mountedRef.current || diffReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setDiffData(res);
    } catch (err) {
      if (!mountedRef.current || diffReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setDiffData(null);
    } finally {
      if (mountedRef.current && diffReqSeqRef.current === reqSeq && drawerContextRef.current === capturedContext) {
        setDiffLoading(false);
      }
    }
  };

  const handleRollback = async (targetPath: string, seq: number) => {
    if (!historyMatchesContext) return;
    const reqSeq = ++rollbackReqSeqRef.current;
    const capturedContext = drawerContextKey;
    const capturedProjectId = project.id;
    setRollingBackSeq(seq);
    setErrorMsg(null);
    try {
      await invoke("agent_workspace_rpc", {
        method: "project_wiki_rollback",
        args: {
          projectId: capturedProjectId,
          relativePath: targetPath,
          targetSeq: seq,
        },
      });
      if (!mountedRef.current || rollbackReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setSelectedDiffKey(null);
      setDiffData(null);
      onRestored();
      void loadHistory();
    } catch (err) {
      if (!mountedRef.current || rollbackReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && rollbackReqSeqRef.current === reqSeq && drawerContextRef.current === capturedContext) {
        setRollingBackSeq(null);
      }
    }
  };

  const activePendingMatterRevert = pendingMatterRevert
    && pendingMatterRevert.projectId === project.id
    && pendingMatterRevert.matterId === matterId
    && pendingMatterRevert.scope === scope
    ? pendingMatterRevert
    : null;

  const handleRevertMatterRevision = async (seq: number, force = false) => {
    if (!historyMatchesContext || !matterId || rollingBackSeq !== null) return;
    const bound = force ? activePendingMatterRevert : null;
    if (force && (!bound || bound.seq !== seq)) return;
    const reqSeq = ++rollbackReqSeqRef.current;
    const capturedContext = drawerContextKey;
    const capturedProjectId = bound ? bound.projectId : project.id;
    const capturedMatterId = bound ? bound.matterId : matterId;
    const capturedScope = bound ? bound.scope : scope;
    const capturedSeq = bound ? bound.seq : seq;
    setRollingBackSeq(capturedSeq);
    setErrorMsg(null);
    try {
      const expectedCurrentSeqs = bound
        ? Object.fromEntries(bound.conflicts.map((c) => [c.relativePath, c.currentSeq]))
        : undefined;
      const res = await invoke<{
        ok: boolean;
        conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
      }>("agent_workspace_rpc", {
        method: "project_wiki_rollback_revisions",
        args: {
          projectId: capturedProjectId,
          matterId: capturedMatterId,
          seqs: [capturedSeq],
          ...(expectedCurrentSeqs ? { expectedCurrentSeqs } : {}),
          force,
        },
      });
      if (!mountedRef.current || rollbackReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      if (!res.ok && res.conflicts.length > 0) {
        setPendingMatterRevert({
          projectId: capturedProjectId,
          matterId: capturedMatterId,
          scope: capturedScope,
          seq: capturedSeq,
          conflicts: res.conflicts,
        });
        return;
      }
      setPendingMatterRevert(null);
      setSelectedDiffKey(null);
      setDiffData(null);
      onRestored();
      void loadHistory();
    } catch (err) {
      if (!mountedRef.current || rollbackReqSeqRef.current !== reqSeq || drawerContextRef.current !== capturedContext) {
        return;
      }
      const raw = err instanceof Error ? err.message : String(err);
      setErrorMsg(
        isUnsupportedScopedRollbackError(err)
          ? tr(
              "当前连接的桌面端版本暂不支持按单条修订精确撤销，请先升级桌面端后再试。",
              "The connected desktop version does not support scoped revision revert yet. Please update Keyline Desktop first.",
            )
          : raw,
      );
    } finally {
      if (mountedRef.current && rollbackReqSeqRef.current === reqSeq && drawerContextRef.current === capturedContext) {
        setRollingBackSeq(null);
      }
    }
  };

  return (
    <aside className="pw-history-drawer" aria-label={tr("版本历史与健康巡检", "Version history and health audit")}>
      <div className="pw-history-head">
        <div className="pw-history-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "history"}
            className="pw-mode-btn"
            onClick={() => setTab("history")}
          >
            {tr("版本历史", "History")}
            {visibleLatestSeq > 0 ? ` · v${visibleLatestSeq}` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "audit"}
            className="pw-mode-btn"
            onClick={() => setTab("audit")}
          >
            {tr("健康巡检", "Health")}
          </button>
        </div>
        <button
          type="button"
          className="pw-head-icon-btn"
          aria-label={tr("关闭历史抽屉", "Close history drawer")}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {tab === "history" && (activeRelativePath || matterId) && (
        <div className="pw-history-scope">
          {activeRelativePath && (
            <button
              type="button"
              className="pw-scope-pill"
              data-active={scope === "file" || undefined}
              onClick={() => setScope("file")}
            >
              {tr("当前文档", "This File")}
            </button>
          )}
          {matterId && (
            <button
              type="button"
              className="pw-scope-pill"
              data-active={scope === "matter" || undefined}
              onClick={() => setScope("matter")}
            >
              {tr("本任务", "This Task")}
            </button>
          )}
          <button
            type="button"
            className="pw-scope-pill"
            data-active={scope === "project" || undefined}
            onClick={() => setScope("project")}
          >
            {tr("全项目动态", "All Project")}
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="pw-banner" data-tone="error" role="alert">
          <span>{errorMsg}</span>
        </div>
      )}

      {tab === "history" ? (
        <div className="pw-history-body">
          {(loading || (!historyMatchesContext && !errorMsg)) && visibleRevisions.length === 0 ? (
            <div className="pw-history-empty">{tr("正在加载版本记录…", "Loading revisions…")}</div>
          ) : visibleRevisions.length === 0 ? (
            <div className="pw-history-empty">
              {errorMsg
                ? tr("当前筛选范围的版本记录加载失败。", "Failed to load revisions for this filter.")
                : tr("暂无版本记录。修改或保存文档后将自动开始追踪演进历史。", "No revisions yet. Edits will be tracked automatically.")}
            </div>
          ) : (
            visibleRevisions.map((rev) => {
              const primaryChange = (scope === "file" && activeRelativePath
                ? rev.changes.find((c) => c.relativePath === activeRelativePath || c.oldPath === activeRelativePath)
                : rev.changes[0]) ?? rev.changes[0];
              const targetPath = primaryChange?.relativePath ?? activeRelativePath ?? "";
              const diffKey = `${rev.seq}:${targetPath}`;
              const expanded = selectedDiffKey === diffKey;
              return (
                <div key={rev.id} className="pw-rev-card" data-expanded={expanded || undefined}>
                  <div className="pw-rev-top">
                    <span className="pw-rev-seq">v{rev.seq}</span>
                    <span className="pw-rev-actor" data-actor={rev.actorType}>
                      {formatWikiActorLabel(rev.actorType, tr)}
                    </span>
                    {rev.trustLevel === 3 && (
                      <span
                        className="pw-rev-trust"
                        title={tr("人工编辑或主动锁定的内容：后台自动整理仅可追加，改写或删除需你审批", "User-authored or locked content: background auto-curation may append, while edits or deletions require approval")}
                      >
                        {tr("人工保护", "Protected")}
                      </span>
                    )}
                    <span className="pw-rev-time">{formatRevTime(rev.createdAt)}</span>
                  </div>

                  {rev.reason && <div className="pw-rev-reason">{rev.reason}</div>}

                  <div className="pw-rev-files">
                    {rev.changes.map((ch) => (
                      <div key={ch.id} className="pw-rev-file-row">
                        <button
                          type="button"
                          className="pw-rev-file-link"
                          onClick={() => onSelectFile?.(ch.relativePath, { seqs: [rev.seq] })}
                          title={ch.relativePath}
                        >
                          {ch.relativePath}
                        </button>
                        {(ch.linesAdded > 0 || ch.linesRemoved > 0) && (
                          <span className="pw-rev-stat">
                            {ch.linesAdded > 0 && <span className="pw-stat-add">+{ch.linesAdded}</span>}
                            {ch.linesRemoved > 0 && <span className="pw-stat-del">-{ch.linesRemoved}</span>}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="pw-rev-actions">
                    {targetPath && (
                      <button
                        type="button"
                        className="pw-banner-btn"
                        onClick={() => { void handleToggleDiff(rev, targetPath); }}
                      >
                        {expanded ? tr("收起差异", "Hide Diff") : tr("查看差异", "View Diff")}
                      </button>
                    )}
                    {rev.matterId && (
                      <button
                        type="button"
                        className="pw-banner-btn"
                        onClick={() => onOpenLink(`keyline://task/${encodeURIComponent(rev.matterId!)}`)}
                      >
                        {tr("溯源任务", "Source Task")}
                      </button>
                    )}
                    {matterId && rev.matterId === matterId && rev.actorType !== "rollback" && rev.changes.some((c) => c.fileKind !== "asset") && (
                      <button
                        type="button"
                        className="pw-banner-btn"
                        disabled={rollingBackSeq !== null}
                        onClick={() => { void handleRevertMatterRevision(rev.seq, false); }}
                      >
                        {rollingBackSeq === rev.seq
                          ? tr("撤销中…", "Reverting…")
                          : tr("撤销此改动", "Revert Change")}
                      </button>
                    )}
                    {targetPath && rev.seq < visibleLatestSeq && primaryChange?.fileKind !== "asset" && (
                      <button
                        type="button"
                        className="pw-banner-btn"
                        disabled={rollingBackSeq !== null}
                        onClick={() => { void handleRollback(targetPath, rev.seq); }}
                      >
                        {rollingBackSeq === rev.seq
                          ? tr("恢复中…", "Restoring…")
                          : tr("恢复此版", "Restore")}
                      </button>
                    )}
                  </div>

                  {activePendingMatterRevert?.seq === rev.seq && (
                    <div className="pp-inline-wiki-conflict" style={{ marginTop: 6 }}>
                      <span>
                        {tr(
                          "以下文档在之后有更新改动：{files}。仍要强制恢复到此次改动前的版本吗？",
                          "Newer revisions modified: {files}. Force restore to the state before this change?",
                          { files: activePendingMatterRevert.conflicts.map((c) => c.relativePath).join(", ") },
                        )}
                      </span>
                      <div className="pp-inline-wiki-actions">
                        <button
                          type="button"
                          className="pw-banner-btn"
                          disabled={rollingBackSeq !== null}
                          onClick={() => { void handleRevertMatterRevision(rev.seq, true); }}
                        >
                          {tr("确认强制恢复", "Force Restore")}
                        </button>
                        <button
                          type="button"
                          className="pw-banner-btn"
                          onClick={() => setPendingMatterRevert(null)}
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </div>
                    </div>
                  )}

                  {expanded && (
                    <div className="pw-diff-box">
                      {diffLoading ? (
                        <div className="pw-history-empty">{tr("正在计算差异…", "Computing diff…")}</div>
                      ) : diffData ? (
                        <UnifiedDiffView unified={diffData.unified} />
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="pw-history-body">
          {auditLoading && !auditReport ? (
            <div className="pw-history-empty">{tr("正在巡检项目资料库…", "Auditing library health…")}</div>
          ) : auditReport ? (
            <div className="pw-audit-panel">
              <div className="pw-audit-metrics">
                <div className="pw-audit-metric">
                  <strong>{auditReport.totalTrackedDocs}</strong>
                  <span>{tr("文档数", "Docs")}</span>
                </div>
                <div className="pw-audit-metric">
                  <strong>v{auditReport.latestSeq}</strong>
                  <span>{tr("总版本", "Revisions")}</span>
                </div>
                <div className="pw-audit-metric">
                  <strong>{auditReport.revisionsSinceLastGardening}</strong>
                  <span>{tr("待整理修订", "Since Garden")}</span>
                </div>
              </div>

              {gardenNotice && (
                <div className="pw-audit-ok">{gardenNotice}</div>
              )}

              {auditReport.recommendations.length === 0 ? (
                <div className="pw-audit-ok">
                  {tr("资料库结构健康，未发现失效双链、重复主题或明显膨胀文档。", "Library looks healthy: no broken links, duplicate sections, or bloated docs found.")}
                </div>
              ) : (
                <ul className="pw-audit-list">
                  {auditReport.recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              )}

              {(auditReport.similarHeadingGroups?.length ?? 0) > 0 && (
                <div className="pw-audit-group">
                  <div className="pw-audit-group-title">{tr("文档内相似重复小节", "Similar Sections In Doc")}</div>
                  {auditReport.similarHeadingGroups!.slice(0, 10).map((g, i) => (
                    <div key={i} className="pw-audit-item">
                      <button
                        type="button"
                        className="pw-rev-file-link"
                        onClick={() => onSelectFile?.(g.relativePath)}
                      >
                        {g.relativePath}
                      </button>
                      <span>{g.headings.join(" / ")}</span>
                    </div>
                  ))}
                </div>
              )}

              {(auditReport.bloatedDocs?.length ?? 0) > 0 && (
                <div className="pw-audit-group">
                  <div className="pw-audit-group-title">{tr("体积或结构偏大文档", "Bloated Docs")}</div>
                  {auditReport.bloatedDocs!.slice(0, 8).map((d, i) => (
                    <div key={i} className="pw-audit-item">
                      <button
                        type="button"
                        className="pw-rev-file-link"
                        onClick={() => onSelectFile?.(d.relativePath)}
                      >
                        {d.relativePath}
                      </button>
                      <span>
                        {tr(
                          "{kb} KB · {sections} 节 · {bullets} 条要点",
                          "{kb} KB · {sections} sections · {bullets} bullets",
                          { kb: (d.byteSize / 1024).toFixed(1), sections: d.sectionCount, bullets: d.bulletCount },
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {auditReport.brokenLinks.length > 0 && (
                <div className="pw-audit-group">
                  <div className="pw-audit-group-title">{tr("失效双链", "Broken Links")}</div>
                  {auditReport.brokenLinks.slice(0, 10).map((b, i) => (
                    <div key={i} className="pw-audit-item">
                      <span>{b.sourcePath}</span>
                      <code>[[{b.targetRef}]]</code>
                    </div>
                  ))}
                </div>
              )}

              {auditReport.duplicateHeadings.length > 0 && (
                <div className="pw-audit-group">
                  <div className="pw-audit-group-title">{tr("跨文档重复小节", "Duplicate Sections")}</div>
                  {auditReport.duplicateHeadings.slice(0, 10).map((d, i) => (
                    <div key={i} className="pw-audit-item">
                      <strong>{d.heading}</strong>
                      <span>{d.paths.join(", ")}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="pw-audit-foot">
                <Button
                  variant="glass"
                  size="small"
                  disabled={gardening || auditLoading}
                  onClick={() => { void loadAudit(); }}
                >
                  {tr("重新巡检", "Re-audit")}
                </Button>
                <Button
                  variant={auditReport.needsGardening ? "filled" : "glass"}
                  size="small"
                  disabled={gardening || auditLoading}
                  onClick={() => { void handleGardenLibrary(); }}
                >
                  {gardening
                    ? tr("整理中…", "Gardening…")
                    : tr("立即整理", "Garden Now")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}
