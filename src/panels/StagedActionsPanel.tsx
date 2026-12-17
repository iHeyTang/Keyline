import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  MatterSignalOrigin,
  StagedActionBatchResult,
  StagedActionRecord,
  StagedActionType,
} from "../../packages/agent/protocol.ts";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

const ACTION_TYPE_LABELS: Record<StagedActionType, string> = {
  workspace_apply: "应用本地改动",
  git_create_pr: "推送分支并提 PR",
  feishu_bitable_update: "更新飞书表格",
  feishu_bitable_create: "新增飞书记录",
  feishu_doc_comment: "飞书文档评论",
  connector_reply: "发送外部消息",
  github_issue_comment: "GitHub 评论",
  project_wiki_write: "写入项目 Wiki",
  micro_tool_run: "运行微工具",
};

const STATUS_BADGE: Record<StagedActionRecord["status"], { label: string; color: string; bg: string }> = {
  staged: { label: "待确认", color: "#b45309", bg: "rgba(245, 158, 11, 0.14)" },
  executing: { label: "执行中…", color: "#1d4ed8", bg: "rgba(59, 130, 246, 0.14)" },
  executed: { label: "已执行", color: "#15803d", bg: "rgba(34, 197, 94, 0.14)" },
  failed: { label: "执行失败", color: "#b91c1c", bg: "rgba(239, 68, 68, 0.14)" },
  cancelled: { label: "已取消", color: "var(--muted)", bg: "rgba(128, 128, 128, 0.12)" },
};

export interface StagedActionsPanelProps {
  matterId?: string;
  standaloneAction?: StagedActionRecord;
  signalOrigin?: MatterSignalOrigin;
  compact?: boolean;
  refreshSeq?: number;
  onOpenLink?: (url: string) => void;
  onChanged?: () => void;
}

export function StagedActionsPanel({
  matterId,
  standaloneAction,
  signalOrigin,
  compact = false,
  refreshSeq = 0,
  onOpenLink,
  onChanged,
}: StagedActionsPanelProps) {
  const [actions, setActions] = useState<StagedActionRecord[]>(standaloneAction ? [standaloneAction] : []);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [closeAfter, setCloseAfter] = useState(Boolean(matterId));
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editDrafts, setEditDrafts] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [ignoredOrigin, setIgnoredOrigin] = useState(false);

  const load = useCallback(async () => {
    if (standaloneAction) {
      setActions([standaloneAction]);
      return;
    }
    if (!matterId) return;
    setLoading(true);
    try {
      const list = await workspaceRpc<StagedActionRecord[]>("staged_actions_list", {
        matterId,
        limit: 50,
      });
      setActions(Array.isArray(list) ? list : []);
    } catch {
      // Non-fatal
    } finally {
      setLoading(false);
    }
  }, [matterId, standaloneAction]);

  useEffect(() => {
    void load();
  }, [load, refreshSeq]);

  const activeActions = actions.filter((a) => a.status === "staged" || a.status === "failed");
  const selectedActive = activeActions.filter((a) => a.selected);
  const completedActions = actions.filter((a) => a.status === "executed");

  if (!loading && actions.length === 0 && !signalOrigin) {
    return null;
  }

  const handleToggleSelected = async (act: StagedActionRecord) => {
    if (running) return;
    const next = !act.selected;
    setActions((prev) => prev.map((item) => (item.id === act.id ? { ...item, selected: next } : item)));
    try {
      await workspaceRpc("staged_action_update", { actionId: act.id, selected: next });
    } catch {
      void load();
    }
  };

  const handleSaveParams = async (act: StagedActionRecord) => {
    const raw = editDrafts[act.id];
    if (raw === undefined) return;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setFeedback({ tone: "err", text: "参数必须是合法 JSON 对象。" });
        return;
      }
      const updated = await workspaceRpc<StagedActionRecord>("staged_action_update", {
        actionId: act.id,
        params: parsed,
      });
      setActions((prev) => prev.map((item) => (item.id === act.id ? updated : item)));
      setExpandedId(null);
      setFeedback({ tone: "ok", text: `已更新「${act.title}」执行参数。` });
    } catch (err) {
      setFeedback({ tone: "err", text: `参数 JSON 解析失败：${err instanceof Error ? err.message : String(err)}` });
    }
  };

  const handleExecuteBatch = async () => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      if (standaloneAction) {
        const res = await workspaceRpc<{ ok: boolean; action: StagedActionRecord; error?: string }>(
          "staged_action_execute",
          { actionId: standaloneAction.id },
        );
        setActions([res.action]);
        setFeedback(res.ok
          ? { tone: "ok", text: `已执行「${res.action.title}」。` }
          : { tone: "err", text: res.error || "执行失败。" });
      } else if (matterId) {
        const res = await workspaceRpc<StagedActionBatchResult>("staged_actions_execute_batch", {
          matterId,
          closeMatterOnSuccess: closeAfter,
          closeNote: "确认执行收尾动作清单并完结任务",
        });
        await load();
        if (res.failedCount > 0) {
          setFeedback({
            tone: "err",
            text: `已执行 ${res.executedCount} 项，${res.failedCount} 项失败，可针对失败项修改参数后单步重试。`,
          });
        } else {
          setFeedback({
            tone: "ok",
            text: res.matterClosed
              ? `已成功执行 ${res.executedCount} 项收尾动作并自动完结任务。`
              : `已成功执行 ${res.executedCount} 项收尾动作。`,
          });
        }
      }
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleRetrySingle = async (act: StagedActionRecord) => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      const res = await workspaceRpc<{ ok: boolean; action: StagedActionRecord; error?: string }>(
        "staged_action_execute",
        { actionId: act.id },
      );
      setActions((prev) => prev.map((item) => (item.id === act.id ? res.action : item)));
      setFeedback(res.ok
        ? { tone: "ok", text: `已成功执行「${act.title}」。` }
        : { tone: "err", text: res.error || "重试失败。" });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleCancelAll = async () => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      if (standaloneAction) {
        await workspaceRpc("staged_action_cancel", { actionId: standaloneAction.id });
      } else if (matterId) {
        await workspaceRpc("staged_action_cancel", { matterId });
      }
      await load();
      setFeedback({ tone: "ok", text: "已取消待确认动作。" });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleIgnoreSignalOrigin = async () => {
    if (!signalOrigin || running) return;
    try {
      await workspaceRpc("signal_flow_entity_set_status", {
        sourceId: signalOrigin.sourceId,
        entityKey: signalOrigin.entityKey,
        status: "ignored",
      });
      setIgnoredOrigin(true);
      setFeedback({ tone: "ok", text: "已将该外部来源标记为忽略，后续轮询不再重复触发。" });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 12,
        background: "var(--surface)",
        padding: compact ? "10px 12px" : "12px 14px",
        marginBottom: compact ? 8 : 10,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {signalOrigin && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            fontSize: 12,
            color: "var(--muted)",
            paddingBottom: actions.length > 0 ? 6 : 0,
            borderBottom: actions.length > 0 ? "1px solid var(--border)" : "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                padding: "1px 6px",
                borderRadius: 6,
                background: "rgba(59, 130, 246, 0.12)",
                color: "#2563eb",
              }}
            >
              连线流来源
            </span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {signalOrigin.flowTitle ? `${signalOrigin.flowTitle} · ` : ""}
              {signalOrigin.title || signalOrigin.entityKey}
            </span>
            {signalOrigin.sourceUrl && (
              <button
                type="button"
                onClick={() => onOpenLink ? onOpenLink(signalOrigin.sourceUrl!) : window.open(signalOrigin.sourceUrl, "_blank")}
                style={{
                  background: "none",
                  border: "none",
                  padding: 0,
                  color: "var(--accent)",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                查看原记录 ↗
              </button>
            )}
          </div>
          {!ignoredOrigin ? (
            <button
              type="button"
              onClick={() => { void handleIgnoreSignalOrigin(); }}
              style={{
                background: "none",
                border: "none",
                color: "var(--muted)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              忽略该来源（不再触发）
            </button>
          ) : (
            <span style={{ fontSize: 11, color: "var(--muted)" }}>已标记忽略</span>
          )}
        </div>
      )}

      {actions.length > 0 && (
        <>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--fg)" }}>
              待确认收尾动作清单
              {activeActions.length > 0 && (
                <span style={{ marginLeft: 6, fontWeight: 500, color: "#b45309", fontSize: 11.5 }}>
                  {activeActions.length} 项待拍板
                </span>
              )}
              {activeActions.length === 0 && completedActions.length > 0 && (
                <span style={{ marginLeft: 6, fontWeight: 500, color: "#15803d", fontSize: 11.5 }}>
                  已全部执行（{completedActions.length} 项）
                </span>
              )}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {actions.map((act) => {
              const badge = STATUS_BADGE[act.status];
              const isEditable = act.status === "staged" || act.status === "failed";
              const isExpanded = expandedId === act.id;
              return (
                <div
                  key={act.id}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 9,
                    padding: "8px 10px",
                    background: "var(--bg)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                    {isEditable && !standaloneAction && (
                      <input
                        type="checkbox"
                        checked={act.selected}
                        disabled={running}
                        onChange={() => { void handleToggleSelected(act); }}
                        style={{ marginTop: 3, cursor: "pointer" }}
                      />
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: "1px 6px",
                            borderRadius: 5,
                            background: "var(--surface)",
                            border: "1px solid var(--border)",
                            color: "var(--fg)",
                          }}
                        >
                          {ACTION_TYPE_LABELS[act.actionType] ?? act.actionType}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--fg)" }}>{act.title}</span>
                        <span
                          style={{
                            fontSize: 10.5,
                            fontWeight: 600,
                            padding: "1px 6px",
                            borderRadius: 99,
                            color: badge.color,
                            background: badge.bg,
                          }}
                        >
                          {badge.label}
                        </span>
                      </div>
                      {act.summary && (
                        <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 3, lineHeight: 1.45 }}>
                          {act.summary}
                        </div>
                      )}
                      {act.error && (
                        <div style={{ fontSize: 11.5, color: "#b91c1c", marginTop: 3 }}>
                          错误：{act.error}
                        </div>
                      )}
                      {act.status === "executed" && act.result && typeof act.result.prUrl === "string" && (
                        <div style={{ fontSize: 11.5, marginTop: 3 }}>
                          <button
                            type="button"
                            onClick={() => onOpenLink ? onOpenLink(String(act.result!.prUrl)) : window.open(String(act.result!.prUrl), "_blank")}
                            style={{ background: "none", border: "none", padding: 0, color: "var(--accent)", cursor: "pointer" }}
                          >
                            已创建 PR：{String(act.result.prUrl)} ↗
                          </button>
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {isEditable && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isExpanded) {
                              setExpandedId(null);
                            } else {
                              setEditDrafts((prev) => ({
                                ...prev,
                                [act.id]: JSON.stringify(act.params, null, 2),
                              }));
                              setExpandedId(act.id);
                            }
                          }}
                          style={{
                            background: "none",
                            border: "none",
                            color: "var(--muted)",
                            cursor: "pointer",
                            fontSize: 11.5,
                          }}
                        >
                          {isExpanded ? "收起" : "编辑参数"}
                        </button>
                      )}
                      {act.status === "failed" && (
                        <Button
                          variant="glass"
                          size="small"
                          disabled={running}
                          onClick={() => { void handleRetrySingle(act); }}
                        >
                          重试
                        </Button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 4 }}>
                      <textarea
                        value={editDrafts[act.id] ?? JSON.stringify(act.params, null, 2)}
                        onChange={(e) => setEditDrafts((prev) => ({ ...prev, [act.id]: e.target.value }))}
                        rows={6}
                        style={{
                          width: "100%",
                          fontFamily: "var(--font-mono, monospace)",
                          fontSize: 11.5,
                          padding: 8,
                          borderRadius: 7,
                          border: "1px solid var(--border)",
                          background: "var(--surface)",
                          color: "var(--fg)",
                          resize: "vertical",
                        }}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                        <Button variant="glass" size="small" onClick={() => setExpandedId(null)}>取消</Button>
                        <Button variant="filled" size="small" onClick={() => { void handleSaveParams(act); }}>保存参数</Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {activeActions.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                paddingTop: 4,
              }}
            >
              {matterId && !standaloneAction ? (
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--muted)", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={closeAfter}
                    onChange={(e) => setCloseAfter(e.target.checked)}
                  />
                  全部执行成功后自动完结此任务
                </label>
              ) : (
                <span style={{ fontSize: 11.5, color: "var(--muted)" }}>由宿主确定性执行，不消耗大模型额度</span>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Button variant="glass" size="small" disabled={running} onClick={() => { void handleCancelAll(); }}>
                  全部取消
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={running || (!standaloneAction && selectedActive.length === 0)}
                  onClick={() => { void handleExecuteBatch(); }}
                >
                  {running
                    ? "执行中…"
                    : standaloneAction
                      ? "批准并执行"
                      : `批准并执行已选动作 (${selectedActive.length})`}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {feedback && (
        <div
          style={{
            fontSize: 12,
            color: feedback.tone === "ok" ? "#15803d" : "#b91c1c",
            background: feedback.tone === "ok" ? "rgba(34, 197, 94, 0.08)" : "rgba(239, 68, 68, 0.08)",
            borderRadius: 7,
            padding: "6px 9px",
          }}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}
